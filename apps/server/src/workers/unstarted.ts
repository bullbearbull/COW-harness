import { OPEN_SESSION_STATES } from "@cow-harness/policy";
import type { Board, ChangeMeta, SessionRow } from "../board.js";
import type { EventLog } from "../events/log.js";
import { BUDGET_SEND_HELD, isBudgetHeld, isRuntimeBudgetHeld } from "./budget-hold.js";

type SessionMeta = ChangeMeta & { projectId: string };

export type LegacyWriteWorkspaceAbsent = (sessionId: string) => Promise<boolean>;

function pendingProof(log: EventLog, sessionId: string, projectId: string) {
  const query = { projectId, sessionId, latest: 1 };
  const external = { ...query, externalDispatch: true as const };
  const dispatch = log.list({ ...external, types: ["session.dispatching"] })[0];
  const unsafeDispatch =
    dispatch &&
    !log.list({
      ...query,
      types: [BUDGET_SEND_HELD],
      causedBy: dispatch.line.id,
    }).length;
  return {
    legacy:
      log.list({ ...query, types: ["session.dispatch_reserved", "session.dispatch_queued"] })
        .length === 0,
    unsafe:
      log.list({
        ...query,
        types: [
          "session.started",
          "session.preparing",
          "session.prepared",
          "session.start_unknown",
          "session.read_runtime_owned",
        ],
      }).length > 0 || unsafeDispatch === true,
  };
}

function hasClaimedStart(board: Board, sessionId: string): boolean {
  return board
    .boardDispatchesToRecover()
    .some(
      (dispatch) =>
        dispatch.sessionId === sessionId &&
        dispatch.recipe.kind === "start" &&
        dispatch.phase === "sending",
    );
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
    if (
      current?.state !== "pending" ||
      current.headSha !== null ||
      current.startObserved ||
      hasClaimedStart(board, row.id)
    )
      return false;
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
  requireReadDispatchEvidence = false,
): Promise<boolean> {
  const proof = pendingProof(log, row.id, meta.projectId);
  if (
    proof.unsafe ||
    row.state !== "pending" ||
    row.headSha !== null ||
    row.startObserved ||
    hasClaimedStart(board, row.id)
  )
    return false;
  if (proof.legacy && !row.writes && requireReadDispatchEvidence) {
    recordReadBlock(board, log, row.id, row.issueId, meta, "legacy_no_cancel_handler");
    return false;
  }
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
    if (isBudgetHeld(log, line.project, row.id, row.issueId)) continue;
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
    log.list({ projectId, sessionId, types: LOST_READ_EVENTS, latest: 1 }).at(-1)?.line.type ===
    "session.read_stop_pending"
  );
}

interface PendingRead {
  sessionId: string;
  issueId: string;
  previousState: string;
  workspaceNeverEntered: boolean;
  failedForegroundCleanup: boolean;
  meta: ChangeMeta & { projectId: string };
}

/** Record the cleanup barrier durably before attempting the authenticated stop port. */
function stageLostReadRuntimes(
  board: Board,
  log: EventLog,
  systemActorId: string,
  cancelId?: string,
): PendingRead[] {
  const pending = new Map<string, PendingRead>();
  for (const { line } of log.list({
    types: ["session.read_runtime_owned"],
    ...(cancelId ? { sessionId: cancelId } : {}),
    limit: Number.MAX_SAFE_INTEGER,
  })) {
    if (typeof line.payload.sessionId !== "string") continue;
    log.transaction(() => {
      const row = board.getSession(String(line.payload.sessionId));
      if (
        row === undefined ||
        row.writes ||
        row.branch !== null ||
        line.trust !== "relay" ||
        line.actor.kind !== "worker" ||
        line.actor.id !== row.workerId ||
        line.payload.issueId !== row.issueId
      )
        return;
      const issue = board.getIssue(row.issueId);
      if (issue?.projectId !== line.project || issue.threadId !== line.thread) return;
      if (
        row.id !== cancelId &&
        OPEN_SESSION_STATES.some((state) => state === row.state) &&
        isBudgetHeld(log, line.project, row.id, row.issueId)
      )
        return;
      const lastCleanup = log
        .list({
          projectId: line.project,
          ...(issue.threadId === null ? {} : { threadId: issue.threadId }),
          sessionId: row.id,
          types: ["session.cleanup_failed", "session.read_runtime_lost"],
          latest: 1,
        })
        .at(-1)?.line;
      const failedForegroundCleanup =
        (row.state === "error" || row.state === "canceled") &&
        lastCleanup?.type === "session.cleanup_failed" &&
        lastCleanup.trust === "relay" &&
        lastCleanup.actor.kind === "worker" &&
        lastCleanup.actor.id === row.workerId &&
        lastCleanup.payload.issueId === row.issueId;
      if (!failedForegroundCleanup && !OPEN_SESSION_STATES.some((state) => state === row.state))
        return;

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
        failedForegroundCleanup,
        // Older rows are ambiguous; only the newer protocol guarantees every
        // workspace entry was fenced by the prior durable preparing record.
        workspaceNeverEntered:
          row.state === "pending" &&
          line.payload.workspaceEntryFenced === true &&
          log.list({
            projectId: meta.projectId,
            sessionId: row.id,
            types: ["session.preparing", "session.prepared"],
            latest: 1,
          }).length === 0,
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

const READ_BLOCK_MESSAGES = {
  legacy_no_cancel_handler:
    "Operator confirmation required: this older read session has no dispatch evidence and no runner cancel handler.",
  no_stop_handler:
    "Operator confirmation required: the interrupted read session is holding its slot because no authenticated stop handler is registered.",
  stop_retries_failed:
    "The interrupted read session is holding its slot because the runner did not confirm a stop after repeated attempts.",
} as const;

function recordReadBlock(
  board: Board,
  log: EventLog,
  sessionId: string,
  issueId: string,
  meta: SessionMeta,
  reason: keyof typeof READ_BLOCK_MESSAGES,
): void {
  log.transaction(() => {
    const type = `session.read_stop_blocked_${reason}`;
    if (log.list({ projectId: meta.projectId, sessionId, types: [type], latest: 1 }).length) return;
    board.addActivity(
      { sessionId, authorId: meta.actor.id, type: "error", body: READ_BLOCK_MESSAGES[reason] },
      meta,
    );
    log.append({ ...meta, type, payload: { issueId, sessionId, reason } });
  });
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
  cancelId?: string,
): {
  firstPass: Promise<void>;
  registerStop: (stop: RecoveredReadStop) => void;
  close: () => void;
} {
  const pending = stageLostReadRuntimes(board, log, systemActorId, cancelId);
  const failures = new Map<string, number>();
  const confirmed = new Set<string>();
  const lifetime = new AbortController();
  let retry: ReturnType<typeof setTimeout> | undefined;
  let delay = STOP_BASE_DELAY_MS;
  let stop = initialStop;

  async function pass(): Promise<void> {
    if (lifetime.signal.aborted || pending.length === 0) return;
    for (const item of [...pending]) {
      if (lifetime.signal.aborted) return;
      const {
        sessionId,
        issueId,
        meta,
        previousState,
        workspaceNeverEntered,
        failedForegroundCleanup,
      } = item;
      const heldOpen = (row = board.getSession(sessionId)) =>
        row !== undefined &&
        OPEN_SESSION_STATES.some((state) => state === row.state) &&
        isRuntimeBudgetHeld(log, meta.projectId, sessionId, issueId);
      if (heldOpen()) continue;
      const availableStop = stop;
      if (!workspaceNeverEntered && !confirmed.has(sessionId) && availableStop === undefined) {
        try {
          recordReadBlock(board, log, sessionId, issueId, meta, "no_stop_handler");
        } catch {
          // Activity storage failure must not defeat the admission fence.
        }
        continue;
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      const attempt = new AbortController();
      const abort = () => attempt.abort();
      lifetime.signal.addEventListener("abort", abort, { once: true });
      let awaitingStop = !workspaceNeverEntered && !confirmed.has(sessionId);
      try {
        if (awaitingStop && availableStop !== undefined) {
          const timed = new Promise<never>((_, reject) => {
            attempt.signal.addEventListener(
              "abort",
              () => reject(new Error("Read stop interrupted.")),
              { once: true },
            );
            timer = setTimeout(abort, STOP_TIMEOUT_MS);
            timer.unref();
          });
          const stopped = await Promise.race([
            Promise.resolve().then(async () => {
              attempt.signal.throwIfAborted();
              if (heldOpen()) return false;
              await availableStop(sessionId, issueId, attempt.signal);
              return true;
            }),
            timed,
          ]);
          if (!stopped) continue;
        }
        if (lifetime.signal.aborted) return;
        if (attempt.signal.aborted) throw new Error("Read stop timed out.");
        awaitingStop = false;
        if (!workspaceNeverEntered) confirmed.add(sessionId);
        const held = log.transaction(() => {
          const row = board.getSession(sessionId);
          if (!row || row.writes || row.branch !== null) return;
          const open = OPEN_SESSION_STATES.some((state) => state === row.state);
          if (
            !open &&
            !(failedForegroundCleanup && (row.state === "error" || row.state === "canceled"))
          )
            return;
          if (!isReadStopPending(log, meta.projectId, sessionId)) return;
          if (heldOpen(row)) return true;
          if (open) board.setSessionState(row.id, row.id === cancelId ? "canceled" : "error", meta);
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
        if (held) continue;
        pending.splice(pending.indexOf(item), 1);
        failures.delete(sessionId);
        confirmed.delete(sessionId);
      } catch {
        // Retain the durable marker; never log arbitrary transport errors.
        if (!lifetime.signal.aborted && awaitingStop) {
          const count = (failures.get(sessionId) ?? 0) + 1;
          failures.set(sessionId, count);
          if (count >= 2) {
            try {
              recordReadBlock(board, log, sessionId, issueId, meta, "stop_retries_failed");
            } catch {
              // Keep retrying even if the diagnostic cannot be stored.
            }
          }
        }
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
