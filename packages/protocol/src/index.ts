// Message, tool and board schemas (zod) and types.

/**
 * 06 §1. The protocol schema version recorded on every event. Bump it by one
 * for any tool definition change, even a compatible addition; training samples
 * use it to pick the tool definitions (06 §2).
 */
export const PROTOCOL_SCHEMA_VERSION = 5;

export { ALIAS_LETTERS, ALIAS_PATTERN, AliasTable, aliasIdPatterns } from "./aliases.js";
export {
  ActorKind,
  ActorRef,
  GitSha,
  isClosedThread,
  OutputRef,
  Text,
  ThreadBlocker,
  ThreadLifecycleAction,
  ThreadState,
  Timestamp,
  Trust,
} from "./common.js";
export {
  checkDecisionRequest,
  DecisionAnswer,
  DecisionClose,
  DecisionOption,
  DecisionRequest,
  type DecisionRequestIssue,
  DecisionRequestShape,
  GuardedAction,
  MergeHostOutcome,
  MergeMethod,
  PreservedRetirement,
} from "./decisions.js";
export {
  DiffLineAnchor,
  DiffLineComment,
  DiffSide,
  type UnifiedDiffRow,
  unifiedDiffRows,
} from "./diff-lines.js";
export { EventLogLine } from "./events.js";
export {
  ActivityId,
  ActorId,
  AnyId,
  CommentId,
  DecisionId,
  EventId,
  ID_PREFIXES,
  type IdPrefix,
  IssueId,
  idSchema,
  ProjectId,
  SessionId,
  ThreadId,
  ULID_PATTERN,
} from "./ids.js";
export { toJsonSchema, toolDefinitions } from "./json-schema.js";
export {
  type BodyOf,
  ChecklistStep,
  ChecklistUpdate,
  Cite,
  MessageBodies,
  MessageEnvelope,
  MessageEnvelopeShape,
  MessageKind,
  SessionEventBody,
  TextBody,
  TextWithOutputsBody,
  ThreadOpen,
  ThreadReport,
} from "./messages.js";
export {
  AssignmentTarget,
  Effort,
  ModelAssignment,
  ModelAssignmentChange,
  ModelGroup,
  RoleBudget,
  RoleEffort,
  RoleId,
  RoleLimits,
  RoleSpec,
  roleWritesBranch,
} from "./roles.js";
export { Activity, ActivityKind, SessionRun, SessionState } from "./session.js";
export {
  AnyToolResult,
  ErrorCode,
  ToolError,
  ToolResult,
  type ToolResultOf,
} from "./tool-result.js";
export {
  BoardQueryInput,
  ChatReplyInput,
  ChecklistUpdateInput,
  ChecksRunInput,
  CommentSaveInput,
  CoordinatorToolName,
  DecisionCloseInput,
  DecisionDiffCommentsInput,
  DecisionExecuteInput,
  DecisionRequestInput,
  IdempotencyKey,
  IssueSaveInput,
  IssueSpec,
  MemoryReadInput,
  MemoryWriteInput,
  OrchestratorToolName,
  PrLinkIssueInput,
  PrOpenInput,
  PrStatusInput,
  RepoBranchVerifyInput,
  ReportInput,
  RequestThreadInput,
  RoleListInput,
  RoleListResult,
  ThreadListInput,
  ThreadNoteInput,
  ThreadOpenInput,
  ThreadOpenResult,
  ThreadReadInput,
  ThreadReplyInput,
  ThreadStatusInput,
  type ToolInputOf,
  ToolInputs,
  ToolName,
  WorkerCallInput,
  WorkerCancelInput,
  WorkerPromptInput,
} from "./tools.js";
export { WorkerCheck, WorkerPatch, WorkerResult, WorkerResultShape } from "./worker-result.js";
