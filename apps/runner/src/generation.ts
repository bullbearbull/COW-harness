import { RunnerError } from "./errors.js";

const generationPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;

export function isGeneration(value: unknown): value is string {
  return typeof value === "string" && value.length === 36 && generationPattern.test(value);
}

export function validateGeneration(value: string): void {
  if (!isGeneration(value))
    throw new RunnerError("invalid_input", "The workspace generation is invalid.");
}

export function isRunnerSessionId(value: unknown): value is string {
  return (
    typeof value === "string" && value.trim() === value && /^ses_[0-9A-Za-z]{1,64}$/u.test(value)
  );
}

export const GUARDED_PREPARE = "/v1/workspaces/prepare-guarded";
export const GUARDED_REMOVE = "/v1/workspaces/remove-guarded";

export interface SessionGeneration {
  issueId: string;
  sessionId: string;
  generation: string;
}

export type PreparationState = "present" | "absent" | "unknown";
export const CANCEL_PREPARATION = "/v1/workspaces/cancel-preparation";
export const PREPARATION_STATUS = "/v1/workspaces/preparation-status";
export const INSPECT_INTERRUPTED_PREPARATION = "/v1/workspaces/inspect-interrupted-preparation";
export const VERIFY_PREPARATION_SEAL = "/v1/workspaces/verify-preparation-seal";
export const SEAL_INTERRUPTED_PREPARATION = "/v1/workspaces/seal-interrupted-preparation";
export type InterruptedPreparation =
  | { state: "absent" | "complete" | "unknown" }
  | { state: "pending"; generation: string };
export const TERMINATION_STATUS = "/v1/sessions/termination-status";
