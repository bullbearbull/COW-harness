import { OPEN_SESSION_STATES } from "@cow-harness/policy";
import type { Board, ChangeMeta } from "../board.js";
import type { OpenedDatabase } from "../db/open.js";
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

const budgetDatabases = new WeakMap<EventLog, OpenedDatabase["sqlite"]>();

export function bindBudgetHolds(log: EventLog, db: OpenedDatabase["sqlite"]): void {
  budgetDatabases.set(log, db);
}

export function requestRuntimeHold(
  log: EventLog,
  projectId: string,
  sessionId: string,
  writes: boolean,
) {
  const db = budgetDatabases.get(log);
  if (!db) return;
  const generation = `COALESCE((SELECT generation FROM read_worker_owner
    WHERE project_id=? AND session_id=?),${writes ? 1 : 0})`;
  try {
    const requested = db
      .prepare(`INSERT INTO project_budget_session_hold
      SELECT ?,?,${generation},'requested'
      ON CONFLICT (project_id,session_id) DO NOTHING RETURNING generation`)
      .get(projectId, sessionId, projectId, sessionId) as { generation: number } | undefined;
    if (!requested) return;
    return () => {
      db.prepare(`UPDATE project_budget_session_hold SET state='preserved'
        WHERE project_id=? AND session_id=? AND state='requested'
        AND generation=? AND generation=${generation}`).run(
        projectId,
        sessionId,
        requested.generation,
        projectId,
        sessionId,
      );
    };
  } catch {
    // No completion proof. The durable project stop still fences this runtime on restart.
    return;
  }
}

export function isRuntimeBudgetHeld(
  log: EventLog,
  projectId: string,
  sessionId: string,
  issueId: string,
  onLookupError?: (error: unknown) => void,
): boolean {
  const db = budgetDatabases.get(log);
  try {
    if (
      db
        ?.prepare("SELECT 1 FROM project_budget_session_hold WHERE project_id=? AND session_id=?")
        .get(projectId, sessionId)
    )
      return true;
    if (db?.prepare("SELECT 1 FROM project_budget_stop WHERE project_id=?").get(projectId)) {
      // An abort, crash, or failed hold write cannot cancel durable workspace-entry evidence.
      return (
        db
          .prepare(`SELECT 1 FROM event WHERE project_id=? AND trust='relay'
        AND type IN ('session.started','session.read_runtime_owned','session.preparing','session.prepared')
        AND json_extract(payload,'$.sessionId')=? AND json_extract(payload,'$.issueId')=?
        AND EXISTS (SELECT 1 FROM agent_session WHERE id=?
          AND state IN (${OPEN_SESSION_STATES.map(() => "?").join(",")}))
        LIMIT 1`)
          .get(projectId, sessionId, issueId, sessionId, ...OPEN_SESSION_STATES) !== undefined
      );
    }
  } catch (error) {
    onLookupError?.(error);
    return true;
  }
  return false;
}

export function isBudgetHeld(log: EventLog, projectId: string, sessionId: string, issueId: string) {
  return (
    isRuntimeBudgetHeld(log, projectId, sessionId, issueId) ||
    hasBudgetHoldMarker(log, projectId, sessionId, issueId)
  );
}

// A later durable start supersedes a reservation marker.
function hasBudgetHoldMarker(log: EventLog, projectId: string, sessionId: string, issueId: string) {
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
    if (!hasBudgetHoldMarker(log, meta.projectId, sessionId, issueId))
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
