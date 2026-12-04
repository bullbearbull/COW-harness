// Decision gates (P1), session locks (P2), boundary checks (P5) and secret
// checks (P6). Every function here is pure.

export {
  type BoundaryCategory,
  type BoundaryConfig,
  type BoundaryFinding,
  checkBoundary,
  DEFAULT_BOUNDARY_ENABLED,
  type NameDetector,
  type OutboundKind,
  SCHEDULE_PATTERNS,
  type ToggleCategory,
} from "./boundary.js";
export {
  checkDecisionAnswer,
  checkDecisionExecute,
  checkMergeMethod,
  DEFAULT_MERGE_METHODS,
  type DecisionRecord,
  type LiveState,
} from "./decision-gate.js";
export type { PolicyDenial, PolicyPass, PolicyRule } from "./result.js";
export { toToolError } from "./result.js";
export {
  checkSecrets,
  ENTROPY_BASE64_MIN_LENGTH,
  ENTROPY_BASE64_THRESHOLD,
  ENTROPY_HEX_MIN_LENGTH,
  ENTROPY_HEX_THRESHOLD,
  redactSecrets,
  type SecretFinding,
  type SecretKind,
  scanSecrets,
} from "./secrets.js";
export {
  decideWorkerCall,
  type IssueLockState,
  isOpenSession,
  OPEN_SESSION_STATES,
  type RoleChoices,
  type RoleLoad,
  type SessionState,
  type WaitReason,
  type WorkerCallPlan,
  type WorkerCallRequest,
} from "./session-lock.js";
