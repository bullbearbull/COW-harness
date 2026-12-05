import { randomUUID } from "node:crypto";
import { generateText, jsonSchema, streamText, type ToolSet, tool } from "ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ManualClock } from "../src/clock.js";
import { ADAPTERS } from "../src/models/adapters.js";
import { ModelConnector, type ModelRecord } from "../src/models/connector.js";
import { discoverModels } from "../src/models/discover.js";
import { ModelCatalogConfig, ModelConfig, modelCatalog } from "../src/models/providers.js";
import { setup } from "./helpers.js";
import { type ReplayStep, replayFetch } from "./replay.js";

const AUTH_ENV = "MODEL_REPLAY_KEY";
const TEST_ORIGINS = JSON.stringify({ [AUTH_ENV]: ["https://models.example.test"] });
const FIXTURE_AUTH: string = randomUUID();
const PROVIDERS = [
  { id: "anthropic", hasEffort: true, local: false, port: undefined },
  { id: "openai-compatible", hasEffort: false, local: false, port: undefined },
  { id: "ollama", hasEffort: true, local: true, port: 11434 },
  { id: "llamacpp", hasEffort: true, local: true, port: 9931 },
  { id: "vllm", hasEffort: true, local: true, port: 8000 },
  { id: "lmstudio", hasEffort: false, local: true, port: 1234 },
  { id: "mlx", hasEffort: false, local: true, port: 8080 },
] as const;

afterEach(() => {
  vi.unstubAllEnvs();
});

describe.each(PROVIDERS)("$id adapter", ({ id, hasEffort, local, port }) => {
  const model = id === "anthropic" ? "claude-opus-4-6" : `fixture-${id}`;
  const prefix = id === "openai-compatible" ? "/proxy/v1" : "/v1";
  const path = `${prefix}${id === "anthropic" ? "/messages" : "/chat/completions"}`;
  const baseURL = id === "openai-compatible" ? `https://models.example.test${prefix}/` : undefined;
  const headerNames =
    id === "anthropic" ? ["x-api-key", "anthropic-version"] : local ? [] : ["authorization"];
  const modelConfig = ModelConfig.parse({
    adapter: id,
    modelId: model,
    ...(baseURL === undefined ? {} : { baseURL }),
    ...(local ? {} : { apiKeyEnv: AUTH_ENV }),
  });

  function runReplay(steps: ReplayStep[]) {
    const replay = replayFetch(id, steps);
    const models = modelCatalog(
      { fixture: modelConfig },
      {
        env: { [AUTH_ENV]: FIXTURE_AUTH, COW_PROVIDER_KEY_ORIGINS: TEST_ORIGINS },
        fetch: replay.fetch,
      },
    );
    const connector = new ModelConnector(models, new ManualClock("2000-01-01T00:00:00Z"));
    const records: ModelRecord[] = [];
    const run = (tools: ToolSet = {}) =>
      connector.run({
        role: "orchestrator",
        model: "fixture",
        effort: "high",
        system: "Test system.",
        prompt: "Write a short reply.",
        tools,
        maxSteps: 3,
        record: (entry) => records.push(entry),
      });
    return { ...replay, connector, models, records, run };
  }

  it("exposes its capability defaults and records text through the engine", async () => {
    if (port !== undefined)
      expect(ADAPTERS[id]?.defaultBaseURL).toBe(`http://localhost:${port}/v1`);
    const replay = runReplay([
      {
        path,
        headerNames,
        model,
        reply: "text",
        tools: [
          "thread_open",
          "thread_note",
          "thread_list",
          "thread_read",
          "thread_status",
          "chat_reply",
          "memory_read",
          "memory_write",
          "board_query",
        ],
      },
    ]);
    const defaults = { coordinator: "fixture", orchestrator: "fixture" };
    const s = setup({ models: replay.models, defaults });
    s.engine.postChat(s.projectId, s.ownerId, "Write a short reply.");
    await s.engine.idle();
    expect(
      s.engine.log
        .list({ projectId: s.projectId, types: ["model.turn"] })
        .map((event) => event.line),
    ).toEqual([
      expect.objectContaining({
        type: "model.turn",
        payload: expect.objectContaining({
          model,
          modelName: "fixture",
          effort: null,
          text: "A short reply.",
          toolCallIds: [],
        }),
      }),
    ]);
    expect(replay.connector.list()).toMatchObject([
      { adapter: id, name: "fixture", modelId: model, local, effort: hasEffort },
    ]);
    expect(JSON.stringify(replay.connector.list())).not.toContain(FIXTURE_AUTH);
    replay.assertDone();
  });

  it("replays one tool call, its result and a final reply using the supported effort", async () => {
    const effort = hasEffort ? "high" : undefined;
    const expectation = {
      path,
      headerNames,
      model,
      tools: ["echo"],
      ...(effort === undefined ? {} : { effort }),
    };
    const replay = runReplay([
      { ...expectation, reply: "toolCall" },
      { ...expectation, reply: "afterTool", toolResult: "pong" },
    ]);
    const execute = vi.fn((_input: { text: string }) => "pong");
    await replay.run({
      echo: tool({
        description: "Return a short test response.",
        inputSchema: jsonSchema<{ text: string }>({
          type: "object",
          properties: { text: { type: "string" } },
          required: ["text"],
        }),
        execute,
      }),
    });
    expect(execute).toHaveBeenCalledOnce();
    expect(execute.mock.calls[0]?.[0]).toEqual({ text: "ping" });
    expect(replay.records).toMatchObject([
      { effort: effort ?? null, finishReason: "tool-calls" },
      { effort: effort ?? null, finishReason: "stop", text: "The tool returned pong." },
    ]);
    replay.assertDone();
  });

  it("records a rate-limited call after the SDK's retries", async () => {
    const effort = hasEffort ? "high" : undefined;
    const expectation = {
      path,
      headerNames,
      model,
      reply: "rateLimit" as const,
      ...(effort === undefined ? {} : { effort }),
    };
    const replay = runReplay([expectation, expectation, expectation]);
    await expect(replay.run()).rejects.toThrow();
    expect(replay.records).toMatchObject([
      { model, modelName: "fixture", errorKind: "rate_limit", statusCode: 429 },
    ]);
    replay.assertDone();
  });

  it("discovers model ids using the adapter's base and headers", async () => {
    const names = [
      ...(local ? [] : ["authorization"]),
      ...(id === "anthropic" ? ["anthropic-version"] : []),
    ];
    const replay = replayFetch(id, [
      { path: `${prefix}/models`, headerNames: names, reply: "models" },
    ]);
    await expect(
      discoverModels(id, baseURL, {
        fetch: replay.fetch,
        ...(local ? {} : { apiKey: FIXTURE_AUTH }),
      }),
    ).resolves.toEqual([model]);
    replay.assertDone();
  });
});

describe("model configuration", () => {
  it("loads a named key once and masks it in vendor failures and events", async () => {
    const env = { [AUTH_ENV]: FIXTURE_AUTH, COW_PROVIDER_KEY_ORIGINS: TEST_ORIGINS };
    const models = modelCatalog(
      {
        fixture: ModelConfig.parse({
          adapter: "openai-compatible",
          modelId: "fixture",
          apiKeyEnv: AUTH_ENV,
          baseURL: "https://models.example.test/v1",
        }),
      },
      {
        env,
        fetch: async (input, init) => {
          const request = new Request(input, init);
          const storedKeyPresent =
            request.headers.get("authorization") === `Bearer ${FIXTURE_AUTH}`;
          if (!storedKeyPresent) throw new Error("The stored credential was not used.");
          return Response.json(
            { error: { message: `Invalid fixture access ${FIXTURE_AUTH}` } },
            { status: 401 },
          );
        },
      },
    );
    env[AUTH_ENV] = "";
    const connector = new ModelConnector(models, new ManualClock("2000-01-01T00:00:00Z"));
    const records: ModelRecord[] = [];
    await expect(
      connector.run({
        role: "orchestrator",
        model: "fixture",
        effort: null,
        system: "Test.",
        prompt: "Reply.",
        tools: {},
        maxSteps: 1,
        record: (entry) => records.push(entry),
      }),
    ).rejects.toThrow("Invalid fixture access <SECRET>");
    expect(records).toMatchObject([
      { errorKind: "auth", error: "Invalid fixture access <SECRET>" },
    ]);
    expect(JSON.stringify(records)).not.toContain(FIXTURE_AUTH);
  });

  it("rejects an inline key at startup and points to the environment variable setting", async () => {
    vi.resetModules();
    vi.stubEnv("COW_DATABASE", ":memory:");
    vi.stubEnv("COW_OWNER_TOKEN", randomUUID());
    vi.stubEnv("COW_COORDINATOR_MODEL", "fixture");
    vi.stubEnv(
      "COW_MODELS",
      JSON.stringify({
        fixture: { provider: "anthropic", model: "fixture", apiKey: FIXTURE_AUTH },
      }),
    );
    const startupError = await import("../src/main.js").catch((error: unknown) => error);
    expect(startupError).toMatchObject({
      message: "COW_MODELS cannot contain an inline apiKey. Set apiKeyEnv instead.",
    });
    expect(String(startupError)).not.toContain(FIXTURE_AUTH);
  });

  it.each([
    "not a JSON object",
    JSON.stringify({
      fixture: { adapter: "anthropic", modelId: "fixture", apiKeyEnv: "bad/name" },
    }),
    JSON.stringify({
      fixture: { adapter: "anthropic", modelId: "fixture", apiKeyEnv: "COW_OWNER_TOKEN" },
    }),
  ])("still rejects invalid catalog configuration before startup: %s", async (value) => {
    vi.resetModules();
    vi.stubEnv("COW_DATABASE", ":memory:");
    vi.stubEnv("COW_OWNER_TOKEN", randomUUID());
    vi.stubEnv("COW_COORDINATOR_MODEL", "fixture");
    vi.stubEnv("COW_MODELS", value);
    await expect(import("../src/main.js")).rejects.toThrow(
      "COW_MODELS must be a valid JSON object",
    );
  });

  it.each([
    { adapter: "anthropic", modelId: "fixture" },
    { adapter: "llamacpp", modelId: "fixture", apiKeyEnv: AUTH_ENV },
    {
      adapter: "openai-compatible",
      modelId: "fixture",
      apiKeyEnv: AUTH_ENV,
      baseURL: "https://models.example.test/v1",
    },
  ])(
    "marks missing credentials unavailable and refuses model calls without a fetch: $adapter",
    async (input) => {
      const request = vi.fn<typeof fetch>();
      const models = modelCatalog(
        { fixture: ModelConfig.parse(input) },
        { env: { [AUTH_ENV]: "  ", COW_PROVIDER_KEY_ORIGINS: TEST_ORIGINS }, fetch: request },
      );
      const connector = new ModelConnector(models, new ManualClock("2000-01-01T00:00:00Z"));
      expect(connector.isAvailable("fixture")).toBe(false);
      expect(connector.list()).toMatchObject([
        { available: false, unavailableReason: "missing_api_key" },
      ]);
      const generate = vi.fn<typeof generateText<ToolSet>>();
      const record = vi.fn();
      const message = "The model provider key is not configured.";
      await expect(
        connector.run({
          role: "worker",
          model: "fixture",
          effort: null,
          system: "Test.",
          prompt: "Reply.",
          tools: {},
          maxSteps: 1,
          workerGenerate: generate,
          record,
        }),
      ).rejects.toThrow(message);
      expect(generate).not.toHaveBeenCalled();
      expect(record).toHaveBeenCalledWith(
        expect.objectContaining({ errorKind: "auth", error: expect.stringContaining(message) }),
      );
      const model = models.fixture?.model;
      if (model === undefined) throw new Error("Missing test model.");
      await expect(generateText({ model, prompt: "Reply." })).rejects.toThrow(message);
      const onError = vi.fn();
      const stream = streamText({ model, prompt: "Reply.", onError });
      // The AI SDK delivers the original stream failure via onError; the text
      // promise only signals that no output was produced.
      await expect(stream.text).rejects.toThrow("No output generated");
      expect(onError).toHaveBeenCalledWith(
        expect.objectContaining({
          error: expect.objectContaining({ message: expect.stringContaining(message) }),
        }),
      );
      expect(request).not.toHaveBeenCalled();
    },
  );

  it.each(["COW_OWNER_TOKEN", "COW_RUNNER_TOKEN", "cow_runner_read_token", "cow_owner_token"])(
    "rejects internal credential variable %s before reading it",
    (apiKeyEnv) => {
      const config = {
        adapter: "anthropic",
        modelId: "fixture",
        apiKeyEnv,
      };
      expect(ModelConfig.safeParse(config).success).toBe(false);

      const env = {};
      const read = vi.fn(() => FIXTURE_AUTH);
      Object.defineProperty(env, apiKeyEnv, { get: read });
      const fetch = vi.fn();
      expect(() => modelCatalog({ fixture: config }, { env, fetch })).toThrow(
        new Error("apiKeyEnv must refer to a dedicated model key."),
      );
      expect(read).not.toHaveBeenCalled();
      expect(fetch).not.toHaveBeenCalled();
    },
  );

  it("continues accepting both legacy provider layouts without inline credentials", () => {
    const configs = ModelCatalogConfig.parse({
      ant: { provider: "anthropic", model: "fixture-anthropic" },
      local: {
        provider: "openai-compatible",
        model: "fixture-local",
        baseURL: "http://localhost:8080/v1",
      },
    });
    const models = modelCatalog(configs, { env: { ANTHROPIC_API_KEY: FIXTURE_AUTH } });
    expect(models.ant).toMatchObject({ adapter: "anthropic", local: false, effort: true });
    expect(models.local).toMatchObject({
      adapter: "openai-compatible",
      local: true,
      effort: false,
    });
    expect(models.local?.model.provider).toBe("local.chat");
    expect(models.ant?.model.modelId).toBe("fixture-anthropic");
    expect(
      ModelConfig.safeParse({ provider: "anthropic", model: "fixture", apiKey: FIXTURE_AUTH })
        .success,
    ).toBe(false);
  });
});

describe("credential transport", () => {
  const transportError = "API keys require HTTPS or a loopback address.";

  it.each(["http://models.example.test/v1", "http://localhost.example.test/v1"])(
    "rejects keyed discovery over non-loopback HTTP (%s) before fetching",
    async (baseURL) => {
      const fetch = vi.fn();
      await expect(
        discoverModels("ollama", baseURL, { fetch, apiKey: FIXTURE_AUTH }),
      ).rejects.toMatchObject({ error: { code: "invalid_input", message: transportError } });
      expect(fetch).not.toHaveBeenCalled();
    },
  );

  it("rejects keyed generation over non-loopback HTTP before fetching", () => {
    const fetch = vi.fn();
    const config = ModelConfig.parse({
      adapter: "openai-compatible",
      modelId: "fixture",
      apiKeyEnv: AUTH_ENV,
      baseURL: "http://models.example.test/v1",
    });
    expect(() =>
      modelCatalog(
        { fixture: config },
        { env: { [AUTH_ENV]: FIXTURE_AUTH, COW_PROVIDER_KEY_ORIGINS: TEST_ORIGINS }, fetch },
      ),
    ).toThrow(transportError);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("also rejects insecure legacy Anthropic base URL overrides", () => {
    const fetch = vi.fn();
    const config = ModelConfig.parse({ provider: "anthropic", model: "fixture" });
    const env = {
      ANTHROPIC_API_KEY: FIXTURE_AUTH,
      ANTHROPIC_BASE_URL: "http://models.example.test/v1",
    };
    expect(() => modelCatalog({ fixture: config }, { env, fetch })).toThrow(transportError);
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([
    { baseURL: "http://localhost:11434/v1", keyed: false },
    { baseURL: "http://localhost:11434/v1", keyed: true },
    { baseURL: "http://127.0.0.2:11434/v1", keyed: true },
    { baseURL: "http://[::1]:11434/v1", keyed: true },
    { baseURL: "https://models.example.test/v1", keyed: true },
  ])(
    "keeps discovery and generation on $baseURL available (keyed=$keyed)",
    async ({ baseURL, keyed }) => {
      const headerNames = keyed ? ["authorization"] : [];
      const replay = replayFetch("ollama", [
        { path: "/v1/models", headerNames, reply: "models" },
        { path: "/v1/chat/completions", headerNames, model: "fixture-ollama", reply: "text" },
      ]);
      const request: typeof fetch = async (input, init) => {
        const req = new Request(input, init);
        expect(new URL(req.url).origin).toBe(new URL(baseURL).origin);
        if (keyed) expect(req.redirect).toBe("error");
        return replay.fetch(input, init);
      };
      await expect(
        discoverModels("ollama", baseURL, {
          fetch: request,
          ...(keyed ? { apiKey: FIXTURE_AUTH } : {}),
        }),
      ).resolves.toEqual(["fixture-ollama"]);

      const config = ModelConfig.parse({
        adapter: "ollama",
        modelId: "fixture-ollama",
        baseURL,
        ...(keyed ? { apiKeyEnv: AUTH_ENV } : {}),
      });
      const { fixture } = modelCatalog(
        { fixture: config },
        {
          env: {
            [AUTH_ENV]: FIXTURE_AUTH,
            COW_PROVIDER_KEY_ORIGINS: JSON.stringify({ [AUTH_ENV]: [new URL(baseURL).origin] }),
          },
          fetch: request,
        },
      );
      if (fixture === undefined) throw new Error("Missing fixture model.");
      await expect(generateText({ model: fixture.model, prompt: "Reply." })).resolves.toMatchObject(
        { text: "A short reply." },
      );
      replay.assertDone();
    },
  );
});

describe("model discovery failure", () => {
  it("keeps the inherited Anthropic credential on its normalized official origin", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
      const request = new Request(input, init);
      expect(new URL(request.url).origin).toBe("https://api.anthropic.com");
      expect(request.headers.get("authorization")).toBe(`Bearer ${FIXTURE_AUTH}`);
      expect(request.redirect).toBe("error");
      return Response.json({ data: [{ id: "fixture-discovered" }] });
    });
    for (const base of [undefined, "https://API.ANTHROPIC.COM:443/v1"]) {
      await expect(
        discoverModels("anthropic", base, { fetch, env: { ANTHROPIC_API_KEY: FIXTURE_AUTH } }),
      ).resolves.toEqual(["fixture-discovered"]);
    }
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it.each([
    "https://models.example.test/v1",
    "https://api.anthropic.com:8443/v1",
    "https://api.anthropic.com.example.test/v1",
    "http://127.0.0.1:19999/v1",
  ])("never passes the default Anthropic key to %s", async (base) => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    await expect(
      discoverModels("anthropic", base, { fetch, env: { ANTHROPIC_API_KEY: FIXTURE_AUTH } }),
    ).rejects.toMatchObject({
      error: base.startsWith("http:")
        ? { code: "invalid_input", message: /dedicated local key/ }
        : { code: "forbidden", message: /COW_PROVIDER_KEY_ORIGINS/ },
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("uses only explicit credentials for a custom Anthropic discovery origin", async () => {
    const base = "https://models.example.test/v1";
    const explicit = randomUUID();
    const env = {
      ANTHROPIC_API_KEY: FIXTURE_AUTH,
      [AUTH_ENV]: explicit,
      COW_PROVIDER_KEY_ORIGINS: TEST_ORIGINS,
    };
    const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
      const request = new Request(input, init);
      expect(new URL(request.url).origin).toBe(new URL(base).origin);
      expect(request.headers.get("authorization")).toBe(`Bearer ${explicit}`);
      expect(request.redirect).toBe("error");
      return Response.json({ data: [{ id: "fixture-discovered" }] });
    });
    for (const options of [{ apiKey: explicit }, { apiKeyEnv: AUTH_ENV }]) {
      await expect(discoverModels("anthropic", base, { ...options, fetch, env })).resolves.toEqual([
        "fixture-discovered",
      ]);
    }
    await expect(
      discoverModels("anthropic", base, { apiKeyEnv: "UNSET_FIXTURE_KEY", fetch, env }),
    ).rejects.toMatchObject({ error: { code: "forbidden" } });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("rejects missing configured keys before discovery without transport fallback", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    const error = {
      code: "forbidden",
      message: expect.stringContaining("provider key is not configured"),
    };
    await expect(discoverModels("anthropic", undefined, { fetch, env: {} })).rejects.toMatchObject({
      error,
    });
    await expect(
      discoverModels("llamacpp", undefined, {
        fetch,
        apiKeyEnv: AUTH_ENV,
        env: { [AUTH_ENV]: "  " },
      }),
    ).rejects.toMatchObject({ error });
    await expect(
      discoverModels("llamacpp", undefined, {
        fetch,
        apiKeyEnv: AUTH_ENV,
        env: {},
        apiKey: FIXTURE_AUTH,
      }),
    ).rejects.toMatchObject({ error });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("reports only the host for upstream errors and invalid data", async () => {
    const url = "https://models.example.test:8080/proxy/v1";
    const error = {
      code: "upstream",
      message: "Could not list models at models.example.test:8080.",
    };
    await expect(
      discoverModels("ollama", url, {
        fetch: async () => Response.json(FIXTURE_AUTH, { status: 503 }),
        apiKey: FIXTURE_AUTH,
      }),
    ).rejects.toMatchObject({ error });
    await expect(
      discoverModels("ollama", url, {
        fetch: async () => Response.json({ data: [{ id: 17 }] }),
      }),
    ).rejects.toMatchObject({ error });
  });

  it("rejects invalid protocols before making a request", async () => {
    const request = vi.fn();
    await expect(discoverModels("ollama", "file:///v1", { fetch: request })).rejects.toMatchObject({
      error: { code: "upstream", message: "Could not list models at the configured host." },
    });
    expect(request).not.toHaveBeenCalled();
  });

  it("passes its timeout to a pending fetch and masks the rejection", async () => {
    const request: typeof fetch = async (_input, init) => {
      const signal = init?.signal;
      return new Promise((_, reject) => {
        if (signal?.aborted) reject(signal.reason);
        else signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    };
    await expect(
      discoverModels("ollama", "http://localhost:11434/v1", {
        fetch: request,
        timeoutMs: 1,
      }),
    ).rejects.toMatchObject({
      error: { code: "upstream", message: "Could not list models at localhost:11434." },
    });
  });
});
