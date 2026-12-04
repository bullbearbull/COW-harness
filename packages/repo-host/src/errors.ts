import type { ErrorCode, ToolError } from "@cow-harness/protocol";

export class RepoHostError extends Error {
  readonly error: ToolError;

  constructor(code: ErrorCode, message: string, retryable = false) {
    super(message);
    this.name = "RepoHostError";
    this.error = { code, message, retryable };
  }
}
