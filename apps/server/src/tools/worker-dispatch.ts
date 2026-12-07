import { decideWorkerCall, OPEN_SESSION_STATES } from "@cow-harness/policy";
import type { SessionState, WorkerCallInput } from "@cow-harness/protocol";
import type { DispatchOutcome, DispatchRecipe } from "../board/dispatch-record.js";
import type { Board, ChangeMeta, IssuePatch, IssueRow, ProjectRow } from "../board.js";
import type { EventLog } from "../events/log.js";
import type { IdGenerator } from "../ids.js";
import type { ModelAssignments } from "../models/assignments.js";
import {
  type WorkerGateway,
  WorkerPromptRejected,
  type WorkerStart,
  WorkerStartRejected,
} from "../ports.js";
import { branchName, projectSettings, roleSpec } from "../settings.js";
import { assertWorkerBudget, recordBudgetHold, WorkerBudgetHeld } from "../workers/budget-hold.js";
import { mask } from "../workers/records.js";
import {
  assertWorkerCallNotRepeated,
  callFingerprint,
  recordCallIdentity,
} from "../workers/repeated-failures.js";
import { isReadStopPending } from "../workers/unstarted.js";
import { notFound, ToolFailure } from "./errors.js";
import { checkOutbound } from "./outbound.js";

const RESUME_LOOKUP_MS = 10_000;
const SLUG = /^[a-z]+(?:-[a-z]+)*$/;

export type WorkerResume = (
  project: ProjectRow,
  issue: IssueRow,
  branch: string,
) => Promise<Pick<WorkerStart, "resumeFrom" | "unpushedRefs">>;

async function boundedResume(
  lookup: WorkerResume,
  project: ProjectRow,
  issue: IssueRow,
  branch: string,
): ReturnType<WorkerResume> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new ToolFailure("timeout", "The Worker resume lookup timed out.", true)),
        RESUME_LOOKUP_MS,
      );
    });
    return await Promise.race([
      Promise.resolve().then(() => lookup(project, issue, branch)),
      timeout,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export interface WorkerCallDeps {
  board: Board;
  log: EventLog;
  assignments: ModelAssignments;
  modelAvailable: (model: string) => boolean;
  ids: IdGenerator;
  workers: WorkerGateway;
  resumeWorker?: WorkerResume | undefined;
  dispatchRetryDelay?: (ms: number) => Promise<void>;
  dispatchBootId?: string;
  dispatchRecoverySignal?: AbortSignal;
  dispatchCanSend?: () => boolean;
  dispatchPaused?: boolean;
}

class DelegateDispatchFailure extends Error {
  readonly outcome: {
    status: "failed" | "unknown";
    sessionId: string;
    error: { code: "upstream" | "timeout" | "not_found" | "conflict"; message: string };
  };

  constructor(
    sessionId: string,
    kind: "start" | "start-unknown" | "prompt" | "prompt-unknown",
    error: unknown,
  ) {
    const messages = {
      start: "The Worker could not start.",
      "start-unknown": "The engine could not confirm whether the Worker started.",
      prompt: "The Worker did not accept the prompt.",
      "prompt-unknown": "The engine could not confirm whether the Worker accepted the prompt.",
    } as const;
    const message = messages[kind];
    super(message);
    const code = error instanceof ToolFailure ? error.error.code : undefined;
    this.outcome = {
      status: kind === "start-unknown" || kind === "prompt-unknown" ? "unknown" : "failed",
      sessionId,
      error: {
        code:
          code === "timeout" ||
          code === "not_found" ||
          (error instanceof WorkerPromptRejected && code === "conflict")
            ? code
            : "upstream",
        message,
      },
    };
  }
}

export type PreparedDispatch = ReturnType<typeof prepareWorkerCall>;

export function unconfirmedDispatch(sessionId: string) {
  return {
    status: "unknown" as const,
    sessionId,
    error: {
      code: "upstream" as const,
      message: "The engine has not confirmed the Worker dispatch.",
    },
  };
}

export type { DispatchOutcome } from "../board/dispatch-record.js";

/** Bridge actual gateway outcomes to the issue API after the issue has committed. */
export async function dispatchIssueDelegate(
  dispatch: PreparedDispatch | undefined,
): Promise<DispatchOutcome | undefined> {
  if (dispatch === undefined) return undefined;
  try {
    const result = await dispatch.run();
    const status =
      "queued" in result && result.queued
        ? "pending"
        : result.kind === "prompt"
          ? "prompted"
          : "started";
    return { status, sessionId: result.sessionId };
  } catch (error) {
    if (error instanceof DelegateDispatchFailure) return error.outcome;
    throw error;
  }
}

export function assertStoredWorkerModel(
  stored: { model: string | null },
  modelAvailable: (model: string) => boolean,
): void {
  if (stored.model === null || !modelAvailable(stored.model)) {
    throw new ToolFailure(
      "upstream",
      "The stored Worker model is unavailable. Check its configuration and credentials.",
    );
  }
}

/** Reserve the session synchronously in the caller's transaction; dispatch after commit. */
export function prepareWorkerCall(
  deps: WorkerCallDeps,
  row: ProjectRow,
  issue: IssueRow,
  input: Pick<WorkerCallInput, "role" | "directive" | "model" | "effort" | "branchSlug">,
  changeMeta: ChangeMeta,
  source: "worker_call" | "delegate" | "mention",
  expectedWorkerId?: string,
  directiveCommentId: string | null = null,
  persistQueuedDelegate = false,
) {
  if (deps.dispatchPaused)
    throw new ToolFailure("forbidden", "Worker dispatch is paused for operator recovery.");
  const { log, board, ids } = deps;
  assertWorkerBudget(board, row.id);
  const persistQueued = (
    sessionId: string,
    roleId: WorkerStart["role"],
    recipe: DispatchRecipe,
    commentId?: string,
  ) => {
    if (source !== "worker_call" && !persistQueuedDelegate) return;
    const post =
      commentId === undefined
        ? log.append({
            ...changeMeta,
            projectId: row.id,
            type: "session.directive_queued",
            payload: { issueId: issue.id, sessionId, directive: input.directive },
          })
        : log.authoredPost(row.id, commentId, "comment")?.line;
    if (!post) throw new ToolFailure("upstream", "The Worker directive could not be reserved.");
    board.reserveBoardDispatch({
      postId: commentId ?? post.id,
      postEventId: post.id,
      sessionId,
      roleId,
      source: "delegate",
      mentionId: null,
      recipe,
    });
  };
  const worker = board.getWorkerByRole(input.role);
  if (worker === undefined) throw notFound(`Role ${input.role}`);
  if (expectedWorkerId !== undefined && worker.id !== expectedWorkerId)
    throw notFound("The worker");
  if (worker.disabled) throw new ToolFailure("forbidden", "The role is disabled.");
  const spec = roleSpec(worker);
  if (spec === undefined) throw new ToolFailure("forbidden", "The role has no usable settings.");
  if (
    spec.limits.maxDirectiveChars !== undefined &&
    input.directive.length > spec.limits.maxDirectiveChars
  ) {
    throw new ToolFailure("limit", "The directive exceeds the role's configured length limit.");
  }
  const settings = projectSettings(row);

  let requested: string | undefined;
  if (input.branchSlug !== undefined) {
    if (!SLUG.test(input.branchSlug)) {
      throw new ToolFailure(
        "invalid_input",
        "branchSlug must be lowercase English letters joined by '-'.",
      );
    }
    requested = branchName(settings, input.branchSlug);
    checkOutbound(board, log, row, requested, "branch_name", changeMeta);
  }

  const owners = new Map<string, string>();
  if (requested !== undefined) {
    const holder = board.issueOfBranch(requested);
    if (holder !== undefined) owners.set(requested, holder.id);
  }
  const sessions = board.listSessions(issue.id);
  // Current model choices limit new sessions, not follow-ups to an open session (02 R17).
  const decided = decideWorkerCall(
    {
      issueId: issue.id,
      branch: issue.branch,
      // 04 §4 step 5: a session's head_sha is the head the engine pushed for it.
      branchPushed: sessions.some((session) => session.headSha !== null),
      sessions: sessions.map((session) => ({
        sessionId: session.id,
        roleId: session.roleId,
        model: session.model ?? "", // none on sessions recorded before roles
        ...(session.effort === null ? {} : { effort: session.effort }),
        state: session.state as SessionState,
        // 02 P2: a finished branch-writing session holds the branch until
        // its finalization record is written (04 §4 step 5).
        finalized: session.finalizedAt !== null,
      })),
    },
    {
      caller: changeMeta.actor.kind,
      role: input.role,
      ...(input.model === undefined ? {} : { model: input.model }),
      ...(input.effort === undefined ? {} : { effort: input.effort }),
      ...(requested === undefined ? {} : { branch: requested }),
    },
    deps.assignments.roleChoices(row.id, spec),
    owners,
    {
      openSessions: board.countSessions(worker.id, OPEN_SESSION_STATES),
      maxConcurrent: spec.limits.maxConcurrent,
    },
  );
  if (!decided.ok) throw ToolFailure.fromDenial(decided);
  const plan = decided.value;

  if (plan.kind === "prompt") {
    if (isReadStopPending(log, row.id, plan.sessionId)) {
      throw new ToolFailure(
        "conflict",
        "The interrupted read Worker is waiting for runner cleanup.",
      );
    }
    // 05 §1: the open session must belong to the actor that now holds the
    // role, so the directive never reaches a Worker that was replaced.
    const stored = board.getSession(plan.sessionId);
    if (stored?.workerId !== worker.id) {
      throw new ToolFailure(
        "conflict",
        "The open session of this role belongs to a Worker that no longer holds the role.",
      );
    }
    assertStoredWorkerModel(stored, deps.modelAvailable);
    const fingerprint = callFingerprint(
      log,
      row.id,
      issue.id,
      stored.roleId,
      stored.model,
      stored.effort,
      input.directive,
    );
    assertWorkerCallNotRepeated(log, row.id, issue.id, fingerprint);
    if (input.directive.trim() === "") {
      throw new ToolFailure("invalid_input", "A Worker prompt must not be blank.");
    }
    if (board.isWorkerStartUnconfirmed(plan.sessionId)) {
      throw new ToolFailure("conflict", "The Worker start could not be confirmed.");
    }
    const promptMeta = { projectId: row.id, ...changeMeta };
    const payload = { issueId: issue.id, sessionId: plan.sessionId };
    const attempt = log.transaction(() => {
      const comment =
        source === "worker_call"
          ? board.addComment({ issueId: issue.id, body: input.directive }, changeMeta)
          : undefined;
      // This reservation commits before dispatch so concurrent identical
      // PATCHes cannot both spend the same rejected attempt.
      const event = log.append({
        ...promptMeta,
        type: "session.prompt_attempted",
        payload: { ...payload, source },
      });
      const waiting =
        deps.dispatchCanSend?.() === false ||
        board.hasPendingQueuedWorkerPrompt(plan.sessionId) ||
        (board.getSession(plan.sessionId)?.startObserved === false &&
          board.hasUnconfirmedWorkerStart(plan.sessionId));
      if (waiting)
        persistQueued(
          plan.sessionId,
          spec.id,
          { kind: "prompt", attemptId: event.id, queued: true },
          comment?.id,
        );
      return { ...event, waiting };
    });
    return {
      sessionId: plan.sessionId,
      recipe: {
        kind: "prompt",
        attemptId: attempt.id,
        queued: attempt.waiting,
      } as const satisfies DispatchRecipe,
      run: async () => {
        if (attempt.waiting && (source === "worker_call" || persistQueuedDelegate))
          return { sessionId: plan.sessionId, kind: "prompt" as const, queued: true };
        try {
          try {
            assertWorkerCallNotRepeated(log, row.id, issue.id, fingerprint);
          } catch {
            throw new WorkerPromptRejected("conflict");
          }
          await deps.workers.prompt(plan.sessionId, input.directive, {
            requireRuntime: true,
            ...(source === "delegate" ? { attemptId: attempt.id } : {}),
            ...(fingerprint === undefined ? {} : { fingerprint }),
          });
        } catch (error) {
          const rejected = error instanceof WorkerPromptRejected;
          const failure = new DelegateDispatchFailure(
            plan.sessionId,
            rejected ? "prompt" : "prompt-unknown",
            error,
          );
          if (source === "worker_call") {
            if (rejected) throw error;
            throw new ToolFailure(failure.outcome.error.code, failure.message);
          }
          if (rejected && source === "delegate") {
            try {
              log.append({
                ...promptMeta,
                type: "session.prompt_rejected",
                payload,
                causedBy: attempt.id,
              });
            } catch {
              // No retry unless the rejection was durably recorded.
              console.error("The engine could not record the Worker prompt refusal.");
            }
          }
          throw failure;
        }
        return { sessionId: plan.sessionId, kind: "prompt" as const };
      },
    };
  }

  const fingerprint = callFingerprint(
    log,
    row.id,
    issue.id,
    spec.id,
    plan.model,
    plan.effort,
    input.directive,
  );
  assertWorkerCallNotRepeated(log, row.id, issue.id, fingerprint);
  if (!deps.modelAvailable(plan.model)) {
    throw new ToolFailure(
      "upstream",
      "The selected Worker model is unavailable. Check its configuration and credentials.",
    );
  }

  const startupDeferred = deps.dispatchCanSend?.() === false;
  const writes = spec.writesBranch;
  deps.workers.requireStart?.(writes);
  // 02 P2: a handoff keeps the issue's branch, so only a first call names one.
  const branch = writes
    ? (plan.branch ?? branchName(settings, `task-${ids.ulid().slice(-6).toLowerCase()}`))
    : null;
  // 04 §5: a branch name is checked before it is bound to the issue.
  if (branch !== null && branch !== issue.branch && branch !== requested) {
    checkOutbound(board, log, row, branch, "branch_name", changeMeta);
  }

  const { session, request } = log.transaction(() => {
    const comment =
      source === "worker_call"
        ? board.addComment({ issueId: issue.id, body: input.directive }, changeMeta)
        : undefined;
    const patch: IssuePatch = source === "mention" ? {} : { delegateId: worker.id };
    if (branch !== null) patch.branch = branch;
    if (Object.keys(patch).length > 0) board.updateIssue(issue.id, patch, changeMeta);
    const opened = board.createSession(
      {
        issueId: issue.id,
        workerId: worker.id,
        roleId: spec.id,
        model: plan.model,
        effort: plan.effort,
        trigger: source,
        directiveCommentId: comment?.id ?? directiveCommentId,
        writes,
        branch,
        state: "pending",
        ...(!writes && deps.workers.ephemeralReadRuntime
          ? { runtime: "ephemeral_read" as const }
          : {}),
      },
      changeMeta,
    );
    board.addActivity(
      {
        sessionId: opened.id,
        authorId: changeMeta.actor.id,
        type: "prompt",
        body: mask(input.directive, Number.MAX_SAFE_INTEGER),
      },
      changeMeta,
    );
    const request: Omit<WorkerStart, "directive"> = {
      sessionId: opened.id,
      issueId: issue.id,
      workerId: worker.id,
      role: spec.id,
      model: plan.model,
      effort: plan.effort,
      branch,
      initialPromptRecorded: true,
      baseRef: settings.baseBranch ?? "main",
      ...(branch === null && issue.branch !== null ? { readBranch: issue.branch } : {}),
    };
    if (source === "worker_call" && plan.wait === null && !startupDeferred)
      log.append({
        ...changeMeta,
        projectId: row.id,
        type: "session.dispatch_reserved",
        payload: { issueId: issue.id, sessionId: opened.id },
      });
    if (plan.wait !== null || startupDeferred)
      persistQueued(
        opened.id,
        spec.id,
        { kind: "start", request, waits: plan.wait !== null },
        comment?.id,
      );
    return { session: opened, request };
  });

  return {
    sessionId: session.id,
    recipe: { kind: "start", request, waits: plan.wait !== null } as const satisfies DispatchRecipe,
    run: async () => {
      if (plan.wait === null && !startupDeferred)
        await sendWorkerStart(
          deps,
          { ...request, directive: input.directive },
          { ...changeMeta, projectId: row.id },
          source,
          { project: row, issue },
        );
      return {
        sessionId: session.id,
        kind: plan.kind,
        branch,
        model: plan.model,
        effort: plan.effort,
        handoff: plan.handoff,
        queued: plan.wait !== null || startupDeferred,
        ...(plan.wait === null ? {} : { wait: plan.wait }),
      };
    },
  };
}

/** Both direct and durable board starts use the same refusal and branch-lease rules. */
async function sendWorkerStart(
  deps: WorkerCallDeps,
  request: WorkerStart,
  meta: ChangeMeta & { projectId: string },
  source: "worker_call" | "delegate" | "mention",
  lookup?: { project: ProjectRow; issue: IssueRow },
  preflight?: { fingerprint: string | undefined },
): Promise<void> {
  const { board, log, workers } = deps;
  const { sessionId, issueId } = request;
  let dispatched = false;
  let dispatchId: string | undefined;
  try {
    assertWorkerBudget(board, meta.projectId);
    const pendingResume =
      lookup === undefined
        ? undefined
        : resolveStartResume(deps, request, lookup.project, lookup.issue);
    const resume = pendingResume === undefined ? undefined : await pendingResume;
    const fingerprint =
      preflight !== undefined
        ? preflight.fingerprint
        : callFingerprint(
            log,
            meta.projectId,
            issueId,
            request.role,
            request.model,
            request.effort,
            request.directive,
          );
    assertWorkerCallNotRepeated(log, meta.projectId, issueId, fingerprint);
    if (source === "worker_call") {
      if (board.getSession(sessionId)?.state !== "pending")
        throw new ToolFailure("conflict", "The Worker reservation is no longer pending.");
      dispatchId = log.append({
        ...meta,
        type: "session.dispatching",
        payload: { sessionId, issueId, external: workers.durableStartEvents !== true },
      }).id;
    }
    recordCallIdentity(log, meta, issueId, sessionId, fingerprint);
    assertWorkerBudget(board, meta.projectId);
    dispatched = true;
    await workers.start({
      ...request,
      ...resume,
      ...(fingerprint === undefined ? {} : { fingerprint }),
    });
  } catch (error) {
    if (!dispatched && error instanceof WorkerBudgetHeld) {
      if (dispatchId) meta = { ...meta, causedBy: dispatchId };
      if (preflight === undefined) recordBudgetHold(log, meta, sessionId, issueId, error.reason);
      throw error;
    }
    const rejected = !dispatched || error instanceof WorkerStartRejected;
    const payload = { issueId, sessionId };
    try {
      if (rejected) {
        log.transaction(() => {
          board.setSessionState(
            sessionId,
            "error",
            meta,
            preflight === undefined ? undefined : { confirmedStartRefusal: true },
          );
          if (request.branch !== null) board.finalizeSession(sessionId, meta);
          if (preflight !== undefined) {
            try {
              log.savepoint(() => log.append({ ...meta, type: "session.start_refused", payload }));
            } catch {
              // The causal state event remains available to startup recovery.
              console.warn("The engine could not record the Worker start refusal.");
            }
          }
        });
        if (source === "delegate") log.append({ ...meta, type: "session.start_rejected", payload });
      } else if (lookup !== undefined) {
        // Durable board starts reconcile this outcome with late evidence
        // in the same transaction that writes the dispatch receipt.
        log.append({ ...meta, type: "session.start_unknown", payload });
      }
    } catch (recordingError) {
      if (source === "worker_call" && rejected) throw recordingError;
      console.error("The engine could not record the Worker start outcome.");
    }
    const failure = new DelegateDispatchFailure(
      sessionId,
      rejected ? "start" : "start-unknown",
      error,
    );
    if (source !== "worker_call") throw failure;
    if (!rejected) throw new ToolFailure(failure.outcome.error.code, failure.message);
    throw error;
  }
  try {
    board.advanceIssueForSession(sessionId, meta);
  } catch {
    // The gateway accepted the run. Never report it as a failed start.
    console.error("The engine could not advance an issue after Worker start.");
  }
}

/** Resolve any bounded remote resume read before a durable send is claimed. */
export function resolveStartResume(
  deps: WorkerCallDeps,
  request: Pick<WorkerStart, "branch">,
  project: ProjectRow,
  issue: IssueRow,
): ReturnType<WorkerResume> | undefined {
  return request.branch !== null && deps.resumeWorker !== undefined
    ? boundedResume(deps.resumeWorker, project, issue, request.branch)
    : undefined;
}

export function workerStartNotSent(sessionId: string, error: unknown): DispatchOutcome {
  return new DelegateDispatchFailure(sessionId, "start", error).outcome;
}

export async function sendBoardWorkerCall(
  deps: WorkerCallDeps,
  sessionId: string,
  issueId: string,
  recipe: DispatchRecipe,
  directive: string,
  meta: ChangeMeta & { projectId: string },
  source: "delegate" | "mention",
  resume?: Awaited<ReturnType<WorkerResume>>,
  preflight?: { fingerprint: string | undefined },
): Promise<DispatchOutcome> {
  try {
    if (recipe.kind === "start") {
      await sendWorkerStart(
        deps,
        { ...recipe.request, ...resume, directive },
        meta,
        source,
        undefined,
        preflight,
      );
      return { status: "started", sessionId };
    }
    const stored = deps.board.getSession(sessionId);
    if (stored === undefined) return workerStartNotSent(sessionId, notFound("The session"));
    const fingerprint =
      preflight !== undefined
        ? preflight.fingerprint
        : callFingerprint(
            deps.log,
            meta.projectId,
            issueId,
            stored.roleId,
            stored.model,
            stored.effort,
            directive,
          );
    try {
      try {
        assertWorkerCallNotRepeated(deps.log, meta.projectId, issueId, fingerprint);
      } catch (error) {
        if (!(error instanceof ToolFailure)) throw error;
        throw new WorkerPromptRejected("conflict");
      }
      await deps.workers.prompt(sessionId, directive, {
        requireRuntime: true,
        attemptId: recipe.attemptId,
        ...(fingerprint === undefined ? {} : { fingerprint }),
      });
    } catch (error) {
      const rejected = error instanceof WorkerPromptRejected;
      if (rejected && (source === "delegate" || preflight !== undefined)) {
        try {
          deps.log.append({
            ...meta,
            type: source === "delegate" ? "session.prompt_rejected" : "session.prompt_refused",
            payload: { issueId, sessionId },
            causedBy: recipe.attemptId,
          });
        } catch {
          console.error("The engine could not record the Worker prompt refusal.");
        }
      }
      throw new DelegateDispatchFailure(sessionId, rejected ? "prompt" : "prompt-unknown", error);
    }
    return { status: "prompted", sessionId };
  } catch (error) {
    if (error instanceof DelegateDispatchFailure) return error.outcome;
    if (error instanceof WorkerBudgetHeld) throw error;
    return unconfirmedDispatch(sessionId);
  }
}
