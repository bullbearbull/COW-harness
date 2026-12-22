import { describe, expect, it } from "vitest";
import { reviewDisplayText } from "../src/api/merge-review.js";

describe("installation token display masking", () => {
  const prefix = ["ghs", "1234567", ""].join("_");
  const token =
    prefix + [["eyJ", "H".repeat(29)].join(""), "p".repeat(134), "s".repeat(340)].join(".");
  const oldToken = ["ghp", "a1B2".repeat(9)].join("_");
  it.each(
    ["x", "9", "_", "-", "prefix_", oldToken].flatMap((before) =>
      ["", "_", ".", "/"].map((after) => [before, after] as const),
    ),
  )("masks the whole adjacent installation token (%j … %j)", (before, after) => {
    const masked = reviewDisplayText(before + token + after, "");
    expect(masked).toBe(
      (before === oldToken ? "<SECRET>" : before) + "<SECRET>" + (after === "_" ? "" : after),
    );
  });

  it("masks the whole installation token after an OpenAI-shaped key", () => {
    const adjacent = ["sk", "a".repeat(21)].join("-");
    expect(reviewDisplayText(adjacent + token, "")).toBe("<SECRET><SECRET>");
  });

  it.each([
    ["", "", "<SECRET>"],
    ["a token ", " in a sentence", "a token <SECRET> in a sentence"],
    ["the trailing token ", "", "the trailing token <SECRET>"],
    ["before ", ", next", "before <SECRET>, next"],
    ["https://x-access-token:", "@example.test/repo", "https://<SECRET>@example.test/repo"],
    ["token=", "", "token=<SECRET>"],
    ["Authorization: Bearer ", "", "Authorization: <SECRET>"],
    ["+", "", "+<SECRET>"],
  ])("masks the app token in %j ... %j", (before, after, expected) => {
    expect(reviewDisplayText(before + token + after, "")).toBe(expected);
  });

  it.each(["ghp", "gho", "ghu", "ghs", "ghr"])("still masks %s", (kind) => {
    expect(reviewDisplayText([kind, "a1B2".repeat(9)].join("_"), "")).toBe("<SECRET>");
  });

  it.each(["example", "eyJabcdefghijk"])("passes a short lookalike %s through", (suffix) => {
    const input = ["ghs", "123", suffix].join("_");
    expect(reviewDisplayText(input, "")).toBe(input);
  });
});
