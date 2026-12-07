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

const pendingHolds = new WeakMap<EventLog, Set<string>>();
const holdKey = (...scope: string[]) => JSON.stringify(scope);

export function isBudgetHeld(log: EventLog, projectId: string, sessionId: string, issueId: string) {
  return (
    pendingHolds.get(log)?.has(holdKey(projectId, sessionId, issueId)) === true ||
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

export function recordRuntimeBudgetHold(
  log: EventLog,
  meta: ChangeMeta & { projectId: string },
  sessionId: string,
  issueId: string,
  reason: WorkerBudgetHeld["reason"],
  signal: AbortSignal,
): void {
  if (!pendingHolds.has(log)) pendingHolds.set(log, new Set());
  const pending = pendingHolds.get(log);
  const key = holdKey(meta.projectId, sessionId, issueId);
  const retry = () => {
    if (signal.aborted) return;
    pending?.delete(key);
    try {
      recordBudgetHold(log, meta, sessionId, issueId, reason);
    } catch {
      pending?.add(key);
      setTimeout(retry, 1_000).unref();
    }
  };
  retry();
}
