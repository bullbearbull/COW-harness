import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  formatBenchmark,
  formatLiveRows,
  liveExitCode,
  runBenchmark,
  runLiveDiagnostics,
  saveBenchmark,
} from "../src/models/diagnostics.js";

const legacy = JSON.parse(
  readFileSync(
    new URL("../../../fixtures/providers/openai-compatible/responses.json", import.meta.url),
    "utf8",
  ),
) as { text: unknown; toolCall: unknown };
const streaming = JSON.parse(
  readFileSync(
    new URL("../../../fixtures/providers/minimax/responses.json", import.meta.url),
    "utf8",
  ),
) as { openai: { stream: unknown[] } };

describe("live adapter diagnostics", () => {
  it("marks every unconfigured provider as missing its key without making a request", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    const rows = await runLiveDiagnostics({ env: {}, fetch });
    expect(rows).toHaveLength(18);
    expect(new Set(rows.map(({ provider }) => provider))).toEqual(
      new Set(["anthropic", "zai", "minimax", "stepfun", "qwencloud", "openai-compatible"]),
    );
    expect(rows.every((row) => row.status === "건너뜀(키 없음)" && row.latencyMs === null)).toBe(
      true,
    );
    expect(fetch).not.toHaveBeenCalled();
    expect(liveExitCode(rows)).toBe(0);
  });

  it("formats only safe columns and treats invalid keyed configuration as failure without fetching", async () => {
    const sentinel = randomUUID();
    const fetch = vi.fn<typeof globalThis.fetch>();
    const rows = await runLiveDiagnostics({
      env: { ZAI_API_KEY: sentinel, COW_ADAPTER_LIVE_ZAI_MODEL: sentinel },
      adapter: "zai-anthropic",
      fetch,
    });
    expect(formatLiveRows(rows)).toBe(
      [
        "Provider\tModel\tScenario\tResult\tLatency (ms)",
        "zai-anthropic\t–\ttext\tfail\t–",
        "zai-anthropic\t–\ttool\tfail\t–",
        "zai-anthropic\t–\tstream\tfail\t–",
      ].join("\n"),
    );
    expect(fetch).not.toHaveBeenCalled();
    expect(liveExitCode(rows)).toBe(1);
  });
});

describe("loopback adapter benchmark", () => {
  it("runs the same three scenarios repeatedly and writes only safe aggregate and sample metrics", async () => {
    const directory = await mkdtemp(join(tmpdir(), "model-diagnostics-"));
    const requests: {
      path: string | undefined;
      authorized: boolean;
      model: unknown;
      scenario: string;
    }[] = [];
    const server = createServer(async (req, res) => {
      let raw = "";
      for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw) as { stream?: boolean; tools?: unknown[]; model?: string };
      const scenario = body.stream ? "stream" : body.tools?.length ? "tool" : "text";
      requests.push({
        path: req.url,
        authorized: req.headers.authorization !== undefined,
        model: body.model,
        scenario,
      });
      if (scenario === "stream") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        for (const chunk of streaming.openai.stream)
          res.write(`data: ${JSON.stringify(chunk)}\n\n`);
        res.end("data: [DONE]\n\n");
      } else {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(scenario === "tool" ? legacy.toolCall : legacy.text));
      }
    });
    try {
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", resolve);
      });
      const address = server.address();
      if (address === null || typeof address === "string") throw new Error("No loopback listener.");
      let time = 0;
      const result = await runBenchmark({
        baseURL: `http://127.0.0.1:${address.port}/v1/`,
        modelId: "fixture-openai-compatible",
        runs: 2,
        now: () => (time += 10),
      });
      expect(requests.map((row) => row.scenario)).toEqual([
        "text",
        "tool",
        "stream",
        "text",
        "tool",
        "stream",
      ]);
      expect(
        requests.every(
          (row) =>
            row.path === "/v1/chat/completions" && !row.authorized && row.model === result.model,
        ),
      ).toBe(true);
      expect(result).toMatchObject({
        medianFirstTokenMs: 10,
        medianTokensPerSecond: 400,
        toolSuccessPercent: 100,
      });
      expect(result.scenarios.every((row) => row.passed === 2)).toBe(true);
      expect(formatBenchmark(result)).toContain("Tool success (%)\t100");
      await saveBenchmark(result, "bench.json", directory);
      const json = await readFile(join(directory, "bench.json"), "utf8");
      expect(JSON.parse(json)).toEqual(result);
      expect(json).not.toContain("127.0.0.1");
      expect(json).not.toContain("A short reply.");
      expect(json).not.toContain("Stream works.");
      await expect(saveBenchmark(result, "bench.json", directory)).rejects.toMatchObject({
        code: "EEXIST",
      });
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("rejects URL credentials, invalid run sizes, and model IDs that would inject output", async () => {
    await expect(
      runBenchmark({ baseURL: "http://ignored:credentials@127.0.0.1/v1", modelId: "fixture" }),
    ).rejects.toThrow("without credentials");
    const baseURL = "http://127.0.0.1:1/v1";
    await expect(runBenchmark({ baseURL, modelId: "fixture", runs: 0 })).rejects.toThrow(
      "Runs must be",
    );
    await expect(runBenchmark({ baseURL, modelId: "fixture\nextra" })).rejects.toThrow("model ID");
  });
});
