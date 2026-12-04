// Message, tool and board schemas (zod) and types.

/**
 * 06 §1. The protocol schema version recorded on every event. Bump it by one
 * for any tool definition change, even a compatible addition; training samples
 * use it to pick the tool definitions (06 §2).
 */
export const PROTOCOL_SCHEMA_VERSION = 1;

export { ALIAS_LETTERS, ALIAS_PATTERN, AliasTable, aliasIdPatterns } from "./aliases.js";
export {
  ActorKind,
  ActorRef,
  GitSha,
  OutputRef,
  Text,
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
} from "./decisions.js";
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
export { Activity, ActivityKind, SessionState } from "./session.js";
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
  ThreadListInput,
  ThreadNoteInput,
  ThreadOpenInput,
  ThreadOpenResult,
  ThreadReadInput,
  ThreadReplyInput,
  type ToolInputOf,
  ToolInputs,
  ToolName,
  WorkerCallInput,
  WorkerCancelInput,
  WorkerListInput,
  WorkerPromptInput,
} from "./tools.js";
export { WorkerCheck, WorkerPatch, WorkerResult, WorkerResultShape } from "./worker-result.js";
