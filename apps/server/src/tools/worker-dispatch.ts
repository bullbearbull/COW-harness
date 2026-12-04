import { decideWorkerCall, OPEN_SESSION_STATES } from "@cow-harness/policy";
import type { SessionState, WorkerCallInput } from "@cow-harness/protocol";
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
import { mask } from "../workers/records.js";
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

interface WorkerCallDeps {
  board: Board;
  log: EventLog;
  assignments: ModelAssignments;
  modelAvailable: (model: string) => boolean;
  ids: IdGenerator;
  workers: WorkerGateway;
  resumeWorker?: WorkerResume | undefined;
}

class DelegateDispatchFailure extends Error {
  readonly outcome: {
    status: "failed" | "unknown";
    sessionId: string;
    error: { code: "upstream" | "timeout" | "not_found"; message: string };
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
      error: { code: code === "timeout" || code === "not_found" ? code : "upstream", message },
    };
  }
}

type PreparedDispatch = ReturnType<typeof prepareWorkerCall>;

/** Bridge actual gateway outcomes to the issue API after the issue has committed. */
export async function dispatchIssueDelegate(dispatch: PreparedDispatch | undefined) {
  if (dispatch === undefined) return undefined;
  try {
    const result = await dispatch();
    const status = result.kind === "prompt" ? "prompted" : result.queued ? "pending" : "started";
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
  source: "worker_call" | "delegate",
  expectedWorkerId?: string,
) {
  const { log, board, ids } = deps;
  const worker = board.getWorkerByRole(input.role);
  if (worker === undefined) throw notFound(`Role ${input.role}`);
  if (expectedWorkerId !== undefined && worker.id !== expectedWorkerId)
    throw notFound("The worker");
  if (worker.disabled) throw new ToolFailure("forbidden", "The role is disabled.");
  const spec = roleSpec(worker);
  if (spec === undefined) throw new ToolFailure("forbidden", "The role has no usable settings.");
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
    if (input.directive.trim() === "") {
      throw new ToolFailure("invalid_input", "A Worker prompt must not be blank.");
    }
    const promptMeta = { projectId: row.id, ...changeMeta };
    const payload = { issueId: issue.id, sessionId: plan.sessionId };
    const attempt = log.transaction(() => {
      if (source === "worker_call") {
        board.addComment({ issueId: issue.id, body: input.directive }, changeMeta);
      }
      // This reservation commits before dispatch so concurrent identical
      // PATCHes cannot both spend the same rejected attempt.
      return log.append({ ...promptMeta, type: "session.prompt_attempted", payload });
    });
    return async () => {
      try {
        await deps.workers.prompt(plan.sessionId, input.directive);
      } catch (error) {
        const rejected = error instanceof WorkerPromptRejected;
        const failure = new DelegateDispatchFailure(
          plan.sessionId,
          rejected ? "prompt" : "prompt-unknown",
          error,
        );
        if (source !== "delegate") {
          if (rejected) throw error;
          throw new ToolFailure(failure.outcome.error.code, failure.message);
        }
        if (rejected) {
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
    };
  }

  if (!deps.modelAvailable(plan.model)) {
    throw new ToolFailure(
      "upstream",
      "The selected Worker model is unavailable. Check its configuration and credentials.",
    );
  }

  const writes = spec.writesBranch;
  // 02 P2: a handoff keeps the issue's branch, so only a first call names one.
  const branch = writes
    ? (plan.branch ?? branchName(settings, `task-${ids.ulid().slice(-6).toLowerCase()}`))
    : null;
  // 04 §5: a branch name is checked before it is bound to the issue.
  if (branch !== null && branch !== issue.branch && branch !== requested) {
    checkOutbound(board, log, row, branch, "branch_name", changeMeta);
  }

  const session = log.transaction(() => {
    const comment =
      source === "worker_call"
        ? board.addComment({ issueId: issue.id, body: input.directive }, changeMeta)
        : undefined;
    const patch: IssuePatch = { delegateId: worker.id };
    if (branch !== null) patch.branch = branch;
    // 05 §5: starting a session moves a waiting issue to In Progress.
    const status = board.getStatus(row.id, issue.statusId);
    if (status?.type === "backlog" || status?.type === "unstarted") {
      const started = board.statusOfType(row.id, "started", issue.teamId ?? undefined);
      if (started !== undefined) patch.statusId = started.id;
    }
    board.updateIssue(issue.id, patch, changeMeta);
    const opened = board.createSession(
      {
        issueId: issue.id,
        workerId: worker.id,
        roleId: spec.id,
        model: plan.model,
        effort: plan.effort,
        trigger: source,
        directiveCommentId: comment?.id ?? null,
        writes,
        branch,
        state: "pending",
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
    log.append({
      ...changeMeta,
      projectId: row.id,
      type: plan.wait === null ? "session.dispatch_reserved" : "session.dispatch_queued",
      payload: { issueId: issue.id, sessionId: opened.id },
    });
    return opened;
  });

  return async () => {
    // 04 §6, 02 P2: a session that has to wait stays pending.
    if (plan.wait === null) {
      let dispatched = false;
      try {
        const resume =
          writes && branch !== null && deps.resumeWorker !== undefined
            ? await boundedResume(deps.resumeWorker, row, issue, branch)
            : undefined;
        if (board.getSession(session.id)?.state !== "pending") {
          throw new ToolFailure("conflict", "The Worker reservation is no longer pending.");
        }
        log.append({
          ...changeMeta,
          projectId: row.id,
          type: "session.dispatching",
          payload: {
            issueId: issue.id,
            sessionId: session.id,
            external: deps.workers.durableStartEvents !== true,
          },
        });
        dispatched = true;
        await deps.workers.start({
          sessionId: session.id,
          issueId: issue.id,
          workerId: worker.id,
          role: spec.id,
          model: plan.model,
          effort: plan.effort,
          directive: input.directive,
          branch,
          baseRef: settings.baseBranch ?? "main",
          ...resume,
          ...(branch === null && issue.branch !== null ? { readBranch: issue.branch } : {}),
        });
      } catch (error) {
        const sessionMeta = { ...changeMeta, projectId: row.id };
        const rejected = !dispatched || error instanceof WorkerStartRejected;
        const payload = { issueId: issue.id, sessionId: session.id };
        try {
          if (rejected) {
            log.transaction(() => {
              if (board.getSession(session.id)?.state !== "pending") return;
              board.setSessionState(session.id, "error", sessionMeta);
              if (writes) board.finalizeSession(session.id, sessionMeta);
            });
            // A failed retry marker must not reopen the session or its lease.
            if (source === "delegate") {
              log.append({ ...sessionMeta, type: "session.start_rejected", payload });
            }
          } else {
            // Nothing confirms that the Worker did not start. Retain its
            // current state and lease until the usual terminal path closes it.
            log.append({ ...sessionMeta, type: "session.start_unknown", payload });
          }
        } catch (recordingError) {
          if (source !== "delegate" && rejected) throw recordingError;
          console.error("The engine could not record the Worker start outcome.");
        }
        const failure = new DelegateDispatchFailure(
          session.id,
          rejected ? "start" : "start-unknown",
          error,
        );
        if (source === "delegate") throw failure;
        if (!rejected) throw new ToolFailure(failure.outcome.error.code, failure.message);
        throw error;
      }
    }
    return {
      sessionId: session.id,
      kind: plan.kind,
      branch,
      model: plan.model,
      effort: plan.effort,
      handoff: plan.handoff,
      queued: plan.wait !== null,
      ...(plan.wait === null ? {} : { wait: plan.wait }),
    };
  };
}
