import { MessageKind } from "@cow-harness/protocol";
import { and, asc, eq, gt, inArray, or, sql } from "drizzle-orm";
import type { Clock } from "../clock.js";
import type { Db } from "../db/open.js";
import { agentWake, agentWakeChain, event, thread } from "../db/schema.js";
import type { EventLog, StoredEvent } from "../events/log.js";
import { DIFF_COMMENT_CREATED } from "../merge-line-comments.js";

export type Wake = typeof agentWake.$inferSelect;

export const WORKER_UNRESPONSIVE = "session.unresponsive";
export const WORKER_STALE = "session.stale";
export const WORKER_RUN_LIMIT = "session.run_limit";
export const WORKER_COMPLETED = "session.worker_completed";
export const WORKER_FAILED = "session.worker_failed";
export const WORKER_QUESTION = "session.worker_question";

const results = [WORKER_COMPLETED, WORKER_FAILED, WORKER_QUESTION] as const;
const overlappingWatchdogs = [WORKER_STALE, WORKER_RUN_LIMIT] as const;

export function isWorkerResultWake(type: string): boolean {
  return results.some((entry) => entry === type);
}

export function workerResultThreadEligible(
  status: string,
  openerType: string | undefined,
): boolean {
  return (
    status !== "failed" && status !== "stopped" && openerType !== "issue.decision_thread_opened"
  );
}

const workerWakeReasons = {
  [WORKER_UNRESPONSIVE]: "first_activity_timeout",
  [WORKER_STALE]: "activity_stale",
  [WORKER_RUN_LIMIT]: "run_limit_exceeded",
  [WORKER_COMPLETED]: "worker_completed",
  [WORKER_FAILED]: "worker_failed",
  [WORKER_QUESTION]: "worker_question",
} as const;
export type WorkerWakeType = keyof typeof workerWakeReasons;

export function isWorkerWake(type: string): type is WorkerWakeType {
  return Object.hasOwn(workerWakeReasons, type);
}

export function workerWakeReason(type: WorkerWakeType) {
  return workerWakeReasons[type];
}

const WAKE_TRIGGERS = new Set<string>([
  ...MessageKind.options.map((kind) => `message.${kind}`),
  DIFF_COMMENT_CREATED,
  ...Object.keys(workerWakeReasons),
]);
export function knownWakeTrigger(type: string): boolean {
  return WAKE_TRIGGERS.has(type);
}

function key(agentId: string, triggerId: string) {
  return and(eq(agentWake.agentId, agentId), eq(agentWake.triggerId, triggerId));
}

/** Durable move journal; only committed queued rows may enter the live scheduler. */
export class WakeStore {
  constructor(
    private readonly db: Db,
    private readonly clock: Clock,
    private readonly completion?: { log: EventLog; systemActorId: string },
  ) {}

  /** Called inside the EventLog transaction that creates the trigger event. */
  prepare(agentId: string, { line }: StoredEvent, maxChain: number): "chain_limit" | undefined {
    if (this.db.select().from(agentWake).where(key(agentId, line.id)).get() !== undefined) return;
    if (
      isWorkerWake(line.type) &&
      !isWorkerResultWake(line.type) &&
      typeof line.payload.sessionId === "string"
    ) {
      const existing = this.db
        .select({ id: agentWake.triggerId })
        .from(agentWake)
        .innerJoin(event, eq(event.id, agentWake.triggerId))
        .where(
          and(
            eq(agentWake.agentId, agentId),
            eq(event.projectId, line.project),
            or(
              // Legacy watchdog notices are at most once per session and type.
              eq(event.type, line.type),
              // Only an unstarted result turn can cover an incoming watchdog.
              overlappingWatchdogs.some((type) => type === line.type)
                ? and(eq(agentWake.state, "queued"), inArray(event.type, [...results]))
                : undefined,
            ),
            sql`json_extract(${event.payload}, '$.sessionId') = ${line.payload.sessionId}`,
          ),
        )
        .get();
      if (existing !== undefined) return;
    }
    const projectKey = line.project;
    const old = this.db
      .select()
      .from(agentWakeChain)
      .where(eq(agentWakeChain.projectId, projectKey))
      .get();
    const count = line.trust === "principal" ? 0 : Math.min((old?.count ?? 0) + 1, maxChain + 1);
    this.db
      .insert(agentWakeChain)
      .values({ projectId: projectKey, count })
      .onConflictDoUpdate({ target: agentWakeChain.projectId, set: { count } })
      .run();
    // The project relay cap also suppresses Worker watchdog wakes to prevent redispatch loops.
    if (count > maxChain) return "chain_limit";
    this.db
      .insert(agentWake)
      .values({ agentId, triggerId: line.id, state: "queued", attempts: 0, queuedAt: line.ts })
      .onConflictDoNothing()
      .run();
    return undefined;
  }

  resetChain(projectId: string): void {
    this.db.delete(agentWakeChain).where(eq(agentWakeChain.projectId, projectId)).run();
  }

  forTrigger(triggerId: string): Wake[] {
    return this.db
      .select()
      .from(agentWake)
      .where(and(eq(agentWake.triggerId, triggerId), eq(agentWake.state, "queued")))
      .all();
  }

  queuedForThread(projectId: string, threadId: string): Wake[] {
    return this.db
      .select({ wake: agentWake })
      .from(agentWake)
      .innerJoin(event, eq(event.id, agentWake.triggerId))
      .where(
        and(
          eq(agentWake.state, "queued"),
          eq(event.projectId, projectId),
          sql`(
            ${event.threadId} = ${threadId} OR EXISTS (
              SELECT 1 FROM ${thread} WHERE ${thread.id} = ${threadId}
                AND ${thread.projectId} = ${event.projectId}
                AND ${thread.orchestratorId} = ${agentWake.agentId}
            )
          )`,
        ),
      )
      .orderBy(asc(event.seq), asc(agentWake.agentId))
      .all()
      .map(({ wake }) => wake);
  }

  start(agentId: string, triggerId: string): number | undefined {
    const trigger = this.db
      .select({
        projectId: event.projectId,
        threadId: event.threadId,
        triggerType: event.type,
      })
      .from(event)
      .where(eq(event.id, triggerId))
      .get();
    if (trigger === undefined) return undefined;
    if (!knownWakeTrigger(trigger.triggerType)) {
      const pending = this.db
        .select()
        .from(agentWake)
        .where(and(key(agentId, triggerId), eq(agentWake.state, "queued")))
        .get();
      if (pending && this.completion)
        this.#warnUnknown(this.completion.log, this.completion.systemActorId, pending, trigger);
      return undefined;
    }
    const completion = this.completion;
    if (isWorkerResultWake(trigger.triggerType) && completion !== undefined) {
      return completion.log.transaction(() => {
        if (!this.#workerResultCanStart(agentId, trigger)) {
          this.#rejectWorkerResult(
            completion.log,
            completion.systemActorId,
            agentId,
            triggerId,
            trigger,
            "queued",
          );
          return undefined;
        }
        return this.#claim(agentId, triggerId);
      });
    }
    return this.#claim(agentId, triggerId);
  }

  #workerResultCanStart(
    agentId: string,
    trigger: { projectId: string; threadId: string | null },
  ): boolean {
    const target = this.db
      .select({ status: thread.status, openEventId: thread.openEventId })
      .from(thread)
      .where(
        and(
          eq(thread.projectId, trigger.projectId),
          eq(thread.orchestratorId, agentId),
          trigger.threadId === null ? undefined : eq(thread.id, trigger.threadId),
        ),
      )
      .get();
    if (target === undefined) return false;
    const opener = this.db
      .select({ type: event.type })
      .from(event)
      .where(eq(event.id, target.openEventId))
      .get();
    return workerResultThreadEligible(target.status, opener?.type);
  }

  #rejectWorkerResult(
    log: EventLog,
    systemActorId: string,
    agentId: string,
    triggerId: string,
    trigger: { projectId: string; threadId: string | null },
    state: "queued" | "running",
  ): void {
    const rejected = this.db
      .update(agentWake)
      .set({ state: "failed", finishedAt: this.clock.iso() })
      .where(and(key(agentId, triggerId), eq(agentWake.state, state)))
      .returning({ attempts: agentWake.attempts })
      .get();
    if (rejected === undefined) return;
    log.append({
      projectId: trigger.projectId,
      threadId: trigger.threadId,
      actor: { kind: "system", id: systemActorId },
      trust: "relay",
      type: "agent.wake_completed",
      causedBy: triggerId,
      payload: {
        agentId,
        attempts: rejected.attempts,
        state: "failed",
        reason: "worker_result_thread_ineligible",
      },
    });
  }

  #claim(agentId: string, triggerId: string): number | undefined {
    return this.db
      .update(agentWake)
      .set({
        state: "running",
        startedAt: this.clock.iso(),
        attempts: sql`${agentWake.attempts} + 1`,
      })
      .where(
        and(
          key(agentId, triggerId),
          eq(agentWake.state, "queued"),
          // A pre-existing queued row only takes its running lease once the
          // thread is open. No attempt or completion is recorded while hidden.
          sql`NOT EXISTS (
          SELECT 1 FROM ${event}
          JOIN ${thread} ON ${thread.projectId} = ${event.projectId}
            AND (${thread.id} = ${event.threadId} OR ${thread.orchestratorId} = ${agentId})
          WHERE ${event.id} = ${triggerId}
            AND (${thread.status} = 'done' OR ${thread.hidden} = 1)
        )`,
        ),
      )
      .returning({ attempts: agentWake.attempts })
      .get()?.attempts;
  }

  /** Record execution's terminal outcome independently of the guarded wake-row write. */
  recordCompletion(
    agentId: string,
    triggerId: string,
    attempts: number,
    state: "done" | "failed",
  ): void {
    const completion = this.completion;
    if (completion === undefined) return;
    const trigger = completion.log.get(triggerId)?.line;
    if (trigger === undefined) throw new Error("Completed wake trigger is missing.");
    completion.log.append({
      projectId: trigger.project,
      threadId: trigger.thread,
      actor: { kind: "system", id: completion.systemActorId },
      trust: "relay",
      type: "agent.wake_completed",
      causedBy: triggerId,
      payload: { agentId, attempts, state },
    });
  }

  finish(agentId: string, triggerId: string, attempts: number, state: "done" | "failed"): void {
    this.db
      .update(agentWake)
      .set({ state, finishedAt: this.clock.iso() })
      .where(
        and(
          key(agentId, triggerId),
          eq(agentWake.state, "running"),
          eq(agentWake.attempts, attempts),
        ),
      )
      .run();
  }

  #warnUnknown(
    log: EventLog,
    systemActorId: string,
    wake: Wake,
    trigger: { projectId: string; threadId: string | null; triggerType: string },
  ) {
    log.transaction(() => {
      const wakeId = `${wake.agentId}:${wake.triggerId}`;
      const previous = this.db
        .select({ id: event.id })
        .from(event)
        .where(
          and(
            eq(event.type, "agent.wake_interrupted"),
            eq(event.projectId, trigger.projectId),
            eq(event.causedBy, wake.triggerId),
            sql`json_extract(${event.payload}, '$.wakeId') = ${wakeId}`,
          ),
        )
        .get();
      if (previous !== undefined) return;
      log.append({
        projectId: trigger.projectId,
        threadId: trigger.threadId,
        actor: { kind: "system", id: systemActorId },
        trust: "relay",
        type: "agent.wake_interrupted",
        causedBy: wake.triggerId,
        payload: { wakeId, triggerType: trigger.triggerType },
      });
    });
  }

  recover(log: EventLog, systemActorId: string): Wake[] {
    return log.transaction(() => {
      const pending = this.db
        .select({
          wake: agentWake,
          projectId: event.projectId,
          threadId: event.threadId,
          triggerSeq: event.seq,
          triggerType: event.type,
        })
        .from(agentWake)
        .innerJoin(event, eq(event.id, agentWake.triggerId))
        .where(inArray(agentWake.state, ["queued", "running"]))
        .orderBy(asc(event.seq), asc(agentWake.agentId))
        .all();
      const ready: Wake[] = [];
      for (const { wake, projectId, threadId, triggerSeq, triggerType } of pending) {
        const scope = { projectId, threadId, triggerType };
        const rejectIneligibleWorkerResult = () => {
          if (!isWorkerResultWake(triggerType) || this.#workerResultCanStart(wake.agentId, scope))
            return false;
          this.#rejectWorkerResult(
            log,
            systemActorId,
            wake.agentId,
            wake.triggerId,
            scope,
            wake.state === "queued" ? "queued" : "running",
          );
          return true;
        };
        if (wake.state === "queued") {
          if (rejectIneligibleWorkerResult()) continue;
          if (knownWakeTrigger(triggerType)) ready.push(wake);
          else this.#warnUnknown(log, systemActorId, wake, scope);
          continue;
        }
        const sameTrigger = and(
          eq(event.causedBy, wake.triggerId),
          eq(event.projectId, projectId),
          gt(event.seq, triggerSeq),
        );
        const completed = this.db
          .select({ state: sql<unknown>`json_extract(${event.payload}, '$.state')` })
          .from(event)
          .where(
            and(
              sameTrigger,
              eq(event.type, "agent.wake_completed"),
              eq(event.actorId, systemActorId),
              eq(event.actorKind, "system"),
              eq(event.trust, "relay"),
              sql`json_extract(${event.payload}, '$.agentId') = ${wake.agentId}`,
              sql`json_extract(${event.payload}, '$.attempts') = ${wake.attempts}`,
              sql`json_extract(${event.payload}, '$.state') IN ('done', 'failed')`,
            ),
          )
          .get()?.state;
        if (completed === "done" || completed === "failed") {
          this.finish(wake.agentId, wake.triggerId, wake.attempts, completed);
          continue;
        }
        if (rejectIneligibleWorkerResult()) continue;
        // The old runtime may have completed a now-unknown trigger. An
        // exact durable completion settles it without restoring execution.
        if (!knownWakeTrigger(triggerType)) {
          this.#warnUnknown(log, systemActorId, wake, { projectId, threadId, triggerType });
          log.append({
            projectId,
            threadId,
            type: "agent.wake_completed",
            actor: { kind: "system", id: systemActorId },
            trust: "relay",
            causedBy: wake.triggerId,
            payload: {
              agentId: wake.agentId,
              attempts: wake.attempts,
              state: "failed",
              reason: "unsupported_trigger_interrupted",
            },
          });
          this.finish(wake.agentId, wake.triggerId, wake.attempts, "failed");
          continue;
        }
        const toolCall = this.db
          .select({ id: event.id })
          .from(event)
          .where(
            and(sql`${event.type} = 'tool.call'`, eq(event.actorId, wake.agentId), sameTrigger),
          )
          .get();
        const modelTurn = this.db
          .select({ id: event.id })
          .from(event)
          .where(and(sameTrigger, eq(event.type, "model.turn"), eq(event.actorId, wake.agentId)))
          .get();
        const retry = wake.attempts === 1 && toolCall === undefined && modelTurn === undefined;
        const reason =
          toolCall !== undefined
            ? "tool_call_recorded"
            : modelTurn !== undefined
              ? "model_turn_recorded"
              : "retry_limit";
        log.append({
          projectId,
          threadId,
          type: "agent.wake_interrupted",
          actor: { kind: "system", id: systemActorId },
          trust: "relay",
          causedBy: wake.triggerId,
          payload: {
            agentId: wake.agentId,
            attempts: wake.attempts,
            status: retry ? "queued_for_retry" : "operator_review_required",
            ...(retry ? {} : { reason }),
          },
        });
        if (retry) {
          this.db
            .update(agentWake)
            .set({ state: "queued" })
            .where(key(wake.agentId, wake.triggerId))
            .run();
          ready.push({ ...wake, state: "queued" });
        } else {
          this.finish(wake.agentId, wake.triggerId, wake.attempts, "failed");
        }
      }
      return ready;
    });
  }
}
