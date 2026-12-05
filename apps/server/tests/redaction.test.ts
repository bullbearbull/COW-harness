import { describe, expect, it } from "vitest";
import { turnInputSnapshot } from "../src/models/turn-input.js";
import { maskValue } from "../src/tools/redact.js";

const snapshot = (input: Record<string, unknown>) =>
  JSON.parse(turnInputSnapshot(input, (text) => text).json);

describe("shared stored and tool redaction", () => {
  it.each([
    ["authorization", "Bearer toy-auth", ["toy-auth"]],
    ["cookies", "Cookie: first=one; second=two\r\nSafe line", ["first=one", "second=two"]],
    ["data URI", "data:text/plain,synthetic-value", ["synthetic-value"]],
    [
      "transport URL",
      "https://user:pass@fixture.invalid/keep?mode=confidential#private-fragment",
      ["user:pass", "confidential", "private-fragment"],
    ],
    ["short assignment", "password: mock", ["mock"]],
    ["P6 provider key", ["ghp", "a1B2".repeat(9)].join("_"), [["ghp", "a1B2".repeat(9)].join("_")]],
  ])("masks %s on both surfaces", (_label, input, prohibited) => {
    const outputs = [snapshot({ content: input }), maskValue({ content: input })];
    expect(outputs[0]).toEqual(outputs[1]);
    for (const output of outputs) {
      for (const value of prohibited) expect(JSON.stringify(output)).not.toContain(value);
    }
  });

  it("masks suspicious field values and retains only numeric configured token limits", () => {
    const input = {
      maxOutputTokens: 2048,
      "MAX-tokens": "toy",
      PASS_WD: "toy",
      "session.id": "toy",
      apiKey: "toy",
    };
    const common = {
      maxOutputTokens: 2048,
      "MAX-tokens": "<SECRET>",
      PASS_WD: "<SECRET>",
      "session.id": "<SECRET>",
    };
    expect(snapshot(input)).toEqual(common);
    expect(maskValue(input)).toEqual({ ...common, apiKey: "<SECRET>" });
  });

  it("preserves the typed COW tool reference without treating arbitrary session values as IDs", () => {
    const reference = "ses_01JF3Q2C0RD1NAT0R00000000A";
    expect(maskValue({ sessionId: reference })).toEqual({ sessionId: reference });
    expect(maskValue({ sessionId: "toy" })).toEqual({ sessionId: "<SECRET>" });
    expect(snapshot({ sessionId: reference })).toEqual({ sessionId: "<SECRET>" });
    expect(maskValue({ sessions: [{ id: reference, cookie: "toy" }] })).toEqual({
      sessions: [{ id: reference, cookie: "<SECRET>" }],
    });
    expect(maskValue({ sessions: [{ id: "toy" }] })).toEqual({ sessions: "<SECRET>" });
    expect(maskValue("https://fixture.invalid")).toBe("https://fixture.invalid");
  });
});
