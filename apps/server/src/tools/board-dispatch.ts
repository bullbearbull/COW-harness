import { isOpenSession, OPEN_SESSION_STATES } from "@cow-harness/policy";
import { SessionState } from "@cow-harness/protocol";
import type { DispatchOutcome } from "../board/dispatch-record.js";
import type { BoardDispatchRow, ChangeMeta, IssueRow } from "../board.js";
import { roleSpec } from "../settings.js";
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

function startUnknownPrompt(sessionId: string): DispatchOutcome {
  return {
    status: "failed",
    sessionId,
    error: {
      code: "conflict",
      message: "The Worker start could not be confirmed; the queued directive was not delivered.",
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

function finish(
  deps: WorkerCallDeps,
  row: BoardDispatchRow,
  phase: "reserved" | "sending",
  outcome: DispatchOutcome,
  post: NonNullable<ReturnType<typeof originalPost>>,
  reason?: string,
) {
  const { board, log } = deps;
  const { issue, meta } = post;
  const ids = { issueId: issue.id, sessionId: row.sessionId };
  log.transaction(() => {
    if (!board.settleBoardDispatch(row.id, phase, outcome)) return;
    if (phase === "reserved" && row.recipe.kind === "start" && outcome.status === "failed") {
      // This request was never sent: release only its own pending lease.
      if (board.getSession(row.sessionId)?.state === "pending") {
        board.setSessionState(row.sessionId, "error", meta);
        if (post.session.writes) board.finalizeSession(row.sessionId, meta);
      }
      log.append({ ...meta, type: "session.start_released", payload: { ...ids, reason } });
      if (row.source === "delegate" && reason === "resume_lookup_failed") {
        log.append({ ...meta, type: "session.start_rejected", payload: ids });
      }
    } else if (reason === "interrupted_send") {
      log.append({
        ...meta,
        type: row.recipe.kind === "start" ? "session.start_unknown" : "session.prompt_unknown",
        payload: { ...ids, reason },
      });
    }
    if (reason === "start_unknown") {
      log.append({
        ...meta,
        type: "session.prompt_undelivered",
        payload: { ...ids, dispatchId: row.id, reason },
      });
    }
    if (row.recipe.kind === "start" && row.recipe.waits && outcome.status === "unknown") {
      // Fail closed in the same transaction: never leave known-unsent
      // follow-ups blocked by a start that can no longer be safely repeated.
      for (const prompt of board.queuedWorkerPrompts(row.sessionId)) {
        const pending = originalPost(deps, prompt);
        if (pending !== undefined)
          finish(
            deps,
            prompt,
            "reserved",
            startUnknownPrompt(row.sessionId),
            pending,
            "start_unknown",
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
      if (board.hasUnknownQueuedWorkerStart(session.id)) return "start_unknown";
      if (board.hasEarlierQueuedWorkerPrompt(row)) return "wait";
    }
    if (
      !session.startObserved &&
      (board.hasUnconfirmedQueuedWorkerStart(session.id) ||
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
  const occupying =
    board.countSessions(worker.id, OPEN_SESSION_STATES) -
    board.countQueuedWorkerStarts(worker.id) -
    (row.recipe.waits ? 0 : 1);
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
    (request.readBranch !== undefined && request.readBranch !== issue.branch)
  )
    return "changed_branch";
  return undefined;
}

async function process(
  deps: WorkerCallDeps,
  candidate: BoardDispatchRow,
  mode: Mode,
): Promise<void> {
  const row = deps.board.getBoardDispatch(candidate.id);
  if (row === undefined) return;
  if (mode !== "original" && deps.workers.isReady?.() === false) return;
  if (
    row.phase === "settled" ||
    (row.phase === "sending" && (mode !== "startup" || candidate.phase !== "sending"))
  )
    return;
  const post = originalPost(deps, row);
  if (post === undefined) {
    // Immutable post/session references are integrity requirements. Invalid
    // storage must never cause a different directive to be sent.
    console.error("The engine could not recover a board dispatch snapshot.");
    return;
  }
  if (row.phase === "sending") {
    if (row.recipe.kind === "start" && post.session.startObserved) {
      finish(deps, row, "sending", { status: "started", sessionId: row.sessionId }, post);
    } else {
      finish(deps, row, "sending", unconfirmedDispatch(row.sessionId), post, "interrupted_send");
    }
    return;
  }
  if (row.recipe.kind === "start" && post.session.startObserved) {
    finish(deps, row, "reserved", { status: "started", sessionId: row.sessionId }, post);
    return;
  }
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
  const reason = unavailable(deps, row, post, mode);
  if (reason === "wait") return;
  if (reason === "start_unknown") {
    finish(deps, row, "reserved", startUnknownPrompt(row.sessionId), post, reason);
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
      // Still before the send barrier. Only the owner of the reserved phase
      // may release it; another replay may already have completed its lookup.
      finish(
        deps,
        row,
        "reserved",
        workerStartNotSent(row.sessionId, error),
        post,
        "resume_lookup_failed",
      );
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
  if (!(await claim(deps, row, mode))) return;
  const outcome = await sendBoardWorkerCall(
    deps,
    row.sessionId,
    post.issue.id,
    row.recipe,
    post.directive,
    post.meta,
    row.source,
    resume,
  );
  finish(deps, row, "sending", outcome, post);
  if (row.recipe.kind === "start" && row.recipe.waits && outcome.status === "started") {
    // Once accepted, deliver this Worker’s follow-ups before another gateway
    // or resume lookup can delay them behind unrelated queued work.
    for (const prompt of deps.board.queuedWorkerPrompts(row.sessionId)) {
      await process(deps, prompt, "drain");
    }
  }
}

async function claim(deps: WorkerCallDeps, row: BoardDispatchRow, mode: Mode): Promise<boolean> {
  const delay =
    deps.dispatchRetryDelay ??
    ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const { board, log } = deps;
  for (let attempt = 0; ; attempt++) {
    try {
      return log.transaction(() => {
        if (mode !== "original" && deps.workers.isReady?.() === false) return false;
        const latest = originalPost(deps, row);
        return (
          latest !== undefined &&
          unavailable(deps, row, latest, mode) === undefined &&
          board.claimBoardDispatch(row.id)
        );
      });
    } catch (error) {
      // A throwing adapter is not proof of rollback. If the barrier exists,
      // do not send through it and do not claim again.
      if (board.getBoardDispatch(row.id)?.phase !== "reserved") return false;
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

export async function recoverBoardDispatches(deps: WorkerCallDeps): Promise<void> {
  for (const row of deps.board.boardDispatchesToRecover()) {
    try {
      await process(deps, row, "startup");
    } catch {
      console.error("The engine could not recover a board dispatch.");
    }
  }
}

/** A drain only attempts known-unsent queued work, never an uncertain send. */
export async function drainBoardDispatches(deps: WorkerCallDeps): Promise<void> {
  for (const row of deps.board.boardDispatchesToRecover()) {
    if (row.phase !== "reserved" || (row.recipe.kind === "start" && !row.recipe.waits)) continue;
    try {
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
      result.issue = { ...result.issue, statusId: current.statusId, updatedAt: current.updatedAt };
    } else if (result.id === current.id) result.statusId = current.statusId;
  }
  const delegate = rows.find(({ source }) => source === "delegate");
  if (delegate !== undefined)
    result.dispatch = boardDispatchOutcome(
      delegate,
      deps.board.isQueuedWorkerPrompt(delegate) ||
        deps.board.hasUnconfirmedQueuedWorkerStart(delegate.sessionId),
    );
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
            ...boardDispatchOutcome(
              row,
              deps.board.isQueuedWorkerPrompt(row) ||
                deps.board.hasUnconfirmedQueuedWorkerStart(row.sessionId),
            ),
          };
    });
  }
  return result as T;
}
