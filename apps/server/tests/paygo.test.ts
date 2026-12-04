import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { generateText, jsonSchema, Output, streamText, tool } from "ai";
import { describe, expect, it, vi } from "vitest";
import { ManualClock } from "../src/clock.js";
import { describeError, ModelConnector, type ModelRecord } from "../src/models/connector.js";
import { discoverModels } from "../src/models/discover.js";
import type { PaygoProvider } from "../src/models/paygo.js";
import { checkPaygoResponse, PaygoFailure } from "../src/models/paygo-errors.js";
import { ModelConfig, modelCatalog, providerCredentialStatus } from "../src/models/providers.js";

const credential = randomUUID();
const schema = jsonSchema<{ answer: number }>({
  type: "object",
  properties: { answer: { type: "number" } },
  required: ["answer"],
  additionalProperties: false,
});
const SANDBOX = "Test the model transport.";
const META = {
  zai: { key: "ZAI_API_KEY", modelId: "glm-5.3" },
  minimax: { key: "MINIMAX_API_KEY", modelId: "MiniMax-M4" },
  stepfun: { key: "STEPFUN_API_KEY", modelId: "step-5-preview" },
  qwencloud: { key: "QWENCLOUD_API_KEY", modelId: "qwen4-max" },
} as const;
const QWEN = "https://ap-southeast-1.maas.qwencloudapi.com";

interface Case {
  provider: PaygoProvider;
  messages: boolean;
  url: string;
  effort: string | undefined;
  mode: "object" | "schema" | "none";
  usage: { inputTokens: number; cacheReadTokens: number; cacheWriteTokens: number | null };
}
const OPENAI_USAGE = { inputTokens: 12, cacheReadTokens: 5, cacheWriteTokens: null };
const ANTHROPIC_CACHED = { inputTokens: 15, cacheReadTokens: 5, cacheWriteTokens: 3 };
const ANTHROPIC_STANDARD = { inputTokens: 12, cacheReadTokens: 0, cacheWriteTokens: 0 };
const CASES: Case[] = [
  {
    provider: "zai",
    messages: false,
    url: "https://api.z.ai/api/paas/v4/chat/completions",
    effort: "max",
    mode: "object",
    usage: OPENAI_USAGE,
  },
  {
    provider: "zai",
    messages: true,
    url: "https://api.z.ai/api/anthropic/v1/messages",
    effort: undefined,
    mode: "none",
    usage: ANTHROPIC_STANDARD,
  },
  {
    provider: "minimax",
    messages: false,
    url: "https://api.minimax.io/v1/chat/completions",
    effort: "max",
    mode: "none",
    usage: OPENAI_USAGE,
  },
  {
    provider: "minimax",
    messages: true,
    url: "https://api.minimax.io/anthropic/v1/messages",
    effort: "max",
    mode: "none",
    usage: ANTHROPIC_CACHED,
  },
  {
    provider: "stepfun",
    messages: false,
    url: "https://api.stepfun.ai/v1/chat/completions",
    effort: "high",
    mode: "schema",
    usage: OPENAI_USAGE,
  },
  {
    provider: "stepfun",
    messages: true,
    url: "https://api.stepfun.ai/v1/messages",
    effort: "high",
    mode: "none",
    usage: ANTHROPIC_STANDARD,
  },
  {
    provider: "qwencloud",
    messages: false,
    url: `${QWEN}/compatible-mode/v1/chat/completions`,
    effort: "xhigh",
    mode: "schema",
    usage: OPENAI_USAGE,
  },
  {
    provider: "qwencloud",
    messages: true,
    url: `${QWEN}/apps/anthropic/v1/messages`,
    effort: "xhigh",
    mode: "schema",
    usage: ANTHROPIC_CACHED,
  },
];
type FixtureDialect = {
  single: unknown;
  multiple: unknown;
  text: unknown;
  json: unknown;
  stream: Record<string, unknown>[];
};
interface Fixtures {
  openai: FixtureDialect;
  anthropic: FixtureDialect;
  errors: Record<string, { status: number; body: unknown }>;
  models?: unknown;
  messageModels?: unknown[];
}
function fixtures(provider: PaygoProvider): Fixtures {
  return JSON.parse(
    readFileSync(
      new URL(`../../../fixtures/providers/${provider}/responses.json`, import.meta.url),
      "utf8",
    ),
  );
}

function build(testCase: Case, fetch: typeof globalThis.fetch, modelId?: string, effort?: boolean) {
  const { provider, messages } = testCase;
  const id = messages ? `${provider}-anthropic` : provider;
  const { key, modelId: defaultId } = META[provider];
  const config = ModelConfig.parse({
    adapter: id,
    modelId: modelId ?? defaultId,
    ...(effort === undefined ? {} : { effort }),
  });
  const models = modelCatalog({ fixture: config }, { env: { [key]: credential }, fetch });
  const entry = models.fixture;
  if (!entry) throw new Error("Missing fixture model.");
  return { entry, connector: new ModelConnector(models, new ManualClock("2000-01-01T00:00:00Z")) };
}

async function protocolRequest(
  input: RequestInfo | URL,
  init: RequestInit | undefined,
  entry: Case,
) {
  const request = new Request(input, init);
  expect(request.url).toBe(entry.url);
  expect(request.method).toBe("POST");
  expect(request.redirect).toBe("error");
  if (entry.messages && entry.provider === "qwencloud") {
    expect(request.headers.get("x-api-key")).toBe(credential);
    expect(request.headers.has("Authorization")).toBe(false);
  } else {
    expect(request.headers.get("Authorization")).toBe(`Bearer ${credential}`);
    expect(request.headers.has("x-api-key")).toBe(false);
  }
  const data = (await request.json()) as {
    model: string;
    messages: Record<string, unknown>[];
    reasoning_effort?: string;
    reasoning_split?: boolean;
    reasoning_format?: string;
    thinking?: unknown;
    response_format?: unknown;
    output_config?: { effort?: string; format?: unknown };
    stream?: boolean;
    stream_options?: unknown;
  };
  return data;
}

function syntheticStream(events: Record<string, unknown>[], messages: boolean): Response {
  const text =
    events
      .map(
        (value) => `${messages ? `event: ${value.type}\n` : ""}data: ${JSON.stringify(value)}\n\n`,
      )
      .join("") + (messages ? "" : "data: [DONE]\n\n");
  // Arbitrary transport boundaries, not just one complete provider event per chunk.
  const bytes = new TextEncoder().encode(text);
  const body = new ReadableStream({
    start(controller) {
      for (let i = 0; i < bytes.length; i += 53) controller.enqueue(bytes.slice(i, i + 53));
      controller.close();
    },
  });
  return new Response(body, { headers: { "content-type": "text/event-stream" } });
}

describe.each(CASES)("$provider messages=$messages", (testCase) => {
  const { provider, messages, effort, mode, usage } = testCase;
  const replies = fixtures(provider)[messages ? "anthropic" : "openai"];

  it("executes one then multiple tool calls and sends the right results back", async () => {
    const phases = [replies.single, replies.multiple, replies.text];
    let index = 0;
    const { connector } = build(testCase, async (input, init) => {
      const body = await protocolRequest(input, init, testCase);
      expect(body.model).toBe(META[provider].modelId);
      expect(messages ? body.output_config?.effort : body.reasoning_effort).toBe(effort);
      expect(body.response_format).toBeUndefined();
      if (messages && provider === "minimax") expect(body.thinking).toEqual({ type: "adaptive" });
      else expect(body.thinking).toBeUndefined();
      expect(body.reasoning_format).toBe(
        !messages && provider === "stepfun" ? "deepseek-style" : undefined,
      );
      expect(body.reasoning_split).toBe(!messages && provider === "minimax" ? true : undefined);
      const toolResults = messages
        ? body.messages
            .flatMap((message) => (Array.isArray(message.content) ? message.content : []))
            .filter((part) => part.type === "tool_result")
            .map((part) => [part.tool_use_id, part.content])
        : body.messages
            .filter((message) => message.role === "tool")
            .map((message) => [message.tool_call_id, message.content]);
      expect(toolResults.map(([id]) => id)).toEqual(
        [[], ["call-fixture-1"], ["call-fixture-1", "call-fixture-2", "call-fixture-3"]][index],
      );
      toolResults.forEach(([, result], i) => {
        expect(JSON.stringify(result)).toContain(`echo-${i + 1}`);
      });
      if (!messages && index > 0)
        expect(body.messages).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              role: "assistant",
              reasoning_content: "I should ask the tool.",
            }),
          ]),
        );
      const reply = phases[index++];
      if (reply === undefined) throw new Error("Unexpected request.");
      return Response.json(reply);
    });
    const execute = vi.fn(({ value }: { value: number }) => `echo-${value}`);
    const records: ModelRecord[] = [];
    await connector.run({
      role: "orchestrator",
      model: "fixture",
      system: SANDBOX,
      prompt: SANDBOX,
      effort: "max",
      tools: {
        echo: tool({
          description: "Echo the generated number.",
          inputSchema: jsonSchema<{ value: number }>({
            type: "object",
            properties: { value: { type: "number" } },
            required: ["value"],
          }),
          execute,
        }),
      },
      maxSteps: 3,
      record: (record) => records.push(record),
    });
    expect(index).toBe(3);
    expect(connector.list()).toMatchObject([{ effort: effort !== undefined, local: false }]);
    expect(execute.mock.calls.map(([arg]) => arg.value).sort()).toEqual([1, 2, 3]);
    expect(records).toMatchObject([
      { finishReason: "tool-calls", toolCallIds: ["call-fixture-1"], ...usage },
      { finishReason: "tool-calls", toolCallIds: ["call-fixture-2", "call-fixture-3"], ...usage },
      { finishReason: "stop", text: "Tools completed.", ...usage },
    ]);
  });

  it("streams text and parses final usage from synthetic SSE", async () => {
    const { entry } = build(testCase, async (input, init) => {
      const body = await protocolRequest(input, init, testCase);
      expect(body.stream).toBe(true);
      expect(body.stream_options).toEqual(
        !messages && (provider === "minimax" || provider === "qwencloud")
          ? { include_usage: true }
          : undefined,
      );
      return syntheticStream(replies.stream, messages);
    });
    const result = streamText({ model: entry.model, prompt: SANDBOX, maxRetries: 0 });
    expect(await result.text).toBe("Stream works.");
    const used = await result.usage;
    expect(used.inputTokens).toBe(usage.inputTokens);
    expect(used.inputTokenDetails.cacheReadTokens).toBe(usage.cacheReadTokens);
    expect(used.outputTokens).toBe(4);
  });

  it("honors only its documented JSON format without sending fallback tool definitions", async () => {
    let requested = 0;
    const { entry } = build(testCase, async (input, init) => {
      requested += 1;
      const body = await protocolRequest(input, init, testCase);
      if (messages)
        expect(body.output_config?.format).toMatchObject({
          type: "json_schema",
          schema: { type: "object" },
        });
      else if (mode === "schema")
        expect(body.response_format).toMatchObject({
          type: "json_schema",
          json_schema: { strict: true, schema: { type: "object" } },
        });
      else expect(body.response_format).toEqual({ type: "json_object" });
      expect(body).not.toHaveProperty("tools");
      return Response.json(replies.json);
    });
    const request = generateText({
      model: entry.model,
      prompt: SANDBOX,
      maxRetries: 0,
      output: mode === "object" ? Output.json() : Output.object({ schema }),
    });
    if (mode === "none") {
      await expect(request).rejects.toThrow("structured output");
      expect(requested).toBe(0);
    } else {
      expect((await request).output).toEqual({ answer: 42 });
      expect(requested).toBe(1);
    }
  });
});

describe("JSON object fallback", () => {
  it.each(["object", "json"] as const)(
    "keeps the intended instruction for Output.%s",
    async (mode) => {
      const testCase = CASES.find(({ provider, messages }) => provider === "zai" && !messages);
      if (testCase === undefined) throw new Error("Missing Z.AI Chat preset.");
      const { entry } = build(testCase, async (input, init) => {
        const body = await protocolRequest(input, init, testCase);
        expect(body.response_format).toEqual({ type: "json_object" });
        const system = body.messages.find(({ role }) => role === "system")?.content;
        if (mode === "object") expect(system).toContain(JSON.stringify(await schema.jsonSchema));
        else expect(system).toBe("Return a JSON object.");
        return Response.json(fixtures("zai").openai.json);
      });

      const { output } = await generateText({
        model: entry.model,
        prompt: SANDBOX,
        maxRetries: 0,
        output: mode === "object" ? Output.object({ schema }) : Output.json(),
      });
      expect(output).toEqual({ answer: 42 });
    },
  );
});

describe("PAYGO controls and model discovery", () => {
  it.each(
    CASES.flatMap((testCase) => [
      { ...testCase, explicitKey: false },
      { ...testCase, explicitKey: true },
    ]),
  )(
    "keeps $provider messages=$messages unavailable without its default or explicit key (explicit=$explicitKey)",
    async ({ provider, messages, explicitKey }) => {
      const fetch = vi.fn<typeof globalThis.fetch>();
      const adapter = messages ? `${provider}-anthropic` : provider;
      const keyName = META[provider].key;
      const config = ModelConfig.parse({
        adapter,
        modelId: META[provider].modelId,
        ...(explicitKey ? { apiKeyEnv: keyName } : {}),
      });
      const env = { [keyName]: explicitKey ? "  " : undefined, UNRELATED_KEY: credential };
      const models = modelCatalog({ fixture: config }, { env, fetch });
      expect(providerCredentialStatus({ fixture: config }, env)).toEqual([
        { envName: keyName, present: false },
      ]);
      const connector = new ModelConnector(models, new ManualClock(0));
      const records: ModelRecord[] = [];
      expect(connector.list()).toMatchObject([
        { name: "fixture", adapter, available: false, unavailableReason: "missing_api_key" },
      ]);
      expect(connector.isAvailable("fixture")).toBe(false);
      const model = models.fixture?.model;
      if (model === undefined) throw new Error("Missing model fixture.");
      const missing = "The model provider key is not configured.";
      await expect(
        connector.run({
          role: "orchestrator",
          model: "fixture",
          effort: "medium",
          system: "Test.",
          prompt: SANDBOX,
          tools: {},
          maxSteps: 1,
          record: (record) => records.push(record),
        }),
      ).rejects.toThrow(missing);
      expect(records).toMatchObject([
        { errorKind: "auth", error: expect.stringContaining(missing) },
      ]);
      await expect(generateText({ model, prompt: SANDBOX, maxRetries: 0 })).rejects.toThrow(
        missing,
      );
      const onError = vi.fn();
      await expect(
        streamText({ model, prompt: SANDBOX, maxRetries: 0, onError }).text,
      ).rejects.toThrow("No output generated");
      expect(onError).toHaveBeenCalledWith(
        expect.objectContaining({
          error: expect.objectContaining({ message: expect.stringContaining(missing) }),
        }),
      );
      await expect(
        discoverModels(adapter, undefined, {
          env,
          fetch,
          ...(explicitKey ? { apiKeyEnv: keyName } : {}),
        }),
      ).rejects.toThrow(
        ["minimax", "minimax-anthropic", "stepfun"].includes(adapter)
          ? missing
          : "no documented model list",
      );
      expect(fetch).not.toHaveBeenCalled();
      const publicRecords = JSON.stringify({ catalog: connector.list(), records });
      expect(publicRecords).not.toContain(credential);
      expect(publicRecords).not.toContain(credential.slice(0, 8));
    },
  );

  it("does not let named models redirect their key or select a different key variable", async () => {
    const fetch = vi.fn();
    for (const override of [{ baseURL: "https://example.test" }, { apiKeyEnv: "OTHER_ENV_KEY" }]) {
      const config = ModelConfig.parse({ adapter: "zai", modelId: "example", ...override });
      expect(() => modelCatalog({ fixture: config }, { fetch })).toThrow("fixed API address");
    }
    await expect(
      discoverModels("minimax", undefined, { apiKey: credential, fetch }),
    ).rejects.toThrow("fixed API address");
    await expect(discoverModels("minimax", "https://example.test", { fetch })).rejects.toThrow(
      "fixed API address",
    );
    await expect(
      discoverModels("minimax", undefined, {
        apiKeyEnv: "COW_OWNER_TOKEN",
        fetch,
        env: { COW_OWNER_TOKEN: credential },
      }),
    ).rejects.toThrow("fixed API address");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("omits effort for unlisted model IDs even when requested and lets a caller disable supported effort", async () => {
    const testCase = CASES[4];
    if (!testCase) throw new Error("Missing StepFun test.");
    for (const [modelId, flag] of [
      ["new-model", true],
      ["step-5-preview", false],
    ] as const) {
      const { entry } = build(
        testCase,
        async (input, init) => {
          const body = await protocolRequest(input, init, testCase);
          expect(body.model).toBe(modelId);
          expect(body.reasoning_effort).toBeUndefined();
          return Response.json(fixtures("stepfun").openai.text);
        },
        modelId,
        flag,
      );
      expect(entry.effort).toBe(false);
      await generateText({ model: entry.model, prompt: SANDBOX, reasoning: "max", maxRetries: 0 });
    }
  });

  it.each([
    ["zai", "glm-5.3", "medium", "high"],
    ["stepfun", "step-3.5-flash-2603", "medium", "high"],
    ["stepfun", "step-5", "max", "max"],
    ["qwencloud", "qwen3.8-max", "high", "xhigh"],
  ] as const)("maps %s model %s effort %s to %s", async (provider, id, effort, wire) => {
    const testCase = CASES.find((item) => item.provider === provider && !item.messages);
    if (!testCase) throw new Error("Missing provider preset.");
    const { entry } = build(
      testCase,
      async (input, init) => {
        const body = await protocolRequest(input, init, testCase);
        expect(body.reasoning_effort).toBe(wire);
        return Response.json(fixtures(provider).openai.text);
      },
      id,
    );
    await generateText({ model: entry.model, prompt: SANDBOX, reasoning: effort, maxRetries: 0 });
  });

  it.each([
    ["minimax", "https://api.minimax.io/v1/models"],
    ["stepfun", "https://api.stepfun.ai/v1/models"],
  ] as const)("lists only documented OpenAI model endpoints (%s)", async (provider, url) => {
    await expect(
      discoverModels(provider, undefined, {
        env: { [META[provider].key]: credential },
        fetch: async (input, init) => {
          const request = new Request(input, init);
          expect(request.method).toBe("GET");
          expect(request.url).toBe(url);
          expect(request.redirect).toBe("error");
          expect(request.headers.get("Authorization")).toBe(`Bearer ${credential}`);
          return Response.json(fixtures(provider).models);
        },
      }),
    ).resolves.toEqual([META[provider].modelId]);
  });

  it("follows only the documented MiniMax Messages cursor and x-api-key auth", async () => {
    let page = 0;
    const replies = fixtures("minimax").messageModels ?? [];
    await expect(
      discoverModels("minimax-anthropic", undefined, {
        env: { MINIMAX_API_KEY: credential },
        fetch: async (input, init) => {
          const request = new Request(input, init);
          const url = new URL(request.url);
          expect(url.origin + url.pathname).toBe("https://api.minimax.io/anthropic/v1/models");
          expect(url.searchParams.get("after_id")).toBe(page === 1 ? "MiniMax-M4" : null);
          expect(request.headers.get("x-api-key")).toBe(credential);
          expect(request.headers.has("Authorization")).toBe(false);
          return Response.json(replies[page++]);
        },
      }),
    ).resolves.toEqual(["MiniMax-M4", "MiniMax-M3"]);
    expect(page).toBe(2);
  });

  it.each([
    ["minimax", 401, 1004, "auth", "The provider rejected the API key or its permissions."],
    ["minimax", 200, 1008, "request", "The provider reports insufficient balance or credits."],
    ["stepfun", 429, 0, "rate_limit", "The provider is rate-limiting requests or tokens."],
  ] as const)(
    "preserves sanitized %s model list failure (HTTP %s)",
    async (provider, status, code, kind, message) => {
      const error = await discoverModels(provider, undefined, {
        env: { [META[provider].key]: credential },
        fetch: async () =>
          Response.json(
            {
              base_resp: { status_code: code, status_msg: credential },
            },
            { status },
          ),
      }).catch((error: unknown) => error);
      expect(error).toBeInstanceOf(PaygoFailure);
      expect(error).toMatchObject({ statusCode: status, kind, message });
      expect(JSON.stringify(error)).not.toContain(credential);
    },
  );

  it("still masks model list errors the classifier does not recognize", async () => {
    const err = await discoverModels("minimax", undefined, {
      env: { MINIMAX_API_KEY: credential },
      fetch: async () => Response.json({ error: { message: credential } }, { status: 400 }),
    }).catch((error: unknown) => error);
    expect(err).not.toBeInstanceOf(PaygoFailure);
    expect(err).toMatchObject({
      error: { code: "upstream", message: "Could not list models at api.minimax.io." },
    });
    expect(JSON.stringify(err)).not.toContain(credential);
  });

  it.each(["zai", "zai-anthropic", "stepfun-anthropic", "qwencloud", "qwencloud-anthropic"])(
    "does not probe undocumented model paths for %s",
    async (id) => {
      const fetch = vi.fn();
      await expect(discoverModels(id, undefined, { fetch })).rejects.toThrow(
        "no documented model list",
      );
      expect(fetch).not.toHaveBeenCalled();
    },
  );
});

describe("bounded PAYGO error inspection", () => {
  it("leaves an oversized streamed response readable without draining it for classification", async () => {
    const encoder = new TextEncoder();
    const padding = "x".repeat(8192);
    const count = 128;
    let pulls = 0;
    const response = new Response(
      new ReadableStream<Uint8Array>({
        pull(controller) {
          const next = pulls++;
          if (next === 0) controller.enqueue(encoder.encode('{"padding":"'));
          else if (next <= count) controller.enqueue(encoder.encode(padding));
          else {
            controller.enqueue(encoder.encode('","base_resp":{"status_code":1008}}'));
            controller.close();
          }
        },
      }),
      { headers: { "Content-Type": "application/json" } },
    );

    await expect(checkPaygoResponse("minimax", response)).resolves.toBe(response);
    expect(pulls).toBeLessThan(count);
    expect(response.bodyUsed).toBe(false);
    expect(await response.json()).toEqual({
      padding: padding.repeat(count),
      base_resp: { status_code: 1008 },
    });
  });

  it("does not even clone a response whose declared byte length exceeds the inspection cap", async () => {
    const body = JSON.stringify({
      base_resp: { status_code: 1008 },
      padding: "x".repeat(1024 * 1024),
    });
    const response = new Response(body, {
      headers: {
        "Content-Type": "application/json",
        "Content-Length": String(Buffer.byteLength(body)),
      },
    });
    const clone = vi.spyOn(response, "clone");
    await expect(checkPaygoResponse("minimax", response)).resolves.toBe(response);
    expect(clone).not.toHaveBeenCalled();
    expect(await response.text()).toBe(body);
  });
});

describe("PAYGO error normalization", () => {
  const cases = [
    ["zai", "auth", "auth", "API key"],
    ["zai", "rate", "rate_limit", "rate-limiting"],
    ["zai", "balance", "request", "balance"],
    ["zai", "context", "request", "context length"],
    ["minimax", "auth", "auth", "API key"],
    ["minimax", "balance", "request", "balance"],
    ["minimax", "rate", "rate_limit", "rate-limiting"],
    ["stepfun", "auth", "auth", "API key"],
    ["stepfun", "balance", "request", "balance"],
    ["stepfun", "rate", "rate_limit", "rate-limiting"],
    ["qwencloud", "auth", "auth", "API key"],
    ["qwencloud", "balance", "request", "balance"],
    ["qwencloud", "rate", "rate_limit", "rate-limiting"],
    ["qwencloud", "quota", "request", "quota"],
    ["qwencloud", "context", "request", "context length"],
  ] as const;

  it.each(cases)(
    "records %s %s as %s without exposing error envelopes",
    async (provider, name, errorKind, detail) => {
      const fixture = fixtures(provider).errors[name];
      const testCase = CASES.find((item) => item.provider === provider && !item.messages);
      if (!fixture || !testCase) throw new Error("Missing error fixture.");
      let count = 0;
      const { connector } = build(testCase, async (input, init) => {
        await protocolRequest(input, init, testCase);
        count += 1;
        const body = JSON.parse(
          JSON.stringify(fixture.body).replaceAll("Synthetic upstream detail.", credential),
        );
        return Response.json(body, {
          status: fixture.status,
          headers: { "Retry-After": "0" },
        });
      });
      const records: ModelRecord[] = [];
      const reported = await connector
        .run({
          role: "coordinator",
          model: "fixture",
          system: SANDBOX,
          prompt: SANDBOX,
          effort: null,
          maxSteps: 1,
          tools: {},
          record: (entry) => records.push(entry),
        })
        .catch((error: unknown) => describeError(error));
      expect(reported).toMatchObject({
        errorKind,
        statusCode: fixture.status,
        error: expect.stringContaining(detail),
      });
      expect(records).toMatchObject([
        { errorKind, statusCode: fixture.status, error: expect.stringContaining(detail) },
      ]);
      expect(JSON.stringify(records)).not.toContain(credential);
      expect(count).toBe(errorKind === "rate_limit" ? 3 : 1);
    },
  );
});
