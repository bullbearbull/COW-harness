import type { Board, ChangeMeta } from "../board.js";
import type { EventLog } from "../events/log.js";
import { ToolFailure } from "../tools/errors.js";

export const BUDGET_SEND_HELD = "session.budget_send_held";

export class WorkerBudgetHeld extends ToolFailure {
  constructor(readonly reason: NonNullable<ReturnType<Board["workerBudgetBlock"]>>) {
    super("conflict", reason);
  }
}

export function assertWorkerBudget(board: Board, projectId: string): void {
  const reason = board.workerBudgetBlock(projectId);
  if (reason) throw new WorkerBudgetHeld(reason);
}

export function isBudgetHeld(log: EventLog, projectId: string, sessionId: string, issueId: string) {
  return (
    log.list({ projectId, sessionId, issueId, types: [BUDGET_SEND_HELD], latest: 1 }).length > 0
  );
}

export function recordBudgetHold(
  log: EventLog,
  meta: ChangeMeta & { projectId: string },
  sessionId: string,
  issueId: string,
  reason: WorkerBudgetHeld["reason"],
): void {
  log.transaction(() => {
    if (!isBudgetHeld(log, meta.projectId, sessionId, issueId))
      log.append({
        ...meta,
        trust: "relay",
        type: BUDGET_SEND_HELD,
        payload: { sessionId, issueId, reason },
      });
  });
}
