import { OPEN_SESSION_STATES } from "@cow-harness/policy";
import type { Board, ChangeMeta, SessionRow } from "../board.js";
import type { EventLog } from "../events/log.js";

type SessionMeta = ChangeMeta & { projectId: string };

export type LegacyWriteWorkspaceAbsent = (sessionId: string) => Promise<boolean>;

function pendingProof(log: EventLog, sessionId: string, projectId: string) {
  const related = log
    .list({
      projectId,
      types: [
        "session.dispatch_reserved",
        "session.dispatch_queued",
        "session.started",
        "session.preparing",
        "session.prepared",
        "session.start_unknown",
        "session.dispatching",
        "session.read_runtime_owned",
      ],
      limit: Number.MAX_SAFE_INTEGER,
    })
    .filter(({ line }) => line.payload.sessionId === sessionId);
  const reserved = (type: string) =>
    type === "session.dispatch_reserved" || type === "session.dispatch_queued";
  return {
    legacy: !related.some(({ line }) => reserved(line.type)),
    unsafe: related.some(
      ({ line }) =>
        !reserved(line.type) &&
        (line.type !== "session.dispatching" || line.payload.external === true),
    ),
  };
}

/** Only release a pending session for which this engine has no start or ambiguous dispatch evidence. */
export function releaseUnstartedWorker(
  board: Board,
  log: EventLog,
  row: SessionRow,
  meta: SessionMeta,
  terminal: "canceled" | "error",
  legacyWorkspaceVerifiedAbsent = false,
): boolean {
  return log.transaction(() => {
    const current = board.getSession(row.id);
    if (current?.state !== "pending" || current.headSha !== null) return false;
    const { legacy, unsafe } = pendingProof(log, row.id, meta.projectId);
    if (unsafe || (legacy && current.writes && !legacyWorkspaceVerifiedAbsent)) return false;
    board.setSessionState(row.id, terminal, meta);
    if (current.writes) board.finalizeSession(row.id, meta);
    log.append({
      ...meta,
      type: "session.unstarted_released",
      payload: {
        issueId: row.issueId,
        sessionId: row.id,
        terminal,
        ...(legacy && current.writes ? { reason: "legacy_workspace_verified_absent" } : {}),
      },
    });
    return true;
  });
}

export async function cancelUnstartedWorker(
  board: Board,
  log: EventLog,
  row: SessionRow,
  meta: SessionMeta,
  workspaceAbsent: LegacyWriteWorkspaceAbsent | undefined,
): Promise<boolean> {
  const proof = pendingProof(log, row.id, meta.projectId);
  if (proof.unsafe || row.state !== "pending" || row.headSha !== null) return false;
  if (!proof.legacy || !row.writes)
    return releaseUnstartedWorker(board, log, row, meta, "canceled");
  if (workspaceAbsent === undefined) return false;
  try {
    if (!(await workspaceAbsent(row.id))) return false;
  } catch {
    // Unknown workspace or process state is not proof of absence.
    return false;
  }
  // Recheck durable evidence inside the release transaction after inspection.
  return releaseUnstartedWorker(board, log, row, meta, "canceled", true);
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

const STOP_BASE_DELAY_MS = 250;
const STOP_MAX_DELAY_MS = 30_000;
const STOP_TIMEOUT_MS = 5_000;
const LOST_READ_EVENTS = ["session.read_stop_pending", "session.read_runtime_lost"];

export type RecoveredReadStop = (
  sessionId: string,
  issueId: string,
  signal: AbortSignal,
) => Promise<void>;

export function isReadStopPending(log: EventLog, projectId: string, sessionId: string): boolean {
  return (
    log
      .list({ projectId, types: LOST_READ_EVENTS, limit: Number.MAX_SAFE_INTEGER })
      .filter(({ line }) => line.payload.sessionId === sessionId)
      .at(-1)?.line.type === "session.read_stop_pending"
  );
}

interface PendingRead {
  sessionId: string;
  issueId: string;
  previousState: string;
  workspaceNeverEntered: boolean;
  meta: ChangeMeta & { projectId: string };
}

/** Record the cleanup barrier durably before attempting the authenticated stop port. */
function stageLostReadRuntimes(board: Board, log: EventLog, systemActorId: string): PendingRead[] {
  const pending = new Map<string, PendingRead>();
  const mayHaveEntered = new Set(
    log
      .list({
        types: ["session.preparing", "session.prepared"],
        limit: Number.MAX_SAFE_INTEGER,
      })
      .map(({ line }) => line.payload.sessionId),
  );
  for (const { line } of log.list({
    types: ["session.read_runtime_owned"],
    limit: Number.MAX_SAFE_INTEGER,
  })) {
    if (typeof line.payload.sessionId !== "string") continue;
    log.transaction(() => {
      const row = board.getSession(String(line.payload.sessionId));
      if (
        row === undefined ||
        row.writes ||
        row.branch !== null ||
        !OPEN_SESSION_STATES.some((state) => state === row.state) ||
        line.trust !== "relay" ||
        line.actor.kind !== "worker" ||
        line.actor.id !== row.workerId ||
        line.payload.issueId !== row.issueId
      )
        return;
      const issue = board.getIssue(row.issueId);
      if (issue?.projectId !== line.project || issue.threadId !== line.thread) return;
      const meta: ChangeMeta & { projectId: string } = {
        projectId: line.project,
        threadId: line.thread,
        actor: { kind: "system", id: systemActorId },
        trust: "relay",
        causedBy: line.id,
      };
      const item = {
        sessionId: row.id,
        issueId: row.issueId,
        previousState: row.state,
        // Older rows are ambiguous; only the newer protocol guarantees every
        // workspace entry was fenced by the prior durable preparing record.
        workspaceNeverEntered:
          row.state === "pending" &&
          line.payload.workspaceEntryFenced === true &&
          !mayHaveEntered.has(row.id),
        meta,
      };
      pending.set(row.id, item);
      if (!isReadStopPending(log, meta.projectId, row.id)) {
        log.append({
          ...meta,
          type: "session.read_stop_pending",
          payload: { issueId: row.issueId, sessionId: row.id, previousState: row.state },
        });
      }
    });
  }
  return [...pending.values()];
}

/**
 * Read-stop recovery uses only evidence of a local runtime. Missing or failed
 * transport must not free the session; retries are capped by timeout/backoff.
 */
export function recoverLostReadRuntimes(
  board: Board,
  log: EventLog,
  systemActorId: string,
  initialStop: RecoveredReadStop | undefined,
): {
  firstPass: Promise<void>;
  registerStop: (stop: RecoveredReadStop) => void;
  close: () => void;
} {
  const pending = stageLostReadRuntimes(board, log, systemActorId);
  const lifetime = new AbortController();
  let retry: ReturnType<typeof setTimeout> | undefined;
  let delay = STOP_BASE_DELAY_MS;
  let stop = initialStop;

  async function pass(): Promise<void> {
    if (lifetime.signal.aborted || pending.length === 0) return;
    for (const item of [...pending]) {
      if (lifetime.signal.aborted) return;
      const { sessionId, issueId, meta, previousState, workspaceNeverEntered } = item;
      const availableStop = stop;
      if (!workspaceNeverEntered && availableStop === undefined) continue;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const attempt = new AbortController();
      const abort = () => attempt.abort();
      lifetime.signal.addEventListener("abort", abort, { once: true });
      try {
        if (!workspaceNeverEntered && availableStop !== undefined) {
          const timed = new Promise<never>((_, reject) => {
            attempt.signal.addEventListener(
              "abort",
              () => reject(new Error("Read stop interrupted.")),
              { once: true },
            );
            timer = setTimeout(abort, STOP_TIMEOUT_MS);
            timer.unref();
          });
          await Promise.race([
            Promise.resolve().then(() => {
              attempt.signal.throwIfAborted();
              return availableStop(sessionId, issueId, attempt.signal);
            }),
            timed,
          ]);
        }
        if (lifetime.signal.aborted) return;
        if (attempt.signal.aborted) throw new Error("Read stop timed out.");
        log.transaction(() => {
          const row = board.getSession(sessionId);
          if (!row || !OPEN_SESSION_STATES.some((state) => state === row.state)) return;
          if (!isReadStopPending(log, meta.projectId, sessionId)) return;
          board.setSessionState(row.id, "error", meta);
          board.addActivity(
            {
              sessionId,
              authorId: systemActorId,
              type: "error",
              body: workspaceNeverEntered
                ? "The local read Worker was interrupted before entering a runner workspace."
                : "The local read Worker was interrupted and the runner confirmed it stopped.",
            },
            meta,
          );
          log.append({
            ...meta,
            type: "session.read_runtime_lost",
            payload: {
              issueId,
              sessionId,
              previousState,
              confirmedBy: workspaceNeverEntered ? "workspace_not_entered" : "runner_stop",
            },
          });
        });
        pending.splice(pending.indexOf(item), 1);
      } catch {
        // Retain the durable marker (without logging arbitrary transport errors).
      } finally {
        clearTimeout(timer);
        lifetime.signal.removeEventListener("abort", abort);
      }
    }
    if (!lifetime.signal.aborted && pending.length > 0) {
      retry = setTimeout(() => void pass(), delay);
      retry.unref();
      delay = Math.min(delay * 2, STOP_MAX_DELAY_MS);
    }
  }

  return {
    firstPass: pass(),
    registerStop(handler) {
      stop = handler;
    },
    close() {
      clearTimeout(retry);
      lifetime.abort();
    },
  };
}
