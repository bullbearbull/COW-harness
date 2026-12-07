import { createHmac } from "node:crypto";
import {
  type ActorRef,
  EventLogLine,
  PROTOCOL_SCHEMA_VERSION,
  type ProjectId,
  type ThreadId,
  type Trust,
} from "@cow-harness/protocol";
import { and, asc, desc, eq, gt, inArray, lt, type SQL, sql } from "drizzle-orm";
import type { Clock } from "../clock.js";
import type { OpenedDatabase } from "../db/open.js";
import { type ResumeAttemptKey, recordResumeAttemptUsage } from "../db/resume-store.js";
import { auditInstallation, event, modelTurnInput } from "../db/schema.js";
import type { IdGenerator } from "../ids.js";
import { DIFF_COMMENT_CREATED, maskDiffCommentPath } from "../merge-line-comments.js";
import type { StoredTurnInput } from "../models/turn-input.js";
import { maskToolInput, maskValue } from "../tools/redact.js";

export interface AppendInput {
  projectId: ProjectId;
  threadId: ThreadId | null;
  type: string;
  actor: ActorRef;
  trust: Trust;
  payload: Record<string, unknown>;
  causedBy?: string | undefined;
  /** Message events reuse the envelope's id and time (03 §2). */
  id?: string;
  ts?: string;
}

/** An event with its position in the log, used for `since` and `Last-Event-ID`. */
export interface StoredEvent {
  seq: number;
  line: EventLogLine;
}

export interface EventQuery {
  projectId?: string;
  threadId?: string;
  types?: string[];
  /** Only events attributed to this exact cause. */
  causedBy?: string;
  /** Only events with a matching top-level session identifier. */
  sessionId?: string;
  /** Only activity.created records for this session, including nested Board activities. */
  activitySessionId?: string;
  /** Only events with a matching top-level issue identifier. */
  issueId?: string;
  /** Only events for a matching top-level decision identifier. */
  decisionId?: string;
  /** Only events with a matching top-level memory identifier. */
  memoryId?: string;
  /** Only events whose dispatch explicitly targeted an external gateway. */
  externalDispatch?: true;
  afterSeq?: number;
  /** Only events before this position, for history up to a triggering event. */
  beforeSeq?: number;
  /** At most this many, from the start (or after `afterSeq`). */
  limit?: number;
  /** Only the newest this many, still returned oldest first. Overrides `limit`. */
  latest?: number;
}

export type EventListener = (stored: StoredEvent) => void;

/**
 * 06 §1. The append-only event log. Every line is checked against
 * `EventLogLine` before it is written, and the table refuses updates and
 * deletes. Listeners hear about a line only after its transaction commits.
 */
export class EventLog {
  readonly #database: OpenedDatabase;
  readonly #ids: IdGenerator;
  readonly #clock: Clock;
  readonly #listeners = new Set<EventListener>();
  readonly #beforeCommit = new Set<EventListener>();
  #monitorKeyWarning = false;
  #pending: StoredEvent[] | null = null;

  constructor(database: OpenedDatabase, ids: IdGenerator, clock: Clock) {
    this.#database = database;
    this.#ids = ids;
    this.#clock = clock;
  }

  /** Store equality evidence, not the raw directive or command arguments. */
  workerMonitorDigest(parts: unknown[]): string | undefined {
    const installation = this.#database.db
      .select({ key: auditInstallation.key })
      .from(auditInstallation)
      .where(eq(auditInstallation.singleton, 1))
      .get();
    if (installation === undefined) {
      if (!this.#monitorKeyWarning) {
        this.#monitorKeyWarning = true;
        console.warn(
          "Worker repeated-failure monitoring is disabled: installation key is missing.",
        );
      }
      return undefined;
    }
    return createHmac("sha256", installation.key)
      .update("cow-worker-monitor-v1\0")
      .update(JSON.stringify(parts))
      .digest("hex");
  }

  get isOpen(): boolean {
    return this.#database.sqlite.open;
  }

  /**
   * Runs `fn` in one SQLite transaction. Nested calls join the outer one.
   * Events appended inside are announced once the outer transaction commits,
   * and dropped if it rolls back.
   */
  transaction<T>(fn: () => T, mode: "deferred" | "immediate" = "deferred"): T {
    if (this.#pending !== null) {
      if (mode === "immediate") throw new Error("An immediate event transaction cannot be nested.");
      return fn();
    }
    const pending: StoredEvent[] = [];
    this.#pending = pending;
    let result: T;
    try {
      const transaction = this.#database.sqlite.transaction(() => {
        const value = fn();
        // At this point associated rows (for example a newly opened thread)
        // exist, but neither the events nor work derived from them have committed.
        for (const stored of pending) {
          for (const prepare of this.#beforeCommit) prepare(stored);
        }
        return value;
      });
      result = transaction[mode]();
    } finally {
      this.#pending = null;
    }
    for (const stored of pending) this.#announce(stored);
    return result;
  }

  /** Isolate one reservation without rolling back its surrounding board post. */
  savepoint<T>(fn: () => T): T {
    const pending = this.#pending;
    if (pending === null) return this.transaction(fn);
    const start = pending.length;
    try {
      return this.#database.sqlite.transaction(fn)();
    } catch (error) {
      pending.length = start;
      throw error;
    }
  }

  append(input: AppendInput): EventLogLine {
    if (this.#pending === null) return this.transaction(() => this.append(input));
    const line = EventLogLine.parse({
      id: input.id ?? this.#ids.next("evt"),
      ts: input.ts ?? this.#clock.iso(),
      project: input.projectId,
      thread: input.threadId,
      type: input.type,
      schema: PROTOCOL_SCHEMA_VERSION,
      actor: input.actor,
      trust: input.trust,
      payload: auditPayload(input.type, input.payload),
      ...(input.causedBy === undefined ? {} : { causedBy: input.causedBy }),
    });
    const inserted = this.#database.db
      .insert(event)
      .values({
        id: line.id,
        projectId: line.project,
        threadId: line.thread,
        ts: line.ts,
        type: line.type,
        schemaVersion: line.schema,
        actorKind: line.actor.kind,
        actorId: line.actor.id,
        trust: line.trust,
        payload: line.payload,
        causedBy: line.causedBy ?? null,
      })
      .returning({ seq: event.seq })
      .get();
    const stored = { seq: inserted.seq, line };
    this.#pending.push(stored);
    return line;
  }

  /** Commit a snapshot only alongside the turn referencing it. */
  appendModelTurn(
    input: Omit<AppendInput, "type">,
    snapshot?: StoredTurnInput,
    captureFailed = false,
    attempt?: ResumeAttemptKey,
  ): EventLogLine {
    if (!attempt)
      return this.transaction(() => this.#appendModelTurn(input, snapshot, captureFailed));
    return this.savepoint(() => {
      const line = this.#appendModelTurn(input, snapshot, captureFailed);
      recordResumeAttemptUsage(this.#database.sqlite, attempt, line.id);
      return line;
    });
  }

  #appendModelTurn(
    input: Omit<AppendInput, "type">,
    snapshot: StoredTurnInput | undefined,
    captureFailed: boolean,
  ): EventLogLine {
    if (snapshot !== undefined) {
      try {
        return this.savepoint(() => {
          this.#storeModelTurnInput(snapshot);
          return this.append({
            ...input,
            type: "model.turn",
            payload: { ...input.payload, inputSha: snapshot.sha },
          });
        });
      } catch {
        captureFailed = true;
      }
    }
    if (captureFailed) {
      this.append({
        projectId: input.projectId,
        threadId: input.threadId,
        actor: input.actor,
        trust: input.trust,
        ...(input.causedBy === undefined ? {} : { causedBy: input.causedBy }),
        type: "model.input_snapshot_warning",
        payload: {},
      });
    }
    return this.append({ ...input, type: "model.turn" });
  }

  /** Server-internal store; no API or event contains the snapshot JSON. */
  #storeModelTurnInput(input: StoredTurnInput): void {
    this.#database.db.insert(modelTurnInput).values(input).onConflictDoNothing().run();
  }

  getModelTurnInput(sha: string): Record<string, unknown> | undefined {
    const row = this.#database.db
      .select({ json: modelTurnInput.json })
      .from(modelTurnInput)
      .where(eq(modelTurnInput.sha, sha))
      .get();
    return row === undefined ? undefined : JSON.parse(row.json);
  }

  get(id: string): StoredEvent | undefined {
    const row = this.#database.db.select().from(event).where(eq(event.id, id)).get();
    return row === undefined ? undefined : toStored(row);
  }

  /** Fetch the same newest creation per session as the single-session read, in one scan. */
  latestSessionCreations(projectId: string, issueId: string, sessionIds: string[]): StoredEvent[] {
    if (sessionIds.length === 0) return [];
    const sessionId = sql<string>`json_extract(${event.payload}, '$.sessionId')`;
    const latest = this.#database.db
      .select({ seq: sql<number>`max(${event.seq})` })
      .from(event)
      .where(
        and(
          eq(event.projectId, projectId),
          eq(event.type, "session.created"),
          sql`json_extract(${event.payload}, '$.issueId') = ${issueId}`,
          inArray(sessionId, sessionIds),
        ),
      )
      .groupBy(sessionId);
    return this.#database.db
      .select()
      .from(event)
      .where(inArray(event.seq, latest))
      .all()
      .map(toStored);
  }

  getToolCalls(projectId: string, ids: string[]): Map<string, StoredEvent> {
    if (ids.length === 0) return new Map();
    const rows = this.#database.db
      .select()
      .from(event)
      .where(
        and(inArray(event.id, ids), eq(event.projectId, projectId), eq(event.type, "tool.call")),
      )
      .all();
    return new Map(rows.map((row) => [row.id, toStored(row)]));
  }

  /** The immutable authoring snapshot used only for recovering its own dispatch. */
  authoredPost(
    projectId: string,
    postId: string,
    kind: "issue" | "comment",
  ): StoredEvent | undefined {
    const path = kind === "issue" ? "$.issue.id" : "$.commentId";
    const row = this.#database.db
      .select()
      .from(event)
      .where(
        and(
          eq(event.projectId, projectId),
          eq(event.type, `${kind}.created`),
          sql`json_extract(${event.payload}, ${path}) = ${postId}`,
        ),
      )
      .orderBy(desc(event.seq))
      .get();
    return row === undefined ? undefined : toStored(row);
  }

  list(query: EventQuery = {}): StoredEvent[] {
    const conditions: SQL[] = [];
    if (query.projectId !== undefined) conditions.push(eq(event.projectId, query.projectId));
    if (query.threadId !== undefined) conditions.push(eq(event.threadId, query.threadId));
    if (query.types !== undefined) conditions.push(inArray(event.type, query.types));
    if (query.causedBy !== undefined) conditions.push(eq(event.causedBy, query.causedBy));
    if (
      query.types !== undefined &&
      query.types.length > 0 &&
      query.types.every((type) =>
        ["session.call_identity", "session.failure_sample", "session.failure_clear"].includes(type),
      )
    ) {
      conditions.push(
        sql`${event.type} IN ('session.call_identity', 'session.failure_sample', 'session.failure_clear')`,
      );
    }
    if (query.sessionId !== undefined)
      conditions.push(sql`json_extract(${event.payload}, '$.sessionId') = ${query.sessionId}`);
    if (query.activitySessionId !== undefined) {
      const id = query.activitySessionId;
      conditions.push(
        eq(event.type, "activity.created"),
        sql`(
          json_extract(${event.payload}, '$.sessionId') = ${id} OR
          json_extract(${event.payload}, '$.activity.sessionId') = ${id}
        )`,
      );
    }
    if (query.issueId !== undefined)
      conditions.push(sql`json_extract(${event.payload}, '$.issueId') = ${query.issueId}`);
    if (query.decisionId !== undefined)
      conditions.push(sql`json_extract(${event.payload}, '$.decisionId') = ${query.decisionId}`);
    if (query.memoryId !== undefined)
      conditions.push(sql`json_extract(${event.payload}, '$.memoryId') = ${query.memoryId}`);
    if (query.externalDispatch)
      conditions.push(sql`json_type(${event.payload}, '$.external') = 'true'`);
    if (query.afterSeq !== undefined) conditions.push(gt(event.seq, query.afterSeq));
    if (query.beforeSeq !== undefined) conditions.push(lt(event.seq, query.beforeSeq));
    const where = and(...conditions);
    if (query.latest !== undefined) {
      const rows = this.#database.db
        .select()
        .from(event)
        .where(where)
        .orderBy(desc(event.seq))
        .limit(query.latest)
        .all();
      return rows.reverse().map(toStored);
    }
    const rows = this.#database.db
      .select()
      .from(event)
      .where(where)
      .orderBy(asc(event.seq))
      .limit(query.limit ?? 1000)
      .all();
    return rows.map(toStored);
  }

  /** Prepare derived database rows inside the same transaction as the event. */
  subscribeBeforeCommit(listener: EventListener): () => void {
    this.#beforeCommit.add(listener);
    return () => this.#beforeCommit.delete(listener);
  }

  hasDecisionAnswerMarker(
    projectId: string,
    threadId: string,
    triggerId: string,
    types: string[],
  ): boolean {
    return (
      this.#database.db
        .select({ seq: event.seq })
        .from(event)
        .where(
          and(
            eq(event.projectId, projectId),
            eq(event.threadId, threadId),
            eq(event.causedBy, triggerId),
            inArray(event.type, types),
            sql`type IN ('decision.answer_started', 'decision.answer_processed')`,
          ),
        )
        .get() !== undefined
    );
  }

  subscribe(listener: EventListener): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  #announce(stored: StoredEvent): void {
    for (const listener of [...this.#listeners]) {
      try {
        listener(stored);
      } catch (error) {
        // A failing listener must not undo a committed event or stop the others.
        console.error("event listener failed", error);
      }
    }
  }
}

function toStored(row: typeof event.$inferSelect): StoredEvent {
  const line: EventLogLine = {
    id: row.id,
    ts: row.ts,
    project: row.projectId,
    thread: row.threadId,
    type: row.type,
    schema: row.schemaVersion,
    actor: { kind: row.actorKind as EventLogLine["actor"]["kind"], id: row.actorId },
    trust: row.trust as EventLogLine["trust"],
    payload: auditPayload(row.type, row.payload),
    ...(row.causedBy === null ? {} : { causedBy: row.causedBy }),
  };
  return { seq: row.seq, line };
}

// Historical rows are append-only; project the same safe representation on reads.
function auditPayload(type: string, payload: Record<string, unknown>): Record<string, unknown> {
  if (type === DIFF_COMMENT_CREATED && typeof payload.path === "string") {
    return { ...payload, path: maskDiffCommentPath(payload.path) };
  }
  if (type !== "tool.call" && type !== "tool.result") return payload;
  if (type === "tool.result") return maskValue(payload) as Record<string, unknown>;
  const { input, inputHash, ...values } = payload;
  return {
    ...(maskValue(values) as Record<string, unknown>),
    input: maskToolInput(input),
    ...(input != null && typeof inputHash === "string" && /^[0-9a-f]{64}$/.test(inputHash)
      ? { inputHash }
      : {}),
  };
}
