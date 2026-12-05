export interface ModelUsage {
  modelName: string;
  calls: number;
  inputTokens: number | null;
  outputTokens: number | null;
  costUsd: number | null;
  errors: number;
}

function addMetric(total: number | null, value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? (total ?? 0) + value
    : total;
}

export function addTurn(
  usage: ReadonlyMap<string, ModelUsage>,
  payload: Record<string, unknown>,
): ReadonlyMap<string, ModelUsage> {
  const { modelName } = payload;
  if (typeof modelName !== "string" || !modelName) return usage;
  const failed = typeof payload.error === "string";
  if (!failed && typeof payload.step !== "number") return usage;
  const previous = usage.get(modelName);
  return new Map(usage).set(modelName, {
    modelName,
    calls: (previous?.calls ?? 0) + 1,
    inputTokens: addMetric(previous?.inputTokens ?? null, failed ? null : payload.inputTokens),
    outputTokens: addMetric(previous?.outputTokens ?? null, failed ? null : payload.outputTokens),
    costUsd: addMetric(previous?.costUsd ?? null, failed ? null : payload.costUsd),
    errors: (previous?.errors ?? 0) + Number(failed),
  });
}

const RECENT_TURN_LIMIT = 256;

/**
 * The server resumes strictly after Last-Event-ID. This fixed-size window
 * ignores additional nearby transport replays without assuming event IDs
 * sort across server process restarts. A cursor-free replay re-creates this
 * window and the totals together, counting each row of the ordered log once.
 */
export function recentTurnIds(): (id: string) => boolean {
  const seen = new Set<string>();
  return (id) => {
    if (seen.has(id)) return false;
    if (seen.size === RECENT_TURN_LIMIT) {
      const oldest = seen.values().next();
      if (!oldest.done) seen.delete(oldest.value);
    }
    seen.add(id);
    return true;
  };
}

export interface UsagePeriod {
  from: string;
  to: string;
}

export interface HistoricalUsageRow extends Omit<ModelUsage, "modelName"> {
  model: string;
  provider: string;
}

export interface UsageHistory extends UsagePeriod {
  rows: HistoricalUsageRow[];
  truncated: boolean;
}

export const USAGE_ERROR_SOURCES = {
  model: "Model provider",
  worker_tool: "Worker tool",
  repository_host: "Repository host",
  board_engine: "Board / engine",
} as const;
export type UsageErrorSource = keyof typeof USAGE_ERROR_SOURCES;

export interface UsageError {
  ts: string;
  source?: UsageErrorSource; // Pre-filter servers returned model errors without a source.
  model: string | null;
  provider: string | null;
  code: string;
  message: string;
}

export interface UsageErrorPage extends UsagePeriod {
  errors: UsageError[];
  nextCursor: string | null;
}

export interface RoleBudgetView {
  role: string;
  unit: "usd" | "tokens";
  allowance: number | null;
  alertBelow: number | null;
  cycleStart: string | null;
  used: number | null;
  unknownCalls: number;
  remaining: number | null;
  status: "ok" | "below" | "unknown" | "invalid_schedule";
  truncated: boolean;
}

export interface SessionModelUsage {
  id: string;
  ts: string;
  role: string;
  model: string;
  inputTokens: number | null;
  outputTokens: number | null;
  costUsd: number | null;
  failed: boolean;
  error: Pick<UsageError, "code" | "message"> | null;
}
