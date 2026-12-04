import { randomUUID } from "node:crypto";
import { type BigIntStats, constants } from "node:fs";
import { link, lstat, mkdir, open, realpath, rm, stat } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { generateText, jsonSchema, streamText, tool } from "ai";
import { getAdapter, providerBaseURL } from "./adapters.js";
import type { ModelEntry } from "./connector.js";
import { enabledPlanPresets, PLAN_ADAPTERS, type PlanPreset, planModels } from "./plans.js";
import { ModelConfig, modelCatalog } from "./providers.js";

type Model = ModelEntry["model"];
type Env = Readonly<Record<string, string | undefined>>;

export const DIAGNOSTIC_SCENARIOS = ["text", "tool", "stream"] as const;
type Scenario = (typeof DIAGNOSTIC_SCENARIOS)[number];
type Status = "pass" | "fail" | "건너뜀(키 없음)" | "비활성";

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

type LivePreset = {
  adapter: string;
  model: string;
  keyEnv: string;
  modelEnv?: string;
  plan?: PlanPreset;
};

const LIVE_PRESETS: readonly LivePreset[] = [
  ...LIVE_DEFAULTS,
  ...Object.values(PLAN_ADAPTERS).flatMap(({ id, plan, apiKeyEnv }) => {
    const model = plan === undefined ? undefined : planModels(plan.id)[0];
    return plan !== undefined && apiKeyEnv !== undefined && model !== undefined
      ? [{ adapter: id, model, keyEnv: apiKeyEnv, plan }]
      : [];
  }),
];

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

function interrupted(result: { finishReason: string; rawFinishReason?: string | undefined }) {
  return result.finishReason === "interrupted" || result.rawFinishReason === "interrupted";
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
          (part.type === "finish" && interrupted(part))
        )
          failed = true;
        if (part.type === "text-delta" && first === null && part.text.trim().length > 0)
          first = now();
        if (part.type === "finish-step") {
          // One generation step: the pinned SDK can synthesize a normalized zero.
          // Raw usage distinguishes an explicitly reported zero from an absent count.
          const reported = part.usage.raw?.completion_tokens ?? part.usage.raw?.output_tokens;
          tokens = typeof reported === "number" ? reported : undefined;
        }
      }
      passed = first !== null && !failed;
    } else if (scenario === "tool") {
      const result = await generateText({
        ...options,
        prompt: "Call the echo function exactly once with the text ping. Do not answer in prose.",
        tools: { echo: echoTool },
      });
      const firstCall = result.toolCalls[0];
      passed =
        !interrupted(result) &&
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
      passed = !interrupted(result) && result.text.trim().length > 0;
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
  const selected = LIVE_PRESETS.filter(
    (entry) =>
      adapter === undefined ||
      entry.adapter === adapter ||
      (entry.plan === undefined && `${entry.adapter}-anthropic` === adapter),
  );
  if (selected.length === 0 || (adapter !== undefined && !getAdapter(adapter)))
    throw new DiagnosticsInputError("Choose a documented remote adapter preset.");
  let enabled: ReturnType<typeof enabledPlanPresets>;
  try {
    enabled = enabledPlanPresets(env);
  } catch (error) {
    // The shared parser uses fixed public IDs, never the raw setting.
    throw new DiagnosticsInputError(
      error instanceof Error ? error.message : "Invalid plan setting.",
    );
  }
  const liveKeys = LIVE_PRESETS.flatMap(({ keyEnv }) => {
    const key = env[keyEnv]?.trim();
    return key ? [key] : [];
  });
  const rows: LiveRow[] = [];
  for (const entry of selected) {
    const id = adapter ?? entry.adapter;
    const key = env[entry.keyEnv]?.trim();
    const modelId = (entry.modelEnv === undefined ? undefined : env[entry.modelEnv]) ?? entry.model;
    const configured =
      validModel(modelId) && !liveKeys.some((liveKey) => modelId.includes(liveKey));
    const display = configured ? modelId : "–";
    const disabled = entry.plan !== undefined && !enabled.has(entry.plan.id);
    if (disabled || !key) {
      for (const scenario of DIAGNOSTIC_SCENARIOS)
        rows.push({
          provider: id,
          model: display,
          scenario,
          status: disabled ? "비활성" : "건너뜀(키 없음)",
          latencyMs: null,
        });
      continue;
    }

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
        model = modelCatalog({ live: config }, { env, fetch }).live?.model;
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

function sameIdentity(actual: BigIntStats, expected: BigIntStats): boolean {
  return actual.dev === expected.dev && actual.ino === expected.ino;
}

async function sameDirectory(
  path: string,
  expected: BigIntStats,
  follow = false,
): Promise<boolean> {
  try {
    const actual = follow
      ? await stat(path, { bigint: true })
      : await lstat(path, { bigint: true });
    return actual.isDirectory() && sameIdentity(actual, expected);
  } catch {
    return false;
  }
}

function changedDirectory() {
  return new DiagnosticsInputError("The benchmark output directory changed during collection.");
}

async function sameStaging(path: string, expected: BigIntStats): Promise<boolean> {
  try {
    const actual = await lstat(path, { bigint: true });
    return actual.isFile() && sameIdentity(actual, expected);
  } catch {
    return false;
  }
}

async function cleanStaging(path: string, expected: BigIntStats): Promise<boolean> {
  try {
    if (!(await sameStaging(path, expected))) return false;
    await rm(path, { force: true });
    return true;
  } catch {
    return false;
  }
}

async function writeReport(
  out: string,
  cwd: string,
  collect: () => Promise<BenchResult>,
): Promise<BenchResult> {
  const requested = resolve(cwd, out);
  const requestedParent = dirname(requested);
  await mkdir(requestedParent, { recursive: true, mode: 0o700 });
  // Validate the physical directory, including the owners of any sticky ancestors.
  const parent = await realpath(requestedParent);
  const reportName = basename(requested);
  const path = join(parent, reportName);
  try {
    await lstat(path);
    throw Object.assign(new DiagnosticsInputError("Benchmark output path already exists."), {
      code: "EEXIST",
    });
  } catch (error) {
    if (!error || typeof error !== "object" || !("code" in error) || error.code !== "ENOENT")
      throw error;
  }
  const directory = await lstat(parent, { bigint: true });
  const uid = process.geteuid?.();
  const effectiveUser = uid === undefined ? undefined : BigInt(uid);
  if (
    !directory.isDirectory() ||
    (directory.mode & 0o022n) !== 0n ||
    (effectiveUser !== undefined && directory.uid !== effectiveUser)
  ) {
    throw new DiagnosticsInputError(
      "The benchmark output directory must be writable only by the executing user.",
    );
  }
  for (let child = parent, ancestor = dirname(child); child !== ancestor; ) {
    const entry = await lstat(ancestor, { bigint: true });
    if (
      !entry.isDirectory() ||
      (effectiveUser !== undefined && entry.uid !== 0n && entry.uid !== effectiveUser)
    ) {
      throw new DiagnosticsInputError(
        "The benchmark output directory has an ancestor not owned by root or the executing user.",
      );
    }
    if ((entry.mode & 0o022n) !== 0n && (entry.mode & 0o1000n) === 0n)
      throw new DiagnosticsInputError(
        "The benchmark output directory has a writable ancestor without the sticky bit.",
      );
    child = ancestor;
    ancestor = dirname(child);
  }

  // Keep the original Linux directory reachable for cleanup even if its name
  // changes. Elsewhere only use the original pathname after checking identity.
  const pin =
    process.platform === "linux"
      ? await open(parent, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
      : undefined;
  try {
    if (pin !== undefined && !sameIdentity(await pin.stat({ bigint: true }), directory))
      throw changedDirectory();
    const fdPath = pin === undefined ? undefined : `/proc/self/fd/${pin.fd}`;
    const anchored =
      fdPath !== undefined && (await sameDirectory(fdPath, directory, true)) ? fdPath : undefined;
    if (!(await sameDirectory(parent, directory))) throw changedDirectory();

    const stageName = `.cow-bench-${randomUUID()}.tmp`;
    const temporary = join(anchored ?? parent, stageName);
    const handle = await open(temporary, "wx", 0o600);
    let staged: BigIntStats | undefined;
    let result: BenchResult;
    let current: boolean;
    let published = false;
    try {
      staged = await handle.stat({ bigint: true });
      result = await collect();
      await handle.writeFile(`${JSON.stringify(result, null, 2)}\n`);
      if (!(await sameStaging(temporary, staged)))
        throw new DiagnosticsInputError("The benchmark staging file changed during collection.");
      if (!(await sameDirectory(parent, directory))) throw changedDirectory();
      // A same-directory hard link is atomic and does not clobber another report.
      await link(temporary, join(anchored ?? parent, reportName));
      published = true;
    } finally {
      // Check both directory and staging identity: never remove a replacement.
      current = await sameDirectory(parent, directory);
      const cleanupParent =
        anchored !== undefined && (await sameDirectory(anchored, directory, true))
          ? anchored
          : current
            ? parent
            : undefined;
      const cleaned =
        cleanupParent !== undefined &&
        staged !== undefined &&
        (await cleanStaging(join(cleanupParent, stageName), staged));
      // Keeping the staging descriptor open until now also prevents inode reuse.
      await handle.close().catch(() => {});
      if (!cleaned && published && current)
        console.warn(
          `Benchmark report saved, but staging cleanup failed: ${JSON.stringify(join(parent, stageName))}`,
        );
    }
    if (!current)
      throw new DiagnosticsInputError(
        `The benchmark report was published in the original directory as ${JSON.stringify(reportName)}, but the directory changed. Its former path was ${JSON.stringify(path)}.`,
      );
    return result;
  } finally {
    await pin?.close().catch(() => {});
  }
}
