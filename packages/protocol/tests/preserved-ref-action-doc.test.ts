import { expect, it } from "vitest";
import { GuardedAction } from "../src/index.js";

const action = {
  type: "preserved_ref.discard",
  repo: "fixture/example",
  issueId: "iss_01JF3Q8Z7K2W9M4N5P6R7S8T9V",
  ref: "refs/cow/preserved/fixture",
  sha: "a".repeat(40),
};

it("accepts the documented local discard fields with either full SHA width", () => {
  expect(GuardedAction.parse(action)).toEqual(action);
  const sha256 = { ...action, sha: "b".repeat(64) };
  expect(GuardedAction.parse(sha256)).toEqual(sha256);
});

it("rejects a non-scalar, shortened, uppercase, or non-hex SHA", () => {
  for (const sha of [[action.sha], "abc", action.sha.toUpperCase(), "g".repeat(64)]) {
    expect(GuardedAction.safeParse({ ...action, sha }).success).toBe(false);
  }
});
