import { isClosedThread, type MessageEnvelope } from "@cow-harness/protocol";
import type { Board, ThreadRow } from "../board.js";
import type { EventLog, StoredEvent } from "../events/log.js";
import { DIFF_COMMENT_CREATED } from "../merge-line-comments.js";
import { describeError } from "../models/connector.js";
import {
  isWorkerResultWake,
  isWorkerWake,
  knownWakeTrigger,
  type WakeStore,
  WORKER_COMPLETED,
  WORKER_FAILED,
  WORKER_QUESTION,
  WORKER_RUN_LIMIT,
  WORKER_STALE,
  workerResultThreadEligible,
  workerWakeReason,
} from "./wakes.js";

export const MOVE_SHUTDOWN_MS = 5_000;
const DECISION_PRIORITY_BURST = 3;
const WAKE_RETRY_DELAYS_MS = [25, 50, 100, 200] as const;

// Drizzle may wrap the SQLite error. Walk a bounded chain and retry only
// contention, not corruption, bad queries or other non-transient failures.
function retryableWakeError(error: unknown): boolean {
  for (let cause = error, depth = 0; cause && typeof cause === "object" && depth < 5; depth++) {
    if (
      "code" in cause &&
      typeof cause.code === "string" &&
      /^SQLITE_(?:BUSY|LOCKED)(?:_|$)/.test(cause.code)
    )
      return true;
    cause = "cause" in cause ? cause.cause : undefined;
  }
  return false;
}

export type MoveRunner = (
  agentId: string,
  triggerEventId: string,
  signal: AbortSignal,
) => Promise<void>;

interface MoveLane {
  normal: (() => Promise<void>)[];
  answers: (() => Promise<void>)[];
  consecutiveAnswers: number;
}

/**
 * One move at a time per agent (02 §2). Select between two FIFO queues only
 * after the current move settles. Different agents run side by side. `idle()` resolves once nothing is
 * queued or running, including moves queued by other moves.
 */
export class Scheduler {
  readonly #run: MoveRunner;
  readonly #lanes = new Map<string, MoveLane>();
  readonly #active = new Map<string, Set<string>>();
  readonly #lifetime = new AbortController();
  readonly #running = new Set<Promise<void>>();
  #closing = false;
  #drain: Promise<void> | undefined;
  readonly #stopRunning = new Set<() => void>();
  readonly #cancelClaims = new Set<() => void>();
  readonly #cancelFinishes = new Set<() => void>();
  #pending = 0;
  #waiters: (() => void)[] = [];

  constructor(
    run: MoveRunner,
    private readonly store?: Pick<WakeStore, "start" | "finish"> &
      Partial<Pick<WakeStore, "recordCompletion">>,
  ) {
    this.#run = run;
  }

  enqueue(
    agentId: string,
    triggerEventId: string,
    persisted = true,
    decisionPriority = false,
  ): void {
    const signal = this.#lifetime.signal;
    if (this.#closing) return;
    const active = this.#active.get(agentId) ?? new Set<string>();
    if (active.has(triggerEventId)) return;
    active.add(triggerEventId);
    this.#active.set(agentId, active);
    this.#pending += 1;
    let released = false;
    const releaseActive = () => {
      if (released) return;
      released = true;
      active.delete(triggerEventId);
      if (active.size === 0) this.#active.delete(agentId);
    };
    const run = async () => {
      try {
        if (this.#closing) return;
        const store = persisted ? this.store : undefined;
        let attempts: number | undefined;
        if (store !== undefined) {
          for (let retry = 0; ; retry++) {
            if (this.#closing) return;
            try {
              // Retrying the same queued-only claim is safe if another attempt wins.
              attempts = store.start(agentId, triggerEventId);
              break;
            } catch (error) {
              const delay = WAKE_RETRY_DELAYS_MS[retry];
              if (delay === undefined || !retryableWakeError(error)) throw error;
              await this.#waitToRetry(this.#cancelClaims, delay);
            }
          }
          if (attempts === undefined) {
            // Reopening may enqueue this row again before the move's finally runs.
            releaseActive();
            return;
          }
        }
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
          if (store !== undefined && attempts !== undefined) {
            // A retry settles only the current fenced row, never the model move.
            // A committed completion marker also lets startup recover an exhausted write.
            let recorded = false;
            for (let retry = 0; !signal.aborted; retry++) {
              try {
                if (!recorded) {
                  store.recordCompletion?.(agentId, triggerEventId, attempts, state);
                  recorded = true;
                }
                store.finish(agentId, triggerEventId, attempts, state);
                break;
              } catch (error) {
                const delay = WAKE_RETRY_DELAYS_MS[retry];
                if (delay === undefined || !retryableWakeError(error)) throw error;
                await this.#waitToRetry(this.#cancelFinishes, delay);
              }
            }
          }
        } finally {
          this.#stopRunning.delete(stop);
          this.#running.delete(settled);
          complete();
        }
      } catch (error) {
        if (!signal.aborted) this.#logError(error);
      } finally {
        this.#pending -= 1;
        releaseActive();
        if (this.#pending === 0) this.#notifyIdle();
      }
    };
    const existing = this.#lanes.get(agentId);
    const lane = existing ?? { normal: [], answers: [], consecutiveAnswers: 0 };
    (decisionPriority ? lane.answers : lane.normal).push(run);
    if (existing === undefined) {
      this.#lanes.set(agentId, lane);
      void Promise.resolve().then(() => this.#drainLane(agentId, lane));
    }
  }

  async #drainLane(agentId: string, lane: MoveLane): Promise<void> {
    while (lane.normal.length || lane.answers.length) {
      const answerNext =
        lane.answers.length > 0 &&
        (lane.normal.length === 0 || lane.consecutiveAnswers < DECISION_PRIORITY_BURST);
      lane.consecutiveAnswers = answerNext
        ? Math.min(lane.consecutiveAnswers + 1, DECISION_PRIORITY_BURST)
        : 0;
      const next = (answerNext ? lane.answers : lane.normal).shift();
      if (next !== undefined) await next();
    }
    this.#lanes.delete(agentId);
  }

  /** Retry only a read of queued wake IDs; actual claims still happen in enqueue. */
  async retryQueuedLookup(lookup: () => void): Promise<void> {
    if (this.#closing) return;
    this.#pending++;
    try {
      for (let retry = 0; !this.#closing; retry++) {
        try {
          lookup();
          return;
        } catch (error) {
          const delay = WAKE_RETRY_DELAYS_MS[retry];
          if (delay === undefined || !retryableWakeError(error)) {
            this.#logError(error);
            return;
          }
          await this.#waitToRetry(this.#cancelClaims, delay);
        }
      }
    } finally {
      this.#pending--;
      if (this.#pending === 0) this.#notifyIdle();
    }
  }

  idle(): Promise<void> {
    if (this.#pending === 0 || this.#lifetime.signal.aborted) return Promise.resolve();
    return new Promise((resolve) => this.#waiters.push(resolve));
  }

  /** Stop new moves; keep the lease until active moves finish or the deadline expires. */
  close(other?: Promise<void>): Promise<void> | undefined {
    if (this.#closing) return this.#drain;
    this.#closing = true;
    for (const cancel of this.#cancelClaims) cancel();
    const stop = () => {
      this.#lifetime.abort();
      for (const cancel of this.#cancelFinishes) cancel();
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
    const otherDrained = other?.catch((error: unknown) => this.#logError(error));
    this.#drain = Promise.race([Promise.all([...this.#running, otherDrained]), timeout]).then(
      () => {
        clearTimeout(timer);
        stop();
      },
    );
    return this.#drain;
  }

  #waitToRetry(waiters: Set<() => void>, delay: number): Promise<void> {
    return new Promise((resolve) => {
      const resume = () => {
        clearTimeout(timer);
        waiters.delete(resume);
        resolve();
      };
      const timer = setTimeout(resume, delay);
      waiters.add(resume);
    });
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
  readonly #queuedLookups = new Set<string>();

  constructor(
    private readonly board: Board,
    private readonly scheduler: Scheduler,
    private readonly store: WakeStore,
    private readonly maxAgentChain: number,
  ) {}

  attach(log: EventLog, systemActorId: string): { prepare: () => void; dispatch: () => void } {
    const chainLimited = new WeakMap<StoredEvent, string[]>();
    const enqueueDurably = (
      stored: StoredEvent,
      target: string,
      thread: ThreadRow | undefined,
    ): void => {
      if (thread !== undefined && isClosedThread(thread.status)) {
        this.board.recordClosedThreadRejection(
          thread,
          {
            actor: { kind: "system", id: systemActorId },
            trust: "relay",
            threadId: thread.id,
            causedBy: stored.line.id,
          },
          "wake",
        );
        return;
      }
      // Owner answers already have their own atomic outbox.
      if (stored.line.type === "message.decision.answer") {
        if (stored.line.trust === "principal") this.store.resetChain(stored.line.project);
        return;
      }
      if (this.store.prepare(target, stored, this.maxAgentChain) === "chain_limit") {
        const limited = chainLimited.get(stored) ?? [];
        limited.push(stored.line.id);
        chainLimited.set(stored, limited);
        if (
          thread !== undefined &&
          isWorkerWake(stored.line.type) &&
          typeof stored.line.payload.issueId === "string" &&
          typeof stored.line.payload.sessionId === "string"
        ) {
          log.append({
            projectId: stored.line.project,
            threadId: thread.id,
            actor: { kind: "system", id: systemActorId },
            trust: "relay",
            type: "session.wake_blocked",
            causedBy: stored.line.id,
            payload: {
              issueId: stored.line.payload.issueId,
              sessionId: stored.line.payload.sessionId,
              reason: "agent_chain_limit",
            },
          });
        }
        return;
      }
    };
    const prepareWake = log.subscribeBeforeCommit((stored) => {
      const { line } = stored;
      if (!knownWakeTrigger(line.type)) return;
      const watchdog = isWorkerWake(line.type)
        ? this.#workerWatchdogThread(stored, log, systemActorId)
        : undefined;
      const target =
        line.type === DIFF_COMMENT_CREATED
          ? this.#diffCommentTarget(line)
          : isWorkerWake(line.type)
            ? watchdog?.orchestratorId
            : this.#target(line.payload as MessageEnvelope);
      if (target === undefined) return;
      const thread =
        watchdog ?? (line.thread === null ? undefined : this.board.getThread(line.thread));
      enqueueDurably(stored, target, thread);
    });
    // Rolled-back events are never announced and weak markers do not retain them.
    const diagnoseLimit = log.subscribe((stored) => {
      for (const id of chainLimited.get(stored) ?? []) {
        console.warn(`agent chain limit reached in ${stored.line.project}; ${id} wakes nobody`);
      }
      chainLimited.delete(stored);
    });
    const prepare = () => {
      prepareWake();
      diagnoseLimit();
    };
    const dispatch = log.subscribe((stored) => this.route(stored));
    try {
      for (const wake of this.store.recover(log, systemActorId)) {
        const trigger = log.get(wake.triggerId)?.line;
        const thread = trigger?.thread == null ? undefined : this.board.getThread(trigger.thread);
        if (thread !== undefined && isClosedThread(thread.status)) continue;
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
    if (
      line.thread !== null &&
      (line.type === "thread.wake_retry_requested" ||
        (line.type === "thread.status_changed" &&
          line.payload.action === "reopen" &&
          line.payload.after === "working"))
    ) {
      const threadId = line.thread;
      if (this.#queuedLookups.has(threadId)) return;
      this.#queuedLookups.add(threadId);
      void this.scheduler
        .retryQueuedLookup(() => {
          const reopened = this.board.getThread(threadId);
          if (reopened?.projectId !== line.project || isClosedThread(reopened.status)) return;
          for (const wake of this.store.queuedForThread(line.project, threadId))
            this.scheduler.enqueue(wake.agentId, wake.triggerId);
        })
        .finally(() => this.#queuedLookups.delete(threadId));
      return;
    }
    if (!knownWakeTrigger(line.type)) return;
    const thread = line.thread === null ? undefined : this.board.getThread(line.thread);
    if (thread !== undefined && isClosedThread(thread.status)) return;
    if (line.type === "message.decision.answer") {
      const target = this.#target(line.payload as MessageEnvelope);
      if (target !== undefined)
        this.scheduler.enqueue(
          target,
          line.id,
          false,
          line.actor.kind === "human" && line.trust === "principal",
        );
      return;
    }
    for (const wake of this.store.forTrigger(line.id)) {
      this.scheduler.enqueue(wake.agentId, wake.triggerId);
    }
  }

  #workerWatchdogThread(
    { line, seq }: StoredEvent,
    log: EventLog,
    systemActorId: string,
  ): ThreadRow | undefined {
    const { sessionId, issueId } = line.payload;
    if (
      line.trust !== "relay" ||
      !isWorkerWake(line.type) ||
      line.payload.reason !== workerWakeReason(line.type) ||
      typeof sessionId !== "string" ||
      typeof issueId !== "string"
    )
      return undefined;
    const session = this.board.getSession(sessionId);
    const issue = this.board.getIssue(issueId);
    if (
      session === undefined ||
      session.issueId !== issueId ||
      issue?.projectId !== line.project ||
      (line.thread !== null && issue.threadId !== line.thread)
    )
      return undefined;
    if (
      (line.type === WORKER_COMPLETED && session.state !== "complete") ||
      (line.type === WORKER_FAILED && session.state !== "error") ||
      (line.type === WORKER_QUESTION && session.state !== "awaitingInput")
    )
      return undefined;
    if (line.actor.kind === "system") {
      // Recoveries may produce terminal notices only after recording the
      // matching terminal activity under the actual engine system actor.
      if (
        line.actor.id !== systemActorId ||
        (line.type !== WORKER_COMPLETED && line.type !== WORKER_FAILED) ||
        line.causedBy === undefined
      )
        return undefined;
      const evidence = log.get(line.causedBy);
      if (
        evidence === undefined ||
        evidence.seq >= seq ||
        evidence.line.project !== line.project ||
        evidence.line.type !== "activity.created" ||
        evidence.line.actor.kind !== "system" ||
        evidence.line.actor.id !== systemActorId ||
        evidence.line.trust !== "relay" ||
        evidence.line.payload.sessionId !== sessionId ||
        evidence.line.payload.authorId !== systemActorId ||
        evidence.line.payload.type !== (line.type === WORKER_COMPLETED ? "response" : "error")
      )
        return undefined;
    } else if (line.actor.kind !== "worker" || line.actor.id !== session.workerId) {
      return undefined;
    }
    const creations = log.list({
      projectId: line.project,
      types: ["session.created"],
      sessionId,
      issueId,
      beforeSeq: seq,
      limit: isWorkerResultWake(line.type) ? 2 : 1,
    });
    if (creations.length !== 1) return undefined;
    const started = creations[0]?.line;
    // Only the originating Orchestrator can receive a Worker notice. An
    // issue association (including a decision-only thread) assigns no caller.
    if (
      started?.payload.workerId !== session.workerId ||
      started.actor.kind !== "orchestrator" ||
      started.trust !== "relay"
    )
      return undefined;
    const thread =
      started.thread === null
        ? this.board.threadOfOrchestrator(started.actor.id)
        : this.board.getThread(started.thread);
    if (
      thread?.projectId !== line.project ||
      thread.orchestratorId !== started.actor.id ||
      (line.thread !== null && line.thread !== thread.id) ||
      (isWorkerResultWake(line.type)
        ? !workerResultThreadEligible(thread.status, log.get(thread.openEventId)?.line.type)
        : line.type !== WORKER_STALE && line.type !== WORKER_RUN_LIMIT && line.thread === null)
    )
      return undefined;
    return thread;
  }

  #diffCommentTarget(line: StoredEvent["line"]): string | undefined {
    if (line.thread === null || line.actor.kind !== "human" || line.trust !== "principal")
      return undefined;
    const thread = this.board.getThread(line.thread);
    if (thread?.projectId !== line.project || ["failed", "stopped"].includes(thread.status))
      return undefined;
    // Completed and hidden threads reach the shared rejection audit in prepareWake.
    return this.board.getProject(line.project)?.ownerId === line.actor.id
      ? thread.orchestratorId
      : undefined;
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
