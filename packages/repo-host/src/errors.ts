import type { ErrorCode, ToolError } from "@cow-harness/protocol";

export class RepoHostError extends Error {
  readonly error: ToolError;

  constructor(code: ErrorCode, message: string, retryable = false) {
    super(message);
    this.name = "RepoHostError";
    this.error = { code, message, retryable };
  }
}

/** The adapter can prove this attempt did not update the merge target. */
export class MergeNoEffectError extends RepoHostError {
  readonly outcome = "no_effect" as const;

  constructor(
    code: ErrorCode,
    message: string,
    retryable = false,
    readonly reason: "head_changed" | "merge_refused" = "merge_refused",
  ) {
    super(code, message, retryable);
    this.name = "MergeNoEffectError";
  }
}

/** The adapter knows that the attempted pull request creation made no change. */
export class PullOpenNoEffectError extends RepoHostError {
  constructor(code: ErrorCode, message: string, retryable = false) {
    super(code, message, retryable);
    this.name = "PullOpenNoEffectError";
  }
}

/** The adapter refused branch deletion before it sent any mutation. */
export class BranchDeleteNoEffectError extends RepoHostError {
  constructor(code: ErrorCode, message: string, retryable = true) {
    super(code, message, retryable);
    this.name = "BranchDeleteNoEffectError";
  }
}
