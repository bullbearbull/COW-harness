import { afterEach, describe, expect, it, vi } from "vitest";
import { turnInputSnapshot } from "../src/models/turn-input.js";
import { maskValue } from "../src/tools/redact.js";

const snapshot = (input: Record<string, unknown>) =>
  JSON.parse(turnInputSnapshot(input, (text) => text).json);

afterEach(() => vi.unstubAllEnvs());

describe("shared stored and tool redaction", () => {
  it("masks encoded and decoded MCP credentials after stripping other URL secrets", () => {
    // Simulate older configuration for diagnostics; current startup rejects slash.
    const legacy = "McpFixtureAlpha/BetaFixtureOmega";
    const encoded = encodeURIComponent(legacy);
    const mixed = "%4DcpFixtureAlpha%2fBetaFixtureOmega";
    vi.stubEnv("COW_MCP_READ_TOKEN", legacy);
    for (const representation of [legacy, encoded, mixed]) {
      const input = `https://fixture.invalid/keep/${representation}/tail?access_token=otherSecret#hidden`;
      const result = { content: "https://fixture.invalid/keep/%3CSECRET%3E/tail" };
      expect(maskValue({ content: input })).toEqual(result);
      expect(snapshot({ content: input })).toEqual(result);
      expect(maskValue({ content: `request target /keep/${representation}/tail` })).toEqual({
        content: "request target /keep/<SECRET>/tail",
      });
    }
    const current = "McpFixture_Alpha.Beta-Omega~end";
    vi.stubEnv("COW_MCP_READ_TOKEN", current);
    const result = maskValue({ content: `https://fixture.invalid/${current}?secret=otherSecret` });
    expect(result).toEqual({ content: "https://fixture.invalid/%3CSECRET%3E" });
  });

  it("removes mixed-case scoped tokens from serialized URL hosts on both surfaces", () => {
    const token = "McPFixtureHostAlphaMixedCase";
    vi.stubEnv("COW_MCP_READ_TOKEN", token);
    for (const host of [token, token.toLowerCase(), token.toUpperCase()]) {
      const input = { content: `https://${host}.fixture.invalid/keep?access_token=otherSecret` };
      const expected = { content: "https://<SECRET>.fixture.invalid/keep" };
      expect(maskValue(input)).toEqual(expected);
      expect(snapshot(input)).toEqual(expected);
    }
  });

  it("masks whole inline bearer credentials before replacing a standalone scoped token", () => {
    const token = "McPFixtureInlineTokenNotReal";
    vi.stubEnv("COW_MCP_READ_TOKEN", token);
    vi.stubEnv("COW_MCP", "0");
    const input = { content: `Error: Authorization: Bearer prefix-${token}-suffix` };
    const bare = { content: `Error: credential ${token} was withheld.` };
    for (const redact of [maskValue, snapshot]) {
      expect(redact(input)).toEqual({ content: "Error: <SECRET>" });
      expect(redact(bare)).toEqual({ content: "Error: credential <SECRET> was withheld." });
    }
  });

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
