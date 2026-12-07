import { OPEN_SESSION_STATES } from "@cow-harness/policy";
import type { Board, SessionRow } from "../board.js";
import type { EventLog } from "../events/log.js";
import { isBudgetHeld } from "./budget-hold.js";
import { isReadStopPending } from "./unstarted.js";

/** A durable reserved board recipe is replayable only until any start was claimed. */
function isUnsentBoardRead(
  board: Board,
  log: EventLog,
  row: SessionRow,
  projectId: string,
): boolean {
  if (row.state !== "pending" || row.startObserved) return false;
  const [dispatch, additional] = board.workerStartDispatches(row.id);
  if (
    dispatch === undefined ||
    additional !== undefined ||
    dispatch.phase !== "reserved" ||
    dispatch.sendingBootId !== null ||
    dispatch.outcome !== null ||
    dispatch.recipe.kind !== "start"
  )
    return false;
  const request = dispatch.recipe.request;
  return (
    request.sessionId === row.id &&
    request.issueId === row.issueId &&
    request.workerId === row.workerId &&
    request.branch === null &&
    log.list({
      projectId,
      sessionId: row.id,
      types: [
        "session.dispatch_reserved",
        "session.dispatching",
        "session.start_unknown",
        "session.started",
        "session.read_runtime_owned",
        "session.preparing",
        "session.prepared",
      ],
      latest: 1,
    }).length === 0
  );
}

/** Restore capacity without touching unproven, external, or write runtimes. */
export function recoverEphemeralReads(
  board: Board,
  log: EventLog,
  systemActorId: string,
  hasAuthenticatedStop = false,
  cancelId?: string,
): void {
  let afterSeq = 0;
  for (;;) {
    const batch = log.list({ types: ["session.created"], afterSeq, limit: 256 });
    if (batch.length === 0) break;
    for (const { seq, line } of batch) {
      afterSeq = seq;
      const { sessionId, issueId, workerId, runtime } = line.payload;
      if (
        (cancelId !== undefined && sessionId !== cancelId) ||
        runtime !== "ephemeral_read" ||
        typeof sessionId !== "string" ||
        line.payload.writes !== false ||
        line.payload.branch !== null
      )
        continue;
      log.transaction(() => {
        const row = board.getSession(sessionId);
        if (
          row === undefined ||
          row.writes ||
          row.branch !== null ||
          row.headSha !== null ||
          !OPEN_SESSION_STATES.some((state) => state === row.state) ||
          row.issueId !== issueId ||
          row.workerId !== workerId
        )
          return;
        const issue = board.getIssue(row.issueId);
        if (
          issue === undefined ||
          issue.projectId !== line.project ||
          issue.threadId !== line.thread
        )
          return;
        // A previously staged or failed cleanup requires the authenticated
        // recovery path, not the no-process borrowed checkout shortcut.
        if (
          (sessionId !== cancelId && isBudgetHeld(log, line.project, sessionId, row.issueId)) ||
          isReadStopPending(log, line.project, sessionId) ||
          log.list({
            projectId: line.project,
            sessionId,
            types: ["session.cleanup_failed"],
            latest: 1,
          }).length > 0
        )
          return;
        // Let the board's dispatch recovery own known-unsent requests. It can
        // leave them reserved while paused or send them after readiness.
        if (isUnsentBoardRead(board, log, row, line.project)) return;
        // Keep the session open for an authenticated stop or a provable non-entry.
        const query = { projectId: line.project, sessionId, latest: 1 };
        const owned = log.list({ ...query, types: ["session.read_runtime_owned"] })[0]?.line;
        const startObserved = () =>
          log.list({
            ...query,
            types: ["session.started", "session.preparing", "session.prepared"],
          }).length > 0;
        if (
          owned?.thread === line.thread &&
          owned.payload.issueId === row.issueId &&
          owned.trust === "relay" &&
          owned.actor.kind === "worker" &&
          owned.actor.id === row.workerId &&
          (hasAuthenticatedStop
            ? owned.payload.workspaceEntryFenced === true ||
              row.state !== "pending" ||
              startObserved()
            : owned.payload.workspaceEntryFenced === true &&
              row.state === "pending" &&
              !startObserved())
        )
          return;
        const meta = {
          projectId: line.project,
          threadId: line.thread,
          actor: { kind: "system" as const, id: systemActorId },
          trust: "relay" as const,
          causedBy: line.id,
        };
        board.setSessionState(sessionId, sessionId === cancelId ? "canceled" : "error", meta);
        board.addActivity(
          {
            sessionId,
            authorId: systemActorId,
            type: "error",
            body: "The local read-only Worker was interrupted by an engine restart.",
          },
          meta,
        );
        log.append({
          ...meta,
          type: "session.read_runtime_interrupted",
          payload: { sessionId, issueId: row.issueId, previousState: row.state },
        });
      });
    }
  }
}
