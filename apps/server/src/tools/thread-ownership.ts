import type { Board } from "../board.js";
import { notFound, ToolFailure } from "./errors.js";
import type { ToolCall } from "./runner.js";

/** 02 §3. Check ownership before inspecting any saved receipt. */
export function requireOwnedThread(board: Board, call: ToolCall) {
  if (call.threadId === null) throw new ToolFailure("forbidden", "This tool needs a thread.");
  const thread = board.getThread(call.threadId);
  if (thread === undefined || thread.projectId !== call.projectId)
    throw notFound(`Thread ${call.threadId}`);
  if (thread.orchestratorId !== call.agent.id)
    throw new ToolFailure("forbidden", "The Orchestrator does not own this thread.");
  return thread;
}

export function requireOwnedIssue(board: Board, issueId: string, call: ToolCall) {
  const issue = board.getIssue(issueId);
  if (issue === undefined || issue.projectId !== call.projectId) throw notFound(`Issue ${issueId}`);
  if (issue.threadId !== call.threadId)
    throw new ToolFailure("forbidden", "An Orchestrator can only change its own thread's issues.");
  return issue;
}
