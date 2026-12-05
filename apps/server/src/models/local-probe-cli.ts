import process from "node:process";
import { CredentialOriginError } from "./credential-origins.js";
import { type LocalProbeRow, probeLocalModels } from "./local-probe.js";
import { ModelCatalogConfig } from "./providers.js";

const USAGE = "Usage: pnpm --filter @cow-harness/server local:probe [--capabilities] [--json]";
const INVALID_CONFIG = "COW_MODELS must contain valid model configurations and no inline keys.";

function show(check: { status: string; reason?: string; httpStatus?: number }): string {
  return [check.status, check.reason, check.httpStatus]
    .filter((value) => value !== undefined)
    .join(" ");
}

function outputTable(rows: LocalProbeRow[]): void {
  if (rows.length === 0) {
    console.log("No local models configured.");
    return;
  }
  console.table(
    rows.map(({ name, adapter, modelId, server, model, tools, json }) => ({
      name,
      adapter,
      modelId,
      server: show(server),
      model: show(model),
      tools: show(tools),
      json: show(json),
    })),
  );
}

async function run(): Promise<number> {
  const args = process.argv.slice(2);
  if (args.includes("--help")) {
    console.log(USAGE);
    return 0;
  }
  if (args.some((arg) => arg !== "--capabilities" && arg !== "--json")) {
    console.error(USAGE);
    return 2;
  }
  let input: unknown;
  try {
    input = JSON.parse(process.env.COW_MODELS ?? "");
  } catch {
    console.error(INVALID_CONFIG);
    return 2;
  }
  const parsed = ModelCatalogConfig.safeParse(input);
  if (!parsed.success) {
    console.error(INVALID_CONFIG);
    return 2;
  }
  const capabilities = args.includes("--capabilities");
  const rows = await probeLocalModels(parsed.data, { capabilities });
  if (args.includes("--json")) console.log(JSON.stringify(rows, null, 2));
  else outputTable(rows);
  return rows.every(
    (row) =>
      row.model.status === "listed" &&
      (!capabilities || (row.tools.status === "supported" && row.json.status === "supported")),
  )
    ? 0
    : 1;
}

try {
  process.exitCode = await run();
} catch (error) {
  // CredentialOriginError messages can name a validated variable, but never include its value or the URL.
  console.error(
    error instanceof CredentialOriginError ? error.message : "The local model probe could not run.",
  );
  process.exitCode = 2;
}
