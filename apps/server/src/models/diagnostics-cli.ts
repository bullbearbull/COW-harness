import process from "node:process";
import { parseArgs } from "node:util";
import {
  DiagnosticsInputError,
  formatBenchmark,
  formatLiveRows,
  liveExitCode,
  runBenchmark,
  runLiveDiagnostics,
  saveBenchmark,
} from "./diagnostics.js";

async function main(): Promise<void> {
  // Provider SDK warnings can include arbitrary model or request metadata.
  (globalThis as { AI_SDK_LOG_WARNINGS?: boolean }).AI_SDK_LOG_WARNINGS = false;
  const [mode, ...argv] = process.argv.slice(2);
  const args = argv[0] === "--" ? argv.slice(1) : argv;
  if (mode === "live") {
    const { values } = parseArgs({ args, options: { adapter: { type: "string" } } });
    const rows = await runLiveDiagnostics({ env: process.env, adapter: values.adapter });
    console.log(formatLiveRows(rows));
    process.exitCode = liveExitCode(rows);
    return;
  }
  if (mode === "bench") {
    const { values } = parseArgs({
      args,
      options: {
        "base-url": { type: "string" },
        model: { type: "string" },
        runs: { type: "string" },
        out: { type: "string" },
      },
    });
    if (!values["base-url"] || !values.model) {
      throw new DiagnosticsInputError("Provide --base-url and --model.");
    }
    const runs = values.runs === undefined ? undefined : Number(values.runs);
    const result = await runBenchmark({ baseURL: values["base-url"], modelId: values.model, runs });
    await saveBenchmark(
      result,
      values.out ?? `adapters-bench-${Date.now()}.json`,
      process.env.INIT_CWD ?? process.cwd(),
    );
    console.log(formatBenchmark(result));
    process.exitCode = result.scenarios.some((row) => row.passed < row.runs) ? 1 : 0;
    return;
  }
  throw new DiagnosticsInputError("Choose live or bench.");
}

main().catch((error: unknown) => {
  console.error(
    error instanceof DiagnosticsInputError
      ? error.message
      : "Adapter diagnostics could not be completed. Check the arguments and use a new output path.",
  );
  process.exitCode = 1;
});
