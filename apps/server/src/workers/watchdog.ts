import { WORKER_STALE, type WorkerWakeType, workerWakeReason } from "../agents/wakes.js";
import { type Board, type IssueRow, type SessionRow, WORKER_STALE_MS } from "../board.js";
import type { Clock } from "../clock.js";
import type { EventLog } from "../events/log.js";
import { isBudgetHeld } from "./budget-hold.js";

function recorded(log: EventLog, session: SessionRow, issue: IssueRow, type: WorkerWakeType) {
  return (
    log.list({
      projectId: issue.projectId,
      types: [type],
      sessionId: session.id,
      issueId: issue.id,
      limit: 1,
    }).length > 0
  );
}

export function recordWorkerWatchdog(
  log: EventLog,
  session: SessionRow,
  issue: IssueRow,
  type: WorkerWakeType,
): void {
  log.transaction(() => {
    if (recorded(log, session, issue, type)) return;
    log.append({
      projectId: issue.projectId,
      threadId: issue.threadId,
      actor: { kind: "worker", id: session.workerId },
      trust: "relay",
      type,
      payload: { sessionId: session.id, issueId: issue.id, reason: workerWakeReason(type) },
    });
  });
}

/** Track persisted activity without observing a UI view or changing session state. */
export function attachStaleWorkerMonitoring(board: Board, log: EventLog, clock: Clock): () => void {
  const scheduled = new Map<string, ReturnType<typeof setTimeout>>();
  const cancel = (sessionId: string) => {
    clearTimeout(scheduled.get(sessionId));
    scheduled.delete(sessionId);
  };

  const queue = (sessionId: string, callback: () => void, ms: number) => {
    const timer = setTimeout(() => {
      scheduled.delete(sessionId);
      callback();
    }, ms);
    timer.unref();
    scheduled.set(sessionId, timer);
  };

  const refresh = (sessionId: string) => {
    cancel(sessionId);
    try {
      const session = board.getSession(sessionId);
      if (session?.state !== "active") return;
      const at = Date.parse(session.lastActivityAt ?? session.updatedAt) + WORKER_STALE_MS;
      if (!Number.isFinite(at)) return;
      queue(
        sessionId,
        () => check(sessionId),
        Math.min(2 ** 31 - 1, Math.max(0, at - clock.now())),
      );
    } catch {
      console.warn("Could not schedule a Worker activity check.");
      queue(sessionId, () => refresh(sessionId), 1_000);
    }
  };

  const check = (sessionId: string) => {
    try {
      log.transaction(() => {
        const session = board.getSession(sessionId);
        if (session?.state !== "active") return;
        const last = Date.parse(session.lastActivityAt ?? session.updatedAt);
        if (!Number.isFinite(last)) return;
        if (clock.now() < last + WORKER_STALE_MS) {
          refresh(sessionId);
          return;
        }
        const issue = board.getIssue(session.issueId);
        if (issue && !isBudgetHeld(log, issue.projectId, session.id, issue.id))
          recordWorkerWatchdog(log, session, issue, WORKER_STALE);
      });
    } catch {
      console.warn("Could not record a stale Worker session.");
      // The event and its queued wake roll back together and can be retried.
      queue(sessionId, () => check(sessionId), 1_000);
    }
  };

  const unsubscribe = log.subscribe(({ line }) => {
    if (
      line.type !== "session.created" &&
      line.type !== "session.updated" &&
      line.type !== "session.finalized" &&
      line.type !== "activity.created" &&
      line.type !== "session.action_completed"
    )
      return;
    const activity = line.payload.activity as { sessionId?: unknown } | undefined;
    const sessionId = line.payload.sessionId ?? activity?.sessionId;
    if (typeof sessionId === "string") refresh(sessionId);
  });
  for (const session of board.listActiveSessions()) refresh(session.id);

  return () => {
    unsubscribe();
    for (const id of scheduled.keys()) cancel(id);
  };
}
