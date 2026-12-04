import process from "node:process";
import { planDiagnosticRows } from "./plans.js";

const args = process.argv.slice(2);
const usage = "Usage: pnpm --filter @cow-harness/server plans:check [--json]";
if (args.includes("--help")) console.log(usage);
else if (args.some((arg) => arg !== "--json")) {
  console.error(usage);
  process.exitCode = 2;
} else {
  const rows = planDiagnosticRows();
  if (args.includes("--json")) console.log(JSON.stringify(rows, null, 2));
  else console.table(rows.map((row) => ({ ...row, models: row.models.join(", ") })));
}
