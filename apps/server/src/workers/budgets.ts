import { isClosedThread, RoleId, type RoleSpec } from "@cow-harness/protocol";
import { and, desc, eq, sql } from "drizzle-orm";
import type { Board } from "../board.js";
import type { Clock } from "../clock.js";
import type { Db } from "../db/open.js";
import type { ResumeAttemptKey } from "../db/resume-store.js";
import { event } from "../db/schema.js";
import type { EventLog, StoredEvent } from "../events/log.js";
import type { Messages } from "../messages.js";
import { activeReadAttempts, readAttemptIdentity } from "../models/send-journal.js";
import { PROJECT_USAGE_ROW_LIMIT } from "../models/usage-limits.js";
import { roleSpec } from "../settings.js";
import { budgetCycle } from "./budget-cron.js";

const ALERT = "session.budget_alert";
export type BudgetStatus = "ok" | "below" | "unknown" | "invalid_schedule";
interface BudgetContext {
  board: Board;
  log: EventLog;
  db: Db;
  clock: Clock;
  messages: Messages;
  systemId: string;
}

function numeric(path: string) {
  const value = sql`json_extract(${event.payload}, ${path})`;
  return sql<number | null>`CASE WHEN json_type(${event.payload}, ${path}) IN ('integer','real')
    AND ${value} BETWEEN 0 AND 1e15 THEN CAST(${value} AS REAL) ELSE NULL END`;
}

// Model turns normally use millionths of a dollar, but configured limits
// and older ledger data may carry finer precision. Align decimal scales
// before adding or comparing; convert back to USD only for the response.
type Decimal = { units: bigint; places: number };
function decimal(amount: number): Decimal {
  const [mantissa = "0", exponent = "0"] = amount.toString().split("e");
  const [whole = "0", fraction = ""] = mantissa.split(".");
  const units = BigInt(whole + fraction);
  const places = fraction.length - Number(exponent);
  return places < 0 ? { units: units * 10n ** BigInt(-places), places: 0 } : { units, places };
}

function combine(left: Decimal, right: Decimal, subtract = false): Decimal {
  const places = Math.max(left.places, right.places);
  const a = left.units * 10n ** BigInt(places - left.places);
  const b = right.units * 10n ** BigInt(places - right.places);
  return { units: subtract ? a - b : a + b, places };
}

function dollars(amount: Decimal): number {
  return Number(`${amount.units}e-${amount.places}`);
}

function unlinkedAttemptUnknown(
  db: Db["$client"],
  projectId: string,
  roleId: string,
  cycle: string | null,
) {
  const active = activeReadAttempts(db);
  const candidates = db
    .prepare(`SELECT a.project_id AS projectId, a.session_id AS sessionId,
      a.generation, a.request_key AS requestKey, a.attempt, a.started_at AS startedAt,
      CASE WHEN a.outcome IS NOT NULL THEN a.finished_at END AS finishedAt
    FROM resume_model_attempt a JOIN agent_session s ON s.id = a.session_id
    LEFT JOIN resume_attempt_usage u USING (project_id, session_id, generation, request_key, attempt)
    WHERE a.project_id = ? AND s.role_id = ? AND u.event_seq IS NULL
      AND NOT COALESCE(a.outcome = 'failed' AND json_extract(a.result_json, '$.disposition')
        IN ('not_sent_deadline_or_abort', 'not_sent_ownership_lost', 'recovery_not_sent', 'not_sent_budget_stop'), 0)
      AND (? IS NULL OR a.started_at >= ? OR (a.outcome IS NOT NULL AND a.finished_at >= ?) OR a.outcome IS NULL)`)
    .iterate(projectId, roleId, cycle, cycle, cycle) as Iterable<
    ResumeAttemptKey & { startedAt: string; finishedAt: string | null }
  >;
  for (const a of candidates) {
    if (
      cycle === null ||
      a.startedAt >= cycle ||
      (a.finishedAt !== null && a.finishedAt >= cycle) ||
      active.has(readAttemptIdentity(a))
    )
      return 1; // One unlinked, potentially billable attempt already prevents proving an ok balance.
  }
  return 0;
}

export function roleBudgetStatus(db: Db, projectId: string, spec: RoleSpec, now: number) {
  const budget = spec.limits.budget;
  if (budget === undefined) return undefined;
  const base = {
    role: spec.id,
    unit: budget.unit,
    allowance: budget.allowance ?? null,
    alertBelow: budget.alertBelow ?? null,
  };
  let cycleStart: string | null;
  try {
    cycleStart = budgetCycle(budget.resetCron, now);
  } catch {
    return {
      ...base,
      cycleStart: null,
      used: null,
      unknownCalls: 0,
      truncated: false,
      remaining: null,
      status: "invalid_schedule" as BudgetStatus,
    };
  }
  const ts = sql`unixepoch(${event.ts}, 'subsec')`;
  const cost = numeric("$.costUsd");
  const input = numeric("$.inputTokens");
  const output = numeric("$.outputTokens");
  const reading: ReturnType<typeof numeric> =
    budget.unit === "usd"
      ? cost
      : sql<number | null>`COALESCE(${input}, 0) + COALESCE(${output}, 0)`;
  const missing =
    budget.unit === "usd" ? sql`${cost} IS NULL` : sql`${input} IS NULL OR ${output} IS NULL`;
  // Like project usage history, bound the raw project turn window before
  // grouping. A capped window cannot prove a role's current cycle total.
  const candidates = db
    .select({
      actorKind: event.actorKind,
      role: sql<string | null>`json_extract(${event.payload}, '$.role')`,
      known: reading,
      missing: sql<number>`CASE WHEN ${missing} THEN 1 ELSE 0 END`,
    })
    .from(event)
    .where(
      and(
        eq(event.projectId, projectId),
        sql`${event.type} = 'model.turn'`,
        sql`${ts} <= ${now / 1000}`,
        cycleStart === null ? undefined : sql`${ts} >= ${Date.parse(cycleStart) / 1000}`,
      ),
    )
    .orderBy(desc(ts), desc(event.seq))
    .limit(PROJECT_USAGE_ROW_LIMIT + 1)
    .all();
  const truncated = candidates.length > PROJECT_USAGE_ROW_LIMIT;
  if (truncated) candidates.pop();
  let used = 0;
  let usdUsed: Decimal = { units: 0n, places: 0 };
  let unknownCalls = unlinkedAttemptUnknown(db.$client, projectId, spec.id, cycleStart);
  for (const row of candidates) {
    if (row.actorKind !== "worker" || row.role !== spec.id) continue;
    if (budget.unit === "usd") usdUsed = combine(usdUsed, decimal(row.known ?? 0));
    else used += row.known ?? 0;
    unknownCalls += row.missing;
  }
  const usdRemaining =
    budget.unit === "usd" && budget.allowance !== undefined
      ? combine(decimal(budget.allowance), usdUsed, true)
      : null;
  if (budget.unit === "usd") used = dollars(usdUsed);
  const upperRemaining =
    usdRemaining !== null
      ? dollars(usdRemaining)
      : budget.allowance === undefined
        ? null
        : budget.allowance - used;
  const remaining = !truncated && unknownCalls === 0 ? upperRemaining : null;
  // Unknown usage is not free: known usage can prove a breach, never a
  // healthy balance, while the true remainder cannot be calculated.
  const below =
    budget.alertBelow !== undefined &&
    upperRemaining !== null &&
    (usdRemaining !== null
      ? combine(usdRemaining, decimal(budget.alertBelow), true).units < 0n
      : upperRemaining < budget.alertBelow);
  const status: BudgetStatus =
    truncated || upperRemaining === null
      ? "unknown"
      : below
        ? "below"
        : remaining === null
          ? "unknown"
          : "ok";
  return { ...base, cycleStart, used, unknownCalls, truncated, remaining, status };
}

export function listRoleBudgets(db: Db, board: Board, clock: Clock, projectId: string) {
  const now = clock.now();
  return RoleId.options.flatMap((role) => {
    const worker = board.getWorkerByRole(role);
    const spec = worker === undefined ? undefined : roleSpec(worker);
    const budget = spec === undefined ? undefined : roleBudgetStatus(db, projectId, spec, now);
    return budget === undefined ? [] : [budget];
  });
}

export function attachBudgetMonitoring(deps: BudgetContext): () => void {
  const { board, log, db, messages, systemId } = deps;
  return log.subscribeBeforeCommit(({ line }: StoredEvent) => {
    if (line.type !== "model.turn" || line.actor.kind !== "worker") return;
    try {
      log.savepoint(() => {
        const worker = board.getActor(line.actor.id);
        if (worker === undefined || worker.kind !== "worker") return;
        const spec = roleSpec(worker);
        const budget = spec?.limits.budget;
        if (
          spec === undefined ||
          line.payload.role !== spec.id ||
          budget?.allowance === undefined ||
          budget.alertBelow === undefined
        )
          return;
        const now = Date.parse(line.ts);
        const cycle = budgetCycle(budget.resetCron, now);
        const seen = db
          .select({ id: event.id })
          .from(event)
          .where(
            and(
              eq(event.projectId, line.project),
              sql`${event.type} = 'session.budget_alert'`,
              sql`json_extract(${event.payload}, '$.role') = ${spec.id}`,
              sql`json_extract(${event.payload}, '$.cycle') IS ${cycle}`,
            ),
          )
          .limit(1)
          .get();
        if (seen !== undefined) return;
        const status = roleBudgetStatus(db, line.project, spec, now);
        if (status?.status !== "below") return;
        const project = board.getProject(line.project);
        if (project === undefined) return;
        const thread = line.thread === null ? undefined : board.getThread(line.thread);
        const from = { kind: "system" as const, id: systemId };
        const text = `The ${spec.id} role budget is below its alert threshold (${budget.unit}). This notice does not stop work.`;
        const alert = log.append({
          projectId: project.id,
          threadId: line.thread,
          actor: from,
          trust: "relay",
          type: ALERT,
          causedBy: line.id,
          payload: { role: spec.id, cycle },
        });
        messages.post({
          projectId: project.id,
          from,
          to: { kind: "human", id: project.ownerId },
          kind: "chat.message",
          trust: "relay",
          causedBy: alert.id,
          body: { text },
        });
        if (thread?.projectId !== project.id) return;
        if (isClosedThread(thread.status)) {
          board.recordClosedThreadRejection(
            thread,
            { actor: from, trust: "relay", threadId: thread.id, causedBy: alert.id },
            "wake",
          );
          return;
        }
        messages.post({
          projectId: project.id,
          threadId: thread.id,
          from,
          to: { kind: "orchestrator", id: thread.orchestratorId },
          kind: "thread.note",
          trust: "relay",
          causedBy: alert.id,
          body: { text },
        });
      });
    } catch {
      // A malformed schedule or failed notice must not cancel a Worker turn.
      // The ledger remains the source from which the next turn can retry.
    }
  });
}
