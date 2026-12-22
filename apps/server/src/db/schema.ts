import type {
  Activity,
  ActivityKind,
  AssignmentTarget,
  Effort,
  RoleId,
} from "@cow-harness/protocol";
import { sql } from "drizzle-orm";
import {
  blob,
  index,
  integer,
  primaryKey,
  real,
  sqliteTable,
  text,
  unique,
} from "drizzle-orm/sqlite-core";
import type { DispatchOutcome, DispatchRecipe } from "../board/dispatch-record.js";
import type { ProjectBudget } from "../settings.js";
import type { ProjectBudgetUsage } from "../workers/project-budget.js";

/**
 * 05 §1. The tables the engine core needs. `migrations.ts` creates them; this
 * file only describes them for queries, and a test checks that the two agree.
 */

export const project = sqliteTable("project", {
  id: text("id").primaryKey(),
  key: text("key").notNull(),
  name: text("name").notNull(),
  settings: text("settings", { mode: "json" }).notNull().$type<Record<string, unknown>>(),
  ownerId: text("owner_id").notNull(),
  coordinatorId: text("coordinator_id").notNull(),
  nextIssueNumber: integer("next_issue_number").notNull(),
  createdAt: text("created_at").notNull(),
});

export const actor = sqliteTable("actor", {
  id: text("id").primaryKey(),
  kind: text("kind").notNull(),
  handle: text("handle").notNull(),
  displayName: text("display_name").notNull(),
  workerSpec: text("worker_spec", { mode: "json" }).$type<Record<string, unknown>>(),
  disabled: integer("disabled", { mode: "boolean" }).notNull(),
  createdAt: text("created_at").notNull(),
});

export const status = sqliteTable(
  "status",
  {
    projectId: text("project_id").notNull(),
    teamId: text("team_id"),
    id: text("id").notNull(),
    name: text("name").notNull(),
    type: text("type").notNull(),
    position: integer("position").notNull(),
  },
  (table) => [primaryKey({ columns: [table.projectId, table.id] })],
);

export const thread = sqliteTable("thread", {
  id: text("id").primaryKey(),
  projectId: text("project_id").notNull(),
  title: text("title").notNull(),
  goal: text("goal").notNull(),
  status: text("status").notNull(),
  orchestratorId: text("orchestrator_id").notNull(),
  hidden: integer("hidden", { mode: "boolean" }).notNull().default(false),
  openEventId: text("open_event_id").notNull(),
  checklist: text("checklist", { mode: "json" }).$type<Record<string, unknown>>(),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
});

export const issue = sqliteTable("issue", {
  id: text("id").primaryKey(),
  projectId: text("project_id").notNull(),
  teamId: text("team_id"),
  number: integer("number").notNull(),
  title: text("title").notNull(),
  description: text("description").notNull(),
  statusId: text("status_id").notNull(),
  priority: integer("priority").notNull(),
  assigneeId: text("assignee_id"),
  delegateId: text("delegate_id"),
  parentId: text("parent_id"),
  threadId: text("thread_id"),
  spec: text("spec", { mode: "json" }).$type<Record<string, unknown>>(),
  branch: text("branch"),
  branchWorkerId: text("branch_worker_id"),
  createdBy: text("created_by").notNull(),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
});

export const comment = sqliteTable("comment", {
  id: text("id").primaryKey(),
  issueId: text("issue_id").notNull(),
  parentId: text("parent_id"),
  authorId: text("author_id").notNull(),
  body: text("body").notNull(),
  createdAt: text("created_at").notNull(),
  editedAt: text("edited_at"),
});

export const agentSession = sqliteTable("agent_session", {
  id: text("id").primaryKey(),
  issueId: text("issue_id").notNull(),
  workerId: text("worker_id").notNull(),
  roleId: text("role_id").$type<RoleId>().notNull(),
  /** Null only on sessions recorded before roles had models (migration 2). */
  model: text("model"),
  effort: text("effort").$type<Effort>(),
  trigger: text("trigger").notNull(),
  directiveCommentId: text("directive_comment_id"),
  state: text("state").notNull(),
  writes: integer("writes", { mode: "boolean" }).notNull(),
  branch: text("branch"),
  headSha: text("head_sha"),
  publicationAnchor: text("publication_anchor", { mode: "json" }).$type<{
    expected: string | null;
    base: string;
  }>(),
  /** 04 §4 step 5: when the finalization record that releases the branch was written. */
  finalizedAt: text("finalized_at"),
  result: text("result", { mode: "json" }).$type<Record<string, unknown>>(),
  createdAt: text("created_at").notNull(),
  startObserved: integer("start_observed", { mode: "boolean" }).notNull().default(false),
  lastActivityAt: text("last_activity_at"),
  updatedAt: text("updated_at").notNull(),
});

export const decision = sqliteTable("decision", {
  id: text("id").primaryKey(),
  threadId: text("thread_id").notNull(),
  issueId: text("issue_id"),
  request: text("request", { mode: "json" }).notNull().$type<Record<string, unknown>>(),
  requestEventId: text("request_event_id").notNull(),
  status: text("status").notNull(),
  chosen: integer("chosen"),
  answerTrust: text("answer_trust"),
  answeredBy: text("answered_by"),
  answeredAt: text("answered_at"),
  executedAt: text("executed_at"),
  execution: text("execution", { mode: "json" }).$type<Record<string, unknown>>(),
  createdAt: text("created_at").notNull(),
});

export const auditInstallation = sqliteTable("audit_installation", {
  singleton: integer("singleton").primaryKey(),
  key: blob("key", { mode: "buffer" }).notNull(),
});

export const idempotency = sqliteTable(
  "idempotency",
  {
    actorId: text("actor_id").notNull(),
    tool: text("tool").notNull(),
    key: text("key").notNull(),
    inputHash: text("input_hash").notNull(),
    result: text("result", { mode: "json" }).notNull().$type<Record<string, unknown>>(),
    createdAt: text("created_at").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.actorId, table.tool, table.key] }),
    index("idempotency_board_post").on(sql`json_extract(${table.result}, '$.boardPostId')`),
  ],
);

export const modelTurnInput = sqliteTable("model_turn_input", {
  sha: text("sha").primaryKey().notNull(),
  json: text("json").notNull(),
});

export const event = sqliteTable(
  "event",
  {
    seq: integer("seq").primaryKey({ autoIncrement: true }),
    id: text("id").notNull(),
    projectId: text("project_id").notNull(),
    threadId: text("thread_id"),
    ts: text("ts").notNull(),
    type: text("type").notNull(),
    schemaVersion: integer("schema_version").notNull(),
    actorKind: text("actor_kind").notNull(),
    actorId: text("actor_id").notNull(),
    trust: text("trust").notNull(),
    payload: text("payload", { mode: "json" }).notNull().$type<Record<string, unknown>>(),
    causedBy: text("caused_by"),
  },
  (table) => [
    index("event_decision_memory_evidence").on(
      table.projectId,
      table.type,
      sql`json_extract(${table.payload}, '$.memoryId')`,
      table.seq,
    ),
    index("event_model_usage_history")
      .on(table.projectId, sql`unixepoch(${table.ts}, 'subsec') DESC`, sql`${table.seq} DESC`)
      .where(sql`${table.type} = 'model.turn'`),
    index("event_model_error_history")
      .on(table.projectId, sql`unixepoch(${table.ts}, 'subsec') DESC`, sql`${table.seq} DESC`)
      .where(sql`${table.type} = 'model.turn' AND json_type(${table.payload}, '$.error') = 'text'`),
  ],
);

export const projectBudgetStop = sqliteTable("project_budget_stop", {
  projectId: text("project_id")
    .primaryKey()
    .notNull()
    .references(() => project.id),
  causeSeq: integer("cause_seq")
    .notNull()
    .references(() => event.seq),
  mode: text("mode").notNull().$type<"soft" | "hard">(),
  requestedAt: text("requested_at").notNull(),
  graceUntil: text("grace_until"),
  settings: text("settings", { mode: "json" }).notNull().$type<ProjectBudget>(),
  evidence: text("evidence", { mode: "json" }).notNull().$type<ProjectBudgetUsage>(),
});

export const projectBudgetStopPhase = sqliteTable("project_budget_stop_phase", {
  projectId: text("project_id")
    .primaryKey()
    .notNull()
    .references(() => projectBudgetStop.projectId, { onDelete: "cascade" }),
  phase: text("phase").notNull().$type<"soft_requested" | "cancel_requested">(),
  reason: text("reason").notNull().$type<"soft_threshold" | "hard_threshold" | "grace_expired">(),
  hardObserved: integer("hard_observed", { mode: "boolean" }).notNull().default(false),
  changedAt: text("changed_at").notNull(),
});

export const projectBudgetSessionHold = sqliteTable(
  "project_budget_session_hold",
  {
    projectId: text("project_id")
      .notNull()
      .references(() => project.id),
    sessionId: text("session_id")
      .notNull()
      .references(() => agentSession.id),
    generation: integer("generation"),
    state: text("state").notNull().$type<"requested" | "preserved">(),
    causeSeq: integer("cause_seq")
      .notNull()
      .references(() => event.seq),
    requestedAt: text("requested_at").notNull(),
  },
  (table) => [primaryKey({ columns: [table.projectId, table.sessionId] })],
);

export const projectBudgetResumeAudit = sqliteTable(
  "project_budget_resume_audit",
  {
    projectId: text("project_id")
      .notNull()
      .references(() => project.id),
    causeSeq: integer("cause_seq")
      .notNull()
      .references(() => event.seq),
    requestedAt: text("requested_at").notNull(),
    ownerId: text("owner_id")
      .notNull()
      .references(() => actor.id),
    resumedAt: text("resumed_at").notNull(),
    cycleStart: text("cycle_start").notNull(),
    unit: text("unit").notNull().$type<ProjectBudget["unit"]>(),
    threshold: text("threshold").notNull(),
    knownUsed: text("known_used").notNull(),
    unknownCalls: integer("unknown_calls").notNull(),
    unconfirmedSessions: integer("unconfirmed_sessions").notNull(),
  },
  (table) => [primaryKey({ columns: [table.projectId, table.causeSeq, table.requestedAt] })],
);

export const agentWake = sqliteTable(
  "agent_wake",
  {
    agentId: text("agent_id")
      .notNull()
      .references(() => actor.id),
    triggerId: text("trigger_id")
      .notNull()
      .references(() => event.id),
    state: text("state").$type<"queued" | "running" | "done" | "failed">().notNull(),
    attempts: integer("attempts").notNull(),
    queuedAt: text("queued_at").notNull(),
    startedAt: text("started_at"),
    finishedAt: text("finished_at"),
  },
  (table) => [primaryKey({ columns: [table.agentId, table.triggerId] })],
);

export const agentWakeChain = sqliteTable("agent_wake_chain", {
  projectId: text("project_id")
    .primaryKey()
    .notNull()
    .references(() => project.id),
  count: integer("count").notNull(),
});

export const modelAssignment = sqliteTable(
  "model_assignment",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => project.id),
    target: text("target").$type<AssignmentTarget>().notNull(),
    model: text("model").notNull(),
    effort: text("effort").$type<Effort>(),
    changedBy: text("changed_by")
      .notNull()
      .references(() => actor.id),
    changedAt: text("changed_at").notNull(),
  },
  (table) => [unique().on(table.projectId, table.target)],
);

export const modelGroup = sqliteTable("model_group", {
  id: text("id").primaryKey(),
  projectId: text("project_id")
    .notNull()
    .references(() => project.id),
  name: text("name").notNull(),
  targets: text("targets", { mode: "json" }).$type<AssignmentTarget[]>().notNull(),
});

export const providerAccount = sqliteTable(
  "provider_account",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => project.id),
    provider: text("provider").notNull(),
    balanceSource: text("balance_source").$type<"provider_api" | "counted">().notNull(),
    lastBalance: real("last_balance"),
    checkedAt: text("checked_at"),
  },
  (table) => [unique().on(table.projectId, table.provider)],
);

export const team = sqliteTable("team", {
  id: text("id").primaryKey(),
  projectId: text("project_id").notNull(),
  key: text("key").notNull(),
  name: text("name").notNull(),
  createdAt: text("created_at").notNull(),
});

export const label = sqliteTable("label", {
  id: text("id").primaryKey(),
  teamId: text("team_id").notNull(),
  name: text("name").notNull(),
  color: text("color").notNull(),
  createdAt: text("created_at").notNull(),
});

export const issueLabel = sqliteTable(
  "issue_label",
  {
    issueId: text("issue_id").notNull(),
    labelId: text("label_id").notNull(),
  },
  (table) => [primaryKey({ columns: [table.issueId, table.labelId] })],
);

export const issueRelation = sqliteTable(
  "issue_relation",
  {
    issueId: text("issue_id").notNull(),
    relatedId: text("related_id").notNull(),
    type: text("type").$type<"blocks" | "related" | "duplicate">().notNull(),
    createdAt: text("created_at").notNull(),
  },
  (table) => [primaryKey({ columns: [table.issueId, table.relatedId, table.type] })],
);

export const mention = sqliteTable("mention", {
  id: text("id").primaryKey(),
  issueId: text("issue_id").notNull(),
  commentId: text("comment_id"),
  actorId: text("actor_id").notNull(),
  sessionId: text("session_id"),
  createdAt: text("created_at").notNull(),
});

export const boardDispatch = sqliteTable("board_dispatch", {
  id: text("id").primaryKey(),
  postId: text("post_id").notNull(),
  postEventId: text("post_event_id").notNull(),
  sessionId: text("session_id").notNull(),
  roleId: text("role_id").$type<RoleId>().notNull(),
  mentionId: text("mention_id"),
  source: text("source").$type<"delegate" | "mention">().notNull(),
  recipe: text("recipe", { mode: "json" }).$type<DispatchRecipe>().notNull(),
  phase: text("phase").$type<"reserved" | "sending" | "settled">().notNull(),
  sendingBootId: text("sending_boot_id"),
  outcome: text("outcome", { mode: "json" }).$type<DispatchOutcome>(),
});

export const agentActivity = sqliteTable(
  "agent_activity",
  {
    id: text("id").primaryKey(),
    sessionId: text("session_id").notNull(),
    type: text("type").$type<ActivityKind>().notNull(),
    body: text("body", { mode: "json" }).$type<Extract<Activity, { body: unknown }>["body"]>(),
    action: text("action"),
    parameter: text("parameter"),
    result: text("result"),
    ephemeral: integer("ephemeral", { mode: "boolean" }).notNull().default(false),
    authorId: text("author_id").notNull(),
    createdAt: text("created_at").notNull(),
  },
  (table) => [
    index("agent_activity_latest_elicitation").on(
      table.sessionId,
      table.type,
      table.ephemeral,
      sql`${table.createdAt} DESC`,
      sql`${table.id} DESC`,
    ),
  ],
);

export const link = sqliteTable("link", {
  id: text("id").primaryKey(),
  issueId: text("issue_id").notNull(),
  kind: text("kind").$type<"pull_request" | "url">().notNull(),
  url: text("url").notNull(),
  relation: text("relation").$type<"closes" | "contributes" | "links">().notNull(),
  externalState: text("external_state", { mode: "json" }).$type<Record<string, unknown>>(),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
});

export const document = sqliteTable("document", {
  id: text("id").primaryKey(),
  projectId: text("project_id").notNull(),
  title: text("title").notNull(),
  body: text("body").notNull(),
  createdBy: text("created_by").notNull(),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
});

export const memory = sqliteTable("memory", {
  id: text("id").primaryKey(),
  projectId: text("project_id").notNull(),
  subject: text("subject").notNull(),
  content: text("content").notNull(),
  updatedBy: text("updated_by").notNull(),
  updatedAt: text("updated_at").notNull(),
});

/** Durable dispatch claim: an uncertain outside result is never sent again. */
export const externalEffect = sqliteTable("external_effect", {
  attempt: text("attempt"),
  expectedHead: text("expected_head"),
  projectId: text("project_id").references(() => project.id),
  key: text("key").primaryKey(),
  inputHash: text("input_hash").notNull(),
  result: text("result", { mode: "json" }).$type<Record<string, unknown>>(),
  createdAt: text("created_at").notNull(),
});

export const issuePull = sqliteTable(
  "issue_pull",
  {
    issueId: text("issue_id")
      .notNull()
      .references(() => issue.id),
    repo: text("repo").notNull(),
    pr: integer("pr").notNull(),
    url: text("url").notNull(),
    relation: text("relation").$type<"closes" | "contributes">().notNull(),
    state: text("state").$type<"open" | "closed" | "merged">().notNull(),
    headSha: text("head_sha").notNull(),
    statusBasis: text("status_basis"),
  },
  (t) => [primaryKey({ columns: [t.issueId, t.repo, t.pr] })],
);

export const workerFinish = sqliteTable("worker_finish", {
  sessionId: text("session_id")
    .primaryKey()
    .references(() => agentSession.id),
  outcome: text("outcome").$type<"done" | "error" | "canceled">().notNull(),
  rejected: integer("rejected", { mode: "boolean" }).notNull(),
  plan: text("plan", { mode: "json" }).$type<Record<string, unknown>>(),
  proposal: text("proposal", { mode: "json" }).$type<Record<string, unknown>>(),
  publicationRefusal: text("publication_refusal").$type<
    "repository_mismatch" | "push_outcome_unknown" | "checkpoint_missing"
  >(),
  consumed: text("consumed", { mode: "json" }).$type<string[]>().notNull(),
  retainOnly: integer("retain_only", { mode: "boolean" }).notNull().default(false),
  checkpointsPending: integer("checkpoints_pending", { mode: "boolean" }).notNull().default(false),
});

export const issueUnpushed = sqliteTable("issue_unpushed", {
  issueId: text("issue_id")
    .notNull()
    .references(() => issue.id),
  ref: text("ref").primaryKey(),
  sha: text("sha").notNull(),
});

export const resumeGeneration = sqliteTable(
  "resume_generation",
  {
    projectId: text("project_id").notNull(),
    sessionId: text("session_id").notNull(),
    generation: integer("generation").notNull(),
    createdAt: text("created_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.projectId, t.sessionId, t.generation] })],
);

export const resumeCheckpoint = sqliteTable(
  "resume_checkpoint",
  {
    projectId: text("project_id").notNull(),
    sessionId: text("session_id").notNull(),
    generation: integer("generation").notNull(),
    version: integer("version").notNull(),
    eventSeq: integer("event_seq").notNull(),
    summaryVersion: integer("summary_version"),
  },
  (t) => [primaryKey({ columns: [t.projectId, t.sessionId, t.generation, t.version] })],
);

export const resumeRequestSnapshot = sqliteTable(
  "resume_request_snapshot",
  {
    projectId: text("project_id").notNull(),
    snapshotId: text("snapshot_id").notNull(),
    inputJson: text("input_json").notNull(),
    verifiedBytes: integer("verified_bytes").notNull(),
    formatVersion: integer("format_version").notNull().default(1),
    createdAt: text("created_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.projectId, t.snapshotId] })],
);

export const resumeSnapshotRef = sqliteTable(
  "resume_snapshot_ref",
  {
    projectId: text("project_id").notNull(),
    snapshotId: text("snapshot_id").notNull(),
    ordinal: integer("ordinal").notNull(),
    eventSeq: integer("event_seq").notNull(),
    digest: text("digest").notNull(),
    contentBytes: integer("content_bytes").notNull(),
  },
  (t) => [primaryKey({ columns: [t.projectId, t.snapshotId, t.ordinal] })],
);

export const resumeModelRequest = sqliteTable(
  "resume_model_request",
  {
    projectId: text("project_id").notNull(),
    sessionId: text("session_id").notNull(),
    generation: integer("generation").notNull(),
    requestKey: text("request_key").notNull(),
    snapshotId: text("snapshot_id").notNull(),
    fingerprint: text("fingerprint").notNull(),
    createdAt: text("created_at").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.projectId, t.sessionId, t.generation, t.requestKey] }),
    unique().on(t.projectId, t.requestKey),
    unique().on(t.projectId, t.snapshotId),
  ],
);

export const resumeModelAttempt = sqliteTable(
  "resume_model_attempt",
  {
    projectId: text("project_id").notNull(),
    sessionId: text("session_id").notNull(),
    generation: integer("generation").notNull(),
    requestKey: text("request_key").notNull(),
    attempt: integer("attempt").notNull(),
    startedAt: text("started_at").notNull(),
    outcome: text("outcome"),
    usageJson: text("usage_json"),
    resultJson: text("result_json"),
    finishedAt: text("finished_at"),
  },
  (t) => [
    primaryKey({ columns: [t.projectId, t.sessionId, t.generation, t.requestKey, t.attempt] }),
  ],
);
