import { randomUUID } from "node:crypto";
import { type BigIntStats, readFileSync } from "node:fs";
import {
  chmod,
  link,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  formatBenchmark,
  formatLiveRows,
  liveExitCode,
  runBenchmark,
  runBenchmarkToFile,
  runLiveDiagnostics,
  saveBenchmark,
} from "../src/models/diagnostics.js";
import { PLAN_ADAPTERS } from "../src/models/plans.js";

vi.mock("node:fs/promises", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return { ...fs, link: vi.fn(fs.link), lstat: vi.fn(fs.lstat), rm: vi.fn(fs.rm) };
});

// Exercise the real SDK fullStream. The OpenAI-compatible transport maps
// unrecognized wire reasons to "other", so inject the normalized provider
// finish part rather than pretending a wire string will reach fullStream.
vi.mock("@ai-sdk/openai-compatible", async (importOriginal) => {
  const sdk = await importOriginal<typeof import("@ai-sdk/openai-compatible")>();
  return {
    ...sdk,
    createOpenAICompatible: (options: Parameters<typeof sdk.createOpenAICompatible>[0]) => {
      const provider = sdk.createOpenAICompatible(options);
      return Object.assign((modelId: string) => {
        const model = provider(modelId);
        if (modelId === "fixture-generate-interrupted") {
          const doGenerate = model.doGenerate.bind(model);
          model.doGenerate = async (input) => ({
            ...(await doGenerate(input)),
            finishReason: { unified: "interrupted", raw: undefined },
          });
        }
        if (modelId !== "fixture-interrupted") return model;
        const doStream = model.doStream.bind(model);
        type Stream = Awaited<ReturnType<typeof doStream>>["stream"];
        type Part = Stream extends ReadableStream<infer Value> ? Value : never;
        model.doStream = async (input) => {
          const result = await doStream(input);
          return {
            ...result,
            stream: result.stream.pipeThrough(
              new TransformStream<Part, Part>({
                transform(part, controller) {
                  controller.enqueue(
                    part.type === "finish"
                      ? { ...part, finishReason: { unified: "interrupted", raw: undefined } }
                      : part,
                  );
                },
              }),
            ),
          };
        };
        return model;
      }, provider);
    },
  };
});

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

function fakeMetadata(change: (path: string, stat: BigIntStats) => void) {
  return vi.mocked(lstat).mockImplementation((async (...args) => {
    const fs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    const entry = await fs.lstat(...args);
    if (typeof entry?.ino === "bigint") change(String(args[0]), entry as BigIntStats);
    return entry;
  }) as typeof lstat);
}

describe("live adapter diagnostics", () => {
  it("marks every unconfigured provider as missing its key without making a request", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    const rows = await runLiveDiagnostics({ env: {}, fetch });
    expect(rows).toHaveLength(42);
    expect(new Set(rows.map(({ provider }) => provider))).toEqual(
      new Set([
        "anthropic",
        "zai",
        "minimax",
        "stepfun",
        "qwencloud",
        "openai-compatible",
        ...Object.keys(PLAN_ADAPTERS),
      ]),
    );
    expect(
      rows.every(
        (row) =>
          row.status ===
            (Object.hasOwn(PLAN_ADAPTERS, row.provider) ? "비활성" : "건너뜀(키 없음)") &&
          row.latencyMs === null,
      ),
    ).toBe(true);
    expect(fetch).not.toHaveBeenCalled();
    expect(liveExitCode(rows)).toBe(0);
  });

  it.each(Object.values(PLAN_ADAPTERS))(
    "keeps $id off even with a key and only probes the selected enabled preset",
    async ({ id, plan, apiKeyEnv, defaultBaseURL, protocol }) => {
      if (!plan || !apiKeyEnv) throw new Error("Missing plan fixture");
      const key = plan.id === "qwen-token-plan" ? `sk-sp-${randomUUID()}` : randomUUID();
      const fetch = vi.fn<typeof globalThis.fetch>(async () =>
        Response.json({ error: { message: "Synthetic rejection." } }, { status: 403 }),
      );
      const disabled = await runLiveDiagnostics({ adapter: id, env: { [apiKeyEnv]: key }, fetch });
      expect(disabled).toHaveLength(3);
      expect(disabled.every((row) => row.status === "비활성" && row.latencyMs === null)).toBe(true);
      expect(formatLiveRows(disabled)).toContain("비활성");
      expect(liveExitCode(disabled)).toBe(0);
      expect(fetch).not.toHaveBeenCalled();
      const keyless = await runLiveDiagnostics({
        adapter: id,
        env: { COW_PLAN_PRESETS_ENABLED: plan.id },
        fetch,
      });
      expect(keyless.every((row) => row.status === "건너뜀(키 없음)")).toBe(true);
      expect(fetch).not.toHaveBeenCalled();
      const enabled = await runLiveDiagnostics({
        adapter: id,
        env: { COW_PLAN_PRESETS_ENABLED: plan.id, [apiKeyEnv]: key },
        fetch,
      });
      expect(enabled).toHaveLength(3);
      expect(enabled.every((row) => row.provider === id && row.status === "fail")).toBe(true);
      expect(fetch).toHaveBeenCalledTimes(3);
      const expectedURL = `${defaultBaseURL}${protocol === "anthropic" ? "/messages" : "/chat/completions"}`;
      expect(fetch.mock.calls.map(([input]) => String(input))).toEqual(
        Array.from({ length: 3 }, () => expectedURL),
      );
      expect(formatLiveRows(enabled)).not.toContain(key);
    },
  );

  it("masks a disabled plan key in a PAYGO diagnostic label without fetching", async () => {
    const key = randomUUID();
    const fetch = vi.fn<typeof globalThis.fetch>();
    const rows = await runLiveDiagnostics({
      adapter: "zai",
      env: { MINIMAX_M_PLAN_API_KEY: key, COW_ADAPTER_LIVE_ZAI_MODEL: `model-${key}` },
      fetch,
    });
    expect(rows).toMatchObject(
      Array.from({ length: 3 }, () => ({
        model: "–",
        status: "건너뜀(키 없음)",
      })),
    );
    expect(formatLiveRows(rows)).not.toContain(key);
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each(["equal to", "containing"] as const)(
    "masks a model label %s any configured live key, even without its own key",
    async (kind) => {
      const elsewhere = randomUUID();
      const label = kind === "equal to" ? elsewhere : `prefix-${elsewhere}-suffix`;
      const fetch = vi.fn<typeof globalThis.fetch>();
      const rows = await runLiveDiagnostics({
        env: {
          ZAI_API_KEY: elsewhere,
          COW_ADAPTER_LIVE_ZAI_MODEL: label,
          COW_ADAPTER_LIVE_ANTHROPIC_MODEL: label,
          QWENCLOUD_API_KEY: randomUUID(),
          COW_ADAPTER_LIVE_QWENCLOUD_MODEL: label,
        },
        fetch,
      });
      expect(rows.filter(({ provider }) => provider === "anthropic")).toMatchObject(
        Array.from({ length: 3 }, () => ({ model: "–", status: "건너뜀(키 없음)" })),
      );
      expect(rows.filter(({ provider }) => provider === "qwencloud")).toMatchObject(
        Array.from({ length: 3 }, () => ({ model: "–", status: "fail" })),
      );
      expect(rows.find(({ provider }) => provider === "minimax")?.model).toBe("MiniMax-M4");
      expect(formatLiveRows(rows)).not.toContain(elsewhere);
      expect(fetch).not.toHaveBeenCalled();
    },
  );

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
  it("fails a normally ended stream after an upstream error without logging its contents", async () => {
    const sentinel = randomUUID();
    const fetch = vi.fn<typeof globalThis.fetch>(async (_input, init) => {
      const body = JSON.parse(String(init?.body)) as { stream?: boolean; tools?: unknown[] };
      if (!body.stream) return Response.json(body.tools?.length ? legacy.toolCall : legacy.text);
      const [first, ...rest] = streaming.openai.stream;
      const chunks = [first, { error: { message: sentinel, type: "upstream_error" } }, ...rest];
      const events = chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("");
      return new Response(`${events}data: [DONE]\n\n`, {
        headers: { "content-type": "text/event-stream" },
      });
    });
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const result = await runBenchmark({
        baseURL: "http://127.0.0.1:1/v1",
        modelId: "fixture",
        runs: 1,
        fetch,
      });
      expect(result.samples.at(-1)).toMatchObject({
        scenario: "stream",
        passed: false,
        firstTokenMs: null,
        tokensPerSecond: null,
      });
      expect(result.scenarios.at(-1)).toMatchObject({ passed: 0, runs: 1 });
      expect(fetch).toHaveBeenCalledTimes(3);
      expect(JSON.stringify(result)).not.toContain(sentinel);
      expect(errorLog).not.toHaveBeenCalled();
    } finally {
      errorLog.mockRestore();
    }
  });

  it.each(["bench", "live"] as const)("fails a %s stream that aborts after text", async (mode) => {
    const controller = new AbortController();
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(controller.signal);
    let streamingRequest = false;
    const fetch = vi.fn<typeof globalThis.fetch>(async (_input, init) => {
      const body = JSON.parse(String(init?.body)) as { stream?: boolean; tools?: unknown[] };
      if (!body.stream) return Response.json(body.tools?.length ? legacy.toolCall : legacy.text);
      streamingRequest = true;
      const firstEvent = `data: ${JSON.stringify(streaming.openai.stream[0])}\n\n`;
      return new Response(
        new ReadableStream<Uint8Array>({
          start(stream) {
            stream.enqueue(new TextEncoder().encode(firstEvent));
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      );
    });
    let time = 0;
    const now = () => {
      // The next clock sample after the request has started is its first text.
      if (streamingRequest && !controller.signal.aborted)
        controller.abort(new DOMException("Fixture timeout", "TimeoutError"));
      time += 10;
      return time;
    };
    const baseURL = "http://127.0.0.1:1/v1";
    try {
      if (mode === "bench") {
        const result = await runBenchmark({ baseURL, modelId: "fixture", runs: 1, fetch, now });
        expect(result.samples.at(-1)).toMatchObject({
          scenario: "stream",
          passed: false,
          firstTokenMs: null,
          tokensPerSecond: null,
        });
        expect(result.scenarios.at(-1)).toMatchObject({ passed: 0, runs: 1 });
        expect(result.medianFirstTokenMs).toBeNull();
        expect(result.medianTokensPerSecond).toBeNull();
      } else {
        const rows = await runLiveDiagnostics({
          env: {
            COW_ADAPTER_LIVE_OPENAI_API_KEY: randomUUID(),
            COW_ADAPTER_LIVE_OPENAI_BASE_URL: "https://fixture.example.test/v1",
            COW_PROVIDER_KEY_ORIGINS: JSON.stringify({
              COW_ADAPTER_LIVE_OPENAI_API_KEY: ["https://fixture.example.test"],
            }),
            COW_ADAPTER_LIVE_OPENAI_MODEL: "fixture",
          },
          adapter: "openai-compatible",
          fetch,
          now,
        });
        expect(rows.map(({ scenario, status }) => [scenario, status])).toEqual([
          ["text", "pass"],
          ["tool", "pass"],
          ["stream", "fail"],
        ]);
        expect(liveExitCode(rows)).toBe(1);
      }
      expect(fetch).toHaveBeenCalledTimes(3);
      expect(controller.signal.aborted).toBe(true);
    } finally {
      timeout.mockRestore();
    }
  });

  it.each([
    ["bench", "normalized"],
    ["bench", "wire"],
    ["live", "normalized"],
    ["live", "wire"],
  ] as const)(
    "fails a %s stream that finishes interrupted after text (%s)",
    async (mode, reason) => {
      const modelId = reason === "wire" ? "fixture-interrupted-wire" : "fixture-interrupted";
      const fetch = vi.fn<typeof globalThis.fetch>(async (_input, init) => {
        const body = JSON.parse(String(init?.body)) as { stream?: boolean; tools?: unknown[] };
        if (!body.stream) return Response.json(body.tools?.length ? legacy.toolCall : legacy.text);
        const [first, last, usage] = streaming.openai.stream;
        const finish =
          reason === "wire"
            ? {
                id: "fixture-stream",
                object: "chat.completion.chunk",
                created: 0,
                model: modelId,
                choices: [{ index: 0, delta: {}, finish_reason: "interrupted" }],
              }
            : last;
        const events = [first, finish, usage]
          .map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`)
          .join("");
        return new Response(`${events}data: [DONE]\n\n`, {
          headers: { "content-type": "text/event-stream" },
        });
      });
      const baseURL = "http://127.0.0.1:1/v1";
      let time = 0;
      const now = () => {
        time += 10;
        return time;
      };
      if (mode === "bench") {
        const result = await runBenchmark({ baseURL, modelId, runs: 1, fetch, now });
        expect(result.samples.at(-1)).toMatchObject({
          scenario: "stream",
          passed: false,
          firstTokenMs: null,
          tokensPerSecond: null,
        });
        expect(result.scenarios.at(-1)).toMatchObject({
          passed: 0,
          runs: 1,
          medianLatencyMs: null,
        });
        expect(result.medianFirstTokenMs).toBeNull();
        expect(result.medianTokensPerSecond).toBeNull();
      } else {
        const rows = await runLiveDiagnostics({
          env: {
            COW_ADAPTER_LIVE_OPENAI_API_KEY: randomUUID(),
            COW_ADAPTER_LIVE_OPENAI_BASE_URL: "https://fixture.example.test/v1",
            COW_PROVIDER_KEY_ORIGINS: JSON.stringify({
              COW_ADAPTER_LIVE_OPENAI_API_KEY: ["https://fixture.example.test"],
            }),
            COW_ADAPTER_LIVE_OPENAI_MODEL: modelId,
          },
          adapter: "openai-compatible",
          fetch,
          now,
        });
        expect(rows.map(({ scenario, status }) => [scenario, status])).toEqual([
          ["text", "pass"],
          ["tool", "pass"],
          ["stream", "fail"],
        ]);
        expect(liveExitCode(rows)).toBe(1);
      }
      expect(fetch).toHaveBeenCalledTimes(3);
    },
  );

  it.each(["normalized", "wire"] as const)(
    "rejects interrupted %s non-stream completions with text or a valid tool call",
    async (reason) => {
      const modelId = reason === "normalized" ? "fixture-generate-interrupted" : "fixture";
      const fetch = vi.fn<typeof globalThis.fetch>(async (_input, init) => {
        const body = JSON.parse(String(init?.body)) as { stream?: boolean; tools?: unknown[] };
        if (!body.stream) {
          const response = (body.tools?.length ? legacy.toolCall : legacy.text) as {
            choices: Record<string, unknown>[];
          };
          return Response.json(
            reason === "wire"
              ? {
                  ...response,
                  choices: response.choices.map((choice) => ({
                    ...choice,
                    finish_reason: "interrupted",
                  })),
                }
              : response,
          );
        }
        const events = streaming.openai.stream
          .map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`)
          .join("");
        return new Response(`${events}data: [DONE]\n\n`, {
          headers: { "content-type": "text/event-stream" },
        });
      });
      const result = await runBenchmark({
        baseURL: "http://127.0.0.1:1/v1",
        modelId,
        runs: 1,
        fetch,
      });
      expect(result.scenarios).toMatchObject([
        { scenario: "text", passed: 0, medianLatencyMs: null },
        { scenario: "tool", passed: 0, medianLatencyMs: null },
        { scenario: "stream", passed: 1 },
      ]);
      expect(result.toolSuccessPercent).toBe(0);
    },
  );

  it.each([
    [{ prompt_tokens: 12 }, null],
    [{ prompt_tokens: 12, completion_tokens: null }, null],
    [{ prompt_tokens: 12, completion_tokens: 0 }, 0],
  ] as const)("counts only a reported output token count: %j", async (usage, expected) => {
    const fetch = vi.fn<typeof globalThis.fetch>(async (_input, init) => {
      const body = JSON.parse(String(init?.body)) as { stream?: boolean; tools?: unknown[] };
      if (!body.stream) return Response.json(body.tools?.length ? legacy.toolCall : legacy.text);
      const [first, last, tail] = streaming.openai.stream;
      const events = [first, last, { ...(tail as object), usage }]
        .map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`)
        .join("");
      return new Response(`${events}data: [DONE]\n\n`, {
        headers: { "content-type": "text/event-stream" },
      });
    });
    let time = 0;
    const result = await runBenchmark({
      baseURL: "http://127.0.0.1:1/v1",
      modelId: "fixture",
      runs: 1,
      fetch,
      now: () => (time += 10),
    });
    expect(result.samples.at(-1)).toMatchObject({
      scenario: "stream",
      passed: true,
      firstTokenMs: 10,
      tokensPerSecond: expected,
    });
    expect(result.scenarios.every(({ passed }) => passed === 1)).toBe(true);
    expect(result.medianTokensPerSecond).toBe(expected);
  });

  it("refuses existing or unusable output paths before the first request", async () => {
    const directory = await mkdtemp(join(tmpdir(), "model-diagnostics-"));
    const fetch = vi.fn<typeof globalThis.fetch>();
    const options = { baseURL: "http://127.0.0.1:1/v1", modelId: "fixture", fetch };
    try {
      await writeFile(join(directory, "bench.json"), "keep");
      await expect(runBenchmarkToFile(options, "bench.json", directory)).rejects.toMatchObject({
        code: "EEXIST",
      });
      await expect(
        runBenchmarkToFile(options, "bench.json/nested.json", directory),
      ).rejects.toThrow();
      expect(fetch).not.toHaveBeenCalled();
      expect(await readFile(join(directory, "bench.json"), "utf8")).toBe("keep");
      expect(await readdir(directory)).toEqual(["bench.json"]);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it.each([0o770, 0o702, 0o1777])(
    "refuses another user writable directory mode %i before any provider request",
    async (mode) => {
      const directory = await mkdtemp(join(tmpdir(), "model-diagnostics-"));
      const fetch = vi.fn<typeof globalThis.fetch>();
      const options = { baseURL: "http://127.0.0.1:1/v1", modelId: "fixture", fetch };
      try {
        await chmod(directory, mode);
        await expect(runBenchmarkToFile(options, "bench.json", directory)).rejects.toThrow(
          /output directory must be writable only by the executing user/i,
        );
        expect(fetch).not.toHaveBeenCalled();
        expect(await readdir(directory)).toEqual([]);
      } finally {
        await chmod(directory, 0o700);
        await rm(directory, { recursive: true, force: true });
      }
    },
  );

  it.each([0o770, 0o702])(
    "refuses a writable nonsticky ancestor of the actual output directory (mode %i)",
    async (mode) => {
      const directory = await mkdtemp(join(tmpdir(), "model-diagnostics-"));
      const ancestor = join(directory, "shared");
      const output = join(ancestor, "nested", "private");
      const alias = join(directory, "alias");
      const fetch = vi.fn<typeof globalThis.fetch>();
      try {
        await mkdir(output, { recursive: true, mode: 0o700 });
        await chmod(ancestor, mode);
        await symlink(output, alias, "dir");
        await expect(
          runBenchmarkToFile(
            { baseURL: "http://127.0.0.1:1/v1", modelId: "fixture", fetch },
            join(alias, "bench.json"),
            directory,
          ),
        ).rejects.toThrow(/output directory has a writable ancestor without the sticky bit/i);
        expect(fetch).not.toHaveBeenCalled();
        expect(await readdir(output)).toEqual([]);
      } finally {
        await chmod(ancestor, 0o700);
        await rm(directory, { recursive: true, force: true });
      }
    },
  );

  it("allows a private output directory under a writable sticky ancestor", async () => {
    const directory = await mkdtemp(join(tmpdir(), "model-diagnostics-"));
    const ancestor = join(directory, "shared");
    const output = join(ancestor, "private");
    const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json(legacy.text));
    try {
      await mkdir(output, { recursive: true, mode: 0o700 });
      await chmod(ancestor, 0o1777);
      const result = await runBenchmarkToFile(
        { baseURL: "http://127.0.0.1:1/v1", modelId: "fixture", runs: 1, fetch },
        join(output, "bench.json"),
        directory,
      );
      expect(fetch).toHaveBeenCalledTimes(3);
      expect(await readdir(output)).toEqual(["bench.json"]);
      expect(JSON.parse(await readFile(join(output, "bench.json"), "utf8"))).toEqual(result);
    } finally {
      await chmod(ancestor, 0o700);
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("rejects a foreign-owned ancestor even when it is not writable by other users", async () => {
    const directory = await mkdtemp(join(tmpdir(), "model-diagnostics-"));
    const ancestor = join(await realpath(directory), "middle");
    const output = join(ancestor, "private");
    const fetch = vi.fn<typeof globalThis.fetch>();
    const foreign = BigInt((process.geteuid?.() ?? 0) + 1);
    await mkdir(output, { recursive: true, mode: 0o700 });
    const metadata = fakeMetadata((path, entry) => {
      if (path === ancestor) {
        entry.uid = foreign;
        entry.mode = (entry.mode & ~0o777n) | 0o755n;
      }
    });
    try {
      await expect(
        runBenchmarkToFile(
          { baseURL: "http://127.0.0.1:1/v1", modelId: "fixture", fetch },
          join(output, "bench.json"),
          directory,
        ),
      ).rejects.toThrow(/ancestor not owned by root or the executing user/i);
      expect(fetch).not.toHaveBeenCalled();
      expect(await readdir(output)).toEqual([]);
    } finally {
      metadata.mockReset();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it.each(["dev", "ino"] as const)(
    "refuses publication and checks pinned cleanup if directory %s changes",
    async (field) => {
      const directory = await mkdtemp(join(tmpdir(), "model-diagnostics-"));
      const physical = await realpath(directory);
      let collecting = false;
      const fetch = vi.fn<typeof globalThis.fetch>(async () => {
        collecting = true;
        return Response.json(legacy.text);
      });
      const metadata = fakeMetadata((path, entry) => {
        if (collecting && path === physical) entry[field] += 1n;
      });
      try {
        await expect(
          runBenchmarkToFile(
            { baseURL: "http://127.0.0.1:1/v1", modelId: "fixture", runs: 1, fetch },
            "bench.json",
            directory,
          ),
        ).rejects.toThrow(/output directory changed/i);
        expect(fetch).toHaveBeenCalledTimes(3);
        const names = await readdir(directory);
        expect(names).not.toContain("bench.json");
        if (process.platform === "linux") expect(names).toEqual([]);
      } finally {
        metadata.mockReset();
        await rm(directory, { recursive: true, force: true });
      }
    },
  );

  it("reports a post-publication directory change without removing the report", async () => {
    const directory = await mkdtemp(join(tmpdir(), "model-diagnostics-"));
    const physical = await realpath(directory);
    const target = join(physical, "bench.json");
    let published = false;
    const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json(legacy.text));
    const fs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    const publication = vi.mocked(link).mockImplementationOnce(async (source, destination) => {
      await fs.link(source, destination);
      published = true;
    });
    const metadata = fakeMetadata((path, entry) => {
      if (published && path === physical) entry.ino += 1n;
    });
    try {
      await expect(
        runBenchmarkToFile(
          { baseURL: "http://127.0.0.1:1/v1", modelId: "fixture", runs: 1, fetch },
          "bench.json",
          directory,
        ),
      ).rejects.toThrow(
        /was published in the original directory as "bench.json", but the directory changed/,
      );
      expect(publication).toHaveBeenCalledOnce();
      expect(await readFile(target, "utf8")).toContain('"fixture"');
      if (process.platform === "linux") expect(await readdir(directory)).toEqual(["bench.json"]);
    } finally {
      publication.mockClear();
      metadata.mockReset();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("does not remove a staging entry whose identity cannot be verified", async () => {
    const directory = await mkdtemp(join(tmpdir(), "model-diagnostics-"));
    const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json(legacy.text));
    let stageReads = 0;
    const metadata = fakeMetadata((path, entry) => {
      if (path.includes(".cow-bench-") && ++stageReads === 2) entry.ino += 1n;
    });
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await runBenchmarkToFile(
        { baseURL: "http://127.0.0.1:1/v1", modelId: "fixture", runs: 1, fetch },
        "bench.json",
        directory,
      );
      expect(await readdir(directory)).toEqual([
        expect.stringMatching(/^\.cow-bench-.*\.tmp$/),
        "bench.json",
      ]);
      expect(warning).toHaveBeenCalledOnce();
    } finally {
      warning.mockRestore();
      metadata.mockReset();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("keeps the published report successful when staging cleanup fails", async () => {
    const directory = await mkdtemp(join(tmpdir(), "model-diagnostics-"));
    const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json(legacy.text));
    const cleanup = vi.mocked(rm).mockRejectedValueOnce(new Error("Fixture cleanup failure"));
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const result = await runBenchmarkToFile(
        { baseURL: "http://127.0.0.1:1/v1", modelId: "fixture", runs: 1, fetch },
        "bench.json",
        directory,
      );
      const staged = (await readdir(directory)).find((name) => name.startsWith(".cow-bench-"));
      expect(staged).toMatch(/^\.cow-bench-.*\.tmp$/);
      expect(warning).toHaveBeenCalledOnce();
      expect(warning).toHaveBeenCalledWith(
        expect.stringContaining(join(await realpath(directory), staged ?? "")),
      );
      expect(await readFile(join(directory, "bench.json"), "utf8")).toBe(
        await readFile(join(directory, staged ?? ""), "utf8"),
      );
      expect(JSON.parse(await readFile(join(directory, "bench.json"), "utf8"))).toEqual(result);
    } finally {
      cleanup.mockReset();
      warning.mockRestore();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("preserves the primary failure before publication when staging cleanup also fails", async () => {
    const directory = await mkdtemp(join(tmpdir(), "model-diagnostics-"));
    const fetch = vi.fn<typeof globalThis.fetch>();
    const cleanup = vi.mocked(rm).mockRejectedValueOnce(new Error("Fixture cleanup failure"));
    try {
      await expect(
        runBenchmarkToFile(
          { baseURL: "http://127.0.0.1:1/v1", modelId: "fixture", runs: 0, fetch },
          "bench.json",
          directory,
        ),
      ).rejects.toThrow("Runs must be");
      expect(fetch).not.toHaveBeenCalled();
      expect(await readdir(directory)).toEqual([expect.stringMatching(/^\.cow-bench-.*\.tmp$/)]);
    } finally {
      cleanup.mockReset();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("publishes no partial report and does not overwrite a concurrent output", async () => {
    const directory = await mkdtemp(join(tmpdir(), "model-diagnostics-"));
    const final = join(directory, "bench.json");
    let calls = 0;
    const fakeFetch = vi.fn<typeof globalThis.fetch>(async () => {
      if (++calls === 1) {
        // The only file visible during collection is private staging.
        expect(await readdir(directory)).toEqual([expect.stringMatching(/^\.cow-bench-.*\.tmp$/)]);
        await writeFile(final, "other run");
      }
      return Response.json(legacy.text);
    });
    try {
      await expect(
        runBenchmarkToFile(
          { baseURL: "http://127.0.0.1:1/v1", modelId: "fixture", runs: 1, fetch: fakeFetch },
          "bench.json",
          directory,
        ),
      ).rejects.toMatchObject({ code: "EEXIST" });
      expect(calls).toBe(3);
      expect(await readFile(final, "utf8")).toBe("other run");
      expect(await readdir(directory)).toEqual(["bench.json"]);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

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
