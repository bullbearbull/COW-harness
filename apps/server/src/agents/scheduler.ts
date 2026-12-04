import type { MessageEnvelope } from "@cow-harness/protocol";
import type { Board } from "../board.js";
import type { EventLog, StoredEvent } from "../events/log.js";
import { describeError } from "../models/connector.js";
import type { WakeStore } from "./wakes.js";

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
  readonly #stopRunning = new Set<() => void>();
  #pending = 0;
  #waiters: (() => void)[] = [];

  constructor(
    run: MoveRunner,
    private readonly store?: WakeStore,
  ) {
    this.#run = run;
  }

  enqueue(agentId: string, triggerEventId: string): void {
    const signal = this.#lifetime.signal;
    if (signal.aborted) return;
    const active = this.#active.get(agentId) ?? new Set<string>();
    if (active.has(triggerEventId)) return;
    active.add(triggerEventId);
    this.#active.set(agentId, active);
    this.#pending += 1;
    const previous = this.#tails.get(agentId) ?? Promise.resolve();
    const next = previous
      .then(async () => {
        if (signal.aborted) return;
        const attempts = this.store?.start(agentId, triggerEventId);
        if (this.store !== undefined && attempts === undefined) return;
        let state: "done" | "failed" = "done";
        let stop = () => {};
        const closing = new Promise<void>((resolve) => {
          stop = resolve;
          this.#stopRunning.add(stop);
        });
        try {
          await Promise.race([this.#run(agentId, triggerEventId, signal), closing]);
        } catch (error) {
          state = "failed";
          if (!signal.aborted) this.#logError(error);
        } finally {
          this.#stopRunning.delete(stop);
        }
        if (!signal.aborted && attempts !== undefined)
          this.store?.finish(agentId, triggerEventId, attempts, state);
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

  close(): void {
    this.#lifetime.abort();
    for (const stop of this.#stopRunning) stop();
    this.#stopRunning.clear();
    this.#tails.clear();
    this.#active.clear();
    this.#notifyIdle();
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

  attach(log: EventLog, systemActorId: string): () => void {
    const prepare = log.subscribeBeforeCommit((stored) => {
      if (!stored.line.type.startsWith("message.")) return;
      const target = this.#target(stored.line.payload as MessageEnvelope);
      if (target !== undefined) this.store.prepare(target, stored, this.maxAgentChain);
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
    return () => {
      dispatch();
      prepare();
      this.scheduler.close();
    };
  }

  /** The notification is only a hint; duplicate delivery cannot create a wake. */
  route({ line }: StoredEvent): void {
    if (!line.type.startsWith("message.")) return;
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
