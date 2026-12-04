import { type PolicyDenial, toToolError } from "@cow-harness/policy";
import type { ErrorCode, ToolError } from "@cow-harness/protocol";

/**
 * Thrown inside the engine to end a tool call (or an API request) with a
 * `ToolError` (03 §6). Messages are short English sentences and never repeat
 * a blocked value.
 */
export class ToolFailure extends Error {
  readonly error: ToolError;

  constructor(code: ErrorCode, message: string, retryable = false) {
    super(message);
    this.name = "ToolFailure";
    this.error = { code, message, retryable };
  }

  static fromDenial(denial: PolicyDenial): ToolFailure {
    const error = toToolError(denial);
    return new ToolFailure(error.code, error.message, error.retryable);
  }
}

export function notFound(what: string): ToolFailure {
  return new ToolFailure("not_found", `${what} was not found.`);
}

export function forbidden(rule: string, message: string): ToolFailure {
  return new ToolFailure("forbidden", `${rule}: ${message}`);
}
