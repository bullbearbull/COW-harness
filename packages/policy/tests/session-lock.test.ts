import { describe, expect, it } from "vitest";

import type { IssueLockState, SessionState, WorkerCallRequest, WorkerLoad } from "../src/index.js";
import { decideWorkerCall, isOpenSession, OPEN_SESSION_STATES } from "../src/index.js";

const ISSUE = "iss_01JF3Q8Z7K2W9M4N5P6R7S8T9V";
const OTHER_ISSUE = "iss_01JF3Q8Z7K2W9M4N5P6R7S8TAB";
const ALICE = "act_01JF3Q8Z7K2W9M4N5P6R7S8T9V";
const BOB = "act_01JF3Q8Z7K2W9M4N5P6R7S8TAB";
const SESSION = "ses_01JF3Q8Z7K2W9M4N5P6R7S8T9V";

const LIGHT_LOAD: WorkerLoad = { openSessions: 0, maxConcurrent: 2 };
const NO_OWNERS: ReadonlyMap<string, string> = new Map();

function issue(overrides: Partial<IssueLockState> = {}): IssueLockState {
  return {
    issueId: ISSUE,
    branch: null,
    branchWorkerId: null,
    sessions: [],
    ...overrides,
  };
}

function session(
  state: SessionState,
  overrides: Partial<IssueLockState["sessions"][number]> = {},
): IssueLockState["sessions"][number] {
  return { sessionId: SESSION, workerId: ALICE, state, writes: true, ...overrides };
}

function request(overrides: Partial<WorkerCallRequest> = {}): WorkerCallRequest {
  return { caller: "orchestrator", workerId: ALICE, writes: true, ...overrides };
}

describe("open sessions", () => {
  it("counts pending, active, awaitingInput and stale as open", () => {
    expect(OPEN_SESSION_STATES).toEqual(["pending", "active", "awaitingInput", "stale"]);
    for (const state of OPEN_SESSION_STATES) expect(isOpenSession(state)).toBe(true);
  });

  it("treats complete, error and canceled as finished", () => {
    for (const state of ["complete", "error", "canceled"] as const) {
      expect(isOpenSession(state)).toBe(false);
    }
  });
});

describe("decideWorkerCall", () => {
  it("turns a call from the same Worker into a prompt on its open session", () => {
    const result = decideWorkerCall(
      issue({ sessions: [session("active")] }),
      request(),
      NO_OWNERS,
      LIGHT_LOAD,
    );
    expect(result).toEqual({ ok: true, value: { kind: "prompt", sessionId: SESSION } });
  });

  it("prompts the most recent open session of the same Worker", () => {
    const latest = "ses_01JF3Q8Z7K2W9M4N5P6R7S8TZZ";
    const result = decideWorkerCall(
      issue({
        sessions: [session("active"), session("awaitingInput", { sessionId: latest })],
      }),
      request(),
      NO_OWNERS,
      LIGHT_LOAD,
    );
    expect(result).toEqual({ ok: true, value: { kind: "prompt", sessionId: latest } });
  });

  it("denies a same-Worker call whose write mode differs from its open session", () => {
    const result = decideWorkerCall(
      issue({ sessions: [session("active", { writes: true })] }),
      request({ writes: false }),
      NO_OWNERS,
      LIGHT_LOAD,
    );
    expect(result).toMatchObject({ ok: false, rule: "P2", code: "conflict" });
    expect(
      decideWorkerCall(
        issue({ sessions: [session("active", { writes: false })] }),
        request({ writes: true }),
        NO_OWNERS,
        LIGHT_LOAD,
      ),
    ).toMatchObject({ ok: false, rule: "P2", code: "conflict" });
  });

  it("counts a stale session as open", () => {
    expect(
      decideWorkerCall(issue({ sessions: [session("stale")] }), request(), NO_OWNERS, LIGHT_LOAD),
    ).toMatchObject({ ok: true, value: { kind: "prompt" } });
  });

  it("denies a second writing Worker while a writing session is open", () => {
    const result = decideWorkerCall(
      issue({ sessions: [session("active")] }),
      request({ workerId: BOB }),
      NO_OWNERS,
      LIGHT_LOAD,
    );
    expect(result).toMatchObject({ ok: false, rule: "P2", code: "conflict", retryable: true });
  });

  it("does not let a non-writing session block another writing Worker", () => {
    const result = decideWorkerCall(
      issue({ sessions: [session("active", { writes: false })] }),
      request({ workerId: BOB }),
      NO_OWNERS,
      LIGHT_LOAD,
    );
    expect(result).toMatchObject({
      ok: true,
      value: { kind: "open", branch: null, queued: false },
    });
  });

  it("opens for a non-writing Worker even while another Worker writes", () => {
    const result = decideWorkerCall(
      issue({ sessions: [session("active")] }),
      request({ workerId: BOB, writes: false }),
      NO_OWNERS,
      LIGHT_LOAD,
    );
    expect(result).toEqual({ ok: true, value: { kind: "open", branch: null, queued: false } });
  });

  it("hands off to a different writing Worker after the open session finished", () => {
    const result = decideWorkerCall(
      issue({
        branch: "alice/feature",
        branchWorkerId: ALICE,
        sessions: [session("complete")],
      }),
      request({ workerId: BOB }),
      NO_OWNERS,
      LIGHT_LOAD,
    );
    expect(result).toEqual({
      ok: true,
      value: {
        kind: "handoff",
        fromWorkerId: ALICE,
        fromBranch: "alice/feature",
        queued: false,
      },
    });
  });

  it("denies a handoff that also names a branch", () => {
    const result = decideWorkerCall(
      issue({ branch: "alice/feature", branchWorkerId: ALICE }),
      request({ workerId: BOB, branch: "bob/feature" }),
      NO_OWNERS,
      LIGHT_LOAD,
    );
    expect(result).toMatchObject({ ok: false, code: "conflict", retryable: false });
  });

  it("denies a branch that belongs to another issue", () => {
    const owners = new Map([["alice/feature", OTHER_ISSUE]]);
    const result = decideWorkerCall(
      issue(),
      request({ branch: "alice/feature" }),
      owners,
      LIGHT_LOAD,
    );
    expect(result).toMatchObject({ ok: false, code: "conflict" });
  });

  it("allows a branch that this issue already owns", () => {
    const owners = new Map([["alice/feature", ISSUE]]);
    const result = decideWorkerCall(
      issue(),
      request({ branch: "alice/feature" }),
      owners,
      LIGHT_LOAD,
    );
    expect(result).toEqual({
      ok: true,
      value: { kind: "open", branch: "alice/feature", queued: false },
    });
  });

  it("denies a branch that differs from the issue's paired branch", () => {
    const result = decideWorkerCall(
      issue({ branch: "alice/feature", branchWorkerId: ALICE }),
      request({ branch: "alice/other" }),
      NO_OWNERS,
      LIGHT_LOAD,
    );
    expect(result).toMatchObject({ ok: false, code: "conflict" });
  });

  it("denies a branch change on a same-Worker prompt", () => {
    const result = decideWorkerCall(
      issue({ branch: "alice/feature", branchWorkerId: ALICE, sessions: [session("active")] }),
      request({ branch: "alice/other" }),
      NO_OWNERS,
      LIGHT_LOAD,
    );
    expect(result).toMatchObject({ ok: false, code: "conflict" });
  });

  it("opens on the paired branch for the paired Worker", () => {
    const result = decideWorkerCall(
      issue({ branch: "alice/feature", branchWorkerId: ALICE }),
      request({ branch: "alice/feature" }),
      NO_OWNERS,
      LIGHT_LOAD,
    );
    expect(result).toEqual({
      ok: true,
      value: { kind: "open", branch: "alice/feature", queued: false },
    });
  });

  it("denies a non-writing call with a branch", () => {
    const result = decideWorkerCall(
      issue(),
      request({ writes: false, branch: "alice/feature" }),
      NO_OWNERS,
      LIGHT_LOAD,
    );
    expect(result).toMatchObject({ ok: false, code: "invalid_input" });
  });

  it("denies a Worker caller", () => {
    for (const caller of ["worker", "coordinator", "system"] as const) {
      expect(decideWorkerCall(issue(), request({ caller }), NO_OWNERS, LIGHT_LOAD)).toMatchObject({
        ok: false,
        code: "forbidden",
      });
    }
  });

  it("lets a person call a Worker", () => {
    expect(
      decideWorkerCall(issue(), request({ caller: "human" }), NO_OWNERS, LIGHT_LOAD),
    ).toMatchObject({ ok: true });
  });

  it("queues instead of rejecting at the Worker's limit", () => {
    const atLimit: WorkerLoad = { openSessions: 2, maxConcurrent: 2 };
    expect(decideWorkerCall(issue(), request(), NO_OWNERS, atLimit)).toEqual({
      ok: true,
      value: { kind: "open", branch: null, queued: true },
    });
    expect(
      decideWorkerCall(
        issue({ branch: "alice/feature", branchWorkerId: ALICE }),
        request(),
        NO_OWNERS,
        atLimit,
      ),
    ).toEqual({ ok: true, value: { kind: "open", branch: "alice/feature", queued: true } });
    expect(
      decideWorkerCall(
        issue({ branch: "alice/feature", branchWorkerId: ALICE }),
        request({ workerId: BOB }),
        NO_OWNERS,
        atLimit,
      ),
    ).toMatchObject({ ok: true, value: { kind: "handoff", queued: true } });
  });
});
