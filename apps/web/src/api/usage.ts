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
