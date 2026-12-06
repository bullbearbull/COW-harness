import { afterEach, describe, expect, it, vi } from "vitest";
import { ManualClock } from "../src/clock.js";
import { ModelConnector } from "../src/models/connector.js";
import { modelCatalog } from "../src/models/providers.js";
import { turnInputSnapshot } from "../src/models/turn-input.js";
import { exactCredentialMask } from "../src/redaction.js";
import { maskToolInput, maskValue } from "../src/tools/redact.js";
import { scriptedModel } from "./helpers.js";

const snapshot = (input: Record<string, unknown>) => JSON.parse(turnInputSnapshot(input).json);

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

  it("masks every repeated hostname label found by both credential detectors", () => {
    const token = `AKIA${"Q".repeat(16)}`;
    const labels = Array.from({ length: 512 }, (_, i) => (i % 2 ? token.toLowerCase() : token));
    const input = `https://${labels.join(".")}.fixture.invalid/keep?metadata=removed`;
    const expected = `https://${Array(512).fill("<SECRET>").join(".")}.fixture.invalid/keep`;
    const mask = exactCredentialMask(token);
    expect(maskValue(input, mask)).toBe(expected);
    expect(JSON.parse(turnInputSnapshot({ content: input }, mask).json)).toEqual({
      content: expected,
    });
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

  it("masks the entire configured token when inline assignment overlaps only its tail", () => {
    vi.stubEnv("COW_MCP_READ_TOKEN", "mcp-fixture-alpha-password");
    const input = { content: "Error: mcp-fixture-alpha-password=x; next" };
    for (const redact of [maskValue, snapshot])
      expect(redact(input)).toEqual({ content: "Error: <SECRET>; next" });
  });

  it("masks the full configured provider credential when an inline assignment overlaps its tail", () => {
    const credential = "owner-fixture-password";
    const mask = exactCredentialMask(credential);
    const input = { detail: `detail ${credential}=x remains` };
    const expected = { detail: "detail <SECRET> remains" };
    expect(maskValue(input, mask)).toEqual(expected);
    expect(JSON.parse(turnInputSnapshot(input, mask).json)).toEqual(expected);
  });

  it("unions the configured token with an overlapping synthetic provider key", () => {
    const provider = ["ghp", "a1B2".repeat(12)].join("_");
    const prefix = "fixture-cow-prefix-";
    vi.stubEnv("COW_MCP_READ_TOKEN", prefix + provider.slice(0, 15));
    const input = { content: `Error: ${prefix}${provider} remained` };
    const expected = { content: "Error: <SECRET> remained" };
    expect(maskValue(input)).toEqual(expected);
    expect(snapshot(input)).toEqual(expected);

    const providerMask = exactCredentialMask(provider);
    expect(JSON.parse(turnInputSnapshot(input, providerMask).json)).toEqual(expected);
  });

  it("unions decoded URL segment credentials with overlapping configured tokens", () => {
    const provider = ["ghp", "a1B2".repeat(12)].join("_");
    const prefix = "fixture-cow-prefix-";
    vi.stubEnv("COW_MCP_READ_TOKEN", prefix + provider.slice(0, 15));
    const mixed = `${prefix}%67hp${provider.slice(3)}`;
    const input = { content: `https://fixture.invalid/keep/${mixed}/tail?hidden=value#hidden` };
    const expected = { content: "https://fixture.invalid/keep/%3CSECRET%3E/tail" };
    for (const redact of [maskValue, snapshot]) expect(redact(input)).toEqual(expected);
  });

  it("unions a legacy cross-slash token with a provider key on the original URL path", () => {
    const provider = ["ghp", "a1B2".repeat(12)].join("_");
    const extension = "fixture-mcp-token-tail";
    vi.stubEnv("COW_MCP_READ_TOKEN", `${provider.slice(-12)}/${extension}`);
    for (const slash of ["/", "%2f"]) {
      const input = {
        content: `https://fixture.invalid/keep/${provider}${slash}${extension}/tail`,
      };
      const expected = { content: "https://fixture.invalid/keep/%3CSECRET%3E/tail" };
      for (const redact of [maskValue, snapshot]) expect(redact(input)).toEqual(expected);
    }
  });

  it("does not merge touching but non-overlapping findings", () => {
    const token = "fixture-mcp-token-ending.";
    const provider = ["ghp", "a1B2".repeat(12)].join("_");
    vi.stubEnv("COW_MCP_READ_TOKEN", token);
    const input = { content: `Error: ${token}${provider}` };
    for (const redact of [maskValue, snapshot])
      expect(redact(input)).toEqual({ content: "Error: <SECRET><SECRET>" });
  });

  it.each([false, true])(
    "protects the full configured provider key on tool and snapshot surfaces (MCP enabled: %s)",
    async (mcpEnabled) => {
      vi.stubEnv("COW_MCP", mcpEnabled ? "1" : "0");
      vi.stubEnv("COW_MCP_READ_TOKEN", mcpEnabled ? "fixture-cow-mcp-read-token" : undefined);
      const provider = `${["ghp", "a".repeat(36)].join("_")}-tail-owner-fixture-secret`;
      const modelName = "provider-fixture";
      const entry = modelCatalog(
        { [modelName]: { provider: "anthropic", model: "fixture" } },
        { env: { ANTHROPIC_API_KEY: provider } },
      )[modelName];
      if (entry?.maskCredential === undefined) throw new Error("Missing fixture mask.");
      const mask = entry.maskCredential;
      const mixed = `%67${provider.slice(1).replaceAll("-", "%2D")}`;
      const input = {
        note: `detail ${provider} remains`,
        locations: [
          `https://fixture.invalid/keep/${provider}/tail?inside=hidden`,
          `https://fixture.invalid/keep/${mixed}/tail?inside=hidden`,
        ],
      };
      const expected = {
        note: "detail <SECRET> remains",
        locations: Array(2).fill("https://fixture.invalid/keep/%3CSECRET%3E/tail"),
      };
      expect(maskValue(input, mask)).toEqual(expected);
      expect(maskToolInput(input, mask)).toEqual(expected);
      expect(JSON.parse(turnInputSnapshot(input, mask).json)).toEqual(expected);

      const connector = new ModelConnector(
        { [modelName]: { ...entry, model: scriptedModel([{ text: "Fixture reply" }]).model } },
        new ManualClock(0),
      );
      const captured: string[] = [];
      await connector.run({
        role: "coordinator",
        model: modelName,
        effort: null,
        system: input.note,
        prompt: input.locations.join("\n"),
        tools: {},
        maxSteps: 1,
        captureInput: true,
        record: (_record, snapshot) => {
          if (snapshot !== undefined) captured.push(snapshot.json);
        },
      });
      expect(captured).toHaveLength(1);
      expect(captured[0]).toContain(expected.note);
      expect(captured[0]).toContain(expected.locations[0]);
      expect(captured[0]).not.toContain("owner-fixture-secret");
    },
  );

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
