import { redactSecrets } from "@cow-harness/policy";
import {
  APICallError,
  generateText,
  isStepCount,
  type LanguageModel,
  type LanguageModelUsage,
  RetryError,
  type ToolSet,
} from "ai";
import type { Clock } from "../clock.js";

/** US dollars per million tokens. Cached input costs the input price when its own price is absent. */
export interface ModelPrice {
  inputPerMTok: number;
  outputPerMTok: number;
  cacheReadPerMTok?: number;
  cacheWritePerMTok?: number;
}

export interface ModelEntry {
  model: Exclude<LanguageModel, string>;
  /** Without a price the connector records tokens but no cost. */
  price?: ModelPrice;
}

/** The roles that call models. Worker roles join when the Worker tool loop does. */
export type ModelRole = "coordinator" | "orchestrator";

export type ModelEntries = Record<ModelRole, ModelEntry>;

/** One finished model call. */
export interface ModelStepRecord {
  step: number;
  provider: string;
  model: string;
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
  costUsd: number | null;
  durationMs: number;
  finishReason: string;
  toolCallIds: string[];
  text?: string;
}

/**
 * Where a failed call broke: `auth` (key refused), `rate_limit`, `timeout`,
 * `provider` (the provider failed or could not be reached), `request` (the
 * provider refused the request), `other`.
 */
export type ModelErrorKind = "auth" | "rate_limit" | "timeout" | "provider" | "request" | "other";

/** A run that ended with an error. The message is shortened and has secrets masked. */
export interface ModelErrorRecord {
  provider: string;
  model: string;
  error: string;
  errorKind: ModelErrorKind;
  statusCode?: number;
}

export type ModelRecord = ModelStepRecord | ModelErrorRecord;

export interface ModelRun {
  role: ModelRole;
  system: string;
  prompt: string;
  tools: ToolSet;
  /** Model calls in this run. */
  maxSteps: number;
  /** Called after each model call, and once more with the error when the run fails. */
  record: (entry: ModelRecord) => void;
}

const ERROR_TEXT_LIMIT = 500;

/**
 * The one place where COW calls a model (product direction, option C). Every
 * layer runs its calls through `run`, so each call leaves the same record:
 * provider, model, tokens, cost and, on failure, where it failed. Usage and
 * cost per provider are then sums over these records.
 */
export class ModelConnector {
  readonly #entries: ModelEntries;
  readonly #clock: Clock;

  constructor(entries: ModelEntries, clock: Clock) {
    this.#entries = entries;
    this.#clock = clock;
  }

  async run(request: ModelRun): Promise<void> {
    const entry = this.#entries[request.role];
    let started = this.#clock.now();
    try {
      await generateText({
        model: entry.model,
        system: request.system,
        prompt: request.prompt,
        tools: request.tools,
        stopWhen: isStepCount(request.maxSteps),
        onStepStart: () => {
          started = this.#clock.now();
        },
        onStepFinish: (step) => {
          request.record({
            step: step.stepNumber,
            provider: step.model.provider,
            model: step.model.modelId,
            ...tokens(step.usage),
            costUsd: costUsd(step.usage, entry.price),
            durationMs: this.#clock.now() - started,
            finishReason: step.finishReason,
            toolCallIds: step.toolCalls.map((call) => call.toolCallId),
            ...(step.text.length === 0 ? {} : { text: step.text }),
          });
        },
      });
    } catch (error) {
      request.record({
        provider: entry.model.provider,
        model: entry.model.modelId,
        ...describeError(error),
      });
      throw error;
    }
  }
}

function tokens(usage: LanguageModelUsage) {
  return {
    inputTokens: usage.inputTokens ?? null,
    outputTokens: usage.outputTokens ?? null,
    cacheReadTokens: usage.inputTokenDetails.cacheReadTokens ?? null,
    cacheWriteTokens: usage.inputTokenDetails.cacheWriteTokens ?? null,
  };
}

/** Cost of one call in US dollars, rounded to a millionth; null without a price or token counts. */
export function costUsd(usage: LanguageModelUsage, price: ModelPrice | undefined): number | null {
  if (price === undefined || usage.inputTokens === undefined || usage.outputTokens === undefined) {
    return null;
  }
  const read = usage.inputTokenDetails.cacheReadTokens ?? 0;
  const write = usage.inputTokenDetails.cacheWriteTokens ?? 0;
  const plain =
    usage.inputTokenDetails.noCacheTokens ?? Math.max(0, usage.inputTokens - read - write);
  // Tokens times dollars per million tokens is millionths of a dollar.
  const micro =
    plain * price.inputPerMTok +
    read * (price.cacheReadPerMTok ?? price.inputPerMTok) +
    write * (price.cacheWritePerMTok ?? price.inputPerMTok) +
    usage.outputTokens * price.outputPerMTok;
  return Math.round(micro) / 1_000_000;
}

/** Sorts a failed call by where it broke. A retried call is judged by its last error. */
export function describeError(
  error: unknown,
): Pick<ModelErrorRecord, "error" | "errorKind" | "statusCode"> {
  const message = redactSecrets(
    error instanceof Error ? error.message : "The model call failed.",
  ).text.slice(0, ERROR_TEXT_LIMIT);
  const cause = RetryError.isInstance(error) ? error.lastError : error;
  if (APICallError.isInstance(cause)) {
    const status = cause.statusCode;
    return {
      error: message,
      errorKind: kindOfStatus(status),
      ...(status === undefined ? {} : { statusCode: status }),
    };
  }
  if (cause instanceof Error && (cause.name === "AbortError" || cause.name === "TimeoutError")) {
    return { error: message, errorKind: "timeout" };
  }
  return { error: message, errorKind: "other" };
}

function kindOfStatus(status: number | undefined): ModelErrorKind {
  if (status === undefined) return "provider";
  if (status === 401 || status === 403) return "auth";
  if (status === 429) return "rate_limit";
  if (status === 408 || status === 504) return "timeout";
  if (status >= 500) return "provider";
  return "request";
}
