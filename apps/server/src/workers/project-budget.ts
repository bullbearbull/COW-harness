import { eq, sql } from "drizzle-orm";
import type { Board, ProjectRow } from "../board.js";
import type { Clock } from "../clock.js";
import type { OpenedDatabase } from "../db/open.js";
import { projectBudgetStop, projectBudgetStopPhase } from "../db/schema.js";
import type { EventLog, StoredEvent } from "../events/log.js";
import { PROJECT_HARD_STOP_PERCENT, type ProjectBudget, StoredProjectBudget } from "../settings.js";
import { budgetCycle } from "./budget-cron.js";
import { unlinkedAttemptUnknown } from "./budgets.js";

const RECHECK_MS = 5_000;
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

function thresholdAt(allowance: number, percent: number): Decimal {
  const limit = decimal(allowance);
  const fraction = decimal(percent);
  return { units: limit.units * fraction.units, scale: limit.scale + fraction.scale + 2 };
}

export function budgetThreshold(allowance: number, percent: number): string {
  return asText(thresholdAt(allowance, percent));
}

function crosses(used: Decimal, allowance: number, percent: number): boolean {
  const target = thresholdAt(allowance, percent);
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

function usageKey(config: ProjectBudget): string {
  const { graceMinutes: _, ...policy } = config;
  return JSON.stringify(policy);
}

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
  const thresholdPercent = config.mode === "soft" ? config.maxPercent : PROJECT_HARD_STOP_PERCENT;
  const settingsKey = usageKey(config);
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

function recordedHardCross(db: OpenedDatabase, stop: ReturnType<typeof stopRow>): boolean {
  const config = StoredProjectBudget.safeParse(stop?.settings).data;
  if (!stop || !config || stop.evidence.unit !== config.unit) return false;
  const hard = (used: unknown) =>
    typeof used === "string" &&
    /^[0-9]+(?:\.[0-9]+)?$/u.test(used) &&
    crosses(decimal(used), config.allowance, PROJECT_HARD_STOP_PERCENT);
  if (hard(stop.evidence.knownUsed)) return true;
  if (
    db.sqlite
      .prepare(`SELECT 1 FROM project_budget_stop_phase
      WHERE project_id=? AND hard_observed=1`)
      .get(stop.projectId)
  )
    return true;
  // Phase escalation can fail after the rollup committed. Only reuse its original cycle/policy.
  const saved = db.sqlite
    .prepare(`SELECT state FROM project_budget_usage
    WHERE project_id=? AND cycle_start=?`)
    .get(stop.projectId, stop.evidence.cycleStart) as { state: string } | undefined;
  const rollup = saved === undefined ? undefined : (JSON.parse(saved.state) as Rollup);
  return rollup?.settingsKey === usageKey(config) && hard(rollup[config.unit]);
}

export function projectBudgetView(db: OpenedDatabase, project: ProjectRow, now: number) {
  const parsed = StoredProjectBudget.optional().safeParse(project.settings.budget);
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
  requestStop?: (projectId: string, hard: boolean) => void,
): () => void {
  const invalidSchedules = new Set<string>();
  const grace = new Map<string, { request: string; deadline: number }>();
  const requestKey = (stop: NonNullable<ReturnType<typeof stopRow>>) =>
    `${stop.causeSeq}:${stop.requestedAt}`;
  const rememberGrace = (stop: ReturnType<typeof stopRow>) => {
    if (!stop?.graceUntil) return;
    const request = requestKey(stop);
    if (grace.get(stop.projectId)?.request === request) return;
    const end = Date.parse(stop.graceUntil);
    const left = Math.min(end - Date.parse(stop.requestedAt), end - clock.now());
    grace.set(stop.projectId, { request, deadline: performance.now() + left });
  };
  const evaluate = (projectId: string, at: number, through?: number) => {
    try {
      const prior = stopRow(db, projectId);
      const stored = StoredProjectBudget.safeParse(board.getProject(projectId)?.settings.budget);
      const config = stored.data ?? StoredProjectBudget.safeParse(prior?.settings).data;
      if (!config) return;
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
      if (!prior && !evidence.thresholdReached) return;
      log.savepoint(() => {
        const now = clock.now();
        const requestedAt = new Date(now).toISOString();
        const graceUntil =
          config.mode === "soft"
            ? new Date(Math.min(8.64e15, now + config.graceMinutes * 60_000)).toISOString()
            : null;
        if (!prior)
          db.db
            .insert(projectBudgetStop)
            .values({
              projectId,
              causeSeq: firstCross ?? latestSeq,
              mode: config.mode,
              requestedAt,
              graceUntil,
              settings: config,
              evidence: firstCross === null ? { ...evidence, causeKind: "last_seen" } : evidence,
            })
            .run();
        const due = prior ? prior.graceUntil : graceUntil;
        const remembered = grace.get(projectId);
        const expired =
          due !== null &&
          (prior && remembered?.request === requestKey(prior)
            ? performance.now() >= remembered.deadline
            : now >= Date.parse(due));
        const reason =
          (prior?.mode ?? config.mode) === "hard" ||
          crosses(decimal(evidence.knownUsed), config.allowance, PROJECT_HARD_STOP_PERCENT) ||
          recordedHardCross(db, prior)
            ? "hard_threshold"
            : expired
              ? "grace_expired"
              : "soft_threshold";
        if (prior && reason === "hard_threshold") {
          try {
            // An observed crossing survives a rejected phase promotion and later rollup rewinds.
            log.savepoint(() =>
              db.sqlite
                .prepare(`UPDATE project_budget_stop_phase
              SET hard_observed=1 WHERE project_id=? AND phase='soft_requested' AND hard_observed=0`)
                .run(projectId),
            );
          } catch {
            console.warn("The engine could not retain the project hard-stop observation.");
          }
        }
        const phase = reason === "soft_threshold" ? "soft_requested" : "cancel_requested";
        const row = {
          phase,
          reason,
          changedAt: new Date(
            Math.max(now, Date.parse(prior?.requestedAt ?? requestedAt)),
          ).toISOString(),
        } as const;
        try {
          log.savepoint(() =>
            db.db
              .insert(projectBudgetStopPhase)
              .values({ projectId, ...row })
              .onConflictDoUpdate({
                target: projectBudgetStopPhase.projectId,
                set: row,
                setWhere: sql`${projectBudgetStopPhase.phase} = 'soft_requested' AND excluded.phase = 'cancel_requested'`,
              })
              .run(),
          );
        } catch {
          // A failed phase write must not undo the existing v28 dispatch fence.
          console.warn("The engine could not record the project budget stop phase.");
        }
      });
    } catch {
      // Observe-only phase: never fail a legacy model turn because a derived row cannot be recorded.
      console.warn("The engine could not record project budget stop evidence.");
    }
  };
  const relevant = ({ line }: StoredEvent) =>
    line.type === "model.turn" && line.trust === "relay" && contributingLayers.has(line.actor.kind);
  const signalCommitted = (projectId: string) => {
    const stop = stopRow(db, projectId);
    rememberGrace(stop);
    if (!stop || !requestStop) return;
    const phase = db.sqlite
      .prepare("SELECT phase FROM project_budget_stop_phase WHERE project_id=?")
      .get(projectId) as { phase: string } | undefined;
    requestStop(projectId, stop.mode === "hard" || phase?.phase === "cancel_requested");
  };
  const recheck = () => {
    try {
      const now = clock.now();
      for (const { id } of board.listProjects()) {
        evaluate(id, now);
        signalCommitted(id);
      }
    } catch {
      console.warn("The engine could not recheck project budgets.");
    }
  };
  recheck();
  const timer = setInterval(recheck, RECHECK_MS).unref();
  const detachPrepare = log.subscribeBeforeCommit((event) => {
    if (relevant(event)) evaluate(event.line.project, Date.parse(event.line.ts), event.seq);
  });
  // Runtime grace uses elapsed time; only restart reconstructs it from the saved wall deadline.
  // Arm only after commit, never from a rolled-back crossing.
  const detachCommit = log.subscribe((event) => {
    if (relevant(event)) signalCommitted(event.line.project);
  });
  return () => {
    clearInterval(timer);
    detachPrepare();
    detachCommit();
  };
}
