import type { WorkerStart } from "../ports.js";

export type DispatchRecipe =
  | { kind: "start"; request: Omit<WorkerStart, "directive">; waits: boolean }
  | { kind: "prompt"; attemptId: string; queued?: boolean };

export type DispatchOutcome =
  | { status: "started" | "prompted" | "pending"; sessionId: string }
  | {
      status: "failed" | "unknown";
      sessionId: string;
      error: { code: "upstream" | "timeout" | "not_found" | "conflict" | "limit"; message: string };
    };
