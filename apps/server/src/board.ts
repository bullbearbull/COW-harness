import { createHash, createHmac } from "node:crypto";
import { isOpenSession, OPEN_SESSION_STATES } from "@cow-harness/policy";
import {
  ActorKind,
  type ActorRef,
  type ChecklistUpdate,
  type DecisionRequest,
  DecisionRequestShape,
  type Effort,
  GitSha,
  type IssueSpec,
  isClosedThread,
  MergeHostOutcome,
  type ProjectId,
  type RoleId,
  type RoleSpec,
  SessionState,
  type ThreadBlocker,
  type ThreadId,
  type ThreadLifecycleAction,
  type ThreadState,
  type Trust,
} from "@cow-harness/protocol";
import {
  and,
  asc,
  desc,
  eq,
  gt,
  inArray,
  isNotNull,
  isNull,
  like,
  lt,
  ne,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import { checkpointAlias, MAX_CHECKPOINTS } from "../../runner/src/bundles.js";
import { isGeneration } from "../../runner/src/generation.js";
import { BoardData, DEFAULT_STATUSES, defaultTeamId, type LinkRow } from "./board/data.js";
import type { DispatchOutcome } from "./board/dispatch-record.js";
import { afterInboxBoundary, type InboxPageQuery } from "./board/inbox.js";
import { mentionedActors } from "./board/mentions.js";
import type { Clock } from "./clock.js";
import { idempotencyDigest } from "./db/audit.js";
import type { Db } from "./db/open.js";
import * as t from "./db/schema.js";
import type { EventLog } from "./events/log.js";
import type { IdGenerator } from "./ids.js";
import { mergeNeedsReconciliation, replacementReviewPending } from "./merge-review.js";
import { effectKey, projectRepo } from "./repositories/tools.js";
import { ProjectBudget } from "./settings.js";
import { ActorHandleConflict, ToolFailure } from "./tools/errors.js";
import { maskValue } from "./tools/redact.js";
import { isPreparationOwner } from "./workers/workspace.js";

export class RepositoryChangeConflict extends ToolFailure {
  constructor(
    readonly pendingRepositoryEffects: number,
    hasPendingPullOpen: boolean,
  ) {
    super(
      "conflict",
      `The repository or base branch cannot change while ${pendingRepositoryEffects} repository decisions or effect claims remain.` +
        (hasPendingPullOpen
          ? " For an unconfirmed PR, verify its origin before returning an open PR to Draft and retrying the original request. See Recover an unconfirmed PR opening in the deployment guide."
          : ""),
    );
  }
}

export interface VerifiedCheckpointAlias {
  source: string;
  alias: string;
  sha: string;
  slot: number;
}

export type ProjectRow = typeof t.project.$inferSelect;
export type ActorRow = typeof t.actor.$inferSelect;
export const WORKER_STALE_MS = 30 * 60_000;

export type StatusRow = typeof t.status.$inferSelect;
type StoredThread = typeof t.thread.$inferSelect;
export type ThreadRow = Omit<StoredThread, "hidden">;
export type ThreadWorkOperation = "message" | "wake" | "decision_request";

function visibleThread({ hidden, ...row }: StoredThread): ThreadRow {
  return hidden ? { ...row, status: "hidden" } : row;
}
export type IssueRow = typeof t.issue.$inferSelect;
export type CommentRow = typeof t.comment.$inferSelect;
export type SessionRow = typeof t.agentSession.$inferSelect;
export type BoardDispatchRow = typeof t.boardDispatch.$inferSelect;
export type DecisionRow = typeof t.decision.$inferSelect;

function observedOwnerOutcome(card: DecisionRow): MergeHostOutcome | undefined {
  const detail = card.execution?.detail;
  if (
    card.status !== "withdrawn" ||
    typeof detail !== "object" ||
    detail === null ||
    !("reason" in detail) ||
    detail.reason !== "merge_host_outcome_recorded" ||
    !("hostOutcome" in detail)
  )
    return undefined;
  return MergeHostOutcome.safeParse(detail.hostOutcome).data;
}
export type IssuePullRow = typeof t.issuePull.$inferSelect;
export type FinishRow = typeof t.workerFinish.$inferSelect;

export {
  DEFAULT_STATUSES,
  type DocumentRow,
  type IssueFilter,
  type IssueRelationRow,
  type LabelRow,
  type LinkRow,
  type MemoryRow,
  type MentionRow,
  type NewActivity,
  type NewLink,
  type TeamRow,
} from "./board/data.js";

/** Who caused a board change, for its event (06 §1). */
export interface ChangeMeta {
  actor: ActorRef;
  trust: Trust;
  threadId: ThreadId | null;
  causedBy?: string | undefined;
}

export interface NewIssue {
  projectId: ProjectId;
  teamId?: string | undefined;
  title: string;
  description?: string | undefined;
  statusId?: string | undefined;
  priority?: number | undefined;
  assigneeId?: string | undefined;
  delegateId?: string | undefined;
  parentId?: string | undefined;
  threadId: string | null;
  spec?: IssueSpec | undefined;
}

export type IssuePatch = Partial<
  Pick<
    IssueRow,
    | "title"
    | "description"
    | "statusId"
    | "priority"
    | "assigneeId"
    | "delegateId"
    | "parentId"
    | "spec"
    | "branch"
    | "branchWorkerId"
  >
> & { teamId?: string | undefined };

export const ENGINE_SYSTEM_HANDLE = "engine";

/**
 * The board and thread tables (05 §1). Every change that 06 §1 lists
 * (`issue.*`, `comment.*`, `session.*`, `decision.*`) writes its event in the
 * same transaction. Callers check permissions and policies first.
 */
export class Board extends BoardData {
  readonly #db: Db;
  readonly #log: EventLog;
  readonly #ids: IdGenerator;
  readonly #clock: Clock;
  readonly #closingRecovery = new Set<string>();
  readonly #workspacePreparations = new Map<string, number>();

  constructor(db: Db, log: EventLog, ids: IdGenerator, clock: Clock) {
    super(db, log, ids, clock);
    this.#db = db;
    this.#log = log;
    this.#ids = ids;
    this.#clock = clock;
  }

  // Actors and projects

  createActor(input: {
    kind: ActorKind;
    handle: string;
    displayName: string;
    workerSpec?: RoleSpec;
  }): ActorRow {
    const created = this.#db
      .insert(t.actor)
      .values({
        id: this.#ids.next("act"),
        kind: input.kind,
        handle: input.handle,
        displayName: input.displayName,
        workerSpec: input.workerSpec === undefined ? null : { ...input.workerSpec },
        disabled: false,
        createdAt: this.#clock.iso(),
      })
      .onConflictDoNothing({ target: t.actor.handle })
      .returning()
      .get();
    if (created !== undefined) return created;

    const existing = this.getActorByHandle(input.handle);
    if (existing === undefined) throw new Error("The conflicting actor handle could not be read.");
    throw new ActorHandleConflict(input.handle, ActorKind.parse(existing.kind), input.kind);
  }

  getActorByHandle(handle: string): ActorRow | undefined {
    return this.#db.select().from(t.actor).where(eq(t.actor.handle, handle)).get();
  }

  getActor(id: string): ActorRow | undefined {
    return this.#db.select().from(t.actor).where(eq(t.actor.id, id)).get();
  }

  setPersonDisplayName(id: string, displayName: string): void {
    const person = this.#db
      .update(t.actor)
      .set({ displayName })
      .where(and(eq(t.actor.id, id), eq(t.actor.kind, "human")))
      .returning({ id: t.actor.id })
      .get();
    if (person === undefined) {
      throw new ToolFailure("not_found", "The project owner was not found.");
    }
  }

  /** 05 §1. A Worker is one role, and its handle is the role id. */
  getWorkerByRole(role: RoleId): ActorRow | undefined {
    return this.#db
      .select()
      .from(t.actor)
      .where(and(eq(t.actor.kind, "worker"), eq(t.actor.handle, role)))
      .get();
  }

  listActors(kind?: ActorKind): ActorRow[] {
    const query = this.#db.select().from(t.actor);
    return (kind === undefined ? query : query.where(eq(t.actor.kind, kind)))
      .orderBy(asc(t.actor.createdAt), asc(t.actor.id))
      .all();
  }

  createProject(input: {
    key: string;
    name: string;
    ownerId: string;
    coordinatorId: string;
    settings?: Record<string, unknown>;
  }): ProjectRow {
    if (!ProjectBudget.optional().safeParse(input.settings?.budget).success)
      throw new ToolFailure("invalid_input", "Invalid project budget settings.");
    return this.#log.transaction(() => {
      const row = this.#db
        .insert(t.project)
        .values({
          id: this.#ids.next("prj"),
          key: input.key,
          name: input.name,
          settings: input.settings ?? {},
          ownerId: input.ownerId,
          coordinatorId: input.coordinatorId,
          nextIssueNumber: 1,
          createdAt: this.#clock.iso(),
        })
        .returning()
        .get();
      this.insertTeam(
        { id: defaultTeamId(row.id), key: row.key, name: row.name, projectId: row.id },
        true,
        { actor: { kind: "human", id: input.ownerId }, trust: "principal", threadId: null },
      );
      return row;
    });
  }

  getProject(id: string): ProjectRow | undefined {
    return this.#db.select().from(t.project).where(eq(t.project.id, id)).get();
  }

  workerBudgetBlock(projectId: string) {
    try {
      return this.#db
        .select({ projectId: t.projectBudgetStop.projectId })
        .from(t.projectBudgetStop)
        .where(eq(t.projectBudgetStop.projectId, projectId))
        .get()
        ? ("budget_stop_requested" as const)
        : undefined;
    } catch {
      return "budget_stop_unconfirmed" as const;
    }
  }

  setProjectRepository(
    id: string,
    repository: { repo: string; baseBranch: string; baseHead?: string },
  ): void {
    this.#log.transaction(() => {
      const project = this.getProject(id);
      if (project === undefined) throw new ToolFailure("not_found", "The project was not found.");
      if (
        project.settings.repo !== repository.repo ||
        (project.settings.baseBranch ?? "main") !== repository.baseBranch
      ) {
        const pending = this.#pendingRepositoryEffects(id);
        if (pending.size !== 0)
          throw new RepositoryChangeConflict(
            pending.size,
            [...pending].some((key) => key.startsWith("pull-open:")),
          );
        if (this.#hasRepositoryWork(id)) {
          throw new ToolFailure(
            "conflict",
            "The repository or base branch cannot change while write sessions or unpushed refs remain.",
          );
        }
      }
      this.#db
        .update(t.project)
        .set({ settings: { ...project.settings, ...repository, baseHead: repository.baseHead } })
        .where(eq(t.project.id, id))
        .run();
    });
  }

  #pendingRepositoryEffects(projectId: string): Set<string> {
    const pending = new Set(
      this.#db
        .select({ key: t.externalEffect.key })
        .from(t.externalEffect)
        .where(
          and(
            isNull(t.externalEffect.result),
            or(
              eq(t.externalEffect.projectId, projectId),
              // Older pull-open keys are hashes without project ownership. Fail
              // closed on their unresolved claims rather than guessing ownership.
              and(isNull(t.externalEffect.projectId), like(t.externalEffect.key, "pull-open:%")),
            ),
          ),
        )
        .all()
        .map(({ key }) => key),
    );
    const decisions = this.#db
      .select({
        id: t.decision.id,
        request: t.decision.request,
        status: t.decision.status,
        chosen: t.decision.chosen,
        trust: t.decision.answerTrust,
        executedAt: t.decision.executedAt,
      })
      .from(t.decision)
      .innerJoin(t.thread, eq(t.thread.id, t.decision.threadId))
      .where(eq(t.thread.projectId, projectId))
      .all();
    for (const decision of decisions) {
      const request = DecisionRequestShape.safeParse(decision.request);
      if (!request.success || request.data.action === undefined) continue;
      if (request.data.action.type === "message.external") continue;
      const key = effectKey("decision", decision.id);
      if (
        (decision.status === "answered" &&
          decision.trust === "principal" &&
          decision.chosen !== null &&
          request.data.options[decision.chosen]?.executes === true &&
          decision.executedAt === null) ||
        this.getExternal(key)?.result === null
      ) {
        pending.add(key);
      }
    }
    return pending;
  }

  #hasRepositoryWork(projectId: string): boolean {
    const session = this.#db
      .select({ id: t.agentSession.id })
      .from(t.agentSession)
      .innerJoin(t.issue, eq(t.issue.id, t.agentSession.issueId))
      .leftJoin(t.workerFinish, eq(t.workerFinish.sessionId, t.agentSession.id))
      .where(
        and(
          eq(t.issue.projectId, projectId),
          eq(t.agentSession.writes, true),
          or(
            inArray(t.agentSession.state, [...OPEN_SESSION_STATES]),
            isNull(t.agentSession.finalizedAt),
            eq(t.workerFinish.checkpointsPending, true),
          ),
        ),
      )
      .get();
    if (session !== undefined) return true;
    return this.#db
      .select({
        issueId: t.issueUnpushed.issueId,
        ref: t.issueUnpushed.ref,
        sha: t.issueUnpushed.sha,
      })
      .from(t.issueUnpushed)
      .innerJoin(t.issue, eq(t.issue.id, t.issueUnpushed.issueId))
      .where(eq(t.issue.projectId, projectId))
      .all()
      .some(
        ({ issueId, ref, sha }) =>
          this.preservedDiscardState(projectId, issueId, ref, sha) !== "retired",
      );
  }

  listProjects(): ProjectRow[] {
    return this.#db.select().from(t.project).orderBy(asc(t.project.createdAt)).all();
  }

  listOwnedProjectSummaries(ownerId: string): Pick<ProjectRow, "id" | "key" | "name">[] {
    return this.#db
      .select({ id: t.project.id, key: t.project.key, name: t.project.name })
      .from(t.project)
      .where(eq(t.project.ownerId, ownerId))
      .orderBy(asc(t.project.createdAt), asc(t.project.id))
      .all();
  }

  getStatus(projectId: string, statusId: string): StatusRow | undefined {
    return this.#db
      .select()
      .from(t.status)
      .where(and(eq(t.status.projectId, projectId), eq(t.status.id, statusId)))
      .get();
  }

  listStatuses(projectId: string, teamId: string): StatusRow[] {
    return this.#db
      .select()
      .from(t.status)
      .where(and(eq(t.status.projectId, projectId), eq(t.status.teamId, teamId)))
      .orderBy(asc(t.status.position), asc(t.status.id))
      .all();
  }

  /** Prefer the seeded default of a type; display order does not pick automatic destinations. */
  statusOfType(
    projectId: string,
    type: string,
    teamId = defaultTeamId(projectId),
  ): StatusRow | undefined {
    const seed = DEFAULT_STATUSES.find((status) => status.type === type);
    const preferred =
      seed === undefined
        ? undefined
        : teamId === defaultTeamId(projectId)
          ? seed.id
          : `${teamId}:${seed.id}`;
    return this.#db
      .select()
      .from(t.status)
      .where(
        and(
          eq(t.status.projectId, projectId),
          eq(t.status.type, type),
          eq(t.status.teamId, teamId),
        ),
      )
      .orderBy(
        ...(preferred === undefined
          ? []
          : [sql`CASE WHEN ${t.status.id} = ${preferred} THEN 0 ELSE 1 END`]),
        asc(t.status.id),
      )
      .get();
  }

  // Threads

  createThread(input: {
    projectId: string;
    title: string;
    goal: string;
    orchestratorId: string;
    openEventId: string;
    id?: string;
  }): ThreadRow {
    const now = this.#clock.iso();
    return visibleThread(
      this.#db
        .insert(t.thread)
        .values({
          id: input.id ?? this.#ids.next("thr"),
          projectId: input.projectId,
          title: input.title,
          goal: input.goal,
          status: "working",
          orchestratorId: input.orchestratorId,
          openEventId: input.openEventId,
          checklist: null,
          createdAt: now,
          updatedAt: now,
        })
        .returning()
        .get(),
    );
  }

  getThread(id: string): ThreadRow | undefined {
    const row = this.#db.select().from(t.thread).where(eq(t.thread.id, id)).get();
    return row === undefined ? undefined : visibleThread(row);
  }

  threadOfOrchestrator(orchestratorId: string): ThreadRow | undefined {
    const row = this.#db
      .select()
      .from(t.thread)
      .where(eq(t.thread.orchestratorId, orchestratorId))
      .get();
    return row === undefined ? undefined : visibleThread(row);
  }

  listThreads(projectId: string, status?: ThreadState): ThreadRow[] {
    return this.#db
      .select()
      .from(t.thread)
      .where(
        and(
          eq(t.thread.projectId, projectId),
          eq(t.thread.hidden, status === "hidden"),
          status === undefined || status === "hidden" ? undefined : eq(t.thread.status, status),
        ),
      )
      .orderBy(asc(t.thread.createdAt), asc(t.thread.id))
      .all()
      .map(visibleThread);
  }

  changeThreadLifecycle(
    id: string,
    action: ThreadLifecycleAction,
    meta: ChangeMeta,
  ): { status: string; accepted: boolean; changed: boolean; blockers: ThreadBlocker[] } {
    return this.#log.transaction(() => {
      const thread = this.getThread(id);
      if (thread === undefined) throw new ToolFailure("not_found", "The thread was not found.");
      const status = action === "complete" ? "done" : action === "hide" ? "hidden" : "working";
      const auditMeta = { ...meta, threadId: thread.id };
      if (thread.status === status || (action === "reopen" && thread.status === "blocked")) {
        // An earlier reopen may have committed before dispatch failed. A
        // repeated request retries dispatch without moving a blocked thread.
        if (action === "reopen")
          this.#event("thread.wake_retry_requested", thread.projectId, auditMeta, { threadId: id });
        return { status: thread.status, accepted: true, changed: false, blockers: [] };
      }
      if (action !== "reopen") {
        const blockers = this.#threadBlockers(thread);
        if (blockers.length > 0) {
          this.#event("thread.lifecycle_rejected", thread.projectId, auditMeta, {
            action,
            status: thread.status,
            blockers,
          });
          return { status: thread.status, accepted: false, changed: false, blockers };
        }
      }
      if (
        (action === "hide" && thread.status !== "done") ||
        (action === "complete" && thread.status === "hidden") ||
        (action === "reopen" && !isClosedThread(thread.status))
      ) {
        this.#event("thread.lifecycle_rejected", thread.projectId, auditMeta, {
          action,
          status: thread.status,
          reason: "invalid_transition",
        });
        return { status: thread.status, accepted: false, changed: false, blockers: [] };
      }
      this.#writeThreadStatus(id, status);
      this.#event("thread.status_changed", thread.projectId, auditMeta, {
        threadId: id,
        action,
        before: thread.status,
        after: status,
      });
      return { status, accepted: true, changed: true, blockers: [] };
    });
  }

  #threadBlockers(thread: ThreadRow): ThreadBlocker[] {
    const blockers: ThreadBlocker[] = [];
    for (const card of this.listDecisions(thread.id)) {
      if (card.status === "open") blockers.push({ kind: "decision", id: card.id });
      const request = DecisionRequestShape.safeParse(card.request);
      if (
        request.success &&
        request.data.action?.type === "pr.merge" &&
        (this.getExternal(effectKey("decision", card.id))?.result === null ||
          (card.status === "answered" &&
            card.answerTrust === "principal" &&
            card.chosen !== null &&
            request.data.options[card.chosen]?.executes === true &&
            card.executedAt === null &&
            (card.execution?.outcome !== "no_effect" ||
              replacementReviewPending(card.execution) ||
              (typeof card.execution.detail === "object" &&
                card.execution.detail !== null &&
                "retryable" in card.execution.detail &&
                card.execution.detail.retryable === true))))
      ) {
        blockers.push({ kind: "merge", id: card.id });
      }
    }
    const sessions = this.#db
      .select({ id: t.agentSession.id })
      .from(t.agentSession)
      .innerJoin(t.issue, eq(t.issue.id, t.agentSession.issueId))
      .where(
        and(
          eq(t.issue.projectId, thread.projectId),
          eq(t.issue.threadId, thread.id),
          or(
            inArray(t.agentSession.state, [...OPEN_SESSION_STATES]),
            and(eq(t.agentSession.writes, true), isNull(t.agentSession.finalizedAt)),
          ),
        ),
      )
      .orderBy(asc(t.agentSession.id))
      .all();
    for (const { id } of sessions) blockers.push({ kind: "worker_session", id });
    const wakes = this.#db
      .selectDistinct({ id: t.agentWake.triggerId })
      .from(t.agentWake)
      .innerJoin(t.event, eq(t.event.id, t.agentWake.triggerId))
      .where(
        and(
          eq(t.event.projectId, thread.projectId),
          or(
            eq(t.event.threadId, thread.id),
            and(isNull(t.event.threadId), eq(t.agentWake.agentId, thread.orchestratorId)),
          ),
          inArray(t.agentWake.state, ["queued", "running"]),
        ),
      )
      .orderBy(asc(t.agentWake.triggerId))
      .all();
    const wakeIds = new Set(wakes.map(({ id }) => id));
    // Decision answers have a separate durable outbox backed by their event
    // and completion marker. Read just identifiers, never message bodies.
    const answers = this.#db
      .select({ id: t.event.id })
      .from(t.event)
      .innerJoin(
        t.decision,
        eq(t.decision.id, sql`json_extract(${t.event.payload}, '$.body.decisionId')`),
      )
      .where(
        and(
          eq(t.event.projectId, thread.projectId),
          eq(t.event.threadId, thread.id),
          eq(t.event.type, "message.decision.answer"),
          eq(t.event.trust, "principal"),
          eq(t.decision.threadId, thread.id),
          or(
            and(eq(t.decision.status, "answered"), isNull(t.decision.executedAt)),
            // The answer has its own lifecycle even after the repository
            // effect succeeds or the card is withdrawn during the move.
            sql`EXISTS (
              SELECT 1 FROM event AS started
              WHERE started.project_id = ${t.event.projectId}
                AND started.thread_id = ${t.event.threadId}
                AND started.caused_by = ${t.event.id}
                AND started.type = 'decision.answer_started'
            )`,
          ),
          sql`NOT EXISTS (
          SELECT 1 FROM event AS marker
          WHERE marker.project_id = ${t.event.projectId}
            AND marker.thread_id = ${t.event.threadId}
            AND marker.caused_by = ${t.event.id}
            AND marker.type = 'decision.answer_processed'
        )`,
        ),
      )
      .orderBy(asc(t.event.seq))
      .all();
    for (const { id } of answers) wakeIds.add(id);
    for (const id of wakeIds) blockers.push({ kind: "wake", id });
    return blockers;
  }

  requireOpenThread(thread: ThreadRow, meta: ChangeMeta, operation: ThreadWorkOperation) {
    if (!isClosedThread(thread.status)) return;
    this.recordClosedThreadRejection(thread, meta, operation);
    throw new ToolFailure("conflict", "Reopen this thread before sending new work.");
  }

  recordClosedThreadRejection(thread: ThreadRow, meta: ChangeMeta, operation: ThreadWorkOperation) {
    this.#event(
      "thread.work_rejected",
      thread.projectId,
      { ...meta, threadId: thread.id },
      {
        operation,
        status: thread.status,
        reason: "thread_closed",
      },
    );
  }

  setThreadStatus(id: string, status: ThreadState): void {
    const thread = this.getThread(id);
    if (thread !== undefined && !isClosedThread(thread.status)) this.#writeThreadStatus(id, status);
  }

  #writeThreadStatus(id: string, status: ThreadState): void {
    this.#db
      .update(t.thread)
      .set({
        status: status === "hidden" ? "done" : status,
        hidden: status === "hidden",
        updatedAt: this.#clock.iso(),
      })
      .where(eq(t.thread.id, id))
      .run();
  }

  setChecklist(id: string, checklist: ChecklistUpdate): void {
    this.#db
      .update(t.thread)
      .set({ checklist: { ...checklist }, updatedAt: this.#clock.iso() })
      .where(eq(t.thread.id, id))
      .run();
  }

  // Issues and comments

  createIssue(input: NewIssue, meta: ChangeMeta): IssueRow {
    return this.#log.transaction(() => {
      const project = this.getProject(input.projectId);
      if (project === undefined) throw new Error("project disappeared");
      const team = this.teamForProject(project.id, input.teamId);
      const initial =
        input.statusId === undefined
          ? this.statusOfType(project.id, "backlog", team.id)
          : this.getStatus(project.id, input.statusId);
      if (!initial || initial.teamId !== team.id) {
        throw new ToolFailure("invalid_input", "The issue status must belong to its team.");
      }
      this.#db
        .update(t.project)
        .set({ nextIssueNumber: project.nextIssueNumber + 1 })
        .where(eq(t.project.id, project.id))
        .run();
      const now = this.#clock.iso();
      const row = this.#db
        .insert(t.issue)
        .values({
          id: this.#ids.next("iss"),
          projectId: project.id,
          teamId: team.id,
          number: project.nextIssueNumber,
          title: input.title,
          description: input.description ?? "",
          statusId: initial.id,
          priority: input.priority ?? 0,
          assigneeId: input.assigneeId ?? null,
          delegateId: input.delegateId ?? null,
          parentId: input.parentId ?? null,
          threadId: input.threadId,
          spec: input.spec === undefined ? null : { ...input.spec },
          branch: null,
          branchWorkerId: null,
          createdBy: meta.actor.id,
          createdAt: now,
          updatedAt: now,
        })
        .returning()
        .get();
      this.#event("issue.created", project.id, meta, { issue: issueView(row, project.key) });
      if (meta.actor.kind === "worker") this.recordWorkerMentions(row, null, row.description, meta);
      return row;
    });
  }

  listIssuesOfThread(threadId: string): IssueRow[] {
    return this.#db
      .select()
      .from(t.issue)
      .where(eq(t.issue.threadId, threadId))
      .orderBy(asc(t.issue.number))
      .all();
  }

  getIssue(id: string): IssueRow | undefined {
    return this.#db.select().from(t.issue).where(eq(t.issue.id, id)).get();
  }

  issueKey(row: IssueRow): string {
    const project = this.getProject(row.projectId);
    return `${project?.key ?? "?"}-${row.number}`;
  }

  /**
   * The issue that owns a branch, if any (02 P2). A branch stays with its issue
   * after a handoff, so the branches of earlier sessions count too.
   */
  issueOfBranch(branch: string): IssueRow | undefined {
    const current = this.#db.select().from(t.issue).where(eq(t.issue.branch, branch)).get();
    if (current !== undefined) return current;
    const session = this.#db
      .select({ issueId: t.agentSession.issueId })
      .from(t.agentSession)
      .where(eq(t.agentSession.branch, branch))
      .get();
    return session === undefined ? undefined : this.getIssue(session.issueId);
  }

  /** Prevent issue reopen and workspace preparation from passing an in-flight ref deletion. */
  async withClosedRecovery(issueId: string, cleanup: () => Promise<void>): Promise<void> {
    if (this.#closingRecovery.has(issueId) || this.#workspacePreparations.has(issueId)) return;
    this.#closingRecovery.add(issueId);
    try {
      await cleanup();
    } finally {
      this.#closingRecovery.delete(issueId);
    }
  }

  async withWorkspacePreparation<T>(issueId: string, prepare: () => Promise<T>): Promise<T> {
    this.#assertNotCleaning(issueId);
    this.#workspacePreparations.set(issueId, (this.#workspacePreparations.get(issueId) ?? 0) + 1);
    try {
      return await prepare();
    } finally {
      const remaining = (this.#workspacePreparations.get(issueId) ?? 1) - 1;
      if (remaining === 0) this.#workspacePreparations.delete(issueId);
      else this.#workspacePreparations.set(issueId, remaining);
    }
  }

  #assertNotCleaning(issueId: string): void {
    if (this.#closingRecovery.has(issueId)) {
      throw new ToolFailure(
        "conflict",
        "Issue recovery cleanup is running. Retry after it finishes.",
        true,
      );
    }
  }

  updateIssue(id: string, patch: IssuePatch, meta: ChangeMeta): IssueRow {
    if (patch.statusId !== undefined || patch.branch !== undefined || patch.teamId !== undefined)
      this.#assertNotCleaning(id);
    return this.#log.transaction(() => {
      const before = this.getIssue(id);
      if (before === undefined) throw new Error("issue disappeared");
      const team = this.teamForProject(
        before.projectId,
        patch.teamId ?? before.teamId ?? undefined,
      );
      const moving = team.id !== before.teamId;
      if (moving) {
        const blockingLabels = this.#db
          .select({ id: t.label.id })
          .from(t.issueLabel)
          .innerJoin(t.label, eq(t.issueLabel.labelId, t.label.id))
          .where(and(eq(t.issueLabel.issueId, id), ne(t.label.teamId, team.id)))
          .orderBy(asc(t.label.id))
          .all();
        if (blockingLabels.length > 0) {
          throw new ToolFailure(
            "invalid_input",
            `Remove labels from other teams before moving the issue: ${blockingLabels.map(({ id }) => id).join(", ")}.`,
          );
        }
      }
      let applied = patch;
      if (moving || patch.statusId !== undefined) {
        const requested = this.getStatus(before.projectId, patch.statusId ?? before.statusId);
        const suitable =
          requested && moving && requested.teamId !== team.id
            ? this.statusOfType(before.projectId, requested.type, team.id)
            : requested;
        if (!suitable || suitable.teamId !== team.id) {
          throw new ToolFailure("invalid_input", "The issue status must belong to its team.");
        }
        if (
          suitable.id !== before.statusId &&
          suitable.type === "canceled" &&
          this.#db
            .select({ id: t.link.id })
            .from(t.link)
            .where(and(eq(t.link.issueId, id), eq(t.link.kind, "pull_request")))
            .get() !== undefined
        ) {
          throw new ToolFailure(
            "invalid_input",
            "Remove the pull request link before canceling or marking the issue as a duplicate.",
          );
        }
        applied = { ...patch, teamId: team.id, statusId: suitable.id };
      }
      const changes: Record<string, { from: unknown; to: unknown }> = {};
      for (const [key, value] of Object.entries(applied) as [keyof IssuePatch, unknown][]) {
        if (value === undefined) continue;
        const from = before[key];
        if (JSON.stringify(from) !== JSON.stringify(value)) changes[key] = { from, to: value };
      }
      if (Object.keys(changes).length === 0) return before;
      const row = this.#db
        .update(t.issue)
        .set({ ...applied, updatedAt: this.#clock.iso() })
        .where(eq(t.issue.id, id))
        .returning()
        .get();
      this.#event("issue.updated", row.projectId, meta, {
        issueId: id,
        teamId: row.teamId,
        changes,
      });
      return row;
    });
  }

  addComment(
    input: { issueId: string; body: string; parentId?: string | undefined },
    meta: ChangeMeta,
  ): CommentRow {
    return this.#log.transaction(() => {
      const issue = this.getIssue(input.issueId);
      if (issue === undefined) throw new Error("issue disappeared");
      const row = this.#db
        .insert(t.comment)
        .values({
          id: this.#ids.next("cmt"),
          issueId: input.issueId,
          parentId: input.parentId ?? null,
          authorId: meta.actor.id,
          body: input.body,
          createdAt: this.#clock.iso(),
          editedAt: null,
        })
        .returning()
        .get();
      this.#event("comment.created", issue.projectId, meta, {
        commentId: row.id,
        issueId: row.issueId,
        ...(row.parentId === null ? {} : { parentId: row.parentId }),
        body: row.body,
      });
      if (meta.actor.kind === "worker") this.recordWorkerMentions(issue, row.id, row.body, meta);
      return row;
    });
  }

  private recordWorkerMentions(
    issue: IssueRow,
    commentId: string | null,
    body: string,
    meta: ChangeMeta,
  ) {
    const project = this.getProject(issue.projectId);
    if (project === undefined || this.getActor(meta.actor.id)?.kind !== "worker") return;
    const actors = mentionedActors(this, project, body);
    this.recordMentions(
      issue.id,
      commentId,
      actors.map(({ id }) => id),
      meta,
    );
  }

  getComment(id: string): CommentRow | undefined {
    return this.#db.select().from(t.comment).where(eq(t.comment.id, id)).get();
  }

  /** Oldest first; when requested, limit the read to the most recent comments. */
  listComments(issueId: string, latest?: number): CommentRow[] {
    if (latest !== undefined) {
      return this.#db
        .select()
        .from(t.comment)
        .where(eq(t.comment.issueId, issueId))
        .orderBy(desc(t.comment.createdAt), desc(t.comment.id))
        .limit(latest)
        .all()
        .reverse();
    }
    return this.#db
      .select()
      .from(t.comment)
      .where(eq(t.comment.issueId, issueId))
      .orderBy(asc(t.comment.createdAt), asc(t.comment.id))
      .all();
  }

  pageComments(issueId: string, { limit, cursor }: { limit: number; cursor?: string }) {
    const scope = eq(t.comment.issueId, issueId);
    const after =
      cursor === undefined
        ? undefined
        : this.#db
            .select({ id: t.comment.id, createdAt: t.comment.createdAt })
            .from(t.comment)
            .where(and(scope, eq(t.comment.id, cursor)))
            .get();
    if (cursor !== undefined && after === undefined) {
      throw new ToolFailure("invalid_input", "The cursor is not in this list.");
    }

    // Page the keys in storage before selecting any full comment bodies.
    const keys = this.#db
      .select({ id: t.comment.id })
      .from(t.comment)
      .where(
        and(
          scope,
          after === undefined
            ? undefined
            : or(
                gt(t.comment.createdAt, after.createdAt),
                and(eq(t.comment.createdAt, after.createdAt), gt(t.comment.id, after.id)),
              ),
        ),
      )
      .orderBy(asc(t.comment.createdAt), asc(t.comment.id))
      .limit(limit + 1)
      .all();
    const ids = keys.slice(0, limit).map(({ id }) => id);
    const rows =
      ids.length === 0
        ? []
        : this.#db
            .select()
            .from(t.comment)
            .where(and(scope, inArray(t.comment.id, ids)))
            .orderBy(asc(t.comment.createdAt), asc(t.comment.id))
            .all();
    return { rows, nextCursor: keys.length > limit ? (rows.at(-1)?.id ?? null) : null };
  }

  // Agent sessions

  createSession(
    input: {
      issueId: string;
      workerId: string;
      roleId: RoleId;
      model: string;
      effort: Effort | null;
      trigger: string;
      directiveCommentId: string | null;
      writes: boolean;
      branch: string | null;
      state: SessionState;
      runtime?: "ephemeral_read";
    },
    meta: ChangeMeta,
  ): SessionRow {
    this.#assertNotCleaning(input.issueId);
    return this.#log.transaction(() => {
      const issue = this.getIssue(input.issueId);
      if (issue === undefined) throw new Error("issue disappeared");
      const thread = issue.threadId === null ? undefined : this.getThread(issue.threadId);
      if (thread !== undefined && isClosedThread(thread.status))
        throw new ToolFailure("conflict", "Reopen this thread before starting a Worker.");
      const now = this.#clock.iso();
      const row = this.#db
        .insert(t.agentSession)
        .values({
          id: this.#ids.next("ses"),
          issueId: input.issueId,
          workerId: input.workerId,
          roleId: input.roleId,
          model: input.model,
          effort: input.effort,
          trigger: input.trigger,
          directiveCommentId: input.directiveCommentId,
          state: input.state,
          writes: input.writes,
          branch: input.branch,
          headSha: null,
          finalizedAt: null,
          result: null,
          createdAt: now,
          updatedAt: now,
        })
        .returning()
        .get();
      this.#event("session.created", issue.projectId, meta, {
        sessionId: row.id,
        issueId: row.issueId,
        workerId: row.workerId,
        roleId: row.roleId,
        model: row.model,
        effort: row.effort,
        state: row.state,
        writes: row.writes,
        branch: row.branch,
        ...(input.runtime === undefined ? {} : { runtime: input.runtime }),
      });
      return row;
    });
  }

  getSession(id: string): SessionRow | undefined {
    return this.#db.select().from(t.agentSession).where(eq(t.agentSession.id, id)).get();
  }

  /** Seed the Worker activity watchdog after startup recovery. */
  listActiveSessions(): SessionRow[] {
    return this.#db.select().from(t.agentSession).where(eq(t.agentSession.state, "active")).all();
  }

  /** A read projection, not a terminal transition or a lease release. */
  sessionView(row: SessionRow): SessionRow {
    const lastActivity = Date.parse(row.lastActivityAt ?? row.updatedAt);
    return row.state === "active" && this.#clock.now() - lastActivity >= WORKER_STALE_MS
      ? { ...row, state: "stale" }
      : row;
  }

  /** Dispatch success and a first real Worker activity can both establish that work started. */
  advanceIssueForSession(sessionId: string, meta: ChangeMeta): void {
    this.#log.transaction(() => {
      const session = this.getSession(sessionId);
      if (
        session === undefined ||
        session.startObserved ||
        session.state === "canceled" ||
        session.state === "error"
      )
        return;
      const issue = this.getIssue(session.issueId);
      if (issue === undefined) return;
      this.#db
        .update(t.agentSession)
        .set({ startObserved: true })
        .where(eq(t.agentSession.id, sessionId))
        .run();
      if (this.hasUnknownWorkerStart(sessionId)) {
        this.#log.append({
          ...meta,
          projectId: issue.projectId,
          type: "session.start_observed_after_unknown",
          payload: { issueId: issue.id, sessionId },
        });
      }
      const status = this.getStatus(issue.projectId, issue.statusId);
      if (status?.type !== "backlog" && status?.type !== "unstarted") return;
      const started = this.statusOfType(issue.projectId, "started", issue.teamId ?? undefined);
      if (started !== undefined) this.updateIssue(issue.id, { statusId: started.id }, meta);
    });
  }

  /** Retry only a confirmed start refusal or the latest prompt's confirmed refusal. */
  canRetryIssueDelegate(issue: IssueRow, workerId: string): boolean {
    const latest = this.#db
      .select({
        id: t.agentSession.id,
        trigger: t.agentSession.trigger,
        state: t.agentSession.state,
      })
      .from(t.agentSession)
      .where(and(eq(t.agentSession.issueId, issue.id), eq(t.agentSession.workerId, workerId)))
      .orderBy(desc(t.agentSession.id))
      .get();
    if (latest === undefined) return false;
    const eventScope = and(
      eq(t.event.projectId, issue.projectId),
      sql`json_extract(${t.event.payload}, '$.sessionId') = ${latest.id}`,
    );
    if (latest.trigger === "delegate" && latest.state === "error") {
      const canonical = this.#db
        .select({ id: t.event.id })
        .from(t.event)
        .where(and(eventScope, eq(t.event.type, "session.start_rejected")))
        .get();
      if (canonical !== undefined) return true;
      const refusal = this.#db
        .select({ id: t.event.id, postEventId: t.boardDispatch.postEventId })
        .from(t.event)
        .innerJoin(
          t.boardDispatch,
          and(
            eq(t.boardDispatch.sessionId, latest.id),
            eq(t.boardDispatch.source, "delegate"),
            eq(t.boardDispatch.postEventId, t.event.causedBy),
            sql`json_extract(${t.boardDispatch.recipe}, '$.kind') = 'start'`,
          ),
        )
        .where(
          and(
            eventScope,
            eq(t.event.type, "session.updated"),
            sql`json_extract(${t.event.payload}, '$.issueId') = ${issue.id}`,
            sql`json_type(${t.event.payload}, '$.confirmedStartRefusal') = 'true'`,
            sql`json_extract(${t.event.payload}, '$.state.to') = 'error'`,
          ),
        )
        .get();
      const proven = refusal === undefined ? undefined : this.#log.get(refusal.id)?.line;
      if (proven === undefined || refusal === undefined) return false;
      try {
        this.#log.savepoint(() => {
          this.#log.append({
            projectId: issue.projectId,
            threadId: proven.thread,
            actor: proven.actor,
            trust: proven.trust,
            type: "session.start_rejected",
            causedBy: refusal.postEventId,
            payload: { sessionId: latest.id, issueId: issue.id },
          });
        });
      } catch {
        console.warn("The engine could not backfill a confirmed Worker start refusal.");
      }
      return true;
    }
    const state = SessionState.safeParse(latest.state);
    if (!state.success || !isOpenSession(state.data)) return false;

    const attempt = this.#db
      .select({
        id: t.event.id,
        source: sql<string | null>`json_extract(${t.event.payload}, '$.source')`,
      })
      .from(t.event)
      .where(and(eventScope, eq(t.event.type, "session.prompt_attempted")))
      .orderBy(desc(t.event.seq))
      .get();
    // A mention must not reopen a delegate retry, including receipts written
    // by versions that did not put the source on the attempt event.
    if (!attempt || (attempt.source !== null && attempt.source !== "delegate")) return false;
    if (
      attempt.source === null &&
      this.#db
        .select({ id: t.boardDispatch.id })
        .from(t.boardDispatch)
        .where(
          and(
            eq(t.boardDispatch.sessionId, latest.id),
            eq(t.boardDispatch.source, "mention"),
            sql`json_extract(${t.boardDispatch.recipe}, '$.attemptId') = ${attempt.id}`,
          ),
        )
        .get() !== undefined
    )
      return false;
    // A late refusal may correct an unknown receipt, but not while the
    // exact attempt is still being settled. A receipt alone is not proof.
    const pendingBuffer = this.#db
      .select({ id: t.boardDispatch.id })
      .from(t.boardDispatch)
      .where(
        and(
          eq(t.boardDispatch.sessionId, latest.id),
          eq(t.boardDispatch.source, "delegate"),
          sql`json_extract(${t.boardDispatch.recipe}, '$.kind') = 'prompt'`,
          sql`json_extract(${t.boardDispatch.recipe}, '$.attemptId') = ${attempt.id}`,
          ne(t.boardDispatch.phase, "settled"),
        ),
      )
      .get();
    if (pendingBuffer !== undefined) return false;
    const exactAttempt = and(
      eventScope,
      eq(t.event.causedBy, attempt.id),
      sql`json_extract(${t.event.payload}, '$.issueId') = ${issue.id}`,
    );
    const rejected = this.#db
      .select({ id: t.event.id })
      .from(t.event)
      .where(and(exactAttempt, eq(t.event.type, "session.prompt_rejected")))
      .get();
    if (rejected !== undefined) return true;
    // Independent Worker proof can survive a failed optional rejection audit.
    // Require the explicit delegate source, not a mention or a legacy attempt.
    if (attempt.source !== "delegate") return false;
    return (
      this.#db
        .select({ id: t.event.id })
        .from(t.event)
        .where(
          and(
            exactAttempt,
            eq(t.event.type, "session.prompt_refused"),
            eq(t.event.actorKind, "worker"),
            eq(t.event.actorId, workerId),
            sql`json_extract(${t.event.payload}, '$.reason') = 'repeated_failure'`,
          ),
        )
        .get() !== undefined
    );
  }

  /** Oldest first, as `decideWorkerCall` expects (02 P2). */
  listSessions(issueId: string): SessionRow[] {
    return this.#db
      .select()
      .from(t.agentSession)
      .where(eq(t.agentSession.issueId, issueId))
      .orderBy(asc(t.agentSession.createdAt), asc(t.agentSession.id))
      .all();
  }

  setWorkerQuestionResult(id: string, result: Record<string, unknown> | null): void {
    this.#db.update(t.agentSession).set({ result }).where(eq(t.agentSession.id, id)).run();
  }

  chainLimitedWorkerNotices(issue: IssueRow, ids: readonly string[]): Set<string> {
    if (ids.length === 0) return new Set();
    const sessionId = sql<string>`json_extract(${t.event.payload}, '$.sessionId')`;
    const rows = this.#db
      .selectDistinct({ sessionId })
      .from(t.event)
      .where(
        and(
          eq(t.event.projectId, issue.projectId),
          eq(t.event.type, "session.wake_blocked"),
          sql`json_extract(${t.event.payload}, '$.issueId') = ${issue.id}`,
          sql`json_extract(${t.event.payload}, '$.reason') = 'agent_chain_limit'`,
          inArray(sessionId, [...ids]),
        ),
      )
      .all();
    return new Set(rows.map((row) => row.sessionId));
  }

  setSessionState(
    id: string,
    state: SessionState,
    meta: ChangeMeta & { projectId: string },
    detail?: { confirmedStartRefusal: true },
  ) {
    this.#log.transaction(() => {
      const before = this.getSession(id);
      if (before === undefined) throw new Error("session disappeared");
      if (before.state === state) return;
      if (!OPEN_SESSION_STATES.some((open) => open === before.state) && isOpenSession(state))
        throw new ToolFailure("conflict", "Terminal sessions cannot be reopened.");
      this.#db
        .update(t.agentSession)
        .set({
          state,
          updatedAt: this.#clock.iso(),
          ...(before.state === "awaitingInput" && before.result?.status === "needs_input"
            ? { result: null }
            : {}),
        })
        .where(eq(t.agentSession.id, id))
        .run();
      if (
        before.state === "pending" &&
        (state === "active" || state === "complete" || state === "awaitingInput")
      )
        this.advanceIssueForSession(id, meta);
      this.#event("session.updated", meta.projectId, meta, {
        sessionId: id,
        issueId: before.issueId,
        state: { from: before.state, to: state },
        ...(state === "error" && detail?.confirmedStartRefusal === true
          ? { confirmedStartRefusal: true }
          : {}),
      });
    });
  }

  /**
   * 04 §4 step 5, 02 P2: the finalization record of a branch-writing session,
   * which releases the issue's branch. It is written once.
   */
  finalizeSession(
    id: string,
    meta: ChangeMeta & { projectId: string },
    detail?: {
      headSha: string | null;
      unpushedRef?: string;
      filesChanged: string[];
      verifiedRunnerPreparingSeq?: number;
      remoteConflict?: boolean;
      publicationRefused?: NonNullable<FinishRow["publicationRefusal"]>;
    },
  ) {
    this.#log.transaction(() => {
      const before = this.getSession(id);
      if (before === undefined) throw new Error("session disappeared");
      if (before.finalizedAt !== null) return;
      const now = this.#clock.iso();
      this.#db
        .update(t.agentSession)
        .set({
          finalizedAt: now,
          updatedAt: now,
          ...(detail === undefined ? {} : { headSha: detail.headSha }),
        })
        .where(eq(t.agentSession.id, id))
        .run();
      this.#db
        .update(t.workerFinish)
        .set({ checkpointsPending: true })
        .where(eq(t.workerFinish.sessionId, id))
        .run();
      const preparingSeq = detail?.verifiedRunnerPreparingSeq;
      if (before.writes && preparingSeq !== undefined) {
        // Private receipt; do not add evidence or fingerprints to the public event.
        const key = `worker-runner-quiet:${id}:${preparingSeq}`;
        this.#db
          .insert(t.externalEffect)
          .values({
            key,
            projectId: meta.projectId,
            inputHash: createHash("sha256").update(key).digest("hex"),
            result: {
              disposition: "runner_owner_matched",
              sessionId: id,
              issueId: before.issueId,
              preparingSeq,
            },
            createdAt: now,
          })
          .onConflictDoNothing()
          .run();
      }
      this.#event("session.finalized", meta.projectId, meta, {
        sessionId: id,
        issueId: before.issueId,
        headSha: detail === undefined ? before.headSha : detail.headSha,
        ...(detail === undefined
          ? {}
          : {
              filesChanged: detail.filesChanged,
              ...(detail.unpushedRef === undefined ? {} : { unpushedRef: detail.unpushedRef }),
              ...(detail.remoteConflict ? { remoteConflict: true } : {}),
              ...(detail.publicationRefused
                ? { publicationRefused: detail.publicationRefused }
                : {}),
            }),
      });
    });
  }

  /** Private append-only evidence, recorded inside the prepared event transaction. */
  recordRunnerPreparation(
    projectId: string,
    sessionId: string,
    issueId: string,
    owner: string,
    generation: string,
  ): void {
    const session = this.getSession(sessionId);
    const issue = this.getIssue(issueId);
    const key = `worker-runner-preparation:${sessionId}`;
    if (
      !session?.writes ||
      session.issueId !== issueId ||
      issue?.projectId !== projectId ||
      !isPreparationOwner(owner) ||
      !isGeneration(generation) ||
      this.getExternal(key)
    )
      throw new ToolFailure(
        "conflict",
        "The Runner preparation evidence is invalid or already exists.",
      );
    this.#db
      .insert(t.externalEffect)
      .values({
        key,
        projectId,
        inputHash: createHash("sha256").update(key).digest("hex"),
        result: { sessionId, issueId, owner, generation },
        createdAt: this.#clock.iso(),
      })
      .run();
  }

  claimExternal(
    key: string,
    inputHash: string,
    repository?: {
      projectId: string;
      repo: string;
      baseBranch?: string;
      attempt?: string;
      expectedHead?: string;
    },
  ) {
    if (key.startsWith("worker-runner-preparation:"))
      throw new ToolFailure("conflict", "Preparation evidence is immutable.");
    return this.#log.transaction(() => {
      if (repository !== undefined) {
        const project = this.getProject(repository.projectId);
        if (
          project?.settings.repo !== repository.repo ||
          (repository.baseBranch !== undefined &&
            (project.settings.baseBranch ?? "main") !== repository.baseBranch)
        ) {
          throw new ToolFailure(
            "forbidden",
            "The repository effect does not match the project's current repository connection.",
          );
        }
      }
      const before = this.getExternal(key);
      if (before !== undefined) return { fresh: false as const, ...before };
      this.#db
        .insert(t.externalEffect)
        .values({
          key,
          inputHash,
          createdAt: this.#clock.iso(),
          projectId: repository?.projectId ?? null,
          attempt: repository?.attempt ?? null,
          expectedHead: repository?.expectedHead ?? null,
          result: null,
        })
        .run();
      return {
        fresh: true as const,
        attempt: repository?.attempt ?? null,
        expectedHead: repository?.expectedHead ?? null,
        inputHash,
        result: null,
      };
    });
  }

  recordWorkerInstructionOutcome(
    scope: { projectId: string; sessionId: string },
    instruction: { id: string; attemptId?: string },
    disposition: "processed" | "queued_result_blocked" | "submitted_result_blocked" | "not_sent",
  ): void {
    const key = `worker-instruction:${scope.sessionId}:${instruction.id}`;
    this.#db
      .insert(t.externalEffect)
      .values({
        key,
        projectId: scope.projectId,
        inputHash: createHash("sha256").update(key).digest("hex"),
        result: { ...instruction, disposition },
        createdAt: this.#clock.iso(),
      })
      .onConflictDoNothing()
      .run();
  }

  getExternal(key: string) {
    return this.#db.select().from(t.externalEffect).where(eq(t.externalEffect.key, key)).get();
  }

  releaseExternal(key: string): void {
    this.#db
      .delete(t.externalEffect)
      .where(and(eq(t.externalEffect.key, key), isNull(t.externalEffect.result)))
      .run();
  }

  /** Used only after the host proves the recorded PR is closed and unmerged. */
  replaceClosedPullClaim(key: string, prior: number): boolean {
    const stored = this.getExternal(key);
    if (!key.startsWith("pull-open:") || stored?.result?.number !== prior) return false;
    return (
      this.#db
        .delete(t.externalEffect)
        .where(and(eq(t.externalEffect.key, key), eq(t.externalEffect.inputHash, stored.inputHash)))
        .run().changes === 1
    );
  }

  finishExternal(key: string, result: Record<string, unknown>) {
    if (key.startsWith("worker-runner-preparation:"))
      throw new ToolFailure("conflict", "Preparation evidence is immutable.");
    this.#db.update(t.externalEffect).set({ result }).where(eq(t.externalEffect.key, key)).run();
  }

  listIssuePulls(issueId: string, repo: string, urls?: readonly string[]): IssuePullRow[] {
    if (urls?.length === 0) return [];
    return this.#db
      .select()
      .from(t.issuePull)
      .where(
        and(
          eq(t.issuePull.issueId, issueId),
          eq(t.issuePull.repo, repo),
          urls === undefined ? undefined : inArray(t.issuePull.url, urls),
        ),
      )
      .orderBy(asc(t.issuePull.pr))
      .all();
  }

  listPullLinks(repo: string, pr: number): IssuePullRow[] {
    return this.#db
      .select()
      .from(t.issuePull)
      .where(and(eq(t.issuePull.repo, repo), eq(t.issuePull.pr, pr)))
      .all();
  }

  pullLink(issueId: string, repo: string, pr: number): IssuePullRow | undefined {
    return this.#db
      .select()
      .from(t.issuePull)
      .where(
        and(eq(t.issuePull.issueId, issueId), eq(t.issuePull.repo, repo), eq(t.issuePull.pr, pr)),
      )
      .get();
  }

  /** A durable revision independent of the clock or the current status value. */
  issueStatusRevision(issue: IssueRow): string {
    return (
      this.#db
        .select({ id: t.event.id })
        .from(t.event)
        .where(
          and(
            eq(t.event.projectId, issue.projectId),
            eq(t.event.type, "issue.updated"),
            sql`json_extract(${t.event.payload}, '$.issueId') = ${issue.id}`,
            sql`json_type(${t.event.payload}, '$.changes.statusId') IS NOT NULL`,
          ),
        )
        .orderBy(desc(t.event.seq))
        .get()?.id ?? issue.id
    );
  }

  setPullStatusBasis(issueId: string, repo: string, pr: number, statusBasis: string): void {
    this.#db
      .update(t.issuePull)
      .set({ statusBasis })
      .where(
        and(eq(t.issuePull.issueId, issueId), eq(t.issuePull.repo, repo), eq(t.issuePull.pr, pr)),
      )
      .run();
  }

  /** An issue status revision covers all its managed PR links, including retained links after a repository switch. */
  advanceIssuePullStatusBases(issueId: string, expected: string, next: string): void {
    this.#db
      .update(t.issuePull)
      .set({ statusBasis: next })
      .where(and(eq(t.issuePull.issueId, issueId), eq(t.issuePull.statusBasis, expected)))
      .run();
  }

  linkChangeCursor(projectId: string): number {
    return (
      this.#db
        .select({ seq: t.event.seq })
        .from(t.event)
        .where(eq(t.event.projectId, projectId))
        .orderBy(desc(t.event.seq))
        .get()?.seq ?? 0
    );
  }

  pullObservationsChanged(
    issue: IssueRow,
    repo: string,
    cursor: number,
    pulls: readonly { pull: IssuePullRow; link: LinkRow }[],
  ): boolean {
    return (
      this.#db
        .select({ seq: t.event.seq })
        .from(t.event)
        .where(
          and(
            eq(t.event.projectId, issue.projectId),
            gt(t.event.seq, cursor),
            sql`json_extract(${t.event.payload}, '$.issueId') = ${issue.id}`,
            or(
              and(
                eq(t.event.type, "issue.pull_linked"),
                sql`json_extract(${t.event.payload}, '$.repo') = ${repo}`,
                sql`EXISTS (
                  SELECT 1 FROM json_each(${JSON.stringify(
                    pulls.map(({ pull }) => [pull.pr, pull.state, pull.headSha]),
                  )}) AS current_pull
                  WHERE json_extract(current_pull.value, '$[0]') = json_extract(${t.event.payload}, '$.pr')
                    AND (json_extract(current_pull.value, '$[1]') != json_extract(${t.event.payload}, '$.state')
                      OR json_extract(current_pull.value, '$[2]') != json_extract(${t.event.payload}, '$.headSha'))
                )`,
              ),
              and(
                eq(t.event.type, "link.state_updated"),
                sql`json_extract(${t.event.payload}, '$.linkId') IN (
                  SELECT value FROM json_each(${JSON.stringify(pulls.map(({ link }) => link.id))})
                )`,
              ),
            ),
          ),
        )
        .get() !== undefined
    );
  }

  linkRemovedAfter(issue: IssueRow, url: string, cursor: number): boolean {
    const urlHash = createHash("sha256").update(url).digest("hex");
    return (
      this.#db
        .select({ seq: t.event.seq })
        .from(t.event)
        .where(
          and(
            eq(t.event.projectId, issue.projectId),
            gt(t.event.seq, cursor),
            eq(t.event.type, "link.removed"),
            sql`json_extract(${t.event.payload}, '$.issueId') = ${issue.id}`,
            sql`json_extract(${t.event.payload}, '$.urlHash') = ${urlHash}`,
          ),
        )
        .get() !== undefined
    );
  }

  pullLinkQualificationChangedAfter(issue: IssueRow, url: string, cursor: number): boolean {
    if (this.linkRemovedAfter(issue, url, cursor)) return true;
    const link = this.findIssueLink(issue.id, url);
    if (link === undefined) return false;
    // The link ID stays stable across edits. Compare each board upsert with its
    // predecessor so even a later edit restoring the original tuple is fenced.
    return (
      this.#db
        .select({ seq: t.event.seq })
        .from(t.event)
        .where(
          and(
            eq(t.event.projectId, issue.projectId),
            gt(t.event.seq, cursor),
            eq(t.event.type, "link.upserted"),
            eq(t.event.actorKind, "human"),
            sql`json_extract(${t.event.payload}, '$.issueId') = ${issue.id}`,
            sql`json_extract(${t.event.payload}, '$.linkId') = ${link.id}`,
            sql`json_array(
              json_extract(${t.event.payload}, '$.kind'),
              json_extract(${t.event.payload}, '$.relation')
            ) IS NOT (
              SELECT json_array(
                json_extract(previous.payload, '$.kind'),
                json_extract(previous.payload, '$.relation')
              )
              FROM event AS previous
              WHERE previous.project_id = ${issue.projectId}
                AND previous.type = 'link.upserted'
                AND previous.seq < ${t.event.seq}
                AND json_extract(previous.payload, '$.issueId') = ${issue.id}
                AND json_extract(previous.payload, '$.linkId') = ${link.id}
              ORDER BY previous.seq DESC LIMIT 1
            )`,
          ),
        )
        .get() !== undefined
    );
  }

  /** A stored UI timestamp is usable only when the latest matching check observed these values. */
  verifiedPullCheckIds(issue: IssueRow, links: readonly LinkRow[]): Set<string> {
    const candidates = links.filter(
      (link) =>
        typeof link.externalState?.checkedAt === "string" &&
        Number.isFinite(Date.parse(link.externalState.checkedAt)),
    );
    if (candidates.length === 0) return new Set();
    const matches = this.#db
      .select({ id: t.link.id })
      .from(t.link)
      .where(
        and(
          eq(t.link.issueId, issue.id),
          inArray(
            t.link.id,
            candidates.map(({ id }) => id),
          ),
          // v23's existing (project_id, type, ...) prefix excludes unrelated events
          // even for legacy check records without a linkId or a recent check time.
          sql`(
            SELECT CASE
              WHEN json_type(checked.payload, '$.state') IS NULL
                AND json_type(checked.payload, '$.headSha') IS NULL THEN 1
              WHEN json_extract(checked.payload, '$.state') = json_extract(${t.link.externalState}, '$.state')
                AND json_extract(checked.payload, '$.headSha') = json_extract(${t.link.externalState}, '$.headSha')
                AND (json_type(checked.payload, '$.repo') IS NULL
                  OR json_extract(checked.payload, '$.repo') = json_extract(${t.link.externalState}, '$.repo'))
                AND (json_type(checked.payload, '$.pr') IS NULL
                  OR json_extract(checked.payload, '$.pr') = json_extract(${t.link.externalState}, '$.pr'))
                THEN 1
              ELSE 0
            END
            FROM event AS checked INDEXED BY event_decision_memory_evidence
            WHERE checked.project_id = ${issue.projectId}
              AND checked.type = 'issue.pull_linked'
              AND json_extract(checked.payload, '$.issueId') = ${issue.id}
              AND json_extract(checked.payload, '$.url') = ${t.link.url}
              AND json_extract(checked.payload, '$.checkedAt') = json_extract(${t.link.externalState}, '$.checkedAt')
              AND (
                json_extract(checked.payload, '$.linkId') = ${t.link.id}
                OR (
                  json_type(checked.payload, '$.linkId') IS NULL AND EXISTS (
                    SELECT 1 FROM event AS upserted
                    WHERE upserted.seq = checked.seq - 1
                      AND upserted.project_id = checked.project_id
                      AND upserted.type = 'link.upserted'
                      AND json_extract(upserted.payload, '$.issueId') = ${issue.id}
                      AND json_extract(upserted.payload, '$.linkId') = ${t.link.id}
                  )
                )
              )
            -- A newer check can share the same timestamp. Do not fall back to
            -- older evidence when the latest observation disagrees.
            ORDER BY checked.seq DESC
            LIMIT 1
          ) = 1`,
        ),
      )
      .all();
    return new Set(matches.map(({ id }) => id));
  }

  recordPullCompletionBlocked(
    issue: IssueRow,
    url: string,
    revision: string,
    meta: ChangeMeta,
  ): void {
    const link = this.findIssueLink(issue.id, url);
    if (link === undefined) return;
    const recorded = this.#db
      .select({ id: t.event.id })
      .from(t.event)
      .where(
        and(
          eq(t.event.projectId, issue.projectId),
          eq(t.event.type, "link.completion_blocked"),
          sql`json_extract(${t.event.payload}, '$.linkId') = ${link.id}`,
          sql`json_extract(${t.event.payload}, '$.statusRevision') = ${revision}`,
        ),
      )
      .get();
    if (recorded === undefined)
      this.#event("link.completion_blocked", issue.projectId, meta, {
        issueId: issue.id,
        linkId: link.id,
        statusRevision: revision,
        reason: "issue_status_changed",
      });
  }

  blockedPullCompletionIds(issue: IssueRow, links: readonly LinkRow[]): Set<string> {
    const ids = links
      .filter(
        ({ relation, externalState }) => relation === "closes" && externalState?.state === "merged",
      )
      .map(({ id }) => id);
    if (ids.length === 0) return new Set();
    const status = this.getStatus(issue.projectId, issue.statusId);
    if (status === undefined || status.type === "completed" || status.type === "canceled")
      return new Set();
    const revision = this.issueStatusRevision(issue);
    const linkId = sql<string>`json_extract(${t.event.payload}, '$.linkId')`;
    const rows = this.#db
      .selectDistinct({ linkId })
      .from(t.event)
      .where(
        and(
          eq(t.event.projectId, issue.projectId),
          eq(t.event.type, "link.completion_blocked"),
          sql`json_extract(${t.event.payload}, '$.issueId') = ${issue.id}`,
          sql`json_extract(${t.event.payload}, '$.reason') = 'issue_status_changed'`,
          sql`json_extract(${t.event.payload}, '$.statusRevision') = ${revision}`,
          inArray(linkId, ids),
        ),
      )
      .all();
    return new Set(rows.map((row) => row.linkId));
  }

  linkPull(
    input: Omit<IssuePullRow, "statusBasis">,
    meta: ChangeMeta & { projectId: string },
    checkedAt?: string,
  ): Omit<IssuePullRow, "statusBasis"> {
    return this.#log.transaction(() => {
      const prior = this.pullLink(input.issueId, input.repo, input.pr);
      const priorCheck =
        prior === undefined || prior.url === input.url
          ? undefined
          : this.findIssueLink(input.issueId, prior.url)?.externalState?.checkedAt;
      const timestamp = checkedAt ?? (typeof priorCheck === "string" ? priorCheck : undefined);
      const linked = this.#db
        .insert(t.issuePull)
        .values(input)
        .onConflictDoUpdate({
          target: [t.issuePull.issueId, t.issuePull.repo, t.issuePull.pr],
          set: {
            url: input.url,
            relation: input.relation,
            state: input.state,
            headSha: input.headSha,
          },
        })
        .returning()
        .get();
      const mirror = this.upsertLink(
        input.issueId,
        {
          kind: "pull_request",
          url: linked.url,
          relation: linked.relation,
          externalState: {
            repo: linked.repo,
            pr: linked.pr,
            state: linked.state,
            headSha: linked.headSha,
          },
        },
        meta,
        timestamp,
      );
      const { statusBasis: _basis, ...view } = linked;
      this.#event("issue.pull_linked", meta.projectId, meta, {
        ...view,
        ...(checkedAt === undefined ? {} : { checkedAt, linkId: mirror.id }),
      });
      return view;
    });
  }

  pinSessionPublication(
    sessionId: string,
    anchor: NonNullable<SessionRow["publicationAnchor"]>,
  ): void {
    this.#db
      .update(t.agentSession)
      .set({ publicationAnchor: anchor })
      .where(
        and(
          eq(t.agentSession.id, sessionId),
          eq(t.agentSession.writes, true),
          isNull(t.agentSession.publicationAnchor),
        ),
      )
      .run();
  }

  beginFinish(
    sessionId: string,
    outcome: FinishRow["outcome"],
    consumed: string[] = [],
    retainOnly = false,
  ): FinishRow {
    this.#db
      .insert(t.workerFinish)
      .values({
        sessionId,
        outcome,
        consumed,
        retainOnly,
        rejected: false,
        plan: null,
        proposal: null,
      })
      .onConflictDoNothing()
      .run();
    const row = this.getFinish(sessionId);
    if (row === undefined) throw new Error("Worker finalization record is missing.");
    return row;
  }

  getFinish(sessionId: string): FinishRow | undefined {
    return this.#db
      .select()
      .from(t.workerFinish)
      .where(eq(t.workerFinish.sessionId, sessionId))
      .get();
  }

  pendingCheckpointCleanups(): string[] {
    return this.#db
      .select({ id: t.workerFinish.sessionId })
      .from(t.workerFinish)
      .where(eq(t.workerFinish.checkpointsPending, true))
      .all()
      .map(({ id }) => id);
  }

  updateFinish(
    sessionId: string,
    patch: Partial<
      Pick<
        FinishRow,
        | "rejected"
        | "plan"
        | "proposal"
        | "checkpointsPending"
        | "retainOnly"
        | "publicationRefusal"
        | "outcome"
      >
    >,
  ): void {
    this.#db.update(t.workerFinish).set(patch).where(eq(t.workerFinish.sessionId, sessionId)).run();
  }

  unfinished(): { session: SessionRow; finish: FinishRow | null }[] {
    return this.#db
      .select({ session: t.agentSession, finish: t.workerFinish })
      .from(t.agentSession)
      .leftJoin(t.workerFinish, eq(t.workerFinish.sessionId, t.agentSession.id))
      .where(
        and(
          eq(t.agentSession.writes, true),
          or(
            isNull(t.agentSession.finalizedAt),
            and(
              isNotNull(t.workerFinish.sessionId),
              inArray(t.agentSession.state, ["active", "pending", "awaitingInput", "stale"]),
            ),
          ),
        ),
      )
      .orderBy(asc(t.agentSession.createdAt), asc(t.agentSession.id))
      .all();
  }

  finalizedWorkerHolds(reasons: string[]): FinishRow[] {
    return this.#db
      .select({ finish: t.workerFinish })
      .from(t.workerFinish)
      .innerJoin(t.agentSession, eq(t.agentSession.id, t.workerFinish.sessionId))
      .where(
        and(
          eq(t.agentSession.writes, true),
          isNotNull(t.agentSession.finalizedAt),
          inArray(t.agentSession.state, ["canceled", "error"]),
          eq(t.workerFinish.retainOnly, true),
          inArray(sql<string>`json_extract(${t.workerFinish.proposal}, '$.holdReason')`, reasons),
        ),
      )
      .all()
      .map(({ finish }) => finish);
  }

  listClosedRecoveryIssues(): IssueRow[] {
    return this.#db
      .selectDistinct({ issue: t.issue })
      .from(t.issue)
      .innerJoin(t.issueUnpushed, eq(t.issueUnpushed.issueId, t.issue.id))
      .innerJoin(
        t.status,
        and(eq(t.status.projectId, t.issue.projectId), eq(t.status.id, t.issue.statusId)),
      )
      .where(inArray(t.status.type, ["completed", "canceled"]))
      .all()
      .map(({ issue }) => issue);
  }

  listUnpushed(issueId: string) {
    return this.#db
      .select()
      .from(t.issueUnpushed)
      .where(eq(t.issueUnpushed.issueId, issueId))
      .orderBy(asc(t.issueUnpushed.ref))
      .all();
  }

  recordUnpushed(issueId: string, ref: string, sha: string) {
    this.#db.insert(t.issueUnpushed).values({ issueId, ref, sha }).onConflictDoNothing().run();
  }

  preservedDiscardState(projectId: string, issueId: string, ref: string, sha: string) {
    const key = effectKey("preserved-ref-discard", projectId, issueId, ref, sha);
    const receipt = this.getExternal(key);
    if (
      receipt?.result === null ||
      receipt?.result?.phase === "git_deleted" ||
      receipt?.result?.phase === "workspace_removed"
    )
      return "pending";
    if (receipt?.result?.discarded === true) return "discarded";
    if (receipt?.result?.retired === true) return "retired";
    return "none";
  }

  /** A decision must not be issued after automatic cleanup admitted a deletion. */
  assertPreservedDiscardRequestAvailable(issueId: string): void {
    this.#assertNotCleaning(issueId);
  }

  /** Private terminal receipt, committed together with the held session release. */
  recordBudgetWriteCancel(
    projectId: string,
    sessionId: string,
    hold: { causeSeq: number; requestedAt: string; state: string; generation: number | null },
    head: string,
    generation: string,
  ) {
    const row = this.getSession(sessionId);
    if (!row?.writes || row.state !== "canceled" || row.finalizedAt === null)
      throw new ToolFailure("conflict", "The held session is not finalized.");
    const key = `worker-budget-canceled:${sessionId}`;
    this.#db
      .insert(t.externalEffect)
      .values({
        key,
        projectId,
        inputHash: createHash("sha256").update(key).digest("hex"),
        result: {
          ...hold,
          head,
          runnerGeneration: generation,
          issueId: row.issueId,
          finalizedAt: row.finalizedAt,
        },
        createdAt: this.#clock.iso(),
      })
      .run();
  }

  #isBudgetCanceledRef(issue: IssueRow, ref: string, sha: string): boolean {
    const prefix = "refs/cow/unpushed/";
    if (!ref.startsWith(prefix)) return false;
    const id = ref.slice(prefix.length);
    const row = this.getSession(id);
    const receipt = this.getExternal(`worker-budget-canceled:${id}`);
    const proof = receipt?.result;
    const preparation = this.getExternal(`worker-runner-preparation:${id}`);
    const hold = this.#db
      .select()
      .from(t.projectBudgetSessionHold)
      .where(
        and(
          eq(t.projectBudgetSessionHold.projectId, issue.projectId),
          eq(t.projectBudgetSessionHold.sessionId, id),
        ),
      )
      .get();
    return Boolean(
      row?.writes &&
        row.issueId === issue.id &&
        row.state === "canceled" &&
        row.finalizedAt !== null &&
        row.headSha === null &&
        receipt?.projectId === issue.projectId &&
        proof?.issueId === issue.id &&
        proof?.head === sha &&
        proof?.finalizedAt === row.finalizedAt &&
        preparation?.projectId === issue.projectId &&
        preparation.result?.issueId === issue.id &&
        isGeneration(proof?.runnerGeneration) &&
        preparation.result?.generation === proof.runnerGeneration &&
        this.listUnpushed(issue.id).some((entry) => entry.ref === ref && entry.sha === sha) &&
        hold &&
        proof?.causeSeq === hold.causeSeq &&
        proof?.requestedAt === hold.requestedAt &&
        proof?.state === hold.state &&
        proof?.generation === hold.generation,
    );
  }

  /** The owner may keep an exact ref even after closing the issue. */
  protectsPreservedRefFromClosedCleanup(issue: IssueRow, ref: string, sha: string): boolean {
    if (this.preservedDiscardState(issue.projectId, issue.id, ref, sha) !== "none") return true;
    if (this.#isBudgetCanceledRef(issue, ref, sha)) return true;
    if (issue.threadId === null) return false;
    const owner = this.getProject(issue.projectId)?.ownerId;
    return this.listDecisions(issue.threadId).some((card) => {
      if (
        card.issueId !== issue.id ||
        (card.status !== "open" &&
          !(
            card.status === "answered" &&
            card.chosen === 0 &&
            card.answerTrust === "principal" &&
            card.answeredBy === owner
          ))
      )
        return false;
      const request = DecisionRequestShape.safeParse(card.request);
      const action = request.success ? request.data.action : undefined;
      return (
        action?.type === "preserved_ref.discard" &&
        action.issueId === issue.id &&
        action.ref === ref &&
        action.sha === sha
      );
    });
  }

  hasPendingPreservedDiscard(projectId: string, issueId: string, ref: string, sha: string) {
    return this.preservedDiscardState(projectId, issueId, ref, sha) === "pending";
  }

  recordRunnerCheckpointAlias(
    issue: IssueRow,
    sessionId: string,
    source: string,
    alias: string,
    sha: string,
    state: "authorized" | "verified",
  ) {
    this.#log.transaction(() => {
      const system = this.getActorByHandle(ENGINE_SYSTEM_HANDLE);
      if (system?.kind !== "system") throw new Error("The engine system actor is unavailable.");
      const session = this.getSession(sessionId);
      if (session?.issueId !== issue.id || !session.writes)
        throw new ToolFailure("conflict", "The checkpoint does not belong to the Worker issue.");
      const records = this.#log.list({
        projectId: issue.projectId,
        sessionId,
        types: ["session.checkpoint_alias"],
      });
      const matches = (record: (typeof records)[number], phase: typeof state) => {
        const data = record.line.payload;
        return (
          data.issueId === issue.id &&
          data.source === source &&
          data.alias === alias &&
          data.sha === sha &&
          data.state === phase
        );
      };
      if (
        state === "authorized" &&
        !this.listWorkerCheckpoints(issue).some(
          (entry) => entry.ref === source && entry.sha === sha,
        )
      )
        throw new ToolFailure("conflict", "The retained checkpoint is no longer available.");
      if (state === "verified" && !records.some((record) => matches(record, "authorized")))
        throw new ToolFailure("conflict", "The checkpoint transfer was not authorized.");
      if (records.some((record) => matches(record, state))) return;
      this.#event(
        "session.checkpoint_alias",
        issue.projectId,
        {
          threadId: issue.threadId,
          actor: { kind: "system", id: system.id },
          trust: "relay",
        },
        { issueId: issue.id, sessionId, source, alias, sha, state },
      );
    });
  }

  listVerifiedRunnerCheckpoints(sessionId: string): VerifiedCheckpointAlias[] {
    const session = this.getSession(sessionId);
    const issue = session && this.getIssue(session.issueId);
    if (
      !session?.writes ||
      session.finalizedAt !== null ||
      session.branch === null ||
      session.publicationAnchor === null ||
      issue?.branch !== session.branch
    )
      return [];

    const historyLimit = MAX_CHECKPOINTS * 2;
    const records = this.#log.list({
      projectId: issue.projectId,
      issueId: issue.id,
      sessionId,
      types: ["session.checkpoint_alias"],
      limit: historyLimit + 1,
    });
    if (records.length > historyLimit) return [];
    const byAlias = new Map<string, { approved: VerifiedCheckpointAlias; verified: boolean }>();
    for (const { line } of records) {
      const { source, alias, sha, state } = line.payload;
      if (
        line.actor.kind !== "system" ||
        line.trust !== "relay" ||
        typeof source !== "string" ||
        typeof alias !== "string" ||
        typeof sha !== "string" ||
        !GitSha.safeParse(sha).success
      )
        continue;
      const slot = Number(alias.slice(alias.lastIndexOf("/") + 1));
      if (!Number.isInteger(slot) || slot < 0 || slot >= MAX_CHECKPOINTS) continue;
      if (alias !== checkpointAlias(sessionId, slot)) continue;
      const previous = byAlias.get(alias);
      if (previous && (previous.approved.sha !== sha || previous.approved.source !== source))
        return [];
      if (state === "authorized" && !previous)
        byAlias.set(alias, { approved: { source, alias, sha, slot }, verified: false });
      if (state === "verified" && previous) previous.verified = true;
    }

    const retained = new Map(this.listWorkerCheckpoints(issue).map(({ ref, sha }) => [ref, sha]));
    return [...byAlias.values()]
      .filter(
        ({ approved, verified }) => verified && retained.get(approved.source) === approved.sha,
      )
      .map(({ approved }) => approved)
      .sort((left, right) => left.slot - right.slot);
  }

  listWorkerCheckpoints(issue: Pick<IssueRow, "id" | "projectId">) {
    return this.listUnpushed(issue.id).filter(
      ({ ref, sha }) => this.preservedDiscardState(issue.projectId, issue.id, ref, sha) === "none",
    );
  }

  linkIssueDecisionThread(issue: IssueRow, thread: ThreadRow, meta: ChangeMeta): void {
    this.#log.transaction(() => {
      if (thread.projectId !== issue.projectId)
        throw new Error("Decision thread project mismatch.");
      const linked = this.#db
        .update(t.issue)
        .set({ threadId: thread.id, updatedAt: this.#clock.iso() })
        .where(and(eq(t.issue.id, issue.id), isNull(t.issue.threadId)))
        .run();
      if (linked.changes !== 1)
        throw new ToolFailure("conflict", "The issue already has a thread.");
      this.#event("issue.updated", issue.projectId, meta, {
        issueId: issue.id,
        changes: { threadId: { from: null, to: thread.id } },
      });
    });
  }

  clearUnpushed(issueId: string, refs: string[], cleanup?: ChangeMeta & { projectId: string }) {
    if (refs.length === 0) return;
    this.#log.transaction(() => {
      const removed = this.#db
        .delete(t.issueUnpushed)
        .where(and(eq(t.issueUnpushed.issueId, issueId), inArray(t.issueUnpushed.ref, refs)))
        .returning()
        .all();
      if (cleanup === undefined || removed.length === 0) return;
      const cards = cleanup.threadId === null ? [] : this.listDecisions(cleanup.threadId);
      for (const { ref, sha } of removed) {
        const discard = this.preservedDiscardState(cleanup.projectId, issueId, ref, sha);
        if (discard === "pending" || discard === "retired") {
          // Keep the local listing and the owner's retry anchor until its receipt settles.
          this.recordUnpushed(issueId, ref, sha);
          continue;
        }
        for (const card of cards) {
          if (card.issueId === issueId) this.closeClearedPreservedDecision(card, ref, sha, cleanup);
        }
      }
    });
  }

  /** Close without implying the owner executed a discard. No agent turn is started. */
  closeClearedPreservedDecision(
    card: DecisionRow,
    ref: string,
    sha: string,
    meta: ChangeMeta & { projectId: string },
  ): boolean {
    return this.#log.transaction(() => {
      const current = this.getDecision(card.id);
      if (
        current === undefined ||
        current.executedAt !== null ||
        (current.status !== "open" &&
          !(
            current.status === "answered" &&
            current.answerTrust === "principal" &&
            current.chosen === 1
          ))
      )
        return false;
      const request = DecisionRequestShape.safeParse(current.request);
      const action = request.success ? request.data.action : undefined;
      if (
        action?.type !== "preserved_ref.discard" ||
        action.issueId !== current.issueId ||
        action.ref !== ref ||
        action.sha !== sha ||
        this.hasPendingPreservedDiscard(meta.projectId, action.issueId, ref, sha)
      )
        return false;
      this.withdrawDecision(current.id);
      this.recordExecution(
        current.id,
        {
          ok: false,
          outcome: "no_effect",
          detail: { reason: "preserved_ref_already_cleared", issueId: action.issueId, ref, sha },
        },
        meta,
      );
      this.unblockThreadWithoutOpenDecisions(current.threadId);
      return true;
    });
  }

  unblockThreadWithoutOpenDecisions(threadId: string) {
    if (
      this.getThread(threadId)?.status === "blocked" &&
      !this.listDecisions(threadId).some((card) => card.status === "open")
    )
      this.setThreadStatus(threadId, "working");
  }

  countWorkerSlots(workerId: string, reservationId?: string): number {
    // The limit belongs to the Worker globally. Pending starts are demand, not
    // running work, while testing an existing reservation.
    const scope =
      reservationId === undefined
        ? undefined
        : and(ne(t.agentSession.id, reservationId), sql`NOT (${this.#queuedWorkerStart()})`);
    try {
      return this.#countSessions(
        workerId,
        OPEN_SESSION_STATES,
        and(
          scope,
          sql`NOT (
          agent_session.writes = 0 AND agent_session.branch IS NULL
          AND ${inArray(t.agentSession.state, [...OPEN_SESSION_STATES])}
          AND EXISTS (
            SELECT 1 FROM project_budget_session_hold h JOIN read_worker_owner o
              ON o.project_id = h.project_id AND o.session_id = h.session_id
              AND o.generation = h.generation
            JOIN issue i ON i.id = agent_session.issue_id
            WHERE h.project_id = i.project_id AND h.session_id = agent_session.id
              AND o.role_id = agent_session.role_id AND o.phase IN ('running', 'finished')
              AND h.state = 'preserved' AND h.generation IS NOT NULL
          )
        )`,
        ),
      );
    } catch {
      // Unavailable preservation evidence cannot return a slot.
      return this.#countSessions(workerId, OPEN_SESSION_STATES, scope);
    }
  }

  countSessions(workerId: string, states: readonly SessionState[]): number {
    return this.#countSessions(workerId, states);
  }

  #countSessions(workerId: string, states: readonly SessionState[], scope?: SQL): number {
    return this.#db
      .select()
      .from(t.agentSession)
      .where(
        and(
          eq(t.agentSession.workerId, workerId),
          scope,
          or(
            inArray(t.agentSession.state, [...states]),
            and(
              inArray(t.agentSession.state, ["error", "canceled"]),
              eq(t.agentSession.writes, false),
              isNull(t.agentSession.branch),
              sql`(
            SELECT e.type FROM event e
            WHERE json_extract(e.payload, '$.sessionId') = agent_session.id
              AND json_extract(e.payload, '$.issueId') = agent_session.issue_id
              AND e.trust = 'relay'
              AND (
                (e.type = 'session.cleanup_failed' AND e.actor_kind = 'worker' AND e.actor_id = agent_session.worker_id)
                OR (e.type = 'session.read_runtime_lost' AND e.actor_kind = 'system')
              )
            ORDER BY e.seq DESC LIMIT 1
          ) = 'session.cleanup_failed'`,
            ),
          ),
        ),
      )
      .all().length;
  }

  // Decisions

  readonly #activeMergeDispatches = new Set<string>();

  async withMergeDispatch<T>(id: string, run: () => Promise<T>): Promise<T> {
    this.#activeMergeDispatches.add(id);
    try {
      return await run();
    } finally {
      this.#activeMergeDispatches.delete(id);
    }
  }

  canRecordMergeHostOutcome(card: DecisionRow): boolean {
    if (
      card.status !== "answered" ||
      card.executedAt !== null ||
      this.#activeMergeDispatches.has(card.id)
    )
      return false;
    const request = DecisionRequestShape.safeParse(card.request);
    if (
      !request.success ||
      request.data.action?.type !== "pr.merge" ||
      card.answerTrust !== "principal" ||
      card.chosen === null ||
      request.data.options[card.chosen]?.executes !== true
    )
      return false;
    const prior = this.getExternal(effectKey("decision", card.id));
    return (
      (prior === undefined || prior.result === null) &&
      mergeNeedsReconciliation(card.execution, prior?.result === null)
    );
  }

  recordMergeHostOutcome(id: string, personId: string, hostOutcome: MergeHostOutcome) {
    return this.#log.transaction(() => {
      const card = this.getDecision(id);
      const thread = card && this.getThread(card.threadId);
      const project = thread && this.getProject(thread.projectId);
      if (card === undefined || thread === undefined || project === undefined)
        throw new ToolFailure("not_found", "The decision card was not found.");
      if (project.ownerId !== personId)
        throw new ToolFailure("forbidden", "Only the project owner can record the host outcome.");
      const request = DecisionRequestShape.safeParse(card.request);
      if (!request.success || request.data.action?.type !== "pr.merge")
        throw new ToolFailure("not_found", "The merge decision was not found.");
      const { action } = request.data;
      const prior = observedOwnerOutcome(card);
      if (prior === hostOutcome) return { hostOutcome };
      if (prior !== undefined || !this.canRecordMergeHostOutcome(card))
        throw new ToolFailure(
          "conflict",
          "This decision does not have a recordable merge outcome.",
        );
      const detail = {
        reason: "merge_host_outcome_recorded",
        hostOutcome,
        repo: action.repo,
        pr: action.pr,
        pinnedHeadSha: action.headSha,
      };
      // Retire the old approval. An apparent merge at the host is not proof
      // that this card's pinned revision was merged by the engine.
      this.#db
        .update(t.decision)
        .set({ status: "withdrawn", execution: { ok: false, detail } })
        .where(eq(t.decision.id, id))
        .run();
      const key = effectKey("decision", id);
      if (this.getExternal(key)?.result === null) this.finishExternal(key, detail);
      this.#event(
        "decision.merge_outcome_recorded",
        project.id,
        {
          actor: { kind: "human", id: personId },
          trust: "principal",
          threadId: thread.id,
          causedBy: card.requestEventId,
        },
        { decisionId: id, ...detail },
      );
      return { hostOutcome };
    });
  }

  canRecheckMergeHostOutcome(card: DecisionRow, personId: string): boolean {
    const thread = this.getThread(card.threadId);
    return (
      thread !== undefined &&
      this.getProject(thread.projectId)?.ownerId === personId &&
      observedOwnerOutcome(card) === "not_merged"
    );
  }

  mergeHostRecheckTarget(id: string, personId: string) {
    const card = this.getDecision(id);
    const thread = card && this.getThread(card.threadId);
    const project = thread && this.getProject(thread.projectId);
    if (!card || !thread || !project)
      throw new ToolFailure("not_found", "The decision card was not found.");
    if (project.ownerId !== personId)
      throw new ToolFailure("forbidden", "Only the project owner can recheck the host outcome.");
    const action = DecisionRequestShape.safeParse(card.request).data?.action;
    if (action?.type !== "pr.merge")
      throw new ToolFailure("not_found", "The merge decision was not found.");
    const detail = card.execution?.detail;
    if (
      card.executedAt !== null &&
      typeof detail === "object" &&
      detail !== null &&
      "reason" in detail &&
      detail.reason === "merge_host_outcome_corrected"
    )
      return { alreadyCorrected: true as const };
    if (!this.canRecheckMergeHostOutcome(card, personId))
      throw new ToolFailure("conflict", "Only a recorded not-merged outcome can be rechecked.");
    projectRepo(project, action.repo);
    const recorded = this.#log.list({
      projectId: project.id,
      threadId: thread.id,
      decisionId: id,
      types: ["decision.merge_outcome_recorded"],
      latest: 1,
    })[0]?.line;
    if (
      recorded?.payload.hostOutcome !== "not_merged" ||
      recorded.payload.repo !== action.repo ||
      recorded.payload.pr !== action.pr ||
      recorded.payload.pinnedHeadSha !== action.headSha
    )
      throw new ToolFailure("conflict", "The original host outcome record cannot be verified.");
    return {
      alreadyCorrected: false as const,
      thread,
      project,
      action,
      priorRecordId: recorded.id,
    };
  }

  correctMergeHostOutcome(
    decisionId: string,
    personId: string,
    priorRecordId: string,
    evidence: { mergeSha: string; mergedHeadSha: string },
  ) {
    return this.#log.transaction(() => {
      const current = this.mergeHostRecheckTarget(decisionId, personId);
      if (current.alreadyCorrected) return;
      if (
        current.priorRecordId !== priorRecordId ||
        current.action.headSha !== evidence.mergedHeadSha ||
        !GitSha.safeParse(evidence.mergeSha).success
      )
        throw new ToolFailure("conflict", "Host evidence does not match the approved revision.");
      const detail = {
        reason: "merge_host_outcome_corrected",
        hostOutcome: "merged",
        previousRecordId: priorRecordId,
        evidence: {
          repo: current.action.repo,
          pr: current.action.pr,
          mergeSha: evidence.mergeSha,
          mergedHeadSha: evidence.mergedHeadSha,
        },
      };
      // Correct only the visible decision. The retired approval/effect is never
      // reopened or sent back to any host write path.
      this.#db
        .update(t.decision)
        .set({ status: "answered", executedAt: this.#clock.iso(), execution: { ok: true, detail } })
        .where(eq(t.decision.id, decisionId))
        .run();
      this.#event(
        "decision.merge_outcome_corrected",
        current.project.id,
        {
          actor: { kind: "human", id: personId },
          trust: "principal",
          threadId: current.thread.id,
          causedBy: priorRecordId,
        },
        { decisionId, ...detail },
      );
    });
  }

  /** The card itself is logged as its `message.decision.request` (03 §3). */
  createDecision(input: {
    id: string;
    threadId: string;
    issueId: string | null;
    request: DecisionRequest;
    requestEventId: string;
  }): DecisionRow {
    return this.#db
      .insert(t.decision)
      .values({
        id: input.id,
        threadId: input.threadId,
        issueId: input.issueId,
        request: { ...input.request },
        requestEventId: input.requestEventId,
        status: "open",
        chosen: null,
        answerTrust: null,
        answeredBy: null,
        answeredAt: null,
        executedAt: null,
        execution: null,
        createdAt: this.#clock.iso(),
      })
      .returning()
      .get();
  }

  getDecision(id: string): DecisionRow | undefined {
    return this.#db.select().from(t.decision).where(eq(t.decision.id, id)).get();
  }

  listDecisions(threadId: string): DecisionRow[] {
    return this.#db
      .select()
      .from(t.decision)
      .where(eq(t.decision.threadId, threadId))
      .orderBy(asc(t.decision.createdAt), asc(t.decision.id))
      .all();
  }

  pageInboxMentions(projectId: string, actorId: string, query: InboxPageQuery) {
    return this.#db
      .select({
        id: t.mention.id,
        issueId: t.mention.issueId,
        commentId: t.mention.commentId,
        createdAt: t.mention.createdAt,
      })
      .from(t.mention)
      .innerJoin(t.issue, eq(t.issue.id, t.mention.issueId))
      .where(
        and(
          eq(t.issue.projectId, projectId),
          eq(t.mention.actorId, actorId),
          afterInboxBoundary("mention", t.mention.createdAt, t.mention.id, query.boundary),
        ),
      )
      .orderBy(desc(t.mention.createdAt), desc(t.mention.id))
      .limit(query.take)
      .all();
  }

  pageInboxDecisions(projectId: string, query: InboxPageQuery) {
    return this.#db
      .select({
        id: t.decision.id,
        issueId: t.decision.issueId,
        threadId: t.decision.threadId,
        createdAt: t.decision.createdAt,
      })
      .from(t.decision)
      .innerJoin(t.thread, eq(t.thread.id, t.decision.threadId))
      .where(
        and(
          eq(t.thread.projectId, projectId),
          eq(t.decision.status, "open"),
          afterInboxBoundary("decision", t.decision.createdAt, t.decision.id, query.boundary),
        ),
      )
      .orderBy(desc(t.decision.createdAt), desc(t.decision.id))
      .limit(query.take)
      .all();
  }

  pageInboxWaitingSessions(projectId: string, query: InboxPageQuery) {
    // Match the v1 cursor: use the most recent non-ephemeral elicitation time
    // or the session timestamp when no such record exists. Don't read its body.
    const latest = this.#db
      .select({ createdAt: t.agentActivity.createdAt })
      .from(t.agentActivity)
      .where(
        and(
          eq(t.agentActivity.sessionId, t.agentSession.id),
          eq(t.agentActivity.type, "elicitation"),
          eq(t.agentActivity.ephemeral, false),
        ),
      )
      .orderBy(desc(t.agentActivity.createdAt), desc(t.agentActivity.id))
      .limit(1);

    const waiting = this.#db
      .select({
        id: t.agentSession.id,
        issueId: t.agentSession.issueId,
        createdAt: sql<string>`coalesce((${latest}), ${t.agentSession.updatedAt})`.as(
          "inbox_created_at",
        ),
      })
      .from(t.agentSession)
      .innerJoin(t.issue, eq(t.issue.id, t.agentSession.issueId))
      .where(and(eq(t.issue.projectId, projectId), eq(t.agentSession.state, "awaitingInput")))
      .as("inbox_waiting");
    return this.#db
      .select()
      .from(waiting)
      .where(afterInboxBoundary("blocked_session", waiting.createdAt, waiting.id, query.boundary))
      .orderBy(desc(waiting.createdAt), desc(waiting.id))
      .limit(query.take)
      .all();
  }

  latestInboxElicitation(sessionId: string) {
    return this.#db
      .select({ body: t.agentActivity.body, createdAt: t.agentActivity.createdAt })
      .from(t.agentActivity)
      .where(
        and(
          eq(t.agentActivity.sessionId, sessionId),
          eq(t.agentActivity.type, "elicitation"),
          eq(t.agentActivity.ephemeral, false),
        ),
      )
      .orderBy(desc(t.agentActivity.createdAt), desc(t.agentActivity.id))
      .get();
  }

  /**
   * Answers an open card. The update only touches a card that is still open,
   * so a second answer can never replace the first; it returns undefined then.
   */
  answerDecision(
    id: string,
    chosen: number,
    answeredBy: string,
    trust: Trust,
  ): DecisionRow | undefined {
    return this.#db
      .update(t.decision)
      .set({
        status: "answered",
        chosen,
        answerTrust: trust,
        answeredBy,
        answeredAt: this.#clock.iso(),
      })
      .where(and(eq(t.decision.id, id), eq(t.decision.status, "open")))
      .returning()
      .get();
  }

  withdrawDecision(id: string): DecisionRow {
    return this.#db
      .update(t.decision)
      .set({ status: "withdrawn" })
      .where(eq(t.decision.id, id))
      .returning()
      .get();
  }

  /**
   * Records an execution attempt on the card (03 §4): a run marks it executed,
   * a refusal (for example a moved head) is kept for the person to see.
   */
  recordExecution(
    id: string,
    execution: {
      ok: boolean;
      outcome?: "no_effect" | "result_unknown";
      detail: Record<string, unknown>;
    },
    meta: ChangeMeta & { projectId: string },
  ): DecisionRow {
    return this.#log.transaction(() => {
      const row = this.#db
        .update(t.decision)
        .set({
          execution: { ...execution },
          ...(execution.ok ? { executedAt: this.#clock.iso() } : {}),
        })
        .where(eq(t.decision.id, id))
        .returning()
        .get();
      const type = execution.ok
        ? "decision.executed"
        : execution.outcome === "no_effect"
          ? "decision.no_effect"
          : execution.outcome === "result_unknown"
            ? "decision.result_unknown"
            : "decision.refused";
      this.#event(type, meta.projectId, meta, {
        decisionId: id,
        ...execution.detail,
        ...(execution.outcome === undefined ? {} : { outcome: execution.outcome }),
      });
      return row;
    });
  }

  reserveBoardDispatch(
    input: Omit<typeof t.boardDispatch.$inferInsert, "id" | "phase" | "outcome">,
  ): BoardDispatchRow {
    return this.#db
      .insert(t.boardDispatch)
      .values({ ...input, id: this.#ids.next("evt"), phase: "reserved" })
      .returning()
      .get();
  }

  attachBoardDispatchMention(id: string, mentionId: string): void {
    this.#db.update(t.boardDispatch).set({ mentionId }).where(eq(t.boardDispatch.id, id)).run();
  }

  listBoardDispatches(postId: string): BoardDispatchRow[] {
    return this.#db
      .select()
      .from(t.boardDispatch)
      .where(eq(t.boardDispatch.postId, postId))
      .orderBy(asc(t.boardDispatch.id))
      .all();
  }

  boardDispatchesToRecover(): BoardDispatchRow[] {
    return this.#db
      .select()
      .from(t.boardDispatch)
      .where(inArray(t.boardDispatch.phase, ["reserved", "sending"]))
      .orderBy(asc(t.boardDispatch.id))
      .all();
  }

  getBoardDispatch(id: string): BoardDispatchRow | undefined {
    return this.#db.select().from(t.boardDispatch).where(eq(t.boardDispatch.id, id)).get();
  }

  workerStartDispatches(sessionId: string): BoardDispatchRow[] {
    return this.#db
      .select()
      .from(t.boardDispatch)
      .where(
        and(
          eq(t.boardDispatch.sessionId, sessionId),
          sql`json_extract(${t.boardDispatch.recipe}, '$.kind') = 'start'`,
        ),
      )
      .all();
  }

  queuedWorkerPrompts(sessionId: string): BoardDispatchRow[] {
    return this.#db
      .select()
      .from(t.boardDispatch)
      .where(
        and(
          eq(t.boardDispatch.sessionId, sessionId),
          eq(t.boardDispatch.phase, "reserved"),
          sql`json_extract(${t.boardDispatch.recipe}, '$.kind') = 'prompt'`,
          sql`json_extract(${t.boardDispatch.recipe}, '$.queued') IS NOT 0`,
        ),
      )
      .orderBy(asc(t.boardDispatch.id))
      .all();
  }

  hasUnconfirmedWorkerStart(sessionId: string): boolean {
    return (
      this.#db
        .select({ id: t.boardDispatch.id })
        .from(t.boardDispatch)
        .where(
          and(
            eq(t.boardDispatch.sessionId, sessionId),
            sql`json_extract(${t.boardDispatch.recipe}, '$.kind') = 'start'`,
            inArray(t.boardDispatch.phase, ["reserved", "sending"]),
          ),
        )
        .get() !== undefined
    );
  }

  isWorkerStartUnconfirmed(sessionId: string): boolean {
    return (
      this.getSession(sessionId)?.startObserved === false && this.hasUnknownWorkerStart(sessionId)
    );
  }

  private hasUnknownWorkerStart(sessionId: string): boolean {
    return (
      this.#db
        .select({ id: t.boardDispatch.id })
        .from(t.boardDispatch)
        .where(
          and(
            eq(t.boardDispatch.sessionId, sessionId),
            eq(t.boardDispatch.phase, "settled"),
            sql`json_extract(${t.boardDispatch.recipe}, '$.kind') = 'start'`,
            sql`json_extract(${t.boardDispatch.outcome}, '$.status') = 'unknown'`,
          ),
        )
        .get() !== undefined
    );
  }

  isQueuedWorkerPrompt(row: BoardDispatchRow): boolean {
    if (row.recipe.kind !== "prompt") return false;
    if (row.recipe.queued !== undefined) return row.recipe.queued;
    // Rows written before queued provenance was stored can still be restored.
    // Only apply this inference to prompts paired with an older queued start.
    return (
      this.#db
        .select({ id: t.boardDispatch.id })
        .from(t.boardDispatch)
        .where(
          and(
            eq(t.boardDispatch.sessionId, row.sessionId),
            lt(t.boardDispatch.id, row.id),
            sql`json_extract(${t.boardDispatch.recipe}, '$.kind') = 'start'`,
            sql`json_extract(${t.boardDispatch.recipe}, '$.waits') = 1`,
          ),
        )
        .get() !== undefined
    );
  }

  hasEarlierQueuedWorkerPrompt(row: BoardDispatchRow): boolean {
    return this.hasPendingQueuedWorkerPrompt(row.sessionId, row.id);
  }

  hasPendingQueuedWorkerPrompt(sessionId: string, beforeId?: string): boolean {
    return this.#db
      .select()
      .from(t.boardDispatch)
      .where(
        and(
          eq(t.boardDispatch.sessionId, sessionId),
          beforeId === undefined ? undefined : lt(t.boardDispatch.id, beforeId),
          inArray(t.boardDispatch.phase, ["reserved", "sending"]),
          sql`json_extract(${t.boardDispatch.recipe}, '$.kind') = 'prompt'`,
        ),
      )
      .all()
      .some((earlier) => this.isQueuedWorkerPrompt(earlier));
  }

  #queuedWorkerStart() {
    return and(
      eq(t.agentSession.state, "pending"),
      eq(t.agentSession.startObserved, false),
      sql`exists (
        select 1 from ${t.boardDispatch} where ${t.boardDispatch.sessionId} = ${t.agentSession.id}
        and ${t.boardDispatch.phase} = 'reserved'
        and json_extract(${t.boardDispatch.recipe}, '$.kind') = 'start'
        and json_extract(${t.boardDispatch.recipe}, '$.waits') = 1
      )`,
    );
  }

  countQueuedWorkerStarts(workerId: string): number {
    return (
      this.#db
        .select({ count: sql<number>`count(*)` })
        .from(t.agentSession)
        .where(and(eq(t.agentSession.workerId, workerId), this.#queuedWorkerStart()))
        .get()?.count ?? 0
    );
  }

  finalizeBoardPostReceipt(
    postId: string,
    build: (data: Record<string, unknown>) => Record<string, unknown>,
  ): void {
    const rows = this.#db
      .select()
      .from(t.idempotency)
      .where(
        and(
          or(
            like(t.idempotency.tool, "api.issue.create:%"),
            like(t.idempotency.tool, "api.comment.create:%"),
            like(t.idempotency.tool, "api.document.create:%"),
            like(t.idempotency.tool, "tool.issue.create:%"),
            like(t.idempotency.tool, "tool.comment.create:%"),
          ),
          sql`json_extract(${t.idempotency.result}, '$.boardPostId') = ${postId}`,
        ),
      )
      .all();
    for (const row of rows) {
      const data = row.result.data;
      if (typeof data !== "object" || data === null) continue;
      this.#db
        .update(t.idempotency)
        .set({
          result: maskValue(build(data as Record<string, unknown>)) as Record<string, unknown>,
        })
        .where(
          and(
            eq(t.idempotency.actorId, row.actorId),
            eq(t.idempotency.tool, row.tool),
            eq(t.idempotency.key, row.key),
          ),
        )
        .run();
    }
  }

  claimBoardDispatch(id: string, bootId: string | null = null): boolean {
    return (
      this.#db
        .update(t.boardDispatch)
        .set({ phase: "sending", sendingBootId: bootId })
        .where(and(eq(t.boardDispatch.id, id), eq(t.boardDispatch.phase, "reserved")))
        .run().changes === 1
    );
  }

  returnUnsentBoardDispatch(id: string, bootId: string | null = null): boolean {
    return (
      this.#db
        .update(t.boardDispatch)
        .set({ phase: "reserved", sendingBootId: null })
        .where(
          and(
            eq(t.boardDispatch.id, id),
            eq(t.boardDispatch.phase, "sending"),
            bootId === null
              ? isNull(t.boardDispatch.sendingBootId)
              : eq(t.boardDispatch.sendingBootId, bootId),
          ),
        )
        .run().changes === 1
    );
  }

  settleBoardDispatch(
    id: string,
    phase: "reserved" | "sending",
    outcome: DispatchOutcome,
  ): boolean {
    return (
      this.#db
        .update(t.boardDispatch)
        .set({ phase: "settled", outcome })
        .where(and(eq(t.boardDispatch.id, id), eq(t.boardDispatch.phase, phase)))
        .run().changes === 1
    );
  }

  // The key never crosses the database boundary into a result or event.
  auditInputFingerprint(canonical: string): string {
    const row = this.#db
      .select({ key: t.auditInstallation.key })
      .from(t.auditInstallation)
      .where(eq(t.auditInstallation.singleton, 1))
      .get();
    if (row === undefined) throw new Error("The audit installation key is unavailable.");
    return createHmac("sha256", row.key).update(canonical).digest("hex");
  }

  // Idempotency (03 §6)

  findIdempotent(
    actorId: string,
    tool: string,
    key: string,
  ): { inputHash: string; result: Record<string, unknown> } | undefined {
    const whereKey = (storedKey: string) =>
      and(
        eq(t.idempotency.actorId, actorId),
        eq(t.idempotency.tool, tool),
        eq(t.idempotency.key, storedKey),
      );
    const lookup = (storedKey: string) =>
      this.#db
        .select({ inputHash: t.idempotency.inputHash, result: t.idempotency.result })
        .from(t.idempotency)
        .where(whereKey(storedKey))
        .get();
    const digest = idempotencyDigest(key);
    // Move old receipts lazily and atomically. No downtime or table-wide
    // rewrite is needed, and the original input hash and result are kept.
    return this.#log.transaction(() => {
      const existing = lookup(digest);
      if (existing !== undefined) return existing;
      const legacy = lookup(key);
      if (legacy === undefined) return undefined;
      const result = maskValue(legacy.result) as Record<string, unknown>;
      this.#db.update(t.idempotency).set({ key: digest, result }).where(whereKey(key)).run();
      return { ...legacy, result };
    });
  }

  saveIdempotent(
    actorId: string,
    tool: string,
    key: string,
    inputHash: string,
    result: Record<string, unknown>,
  ): void {
    this.#db
      .insert(t.idempotency)
      .values({
        actorId,
        tool,
        key: idempotencyDigest(key),
        inputHash,
        result: maskValue(result) as Record<string, unknown>,
        createdAt: this.#clock.iso(),
      })
      .run();
  }

  settlePullOpenReceipts(scope: string, attempt: string, result: Record<string, unknown>): void {
    this.#db
      .update(t.idempotency)
      .set({ result: maskValue(result) as Record<string, unknown> })
      .where(
        and(
          eq(t.idempotency.actorId, scope),
          eq(t.idempotency.tool, "pr_open"),
          sql`json_extract(${t.idempotency.result}, '$.attempt') = ${attempt}`,
        ),
      )
      .run();
  }

  updateIdempotent(
    actorId: string,
    tool: string,
    key: string,
    inputHash: string,
    result: Record<string, unknown>,
  ): void {
    this.#db
      .update(t.idempotency)
      .set({ result: maskValue(result) as Record<string, unknown> })
      .where(
        and(
          eq(t.idempotency.actorId, actorId),
          eq(t.idempotency.tool, tool),
          eq(t.idempotency.key, idempotencyDigest(key)),
          eq(t.idempotency.inputHash, inputHash),
        ),
      )
      .run();
  }

  #event(type: string, projectId: string, meta: ChangeMeta, payload: Record<string, unknown>) {
    this.#log.append({
      projectId,
      threadId: meta.threadId,
      type,
      actor: meta.actor,
      trust: meta.trust,
      payload,
      causedBy: meta.causedBy,
    });
  }
}

/** The issue as agents and events show it. */
export function issueView(row: IssueRow, projectKey: string) {
  return {
    id: row.id,
    key: `${projectKey}-${row.number}`,
    title: row.title,
    description: row.description,
    statusId: row.statusId,
    priority: row.priority,
    assigneeId: row.assigneeId,
    delegateId: row.delegateId,
    parentId: row.parentId,
    threadId: row.threadId,
    spec: row.spec,
    branch: row.branch,
  };
}
