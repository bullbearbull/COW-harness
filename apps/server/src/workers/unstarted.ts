import type { Board, ChangeMeta, SessionRow } from "../board.js";
import type { EventLog } from "../events/log.js";

/** Only release a pending session for which this engine has no start or ambiguous dispatch evidence. */
export function releaseUnstartedWorker(
  board: Board,
  log: EventLog,
  row: SessionRow,
  meta: ChangeMeta & { projectId: string },
  terminal: "canceled" | "error",
): boolean {
  return log.transaction(() => {
    if (board.getSession(row.id)?.state !== "pending") return false;
    const evidence = log
      .list({
        projectId: meta.projectId,
        types: [
          "session.started",
          "session.preparing",
          "session.prepared",
          "session.start_unknown",
          "session.dispatching",
        ],
        limit: Number.MAX_SAFE_INTEGER,
      })
      .some(
        ({ line }) =>
          line.payload.sessionId === row.id &&
          (line.type !== "session.dispatching" || line.payload.external === true),
      );
    if (evidence) return false;
    board.setSessionState(row.id, terminal, meta);
    if (row.writes) board.finalizeSession(row.id, meta);
    log.append({
      ...meta,
      type: "session.unstarted_released",
      payload: { issueId: row.issueId, sessionId: row.id, terminal },
    });
    return true;
  });
}

export function recoverInterruptedDispatches(board: Board, log: EventLog, systemActorId: string) {
  for (const { line } of log.list({
    types: ["session.dispatch_reserved"],
    limit: Number.MAX_SAFE_INTEGER,
  })) {
    if (typeof line.payload.sessionId !== "string") continue;
    const row = board.getSession(line.payload.sessionId);
    if (row === undefined || row.state !== "pending") continue;
    releaseUnstartedWorker(
      board,
      log,
      row,
      {
        projectId: line.project,
        threadId: line.thread,
        actor: { kind: "system", id: systemActorId },
        trust: "relay",
        causedBy: line.id,
      },
      "error",
    );
  }
}
