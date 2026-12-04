import { z } from "zod";
import { OutputRef, Text, ThreadState } from "./common.js";
import { checkDecisionRequest, DecisionRequestShape } from "./decisions.js";
import { ActorId, CommentId, DecisionId, EventId, IssueId, SessionId, ThreadId } from "./ids.js";

/**
 * 03 §6. Every input whose shape this package can pin down. Fields the docs do
 * not shape (comment and memory bodies, board filters, check profiles) stay
 * loose and are listed for the engine and board issues to decide.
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

export const ChatReplyInput = z.strictObject({
  text: Text,
  outputs: z.array(OutputRef).optional(),
});
export type ChatReplyInput = z.infer<typeof ChatReplyInput>;

export const MemoryReadInput = z.strictObject({
  subject: Text.optional(),
});
export type MemoryReadInput = z.infer<typeof MemoryReadInput>;

export const MemoryWriteInput = z.strictObject({
  subject: Text,
  content: Text,
});
export type MemoryWriteInput = z.infer<typeof MemoryWriteInput>;

export const BoardQueryInput = z.strictObject({
  filter: z.record(z.string(), z.unknown()), // filter shape is not defined by the docs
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
});
export type CommentSaveInput = z.infer<typeof CommentSaveInput>;

export const WorkerListInput = z.strictObject({});
export type WorkerListInput = z.infer<typeof WorkerListInput>;

export const WorkerCallInput = z.strictObject({
  issueId: IssueId,
  workerId: ActorId,
  directive: Text,
  branchSlug: Text.optional(), // lowercase letters and `-`; the policy issue enforces it
  reason: Text, // why this Worker was chosen; recorded in the event log
  idempotencyKey: IdempotencyKey.optional(),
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
  "worker_list",
  "worker_call",
  "worker_prompt",
  "worker_cancel",
  "repo_branch_verify",
  "checks_run",
  "pr_open",
  "pr_link_issue",
  "pr_status",
  "decision_execute",
  "memory_read",
  "memory_write",
]);
export type OrchestratorToolName = z.infer<typeof OrchestratorToolName>;

/**
 * 03 §5-6. Tool inputs keyed by tool name. Tools that create something
 * (`thread_open`, a new `issue_save`, `worker_call`, `pr_open`,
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
  worker_list: WorkerListInput,
  worker_call: WorkerCallInput,
  worker_prompt: WorkerPromptInput,
  worker_cancel: WorkerCancelInput,
  repo_branch_verify: RepoBranchVerifyInput,
  checks_run: ChecksRunInput,
  pr_open: PrOpenInput,
  pr_link_issue: PrLinkIssueInput,
  pr_status: PrStatusInput,
  decision_execute: DecisionExecuteInput,
});
export type ToolInputs = z.infer<typeof ToolInputs>;

/** Every tool name, Coordinator and Orchestrator. Worker calls no harness tool. */
export const ToolName = z.union([CoordinatorToolName, OrchestratorToolName]);
export type ToolName = z.infer<typeof ToolName>;

/** Tool input for a tool name. */
export type ToolInputOf<K extends keyof ToolInputs> = ToolInputs[K];
