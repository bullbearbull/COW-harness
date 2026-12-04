// P2: session lock. One issue has one open branch-writing session; a branch
// belongs to one issue, and a branch-writing session is alone on it. A role
// writes a branch only when `roleWritesBranch` says so (04 §1).

import type {
  ActorKind,
  Effort,
  IssueId,
  RoleId,
  RoleSpec,
  SessionId,
  SessionState,
} from "@cow-harness/protocol";
import { roleWritesBranch } from "@cow-harness/protocol";

import type { PolicyDenial, PolicyPass } from "./result.js";

export type { SessionState };

/** 05 §2. The states in which a session still holds its issue. */
export const OPEN_SESSION_STATES: readonly SessionState[] = [
  "pending",
  "active",
  "awaitingInput",
  "stale",
];

export function isOpenSession(state: SessionState): boolean {
  return OPEN_SESSION_STATES.includes(state);
}

/** A finished session whose branch is still held until the engine records its finalization. */
function isFinished(state: SessionState): boolean {
  return !isOpenSession(state);
}

/** The issue, its paired branch and the sessions that ever ran on it. */
export interface IssueLockState {
  issueId: IssueId;
  branch: string | null;
  branchPushed: boolean;
  sessions: {
    sessionId: SessionId;
    roleId: RoleId;
    model: string;
    effort?: Effort;
    state: SessionState;
    /** The engine has written this session's finalization record. */
    finalized: boolean;
  }[];
}

/** 04 §5. What `worker_call` asks for. */
export interface WorkerCallRequest {
  caller: ActorKind;
  role: RoleId;
  model?: string;
  effort?: Effort;
  branch?: string;
}

/** 04 §1. The assignment and effort range of the role being called. */
export type RoleChoices = Pick<RoleSpec, "defaultModel" | "fallbackModels" | "effort">;

/** 04 §6. How many sessions a role may hold at once. */
export interface RoleLoad {
  openSessions: number;
  maxConcurrent: number;
}

/** Why a new session starts `pending` before it runs. */
export type WaitReason = "limit" | "finalization" | "first-push";

export type WorkerCallPlan =
  | { kind: "prompt"; sessionId: SessionId }
  | {
      kind: "open";
      branch: string | null;
      model: string;
      effort: Effort;
      handoff: boolean;
      wait: WaitReason | null;
    };

/** 04 §6. A call over the role's limit starts pending; it is not rejected. */
function atLimitOf(load: RoleLoad): boolean {
  return load.openSessions >= load.maxConcurrent;
}

function denial(code: PolicyDenial["code"], message: string, retryable = false): PolicyDenial {
  return { ok: false, rule: "P2", code, message, retryable };
}

function allowedModels(choices: RoleChoices): string[] {
  return [choices.defaultModel, ...choices.fallbackModels];
}

function modelAllowed(model: string, choices: RoleChoices): boolean {
  return allowedModels(choices).includes(model);
}

function effortAllowed(effort: Effort, choices: RoleChoices): boolean {
  return choices.effort.allowed.includes(effort);
}

/** The most recent session in the list, since sessions are kept in the order they were created. */
function latest<T>(sessions: readonly T[]): T | undefined {
  return sessions.at(-1);
}

function isWorkerSession(session: IssueLockState["sessions"][number]): boolean {
  return roleWritesBranch(session.roleId);
}

/**
 * 02 §7 P2, 04 §6, 05 §3. Decides how a `worker_call` is served. A branch is
 * held by the issue until the engine records the finalization of every worker
 * session that wrote it.
 */
export function decideWorkerCall(
  issue: IssueLockState,
  req: WorkerCallRequest,
  choices: RoleChoices,
  branchOwners: ReadonlyMap<string, IssueId>,
  load: RoleLoad,
): PolicyPass<WorkerCallPlan> | PolicyDenial {
  // 1. Only a person or the Orchestrator may call a Worker.
  if (req.caller !== "human" && req.caller !== "orchestrator") {
    return denial("forbidden", "Only a person or the Orchestrator may call a Worker.");
  }

  // 2. A model or effort outside the role's range is forbidden (04 §1).
  if (req.model !== undefined && !modelAllowed(req.model, choices)) {
    return denial("forbidden", "The requested model is not one this role may use.");
  }
  if (req.effort !== undefined && !effortAllowed(req.effort, choices)) {
    return denial("forbidden", "The requested effort is not one this role may use.");
  }

  const writes = roleWritesBranch(req.role);

  // 3. A role that does not write a branch takes no branch.
  if (!writes && req.branch !== undefined) {
    return denial("invalid_input", "A session that does not write a branch cannot take one.");
  }

  // 4. A branch belongs to one issue (P2).
  if (req.branch !== undefined) {
    const owner = branchOwners.get(req.branch);
    if (owner !== undefined && owner !== issue.issueId) {
      return denial("conflict", "The branch already belongs to another issue.");
    }
  }

  const openSessions = issue.sessions.filter((session) => isOpenSession(session.state));
  const workerSessions = issue.sessions.filter(isWorkerSession);

  // 5. A call to a role that already has an open session is a prompt on it.
  const openSameRole = openSessions.filter((session) => session.roleId === req.role);
  const current = latest(openSameRole);
  if (current !== undefined) {
    if (req.model !== undefined && req.model !== current.model) {
      return denial(
        "conflict",
        "The open session of this role uses a different model; call it again after it ends.",
      );
    }
    if (req.effort !== undefined && req.effort !== current.effort) {
      return denial(
        "conflict",
        "The open session of this role uses a different effort; call it again after it ends.",
      );
    }
    if (writes && req.branch !== undefined && req.branch !== issue.branch) {
      return denial("conflict", "The issue is already paired with another branch.");
    }
    return { ok: true, value: { kind: "prompt", sessionId: current.sessionId } };
  }

  const model = req.model ?? choices.defaultModel;
  const effort = req.effort ?? choices.effort.default;

  // 6. A new branch-writing session.
  if (writes) {
    if (issue.branch !== null && req.branch !== undefined && req.branch !== issue.branch) {
      return denial("conflict", "The issue is already paired with another branch.");
    }
    const branch = issue.branch ?? req.branch ?? null;

    const atLimit = atLimitOf(load);
    // A finished worker session holds the branch until finalization is recorded (P2).
    const unfinished = workerSessions.some(
      (session) => isFinished(session.state) && !session.finalized,
    );

    let wait: WaitReason | null = null;
    if (unfinished) {
      wait = "finalization";
    } else if (atLimit) {
      wait = "limit";
    }

    // A handoff continues on the issue's same branch after a finished session
    // that used another model (P2, R8).
    const previous = latest(workerSessions);
    const handoff =
      previous !== undefined && isFinished(previous.state) && previous.model !== model;

    return {
      ok: true,
      value: { kind: "open", branch, model, effort, handoff, wait },
    };
  }

  // 7. A new session for a role that does not write a branch.
  const needsWorkspace = req.role === "explore" || req.role === "demo-tester";
  const workerHoldsFirstPush = workerSessions.some(
    (session) => isOpenSession(session.state) || (isFinished(session.state) && !session.finalized),
  );

  let wait: WaitReason | null = null;
  if (needsWorkspace && issue.branch !== null && !issue.branchPushed && workerHoldsFirstPush) {
    wait = "first-push";
  } else if (atLimitOf(load)) {
    wait = "limit";
  }

  return {
    ok: true,
    value: { kind: "open", branch: null, model, effort, handoff: false, wait },
  };
}
