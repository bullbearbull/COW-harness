import { eq } from "drizzle-orm";
import type { Board, ProjectRow } from "../board.js";
import type { Clock } from "../clock.js";
import type { OpenedDatabase } from "../db/open.js";
import { projectBudgetStop } from "../db/schema.js";
import type { EventLog } from "../events/log.js";
import { ProjectBudget } from "../settings.js";
import { budgetCycle } from "./budget-cron.js";
import { unlinkedAttemptUnknown } from "./budgets.js";

const GRACE_MS = 5 * 60_000;
const contributingLayers = new Set<string>(["coordinator", "orchestrator", "worker"]);

type Decimal = { units: bigint; scale: number };

function decimal(value: number | string): Decimal {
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
  causeKind?: "last_seen";
}

type Rollup = {
  settingsKey: string;
  lastAt: number;
  firstCross: number | null;
  futureAt?: number;
} & Record<"usd" | "tokens", string> &
  Record<"unknownUsd" | "unknownTokens", number>;

function projectCycle(config: ProjectBudget, at: number): string | null {
  try {
    return budgetCycle(config.resetCron, at, true);
  } catch {
    return null;
  }
}

function usage(
  db: OpenedDatabase,
  projectId: string,
  config: ProjectBudget,
  cycleStart: string,
  at: number,
  through = Number.MAX_SAFE_INTEGER,
  write = false,
  rebuild = false,
): { latestSeq: number; firstCross: number | null; evidence: ProjectBudgetUsage } {
  const thresholdPercent = config.mode === "soft" ? config.maxPercent : 100;
  const settingsKey = JSON.stringify(config);
  const cached = db.sqlite
    .prepare(`SELECT latest_seq AS seq,state FROM project_budget_usage
    WHERE project_id=? AND cycle_start=?`)
    .get(projectId, cycleStart) as { seq: number; state: string } | undefined;
  const previous = cached === undefined ? undefined : (JSON.parse(cached.state) as Rollup);
  const canSave = through >= (cached?.seq ?? 0);
  const resume =
    !rebuild &&
    canSave &&
    previous?.settingsKey === settingsKey &&
    at >= previous.lastAt &&
    at < (previous.futureAt ?? Infinity)
      ? previous
      : undefined;
  let latestSeq = resume === undefined ? 0 : (cached?.seq ?? 0);
  let {
    firstCross = null,
    lastAt = Date.parse(cycleStart),
    unknownUsd = 0,
    unknownTokens = 0,
  } = resume ?? {};
  let usd = decimal(resume?.usd ?? "0");
  let tokens = decimal(resume?.tokens ?? "0");
  // Full chronological rebuilds use the time index; steady-state reads only see the new suffix.
  const index = resume === undefined ? "event_model_usage_history" : "event_model_budget_seq";
  const entries = db.sqlite
    .prepare(`SELECT seq, ts, payload FROM event INDEXED BY ${index}
    WHERE project_id=? AND type='model.turn' AND trust='relay'
      AND actor_kind IN ('coordinator','orchestrator','worker') AND seq > ? AND seq <= ?
      AND unixepoch(ts, 'subsec') BETWEEN ? AND ?
    ORDER BY unixepoch(ts, 'subsec'), seq`)
    .iterate(projectId, latestSeq, through, Date.parse(cycleStart) / 1000, at / 1000) as Iterable<{
    seq: number;
    ts: string;
    payload: string;
  }>;
  const known = (value: unknown): value is number =>
    typeof value === "number" && value >= 0 && value <= 1e15;
  let needsRefold = false;
  for (const row of entries) {
    const turnAt = Date.parse(row.ts);
    if (turnAt < lastAt && resume !== undefined) {
      needsRefold = true;
      break;
    }
    lastAt = turnAt;
    latestSeq = Math.max(latestSeq, row.seq);
    const { costUsd, inputTokens, outputTokens } = JSON.parse(row.payload) ?? {};
    if (known(costUsd)) usd = add(usd, decimal(costUsd));
    else unknownUsd++;
    const inputKnown = known(inputTokens) && Number.isInteger(inputTokens);
    const outputKnown = known(outputTokens) && Number.isInteger(outputTokens);
    if (inputKnown) tokens = add(tokens, decimal(inputTokens));
    if (outputKnown) tokens = add(tokens, decimal(outputTokens));
    if (!inputKnown || !outputKnown) unknownTokens++;
    const subtotal = config.unit === "usd" ? usd : tokens;
    if (firstCross === null && crosses(subtotal, config.allowance, thresholdPercent))
      firstCross = row.seq;
  }
  if (needsRefold) return usage(db, projectId, config, cycleStart, at, through, write, true);
  if (write && canSave && latestSeq !== 0 && (resume === undefined || latestSeq !== cached?.seq)) {
    // Track only future turns skipped by this cursor in the same configured cycle.
    const future = db.sqlite
      .prepare(`SELECT ts FROM event INDEXED BY event_model_usage_history WHERE project_id=? AND type='model.turn'
      AND trust='relay' AND actor_kind IN ('coordinator','orchestrator','worker')
      AND unixepoch(ts,'subsec')>? AND seq<=? ORDER BY unixepoch(ts,'subsec'),seq LIMIT 1`)
      .get(projectId, at / 1000, latestSeq) as { ts: string } | undefined;
    const futureAt = future === undefined ? undefined : Date.parse(future.ts);
    const state: Rollup = {
      ...(futureAt !== undefined && projectCycle(config, futureAt) === cycleStart
        ? { futureAt }
        : {}),
      settingsKey,
      firstCross,
      lastAt,
      usd: asText(usd),
      tokens: asText(tokens),
      unknownUsd,
      unknownTokens,
    };
    db.sqlite
      .prepare(`INSERT INTO project_budget_usage VALUES (?,?,?,?)
      ON CONFLICT (project_id, cycle_start) DO UPDATE SET latest_seq=excluded.latest_seq,state=excluded.state`)
      .run(projectId, cycleStart, latestSeq, JSON.stringify(state));
  }
  const total = config.unit === "usd" ? usd : tokens;
  return {
    latestSeq,
    firstCross,
    evidence: {
      cycleStart,
      unit: config.unit,
      knownUsed: asText(total),
      unknownCalls: config.unit === "usd" ? unknownUsd : unknownTokens,
      truncated: false,
      thresholdPercent,
      thresholdReached: crosses(total, config.allowance, thresholdPercent),
    },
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
          causeSeq: recorded.causeSeq,
          mode: recorded.mode,
          requestedAt: recorded.requestedAt,
          graceUntil: recorded.graceUntil,
          settings: recorded.settings,
          evidence: recorded.evidence,
        };
  const cycleStart = config === null ? null : projectCycle(config, now);
  const currentUsage =
    config === null || cycleStart === null
      ? null
      : usage(db, project.id, config, cycleStart, now).evidence;
  return {
    status:
      config !== null && cycleStart === null
        ? "invalid_settings"
        : stop !== null
          ? "stop_requested"
          : !parsed.success
            ? "invalid_settings"
            : config
              ? currentUsage?.thresholdReached
                ? "threshold_reached_unrecorded"
                : "tracking"
              : "unconfigured",
    config,
    usage:
      currentUsage === null
        ? null
        : {
            ...currentUsage,
            unknownCalls:
              currentUsage.unknownCalls +
              unlinkedAttemptUnknown(db.sqlite, project.id, null, currentUsage.cycleStart),
          },
    stop,
  };
}

export function attachProjectBudgetMonitoring(
  board: Board,
  db: OpenedDatabase,
  log: EventLog,
  clock: Clock,
): () => void {
  const invalidSchedules = new Set<string>();
  const evaluate = (projectId: string, at: number, through?: number) => {
    try {
      const parsed = ProjectBudget.safeParse(board.getProject(projectId)?.settings.budget);
      if (!parsed.success) return;
      const config = parsed.data;
      const cycleStart = projectCycle(config, at);
      if (cycleStart === null) {
        if (!invalidSchedules.has(projectId)) {
          invalidSchedules.add(projectId);
          console.warn("The engine could not resolve a project budget cycle.", projectId);
        }
        return;
      }
      const { evidence, latestSeq, firstCross } = log.savepoint(() =>
        usage(db, projectId, config, cycleStart, at, through, true),
      );
      if (!evidence.thresholdReached || stopRow(db, projectId)) return;
      log.savepoint(() => {
        const now = clock.now();
        db.db
          .insert(projectBudgetStop)
          .values({
            projectId,
            causeSeq: firstCross ?? latestSeq,
            mode: config.mode,
            requestedAt: new Date(now).toISOString(),
            graceUntil: config.mode === "soft" ? new Date(now + GRACE_MS).toISOString() : null,
            settings: config,
            evidence: firstCross === null ? { ...evidence, causeKind: "last_seen" } : evidence,
          })
          .onConflictDoNothing()
          .run();
      });
    } catch {
      // Observe-only phase: never fail a legacy model turn because a derived row cannot be recorded.
      console.warn("The engine could not record project budget stop evidence.");
    }
  };
  const startedAt = clock.now();
  for (const project of board.listProjects()) {
    if (project.settings.budget !== undefined) evaluate(project.id, startedAt);
  }
  return log.subscribeBeforeCommit(({ line, seq }) => {
    if (
      line.type !== "model.turn" ||
      line.trust !== "relay" ||
      !contributingLayers.has(line.actor.kind)
    )
      return;
    evaluate(line.project, Date.parse(line.ts), seq);
  });
}
