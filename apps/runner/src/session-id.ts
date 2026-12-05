import { RunnerError } from "./errors.js";

const MAX_SESSION_ID_BYTES = 8 * 1024;

/** Session IDs are opaque, serialized JSON values and child environment values, never paths. */
export function isSessionId(value: unknown): value is string {
  if (typeof value !== "string" || !value.trim() || value.includes("\0")) return false;
  // Bound JSON growth and stay well below the OS's per-environment-string
  // limits. Require UTF-8 round-tripping so the child marker retains identity.
  if (Buffer.byteLength(value, "utf8") > MAX_SESSION_ID_BYTES) return false;
  return Buffer.from(value, "utf8").toString("utf8") === value;
}

export function checkSessionId(sessionId: string): void {
  if (!isSessionId(sessionId)) {
    throw new RunnerError(
      "invalid_input",
      "The session ID must be nonblank, contain no NUL, and fit in 8 KiB of valid UTF-8.",
    );
  }
}
