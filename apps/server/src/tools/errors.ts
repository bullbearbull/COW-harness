import { type PolicyDenial, redactSecrets, toToolError } from "@cow-harness/policy";
import type { ActorKind, ErrorCode, ToolError } from "@cow-harness/protocol";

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

const actorKinds: Record<ActorKind, string> = {
  human: "person",
  worker: "Worker",
  coordinator: "Coordinator",
  orchestrator: "Orchestrator",
  system: "system actor",
};

/** Only handle-uniqueness conflicts get this error; other database errors still propagate. */
export class ActorHandleConflict extends ToolFailure {
  constructor(
    handle: string,
    readonly existingKind: ActorKind,
    readonly attemptedKind: ActorKind,
  ) {
    const label = JSON.stringify(redactSecrets(handle).text).replace(
      /[\u2028\u2029]/gu,
      (separator) => (separator === "\u2028" ? "\\u2028" : "\\u2029"),
    );
    super("conflict", `Handle ${label} is already used by a ${actorKinds[existingKind]}.`);
    this.name = "ActorHandleConflict";
  }
}

export function notFound(what: string): ToolFailure {
  return new ToolFailure("not_found", `${what} was not found.`);
}

export function forbidden(rule: string, message: string): ToolFailure {
  return new ToolFailure("forbidden", `${rule}: ${message}`);
}
