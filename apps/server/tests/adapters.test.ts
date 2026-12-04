import { randomUUID } from "node:crypto";
import { jsonSchema, type ToolSet, tool } from "ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ManualClock } from "../src/clock.js";
import { ADAPTERS } from "../src/models/adapters.js";
import { ModelConnector, type ModelRecord } from "../src/models/connector.js";
import { discoverModels } from "../src/models/discover.js";
import { ModelCatalogConfig, ModelConfig, modelCatalog } from "../src/models/providers.js";
import { setup } from "./helpers.js";
import { type ReplayStep, replayFetch } from "./replay.js";

const AUTH_ENV = "MODEL_REPLAY_KEY";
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
        env: { [AUTH_ENV]: FIXTURE_AUTH },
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
        tools: ["thread_open", "thread_note", "thread_list", "thread_read", "chat_reply"],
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
    const env = { [AUTH_ENV]: FIXTURE_AUTH };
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

  it("reports only the missing environment variable name at startup", async () => {
    vi.resetModules();
    vi.stubEnv("COW_DATABASE", ":memory:");
    vi.stubEnv("COW_OWNER_TOKEN", randomUUID());
    vi.stubEnv("COW_COORDINATOR_MODEL", "fixture");
    vi.stubEnv(AUTH_ENV, undefined);
    vi.stubEnv(
      "COW_MODELS",
      JSON.stringify({
        fixture: { adapter: "anthropic", modelId: "fixture", apiKeyEnv: AUTH_ENV },
      }),
    );
    await expect(import("../src/main.js")).rejects.toThrow(
      `Model "fixture" needs the environment variable ${AUTH_ENV}.`,
    );
  });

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

describe("model discovery failure", () => {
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
