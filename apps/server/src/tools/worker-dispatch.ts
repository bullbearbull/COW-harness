import {
  checkBoundary,
  checkSecrets,
  decideWorkerCall,
  OPEN_SESSION_STATES,
  type OutboundKind,
} from "@cow-harness/policy";
import type { SessionState, WorkerCallInput } from "@cow-harness/protocol";
import type { Board, ChangeMeta, IssuePatch, IssueRow, ProjectRow } from "../board.js";
import type { EventLog } from "../events/log.js";
import type { IdGenerator } from "../ids.js";
import type { ModelAssignments } from "../models/assignments.js";
import type { WorkerGateway } from "../ports.js";
import { boundaryConfig, branchName, projectSettings, roleSpec } from "../settings.js";
import { notFound, ToolFailure } from "./errors.js";

const SLUG = /^[a-z]+(?:-[a-z]+)*$/;

interface WorkerCallDeps {
  board: Board;
  log: EventLog;
  assignments: ModelAssignments;
  ids: IdGenerator;
  workers: WorkerGateway;
}

/** 02 P5, P6. Text that leaves for the repository host. */
function checkWorkerOutbound(
  board: Board,
  row: ProjectRow,
  text: string,
  kind: OutboundKind,
): void {
  const secrets = checkSecrets(text);
  if (!secrets.ok) throw ToolFailure.fromDenial(secrets.denial);
  const boundary = checkBoundary(text, kind, boundaryConfig(row, board.listActors("human")));
  if (!boundary.ok) throw ToolFailure.fromDenial(boundary.denial);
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
    checkWorkerOutbound(board, row, requested, "branch_name");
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
    // 05 §1: the open session must belong to the actor that now holds the
    // role, so the directive never reaches a Worker that was replaced.
    if (board.getSession(plan.sessionId)?.workerId !== worker.id) {
      throw new ToolFailure(
        "conflict",
        "The open session of this role belongs to a Worker that no longer holds the role.",
      );
    }
    if (source === "worker_call") {
      board.addComment({ issueId: issue.id, body: input.directive }, changeMeta);
    }
    return async () => {
      await deps.workers.prompt(plan.sessionId, input.directive);
      return { sessionId: plan.sessionId, kind: "prompt" as const };
    };
  }

  const writes = spec.writesBranch;
  // 02 P2: a handoff keeps the issue's branch, so only a first call names one.
  const branch = writes
    ? (plan.branch ?? branchName(settings, `task-${ids.ulid().slice(-6).toLowerCase()}`))
    : null;
  // 04 §5: a branch name is checked before it is bound to the issue.
  if (branch !== null && branch !== issue.branch && branch !== requested) {
    checkWorkerOutbound(board, row, branch, "branch_name");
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
    return board.createSession(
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
  });

  return async () => {
    // 04 §6, 02 P2: a session that has to wait stays pending.
    if (plan.wait === null) {
      try {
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
          ...(branch === null && issue.branch !== null ? { readBranch: issue.branch } : {}),
        });
      } catch (error) {
        const sessionMeta = { ...changeMeta, projectId: row.id };
        log.transaction(() => {
          board.setSessionState(session.id, "error", sessionMeta);
          // 04 §4 step 5: a Worker that never started has nothing to push,
          // so its finalization record is written now and frees the branch.
          if (writes) board.finalizeSession(session.id, sessionMeta);
        });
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
