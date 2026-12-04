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
