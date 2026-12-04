import { describe, expect, it } from "vitest";

import {
  checkDecisionRequest,
  type DecisionOption,
  DecisionRequest,
  GuardedAction,
} from "../src/index.js";

const SHA = "0123456789abcdef0123456789abcdef01234567";

const merge = {
  type: "pr.merge" as const,
  repo: "o/n",
  pr: 12,
  headSha: SHA,
  method: "squash" as const,
};

const options: DecisionOption[] = [
  { label: "Merge", consequence: "Lands on main", executes: true },
  { label: "Wait", consequence: "Nothing changes" },
];

function card(overrides: Record<string, unknown> = {}) {
  return { question: "Merge now?", options, recommended: 0, action: merge, ...overrides };
}

describe("GuardedAction", () => {
  it("accepts the three documented actions", () => {
    const actions = [
      merge,
      { type: "branch.delete", repo: "o/n", branch: "feat/x", sha: SHA },
      { type: "message.external", channel: "email", to: ["a@b.c"], body: "hello" },
    ];
    for (const action of actions) {
      expect(GuardedAction.safeParse(action).success).toBe(true);
    }
  });

  it("accepts every merge method and rejects unknown types and bad values", () => {
    for (const method of ["squash", "merge", "rebase"]) {
      expect(GuardedAction.safeParse({ ...merge, method }).success).toBe(true);
    }
    expect(GuardedAction.safeParse({ ...merge, type: "pr.close" }).success).toBe(false);
    expect(GuardedAction.safeParse({ ...merge, method: "fast-forward" }).success).toBe(false);
    expect(GuardedAction.safeParse({ ...merge, pr: 0 }).success).toBe(false);
    expect(GuardedAction.safeParse({ ...merge, pr: 1.5 }).success).toBe(false);
    expect(GuardedAction.safeParse({ ...merge, headSha: SHA.toUpperCase() }).success).toBe(false);
    expect(GuardedAction.safeParse({ ...merge, headSha: "abc" }).success).toBe(false);
    expect(
      GuardedAction.safeParse({ type: "message.external", channel: "c", to: [], body: "b" })
        .success,
    ).toBe(false);
    expect(GuardedAction.safeParse({ ...merge, extra: 1 }).success).toBe(false);
  });
});

describe("DecisionRequest", () => {
  it("accepts a card with an executable option", () => {
    expect(DecisionRequest.safeParse(card()).success).toBe(true);
  });

  it("accepts a card without an action and no executes flag", () => {
    const plain = card({
      action: undefined,
      options: [
        { label: "A", consequence: "a" },
        { label: "B", consequence: "b" },
      ],
    });
    expect(DecisionRequest.safeParse(plain).success).toBe(true);
  });

  it("allows 2 to 4 options only", () => {
    const one = [options[0]];
    const five = [...options, options[1], options[1], options[1]];
    expect(DecisionRequest.safeParse(card({ options: one })).success).toBe(false);
    expect(DecisionRequest.safeParse(card({ options: five })).success).toBe(false);
  });

  it("requires recommended to point at an option", () => {
    expect(DecisionRequest.safeParse(card({ recommended: 2 })).success).toBe(false);
    expect(DecisionRequest.safeParse(card({ recommended: 1 })).success).toBe(true);
    expect(DecisionRequest.safeParse(card({ recommended: -1 })).success).toBe(false);
  });

  it("requires an executing option when there is an action", () => {
    const noExecutes = options.map(({ label, consequence }) => ({ label, consequence }));
    expect(DecisionRequest.safeParse(card({ options: noExecutes })).success).toBe(false);
  });

  it("rejects executing options when there is no action", () => {
    const none = card({ action: undefined });
    expect(DecisionRequest.safeParse(none).success).toBe(false);
  });

  it("rejects an empty question and unknown keys", () => {
    expect(DecisionRequest.safeParse(card({ question: "" })).success).toBe(false);
    expect(DecisionRequest.safeParse(card({ extra: true })).success).toBe(false);
  });

  it("exposes the rules as a standalone check", () => {
    expect(checkDecisionRequest({ options, recommended: 0, action: merge })).toEqual([]);
    const issues = checkDecisionRequest({ options, recommended: 5 });
    expect(issues.length).toBe(2); // recommended out of range and executes without action
    expect(issues.map((issue) => issue.path)).toEqual([["recommended"], ["options"]]);
  });
});
