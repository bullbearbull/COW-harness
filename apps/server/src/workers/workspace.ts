import type { Board } from "../board.js";
import type { ReadOwner } from "../db/read-ownership.js";
import type { ReadCheckoutProof } from "../db/resume-store.js";
import { ToolFailure } from "../tools/errors.js";
import type { WorkerToolName } from "./tools.js";

export interface WorkspacePrepare {
  sessionId: string;
  issueId: string;
  branch: string | null;
  baseRef: string;
  resumeFrom?: string;
  unpushedRefs?: string[];
  readBranch?: string;
}

/** Keep persisted owner evidence bounded and free of whitespace or URL syntax. */
export function isPreparationOwner(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/u.test(value);
}

export interface WorkerWorkspace {
  borrowSavedReadCheckout?(
    board: Board,
    owner: ReadOwner & { projectId: string; sessionId: string; checkout: ReadCheckoutProof },
    signal: AbortSignal,
  ): Promise<{ head: string }>;

  /** Durable equality evidence for the configured write Runner, if supported. */
  preparationOwner?: () => string | undefined;
  /** Stop preparation when the engine aborts this signal. */
  prepare(
    input: WorkspacePrepare,
    signal: AbortSignal,
  ): Promise<{ head: string; runnerGeneration?: string }>;
  /**
   * Stops setup processes and removes only artifacts owned by this preparation.
   * Safe before or after prepare settles, including repeat or overlapping calls.
   */
  discardPreparation(sessionId: string): Promise<void>;
  call(sessionId: string, tool: WorkerToolName, input: unknown): Promise<unknown>;
  stopAll(sessionId: string): Promise<{ stopped: number }>;
}

async function notConnected(): Promise<never> {
  throw new ToolFailure("upstream", "The Worker runner is not connected.");
}

export const unconnectedWorkspace: WorkerWorkspace = {
  prepare: notConnected,
  discardPreparation: notConnected,
  call: notConnected,
  stopAll: notConnected,
};
