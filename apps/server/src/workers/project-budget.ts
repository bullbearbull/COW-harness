import { eq } from "drizzle-orm";
import type { Board, ProjectRow } from "../board.js";
import type { Clock } from "../clock.js";
import type { OpenedDatabase } from "../db/open.js";
import { projectBudgetStop } from "../db/schema.js";
import type { EventLog } from "../events/log.js";
import { PROJECT_USAGE_ROW_LIMIT } from "../models/usage-limits.js";
import { ProjectBudget } from "../settings.js";
import { budgetCycle } from "./budget-cron.js";

const GRACE_MS = 5 * 60_000;
const contributingLayers = new Set<string>(["coordinator", "orchestrator", "worker"]);

type Decimal = { units: bigint; scale: number };

function decimal(value: number): Decimal {
  const [mantissa = "0", exponent = "0"] = value.toString().split("e");
  const [whole = "0", fraction = ""] = mantissa.split(".");
  const units = BigInt(whole + fraction);
  const scale = fraction.length - Number(exponent);
  return scale < 0 ? { units: units * 10n ** BigInt(-scale), scale: 0 } : { units, scale };
}

function scaled(value: Decimal, target: number) {
  return value.units * 10n ** BigInt(target - value.scale);
}

function add(left: Decimal, right: Decimal): Decimal {
  const scale = Math.max(left.scale, right.scale);
  return { units: scaled(left, scale) + scaled(right, scale), scale };
}

function asText(value: Decimal): string {
  if (value.scale === 0) return value.units.toString();
  const digits = value.units.toString().padStart(value.scale + 1, "0");
  const right = digits.slice(-value.scale).replace(/0+$/u, "");
  return right === "" ? digits.slice(0, -value.scale) : `${digits.slice(0, -value.scale)}.${right}`;
}

function crosses(used: Decimal, allowance: number, percent: number): boolean {
  const limit = decimal(allowance);
  const fraction = decimal(percent);
  const target = { units: limit.units * fraction.units, scale: limit.scale + fraction.scale + 2 };
  const scale = Math.max(used.scale, target.scale);
  return scaled(used, scale) >= scaled(target, scale);
}

export interface ProjectBudgetUsage {
  cycleStart: string;
  unit: ProjectBudget["unit"];
  knownUsed: string;
  unknownCalls: number;
  truncated: boolean;
  thresholdPercent: number;
  thresholdReached: boolean;
}

function usage(
  db: OpenedDatabase,
  projectId: string,
  config: ProjectBudget,
  at: number,
  through = Number.MAX_SAFE_INTEGER,
): ProjectBudgetUsage {
  const cycleStart = budgetCycle(config.resetCron, at);
  if (cycleStart === null) throw new Error("Invalid project budget schedule.");
  // Read only the counters. Keep the same indexed, bounded history window as the existing ledger.
  const entries = db.sqlite
    .prepare(`SELECT
    json_type(payload, '$.costUsd') AS costType,
    json_extract(payload, '$.costUsd') AS cost,
    json_type(payload, '$.inputTokens') AS inputType,
    json_extract(payload, '$.inputTokens') AS input,
    json_type(payload, '$.outputTokens') AS outputType,
    json_extract(payload, '$.outputTokens') AS output
  FROM event WHERE project_id = ? AND type = 'model.turn' AND trust = 'relay'
    AND actor_kind IN ('coordinator','orchestrator','worker') AND seq <= ?
    AND unixepoch(ts, 'subsec') BETWEEN ? AND ?
  ORDER BY unixepoch(ts, 'subsec') DESC, seq DESC LIMIT ?`)
    .all(
      projectId,
      through,
      Date.parse(cycleStart) / 1000,
      at / 1000,
      PROJECT_USAGE_ROW_LIMIT + 1,
    ) as {
    costType: string | null;
    cost: unknown;
    inputType: string | null;
    input: unknown;
    outputType: string | null;
    output: unknown;
  }[];
  const truncated = entries.length > PROJECT_USAGE_ROW_LIMIT;
  if (truncated) entries.pop();
  let total: Decimal = { units: 0n, scale: 0 };
  let unknownCalls = 0;
  for (const row of entries) {
    let partial = false;
    const values =
      config.unit === "usd"
        ? [[row.costType, row.cost]]
        : [
            [row.inputType, row.input],
            [row.outputType, row.output],
          ];
    for (const [type, value] of values) {
      if (
        (type === "integer" || type === "real") &&
        typeof value === "number" &&
        value >= 0 &&
        value <= 1e15 &&
        (config.unit === "usd" || Number.isInteger(value))
      )
        total = add(total, decimal(value));
      else partial = true;
    }
    if (partial) unknownCalls++;
  }
  // A partial ledger can prove a breach, but never a remaining balance.
  const thresholdPercent = config.mode === "soft" ? config.maxPercent : 100;
  return {
    cycleStart,
    unit: config.unit,
    knownUsed: asText(total),
    unknownCalls,
    truncated,
    thresholdPercent,
    thresholdReached: crosses(total, config.allowance, thresholdPercent),
  };
}

function stopRow(db: OpenedDatabase, projectId: string) {
  return db.db
    .select()
    .from(projectBudgetStop)
    .where(eq(projectBudgetStop.projectId, projectId))
    .get();
}

export function projectBudgetView(db: OpenedDatabase, project: ProjectRow, now: number) {
  const parsed = ProjectBudget.optional().safeParse(project.settings.budget);
  const config = parsed.success ? (parsed.data ?? null) : null;
  const recorded = stopRow(db, project.id);
  const stop =
    recorded === undefined
      ? null
      : {
          mode: recorded.mode,
          requestedAt: recorded.requestedAt,
          graceUntil: recorded.graceUntil,
          settings: recorded.settings,
          evidence: recorded.evidence,
        };
  return {
    status:
      stop !== null
        ? "stop_requested"
        : !parsed.success
          ? "invalid_settings"
          : config
            ? "tracking"
            : "unconfigured",
    config,
    usage: config === null ? null : usage(db, project.id, config, now),
    stop,
  };
}

export function attachProjectBudgetMonitoring(
  board: Board,
  db: OpenedDatabase,
  log: EventLog,
  clock: Clock,
): () => void {
  return log.subscribeBeforeCommit(({ line, seq }) => {
    if (
      line.type !== "model.turn" ||
      line.trust !== "relay" ||
      !contributingLayers.has(line.actor.kind)
    )
      return;
    try {
      log.savepoint(() => {
        const raw = board.getProject(line.project)?.settings.budget;
        if (raw === undefined) return;
        const parsed = ProjectBudget.safeParse(raw);
        if (!parsed.success || stopRow(db, line.project)) return;
        const config = parsed.data;
        const now = clock.now();
        const evidence = usage(db, line.project, config, now, seq);
        if (!evidence.thresholdReached) return;
        db.db
          .insert(projectBudgetStop)
          .values({
            projectId: line.project,
            causeSeq: seq,
            mode: config.mode,
            requestedAt: new Date(now).toISOString(),
            graceUntil: config.mode === "soft" ? new Date(now + GRACE_MS).toISOString() : null,
            settings: config,
            evidence,
          })
          .onConflictDoNothing()
          .run();
      });
    } catch {
      // Observe-only phase: never fail a legacy model turn because a derived row cannot be recorded.
      console.warn("The engine could not record project budget stop evidence.");
    }
  });
}
