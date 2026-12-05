import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { decideWorkerCall } from "@cow-harness/policy";
import {
  generateText,
  jsonSchema,
  Output,
  streamText,
  tool,
  UnsupportedFunctionalityError,
} from "ai";
import { describe, expect, it, vi } from "vitest";
import { ManualClock } from "../src/clock.js";
import { ADAPTERS } from "../src/models/adapters.js";
import { describeError, ModelConnector, type ModelRecord } from "../src/models/connector.js";
import { PLAN_ENABLE_ENV } from "../src/models/plans.js";
import { ModelConfig, modelCatalog } from "../src/models/providers.js";

type JsonMode = "supported" | "lowered" | "unsupported";
type EffortMode = "supported" | "lowered";
type Case = readonly [
  modelId: string,
  json: JsonMode,
  effort: EffortMode,
  defaultKeyRequired: boolean,
];
const cases = {
  anthropic: ["claude-opus-4-6", "supported", "supported", true],
  "openai-compatible": ["fixture-model", "lowered", "lowered", true],
  ollama: ["fixture-model", "supported", "supported", false],
  llamacpp: ["fixture-model", "supported", "supported", false],
  vllm: ["fixture-model", "supported", "supported", false],
  lmstudio: ["fixture-model", "supported", "lowered", false],
  mlx: ["fixture-model", "lowered", "lowered", false],
  sglang: ["fixture-sglang", "supported", "lowered", false],
  zai: ["glm-5.3", "lowered", "supported", true],
  "zai-anthropic": ["glm-5.3", "unsupported", "lowered", true],
  minimax: ["MiniMax-M4", "unsupported", "supported", true],
  "minimax-anthropic": ["MiniMax-M4", "unsupported", "supported", true],
  stepfun: ["step-5-preview", "supported", "supported", true],
  "stepfun-anthropic": ["step-5-preview", "unsupported", "supported", true],
  qwencloud: ["qwen4-max", "supported", "supported", true],
  "qwencloud-anthropic": ["qwen4-max", "supported", "supported", true],
  "zai-coding-plan": ["glm-5.3", "lowered", "supported", true],
  "zai-coding-plan-anthropic": ["glm-5.3", "unsupported", "lowered", true],
  "minimax-m-plan": ["MiniMax-M4", "unsupported", "supported", true],
  "minimax-m-plan-anthropic": ["MiniMax-M4", "unsupported", "supported", true],
  "stepfun-step-plan": ["step-5-preview", "supported", "supported", true],
  "stepfun-step-plan-anthropic": ["step-5-preview", "unsupported", "supported", true],
  "qwen-token-plan": ["qwen4-max", "supported", "supported", true],
  "qwen-token-plan-anthropic": ["qwen4-max", "supported", "supported", true],
} as const satisfies Record<string, Case>;

interface Fixture {
  text: unknown;
  single: unknown;
  multiple: unknown;
  json: unknown;
  stream: Record<string, unknown>[];
}
const dialogues = JSON.parse(
  readFileSync(
    new URL("../../../fixtures/providers/stepfun/responses.json", import.meta.url),
    "utf8",
  ),
) as { openai: Fixture; anthropic: Fixture };
const schema = jsonSchema<{ answer: number }>({
  type: "object",
  properties: { answer: { type: "number" } },
  required: ["answer"],
  additionalProperties: false,
});
const prompt = "Follow the scenario using the synthetic fixture.";
const genericKey = "ADAPTER_MATRIX_KEY";
const approvedGeneric = {
  COW_PROVIDER_KEY_ORIGINS: JSON.stringify({ [genericKey]: ["https://fixture.example.test"] }),
};

function caseConfig(adapter: string, modelId: string) {
  return ModelConfig.parse({
    adapter,
    modelId,
    ...(adapter === "openai-compatible"
      ? { baseURL: "https://fixture.example.test/v1", apiKeyEnv: genericKey }
      : {}),
  });
}

it("keeps the scenario capability matrix exhaustive", () => {
  expect(Object.keys(cases).sort()).toEqual(Object.keys(ADAPTERS).sort());
});

describe.each(Object.entries(cases))(
  "%s common adapter scenarios",
  (id, [modelId, json, effort, keyed]) => {
    const adapter = ADAPTERS[id];
    if (!adapter) throw new Error("Missing tested adapter.");
    const messages = adapter.protocol === "anthropic";
    const fixture = messages ? dialogues.anthropic : dialogues.openai;
    const keyEnv = adapter.apiKeyEnv ?? genericKey;
    const config = caseConfig(id, modelId);
    const plan = adapter.plan;
    const key = plan?.id === "qwen-token-plan" ? `sk-sp-${randomUUID()}` : randomUUID();
    const env = {
      ...approvedGeneric,
      [keyEnv]: key,
      ...(plan === undefined ? {} : { [PLAN_ENABLE_ENV]: plan.id }),
    };
    const catalog = (fetch: typeof globalThis.fetch) =>
      modelCatalog({ target: config }, { env, fetch });
    const model = (fetch: typeof globalThis.fetch) => {
      const entry = catalog(fetch).target;
      if (!entry) throw new Error("Missing tested model.");
      return entry.model;
    };
    const requestBody = (input: RequestInfo | URL, init?: RequestInit) =>
      new Request(input, init).json() as Promise<Record<string, unknown>>;
    const runConfig = {
      role: "orchestrator",
      model: "target",
      system: prompt,
      prompt,
      effort: "high",
      maxSteps: 3,
    } as const;

    it("generates a plain reply", async () => {
      const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json(fixture.text));
      const result = await generateText({ model: model(fetch), prompt, maxRetries: 0 });
      expect(result.text).toBe("Tools completed.");
      expect(fetch).toHaveBeenCalledOnce();
    });

    it("handles a single call, multiple calls and tool-result continuation", async () => {
      const responses = [fixture.single, fixture.multiple, fixture.text];
      const sent: Record<string, unknown>[] = [];
      const fetch: typeof globalThis.fetch = async (input, init) => {
        sent.push(await requestBody(input, init));
        const next = responses.shift();
        if (next === undefined) throw new Error("Unexpected request in fixture scenario.");
        return Response.json(next);
      };
      const execute = vi.fn(({ value }: { value: number }) => `fixture-${value}`);
      const records: ModelRecord[] = [];
      await new ModelConnector(catalog(fetch), new ManualClock("2000-01-01T00:00:00Z")).run({
        ...runConfig,
        tools: {
          echo: tool({
            description: "Echo the fixture number.",
            inputSchema: jsonSchema<{ value: number }>({
              type: "object",
              properties: { value: { type: "number" } },
              required: ["value"],
            }),
            execute,
          }),
        },
        record: (value) => records.push(value),
      });
      expect(sent).toHaveLength(3);
      expect(execute.mock.calls.map(([input]) => input.value).sort()).toEqual([1, 2, 3]);
      expect(JSON.stringify(sent[1]?.messages)).toContain("fixture-1");
      for (const value of [1, 2, 3])
        expect(JSON.stringify(sent[2]?.messages)).toContain(`fixture-${value}`);
      expect(records).toMatchObject([
        { finishReason: "tool-calls", toolCallIds: ["call-fixture-1"] },
        { finishReason: "tool-calls", toolCallIds: ["call-fixture-2", "call-fixture-3"] },
        { finishReason: "stop", text: "Tools completed." },
      ]);
    });

    it(`uses its structured-output behavior (${json})`, async () => {
      const seen: Record<string, unknown>[] = [];
      const fetch: typeof globalThis.fetch = async (input, init) => {
        seen.push(await requestBody(input, init));
        return Response.json(fixture.json);
      };
      const pending = generateText({
        model: model(fetch),
        prompt: "Return the answer as JSON.",
        maxRetries: 0,
        output: Output.object({ schema }),
      });
      if (json === "unsupported") {
        await expect(pending).rejects.toSatisfy((error: unknown) =>
          UnsupportedFunctionalityError.isInstance(error),
        );
        expect(seen).toHaveLength(0);
        return;
      }
      expect((await pending).output).toEqual({ answer: 42 });
      expect(seen).toHaveLength(1);
      const body = seen[0];
      if (messages) {
        expect(body?.output_config).toMatchObject({ format: { type: "json_schema" } });
      } else {
        expect(body?.response_format).toMatchObject({
          type: json === "lowered" ? "json_object" : "json_schema",
        });
        if ((id === "zai" || id === "zai-coding-plan") && json === "lowered") {
          expect(body?.response_format).toEqual({ type: "json_object" });
          const messages = body?.messages as Array<{ role: string; content: string }>;
          const marker = "Match this JSON Schema:\n";
          const instruction = messages.find(
            (message) => message.role === "system" && message.content.includes(marker),
          );
          expect(instruction).toBeDefined();
          expect(JSON.parse(instruction?.content.split(marker)[1] ?? "null")).toEqual(
            schema.jsonSchema,
          );
        }
      }
    });

    it(`uses its effort behavior (${effort})`, async () => {
      const seen: Record<string, unknown>[] = [];
      const fetch: typeof globalThis.fetch = async (input, init) => {
        seen.push(await requestBody(input, init));
        return Response.json(fixture.text);
      };
      const connector = new ModelConnector(catalog(fetch), new ManualClock("2000-01-01T00:00:00Z"));
      const record = vi.fn();
      await connector.run({ ...runConfig, tools: {}, record });
      expect(seen).toHaveLength(1);
      expect(record).toHaveBeenCalledWith(
        expect.objectContaining({ effort: effort === "supported" ? "high" : null }),
      );
      const body = seen[0];
      const level = messages
        ? (body?.output_config as { effort?: unknown } | undefined)?.effort
        : body?.reasoning_effort;
      if (effort === "supported") expect(typeof level).toBe("string");
      else expect(level).toBeUndefined();
    });

    it("streams text over a synthetic provider response", async () => {
      const fetch: typeof globalThis.fetch = async (input, init) => {
        expect((await requestBody(input, init)).stream).toBe(true);
        const data = fixture.stream
          .map(
            (part) => `${messages ? `event: ${part.type}\n` : ""}data: ${JSON.stringify(part)}\n\n`,
          )
          .join("");
        return new Response(data + (messages ? "" : "data: [DONE]\n\n"), {
          headers: { "content-type": "text/event-stream" },
        });
      };
      const result = streamText({ model: model(fetch), prompt, maxRetries: 0 });
      expect(await result.text).toBe("Stream works.");
      expect((await result.usage).outputTokens).toBe(4);
    });

    it("keeps keyless local models available and rejects missing credentials before transport", async () => {
      const fetch = vi.fn<typeof globalThis.fetch>();
      if (plan !== undefined) {
        const disabled = modelCatalog({ target: config }, { env: { [keyEnv]: key }, fetch });
        const keyless = modelCatalog(
          { target: config },
          { env: { ...approvedGeneric, [PLAN_ENABLE_ENV]: plan.id }, fetch },
        );
        for (const [catalog, reason, error] of [
          [disabled, "plan_preset_disabled", { kind: "plan_preset_disabled", statusCode: 403 }],
          [keyless, "missing_api_key", { statusCode: 401, isRetryable: false }],
        ] as const) {
          const connector = new ModelConnector(catalog, new ManualClock(0));
          expect(connector.isAvailable("target")).toBe(false);
          expect(connector.list()).toMatchObject([
            { name: "target", local: false, available: false, unavailableReason: reason },
          ]);
          if (!catalog.target) throw new Error("Missing tested plan catalog entry.");
          await expect(
            generateText({ model: catalog.target.model, prompt, maxRetries: 0 }),
          ).rejects.toMatchObject(error);
          await expect(catalog.target.model.doStream({ prompt: [] })).rejects.toMatchObject(error);
        }
        expect(fetch).not.toHaveBeenCalled();
        return;
      }
      const catalog = modelCatalog({ target: config }, { env: approvedGeneric, fetch });
      const connector = new ModelConnector(catalog, new ManualClock(0));
      expect(connector.isAvailable("target")).toBe(!keyed);
      expect(connector.list()).toMatchObject([
        {
          name: "target",
          local: !keyed,
          available: !keyed,
          ...(keyed ? { unavailableReason: "missing_api_key" } : {}),
        },
      ]);
      if (!keyed) expect(catalog.target?.unavailableReason).toBeUndefined();

      const unavailable = keyed
        ? catalog
        : modelCatalog(
            { target: ModelConfig.parse({ adapter: id, modelId, apiKeyEnv: genericKey }) },
            { env: {}, fetch },
          );
      const configured = unavailable.target;
      if (!configured) throw new Error("Missing tested catalog entry.");
      expect(configured).toMatchObject({ local: !keyed, unavailableReason: "missing_api_key" });
      await expect(
        generateText({ model: configured.model, prompt, maxRetries: 0 }),
      ).rejects.toMatchObject({ statusCode: 401, isRetryable: false });
      await expect(configured.model.doStream({ prompt: [] })).rejects.toMatchObject({
        statusCode: 401,
        isRetryable: false,
      });
      expect(fetch).not.toHaveBeenCalled();
    });

    it.each([
      [429, "rate_limit_error", "rate_limit_exceeded"],
      [400, "invalid_request_error", "context_length_exceeded"],
    ])("preserves the provider error status %i without fallback", async (status, type, code) => {
      const fetch = vi.fn<typeof globalThis.fetch>(async () =>
        Response.json(
          messages
            ? { type: "error", error: { type, code, message: "Synthetic request rejection." } }
            : { error: { type, code, message: "Synthetic request rejection." } },
          { status, headers: { "Retry-After": "0" } },
        ),
      );
      try {
        await generateText({ model: model(fetch), prompt, maxRetries: 0 });
        throw new Error("Fixture error did not fail.");
      } catch (error) {
        expect(describeError(error)).toMatchObject({ statusCode: status });
      }
      expect(fetch).toHaveBeenCalledOnce();
    });

    it("honors expressly selected fallback without silently selecting it on an error", async () => {
      const selection = decideWorkerCall(
        {
          issueId: "iss_00000000000000000000000000",
          branch: null,
          branchPushed: false,
          sessions: [],
        },
        { caller: "orchestrator", role: "worker", model: "allowed-fallback" },
        {
          defaultModel: "primary",
          fallbackModels: ["allowed-fallback"],
          effort: { default: "medium", allowed: ["medium"] },
        },
        new Map(),
        { openSessions: 0, maxConcurrent: 1 },
      );
      if (!selection.ok || selection.value.kind !== "open")
        throw new Error("Fallback not selected.");
      expect(selection.value.model).toBe("allowed-fallback");
      const selectedFetch = vi.fn<typeof globalThis.fetch>(async () => Response.json(fixture.text));
      const primaryFetch = vi.fn<typeof globalThis.fetch>(async () =>
        Response.json({ error: { message: "Invalid sample." } }, { status: 400 }),
      );
      const connector = new ModelConnector(
        {
          ...modelCatalog({ primary: config }, { env, fetch: primaryFetch }),
          ...modelCatalog({ "allowed-fallback": config }, { env, fetch: selectedFetch }),
        },
        new ManualClock("2000-01-01T00:00:00Z"),
      );
      const record = vi.fn();
      await expect(
        connector.run({ ...runConfig, model: "primary", tools: {}, record }),
      ).rejects.toThrow();
      expect(primaryFetch).toHaveBeenCalledOnce();
      expect(selectedFetch).not.toHaveBeenCalled();
      await connector.run({ ...runConfig, model: selection.value.model, tools: {}, record });
      expect(selectedFetch).toHaveBeenCalledOnce();
    });
  },
);
