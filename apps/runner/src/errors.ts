export type RunnerErrorCode =
  | "invalid_input"
  | "not_found"
  | "forbidden"
  | "conflict"
  | "limit"
  | "timeout"
  | "upstream"
  | "absence_unverified"
  | "cleanup_failed"
  | "bundle_init_required";

export class RunnerError extends Error {
  readonly error: { code: RunnerErrorCode; message: string; retryable: boolean };

  constructor(code: RunnerErrorCode, message: string, retryable = false) {
    super(message);
    this.name = "RunnerError";
    this.error = { code, message, retryable };
  }
}

export class RunnerRouteUnsupported extends RunnerError {
  constructor() {
    super("not_found", "The route does not exist.");
  }
}

export function errorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("code" in error)) return undefined;
  return typeof error.code === "string" ? error.code : undefined;
}
