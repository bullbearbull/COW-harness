import { describe, expect, it } from "vitest";

import type {
  IssueLockState,
  RoleChoices,
  RoleLoad,
  SessionState,
  WorkerCallRequest,
} from "../src/index.js";
import { decideWorkerCall, isOpenSession, OPEN_SESSION_STATES } from "../src/index.js";

const ISSUE = "iss_01JF3Q8Z7K2W9M4N5P6R7S8T9V";
const OTHER_ISSUE = "iss_01JF3Q8Z7K2W9M4N5P6R7S8TAB";
const SESSION = "ses_01JF3Q8Z7K2W9M4N5P6R7S8T9V";
const SESSION_2 = "ses_01JF3Q8Z7K2W9M4N5P6R7S8TZZ";

const WORKER_CHOICES: RoleChoices = {
  defaultModel: "model-a",
  fallbackModels: ["model-b"],
  effort: { default: "medium", allowed: ["low", "medium", "high"] },
};

const SEARCH_CHOICES: RoleChoices = {
  defaultModel: "model-s",
  fallbackModels: [],
  effort: { default: "low", allowed: ["low", "medium"] },
};

const LIGHT_LOAD: RoleLoad = { openSessions: 0, maxConcurrent: 2 };
const NO_OWNERS: ReadonlyMap<string, string> = new Map();

function issue(overrides: Partial<IssueLockState> = {}): IssueLockState {
  return { issueId: ISSUE, branch: null, branchPushed: false, sessions: [], ...overrides };
}

function session(
  state: SessionState,
  overrides: Partial<IssueLockState["sessions"][number]> = {},
): IssueLockState["sessions"][number] {
  return {
    sessionId: SESSION,
    roleId: "worker",
    model: "model-a",
    effort: "medium",
    state,
    finalized: !isOpenSession(state),
    ...overrides,
  };
}

function request(overrides: Partial<WorkerCallRequest> = {}): WorkerCallRequest {
  return { caller: "orchestrator", role: "worker", ...overrides };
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
  it("denies a call from anyone but a person or the Orchestrator", () => {
    for (const caller of ["worker", "coordinator", "system"] as const) {
      expect(
        decideWorkerCall(issue(), request({ caller }), WORKER_CHOICES, NO_OWNERS, LIGHT_LOAD),
      ).toMatchObject({ ok: false, rule: "P2", code: "forbidden" });
    }
  });

  it("lets a person call a Worker", () => {
    expect(
      decideWorkerCall(
        issue(),
        request({ caller: "human" }),
        WORKER_CHOICES,
        NO_OWNERS,
        LIGHT_LOAD,
      ),
    ).toMatchObject({ ok: true });
  });

  describe("model and effort range", () => {
    it("forbids a model outside the role's range", () => {
      expect(
        decideWorkerCall(
          issue(),
          request({ model: "model-z" }),
          WORKER_CHOICES,
          NO_OWNERS,
          LIGHT_LOAD,
        ),
      ).toMatchObject({ ok: false, code: "forbidden" });
    });

    it("accepts a fallback model and a default model", () => {
      for (const model of ["model-a", "model-b"]) {
        expect(
          decideWorkerCall(issue(), request({ model }), WORKER_CHOICES, NO_OWNERS, LIGHT_LOAD),
        ).toMatchObject({ ok: true });
      }
    });

    it("forbids an effort outside the role's range", () => {
      expect(
        decideWorkerCall(
          issue(),
          request({ effort: "max" }),
          WORKER_CHOICES,
          NO_OWNERS,
          LIGHT_LOAD,
        ),
      ).toMatchObject({ ok: false, code: "forbidden" });
    });
  });

  describe("branch-writing role", () => {
    it("prompts the most recent open session of the same role", () => {
      const result = decideWorkerCall(
        issue({
          sessions: [
            session("active"),
            session("awaitingInput", { sessionId: SESSION_2 }),
            session("complete", { sessionId: "ses_01JF3Q8Z7K2W9M4N5P6R7S8TCD" }),
          ],
        }),
        request(),
        WORKER_CHOICES,
        NO_OWNERS,
        LIGHT_LOAD,
      );
      expect(result).toEqual({
        ok: true,
        value: { kind: "prompt", sessionId: SESSION_2 },
      });
    });

    it("counts a stale session as open", () => {
      expect(
        decideWorkerCall(
          issue({ sessions: [session("stale")] }),
          request(),
          WORKER_CHOICES,
          NO_OWNERS,
          LIGHT_LOAD,
        ),
      ).toMatchObject({ ok: true, value: { kind: "prompt" } });
    });

    it("conflicts when the open session uses a different model", () => {
      expect(
        decideWorkerCall(
          issue({ sessions: [session("active", { model: "model-a" })] }),
          request({ model: "model-b" }),
          WORKER_CHOICES,
          NO_OWNERS,
          LIGHT_LOAD,
        ),
      ).toMatchObject({ ok: false, rule: "P2", code: "conflict" });
    });

    it("conflicts when the open session uses a different effort", () => {
      expect(
        decideWorkerCall(
          issue({ sessions: [session("active", { effort: "medium" })] }),
          request({ effort: "high" }),
          WORKER_CHOICES,
          NO_OWNERS,
          LIGHT_LOAD,
        ),
      ).toMatchObject({ ok: false, code: "conflict" });
    });

    it("prompts when the call passes the open session's model and effort", () => {
      expect(
        decideWorkerCall(
          issue({ sessions: [session("active", { model: "model-b", effort: "high" })] }),
          request({ model: "model-b", effort: "high" }),
          WORKER_CHOICES,
          NO_OWNERS,
          LIGHT_LOAD,
        ),
      ).toEqual({ ok: true, value: { kind: "prompt", sessionId: SESSION } });
    });

    it("only checks the current model range when opening a session", () => {
      const open = issue({ sessions: [session("active", { model: "previous-model" })] });
      const decide = (state: IssueLockState, model: string) =>
        decideWorkerCall(state, request({ model }), WORKER_CHOICES, NO_OWNERS, LIGHT_LOAD);

      expect(decide(open, "previous-model")).toEqual({
        ok: true,
        value: { kind: "prompt", sessionId: SESSION },
      });
      expect(decide(open, "unrelated-model")).toMatchObject({ ok: false, code: "conflict" });
      expect(decide(issue(), "previous-model")).toMatchObject({ ok: false, code: "forbidden" });
    });

    it("conflicts when a prompt passes a branch other than the issue's", () => {
      expect(
        decideWorkerCall(
          issue({ branch: "cow/feature", sessions: [session("active")] }),
          request({ branch: "cow/other" }),
          WORKER_CHOICES,
          NO_OWNERS,
          LIGHT_LOAD,
        ),
      ).toMatchObject({ ok: false, code: "conflict" });
    });

    it("opens on the issue branch with the default model and effort", () => {
      expect(decideWorkerCall(issue(), request(), WORKER_CHOICES, NO_OWNERS, LIGHT_LOAD)).toEqual({
        ok: true,
        value: {
          kind: "open",
          branch: null,
          model: "model-a",
          effort: "medium",
          handoff: false,
          wait: null,
        },
      });
    });

    it("opens on the branch slug of the first call", () => {
      expect(
        decideWorkerCall(
          issue(),
          request({ branch: "cow/feature" }),
          WORKER_CHOICES,
          NO_OWNERS,
          LIGHT_LOAD,
        ),
      ).toMatchObject({ ok: true, value: { kind: "open", branch: "cow/feature" } });
    });

    it("reuses the issue's paired branch and rejects a different one", () => {
      expect(
        decideWorkerCall(
          issue({ branch: "cow/feature" }),
          request(),
          WORKER_CHOICES,
          NO_OWNERS,
          LIGHT_LOAD,
        ),
      ).toMatchObject({ ok: true, value: { kind: "open", branch: "cow/feature" } });
      expect(
        decideWorkerCall(
          issue({ branch: "cow/feature" }),
          request({ branch: "cow/other" }),
          WORKER_CHOICES,
          NO_OWNERS,
          LIGHT_LOAD,
        ),
      ).toMatchObject({ ok: false, code: "conflict" });
    });

    it("rejects a branch that belongs to another issue", () => {
      const owners = new Map([["cow/feature", OTHER_ISSUE]]);
      expect(
        decideWorkerCall(
          issue(),
          request({ branch: "cow/feature" }),
          WORKER_CHOICES,
          owners,
          LIGHT_LOAD,
        ),
      ).toMatchObject({ ok: false, code: "conflict" });
    });

    it("allows a branch that this issue already owns", () => {
      const owners = new Map([["cow/feature", ISSUE]]);
      expect(
        decideWorkerCall(
          issue(),
          request({ branch: "cow/feature" }),
          WORKER_CHOICES,
          owners,
          LIGHT_LOAD,
        ),
      ).toMatchObject({ ok: true, value: { kind: "open", branch: "cow/feature" } });
    });

    it("opens even while another role is open on the issue", () => {
      expect(
        decideWorkerCall(
          issue({ sessions: [session("active", { roleId: "explore" })] }),
          request(),
          WORKER_CHOICES,
          NO_OWNERS,
          LIGHT_LOAD,
        ),
      ).toMatchObject({ ok: true, value: { kind: "open" } });
    });

    it("waits for finalization after a finished, unfinalized worker session", () => {
      const result = decideWorkerCall(
        issue({ branch: "cow/feature", sessions: [session("complete", { finalized: false })] }),
        request(),
        WORKER_CHOICES,
        NO_OWNERS,
        LIGHT_LOAD,
      );
      expect(result).toEqual({
        ok: true,
        value: {
          kind: "open",
          branch: "cow/feature",
          model: "model-a",
          effort: "medium",
          handoff: false,
          wait: "finalization",
        },
      });
    });

    it("opens at once once the worker session is finalized", () => {
      expect(
        decideWorkerCall(
          issue({ sessions: [session("complete", { finalized: true })] }),
          request(),
          WORKER_CHOICES,
          NO_OWNERS,
          LIGHT_LOAD,
        ),
      ).toMatchObject({ ok: true, value: { wait: null } });
    });

    it("hands off to a different model on the same branch after a finished session", () => {
      const result = decideWorkerCall(
        issue({
          branch: "cow/feature",
          sessions: [session("complete", { model: "model-a", finalized: true })],
        }),
        request({ model: "model-b" }),
        WORKER_CHOICES,
        NO_OWNERS,
        LIGHT_LOAD,
      );
      expect(result).toEqual({
        ok: true,
        value: {
          kind: "open",
          branch: "cow/feature",
          model: "model-b",
          effort: "medium",
          handoff: true,
          wait: null,
        },
      });
    });

    it("takes branch conflict before finalization for a different slug", () => {
      expect(
        decideWorkerCall(
          issue({ branch: "cow/feature", sessions: [session("complete", { finalized: false })] }),
          request({ branch: "cow/other" }),
          WORKER_CHOICES,
          NO_OWNERS,
          LIGHT_LOAD,
        ),
      ).toMatchObject({ ok: false, code: "conflict" });
    });

    it("waits at the role limit instead of rejecting", () => {
      const atLimit: RoleLoad = { openSessions: 2, maxConcurrent: 2 };
      expect(decideWorkerCall(issue(), request(), WORKER_CHOICES, NO_OWNERS, atLimit)).toEqual({
        ok: true,
        value: {
          kind: "open",
          branch: null,
          model: "model-a",
          effort: "medium",
          handoff: false,
          wait: "limit",
        },
      });
    });
  });

  describe("roles that do not write a branch", () => {
    it("rejects a branch passed to a non-writing role", () => {
      for (const role of ["explore", "search", "demo-tester"] as const) {
        expect(
          decideWorkerCall(
            issue(),
            request({ role, branch: "cow/feature" }),
            WORKER_CHOICES,
            NO_OWNERS,
            LIGHT_LOAD,
          ),
        ).toMatchObject({ ok: false, code: "invalid_input" });
      }
    });

    it("opens with a null branch even while a worker session is open", () => {
      expect(
        decideWorkerCall(
          issue({ branch: "cow/feature", sessions: [session("active")] }),
          request({ role: "explore" }),
          WORKER_CHOICES,
          NO_OWNERS,
          LIGHT_LOAD,
        ),
      ).toMatchObject({ ok: true, value: { kind: "open", branch: null } });
    });

    it("makes explore wait for the first push of an unpushed branch", () => {
      const result = decideWorkerCall(
        issue({ branch: "cow/feature", branchPushed: false, sessions: [session("active")] }),
        request({ role: "explore" }),
        WORKER_CHOICES,
        NO_OWNERS,
        LIGHT_LOAD,
      );
      expect(result).toEqual({
        ok: true,
        value: {
          kind: "open",
          branch: null,
          model: "model-a",
          effort: "medium",
          handoff: false,
          wait: "first-push",
        },
      });
    });

    it("makes demo-tester wait for the first push after a finished, unfinalized worker", () => {
      expect(
        decideWorkerCall(
          issue({
            branch: "cow/feature",
            branchPushed: false,
            sessions: [session("complete", { finalized: false })],
          }),
          request({ role: "demo-tester" }),
          WORKER_CHOICES,
          NO_OWNERS,
          LIGHT_LOAD,
        ),
      ).toMatchObject({ ok: true, value: { wait: "first-push" } });
    });

    it("does not make explore wait once the branch has been pushed", () => {
      expect(
        decideWorkerCall(
          issue({ branch: "cow/feature", branchPushed: true, sessions: [session("active")] }),
          request({ role: "explore" }),
          WORKER_CHOICES,
          NO_OWNERS,
          LIGHT_LOAD,
        ),
      ).toMatchObject({ ok: true, value: { wait: null } });
    });

    it("does not make search wait for the first push", () => {
      expect(
        decideWorkerCall(
          issue({ branch: "cow/feature", branchPushed: false, sessions: [session("active")] }),
          request({ role: "search" }),
          SEARCH_CHOICES,
          NO_OWNERS,
          LIGHT_LOAD,
        ),
      ).toMatchObject({ ok: true, value: { wait: null } });
    });

    it("waits at the limit for a non-writing role", () => {
      const atLimit: RoleLoad = { openSessions: 2, maxConcurrent: 2 };
      expect(
        decideWorkerCall(
          issue({ branch: "cow/feature", branchPushed: true }),
          request({ role: "search" }),
          SEARCH_CHOICES,
          NO_OWNERS,
          atLimit,
        ),
      ).toMatchObject({ ok: true, value: { wait: "limit" } });
    });

    it("prompts an open session of the same non-writing role", () => {
      expect(
        decideWorkerCall(
          issue({
            sessions: [session("active", { roleId: "search", model: "model-s", effort: "low" })],
          }),
          request({ role: "search" }),
          SEARCH_CHOICES,
          NO_OWNERS,
          LIGHT_LOAD,
        ),
      ).toEqual({ ok: true, value: { kind: "prompt", sessionId: SESSION } });
    });
  });
});
