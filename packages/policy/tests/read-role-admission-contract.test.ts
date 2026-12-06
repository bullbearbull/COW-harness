import { expect, it } from "vitest";
import { decideWorkerCall, type IssueLockState, type RoleChoices } from "../src/index.js";

const sessionId = "ses_01JF3Q8Z7K2W9M4N5P6R7S8T9V";
const issue: IssueLockState = {
  issueId: "iss_01JF3Q8Z7K2W9M4N5P6R7S8T9V",
  branch: null,
  branchPushed: false,
  sessions: [{ sessionId, roleId: "explore", model: "fixture", state: "active", finalized: false }],
};
const choices: RoleChoices = {
  defaultModel: "fixture",
  fallbackModels: [],
  effort: { default: "low", allowed: ["low"] },
};

it("prompts an active read role and admits a different role without a branch", () => {
  expect(
    decideWorkerCall(issue, { caller: "orchestrator", role: "explore" }, choices, new Map(), {
      openSessions: 1,
      maxConcurrent: 1,
    }),
  ).toEqual({ ok: true, value: { kind: "prompt", sessionId } });
  expect(
    decideWorkerCall(issue, { caller: "orchestrator", role: "search" }, choices, new Map(), {
      openSessions: 0,
      maxConcurrent: 1,
    }),
  ).toEqual({
    ok: true,
    value: {
      kind: "open",
      branch: null,
      model: "fixture",
      effort: "low",
      handoff: false,
      wait: null,
    },
  });
});
