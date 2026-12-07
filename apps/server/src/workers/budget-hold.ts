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

const pendingHolds = new WeakMap<EventLog, Map<string, () => boolean>>();

export function flushPendingBudgetHolds(log: EventLog): void {
  for (const persist of [...(pendingHolds.get(log)?.values() ?? [])]) {
    if (!persist()) console.error("Could not persist Worker budget hold before shutdown.");
  }
}
const holdKey = (...scope: string[]) => JSON.stringify(scope);

// A later durable start supersedes a reservation hold, but not a runtime hold.
export function isBudgetHeld(log: EventLog, projectId: string, sessionId: string, issueId: string) {
  return (
    pendingHolds.get(log)?.has(holdKey(projectId, sessionId, issueId)) === true ||
    log.list({
      projectId,
      sessionId,
      issueId,
      types: [BUDGET_SEND_HELD, "session.started"],
      latest: 1,
    })[0]?.line.type === BUDGET_SEND_HELD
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
  const pending = pendingHolds.get(log) ?? new Map<string, () => boolean>();
  pendingHolds.set(log, pending);
  const key = holdKey(meta.projectId, sessionId, issueId);
  if (pending.has(key)) return;
  const persist = () => {
    pending.delete(key);
    try {
      recordBudgetHold(log, meta, sessionId, issueId, reason);
      return true;
    } catch {
      pending.set(key, persist);
      return false;
    }
  };
  const retry = () => {
    if (!signal.aborted && pending.get(key) === persist && !persist())
      setTimeout(retry, 1_000).unref();
  };
  pending.set(key, persist);
  retry();
}
