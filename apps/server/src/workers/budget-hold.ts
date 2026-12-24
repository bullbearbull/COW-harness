import { OPEN_SESSION_STATES } from "@cow-harness/policy";
import type { Board, ChangeMeta } from "../board.js";
import type { OpenedDatabase } from "../db/open.js";
import type { EventLog } from "../events/log.js";
import { ToolFailure } from "../tools/errors.js";

export const RUNTIME_BUDGET_ENTRY_TYPES =
  "'session.started','session.read_runtime_owned','session.preparing','session.prepared'";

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

/** Read the persistent hold and stop/resume identity without touching either. */
export function budgetCancelSnapshot(log: EventLog, projectId: string, sessionId: string) {
  return budgetDatabases
    .get(log)
    ?.prepare(`SELECT h.generation,h.state,
    h.cause_seq AS causeSeq,h.requested_at AS requestedAt,
    EXISTS (SELECT 1 FROM project_budget_stop WHERE project_id=h.project_id) AS stopped,
    (SELECT max(rowid) FROM project_budget_resume_audit WHERE project_id=h.project_id) AS resume
    FROM project_budget_session_hold h WHERE h.project_id=? AND h.session_id=?`)
    .get(projectId, sessionId) as
    | {
        generation: number | null;
        state: "requested" | "preserved";
        causeSeq: number;
        requestedAt: string;
        stopped: number;
        resume: number | null;
      }
    | undefined;
}

export function requestRuntimeHold(
  log: EventLog,
  projectId: string,
  sessionId: string,
  writes: boolean,
) {
  const db = budgetDatabases.get(log);
  if (!db) return;
  // A missing read owner is uncertain, not generation zero or proof of preservation.
  const generation = `COALESCE((SELECT generation FROM read_worker_owner
    WHERE project_id=? AND session_id=?),${writes ? 1 : "NULL"})`;
  try {
    const requested = db
      .prepare(`INSERT INTO project_budget_session_hold
        (project_id,session_id,generation,state,cause_seq,requested_at)
      SELECT s.project_id,?,${generation},'requested',s.cause_seq,s.requested_at
      FROM project_budget_stop s JOIN project_budget_stop_phase p ON p.project_id=s.project_id
      WHERE s.project_id=?
      ON CONFLICT (project_id,session_id) DO NOTHING
      RETURNING generation,cause_seq,requested_at`)
      .get(sessionId, projectId, sessionId, projectId) as
      | { generation: number | null; cause_seq: number; requested_at: string }
      | undefined;
    if (!requested || requested.generation === null) return;
    return () => {
      db.prepare(`UPDATE project_budget_session_hold SET state='preserved'
        WHERE project_id=? AND session_id=? AND state='requested'
        AND generation=? AND cause_seq=? AND requested_at=? AND generation=${generation}`).run(
        projectId,
        sessionId,
        requested.generation,
        requested.cause_seq,
        requested.requested_at,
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
    // The per-session fence outlives the active stop and remains closed even
    // if its stored generation is unknown or disagrees with the live owner.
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
        AND type IN (${RUNTIME_BUDGET_ENTRY_TYPES})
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
