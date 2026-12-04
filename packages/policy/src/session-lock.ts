// P2: session lock. One issue has one open branch-writing session; a branch
// belongs to one issue, and a session that writes a branch is alone on it.

import type { ActorId, ActorKind, IssueId, SessionId, SessionState } from "@cow-harness/protocol";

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

/** The issue, its paired branch and the sessions that ever ran on it. */
export interface IssueLockState {
  issueId: IssueId;
  branch: string | null;
  branchWorkerId: ActorId | null;
  sessions: { sessionId: SessionId; workerId: ActorId; state: SessionState; writes: boolean }[];
}

/** 04 §5. What `worker_call` asks for. */
export interface WorkerCallRequest {
  caller: ActorKind;
  workerId: ActorId;
  writes: boolean;
  branch?: string;
}

/** 04 §6. How many sessions a Worker may hold at once. */
export interface WorkerLoad {
  openSessions: number;
  maxConcurrent: number;
}

export type WorkerCallPlan =
  | { kind: "prompt"; sessionId: SessionId }
  | { kind: "open"; branch: string | null; queued: boolean }
  | { kind: "handoff"; fromWorkerId: ActorId; fromBranch: string; queued: boolean };

function denial(code: PolicyDenial["code"], message: string, retryable = false): PolicyDenial {
  return { ok: false, rule: "P2", code, message, retryable };
}

/** 04 §6. A call over the Worker's limit waits as a pending session, not a rejection. */
function shouldQueue(load: WorkerLoad): boolean {
  return load.openSessions >= load.maxConcurrent;
}

/** 02 §7 P2, 05 §3. Decides how a `worker_call` is served. */
export function decideWorkerCall(
  issue: IssueLockState,
  req: WorkerCallRequest,
  branchOwners: ReadonlyMap<string, IssueId>,
  load: WorkerLoad,
): PolicyPass<WorkerCallPlan> | PolicyDenial {
  if (req.caller !== "human" && req.caller !== "orchestrator") {
    return denial("forbidden", "Only a person or the Orchestrator may call a Worker.");
  }

  if (req.branch !== undefined) {
    const owner = branchOwners.get(req.branch);
    if (owner !== undefined && owner !== issue.issueId) {
      return denial("conflict", "The branch already belongs to another issue.");
    }
  }

  const openSessions = issue.sessions.filter((session) => isOpenSession(session.state));

  const ownOpen = openSessions.filter((session) => session.workerId === req.workerId);
  if (ownOpen.length > 0) {
    const latest = ownOpen[ownOpen.length - 1];
    if (latest === undefined) {
      return denial("conflict", "The issue lock state is inconsistent.");
    }
    if (latest.writes !== req.writes) {
      return denial("conflict", "The open session of this Worker has a different write mode.");
    }
    if (req.branch !== undefined && req.branch !== issue.branch) {
      return denial("conflict", "The issue is already paired with another branch.");
    }
    return { ok: true, value: { kind: "prompt", sessionId: latest.sessionId } };
  }

  if (!req.writes) {
    if (req.branch !== undefined) {
      return denial("invalid_input", "A session that does not write cannot take a branch.");
    }
    return { ok: true, value: { kind: "open", branch: null, queued: shouldQueue(load) } };
  }

  const otherWriter = openSessions.find(
    (session) => session.writes && session.workerId !== req.workerId,
  );
  if (otherWriter !== undefined) {
    return denial(
      "conflict",
      "Another Worker has an open session that writes to this issue.",
      true,
    );
  }

  if (issue.branch !== null) {
    const pairedWorkerId = issue.branchWorkerId;
    if (pairedWorkerId !== null && pairedWorkerId !== req.workerId) {
      if (req.branch !== undefined) {
        return denial("conflict", "A handoff branch name is chosen by the engine.");
      }
      return {
        ok: true,
        value: {
          kind: "handoff",
          fromWorkerId: pairedWorkerId,
          fromBranch: issue.branch,
          queued: shouldQueue(load),
        },
      };
    }
    if (req.branch !== undefined && req.branch !== issue.branch) {
      return denial("conflict", "The issue is already paired with another branch.");
    }
    return { ok: true, value: { kind: "open", branch: issue.branch, queued: shouldQueue(load) } };
  }

  return {
    ok: true,
    value: { kind: "open", branch: req.branch ?? null, queued: shouldQueue(load) },
  };
}
