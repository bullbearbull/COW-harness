import { generateText } from "ai";
import { describe, expect, it, vi } from "vitest";
import { CredentialOriginError } from "../src/models/credential-origins.js";
import { discoverModels } from "../src/models/discover.js";
import { probeLocalModels } from "../src/models/local-probe.js";
import { PLAN_ADAPTERS } from "../src/models/plans.js";
import { ModelConfig, modelCatalog } from "../src/models/providers.js";

const TEST_KEY = "synthetic-auth-fixture";
const API_ORIGIN = "https://models.example.test:8443";
const APPROVED = JSON.stringify({ ANTHROPIC_API_KEY: [API_ORIGIN] });
const legacy = ModelConfig.parse({ provider: "anthropic", model: "fixture" });

describe("credential origin binding", () => {
  it("applies the same exact origin binding to legacy inference and discovery", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
      const request = new Request(input, init);
      expect(new URL(request.url).origin).toBe(API_ORIGIN);
      expect(request.headers.get("authorization") ?? request.headers.get("x-api-key")).toMatch(
        TEST_KEY,
      );
      expect(request.redirect).toBe("error");
      if (request.method === "GET") return Response.json({ data: [{ id: "fixture" }] });
      return Response.json({
        id: "message",
        type: "message",
        model: "fixture",
        role: "assistant",
        content: [{ type: "text", text: "ok" }],
        stop_reason: "end_turn",
        stop_sequence: null,
        usage: { input_tokens: 1, output_tokens: 1 },
      });
    });
    const env = {
      ANTHROPIC_API_KEY: TEST_KEY,
      ANTHROPIC_BASE_URL: `${API_ORIGIN}/ai/v1`,
    };
    expect(() => modelCatalog({ test: legacy }, { env, fetch })).toThrow(CredentialOriginError);
    await expect(
      discoverModels("anthropic", env.ANTHROPIC_BASE_URL, { env, fetch }),
    ).rejects.toThrow(/COW_PROVIDER_KEY_ORIGINS/);
    expect(fetch).not.toHaveBeenCalled();

    const approved = { ...env, COW_PROVIDER_KEY_ORIGINS: APPROVED };
    const entry = modelCatalog({ test: legacy }, { env: approved, fetch }).test;
    if (!entry) throw new Error("Missing fixture");
    await expect(generateText({ model: entry.model, prompt: "Fixture" })).resolves.toMatchObject({
      text: "ok",
    });
    await expect(
      discoverModels("anthropic", env.ANTHROPIC_BASE_URL, { env: approved, fetch }),
    ).resolves.toEqual(["fixture"]);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it.each([
    "https://models.example.test",
    "https://models.example.test:8444",
    "http://models.example.test:8443",
    "https://models.example.test.other.test:8443",
  ])("does not widen origin approval to %s", (baseURL) => {
    const fetch = vi.fn();
    const config = ModelConfig.parse({ adapter: "anthropic", modelId: "fixture", baseURL });
    expect(() =>
      modelCatalog(
        { test: config },
        {
          env: { ANTHROPIC_API_KEY: TEST_KEY, COW_PROVIDER_KEY_ORIGINS: APPROVED },
          fetch,
        },
      ),
    ).toThrow(CredentialOriginError);
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([
    "https://LOCALHOST.",
    "https://127.0.0.1",
    "https://10.0.0.1",
    "https://169.254.0.1",
    "https://[::1]",
    "https://[::ffff:10.0.0.1]",
    "https://[fe80::1]",
    "https://[fd00::1]",
  ])(
    "rejects a known remote credential at %s even with local adapter and allowlisting",
    (origin) => {
      const fetch = vi.fn();
      const config = ModelConfig.parse({
        adapter: "ollama",
        modelId: "fixture",
        apiKeyEnv: "ANTHROPIC_API_KEY",
        baseURL: `${origin}/v1`,
      });
      expect(() =>
        modelCatalog(
          { test: config },
          {
            env: {
              ANTHROPIC_API_KEY: TEST_KEY,
              COW_PROVIDER_KEY_ORIGINS: JSON.stringify({
                ANTHROPIC_API_KEY: [new URL(origin).origin],
              }),
            },
            fetch,
          },
        ),
      ).toThrow(/dedicated local key/);
      expect(fetch).not.toHaveBeenCalled();
    },
  );

  it("accepts a dedicated local credential on its explicitly approved private HTTPS origin", async () => {
    const base = "https://192.168.1.20:8443/v1";
    const env = {
      LOCAL_TEST_KEY: TEST_KEY,
      COW_PROVIDER_KEY_ORIGINS: JSON.stringify({ LOCAL_TEST_KEY: [new URL(base).origin] }),
    };
    const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
      const request = new Request(input, init);
      expect(new URL(request.url).origin).toBe(new URL(base).origin);
      expect(request.headers.get("authorization")).toBe(`Bearer ${TEST_KEY}`);
      expect(request.redirect).toBe("error");
      return Response.json({ data: [{ id: "fixture" }] });
    });
    await expect(
      discoverModels("ollama", base, { apiKeyEnv: "LOCAL_TEST_KEY", env, fetch }),
    ).resolves.toEqual(["fixture"]);
    const rem = ModelConfig.parse({
      adapter: "openai-compatible",
      modelId: "fixture",
      apiKeyEnv: "LOCAL_TEST_KEY",
      baseURL: base,
    });
    expect(() => modelCatalog({ test: rem }, { env, fetch })).toThrow(/explicitly local adapter/);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("does not approve a different environment variable or print unsafe configuration", () => {
    const config = ModelConfig.parse({
      adapter: "openai-compatible",
      modelId: "fixture",
      apiKeyEnv: "CUSTOM_KEY",
      baseURL: `${API_ORIGIN}/v1`,
    });
    const badAllowlist = JSON.stringify({
      CUSTOM_KEY: [`https://${TEST_KEY}@models.example.test`],
    });
    for (const allowlist of [APPROVED, badAllowlist]) {
      const check = () =>
        modelCatalog(
          { test: config },
          {
            env: { CUSTOM_KEY: TEST_KEY, COW_PROVIDER_KEY_ORIGINS: allowlist },
          },
        );
      expect(check).toThrow(CredentialOriginError);
      expect(check).not.toThrow(new RegExp(TEST_KEY));
    }
  });

  it("does not allow local diagnostics to use a fixed subscription credential", async () => {
    const plan = PLAN_ADAPTERS["zai-coding-plan"];
    if (plan?.apiKeyEnv === undefined || plan.defaultBaseURL === undefined)
      throw new Error("Missing plan fixture");
    const alias = plan.apiKeyEnv.toLowerCase();
    const config = ModelConfig.parse({
      adapter: "ollama",
      modelId: "fixture",
      apiKeyEnv: alias,
      baseURL: plan.defaultBaseURL,
    });
    const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected fetch"));
    try {
      await expect(
        probeLocalModels({ test: config }, { env: { [alias]: TEST_KEY } }),
      ).resolves.toMatchObject([
        { server: { status: "key_origin", reason: "reserved_credential" } },
      ]);
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      fetch.mockRestore();
    }
  });

  it("continues local diagnostics and returns only a fixed reason for an unapproved origin", async () => {
    const blocked = ModelConfig.parse({
      adapter: "ollama",
      modelId: "fixture",
      apiKeyEnv: "LOCAL_TEST_KEY",
      baseURL: "https://unapproved.example.test/v1",
    });
    const good = ModelConfig.parse({ adapter: "ollama", modelId: "fixture" });
    const fetch = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(Response.json({ data: [{ id: "fixture" }] }));
    try {
      const result = await probeLocalModels(
        { blocked, good },
        { env: { LOCAL_TEST_KEY: TEST_KEY } },
      );
      expect(result).toMatchObject([
        {
          name: "blocked",
          server: { status: "key_origin", reason: "untrusted_origin" },
          model: { status: "not_run" },
        },
        { name: "good", model: { status: "listed" } },
      ]);
      expect(JSON.stringify(result)).not.toContain("unapproved.example.test");
      expect(JSON.stringify(result)).not.toContain(TEST_KEY);
      expect(fetch.mock.calls.map(([url]) => String(url))).toEqual([
        "http://localhost:11434/v1/models",
      ]);
    } finally {
      fetch.mockRestore();
    }
  });

  it.each([
    false,
    [false],
    [`https://${TEST_KEY}@fixture.example.test`],
    ["https://fixture.example.test/api"],
  ])("keeps invalid unused entries fail-closed without echoing values (%j)", (entry) => {
    const fetch = vi.fn();
    const config = ModelConfig.parse({ adapter: "anthropic", modelId: "fixture" });
    const env = {
      COW_PROVIDER_KEY_ORIGINS: JSON.stringify({ UNUSED_MODEL_KEY: entry }),
      UNUSED_MODEL_KEY: TEST_KEY,
    };
    const catalog = () => modelCatalog({ test: config }, { env, fetch });
    expect(catalog).toThrow(CredentialOriginError);
    expect(catalog).toThrow(/property #1.*arrays of HTTP/);
    expect(catalog).not.toThrow(/UNUSED_MODEL_KEY/);
    expect(catalog).not.toThrow(new RegExp(TEST_KEY));
    expect(catalog).not.toThrow(/fixture.example.test/);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("omits an uppercase secret-shaped property name even though it matches variable grammar", () => {
    const syntheticSecret = "SYNTHETIC_KEY_C0FFEE96837BA123";
    const env = {
      COW_PROVIDER_KEY_ORIGINS: JSON.stringify({
        VALID_KEY: [],
        [syntheticSecret]: false,
      }),
    };
    const catalog = () => modelCatalog({}, { env });
    expect(catalog).toThrow(/property #2 \(expected an array\)/);
    expect(catalog).not.toThrow(new RegExp(syntheticSecret));
  });

  it("identifies malformed variable names by entry number rather than repeating them", () => {
    const env = {
      COW_PROVIDER_KEY_ORIGINS: JSON.stringify({
        VALID_KEY: [],
        [`invalid name ${TEST_KEY}`]: [],
      }),
    };
    const catalog = () => modelCatalog({}, { env });
    expect(catalog).toThrow(/property #2 \(invalid variable name\)/);
    expect(catalog).not.toThrow(new RegExp(TEST_KEY));
  });
});
