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
  prepare(input: WorkspacePrepare): Promise<{ head: string }>;
  call(sessionId: string, tool: WorkerToolName, input: unknown): Promise<unknown>;
  stopAll(sessionId: string): Promise<{ stopped: number }>;
}

async function notConnected(): Promise<never> {
  throw new ToolFailure("upstream", "The Worker runner is not connected.");
}

export const unconnectedWorkspace: WorkerWorkspace = {
  prepare: notConnected,
  call: notConnected,
  stopAll: notConnected,
};
