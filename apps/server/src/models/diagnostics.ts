import { randomUUID } from "node:crypto";
import { link, lstat, mkdir, open, realpath, rm, stat } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { generateText, jsonSchema, streamText, tool } from "ai";
import { getAdapter, providerBaseURL } from "./adapters.js";
import type { ModelEntry } from "./connector.js";
import { ModelConfig, modelCatalog } from "./providers.js";

type Model = ModelEntry["model"];
type Env = Readonly<Record<string, string | undefined>>;

export const DIAGNOSTIC_SCENARIOS = ["text", "tool", "stream"] as const;
type Scenario = (typeof DIAGNOSTIC_SCENARIOS)[number];
type Status = "pass" | "fail" | "건너뜀(키 없음)";

const MAX_RUNS = 100;
const TIMEOUT_MS = 30_000;
const MAX_OUTPUT_TOKENS = 256;
const LIVE_DEFAULTS = [
  {
    adapter: "anthropic",
    model: "claude-opus-4-6",
    keyEnv: "ANTHROPIC_API_KEY",
    modelEnv: "COW_ADAPTER_LIVE_ANTHROPIC_MODEL",
  },
  {
    adapter: "zai",
    model: "glm-5.3",
    keyEnv: "ZAI_API_KEY",
    modelEnv: "COW_ADAPTER_LIVE_ZAI_MODEL",
  },
  {
    adapter: "minimax",
    model: "MiniMax-M4",
    keyEnv: "MINIMAX_API_KEY",
    modelEnv: "COW_ADAPTER_LIVE_MINIMAX_MODEL",
  },
  {
    adapter: "stepfun",
    model: "step-5",
    keyEnv: "STEPFUN_API_KEY",
    modelEnv: "COW_ADAPTER_LIVE_STEPFUN_MODEL",
  },
  {
    adapter: "qwencloud",
    model: "qwen4-max",
    keyEnv: "QWENCLOUD_API_KEY",
    modelEnv: "COW_ADAPTER_LIVE_QWENCLOUD_MODEL",
  },
  {
    adapter: "openai-compatible",
    model: "",
    keyEnv: "COW_ADAPTER_LIVE_OPENAI_API_KEY",
    modelEnv: "COW_ADAPTER_LIVE_OPENAI_MODEL",
  },
] as const;

export class DiagnosticsInputError extends Error {}

function validModel(value: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/.test(value);
}

function elapsed(value: number): number {
  return Math.round(Math.max(0, value) * 1000) / 1000;
}

export const echoTool = tool({
  description: "Echo the given short string. This diagnostic tool has no side effects.",
  inputSchema: jsonSchema<{ text: string }>({
    type: "object",
    properties: { text: { type: "string", enum: ["ping"] } },
    required: ["text"],
    additionalProperties: false,
  }),
});

interface Sample {
  scenario: Scenario;
  passed: boolean;
  latencyMs: number;
  firstTokenMs: number | null;
  tokensPerSecond: number | null;
}

async function sample(
  model: Model,
  scenario: Scenario,
  now = () => performance.now(),
): Promise<Sample> {
  const start = now();
  const options = {
    model,
    maxOutputTokens: MAX_OUTPUT_TOKENS,
    maxRetries: 0,
    abortSignal: AbortSignal.timeout(TIMEOUT_MS),
  };
  let first: number | null = null;
  let tokens: number | undefined;
  let passed = false;
  try {
    if (scenario === "stream") {
      let failed = false;
      const result = streamText({
        ...options,
        prompt: "Reply with a short greeting in plain text. Do not explain.",
        // The SDK's default error handler logs raw provider errors.
        onError: () => {
          failed = true;
        },
      });
      for await (const part of result.fullStream) {
        if (
          part.type === "error" ||
          part.type === "abort" ||
          (part.type === "finish" &&
            (part.finishReason === "interrupted" || part.rawFinishReason === "interrupted"))
        )
          failed = true;
        if (part.type === "text-delta" && first === null && part.text.trim().length > 0)
          first = now();
      }
      passed = first !== null && !failed;
      if (passed) {
        // Metrics are optional and never establish whether a stream succeeded.
        tokens = await result.usage.then(
          (usage) => usage.outputTokens,
          () => undefined,
        );
      }
    } else if (scenario === "tool") {
      const result = await generateText({
        ...options,
        prompt: "Call the echo function exactly once with the text ping. Do not answer in prose.",
        tools: { echo: echoTool },
      });
      const firstCall = result.toolCalls[0];
      passed =
        result.toolCalls.length === 1 &&
        firstCall?.toolName === "echo" &&
        !firstCall.dynamic &&
        !firstCall.invalid &&
        firstCall.input.text === "ping";
    } else {
      const result = await generateText({
        ...options,
        prompt: "Reply with a short greeting in plain text. Do not explain.",
      });
      passed = result.text.trim().length > 0;
    }
  } catch {
    // Upstream errors may contain request, response, or credential details. Keep only status.
  }
  const end = now();
  return {
    scenario,
    passed,
    latencyMs: elapsed(end - start),
    firstTokenMs: passed && first !== null ? elapsed(first - start) : null,
    tokensPerSecond:
      passed &&
      first !== null &&
      end > first &&
      tokens !== undefined &&
      Number.isFinite(tokens) &&
      tokens >= 0
        ? elapsed((tokens * 1000) / (end - first))
        : null,
  };
}

export interface LiveRow {
  provider: string;
  model: string;
  scenario: Scenario;
  status: Status;
  latencyMs: number | null;
}

interface LiveOptions {
  env: Env;
  fetch?: typeof fetch;
  adapter?: string;
  now?: () => number;
}

export async function runLiveDiagnostics({
  env,
  fetch,
  adapter,
  now,
}: LiveOptions): Promise<LiveRow[]> {
  const selected = LIVE_DEFAULTS.filter(
    (entry) =>
      adapter === undefined ||
      entry.adapter === adapter ||
      `${entry.adapter}-anthropic` === adapter,
  );
  if (selected.length === 0 || (adapter !== undefined && !getAdapter(adapter)))
    throw new DiagnosticsInputError("Choose a documented remote adapter preset.");
  const rows: LiveRow[] = [];
  for (const entry of selected) {
    const id = adapter ?? entry.adapter;
    const key = env[entry.keyEnv]?.trim();
    const modelId = env[entry.modelEnv] ?? entry.model;
    const display =
      modelId && validModel(modelId) && !(key && modelId.includes(key)) ? modelId : "–";
    if (!key) {
      for (const scenario of DIAGNOSTIC_SCENARIOS)
        rows.push({
          provider: id,
          model: display,
          scenario,
          status: "건너뜀(키 없음)",
          latencyMs: null,
        });
      continue;
    }

    const configured = validModel(modelId) && !modelId.includes(key);
    let model: Model | undefined;
    if (configured) {
      try {
        const config = ModelConfig.parse({
          adapter: id,
          modelId,
          ...(id === "openai-compatible"
            ? { baseURL: env.COW_ADAPTER_LIVE_OPENAI_BASE_URL, apiKeyEnv: entry.keyEnv }
            : {}),
        });
        model = modelCatalog({ live: config }, { env: { [entry.keyEnv]: key }, fetch }).live?.model;
      } catch {
        // Never print parse errors or transport diagnostics containing configuration.
      }
    }

    for (const scenario of DIAGNOSTIC_SCENARIOS) {
      const result = model === undefined ? undefined : await sample(model, scenario, now);
      rows.push({
        provider: id,
        model: display,
        scenario,
        status: result?.passed ? "pass" : "fail",
        latencyMs: result?.latencyMs ?? null,
      });
    }
  }
  return rows;
}

export function formatLiveRows(rows: readonly LiveRow[]): string {
  return [
    "Provider\tModel\tScenario\tResult\tLatency (ms)",
    ...rows.map((row) =>
      [row.provider, row.model, row.scenario, row.status, row.latencyMs ?? "–"].join("\t"),
    ),
  ].join("\n");
}

export function liveExitCode(rows: readonly LiveRow[]): number {
  return rows.some((row) => row.status === "fail") ? 1 : 0;
}

export interface BenchOptions {
  baseURL: string;
  modelId: string;
  runs?: number;
  now?: () => number;
  fetch?: typeof globalThis.fetch;
}

interface ScenarioSummary {
  scenario: Scenario;
  passed: number;
  runs: number;
  medianLatencyMs: number | null;
}

function median(values: readonly number[]): number | null {
  const ordered = [...values].sort((a, b) => a - b);
  const length = ordered.length;
  if (length === 0) return null;
  const upper = ordered[Math.floor(length / 2)];
  const lower = ordered[Math.floor((length - 1) / 2)];
  return upper === undefined || lower === undefined ? null : elapsed((upper + lower) / 2);
}

function present<T>(value: T | null): value is T {
  return value !== null;
}

export interface BenchResult {
  model: string;
  runs: number;
  scenarios: ScenarioSummary[];
  medianFirstTokenMs: number | null;
  medianTokensPerSecond: number | null;
  toolSuccessPercent: number;
  samples: Sample[];
}

export async function runBenchmark({
  baseURL,
  modelId,
  runs = 3,
  now,
  fetch = globalThis.fetch,
}: BenchOptions): Promise<BenchResult> {
  const url = providerBaseURL(baseURL);
  if (!url)
    throw new DiagnosticsInputError(
      "Provide an HTTP(S) base URL without credentials, query, or fragment.",
    );
  if (!validModel(modelId)) throw new DiagnosticsInputError("Provide a valid model ID.");
  if (!Number.isInteger(runs) || runs < 1 || runs > MAX_RUNS)
    throw new DiagnosticsInputError(`Runs must be an integer from 1 to ${MAX_RUNS}.`);
  const model = createOpenAICompatible({
    baseURL: url.href.replace(/\/$/, ""),
    name: "diagnostic-benchmark",
    includeUsage: true,
    fetch: (input, init) => fetch(input, { ...init, redirect: "error" }),
  })(modelId);
  const samples: Sample[] = [];
  for (let i = 0; i < runs; i++) {
    for (const scenario of DIAGNOSTIC_SCENARIOS) samples.push(await sample(model, scenario, now));
  }
  const scenarios = DIAGNOSTIC_SCENARIOS.map((scenario) => {
    const relevant = samples.filter((run) => run.scenario === scenario);
    const passed = relevant.filter((run) => run.passed);
    return {
      scenario,
      passed: passed.length,
      runs,
      medianLatencyMs: median(passed.map((run) => run.latencyMs)),
    };
  });
  return {
    model: modelId,
    runs,
    scenarios,
    medianFirstTokenMs: median(samples.map((run) => run.firstTokenMs).filter(present)),
    medianTokensPerSecond: median(samples.map((run) => run.tokensPerSecond).filter(present)),
    toolSuccessPercent: elapsed(
      (100 * samples.filter((run) => run.scenario === "tool" && run.passed).length) / runs,
    ),
    samples,
  };
}

export function formatBenchmark(result: BenchResult): string {
  const metric = (value: number | null) => value ?? "–";
  return [
    `Model: ${result.model} | Runs: ${result.runs}`,
    "Scenario\tPassed\tMedian latency (ms)",
    ...result.scenarios.map(
      (row) => `${row.scenario}\t${row.passed}/${row.runs}\t${metric(row.medianLatencyMs)}`,
    ),
    `Median first text token (ms)\t${metric(result.medianFirstTokenMs)}`,
    `Median output tokens/s\t${metric(result.medianTokensPerSecond)}`,
    `Tool success (%)\t${result.toolSuccessPercent}`,
  ].join("\n");
}

export async function saveBenchmark(result: BenchResult, out: string, cwd: string): Promise<void> {
  await writeReport(out, cwd, async () => result);
}

export function runBenchmarkToFile(
  options: BenchOptions,
  out: string,
  cwd: string,
): Promise<BenchResult> {
  return writeReport(out, cwd, () => runBenchmark(options));
}

async function writeReport(
  out: string,
  cwd: string,
  collect: () => Promise<BenchResult>,
): Promise<BenchResult> {
  const requested = resolve(cwd, out);
  const requestedParent = dirname(requested);
  await mkdir(requestedParent, { recursive: true, mode: 0o700 });
  // Validate and use the same physical directory for staging and publication.
  const parent = await realpath(requestedParent);
  const path = join(parent, basename(requested));
  try {
    await lstat(path);
    throw Object.assign(new DiagnosticsInputError("Benchmark output path already exists."), {
      code: "EEXIST",
    });
  } catch (error) {
    if (!error || typeof error !== "object" || !("code" in error) || error.code !== "ENOENT")
      throw error;
  }
  const directory = await stat(parent);
  const effectiveUser = process.geteuid?.();
  if (
    !directory.isDirectory() ||
    (directory.mode & 0o022) !== 0 ||
    (effectiveUser !== undefined && directory.uid !== effectiveUser)
  ) {
    throw new DiagnosticsInputError(
      "The benchmark output directory must be writable only by the executing user.",
    );
  }
  for (let child = parent, ancestor = dirname(child); child !== ancestor; ) {
    const { mode } = await stat(ancestor);
    if ((mode & 0o022) !== 0 && (mode & 0o1000) === 0)
      throw new DiagnosticsInputError(
        "The benchmark output directory has a writable ancestor without the sticky bit.",
      );
    child = ancestor;
    ancestor = dirname(child);
  }
  const temporary = join(parent, `.cow-bench-${randomUUID()}.tmp`);
  // Creating the private staging file also checks directory writability before any requests.
  const handle = await open(temporary, "wx", 0o600);
  let closed = false;
  let published = false;
  try {
    const result = await collect();
    await handle.writeFile(`${JSON.stringify(result, null, 2)}\n`);
    await handle.close();
    closed = true;
    // Atomically publish without clobbering a path created by a competing run.
    // Node's rename would replace an existing target; link + unlink does not.
    await link(temporary, path);
    published = true;
    return result;
  } finally {
    // The primary error (if any) is more useful than a follow-up cleanup error.
    if (!closed) await handle.close().catch(() => {});
    try {
      await rm(temporary, { force: true });
    } catch {
      if (published)
        console.warn(
          `Benchmark report saved, but staging cleanup failed: ${JSON.stringify(temporary)}`,
        );
    }
  }
}
