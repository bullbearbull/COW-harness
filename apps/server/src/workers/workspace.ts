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

export interface WorkerWorkspace {
  /** Durable equality evidence for the configured write Runner, if supported. */
  preparationOwner?: () => string | undefined;
  /** Stop preparation when the engine aborts this signal. */
  prepare(input: WorkspacePrepare, signal: AbortSignal): Promise<{ head: string }>;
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
