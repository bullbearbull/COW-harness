import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { checkSecrets, redactSecrets } from "@cow-harness/policy";
import type { Effort, RoleId } from "@cow-harness/protocol";
import {
  APICallError,
  generateText,
  isStepCount,
  type LanguageModel,
  type LanguageModelMiddleware,
  type LanguageModelUsage,
  RetryError,
  type ToolSet,
  wrapLanguageModel,
} from "ai";
import type { Clock } from "../clock.js";
import type { OpenedDatabase } from "../db/open.js";
import {
  type ReadCheckoutProof,
  type ReentryLimits,
  type ResumeAttemptKey,
  ResumeStore,
} from "../db/resume-store.js";
import {
  type CredentialMask,
  exactCredentialMask,
  maskExactCredentials,
  redactText,
} from "../redaction.js";
import { WorkerBudgetHeld } from "../workers/budget-hold.js";
import { ADAPTERS, providerBaseURL } from "./adapters.js";
import { credentialEnvError, missingProviderKeyError } from "./credentials.js";
import { PaygoFailure, PlanQuotaFailure } from "./paygo-errors.js";
import { type PlanId, type PlanPreset, PlanPresetDisabled } from "./plans.js";
import {
  type BeginReadToolReceipt,
  ReadWorkerJournalResultRejected,
  ReadWorkerJournalUnsent,
  readJournalCompletion,
  readJournalSettingsFingerprint,
  readWorkerSendJournal,
} from "./send-journal.js";
import { type StoredTurnInput, turnInputSnapshot } from "./turn-input.js";

/** US dollars per million tokens. Cached input costs the input price when its own price is absent. */
export interface ModelPrice {
  inputPerMTok: number;
  outputPerMTok: number;
  cacheReadPerMTok?: number;
  cacheWritePerMTok?: number;
}

export interface ModelEntry {
  model: Exclude<LanguageModel, string>;
  /** Private fingerprint of a verified non-secret routing configuration. */
  resumeRouteFingerprint?: string | null;
  /** Opt-in for adapters whose normalized options and continuation metadata are tested. */
  replayModel?: Exclude<LanguageModel, string>;
  journalModel?: (middleware: LanguageModelMiddleware) => Exclude<LanguageModel, string>;
  adapter?: string;
  local?: boolean;
  unavailableReason?: "missing_api_key" | "plan_preset_disabled";
  plan?: PlanPreset;
  localOrigin?: string;
  credentialEnvName?: string;
  /** Masks the exact configured credential without exposing it to the connector. */
  maskCredential?: CredentialMask;
  /** Without a price the connector records tokens but no cost. */
  price?: ModelPrice;
  /** True to pass the assigned effort to a provider that supports it (04 §1). */
  effort?: boolean;
}

export type ModelRole = "coordinator" | "orchestrator" | RoleId;

/** Keys are the names used in model assignments (04 §1). */
export type ModelCatalog = Readonly<Record<string, ModelEntry>>;

/** One finished model call. */
export interface ModelStepRecord {
  step: number;
  provider: string;
  model: string;
  modelName: string;
  effort: Effort | null;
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
export type ModelErrorKind =
  | "auth"
  | "rate_limit"
  | "timeout"
  | "provider"
  | "request"
  | "plan_quota"
  | "plan_preset_disabled"
  | "other";

/** A run that ended with an error. The message is shortened and has secrets masked. */
export interface ModelErrorRecord extends Partial<ReturnType<typeof tokens>> {
  costUsd?: number | null;
  provider: string;
  model: string;
  modelName: string;
  effort: Effort | null;
  error: string;
  errorKind: ModelErrorKind;
  statusCode?: number;
  resetAt?: string;
}

export type ModelRecord = ModelStepRecord | ModelErrorRecord;

export interface ModelRun {
  role: ModelRole;
  model: string;
  effort: Effort | null;
  system: string;
  prompt: string;
  tools: ToolSet;
  /** Model calls in this run. */
  maxSteps: number;
  workerGenerate?: typeof generateText<ToolSet>;
  assertWorkerBudget?: () => void;
  captureInput?: boolean;
  /** ID from a server-owned read Worker session row, never from model input. */
  readWorkerSessionId?: string;
  checkWorkerTime?: () => void;
  readWorkerLimits?: () => ReentryLimits | undefined;
  readWorkerCheckout?: ReadCheckoutProof;
  assertWorkerOwner?: (settleAborted?: boolean) => void;
  observeWorkerPreflight?: (notSent: Promise<boolean>) => void;
  bindWorkerToolReceipt?: (begin: BeginReadToolReceipt | undefined) => void;
  signal?: AbortSignal;
  /** Called after each model call, and once more with the error when the run fails. */
  record: (
    entry: ModelRecord,
    snapshot?: StoredTurnInput,
    captureFailed?: boolean,
    attempt?: ResumeAttemptKey,
  ) => void;
}

const ERROR_TEXT_LIMIT = 500;

function journalRoute(entry: ModelEntry, model: string, effort: Effort | null) {
  return entry.resumeRouteFingerprint == null
    ? entry.resumeRouteFingerprint
    : createHash("sha256")
        .update(
          JSON.stringify([
            entry.resumeRouteFingerprint,
            model,
            entry.model.specificationVersion,
            entry.model.provider,
            entry.model.modelId,
            effort,
          ]),
        )
        .digest("hex");
}

type JournalParams = Parameters<NonNullable<LanguageModelMiddleware["wrapGenerate"]>>[0]["params"];

/**
 * The one place where COW calls a model (product direction, option C). Every
 * layer runs its calls through `run`, so each call leaves the same record:
 * provider, model, tokens, cost and, on failure, where it failed. Usage and
 * cost per provider are then sums over these records.
 */
export class ModelConnector {
  readonly #entries: ModelCatalog;
  readonly #clock: Clock;
  readonly #enabledPlans: ReadonlySet<PlanId>;
  readonly readReplayEnabled: boolean;

  constructor(
    catalog: ModelCatalog,
    clock: Clock,
    enabledPlans: ReadonlySet<PlanId> = new Set(),
    private readonly journalDb?: () => OpenedDatabase["sqlite"],
  ) {
    this.#entries = catalog;
    this.readReplayEnabled = journalDb !== undefined;
    this.#clock = clock;
    this.#enabledPlans = new Set(enabledPlans);
  }

  has(name: string): boolean {
    return Object.hasOwn(this.#entries, name);
  }

  isAvailable(name: string): boolean {
    return this.has(name) && this.#entries[name]?.unavailableReason === undefined;
  }

  harnessMode(coordinatorModel: string | undefined): "pure_harness" | "small_coordinator" {
    return coordinatorModel !== undefined &&
      this.has(coordinatorModel) &&
      this.#entries[coordinatorModel]?.local === true
      ? "small_coordinator"
      : "pure_harness";
  }

  /** Owner-visible adapter metadata. This does not discover or call any endpoint. */
  listAdapters() {
    const configured = Object.values(this.#entries);
    return Object.values(ADAPTERS).map((adapter) => {
      const entries = configured.filter((entry) => entry.adapter === adapter.id);
      const names = [adapter.apiKeyEnv, ...entries.map((entry) => entry.credentialEnvName)];
      const credentialEnvNames = [...new Set(names)].filter(
        (name): name is string =>
          name !== undefined && credentialEnvError(name) === undefined && checkSecrets(name).ok,
      );
      const localOrigins = [
        ...new Set(
          entries.map((entry) =>
            entry.local === true ? safeLocalOrigin(entry.localOrigin) : undefined,
          ),
        ),
      ].filter((origin): origin is string => origin !== undefined);
      const defaultLocalOrigin = adapter.local
        ? safeLocalOrigin(adapter.defaultBaseURL)
        : undefined;
      return {
        id: adapter.id,
        protocol: adapter.protocol,
        kind:
          adapter.plan !== undefined
            ? ("subscription_plan" as const)
            : adapter.local
              ? ("local" as const)
              : ("pay_as_you_go" as const),
        ...(adapter.plan === undefined
          ? {}
          : {
              plan: {
                id: adapter.plan.id,
                termsURL: adapter.plan.termsURL,
                enabled: this.#enabledPlans.has(adapter.plan.id),
              },
            }),
        localOrigins: localOrigins.sort(),
        credentialEnvNames: credentialEnvNames.sort(),
        ...(defaultLocalOrigin === undefined ? {} : { defaultLocalOrigin }),
      };
    });
  }

  /** Apply model-turn text redaction to other persisted output from this model. */
  redactOutputText(name: string, text: string): string {
    const entry = this.has(name) ? this.#entries[name] : undefined;
    return redactText(text, entry?.maskCredential);
  }

  supportsEffort(name: string): boolean {
    return this.has(name) && this.#entries[name]?.effort === true;
  }

  list() {
    return Object.entries(this.#entries)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([name, entry]) => ({
        name,
        provider: entry.model.provider,
        modelId: entry.model.modelId,
        adapter: entry.adapter ?? entry.model.provider,
        local: entry.local ?? false,
        effort: entry.effort === true,
        ...(entry.plan === undefined ? {} : { plan: entry.plan }),
        available: entry.unavailableReason === undefined,
        ...(entry.unavailableReason === undefined
          ? {}
          : { unavailableReason: entry.unavailableReason }),
        ...(entry.price === undefined ? {} : { price: entry.price }),
      }));
  }

  prepareReadReplay(key: ResumeAttemptKey, name: string, assignedEffort: Effort | null) {
    const entry = this.has(name) ? this.#entries[name] : undefined;
    const model = entry?.replayModel;
    if (!this.journalDb) return { kind: "disabled" } as const;
    if (!entry || model?.specificationVersion !== "v4" || !this.isAvailable(name))
      return { kind: "model" } as const;
    const effort = entry.effort === true ? assignedEffort : null;
    const route = journalRoute(entry, name, effort);
    if (!route) return { kind: "settings" } as const;
    const { version } = createRequire(import.meta.url)("ai/package.json") as { version: string };
    const headers = { "user-agent": `ai/${version}` };
    const mask = entry.maskCredential ?? exactCredentialMask("");
    const store = new ResumeStore(this.journalDb(), mask);
    const replay = store.verifyReplay(key, key.attempt, {
      provider: model.provider,
      model: model.modelId,
      settingsFingerprint: readJournalSettingsFingerprint(route, headers),
    });
    if (replay.kind !== "verified") return replay;
    // verifyReplay checks the canonical SDK input; the adapter adds transport credentials.
    const normalized = replay.input as JournalParams & Record<"provider" | "model", string>;
    const { provider, model: modelId, ...input } = normalized;
    if (Object.hasOwn(input, "headers") || Object.hasOwn(input, "abortSignal"))
      return { kind: "format" } as const;
    return {
      kind: "ready",
      input,
      store,
      send: async (signal: AbortSignal) => {
        const started = this.#clock.now();
        signal.throwIfAborted();
        // The snapshot is already normalized by the adapter preset. No SDK retry or tool loop.
        const response = await model.doGenerate({ ...input, headers, abortSignal: signal });
        signal.throwIfAborted();
        const result = readJournalCompletion(response, mask);
        return {
          ...result,
          provider,
          turn: {
            provider,
            model: modelId,
            modelName: name,
            effort,
            ...tokens(result.usage),
            costUsd: costUsd(result.usage, entry.price),
            durationMs: this.#clock.now() - started,
            finishReason: result.result.finishReason,
            toolCallIds: result.content.flatMap((part) =>
              part.type === "tool-call" ? [maskExactCredentials(part.toolCallId, mask)] : [],
            ),
          },
        };
      },
    } as const;
  }

  async run(request: ModelRun): Promise<void> {
    request.assertWorkerOwner?.();
    request.assertWorkerBudget?.();
    const entry = this.has(request.model) ? this.#entries[request.model] : undefined;
    if (entry === undefined) {
      const error = `The ${request.role} model "${request.model}" is not registered with the model connector.`;
      request.record({
        provider: "none",
        model: request.model,
        modelName: request.model,
        effort: null,
        error,
        errorKind: "other",
      });
      throw new Error(error);
    }
    const mask = (text: string) => maskExactCredentials(text, entry.maskCredential);
    const effort = request.role !== "coordinator" && entry.effort === true ? request.effort : null;
    let started = this.#clock.now();
    let snapshot: StoredTurnInput | undefined;
    let captureFailed = false;
    let takeTurnAttempt: (() => ResumeAttemptKey | undefined) | undefined;
    let turnLinkFailed = false;
    // Without journal or snapshot metadata, preserve the single-argument callback.
    const recordTurn = (entry: ModelRecord, input?: StoredTurnInput, failed = false) => {
      request.assertWorkerOwner?.();
      const attempt = takeTurnAttempt?.();
      if (attempt) {
        try {
          request.record(entry, input, failed, attempt);
        } catch (error) {
          // The turn and the link rolled back together. Never replace them with an unlinked turn.
          turnLinkFailed = true;
          throw error;
        }
      } else if (input !== undefined || failed) request.record(entry, input, failed);
      else request.record(entry);
    };
    try {
      if (entry.unavailableReason === "missing_api_key") throw missingProviderKeyError();
      if (entry.unavailableReason === "plan_preset_disabled" && entry.plan !== undefined)
        throw new PlanPresetDisabled(entry.plan);
      const journal =
        this.journalDb &&
        entry.journalModel &&
        request.readWorkerSessionId !== undefined &&
        request.role !== "coordinator" &&
        request.role !== "orchestrator"
          ? readWorkerSendJournal(
              this.journalDb(),
              this.#clock,
              request.readWorkerSessionId,
              request.role,
              entry.maskCredential,
              request.checkWorkerTime,
              request.observeWorkerPreflight,
              request.assertWorkerOwner,
              journalRoute(entry, request.model, effort),
              request.readWorkerLimits,
              request.assertWorkerBudget,
              request.readWorkerCheckout,
            )
          : undefined;
      takeTurnAttempt = journal?.takeTurnAttempt;
      const assertOwner = request.assertWorkerOwner;
      request.bindWorkerToolReceipt?.(
        assertOwner === undefined ? undefined : journal?.beginToolReceipt,
      );
      const modelAtBoundary =
        (journal && entry.journalModel?.(journal.middleware)) ??
        (assertOwner || request.assertWorkerBudget
          ? wrapLanguageModel({
              model: entry.model,
              middleware: {
                wrapGenerate: async ({ doGenerate }) => {
                  assertOwner?.();
                  request.assertWorkerBudget?.();
                  const result = await doGenerate();
                  assertOwner?.();
                  return result;
                },
              },
            })
          : entry.model);
      const model = !request.captureInput
        ? modelAtBoundary
        : wrapLanguageModel({
            model: modelAtBoundary,
            middleware: {
              transformParams: async ({ params }) => {
                // At this boundary SDK preparation (including any Worker override)
                // has run; the adapter has not yet added transport credentials.
                try {
                  snapshot = turnInputSnapshot(
                    {
                      provider: entry.model.provider,
                      model: entry.model.modelId,
                      modelName: request.model,
                      effort: params.reasoning ?? null,
                      messages: params.prompt,
                      tools: params.tools ?? [],
                      toolChoice: params.toolChoice,
                      responseFormat: params.responseFormat,
                      maxOutputTokens: params.maxOutputTokens,
                      temperature: params.temperature,
                      stopSequences: params.stopSequences,
                      topP: params.topP,
                      topK: params.topK,
                      presencePenalty: params.presencePenalty,
                      frequencyPenalty: params.frequencyPenalty,
                      seed: params.seed,
                    },
                    entry.maskCredential,
                  );
                  captureFailed = false;
                } catch {
                  snapshot = undefined;
                  captureFailed = true;
                }
                return params;
              },
            },
          });
      await (request.workerGenerate ?? generateText)({
        model,
        ...(request.signal === undefined ? {} : { abortSignal: request.signal }),
        ...(effort === null ? {} : { reasoning: effort }),
        system: request.system,
        prompt: request.prompt,
        tools: request.tools,
        stopWhen: isStepCount(request.maxSteps),
        onStepStart: () => {
          journal?.nextStep();
          snapshot = undefined;
          captureFailed = false;
          started = this.#clock.now();
        },
        onStepFinish: (step) => {
          if (request.signal?.aborted) return;
          recordTurn(
            {
              step: step.stepNumber,
              provider: step.model.provider,
              model: step.model.modelId,
              modelName: request.model,
              effort,
              ...tokens(step.usage),
              costUsd: costUsd(step.usage, entry.price),
              durationMs: this.#clock.now() - started,
              finishReason: step.finishReason,
              toolCallIds: step.toolCalls.map((call) => mask(call.toolCallId)),
              ...(step.text.length === 0
                ? {}
                : { text: redactText(step.text, entry.maskCredential) }),
            },
            snapshot,
            captureFailed,
          );
          snapshot = undefined;
          captureFailed = false;
        },
      });
    } catch (error) {
      if (turnLinkFailed) throw error;
      const cause = RetryError.isInstance(error) ? error.lastError : error;
      if (cause instanceof WorkerBudgetHeld) throw cause;
      const failure = describeError(error, mask);
      const rejectedUsage =
        cause instanceof ReadWorkerJournalResultRejected ? cause.usage : undefined;
      const omitSnapshot =
        request.signal?.aborted ||
        cause instanceof ReadWorkerJournalResultRejected ||
        cause instanceof ReadWorkerJournalUnsent ||
        (cause instanceof Error && cause.name === "AbortError");
      try {
        recordTurn(
          {
            provider: entry.model.provider,
            model: entry.model.modelId,
            modelName: request.model,
            effort,
            ...failure,
            ...(cause instanceof ReadWorkerJournalUnsent
              ? {
                  inputTokens: 0,
                  outputTokens: 0,
                  cacheReadTokens: 0,
                  cacheWriteTokens: 0,
                  costUsd: 0,
                }
              : rejectedUsage === undefined
                ? {}
                : { ...tokens(rejectedUsage), costUsd: costUsd(rejectedUsage, entry.price) }),
          },
          omitSnapshot ? undefined : snapshot,
          !omitSnapshot && captureFailed,
        );
      } catch (recordError) {
        if (cause instanceof ReadWorkerJournalResultRejected && cause.resultRedacted) throw cause;
        throw recordError;
      }
      if (
        cause instanceof PaygoFailure ||
        cause instanceof PlanQuotaFailure ||
        cause instanceof PlanPresetDisabled ||
        cause instanceof ReadWorkerJournalUnsent ||
        (cause instanceof ReadWorkerJournalResultRejected && cause.resultRedacted)
      )
        throw cause;
      // SDK errors can carry whole upstream responses and request metadata.
      if (entry.maskCredential !== undefined) throw credentialSafeError(failure);
      throw error;
    }
  }
}

/** Never expose request paths, URL credentials, query strings or fragments. */
function safeLocalOrigin(value: string | undefined): string | undefined {
  const base = providerBaseURL(value);
  return base !== undefined && checkSecrets(base.hostname).ok ? base.origin : undefined;
}

function credentialSafeError({
  error,
  errorKind,
  statusCode,
}: Pick<ModelErrorRecord, "error" | "errorKind" | "statusCode">): Error {
  if (statusCode !== undefined || errorKind === "provider") {
    return new APICallError({
      message: error,
      url: "",
      requestBodyValues: {},
      ...(statusCode === undefined ? {} : { statusCode }),
      isRetryable: false,
    });
  }
  const safe = new Error(error);
  if (errorKind === "timeout") safe.name = "TimeoutError";
  return safe;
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
  mask: (text: string) => string = (text) => text,
): Pick<ModelErrorRecord, "error" | "errorKind" | "statusCode" | "resetAt"> {
  const message = redactSecrets(
    mask(error instanceof Error ? error.message : "The model call failed."),
  ).text.slice(0, ERROR_TEXT_LIMIT);
  const cause = RetryError.isInstance(error) ? error.lastError : error;
  if (APICallError.isInstance(cause)) {
    const status = cause.statusCode;
    return {
      error: message,
      errorKind:
        cause instanceof PaygoFailure ||
        cause instanceof PlanQuotaFailure ||
        cause instanceof PlanPresetDisabled
          ? cause.kind
          : kindOfStatus(status),
      ...(cause instanceof PlanQuotaFailure && cause.resetAt !== undefined
        ? { resetAt: cause.resetAt }
        : {}),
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
