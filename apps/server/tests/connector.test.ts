import { APICallError, jsonSchema, type LanguageModelUsage, RetryError, tool } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { describe, expect, it } from "vitest";
import { ManualClock } from "../src/clock.js";
import {
  costUsd,
  describeError,
  ModelConnector,
  type ModelRecord,
} from "../src/models/connector.js";
import { scriptedModel } from "./helpers.js";

function usage(
  inputTokens: number | undefined,
  outputTokens: number | undefined,
  details: Partial<LanguageModelUsage["inputTokenDetails"]> = {},
): LanguageModelUsage {
  return {
    inputTokens,
    outputTokens,
    totalTokens: undefined,
    inputTokenDetails: {
      noCacheTokens: undefined,
      cacheReadTokens: undefined,
      cacheWriteTokens: undefined,
      ...details,
    },
    outputTokenDetails: { textTokens: undefined, reasoningTokens: undefined },
  };
}

function apiError(statusCode: number | undefined, message = "provider said no") {
  return new APICallError({
    message,
    url: "https://provider.example.test/v1/messages",
    requestBodyValues: {},
    ...(statusCode === undefined ? {} : { statusCode }),
    isRetryable: false,
  });
}

describe("costUsd", () => {
  const price = { inputPerMTok: 3, outputPerMTok: 15 };

  it("is null without a price or without token counts", () => {
    expect(costUsd(usage(1000, 500), undefined)).toBeNull();
    expect(costUsd(usage(undefined, 500), price)).toBeNull();
    expect(costUsd(usage(1000, undefined), price)).toBeNull();
  });

  it("prices input and output per million tokens", () => {
    expect(costUsd(usage(1000, 500), price)).toBe(0.0105);
    expect(costUsd(usage(0, 0), price)).toBe(0);
  });

  it("prices cached input at its own price, else at the input price", () => {
    const cached = usage(1000, 0, {
      noCacheTokens: 300,
      cacheReadTokens: 600,
      cacheWriteTokens: 100,
    });
    expect(costUsd(cached, { ...price, cacheReadPerMTok: 0.3, cacheWritePerMTok: 3.75 })).toBe(
      0.001455,
    );
    expect(costUsd(cached, price)).toBe(0.003);
    // Without a no-cache count the rest of the input is plain input.
    const partial = usage(1000, 0, { cacheReadTokens: 600 });
    expect(costUsd(partial, { ...price, cacheReadPerMTok: 0.3 })).toBe(0.00138);
  });
});

describe("describeError", () => {
  it("sorts provider errors by status", () => {
    expect(describeError(apiError(401))).toMatchObject({ errorKind: "auth", statusCode: 401 });
    expect(describeError(apiError(403))).toMatchObject({ errorKind: "auth" });
    expect(describeError(apiError(429))).toMatchObject({ errorKind: "rate_limit" });
    expect(describeError(apiError(504))).toMatchObject({ errorKind: "timeout" });
    expect(describeError(apiError(503))).toMatchObject({ errorKind: "provider" });
    expect(describeError(apiError(400))).toMatchObject({ errorKind: "request" });
    const unreachable = describeError(apiError(undefined));
    expect(unreachable.errorKind).toBe("provider");
    expect(unreachable).not.toHaveProperty("statusCode");
  });

  it("judges a retried call by its last error", () => {
    const retried = new RetryError({
      message: "Failed after 3 attempts.",
      reason: "maxRetriesExceeded",
      errors: [apiError(503), apiError(429)],
    });
    expect(describeError(retried)).toMatchObject({ errorKind: "rate_limit", statusCode: 429 });
  });

  it("knows timeouts and leaves the rest as other", () => {
    const aborted = new Error("aborted");
    aborted.name = "AbortError";
    expect(describeError(aborted).errorKind).toBe("timeout");
    expect(describeError(new Error("something else")).errorKind).toBe("other");
    expect(describeError("not an error")).toEqual({
      error: "The model call failed.",
      errorKind: "other",
    });
  });

  it("masks secrets and shortens the message", () => {
    const key = `sk-ant-${"a1B2c3D4".repeat(4)}`;
    const masked = describeError(apiError(401, `bad key ${key}`));
    expect(masked.error).not.toContain(key);
    expect(masked.error).toContain("<SECRET>");
    expect(describeError(new Error("x".repeat(2000))).error).toHaveLength(500);
  });
});

describe("ModelConnector", () => {
  const echo = tool({
    description: "Echo",
    inputSchema: jsonSchema<unknown>({ type: "object", properties: {} }),
    execute: async () => ({ ok: true }),
  });

  it("records each call with provider, model, tokens, cost and time", async () => {
    const clock = new ManualClock("2026-12-04T06:00:00Z");
    const { model } = scriptedModel(
      [
        { calls: [{ name: "echo", input: {} }] },
        () => {
          clock.advance(250);
          return { text: "done" };
        },
      ],
      "frontier",
    );
    const connector = new ModelConnector(
      {
        coordinator: { model },
        orchestrator: { model, price: { inputPerMTok: 3, outputPerMTok: 15 } },
      },
      clock,
    );
    const records: ModelRecord[] = [];
    await connector.run({
      role: "orchestrator",
      system: "system",
      prompt: "prompt",
      tools: { echo },
      maxSteps: 4,
      record: (entry) => records.push(entry),
    });

    expect(records).toEqual([
      {
        step: 0,
        provider: "test",
        model: "frontier",
        inputTokens: 10,
        outputTokens: 5,
        cacheReadTokens: null,
        cacheWriteTokens: null,
        costUsd: 0.000105,
        durationMs: 0,
        finishReason: "tool-calls",
        toolCallIds: ["call_frontier_1"],
      },
      expect.objectContaining({
        step: 1,
        durationMs: 250,
        finishReason: "stop",
        toolCallIds: [],
        text: "done",
      }),
    ]);
  });

  it("records no cost for a role without a price", async () => {
    const clock = new ManualClock("2026-12-04T06:00:00Z");
    const { model } = scriptedModel([{ text: "ok" }]);
    const connector = new ModelConnector(
      { coordinator: { model }, orchestrator: { model } },
      clock,
    );
    const records: ModelRecord[] = [];
    await connector.run({
      role: "coordinator",
      system: "s",
      prompt: "p",
      tools: {},
      maxSteps: 2,
      record: (entry) => records.push(entry),
    });
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ costUsd: null, inputTokens: 10 });
  });

  it("records where a failed call broke, then throws", async () => {
    const clock = new ManualClock("2026-12-04T06:00:00Z");
    const broken = new MockLanguageModelV4({
      provider: "anthropic.messages",
      modelId: "broken",
      doGenerate: async () => {
        throw apiError(401, "invalid x-api-key");
      },
    });
    const { model } = scriptedModel([]);
    const connector = new ModelConnector(
      { coordinator: { model: broken }, orchestrator: { model } },
      clock,
    );
    const records: ModelRecord[] = [];
    await expect(
      connector.run({
        role: "coordinator",
        system: "s",
        prompt: "p",
        tools: {},
        maxSteps: 2,
        record: (entry) => records.push(entry),
      }),
    ).rejects.toThrow("invalid x-api-key");
    expect(records).toEqual([
      {
        provider: "anthropic.messages",
        model: "broken",
        error: "invalid x-api-key",
        errorKind: "auth",
        statusCode: 401,
      },
    ]);
  });
});
