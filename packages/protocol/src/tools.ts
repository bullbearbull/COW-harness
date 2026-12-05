import { z } from "zod";
import { OutputRef, Text, ThreadLifecycleAction, ThreadState } from "./common.js";
import { checkDecisionRequest, DecisionRequestShape } from "./decisions.js";
import {
  ActorId,
  CommentId,
  DecisionId,
  EventId,
  IssueId,
  SessionId,
  ThreadId,
  ULID_PATTERN,
} from "./ids.js";
import { Effort, RoleId, RoleLimits } from "./roles.js";

/**
 * 03 §6. Every input whose shape this package can pin down. Fields the docs do
 * not shape (comment bodies and check profiles) stay loose.
 */

/** 03 §6. A key that makes a retried create return the first result. */
export const IdempotencyKey = z.string().min(1).max(128);
export type IdempotencyKey = z.infer<typeof IdempotencyKey>;

/** 05 §1 `issue.spec`. What the engine checks against; the issue body is prose. */
export const IssueSpec = z.strictObject({
  allowedPaths: z.array(Text),
  doNot: z.array(Text).optional(),
  branchSlug: Text.optional(),
  checkProfile: Text.optional(),
  reportItems: z.array(Text).optional(),
});
export type IssueSpec = z.infer<typeof IssueSpec>;

// Results this package can pin down (03 §6). Others stay loose for the engine.

/** 06 §2. The new thread from `thread_open`. */
export const ThreadOpenResult = z.strictObject({
  threadId: ThreadId,
});
export type ThreadOpenResult = z.infer<typeof ThreadOpenResult>;

// Coordinator tools (03 §5).

export const ThreadOpenInput = z.strictObject({
  title: Text,
  goal: Text,
  citeMessageIds: z.array(EventId).min(1),
  constraints: z.array(Text).optional(),
  idempotencyKey: IdempotencyKey.optional(),
});
export type ThreadOpenInput = z.infer<typeof ThreadOpenInput>;

export const ThreadNoteInput = z.strictObject({
  threadId: ThreadId,
  text: Text,
  citeMessageIds: z.array(EventId).optional(),
});
export type ThreadNoteInput = z.infer<typeof ThreadNoteInput>;

export const ThreadListInput = z.strictObject({
  state: ThreadState.optional(),
});
export type ThreadListInput = z.infer<typeof ThreadListInput>;

export const ThreadReadInput = z.strictObject({
  threadId: ThreadId,
  cursor: Text.optional(),
});
export type ThreadReadInput = z.infer<typeof ThreadReadInput>;

export const ThreadStatusInput = z.strictObject({
  threadId: ThreadId,
  action: ThreadLifecycleAction,
});
export type ThreadStatusInput = z.infer<typeof ThreadStatusInput>;

export const ChatReplyInput = z.strictObject({
  text: Text,
  outputs: z.array(OutputRef).optional(),
});
export type ChatReplyInput = z.infer<typeof ChatReplyInput>;

const MemorySubject = Text.max(64).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
const MEMORY_MAX_BYTES = 16 * 1024;
const MemoryContent = Text.max(MEMORY_MAX_BYTES).refine(
  (content) =>
    content.length <= MEMORY_MAX_BYTES &&
    new TextEncoder().encode(content).byteLength <= MEMORY_MAX_BYTES,
  "Memory content must be at most 16 KiB in UTF-8.",
);

export const MemoryReadInput = z.strictObject({
  subject: MemorySubject.optional(),
});
export type MemoryReadInput = z.infer<typeof MemoryReadInput>;

export const MemoryWriteInput = z.strictObject({
  subject: MemorySubject,
  content: MemoryContent,
});
export type MemoryWriteInput = z.infer<typeof MemoryWriteInput>;

const BoardStatusType = z.enum([
  "backlog",
  "unstarted",
  "started",
  "review",
  "completed",
  "canceled",
]);
const ULID_SOURCE = ULID_PATTERN.source.slice(1, -1);
const TeamReference = z.union([
  Text.regex(/^[A-Z][A-Z0-9]{0,9}$/),
  Text.regex(new RegExp(`^tem_(?:prj_)?${ULID_SOURCE}$`)),
]);
const LabelReference = Text.regex(new RegExp(`^lbl_${ULID_SOURCE}$`));
const IssueKey = Text.regex(/^[A-Z][A-Z0-9]{0,9}-[1-9][0-9]{0,15}$/).refine((key) =>
  Number.isSafeInteger(Number(key.slice(key.indexOf("-") + 1))),
);

export const BoardQueryInput = z.strictObject({
  filter: z.discriminatedUnion("kind", [
    z.strictObject({
      kind: z.literal("issues"),
      team: TeamReference.optional(),
      statusTypes: z.array(BoardStatusType).min(1).optional(),
      labels: z.array(LabelReference).min(1).optional(),
      assignee: ActorId.optional(),
      delegate: ActorId.optional(),
      text: Text.optional(),
      limit: z.number().int().min(1).max(50).optional(),
      cursor: z.number().int().positive().optional(),
    }),
    z.strictObject({
      kind: z.literal("issue"),
      issue: z.union([IssueId, IssueKey]),
      sessionId: SessionId.optional(),
    }),
    z.strictObject({ kind: z.literal("teams") }),
    z.strictObject({ kind: z.literal("labels"), team: TeamReference }),
  ]),
});
export type BoardQueryInput = z.infer<typeof BoardQueryInput>;

// Orchestrator tools (03 §5).

export const ThreadReplyInput = z.strictObject({
  text: Text,
  outputs: z.array(OutputRef).optional(),
});
export type ThreadReplyInput = z.infer<typeof ThreadReplyInput>;

export const ChecklistUpdateInput = z.strictObject({
  title: Text,
  steps: z.array(
    z.strictObject({
      text: Text,
      state: z.enum(["done", "doing", "todo"]),
    }),
  ),
});
export type ChecklistUpdateInput = z.infer<typeof ChecklistUpdateInput>;

/** 03 §3-4. The decision card and its cross-field rules, plus an idempotency key. */
export const DecisionRequestInput = DecisionRequestShape.extend({
  idempotencyKey: IdempotencyKey.optional(),
}).superRefine((value, ctx) => {
  for (const issue of checkDecisionRequest(value)) {
    ctx.addIssue({ code: "custom", path: issue.path, message: issue.message });
  }
});
export type DecisionRequestInput = z.infer<typeof DecisionRequestInput>;

export const DecisionCloseInput = z.strictObject({
  decisionId: DecisionId,
  reason: Text,
});
export type DecisionCloseInput = z.infer<typeof DecisionCloseInput>;

export const ReportInput = z.strictObject({
  outcome: z.enum(["result", "blocked", "question"]),
  summary: Text,
  outputs: z.array(OutputRef),
});
export type ReportInput = z.infer<typeof ReportInput>;

export const RequestThreadInput = z.strictObject({
  text: Text,
  citeMessageIds: z.array(EventId).optional(),
  idempotencyKey: IdempotencyKey.optional(),
});
export type RequestThreadInput = z.infer<typeof RequestThreadInput>;

/**
 * 03 §5. Issue fields (05 §1) flattened into the input. With no `id` this
 * creates an issue, so `title` is required.
 */
export const IssueSaveInput = z
  .strictObject({
    id: IssueId.optional(),
    title: Text.optional(),
    description: z.string().optional(),
    statusId: Text.optional(),
    priority: z.number().int().nonnegative().optional(),
    assigneeId: ActorId.optional(),
    delegateId: ActorId.optional(),
    parentId: IssueId.optional(),
    spec: IssueSpec.optional(),
    idempotencyKey: IdempotencyKey.optional(), // used when creating
  })
  .superRefine((value, ctx) => {
    if (value.id === undefined && value.title === undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["title"],
        message: "title is required when issue_save has no id",
      });
    }
  });
export type IssueSaveInput = z.infer<typeof IssueSaveInput>;

export const CommentSaveInput = z.strictObject({
  issueId: IssueId,
  body: Text,
  parentId: CommentId.optional(),
  idempotencyKey: IdempotencyKey.optional(),
});
export type CommentSaveInput = z.infer<typeof CommentSaveInput>;

export const RoleListInput = z.strictObject({});
export type RoleListInput = z.infer<typeof RoleListInput>;

/** 03 §5 `role_list`. Each role with its assignment, choices, limits and availability. */
export const RoleListResult = z.strictObject({
  roles: z.array(
    z.strictObject({
      role: RoleId,
      displayName: Text,
      model: Text, // the assigned model
      effort: Effort.optional(), // the assigned effort, when the role has one
      allowedModels: z.array(Text).min(1), // defaultModel and fallbackModels
      allowedEfforts: z.array(Effort).min(1),
      limits: RoleLimits,
      available: z.boolean(),
      detail: Text.optional(),
    }),
  ),
});
export type RoleListResult = z.infer<typeof RoleListResult>;

/**
 * 03 §5 `worker_call`. A role that does not write to a branch takes no
 * `branchSlug` (02 P2). `branchSlug` is checked for boundary and pairing by the
 * engine; the policy issue enforces it.
 */
export const WorkerCallInput = z
  .strictObject({
    issueId: IssueId,
    role: RoleId,
    model: Text.optional(), // must be one of the role's allowed models (04 §1)
    effort: Effort.optional(), // must be in the role's allowed effort (04 §1)
    directive: Text,
    branchSlug: Text.optional(),
    reason: Text, // why this role and model; recorded in the event log
    idempotencyKey: IdempotencyKey.optional(),
  })
  .superRefine((value, ctx) => {
    if (value.role !== "worker" && value.branchSlug !== undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["branchSlug"],
        message: `role ${value.role} does not write to a branch and takes no branchSlug`,
      });
    }
  });
export type WorkerCallInput = z.infer<typeof WorkerCallInput>;

export const WorkerPromptInput = z.strictObject({
  sessionId: SessionId,
  text: Text,
});
export type WorkerPromptInput = z.infer<typeof WorkerPromptInput>;

export const WorkerCancelInput = z.strictObject({
  sessionId: SessionId,
  reason: Text,
});
export type WorkerCancelInput = z.infer<typeof WorkerCancelInput>;

export const RepoBranchVerifyInput = z.strictObject({
  repo: Text,
  branch: Text,
  base: Text,
  allowedPaths: z.array(Text),
});
export type RepoBranchVerifyInput = z.infer<typeof RepoBranchVerifyInput>;

export const ChecksRunInput = z.strictObject({
  repo: Text,
  ref: Text,
  profile: Text,
});
export type ChecksRunInput = z.infer<typeof ChecksRunInput>;

export const PrOpenInput = z.strictObject({
  repo: Text,
  head: Text,
  base: Text,
  title: Text,
  body: Text,
  idempotencyKey: IdempotencyKey.optional(),
});
export type PrOpenInput = z.infer<typeof PrOpenInput>;

export const PrLinkIssueInput = z.strictObject({
  repo: Text,
  pr: z.number().int().positive(),
  issueId: IssueId,
  relation: z.enum(["closes", "contributes"]),
});
export type PrLinkIssueInput = z.infer<typeof PrLinkIssueInput>;

export const PrStatusInput = z.strictObject({
  repo: Text,
  pr: z.number().int().positive(),
});
export type PrStatusInput = z.infer<typeof PrStatusInput>;

export const DecisionDiffCommentsInput = z.strictObject({
  decisionId: DecisionId,
  before: EventId.optional(),
});
export type DecisionDiffCommentsInput = z.infer<typeof DecisionDiffCommentsInput>;

export const DecisionExecuteInput = z.strictObject({
  decisionId: DecisionId,
});
export type DecisionExecuteInput = z.infer<typeof DecisionExecuteInput>;

/** 03 §5. Tool names grouped by layer. */
export const CoordinatorToolName = z.enum([
  "thread_open",
  "thread_note",
  "thread_list",
  "thread_read",
  "thread_status",
  "chat_reply",
  "memory_read",
  "memory_write",
  "board_query",
]);
export type CoordinatorToolName = z.infer<typeof CoordinatorToolName>;

export const OrchestratorToolName = z.enum([
  "thread_reply",
  "checklist_update",
  "decision_request",
  "decision_close",
  "report",
  "request_thread",
  "issue_save",
  "comment_save",
  "board_query",
  "role_list",
  "worker_call",
  "worker_prompt",
  "worker_cancel",
  "repo_branch_verify",
  "checks_run",
  "pr_open",
  "pr_link_issue",
  "pr_status",
  "decision_execute",
  "decision_diff_comments",
  "memory_read",
  "memory_write",
]);
export type OrchestratorToolName = z.infer<typeof OrchestratorToolName>;

/**
 * 03 §5-6. Tool inputs keyed by tool name. Tools that create something
 * (`thread_open`, `request_thread`, a new `issue_save`, `worker_call`, `pr_open`,
 * `decision_request`) take an `idempotencyKey` in their own schema so that a
 * retry returns the first result instead of creating a second PR, session or
 * issue.
 */
export const ToolInputs = z.strictObject({
  // Coordinator
  thread_open: ThreadOpenInput,
  thread_note: ThreadNoteInput,
  thread_list: ThreadListInput,
  thread_read: ThreadReadInput,
  thread_status: ThreadStatusInput,
  chat_reply: ChatReplyInput,
  memory_read: MemoryReadInput,
  memory_write: MemoryWriteInput,
  board_query: BoardQueryInput,
  // Orchestrator
  thread_reply: ThreadReplyInput,
  checklist_update: ChecklistUpdateInput,
  decision_request: DecisionRequestInput,
  decision_close: DecisionCloseInput,
  report: ReportInput,
  request_thread: RequestThreadInput,
  issue_save: IssueSaveInput,
  comment_save: CommentSaveInput,
  role_list: RoleListInput,
  worker_call: WorkerCallInput,
  worker_prompt: WorkerPromptInput,
  worker_cancel: WorkerCancelInput,
  repo_branch_verify: RepoBranchVerifyInput,
  checks_run: ChecksRunInput,
  pr_open: PrOpenInput,
  pr_link_issue: PrLinkIssueInput,
  pr_status: PrStatusInput,
  decision_execute: DecisionExecuteInput,
  decision_diff_comments: DecisionDiffCommentsInput,
});
export type ToolInputs = z.infer<typeof ToolInputs>;

/** Every tool name, Coordinator and Orchestrator. Worker calls no harness tool. */
export const ToolName = z.union([CoordinatorToolName, OrchestratorToolName]);
export type ToolName = z.infer<typeof ToolName>;

/** Tool input for a tool name. */
export type ToolInputOf<K extends keyof ToolInputs> = ToolInputs[K];
