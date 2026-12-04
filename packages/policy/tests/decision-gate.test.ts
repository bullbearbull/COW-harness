import type { GuardedAction } from "@cow-harness/protocol";
import { describe, expect, it } from "vitest";

import type { DecisionRecord, LiveState } from "../src/index.js";
import {
  checkDecisionAnswer,
  checkDecisionExecute,
  checkMergeMethod,
  DEFAULT_MERGE_METHODS,
  toToolError,
} from "../src/index.js";

const OLD_SHA = "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678";
const NEW_SHA = "0123456789abcdef0123456789abcdef01234567";

function card(overrides: Partial<DecisionRecord> = {}): DecisionRecord {
  return {
    id: "dec_01JF3Q8Z7K2W9M4N5P6R7S8T9V",
    options: [
      { label: "Merge", consequence: "squash", executes: true },
      { label: "Wait", consequence: "nothing" },
    ],
    action: {
      type: "pr.merge",
      repo: "org/repo",
      pr: 7,
      headSha: OLD_SHA,
      method: "squash",
    },
    closed: false,
    executed: false,
    ...overrides,
  };
}

const answered: DecisionRecord["answer"] = { chosen: 0, trust: "principal" };

describe("checkDecisionAnswer", () => {
  it("passes a principal answer on an open, unanswered card", () => {
    expect(checkDecisionAnswer(card(), { chosen: 1, trust: "principal" })).toEqual({ ok: true });
  });

  it("denies a cited answer first, even when the card is closed", () => {
    const result = checkDecisionAnswer(card({ closed: true }), { chosen: 0, trust: "cited" });
    expect(result).toMatchObject({ ok: false, rule: "P1", code: "forbidden", retryable: false });
  });

  it("denies every non-principal trust level", () => {
    for (const trust of ["cited", "relay", "external"] as const) {
      expect(checkDecisionAnswer(card(), { chosen: 0, trust })).toMatchObject({
        ok: false,
        code: "forbidden",
      });
    }
  });

  it("denies a closed card with conflict", () => {
    expect(
      checkDecisionAnswer(card({ closed: true }), { chosen: 0, trust: "principal" }),
    ).toMatchObject({ ok: false, code: "conflict", retryable: false });
  });

  it("denies a card that already has an answer with conflict", () => {
    expect(
      checkDecisionAnswer(card({ answer: answered }), { chosen: 1, trust: "principal" }),
    ).toMatchObject({ ok: false, code: "conflict" });
  });

  it("denies an out-of-range choice with invalid_input", () => {
    for (const chosen of [2, 99, -1]) {
      expect(checkDecisionAnswer(card(), { chosen, trust: "principal" })).toMatchObject({
        ok: false,
        code: "invalid_input",
      });
    }
  });
});

describe("checkMergeMethod", () => {
  const merges: GuardedAction[] = (["squash", "merge", "rebase"] as const).map((method) => ({
    type: "pr.merge",
    repo: "org/repo",
    pr: 7,
    headSha: OLD_SHA,
    method,
  }));

  it("passes a method the project allows", () => {
    expect(checkMergeMethod(merges[0] as GuardedAction, DEFAULT_MERGE_METHODS)).toEqual({
      ok: true,
    });
    expect(checkMergeMethod(merges[1] as GuardedAction, ["squash", "merge", "rebase"])).toEqual({
      ok: true,
    });
  });

  it("denies a method outside the project's list with invalid_input", () => {
    expect(checkMergeMethod(merges[1] as GuardedAction, DEFAULT_MERGE_METHODS)).toMatchObject({
      ok: false,
      rule: "P1",
      code: "invalid_input",
    });
    expect(checkMergeMethod(merges[2] as GuardedAction, DEFAULT_MERGE_METHODS)).toMatchObject({
      ok: false,
      code: "invalid_input",
    });
  });

  it("passes other actions", () => {
    expect(
      checkMergeMethod(
        { type: "branch.delete", repo: "org/repo", branch: "feature", sha: OLD_SHA },
        DEFAULT_MERGE_METHODS,
      ),
    ).toEqual({ ok: true });
  });
});

describe("checkDecisionExecute", () => {
  const live: LiveState = { type: "pr.merge", headSha: OLD_SHA };
  const mergeCard = (): DecisionRecord =>
    card({
      answer: answered,
      action: { type: "pr.merge", repo: "org/repo", pr: 7, headSha: OLD_SHA, method: "squash" },
    });

  it("passes each action type when the card and live state agree", () => {
    expect(checkDecisionExecute(mergeCard(), live, DEFAULT_MERGE_METHODS)).toEqual({
      ok: true,
      value: { type: "pr.merge", repo: "org/repo", pr: 7, headSha: OLD_SHA, method: "squash" },
    });

    const deleting = card({
      answer: answered,
      action: { type: "branch.delete", repo: "org/repo", branch: "feature", sha: OLD_SHA },
    });
    expect(
      checkDecisionExecute(
        deleting,
        { type: "branch.delete", sha: OLD_SHA },
        DEFAULT_MERGE_METHODS,
      ),
    ).toMatchObject({
      ok: true,
      value: { type: "branch.delete" },
    });

    const external = card({
      answer: answered,
      action: {
        type: "message.external",
        channel: "mail",
        to: ["someone@example.test"],
        body: "hello",
      },
    });
    expect(
      checkDecisionExecute(external, { type: "message.external" }, DEFAULT_MERGE_METHODS),
    ).toMatchObject({
      ok: true,
      value: { type: "message.external" },
    });
  });

  it("denies a merge method no longer allowed at execution time", () => {
    const rebasing = card({
      answer: answered,
      action: { type: "pr.merge", repo: "org/repo", pr: 7, headSha: OLD_SHA, method: "rebase" },
    });
    expect(checkDecisionExecute(rebasing, live, DEFAULT_MERGE_METHODS)).toMatchObject({
      ok: false,
      rule: "P1",
      code: "forbidden",
    });
    expect(checkDecisionExecute(rebasing, live, ["squash", "rebase"])).toMatchObject({
      ok: true,
    });
  });

  it("1. denies a card with no action", () => {
    expect(
      checkDecisionExecute(
        card({ answer: answered, action: undefined }),
        live,
        DEFAULT_MERGE_METHODS,
      ),
    ).toMatchObject({
      ok: false,
      code: "forbidden",
    });
  });

  it("2. denies a closed card", () => {
    expect(
      checkDecisionExecute(card({ answer: answered, closed: true }), live, DEFAULT_MERGE_METHODS),
    ).toMatchObject({
      ok: false,
      code: "forbidden",
    });
  });

  it("3. denies a card with no answer", () => {
    expect(checkDecisionExecute(card(), live, DEFAULT_MERGE_METHODS)).toMatchObject({
      ok: false,
      code: "forbidden",
    });
  });

  it("4. denies a non-principal answer", () => {
    expect(
      checkDecisionExecute(
        card({ answer: { chosen: 0, trust: "cited" } }),
        live,
        DEFAULT_MERGE_METHODS,
      ),
    ).toMatchObject({ ok: false, code: "forbidden" });
  });

  it("5. denies an option that does not execute", () => {
    expect(
      checkDecisionExecute(
        card({ answer: { chosen: 1, trust: "principal" } }),
        live,
        DEFAULT_MERGE_METHODS,
      ),
    ).toMatchObject({ ok: false, code: "forbidden" });
  });

  it("6. denies a card that already ran", () => {
    expect(
      checkDecisionExecute(card({ answer: answered, executed: true }), live, DEFAULT_MERGE_METHODS),
    ).toMatchObject({
      ok: false,
      code: "conflict",
    });
  });

  it("7. denies a live state of another type", () => {
    expect(
      checkDecisionExecute(
        card({ answer: answered }),
        { type: "message.external" },
        DEFAULT_MERGE_METHODS,
      ),
    ).toMatchObject({ ok: false, code: "invalid_input" });
  });

  it("8. denies a moved pull request head and names both short shas", () => {
    const result = checkDecisionExecute(
      card({ answer: answered }),
      { type: "pr.merge", headSha: NEW_SHA },
      DEFAULT_MERGE_METHODS,
    );
    expect(result).toMatchObject({ ok: false, code: "conflict" });
    if (result.ok) throw new Error("expected a denial");
    expect(result.message).toContain(OLD_SHA.slice(0, 12));
    expect(result.message).toContain(NEW_SHA.slice(0, 12));
  });

  it("9a. denies a branch that no longer exists", () => {
    const deleting = card({
      answer: answered,
      action: { type: "branch.delete", repo: "org/repo", branch: "feature", sha: OLD_SHA },
    });
    expect(
      checkDecisionExecute(deleting, { type: "branch.delete", sha: null }, DEFAULT_MERGE_METHODS),
    ).toMatchObject({
      ok: false,
      code: "conflict",
    });
  });

  it("9b. denies a branch head that moved", () => {
    const deleting = card({
      answer: answered,
      action: { type: "branch.delete", repo: "org/repo", branch: "feature", sha: OLD_SHA },
    });
    expect(
      checkDecisionExecute(
        deleting,
        { type: "branch.delete", sha: NEW_SHA },
        DEFAULT_MERGE_METHODS,
      ),
    ).toMatchObject({
      ok: false,
      code: "conflict",
    });
  });

  it("keeps the rule-before-state order", () => {
    // A missing action wins over a closed card, and a closed card wins over a missing answer.
    expect(
      checkDecisionExecute(card({ action: undefined, closed: true }), live, DEFAULT_MERGE_METHODS),
    ).toMatchObject({
      code: "forbidden",
    });
    expect(checkDecisionExecute(card({ closed: true }), live, DEFAULT_MERGE_METHODS)).toMatchObject(
      {
        code: "forbidden",
      },
    );
  });
});

describe("toToolError", () => {
  it("prefixes the message with the rule and keeps code and retryability", () => {
    expect(
      toToolError({
        ok: false,
        rule: "P6",
        code: "forbidden",
        message: "The text contains a secret on line 2.",
        retryable: false,
      }),
    ).toEqual({
      code: "forbidden",
      message: "P6: The text contains a secret on line 2.",
      retryable: false,
    });
  });
});
