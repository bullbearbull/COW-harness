import { z } from "zod";
import { Text } from "./common.js";
import { DecisionRequest, GuardedAction } from "./decisions.js";
import { DecisionId, IssueId } from "./ids.js";

/**
 * 03 §6. Every input whose shape this package can pin down. Fields the docs do
 * not shape (issue, comment and memory bodies, board filters, check profiles)
 * stay loose and are listed for the engine and board issues to decide.
 */

// Coordinator tools (03 §5).

export const ThreadOpenInput = z.strictObject({
  title: Text,
  goal: Text,
  citeMessageIds: z.array(Text),
  constraints: z.array(Text).optional(),
});
export type ThreadOpenInput = z.infer<typeof ThreadOpenInput>;

export const ThreadNoteInput = z.strictObject({
  threadId: Text,
  text: Text,
  citeMessageIds: z.array(Text).optional(),
});
export type ThreadNoteInput = z.infer<typeof ThreadNoteInput>;

export const ThreadListInput = z.strictObject({
  // Thread state filter; loose because this is the shared 02 §6 ThreadState.
  state: Text.optional(),
});
export type ThreadListInput = z.infer<typeof ThreadListInput>;

export const ThreadReadInput = z.strictObject({
  threadId: Text,
  cursor: Text.optional(),
});
export type ThreadReadInput = z.infer<typeof ThreadReadInput>;

export const ChatReplyInput = z.strictObject({
  text: Text,
  outputs: z.array(Text).optional(), // output refs; loose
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
  outputs: z.array(Text).optional(), // output refs; loose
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

export const DecisionRequestInput = DecisionRequest;
export type DecisionRequestInput = z.infer<typeof DecisionRequest>;

export const DecisionCloseInput = z.strictObject({
  decisionId: DecisionId,
  reason: Text,
});
export type DecisionCloseInput = z.infer<typeof DecisionCloseInput>;

export const ReportInput = z.strictObject({
  outcome: z.enum(["result", "blocked", "question"]),
  summary: Text,
  outputs: z.array(Text), // output refs; loose
});
export type ReportInput = z.infer<typeof ReportInput>;

export const RequestThreadInput = z.strictObject({
  text: Text,
  citeMessageIds: z.array(Text).optional(),
});
export type RequestThreadInput = z.infer<typeof RequestThreadInput>;

export const IssueSaveInput = z.strictObject({
  issue: z.record(z.string(), z.unknown()), // IssueSpec (05 §1) is not defined as a message type yet
});
export type IssueSaveInput = z.infer<typeof IssueSaveInput>;

export const CommentSaveInput = z.strictObject({
  issueId: IssueId,
  body: Text,
  parentId: Text.optional(),
});
export type CommentSaveInput = z.infer<typeof CommentSaveInput>;

export const WorkerListInput = z.strictObject({});
export type WorkerListInput = z.infer<typeof WorkerListInput>;

export const WorkerCallInput = z.strictObject({
  issueId: IssueId,
  workerId: Text,
  directive: Text,
  branchSlug: Text.optional(), // lowercase letters and `-`; the policy issue enforces it
  reason: Text, // why this Worker was chosen; recorded in the event log
});
export type WorkerCallInput = z.infer<typeof WorkerCallInput>;

export const WorkerPromptInput = z.strictObject({
  sessionId: Text,
  text: Text,
});
export type WorkerPromptInput = z.infer<typeof WorkerPromptInput>;

export const WorkerCancelInput = z.strictObject({
  sessionId: Text,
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
 * `decision_request`) also take an `idempotencyKey` so that a retry returns the
 * first result instead of creating a second PR, session or issue.
 */
export const ToolInputs = z.strictObject({
  // Coordinator
  thread_open: ThreadOpenInput.extend({ idempotencyKey: Text.optional() }),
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
  decision_request: DecisionRequestInput.extend({ idempotencyKey: Text.optional() }),
  decision_close: DecisionCloseInput,
  report: ReportInput,
  request_thread: RequestThreadInput,
  issue_save: IssueSaveInput.extend({ idempotencyKey: Text.optional() }),
  comment_save: CommentSaveInput,
  worker_list: WorkerListInput,
  worker_call: WorkerCallInput.extend({ idempotencyKey: Text.optional() }),
  worker_prompt: WorkerPromptInput,
  worker_cancel: WorkerCancelInput,
  repo_branch_verify: RepoBranchVerifyInput,
  checks_run: ChecksRunInput,
  pr_open: PrOpenInput.extend({ idempotencyKey: Text.optional() }),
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

/**
 * 03 §4-5. A tool call that executes a GuardedAction. This is the guarded
 * shape and it is not part of `ToolInputs`.
 */
export const GuardedToolCall = z.strictObject({
  decisionId: DecisionId,
  action: GuardedAction,
});
export type GuardedToolCall = z.infer<typeof GuardedToolCall>;
