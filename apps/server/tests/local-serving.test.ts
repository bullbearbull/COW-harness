import { randomUUID } from "node:crypto";
import { generateText, isStepCount, jsonSchema, Output, streamText, tool } from "ai";
import { describe, expect, it, vi } from "vitest";
import { createApi } from "../src/api/app.js";
import { ManualClock } from "../src/clock.js";
import { ADAPTERS } from "../src/models/adapters.js";
import { ModelConnector, type ModelRecord } from "../src/models/connector.js";
import { discoverModels } from "../src/models/discover.js";
import { ModelConfig, modelCatalog, providerCredentialStatus } from "../src/models/providers.js";
import { setup } from "./helpers.js";

const MODEL = "fixture-sglang";
const KEY_ENV = "LOCAL_TEST_KEY";
const FIXTURE_KEY = randomUUID();
const schema = jsonSchema<{ ok: boolean }>({
  type: "object",
  properties: { ok: { type: "boolean" } },
  required: ["ok"],
  additionalProperties: false,
});

function chat(message: { content: string | null; tool_calls?: unknown[] }, finishReason = "stop") {
  return Response.json({
    id: "fixture-chat",
    object: "chat.completion",
    created: 0,
    model: MODEL,
    choices: [
      { index: 0, message: { role: "assistant", ...message }, finish_reason: finishReason },
    ],
    usage: { prompt_tokens: 11, completion_tokens: 3, total_tokens: 14 },
  });
}

function model(
  request: typeof fetch,
  options: { baseURL?: string; keyed?: boolean; key?: string } = {},
) {
  const config = ModelConfig.parse({
    adapter: "sglang",
    modelId: MODEL,
    ...(options.baseURL === undefined ? {} : { baseURL: options.baseURL }),
    ...(options.keyed ? { apiKeyEnv: KEY_ENV } : {}),
  });
  const catalog = modelCatalog(
    { active: config },
    {
      env: {
        ...(options.key === undefined ? {} : { [KEY_ENV]: options.key }),
        ...(options.baseURL === undefined
          ? {}
          : {
              COW_PROVIDER_KEY_ORIGINS: JSON.stringify({
                [KEY_ENV]: [new URL(options.baseURL).origin],
              }),
            }),
      },
      fetch: request,
    },
  );
  const active = catalog.active;
  if (active === undefined) throw new Error("Missing test model.");
  return { active, catalog };
}

async function chatRequest(input: RequestInfo | URL, init: RequestInit | undefined) {
  const request = new Request(input, init);
  expect(request.url).toBe("http://localhost:30000/v1/chat/completions");
  expect(request.method).toBe("POST");
  expect(request.headers.has("authorization")).toBe(false);
  const body = await request.json();
  expect(body.model).toBe(MODEL);
  expect(body.reasoning_effort).toBeUndefined();
  expect(body.separate_reasoning).toBeUndefined();
  return body;
}

describe("SGLang local preset", () => {
  it("discovers model IDs at the documented default API prefix", async () => {
    const fetch: typeof globalThis.fetch = async (input, init) => {
      const request = new Request(input, init);
      expect(request.url).toBe("http://localhost:30000/v1/models");
      expect(request.method).toBe("GET");
      expect(request.headers.has("authorization")).toBe(false);
      return Response.json({ object: "list", data: [{ id: MODEL }] });
    };
    expect(ADAPTERS.sglang?.capabilities).toEqual({
      tools: true,
      structuredOutput: true,
      reasoningEffort: false,
      streaming: true,
    });
    await expect(discoverModels("sglang", undefined, { fetch })).resolves.toEqual([MODEL]);
  });

  it("reads text without enabling undocumented model-wide effort defaults", async () => {
    const { active } = model(async (input, init) => {
      await chatRequest(input, init);
      return chat({ content: "Local reply." });
    });
    const result = await generateText({ model: active.model, prompt: "Reply.", maxRetries: 0 });
    expect(result.text).toBe("Local reply.");
    expect(active.effort).toBe(false);
  });

  it("parses a synthetic tool call and passes its result into the next request", async () => {
    const execute = vi.fn((_input: { ok: boolean }) => "observed");
    let requests = 0;
    const { active } = model(async (input, init) => {
      const body = await chatRequest(input, init);
      expect(body.tools).toEqual([
        expect.objectContaining({ function: expect.objectContaining({ name: "probe" }) }),
      ]);
      if (++requests === 1) {
        return chat(
          {
            content: null,
            tool_calls: [
              {
                id: "fixture-call",
                type: "function",
                function: { name: "probe", arguments: '{"ok":true}' },
              },
            ],
          },
          "tool_calls",
        );
      }
      expect(body.messages).toContainEqual(
        expect.objectContaining({
          role: "tool",
          tool_call_id: "fixture-call",
          content: expect.stringContaining("observed"),
        }),
      );
      return chat({ content: "Completed." });
    });

    const result = await generateText({
      model: active.model,
      prompt: "Check.",
      maxRetries: 0,
      stopWhen: isStepCount(2),
      tools: { probe: tool({ inputSchema: schema, execute }) },
    });
    expect(result.text).toBe("Completed.");
    expect(execute).toHaveBeenCalledWith({ ok: true }, expect.anything());
    expect(requests).toBe(2);
  });

  it("decodes split OpenAI-style streaming chunks", async () => {
    const { active } = model(async (input, init) => {
      const body = await chatRequest(input, init);
      expect(body.stream).toBe(true);
      const events = [
        { delta: { role: "assistant", content: "Hello " }, finish_reason: null },
        { delta: { content: "world." }, finish_reason: null },
        { delta: {}, finish_reason: "stop" },
      ].map(
        (choice) =>
          `data: ${JSON.stringify({
            id: "fixture-stream",
            object: "chat.completion.chunk",
            created: 0,
            model: MODEL,
            choices: [{ index: 0, ...choice }],
          })}\n\n`,
      );
      const sse = [...events, "data: [DONE]\n\n"].join("");
      const bytes = new TextEncoder().encode(sse);
      const chunks = new ReadableStream<Uint8Array>({
        start(controller) {
          for (let i = 0; i < bytes.length; i += 13) controller.enqueue(bytes.slice(i, i + 13));
          controller.close();
        },
      });
      return new Response(chunks, { headers: { "content-type": "text/event-stream" } });
    });
    const result = streamText({ model: active.model, prompt: "Reply.", maxRetries: 0 });
    let streamed = "";
    for await (const token of result.textStream) streamed += token;
    expect(streamed).toBe("Hello world.");
    await expect(result.finishReason).resolves.toBe("stop");
  });

  it("sends explicit JSON schemas and parses matching output", async () => {
    const { active } = model(async (input, init) => {
      expect((await chatRequest(input, init)).response_format).toMatchObject({
        type: "json_schema",
        json_schema: { schema: { type: "object", required: ["ok"] } },
      });
      return chat({ content: '{"ok":true}' });
    });
    const result = await generateText({
      model: active.model,
      prompt: "Return JSON.",
      output: Output.object({ schema }),
      maxRetries: 0,
    });
    expect(result.output).toEqual({ ok: true });
  });
});

describe("optional local serving credentials", () => {
  it.each([undefined, "", "  \n"])(
    "refuses a configured but unavailable key %j before transport",
    async (key) => {
      const fetch = vi.fn<typeof globalThis.fetch>();
      const { active, catalog } = model(fetch, { keyed: true, key });
      expect(active.unavailableReason).toBe("missing_api_key");

      await expect(
        generateText({
          model: active.model,
          prompt: "Reply.",
          maxRetries: 0,
        }),
      ).rejects.toMatchObject({ statusCode: 401, isRetryable: false });
      const streaming = streamText({
        model: active.model,
        prompt: "Reply.",
        maxRetries: 0,
        onError: () => {},
      });
      const streamErrors: unknown[] = [];
      for await (const part of streaming.fullStream) {
        if (part.type === "error") streamErrors.push(part.error);
      }
      expect(streamErrors).toMatchObject([{ statusCode: 401, isRetryable: false }]);

      const connector = new ModelConnector(catalog, new ManualClock("2000-01-01T00:00:00Z"));
      const workerGenerate = vi.fn();
      const records: ModelRecord[] = [];
      await expect(
        connector.run({
          role: "orchestrator",
          model: "active",
          effort: null,
          system: "Test.",
          prompt: "Reply.",
          tools: {},
          maxSteps: 1,
          workerGenerate,
          record: (entry) => records.push(entry),
        }),
      ).rejects.toMatchObject({ statusCode: 401, isRetryable: false });
      expect(records).toMatchObject([{ errorKind: "auth", statusCode: 401 }]);
      expect(workerGenerate).not.toHaveBeenCalled();

      await expect(
        discoverModels("sglang", undefined, {
          fetch,
          apiKeyEnv: KEY_ENV,
          env: { [KEY_ENV]: key },
        }),
      ).rejects.toMatchObject({ error: { code: "forbidden" } });
      expect(fetch).not.toHaveBeenCalled();
    },
  );

  it("keeps a missing-key local default registered and reports it through the catalog API", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    const { catalog } = model(fetch, { keyed: true });
    const s = setup({
      models: catalog,
      defaults: { coordinator: "active", orchestrator: "active" },
    });
    try {
      const api = createApi(s.engine, { tokens: [{ token: FIXTURE_KEY, personId: s.ownerId }] });
      const result = await api.request(`/api/projects/${s.projectId}/models`, {
        headers: { Authorization: `Bearer ${FIXTURE_KEY}` },
      });
      expect(result.status).toBe(200);
      expect(await result.json()).toMatchObject({
        models: [
          { name: "active", local: true, available: false, unavailableReason: "missing_api_key" },
        ],
      });
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      s.engine.close();
    }
  });

  it("reports first-run readiness from keyless SGLang without making missing-key models available", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    const configs = {
      keyless: ModelConfig.parse({ adapter: "sglang", modelId: MODEL }),
      keyed: ModelConfig.parse({ adapter: "sglang", modelId: MODEL, apiKeyEnv: KEY_ENV }),
    };
    const s = setup({
      models: modelCatalog(configs, { env: {}, fetch }),
      defaults: { coordinator: "keyless", orchestrator: "keyed" },
    });
    try {
      const api = createApi(s.engine, {
        tokens: [{ token: FIXTURE_KEY, personId: s.ownerId }],
        setup: { credentialStatus: () => providerCredentialStatus(configs, {}) },
      });
      const headers = { Authorization: `Bearer ${FIXTURE_KEY}` };
      const status = await api.request(`/api/setup/status?projectId=${s.projectId}`, { headers });
      expect(status.status).toBe(200);
      expect(await status.json()).toMatchObject({
        steps: { repository: true, providers: true, assignments: false },
        repositoryDeferred: true,
        nextStep: "assignments",
        providers: [{ envName: KEY_ENV, present: false }],
      });

      const result = await api.request(`/api/projects/${s.projectId}/models`, { headers });
      expect(result.status).toBe(200);
      expect(await result.json()).toMatchObject({
        models: [
          { name: "keyed", adapter: "sglang", local: true, available: false },
          { name: "keyless", adapter: "sglang", local: true, available: true },
        ],
      });
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      s.engine.close();
    }
  });

  it("allows requests without a key name, but never follows redirects", async () => {
    let calls = 0;
    const fetch: typeof globalThis.fetch = async (input, init) => {
      const request = new Request(input, init);
      expect(request.url).toBe("http://localhost:30000/v1/chat/completions");
      expect(request.headers.has("authorization")).toBe(false);
      expect(request.redirect).toBe("error");
      if (++calls === 1) return chat({ content: "Local reply." });
      return Response.redirect("http://localhost:30000/v1/other", 307);
    };
    const { active } = model(fetch);
    await expect(
      generateText({
        model: active.model,
        prompt: "Reply.",
        maxRetries: 0,
      }),
    ).resolves.toMatchObject({ text: "Local reply." });
    await expect(
      generateText({
        model: active.model,
        prompt: "Reply.",
        maxRetries: 0,
      }),
    ).rejects.toMatchObject({ statusCode: 307 });
    expect(calls).toBe(2);
  });

  it("uses the named key for discovery without falling back to a raw key", async () => {
    const request = vi.fn<typeof fetch>(async (input, init) => {
      const spec = new Request(input, init);
      expect(spec.redirect).toBe("error");
      expect(spec.headers.get("Authorization")).toBe(`Bearer ${FIXTURE_KEY}`);
      return Response.json({ data: [{ id: MODEL }] });
    });
    const opts = { fetch: request, apiKey: randomUUID(), apiKeyEnv: KEY_ENV };
    await expect(discoverModels("sglang", undefined, { ...opts, env: {} })).rejects.toMatchObject({
      error: { code: "forbidden" },
    });
    expect(request).not.toHaveBeenCalled();
    await expect(
      discoverModels("sglang", undefined, {
        ...opts,
        env: { [KEY_ENV]: FIXTURE_KEY },
      }),
    ).resolves.toEqual([MODEL]);
    expect(request).toHaveBeenCalledOnce();
  });

  it("uses bearer authentication on HTTPS LAN URLs without leaking key material into records or errors", async () => {
    const baseURL = "https://192.168.1.10:30000/v1";
    const { catalog } = model(
      async (input, init) => {
        const request = new Request(input, init);
        expect(request.url).toBe(`${baseURL}/chat/completions`);
        expect(request.redirect).toBe("error");
        expect(request.headers.get("authorization")).toBe(`Bearer ${FIXTURE_KEY}`);
        return Response.json(
          { error: { message: `Invalid credential: ${FIXTURE_KEY}` } },
          { status: 401 },
        );
      },
      { baseURL, keyed: true, key: ` ${FIXTURE_KEY} ` },
    );
    const connector = new ModelConnector(catalog, new ManualClock("2000-01-01T00:00:00Z"));
    const records: ModelRecord[] = [];
    const result = await connector
      .run({
        role: "orchestrator",
        model: "active",
        effort: null,
        system: "Test.",
        prompt: "Reply.",
        tools: {},
        maxSteps: 1,
        record: (entry) => records.push(entry),
      })
      .catch((error: unknown) => error);
    expect(result).toMatchObject({ statusCode: 401 });
    expect(JSON.stringify(result)).not.toContain(FIXTURE_KEY);
    expect(records).toMatchObject([{ errorKind: "auth", statusCode: 401 }]);
    expect(JSON.stringify(records)).not.toContain(FIXTURE_KEY);
    expect(JSON.stringify(connector.list())).not.toContain(FIXTURE_KEY);
  });

  it("does not relax the prohibition on plaintext LAN credentials", () => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    expect(() =>
      model(fetch, {
        baseURL: "http://192.168.1.10:30000/v1",
        keyed: true,
        key: FIXTURE_KEY,
      }),
    ).toThrow("API keys require HTTPS or a loopback address.");
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each(["not-valid", "COW_OWNER_TOKEN"])(
    "retains provider environment name rules (%s)",
    (apiKeyEnv) => {
      expect(ModelConfig.safeParse({ adapter: "sglang", modelId: MODEL, apiKeyEnv }).success).toBe(
        false,
      );
    },
  );
});
