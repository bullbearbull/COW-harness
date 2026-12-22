import { setTimeout as sleep } from "node:timers/promises";
import { isOpenSession } from "@cow-harness/policy";
import { SessionState } from "@cow-harness/protocol";
import type { DispatchOutcome } from "../board/dispatch-record.js";
import type { BoardDispatchRow, ChangeMeta, IssueRow } from "../board.js";
import { roleSpec } from "../settings.js";
import {
  isBudgetHeld,
  isRuntimeBudgetHeld,
  recordBudgetHold,
  WorkerBudgetHeld,
} from "../workers/budget-hold.js";
import {
  assertWorkerCallNotRepeated,
  callFingerprint,
  REPEATED_WORKER_FAILURE_MESSAGE,
} from "../workers/repeated-failures.js";
import { ToolFailure } from "./errors.js";
import {
  resolveStartResume,
  sendBoardWorkerCall,
  unconfirmedDispatch,
  type WorkerCallDeps,
  type WorkerResume,
  workerStartNotSent,
} from "./worker-dispatch.js";

type Mode = "original" | "retry" | "startup" | "drain";
// Short, bounded retries apply only before a durable send can be observed.
const CLAIM_BACKOFF_MS = [20, 40] as const;

function bootRecheckCandidate(row: BoardDispatchRow): boolean {
  return (
    row.phase === "reserved" &&
    row.sendingBootId === null &&
    row.outcome === null &&
    row.recipe.kind === "start" &&
    !row.recipe.waits
  );
}

function transientLookup(error: unknown): boolean {
  if (error instanceof WorkerBudgetHeld) return error.reason === "budget_stop_unconfirmed";
  if (error instanceof ToolFailure) return error.error.retryable;
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    typeof error.code === "string" &&
    /^SQLITE_(BUSY|LOCKED)(_|$)/.test(error.code)
  );
}

const startupRechecks = new WeakMap<WorkerCallDeps["board"], ReadonlySet<string>>();

function waitingForStartupRecheck(deps: WorkerCallDeps, id: string, mode: Mode): boolean {
  return mode !== "startup" && startupRechecks.get(deps.board)?.has(id) === true;
}

const originalHoldUnconfirmed = new Error("Worker runtime hold lookup was unavailable.");

function undeliveredStartPrompt(sessionId: string, start: "unknown" | "failed"): DispatchOutcome {
  return {
    status: "failed",
    sessionId,
    error: {
      code: "conflict",
      message:
        start === "unknown"
          ? "The Worker start could not be confirmed; the queued directive was not delivered."
          : "The Worker did not start; the queued directive was not delivered.",
    },
  };
}

function originalPost(deps: WorkerCallDeps, row: BoardDispatchRow) {
  const source = deps.log.get(row.postEventId)?.line;
  const session = deps.board.getSession(row.sessionId);
  const issue = session === undefined ? undefined : deps.board.getIssue(session.issueId);
  if (session === undefined || issue === undefined) return undefined;
  if (source === undefined || source.project !== issue.projectId) {
    return fallbackPost(deps, session, issue);
  }
  let directive: unknown;
  if (
    source.type === "comment.created" &&
    source.payload.commentId === row.postId &&
    source.payload.issueId === issue.id
  ) {
    directive = source.payload.body;
  } else if (
    source.type === "issue.created" &&
    row.postId === issue.id &&
    typeof source.payload.issue === "object" &&
    source.payload.issue !== null &&
    "description" in source.payload.issue
  ) {
    directive = source.payload.issue.description;
  }
  if (
    source.type === "session.directive_queued" &&
    source.id === row.postId &&
    source.payload.issueId === issue.id &&
    source.payload.sessionId === session.id
  )
    directive = source.payload.directive;
  if (typeof directive !== "string") return fallbackPost(deps, session, issue);
  return {
    directive,
    session,
    issue,
    meta: {
      projectId: issue.projectId,
      threadId: source.thread,
      actor: source.actor,
      trust: source.trust,
      causedBy: source.id,
    } satisfies ChangeMeta & { projectId: string },
  };
}

function fallbackPost(
  deps: WorkerCallDeps,
  session: NonNullable<ReturnType<WorkerCallDeps["board"]["getSession"]>>,
  issue: IssueRow,
) {
  const system = deps.board.listActors("system").find(({ handle }) => handle === "engine");
  return system === undefined
    ? undefined
    : {
        directive: null,
        session,
        issue,
        meta: {
          projectId: issue.projectId,
          threadId: issue.threadId,
          actor: { kind: "system" as const, id: system.id },
          trust: "relay" as const,
        } satisfies ChangeMeta & { projectId: string },
      };
}

/** Optional evidence may be unavailable without preventing durable settlement. */
function safelyStoredRefusal(
  deps: WorkerCallDeps,
  row: BoardDispatchRow,
  post: NonNullable<ReturnType<typeof originalPost>>,
): DispatchOutcome | undefined {
  try {
    return deps.log.savepoint(() => storedRefusal(deps, row, post));
  } catch {
    console.warn("The engine could not read the Worker refusal evidence.");
    return undefined;
  }
}

function finish(
  deps: WorkerCallDeps,
  row: BoardDispatchRow,
  phase: "reserved" | "sending",
  proposed: DispatchOutcome,
  post: NonNullable<ReturnType<typeof originalPost>>,
  reason?: string,
) {
  const { board, log } = deps;
  const { issue, meta } = post;
  const ids = { issueId: issue.id, sessionId: row.sessionId };
  log.transaction(() => {
    // A real Worker activity can arrive before the gateway acknowledgement.
    // Read durable evidence in this same transaction before ending the lease.
    const observed =
      row.recipe.kind === "start" &&
      proposed.status === "unknown" &&
      board.getSession(row.sessionId)?.startObserved === true;
    const outcome: DispatchOutcome = observed
      ? { status: "started", sessionId: row.sessionId }
      : proposed;
    if (!board.settleBoardDispatch(row.id, phase, outcome)) return;
    const confirmedStartRefusal =
      phase === "sending" &&
      row.recipe.kind === "start" &&
      outcome.status === "failed" &&
      (reason === "confirmed_refusal" ||
        (row.source === "delegate" && safelyStoredRefusal(deps, row, post) !== undefined));
    if (
      row.recipe.kind === "start" &&
      outcome.status === "failed" &&
      (phase === "reserved" || confirmedStartRefusal) &&
      board.getSession(row.sessionId)?.state === "pending"
    ) {
      // Never free the lease of an uncertain send; release only this reserved or refused start.
      if (confirmedStartRefusal && row.source === "delegate") {
        board.setSessionState(
          row.sessionId,
          "error",
          { ...meta, causedBy: row.postEventId },
          { confirmedStartRefusal: true },
        );
      } else {
        board.setSessionState(row.sessionId, "error", meta);
      }
      if (post.session.writes) board.finalizeSession(row.sessionId, meta);
    }
    if (phase === "reserved" && row.recipe.kind === "start" && outcome.status === "failed") {
      log.append({ ...meta, type: "session.start_released", payload: { ...ids, reason } });
      if (
        row.source === "delegate" &&
        (reason === "resume_lookup_failed" || reason === "repeated_failure")
      ) {
        log.append({ ...meta, type: "session.start_rejected", payload: ids });
      }
    } else if (
      outcome.status === "unknown" &&
      (row.recipe.kind === "start" || reason === "interrupted_send")
    ) {
      log.append({
        ...meta,
        type: row.recipe.kind === "start" ? "session.start_unknown" : "session.prompt_unknown",
        payload: { ...ids, ...(reason === undefined ? {} : { reason }) },
      });
    }
    if (confirmedStartRefusal && row.source === "delegate") {
      const recordRetry = () => {
        const scope = {
          projectId: issue.projectId,
          issueId: issue.id,
          sessionId: row.sessionId,
          causedBy: row.postEventId,
        };
        if (log.list({ ...scope, types: ["session.start_rejected"], latest: 1 }).length === 0) {
          log.append({
            ...meta,
            causedBy: row.postEventId,
            type: "session.start_rejected",
            payload: ids,
          });
        }
      };
      // Independent refusal evidence remains even if the optional marker fails.
      try {
        log.savepoint(recordRetry);
      } catch {
        console.warn("The engine could not record the Worker start refusal.");
      }
    }
    if (
      phase === "reserved" &&
      row.recipe.kind === "prompt" &&
      row.source === "delegate" &&
      reason === "repeated_failure"
    ) {
      log.append({
        ...meta,
        type: "session.prompt_rejected",
        payload: ids,
        causedBy: row.recipe.attemptId,
      });
    }
    if (reason === "start_unknown" || reason === "start_failed") {
      log.append({
        ...meta,
        type: "session.prompt_undelivered",
        payload: { ...ids, dispatchId: row.id, reason },
      });
    }
    if (
      row.recipe.kind === "start" &&
      (outcome.status === "unknown" || outcome.status === "failed")
    ) {
      // Never deliver known-unsent follow-ups without a confirmed start.
      const why = outcome.status === "unknown" ? "start_unknown" : "start_failed";
      for (const prompt of board.queuedWorkerPrompts(row.sessionId)) {
        const pending = originalPost(deps, prompt);
        if (pending !== undefined)
          finish(
            deps,
            prompt,
            "reserved",
            undeliveredStartPrompt(row.sessionId, outcome.status),
            pending,
            why,
          );
      }
    }
    if (row.mentionId !== null) {
      log.append({
        ...meta,
        type: "issue.mention_dispatched",
        payload: {
          issueId: issue.id,
          commentId: row.postId === issue.id ? null : row.postId,
          mentionId: row.mentionId,
          role: row.roleId,
          ...outcome,
        },
      });
    }
    const rows = board.listBoardDispatches(row.postId);
    if (rows.every((dispatch) => dispatch.phase === "settled")) {
      board.finalizeBoardPostReceipt(row.postId, (data) =>
        finalizedPostResult(deps, rows, data, true),
      );
    }
  });
}

function unavailable(
  deps: WorkerCallDeps,
  row: BoardDispatchRow,
  post: NonNullable<ReturnType<typeof originalPost>>,
  mode: Mode,
):
  | "wait"
  | "missing_worker"
  | "closed"
  | "capacity"
  | "changed_branch"
  | "start_unknown"
  | undefined {
  const { board } = deps;
  const { issue, session } = post;
  const worker = board.getWorkerByRole(row.roleId);
  const state = SessionState.safeParse(session.state);
  if (!state.success || !isOpenSession(state.data)) return "closed";
  if (worker === undefined || worker.id !== session.workerId || worker.disabled)
    return "missing_worker";
  if (row.recipe.kind === "prompt") {
    if (board.isQueuedWorkerPrompt(row)) {
      if (board.isWorkerStartUnconfirmed(session.id)) return "start_unknown";
      if (board.hasEarlierQueuedWorkerPrompt(row)) return "wait";
    }
    if (
      !session.startObserved &&
      (board.hasUnconfirmedWorkerStart(session.id) ||
        (mode === "drain" && session.state === "pending"))
    )
      return "wait";
    return undefined;
  }
  if (session.state !== "pending") return "closed";
  if (row.recipe.waits && (mode === "original" || mode === "retry")) return "wait";
  if (mode === "original") return undefined;
  const spec = roleSpec(worker);
  if (spec === undefined) return "missing_worker";
  const occupying = board.countWorkerSlots(worker.id, session.id);
  if (occupying >= spec.limits.maxConcurrent) return row.recipe.waits ? "wait" : "capacity";
  const request = row.recipe.request;
  if (row.recipe.waits) {
    const writers = board
      .listSessions(issue.id)
      .filter((other) => other.id !== session.id && other.writes);
    if (
      request.branch !== null &&
      writers.some(
        (other) => !isOpenSession(SessionState.parse(other.state)) && other.finalizedAt === null,
      )
    )
      return "wait";
    if (
      request.readBranch !== undefined &&
      (row.roleId === "explore" || row.roleId === "demo-tester") &&
      !writers.some((other) => other.headSha !== null) &&
      writers.some(
        (other) => isOpenSession(SessionState.parse(other.state)) || other.finalizedAt === null,
      )
    )
      return "wait";
  }
  if (
    (request.branch !== null && request.branch !== issue.branch) ||
    (request.readBranch !== undefined && request.readBranch !== issue.branch) ||
    (row.recipe.waits &&
      row.roleId === "explore" &&
      request.readBranch === undefined &&
      issue.branch !== null)
  )
    return "changed_branch";
  return undefined;
}

async function process(
  deps: WorkerCallDeps,
  candidate: BoardDispatchRow,
  mode: Mode,
  drainSession = true,
): Promise<void> {
  if (deps.dispatchCanSend?.() === false || waitingForStartupRecheck(deps, candidate.id, mode))
    return;
  const before = deps.board.getBoardDispatch(candidate.id);
  if (before === undefined || before.phase !== "reserved") return;
  try {
    await processReserved(deps, before, mode);
  } catch (error) {
    if (error !== originalHoldUnconfirmed) throw error;
    const post = originalPost(deps, before);
    if (post) failResumeLookup(deps, before, post, error);
  } finally {
    if (
      drainSession &&
      deps.board.getBoardDispatch(before.id)?.phase === "settled" &&
      (before.recipe.kind === "start" || deps.board.isQueuedWorkerPrompt(before))
    ) {
      // Completion on any path (including a keyed retry) wakes the next
      // directive for this session, without waiting on unrelated Workers.
      for (const prompt of deps.board.queuedWorkerPrompts(before.sessionId)) {
        await process(deps, prompt, "drain", false);
      }
    }
  }
}

async function processReserved(
  deps: WorkerCallDeps,
  candidate: BoardDispatchRow,
  mode: Mode,
): Promise<void> {
  const row = deps.board.getBoardDispatch(candidate.id);
  if (row?.phase !== "reserved") return;
  if (mode !== "original" && deps.workers.isReady?.() === false) return;
  const post = originalPost(deps, row);
  if (post === undefined) {
    // Immutable post/session references are integrity requirements. Invalid
    // storage must never cause a different directive to be sent.
    console.error("The engine could not recover a board dispatch snapshot.");
    return;
  }
  if (row.recipe.kind === "start" && post.session.startObserved) {
    finish(deps, row, "reserved", { status: "started", sessionId: row.sessionId }, post);
    return;
  }
  const reason = unavailable(deps, row, post, mode);
  if (reason !== "closed" && holdStart(deps, row, post, mode)) return;
  if (post.directive === null) {
    finish(
      deps,
      row,
      "reserved",
      {
        status: "failed",
        sessionId: row.sessionId,
        error: {
          code: "not_found",
          message: "The stored Worker directive could not be recovered.",
        },
      },
      post,
      "missing_directive",
    );
    return;
  }
  if (reason === "wait") return;
  if (reason === "start_unknown") {
    finish(deps, row, "reserved", undeliveredStartPrompt(row.sessionId, "unknown"), post, reason);
    return;
  }
  if (reason !== undefined) {
    finish(
      deps,
      row,
      "reserved",
      {
        status: "failed",
        sessionId: row.sessionId,
        error: {
          code: reason === "capacity" ? "limit" : "conflict",
          message: "The engine released an unsent Worker reservation.",
        },
      },
      post,
      reason,
    );
    return;
  }
  let resume: Awaited<ReturnType<WorkerResume>> | undefined;
  if (
    row.recipe.kind === "start" &&
    row.recipe.request.branch !== null &&
    deps.resumeWorker !== undefined
  ) {
    const project = deps.board.getProject(post.issue.projectId);
    if (project === undefined) return;
    try {
      resume = await resolveStartResume(deps, row.recipe.request, project, post.issue);
    } catch (error) {
      if (mode === "startup" && bootRecheckCandidate(row) && transientLookup(error)) throw error;
      if (waitingForStartupRecheck(deps, row.id, mode) && transientLookup(error)) return;
      failResumeLookup(deps, row, post, error);
      return;
    }
    const latest = originalPost(deps, row);
    if (latest === undefined) return;
    // A concurrent transition can retire the reservation during the remote read.
    if (latest.session.startObserved) {
      finish(deps, row, "reserved", { status: "started", sessionId: row.sessionId }, latest);
      return;
    }
    if (latest.session.state !== "pending") {
      finish(deps, row, "reserved", workerStartNotSent(row.sessionId, undefined), latest, "closed");
      return;
    }
    if (latest.issue.branch !== row.recipe.request.branch) {
      finish(
        deps,
        row,
        "reserved",
        workerStartNotSent(row.sessionId, undefined),
        latest,
        "changed_branch",
      );
      return;
    }
  }
  // This compare-and-set is durable before invoking the port. A restart may
  // see it after the call reached the gateway but before a reply was saved.
  const preflight = await claim(deps, row, mode);
  if (!preflight) return;
  const outcome = await sendBoardWorkerCall(
    deps,
    row.sessionId,
    post.issue.id,
    row.recipe,
    post.directive,
    post.meta,
    row.source,
    resume,
    preflight,
  ).catch((error: unknown) => {
    if (!(error instanceof WorkerBudgetHeld)) throw error;
    const returned = deps.log.transaction(() =>
      deps.board.returnUnsentBoardDispatch(row.id, deps.dispatchBootId),
    );
    if (returned) {
      recordBudgetHold(deps.log, post.meta, row.sessionId, post.issue.id, error.reason);
      if (mode === "startup" && bootRecheckCandidate(row) && transientLookup(error)) throw error;
    }
  });
  if (outcome) finish(deps, row, "sending", outcome, post);
}

function failResumeLookup(
  deps: WorkerCallDeps,
  row: BoardDispatchRow,
  post: NonNullable<ReturnType<typeof originalPost>>,
  error: unknown,
) {
  const outcome = workerStartNotSent(row.sessionId, error);
  finish(deps, row, "reserved", outcome, post, "resume_lookup_failed");
}

function holdStart(
  deps: WorkerCallDeps,
  row: BoardDispatchRow,
  post: NonNullable<ReturnType<typeof originalPost>>,
  mode: Mode,
) {
  if (row.recipe.kind !== "start") return false;
  const reason = deps.board.workerBudgetBlock(post.issue.projectId);
  if (reason) {
    recordBudgetHold(deps.log, post.meta, row.sessionId, post.issue.id, reason);
    if (mode === "startup" && reason === "budget_stop_unconfirmed" && bootRecheckCandidate(row))
      throw new WorkerBudgetHeld(reason);
    return true;
  }
  const onLookupError = (error: unknown) => {
    if (!transientLookup(error)) return;
    if (mode === "original") throw originalHoldUnconfirmed;
    if (mode === "startup" && bootRecheckCandidate(row)) throw error;
  };
  if (
    isRuntimeBudgetHeld(deps.log, post.issue.projectId, row.sessionId, post.issue.id, onLookupError)
  )
    return true;
  if (mode === "original") return false;
  return !knownUnsentStart(deps, row, post);
}

// A reserved row alone is not proof of non-entry.
function knownUnsentStart(
  deps: WorkerCallDeps,
  row: BoardDispatchRow,
  post: NonNullable<ReturnType<typeof originalPost>>,
) {
  return (
    row.sendingBootId === null &&
    row.outcome === null &&
    deps.log.list({
      projectId: post.issue.projectId,
      issueId: post.issue.id,
      sessionId: row.sessionId,
      types: [
        "session.start_unknown",
        "session.started",
        "session.read_runtime_owned",
        "session.read_stop_pending",
        "session.preparing",
        "session.prepared",
      ],
      latest: 1,
    }).length === 0
  );
}

async function claim(
  deps: WorkerCallDeps,
  row: BoardDispatchRow,
  mode: Mode,
): Promise<false | { fingerprint: string | undefined }> {
  const delay =
    deps.dispatchRetryDelay ??
    ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const { board, log } = deps;
  for (let attempt = 0; ; attempt++) {
    try {
      return log.transaction(() => {
        if (
          deps.dispatchCanSend?.() === false ||
          waitingForStartupRecheck(deps, row.id, mode) ||
          (mode !== "original" && deps.workers.isReady?.() === false)
        )
          return false;
        const latest = originalPost(deps, row);
        if (
          latest?.directive == null ||
          board.getBoardDispatch(row.id)?.phase !== "reserved" ||
          unavailable(deps, row, latest, mode) !== undefined
        )
          return false;
        if (holdStart(deps, row, latest, mode)) return false;
        const fingerprint = callFingerprint(
          log,
          latest.issue.projectId,
          latest.issue.id,
          latest.session.roleId,
          latest.session.model,
          latest.session.effort,
          latest.directive,
        );
        try {
          assertWorkerCallNotRepeated(log, latest.issue.projectId, latest.issue.id, fingerprint);
        } catch (error) {
          if (!(error instanceof ToolFailure) || error.message !== REPEATED_WORKER_FAILURE_MESSAGE)
            throw error;
          // Reject and settle in the same transaction while definitively
          // unsent. A failed commit must never leave a sending receipt.
          finish(
            deps,
            row,
            "reserved",
            {
              status: "failed",
              sessionId: row.sessionId,
              error: {
                code: "conflict",
                message: REPEATED_WORKER_FAILURE_MESSAGE,
              },
            },
            latest,
            "repeated_failure",
          );
          return false;
        }
        return board.claimBoardDispatch(row.id, deps.dispatchBootId) ? { fingerprint } : false;
      });
    } catch (error) {
      if (error === originalHoldUnconfirmed) throw error;
      // A throwing adapter is not proof of rollback. If the barrier exists,
      // do not send through it and do not claim again.
      if (board.getBoardDispatch(row.id)?.phase !== "reserved") return false;
      if (mode === "startup" && bootRecheckCandidate(row) && transientLookup(error)) throw error;
      const backoff = CLAIM_BACKOFF_MS[attempt];
      if (backoff === undefined) throw error;
      await delay(backoff);
      if (board.getBoardDispatch(row.id)?.phase !== "reserved") return false;
    }
  }
}

export async function runPostDispatches(
  deps: WorkerCallDeps,
  postId: string,
  mode: "original" | "retry",
) {
  for (const row of deps.board.listBoardDispatches(postId)) {
    try {
      await process(deps, row, mode);
    } catch {
      // Leave the durable phase intact. The authored post is already saved.
      console.error("The engine could not finish a board dispatch.");
    }
  }
  return deps.board.listBoardDispatches(postId);
}

function storedRefusal(
  deps: WorkerCallDeps,
  row: BoardDispatchRow,
  post: NonNullable<ReturnType<typeof originalPost>>,
): DispatchOutcome | undefined {
  const start = row.recipe.kind === "start";
  const scope = {
    projectId: post.issue.projectId,
    issueId: post.issue.id,
    sessionId: row.sessionId,
    causedBy: row.recipe.kind === "start" ? row.postEventId : row.recipe.attemptId,
  };
  const refused =
    deps.log.list({
      ...scope,
      types: start
        ? ["session.start_refused", "session.start_rejected"]
        : row.source === "mention"
          ? ["session.prompt_refused", "session.prompt_rejected"]
          : ["session.prompt_rejected"],
      latest: 1,
    }).length > 0 ||
    (!start &&
      row.source === "delegate" &&
      deps.log
        .list({ ...scope, types: ["session.prompt_refused"] })
        .some(
          ({ line }) =>
            line.actor.kind === "worker" &&
            line.actor.id === post.session.workerId &&
            line.payload.reason === "repeated_failure",
        )) ||
    (start &&
      deps.log.list({ ...scope, types: ["session.updated"] }).some(({ line }) => {
        const state = line.payload.state;
        return (
          line.payload.confirmedStartRefusal === true &&
          typeof state === "object" &&
          state !== null &&
          "to" in state &&
          state.to === "error"
        );
      }));
  if (!refused) return undefined;
  return start
    ? workerStartNotSent(row.sessionId, undefined)
    : {
        status: "failed",
        sessionId: row.sessionId,
        error: { code: "conflict", message: "The Worker did not accept the prompt." },
      };
}

/** Reconcile inherited uncertain sends before opening the delivery barrier. */
export async function recoverInterruptedBoardDispatches(deps: WorkerCallDeps): Promise<boolean> {
  const { board } = deps;
  const inherited = (row: BoardDispatchRow) =>
    row.phase === "sending" && row.sendingBootId !== deps.dispatchBootId;
  const delay =
    deps.dispatchRetryDelay ??
    ((ms: number) => sleep(ms, undefined, { signal: deps.dispatchRecoverySignal }));
  for (const candidate of board.boardDispatchesToRecover().filter(inherited)) {
    for (let attempt = 0; ; attempt++) {
      if (deps.dispatchRecoverySignal?.aborted || deps.workers.isReady?.() === false) return false;
      const row = board.getBoardDispatch(candidate.id);
      if (row === undefined || !inherited(row)) break;
      try {
        const post = originalPost(deps, row);
        if (post === undefined) throw new Error("Missing interrupted dispatch snapshot.");
        if (row.recipe.kind === "start" && post.session.startObserved) {
          finish(deps, row, "sending", { status: "started", sessionId: row.sessionId }, post);
        } else {
          const refused = safelyStoredRefusal(deps, row, post);
          finish(
            deps,
            row,
            "sending",
            refused ?? unconfirmedDispatch(row.sessionId),
            post,
            refused === undefined ? "interrupted_send" : "confirmed_refusal",
          );
        }
      } catch {
        // Re-read durable state: even a write that threw may have committed.
        // Never re-enter the send path while reconciling an inherited row.
      }
      const latest = board.getBoardDispatch(row.id);
      if (latest === undefined || !inherited(latest)) break;
      const backoff = CLAIM_BACKOFF_MS[attempt];
      if (backoff === undefined) {
        console.error("The engine could not settle an inherited Worker dispatch.");
        return false;
      }
      await delay(backoff);
    }
  }
  return true;
}

/** Recover known-unsent reservations after the delivery barrier opens. */
export async function recoverReservedBoardDispatches(
  deps: WorkerCallDeps,
  rechecks = new Set<string>(),
  retryOnly = false,
): Promise<boolean> {
  startupRechecks.set(deps.board, rechecks);
  const next = new Set<string>();
  for (const row of deps.board.boardDispatchesToRecover()) {
    if (deps.dispatchRecoverySignal?.aborted || deps.workers.isReady?.() === false) return false;
    if (
      row.phase !== "reserved" ||
      (retryOnly && (!rechecks.has(row.id) || !bootRecheckCandidate(row)))
    )
      continue;
    const candidate = bootRecheckCandidate(row);
    if (candidate) rechecks.add(row.id);
    try {
      await process(deps, row, "startup");
    } catch (error) {
      if (bootRecheckCandidate(row) && transientLookup(error)) {
        next.add(row.id);
        rechecks.add(row.id);
      } else console.error("The engine could not recover a board dispatch.");
    }
    // An interrupted scan cannot conclude that a known-unsent retry is finished.
    if (deps.dispatchRecoverySignal?.aborted || deps.workers.isReady?.() === false) return false;
    if (!next.has(row.id)) rechecks.delete(row.id);
  }
  if (deps.workers.isReady?.() === false) return false;
  rechecks.clear();
  for (const id of next) rechecks.add(id);
  return true;
}

/** A drain only attempts known-unsent queued work, never an uncertain send. */
export async function drainBoardDispatches(
  deps: WorkerCallDeps,
  projectId?: string,
): Promise<void> {
  for (const row of deps.board.boardDispatchesToRecover()) {
    if (row.phase !== "reserved") continue;
    try {
      if (projectId === undefined && row.recipe.kind === "start" && !row.recipe.waits) continue;
      if (projectId !== undefined) {
        const post = originalPost(deps, row);
        if (
          row.recipe.kind !== "start" ||
          !post ||
          post.issue.projectId !== projectId ||
          post.session.startObserved ||
          !knownUnsentStart(deps, row, post)
        )
          continue;
      }
      await process(deps, row, "drain");
    } catch {
      console.error("The engine could not drain a queued Worker dispatch.");
    }
  }
}

export function boardDispatchOutcome(row: BoardDispatchRow, waiting = false): DispatchOutcome {
  return (
    row.outcome ??
    (row.phase === "reserved" &&
    (waiting ||
      (row.recipe.kind === "start" && row.recipe.waits) ||
      (row.recipe.kind === "prompt" && row.recipe.queued === true))
      ? { status: "pending", sessionId: row.sessionId }
      : unconfirmedDispatch(row.sessionId))
  );
}

function postIssue(deps: WorkerCallDeps, rows: readonly BoardDispatchRow[]): IssueRow | undefined {
  const first = rows[0];
  const session = first === undefined ? undefined : deps.board.getSession(first.sessionId);
  return session === undefined ? undefined : deps.board.getIssue(session.issueId);
}

function waitsForDispatch(deps: WorkerCallDeps, row: BoardDispatchRow): boolean {
  if (deps.dispatchCanSend?.() === false || deps.board.isQueuedWorkerPrompt(row)) return true;
  if (row.recipe.kind === "prompt") return deps.board.hasUnconfirmedWorkerStart(row.sessionId);
  if (row.phase !== "reserved") return false;
  const issue = postIssue(deps, [row]);
  return (
    issue !== undefined &&
    (Boolean(deps.board.workerBudgetBlock(issue.projectId)) ||
      isBudgetHeld(deps.log, issue.projectId, row.sessionId, issue.id))
  );
}

export function finalizedPostResult<T extends Record<string, unknown>>(
  deps: WorkerCallDeps,
  rows: readonly BoardDispatchRow[],
  provisional: T,
  preserveSnapshot = false,
): T {
  if (rows.length === 0) return provisional;
  const current = preserveSnapshot ? undefined : postIssue(deps, rows);
  const result: Record<string, unknown> = { ...provisional };
  if (current !== undefined) {
    if (typeof result.issue === "object" && result.issue !== null) {
      result.issue = {
        ...result.issue,
        teamId: current.teamId,
        statusId: current.statusId,
        updatedAt: current.updatedAt,
      };
    } else if (result.id === current.id) {
      Object.assign(result, {
        teamId: current.teamId,
        statusId: current.statusId,
        updatedAt: current.updatedAt,
      });
    }
  }
  const delegate = rows.find(({ source }) => source === "delegate");
  if (delegate !== undefined)
    result.dispatch = boardDispatchOutcome(delegate, waitsForDispatch(deps, delegate));
  if (Array.isArray(result.mentionDispatches)) {
    const byMention = new Map(rows.map((row) => [row.mentionId, row]));
    result.mentionDispatches = (
      result.mentionDispatches as { mentionId: string; role: string }[]
    ).map((entry) => {
      const row = byMention.get(entry.mentionId);
      return row === undefined
        ? entry
        : {
            mentionId: entry.mentionId,
            role: entry.role,
            ...boardDispatchOutcome(row, waitsForDispatch(deps, row)),
          };
    });
  }
  return result as T;
}
