import type { MessageEnvelope } from "@cow-harness/protocol";
import type { Board } from "../board.js";
import type { EventLog, StoredEvent } from "../events/log.js";
import { describeError } from "../models/connector.js";
import type { WakeStore } from "./wakes.js";

export const MOVE_SHUTDOWN_MS = 5_000;

export type MoveRunner = (
  agentId: string,
  triggerEventId: string,
  signal: AbortSignal,
) => Promise<void>;

/**
 * One move at a time per agent (02 §2): moves for the same agent queue up in
 * order, different agents run side by side. `idle()` resolves once nothing is
 * queued or running, including moves queued by other moves.
 */
export class Scheduler {
  readonly #run: MoveRunner;
  readonly #tails = new Map<string, Promise<void>>();
  readonly #active = new Map<string, Set<string>>();
  readonly #lifetime = new AbortController();
  readonly #running = new Set<Promise<void>>();
  #closing = false;
  #drain: Promise<void> | undefined;
  readonly #stopRunning = new Set<() => void>();
  #pending = 0;
  #waiters: (() => void)[] = [];

  constructor(
    run: MoveRunner,
    private readonly store?: WakeStore,
  ) {
    this.#run = run;
  }

  enqueue(agentId: string, triggerEventId: string, persisted = true): void {
    const signal = this.#lifetime.signal;
    if (this.#closing) return;
    const active = this.#active.get(agentId) ?? new Set<string>();
    if (active.has(triggerEventId)) return;
    active.add(triggerEventId);
    this.#active.set(agentId, active);
    this.#pending += 1;
    const previous = this.#tails.get(agentId) ?? Promise.resolve();
    const next = previous
      .then(async () => {
        if (this.#closing) return;
        const store = persisted ? this.store : undefined;
        const attempts = store?.start(agentId, triggerEventId);
        if (store !== undefined && attempts === undefined) return;
        let state: "done" | "failed" = "done";
        let complete!: () => void;
        const settled = new Promise<void>((resolve) => {
          complete = resolve;
        });
        this.#running.add(settled);
        let stop!: () => void;
        const deadline = new Promise<void>((resolve) => {
          stop = resolve;
          this.#stopRunning.add(stop);
        });
        try {
          try {
            await Promise.race([this.#run(agentId, triggerEventId, signal), deadline]);
          } catch (error) {
            state = "failed";
            if (!signal.aborted) this.#logError(error);
          }
          if (!signal.aborted && attempts !== undefined)
            store?.finish(agentId, triggerEventId, attempts, state);
        } finally {
          this.#stopRunning.delete(stop);
          this.#running.delete(settled);
          complete();
        }
      })
      .catch((error: unknown) => {
        if (!signal.aborted) this.#logError(error);
      })
      .finally(() => {
        this.#pending -= 1;
        active.delete(triggerEventId);
        if (active.size === 0) this.#active.delete(agentId);
        if (this.#tails.get(agentId) === next) this.#tails.delete(agentId);
        if (this.#pending === 0) this.#notifyIdle();
      });
    this.#tails.set(agentId, next);
  }

  idle(): Promise<void> {
    if (this.#pending === 0 || this.#lifetime.signal.aborted) return Promise.resolve();
    return new Promise((resolve) => this.#waiters.push(resolve));
  }

  /** Stop new moves; keep the lease until active moves finish or the deadline expires. */
  close(other?: Promise<void>): Promise<void> | undefined {
    if (this.#closing) return this.#drain;
    this.#closing = true;
    const stop = () => {
      this.#lifetime.abort();
      for (const release of this.#stopRunning) release();
      this.#notifyIdle();
    };
    if (this.#running.size === 0 && other === undefined) {
      stop();
      return undefined;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<void>((resolve) => {
      // Deliberately keep this deadline alive while the caller holds the lease.
      timer = setTimeout(resolve, MOVE_SHUTDOWN_MS);
    });
    this.#drain = Promise.race([Promise.all([...this.#running, other]), timeout]).then(() => {
      clearTimeout(timer);
      stop();
    });
    return this.#drain;
  }

  #notifyIdle(): void {
    const waiters = this.#waiters;
    this.#waiters = [];
    for (const resolve of waiters) resolve();
  }

  #logError(error: unknown): void {
    // Provider errors can carry a key: use the masked description only.
    console.error("agent move failed", describeError(error));
  }
}

/**
 * Turns committed messages into moves (03 §3): a message to a Coordinator or
 * an Orchestrator wakes it, and `thread.open` wakes the new thread's
 * Orchestrator. Agents never wake themselves. To stop two agents from talking
 * forever, at most `maxAgentChain` moves in a row may be started by agents
 * alone; a person's message resets the count for the project.
 */
export class Router {
  constructor(
    private readonly board: Board,
    private readonly scheduler: Scheduler,
    private readonly store: WakeStore,
    private readonly maxAgentChain: number,
  ) {}

  attach(log: EventLog, systemActorId: string): { prepare: () => void; dispatch: () => void } {
    const prepare = log.subscribeBeforeCommit((stored) => {
      if (!stored.line.type.startsWith("message.")) return;
      const target = this.#target(stored.line.payload as MessageEnvelope);
      if (target === undefined) return;
      // Owner answers already have an atomic outbox, including their own
      // model-unavailable retry and first-call fence. Do not journal them twice.
      if (stored.line.type === "message.decision.answer") {
        if (stored.line.trust === "principal") this.store.resetChain(stored.line.project);
        return;
      }
      this.store.prepare(target, stored, this.maxAgentChain);
    });
    const dispatch = log.subscribe((stored) => this.route(stored));
    try {
      for (const wake of this.store.recover(log, systemActorId)) {
        this.scheduler.enqueue(wake.agentId, wake.triggerId);
      }
    } catch (error) {
      dispatch();
      prepare();
      throw error;
    }
    return { dispatch, prepare };
  }

  /** The notification is only a hint; duplicate delivery cannot create a wake. */
  route({ line }: StoredEvent): void {
    if (!line.type.startsWith("message.")) return;
    if (line.type === "message.decision.answer") {
      const target = this.#target(line.payload as MessageEnvelope);
      if (target !== undefined) this.scheduler.enqueue(target, line.id, false);
      return;
    }
    for (const wake of this.store.forTrigger(line.id)) {
      this.scheduler.enqueue(wake.agentId, wake.triggerId);
    }
  }

  #target(envelope: MessageEnvelope): string | undefined {
    if (envelope.kind === "thread.open") {
      return envelope.threadId === undefined
        ? undefined
        : this.board.getThread(envelope.threadId)?.orchestratorId;
    }
    const { to, from } = envelope;
    if ((to.kind === "coordinator" || to.kind === "orchestrator") && to.id !== from.id)
      return to.id;
    return undefined;
  }
}
