import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { generateText, jsonSchema, Output, streamText, tool } from "ai";
import { describe, expect, it, vi } from "vitest";
import { ManualClock } from "../src/clock.js";
import { describeError, ModelConnector, type ModelRecord } from "../src/models/connector.js";
import { discoverModels } from "../src/models/discover.js";
import { checkPaygoResponse, PaygoFailure, PlanQuotaFailure } from "../src/models/paygo-errors.js";
import {
  enabledPlanPresets,
  PlanPresetDisabled,
  planDiagnosticRows,
  warnEnabledPlans,
} from "../src/models/plans.js";
import { ModelConfig, modelCatalog } from "../src/models/providers.js";

const fixtureKey = randomUUID();
const QWEN = "https://token-plan.maas.qwencloudapi.com";

const matrix = [
  [
    "zai-coding-plan",
    "zai",
    "ZAI_CODING_PLAN_API_KEY",
    "glm-5.3",
    "https://api.z.ai/api/coding/paas/v4",
    "https://api.z.ai/api/anthropic/v1",
    "max",
    undefined,
  ],
  [
    "qwen-token-plan",
    "qwencloud",
    "QWENCLOUD_TOKEN_PLAN_API_KEY",
    "qwen4-max",
    `${QWEN}/compatible-mode/v1`,
    `${QWEN}/apps/anthropic/v1`,
    "xhigh",
    "xhigh",
  ],
  [
    "stepfun-step-plan",
    "stepfun",
    "STEPFUN_PLAN_API_KEY",
    "step-5-preview",
    "https://api.stepfun.ai/step_plan/v1",
    "https://api.stepfun.ai/step_plan/v1",
    "high",
    "high",
  ],
  [
    "minimax-m-plan",
    "minimax",
    "MINIMAX_M_PLAN_API_KEY",
    "MiniMax-M4",
    "https://api.minimax.io/v1",
    "https://api.minimax.io/anthropic/v1",
    "max",
    "max",
  ],
] as const;

const allProtocols = matrix.flatMap(
  ([plan, provider, variable, modelId, chat, anthropic, chatEffort, messageEffort]) => [
    {
      adapter: plan,
      plan,
      provider,
      variable,
      modelId,
      baseURL: chat,
      messages: false,
      effort: chatEffort,
    },
    {
      adapter: `${plan}-anthropic`,
      plan,
      provider,
      variable,
      modelId,
      baseURL: anthropic,
      messages: true,
      effort: messageEffort,
    },
  ],
);
type Case = (typeof allProtocols)[number];

const QUIET = "Return a synthetic response.";
const approved = (plan: string) => ({ COW_PLAN_PRESETS_ENABLED: plan });
function planKey(provider: string): string {
  return provider === "qwencloud" ? `${["sk", "sp", fixtureKey].join("-")}` : fixtureKey;
}

function configured(test: Case, transport: typeof fetch) {
  const config = ModelConfig.parse({ adapter: test.adapter, modelId: test.modelId });
  const catalog = modelCatalog(
    { fixture: config },
    {
      fetch: transport,
      env: { ...approved(test.plan), [test.variable]: planKey(test.provider) },
    },
  );
  const entry = catalog.fixture;
  if (entry === undefined) throw new Error("Missing synthetic plan model.");
  return { entry, connector: new ModelConnector(catalog, new ManualClock("2000-01-01T00:00:00Z")) };
}

function fixtures(test: Case) {
  const provider = JSON.parse(
    readFileSync(
      new URL(`../../../fixtures/providers/${test.provider}/responses.json`, import.meta.url),
      "utf8",
    ),
  ) as Record<string, { single: unknown; text: unknown; stream: Record<string, unknown>[] }>;
  const dialect = provider[test.messages ? "anthropic" : "openai"];
  if (dialect === undefined) throw new Error("No synthetic protocol fixture.");
  return dialect;
}

async function request(input: RequestInfo | URL, init: RequestInit | undefined, test: Case) {
  const req = new Request(input, init);
  expect(req.url).toBe(test.baseURL + (test.messages ? "/messages" : "/chat/completions"));
  expect(req.redirect).toBe("error");
  expect(req.headers.get("authorization")).toBe(
    test.messages && test.provider === "qwencloud" ? null : `Bearer ${planKey(test.provider)}`,
  );
  expect(req.headers.get("x-api-key")).toBe(
    test.messages && test.provider === "qwencloud" ? planKey(test.provider) : null,
  );
  return req.json();
}

describe.each(allProtocols)("$adapter subscription wire", (test) => {
  it("uses only the fixed documented endpoint and forwards tool results by ID", async () => {
    const replies = fixtures(test);
    let sequence = 0;
    const transport: typeof fetch = async (input, init) => {
      const body = await request(input, init, test);
      expect(body.model).toBe(test.modelId);
      expect(body.tools).toHaveLength(1);
      expect(test.messages ? body.output_config?.effort : body.reasoning_effort).toBe(test.effort);
      if (sequence === 1) expect(JSON.stringify(body.messages)).toContain("call-fixture-1");
      return Response.json(sequence++ === 0 ? replies.single : replies.text);
    };
    const execute = vi.fn(() => "Result from the fake tool.");
    const { connector } = configured(test, transport);
    await connector.run({
      role: "orchestrator",
      model: "fixture",
      system: QUIET,
      prompt: QUIET,
      effort: "max",
      maxSteps: 2,
      record: () => undefined,
      tools: {
        echo: tool({
          description: "Echo a local fixture.",
          inputSchema: jsonSchema({ type: "object" }),
          execute,
        }),
      },
    });
    expect(execute).toHaveBeenCalledOnce();
    expect(sequence).toBe(2);
    expect(connector.list()).toMatchObject([{ plan: { id: test.plan } }]);
    expect(JSON.stringify(connector.list())).not.toContain(fixtureKey);
  });

  it("passes documented streaming through the SDK", async () => {
    const replies = fixtures(test);
    const { entry } = configured(test, async (input, init) => {
      const body = await request(input, init, test);
      expect(body.stream).toBe(true);
      const frames = replies.stream
        .map(
          (value) =>
            `${test.messages ? `event: ${value.type}\n` : ""}data: ${JSON.stringify(value)}\n\n`,
        )
        .join("");
      return new Response(frames + (test.messages ? "" : "data: [DONE]\n\n"), {
        headers: { "Content-Type": "text/event-stream" },
      });
    });
    expect(await streamText({ model: entry.model, prompt: QUIET, maxRetries: 0 }).text).toBe(
      "Stream works.",
    );
  });
});

describe("subscription preset boundaries", () => {
  it("lists the public curated presets and never uses undocumented or pay-as-you-go discovery", async () => {
    const transport = vi.fn<typeof fetch>();
    const rows = planDiagnosticRows();
    expect(rows).toHaveLength(8);
    for (const test of allProtocols) {
      expect(rows).toContainEqual(
        expect.objectContaining({
          preset: test.adapter,
          baseURL: test.baseURL,
          credentialEnv: test.variable,
        }),
      );
      expect(
        await discoverModels(test.adapter, undefined, { fetch: transport, env: {} }),
      ).toContain(test.modelId);
    }
    expect(transport).not.toHaveBeenCalled();
  });

  it("validates the allowlist independently of the catalog and reports only public IDs", () => {
    expect(enabledPlanPresets({})).toEqual(new Set());
    expect(enabledPlanPresets(approved("  "))).toEqual(new Set());
    for (const invalid of [
      fixtureKey,
      "__proto__",
      "zai-coding-plan-anthropic",
      "qwen-token-plan,",
    ]) {
      try {
        modelCatalog({}, { env: approved(invalid) });
        throw new Error("Expected an invalid plan ID error.");
      } catch (error) {
        expect(error).toMatchObject({
          message: expect.stringContaining("contains an unknown or empty plan ID"),
        });
        expect(String(error)).not.toContain(fixtureKey);
      }
    }
  });

  it("warns once per enabled plan, deduplicating entries across protocols", () => {
    const warn = vi.fn();
    warnEnabledPlans(
      enabledPlanPresets(approved("zai-coding-plan, zai-coding-plan ,stepfun-step-plan")),
      warn,
    );
    expect(warn).toHaveBeenCalledTimes(2);
    expect(warn.mock.calls).toMatchObject([
      [expect.stringContaining("Subscription preset zai-coding-plan")],
      [expect.stringContaining("Subscription preset stepfun-step-plan")],
    ]);
    expect(JSON.stringify(warn.mock.calls)).not.toContain(fixtureKey);
  });

  it("refuses direct access before looking up or sending a key unless authorized", async () => {
    const config = ModelConfig.parse({ adapter: "zai-coding-plan", modelId: "glm-5.4" });
    const transport = vi.fn<typeof fetch>();
    const env = {
      get ZAI_CODING_PLAN_API_KEY(): string {
        throw new Error("Blocked credential must not be read.");
      },
      ...approved("qwen-token-plan"),
    };
    const models = modelCatalog({ blocked: config }, { env, fetch: transport });
    const entry = models.blocked;
    if (entry === undefined) throw new Error("Missing fixture.");
    expect(entry.unavailableReason).toBe("plan_preset_disabled");
    await expect(
      generateText({ model: entry.model, prompt: QUIET, maxRetries: 0 }),
    ).rejects.toMatchObject({
      kind: "plan_preset_disabled",
      statusCode: 403,
      isRetryable: false,
      termsURL: "https://docs.z.ai/legal-agreement/subscription-terms",
      message: expect.stringContaining("COW_PLAN_PRESETS_ENABLED"),
    });
    const records: ModelRecord[] = [];
    const generate = vi.fn<typeof generateText>();
    await expect(
      new ModelConnector(models, new ManualClock(0)).run({
        role: "orchestrator",
        model: "blocked",
        effort: null,
        system: QUIET,
        prompt: QUIET,
        tools: {},
        maxSteps: 1,
        workerGenerate: generate,
        record: (row) => records.push(row),
      }),
    ).rejects.toBeInstanceOf(PlanPresetDisabled);
    expect(generate).not.toHaveBeenCalled();
    expect(records).toMatchObject([{ errorKind: "plan_preset_disabled", statusCode: 403 }]);
    expect(transport).not.toHaveBeenCalled();
  });

  it("rejects changing preset addresses or key names, unsupported model ids, and generic key aliasing", async () => {
    const context = {
      env: { ...approved("zai-coding-plan"), ZAI_CODING_PLAN_API_KEY: fixtureKey },
    };
    const valid = { adapter: "zai-coding-plan", modelId: "glm-5.3" };
    expect(() =>
      modelCatalog({ x: { ...valid, baseURL: "https://example.test/v1" } }, context),
    ).toThrow(/fixed API/);
    expect(() => modelCatalog({ x: { ...valid, apiKeyEnv: "ZAI_API_KEY" } }, context)).toThrow(
      /fixed API/,
    );
    expect(() => modelCatalog({ x: { ...valid, modelId: "invented-model" } }, context)).toThrow(
      /documented chat model/,
    );
    expect(() =>
      modelCatalog(
        {
          x: {
            ...valid,
            adapter: "openai-compatible",
            baseURL: "https://example.test",
            apiKeyEnv: "ZAI_CODING_PLAN_API_KEY",
          },
        },
        context,
      ),
    ).toThrow(/reserved.*custom COW_MODELS.*environment variable.*update apiKeyEnv.*recreate/);
    expect(() =>
      modelCatalog({ x: valid }, { env: { ...context.env, ZAI_API_KEY: fixtureKey } }),
    ).toThrow(/different credentials/);
    expect(() =>
      modelCatalog(
        { x: { adapter: "qwen-token-plan", modelId: "qwen4-max" } },
        {
          env: { ...approved("qwen-token-plan"), QWENCLOUD_TOKEN_PLAN_API_KEY: fixtureKey },
        },
      ),
    ).toThrow(/documented key prefix/);
    const transport = vi.fn<typeof fetch>();
    await expect(
      discoverModels(valid.adapter, undefined, { fetch: transport, apiKey: fixtureKey }),
    ).rejects.toThrow(/fixed API/);
    await expect(
      discoverModels("openai-compatible", "https://example.test", {
        fetch: transport,
        apiKeyEnv: "ZAI_CODING_PLAN_API_KEY",
      }),
    ).rejects.toThrow(/reserved/);
    expect(transport).not.toHaveBeenCalled();
  });

  it("rejects unsupported structured output and reasoning before attempting a fetch", async () => {
    const transport = vi.fn<typeof fetch>();
    const minimax = allProtocols.find(({ adapter }) => adapter === "minimax-m-plan");
    const zai = allProtocols.find(({ adapter }) => adapter === "zai-coding-plan-anthropic");
    if (minimax === undefined || zai === undefined) throw new Error("Missing fixture adapter.");
    const a = configured(minimax, transport).entry;
    const b = configured(zai, transport).entry;
    await expect(
      generateText({ model: a.model, prompt: QUIET, output: Output.json(), maxRetries: 0 }),
    ).rejects.toThrow(/structured output/);
    await expect(
      generateText({ model: b.model, prompt: QUIET, reasoning: "max", maxRetries: 0 }),
    ).rejects.toThrow(/configurable reasoning effort/);
    expect(transport).not.toHaveBeenCalled();
  });
});

describe("subscription quota errors", () => {
  it.each([
    [
      "zai",
      429,
      { error: { code: "1308", message: "Your limit will reset at 2025-02-09T15:00:00+09:00" } },
      "2025-02-09T06:00:00.000Z",
    ],
    [
      "zai",
      429,
      { error: { code: "1310", message: "Your limit will reset at 2025-02-09 15:00:00" } },
      undefined,
    ],
    ["qwencloud", 429, { error: { code: "insufficient_quota" } }, undefined],
    ["minimax", 200, { base_resp: { status_code: 2056 } }, undefined],
    ["minimax", 429, { base_resp: { status_code: 2067 } }, undefined],
  ] as const)(
    "recognizes %s plan quota evidence without exporting the response body",
    async (provider, status, body, resetAt) => {
      const failure = checkPaygoResponse(provider, Response.json(body, { status }), true);
      await expect(failure).rejects.toBeInstanceOf(PlanQuotaFailure);
      await expect(failure).rejects.toMatchObject({
        statusCode: status,
        kind: "plan_quota",
        isRetryable: false,
      });
      await expect(failure.catch((error: PlanQuotaFailure) => error.resetAt)).resolves.toBe(
        resetAt,
      );
    },
  );

  it.each([
    ["zai", 429, { error: { code: "1302" } }, "rate_limit"],
    ["qwencloud", 429, { error: { code: "Throttling.RateQuota" } }, "rate_limit"],
    ["stepfun", 402, { error: { message: "Insufficient balance" } }, "request"],
    ["minimax", 200, { base_resp: { status_code: 2062 } }, "rate_limit"],
    ["zai", 429, { error: { code: "1309" } }, "request"],
  ] as const)(
    "does not mistake %s ordinary errors for subscription quota",
    async (provider, status, body, kind) => {
      const failure = checkPaygoResponse(provider, Response.json(body, { status }), true);
      await expect(failure).rejects.toBeInstanceOf(PaygoFailure);
      await expect(failure).rejects.toMatchObject({ kind });
    },
  );

  it("preserves quota metadata through the connector without adding a retry or leaking raw error text", async () => {
    const test = allProtocols.find(({ adapter }) => adapter === "zai-coding-plan");
    if (test === undefined) throw new Error("Missing fixture adapter");
    const fetch = vi.fn<typeof globalThis.fetch>(async () =>
      Response.json(
        {
          error: {
            code: "1310",
            message: `Your limit will reset at 2025-02-09T06:00:00Z. ${fixtureKey}`,
          },
        },
        { status: 429 },
      ),
    );
    const { connector } = configured(test, fetch);
    const records: ModelRecord[] = [];
    await expect(
      connector.run({
        role: "orchestrator",
        model: "fixture",
        effort: null,
        system: QUIET,
        prompt: QUIET,
        tools: {},
        maxSteps: 1,
        record: (row) => records.push(row),
      }),
    ).rejects.toBeInstanceOf(PlanQuotaFailure);
    expect(fetch).toHaveBeenCalledOnce();
    expect(records).toMatchObject([
      { errorKind: "plan_quota", statusCode: 429, resetAt: "2025-02-09T06:00:00.000Z" },
    ]);
    expect(JSON.stringify(records)).not.toContain(fixtureKey);
    expect(describeError(new PlanQuotaFailure(429))).not.toHaveProperty("resetAt");
  });
});

it("lists subscription adapter enablement and official terms without network discovery", () => {
  const connector = new ModelConnector(
    {},
    new ManualClock(0),
    enabledPlanPresets(approved("zai-coding-plan")),
  );
  const adapters = connector.listAdapters();
  for (const id of ["zai-coding-plan", "zai-coding-plan-anthropic"]) {
    expect(adapters.find((adapter) => adapter.id === id)).toMatchObject({
      kind: "subscription_plan",
      localOrigins: [],
      credentialEnvNames: ["ZAI_CODING_PLAN_API_KEY"],
      plan: {
        id: "zai-coding-plan",
        termsURL: "https://docs.z.ai/legal-agreement/subscription-terms",
        enabled: true,
      },
    });
  }
  expect(adapters.find((adapter) => adapter.id === "minimax-m-plan")).toMatchObject({
    kind: "subscription_plan",
    plan: { id: "minimax-m-plan", enabled: false },
  });
});
