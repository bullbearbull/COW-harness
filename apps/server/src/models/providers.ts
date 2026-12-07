import { createHash } from "node:crypto";
import process from "node:process";
import { createAnthropic } from "@ai-sdk/anthropic";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { type LanguageModelMiddleware, wrapLanguageModel } from "ai";
import { z } from "zod";
import { exactCredentialMask, redactText } from "../redaction.js";
import { getAdapter, providerBaseURL } from "./adapters.js";
import type { ModelCatalog, ModelEntry } from "./connector.js";
import {
  CredentialOriginError,
  readCredentialOrigins,
  requireCredentialOrigin,
} from "./credential-origins.js";
import {
  type CredentialEnvironment,
  credentialEnvError,
  missingProviderKeyError,
  readModelKey,
} from "./credentials.js";
import { effortMap, standardCredentialEnv, validatePaygoConfig } from "./paygo.js";
import { paygoModel } from "./paygo-model.js";
import {
  acceptsPlanKey,
  enabledPlanPresets,
  isPlanCredentialEnv,
  type PlanId,
  PlanPresetDisabled,
  validatePlanModel,
} from "./plans.js";

/** US dollars per million tokens (see `ModelPrice`). */
const Price = z.strictObject({
  inputPerMTok: z.number().nonnegative(),
  outputPerMTok: z.number().nonnegative(),
  cacheReadPerMTok: z.number().nonnegative().optional(),
  cacheWritePerMTok: z.number().nonnegative().optional(),
});

const BaseURL = z.url().refine((value) => providerBaseURL(value) !== undefined);
const ApiKeyEnv = z.string().superRefine((name, ctx) => {
  const error = credentialEnvError(name);
  if (error !== undefined) ctx.addIssue({ code: "custom", message: error });
});
const Options = {
  baseURL: BaseURL.optional(),
  apiKeyEnv: ApiKeyEnv.optional(),
  effort: z.boolean().optional(),
  price: Price.optional(),
};

/** Legacy names for the native Anthropic API and generic OpenAI-compatible servers. */
const LegacyModelConfig = z.discriminatedUnion("provider", [
  z.strictObject({ ...Options, provider: z.literal("anthropic"), model: z.string().min(1) }),
  z.strictObject({
    ...Options,
    provider: z.literal("openai-compatible"),
    model: z.string().min(1),
    baseURL: BaseURL,
    name: z.string().min(1).default("local"),
  }),
]);

const AdapterModelConfig = z.strictObject({
  ...Options,
  adapter: z.string().refine((id) => getAdapter(id) !== undefined),
  modelId: z.string().min(1),
});

/** The model a layer can use; configuration contains environment variable names, not keys. */
const MODEL_JSON_RESPONSE_LIMIT = 16 * 1024 * 1024;
const MODEL_ERROR_RESPONSE_LIMIT = 1024 * 1024;
const MODEL_STREAM_RESPONSE_LIMIT = 64 * 1024 * 1024;
const MODEL_STREAM_LINE_LIMIT = 2 * 1024 * 1024;

/** The pinned SDKs send JSON strings and choose the reader from the request mode. */
function isStreamingRequest(init: RequestInit | undefined): boolean {
  if (typeof init?.body !== "string") return false;
  try {
    const input: unknown = JSON.parse(init.body);
    return (
      typeof input === "object" && input !== null && "stream" in input && input.stream === true
    );
  } catch {
    return false;
  }
}

/** Keep response parsing and retry classification in the existing SDK paths. */
function boundedModelResponse(response: Response, stream: boolean): Response {
  if (response.body === null) return response;
  const limit = !response.ok
    ? MODEL_ERROR_RESPONSE_LIMIT
    : stream
      ? MODEL_STREAM_RESPONSE_LIMIT
      : MODEL_JSON_RESPONSE_LIMIT;
  const reader = response.body.getReader();
  let bytes = 0;
  let line = 0;
  let stopped = false;
  const stop = (reason?: unknown) => {
    if (stopped) return;
    stopped = true;
    // SDK error inspection may tee the stream; do not await cancellation.
    void reader.cancel(reason).catch(() => undefined);
    reader.releaseLock();
  };
  const body = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        let next: ReadableStreamReadResult<Uint8Array>;
        try {
          next = await reader.read();
        } catch (error) {
          if (stopped) return;
          stopped = true;
          reader.releaseLock();
          controller.error(error);
          return;
        }
        if (stopped) return;
        if (next.done) {
          stopped = true;
          reader.releaseLock();
          controller.close();
          return;
        }
        const chunk = next.value;
        bytes += chunk.byteLength;
        let oversized = bytes > limit;
        if (stream && !oversized) {
          for (const byte of chunk) {
            if (byte === 0x0a || byte === 0x0d) line = 0;
            else if (++line > MODEL_STREAM_LINE_LIMIT) {
              oversized = true;
              break;
            }
          }
        }
        if (oversized) {
          stop();
          controller.error(new TypeError("The model response exceeded its size limit."));
          return;
        }
        controller.enqueue(chunk);
      },
      cancel: stop,
    },
    { highWaterMark: 0 },
  );
  const bounded = new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
  Object.defineProperties(bounded, {
    url: { value: response.url },
    redirected: { value: response.redirected },
    type: { value: response.type },
  });
  return bounded;
}

export const ModelConfig = z.union([AdapterModelConfig, LegacyModelConfig]);
export type ModelConfig = z.infer<typeof ModelConfig>;
export const ModelCatalogConfig = z.record(z.string().min(1).max(100), ModelConfig);

export interface ProviderCredentialStatus {
  envName: string;
  present: boolean;
  plan?: { id: PlanId; termsURL: string; enabled: boolean };
}

/** The same variable selection as the catalog, projected to names and booleans only. */
export function providerCredentialStatus(
  configs: Readonly<Record<string, ModelConfig>>,
  env: CredentialEnvironment = process.env,
): ProviderCredentialStatus[] {
  const names = new Map<string, ProviderCredentialStatus["plan"]>();
  const enabled = enabledPlanPresets(env);
  for (const config of Object.values(configs)) {
    const adapter = getAdapter("adapter" in config ? config.adapter : config.provider);
    const envName = config.apiKeyEnv ?? adapter?.apiKeyEnv;
    if (envName === undefined || credentialEnvError(envName) !== undefined) continue;
    const plan = adapter?.plan;
    names.set(
      envName,
      plan === undefined
        ? names.get(envName)
        : { id: plan.id, termsURL: plan.termsURL, enabled: enabled.has(plan.id) },
    );
  }
  return [...names]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([envName, plan]) => ({
      envName,
      present: readModelKey(envName, env) !== undefined,
      ...(plan === undefined ? {} : { plan }),
    }));
}

/** Legacy generic endpoints remain local only when they have no named key. */
export function isLocalModelConfig(config: ModelConfig): boolean {
  if ("adapter" in config) return getAdapter(config.adapter)?.local === true;
  return config.provider === "openai-compatible" && config.apiKeyEnv === undefined;
}

interface CatalogOptions {
  env?: CredentialEnvironment;
  fetch?: typeof fetch;
}

export function modelCatalog(
  configs: Record<string, ModelConfig>,
  options: CatalogOptions = {},
): ModelCatalog {
  const env = options.env ?? process.env;
  const enabled = enabledPlanPresets(env);
  const approved = readCredentialOrigins(env);
  return Object.fromEntries(
    Object.entries(configs).map(([name, config]) => [
      name,
      modelEntry(name, config, options, enabled, approved),
    ]),
  );
}

function modelEntry(
  name: string,
  config: ModelConfig,
  { env = process.env, fetch: customFetch }: CatalogOptions,
  enabled: ReadonlySet<PlanId>,
  approved: ReturnType<typeof readCredentialOrigins>,
): ModelEntry {
  const adapterId = "adapter" in config ? config.adapter : config.provider;
  const adapter = getAdapter(adapterId);
  if (adapter === undefined) throw new Error(`Model "${name}" has an unknown adapter.`);
  validatePaygoConfig(adapter, config.baseURL, config.apiKeyEnv);
  const modelId = "modelId" in config ? config.modelId : config.model;
  const plan = adapter.plan;
  if (plan !== undefined) validatePlanModel(plan, modelId);
  const legacyCompatible = "provider" in config && config.provider === "openai-compatible";
  const local = isLocalModelConfig(config);
  const keyEnv = config.apiKeyEnv ?? adapter.apiKeyEnv;
  if (keyEnv !== undefined) {
    const error = credentialEnvError(keyEnv);
    if (error !== undefined) throw new Error(error);
  }
  if (plan === undefined && keyEnv !== undefined && isPlanCredentialEnv(keyEnv)) {
    throw new Error(
      "A subscription key variable is reserved for its fixed plan preset. " +
        "For custom COW_MODELS adapters, move the credential to a different server environment variable, update apiKeyEnv, and recreate the server.",
    );
  }
  if (plan !== undefined && !enabled.has(plan.id)) {
    return {
      adapter: adapter.id,
      local: false,
      plan,
      effort: false,
      model: unavailableModel(`${adapter.id}.chat`, modelId, () => new PlanPresetDisabled(plan)),
      unavailableReason: "plan_preset_disabled",
    };
  }
  if (!local && keyEnv === undefined) throw new Error(`Model "${name}" must set apiKeyEnv.`);

  const legacyBaseURL =
    "provider" in config && config.provider === "anthropic" ? env.ANTHROPIC_BASE_URL : undefined;
  const base = providerBaseURL(config.baseURL ?? legacyBaseURL ?? adapter.defaultBaseURL);
  if (base === undefined) throw new Error(`Model "${name}" needs a valid API baseURL.`);
  if (keyEnv !== undefined) requireCredentialOrigin(base, adapter, local, keyEnv, approved);

  const apiKey = readModelKey(keyEnv, env);
  if (plan !== undefined && apiKey !== undefined && !acceptsPlanKey(plan, apiKey))
    throw new Error("The configured credential does not match this plan’s documented key prefix.");
  if (
    plan !== undefined &&
    apiKey !== undefined &&
    apiKey === readModelKey(standardCredentialEnv(plan.provider), env)
  )
    throw new Error("A subscription plan and pay-as-you-go must use different credentials.");
  const dialect = adapter.paygo ?? plan?.provider;
  const showOrigin =
    local && (apiKey === undefined || !base.origin.toLowerCase().includes(apiKey.toLowerCase()));
  const metadata = {
    adapter: adapter.id,
    local,
    ...(showOrigin ? { localOrigin: base.origin } : {}),
    ...(keyEnv === undefined ? {} : { credentialEnvName: keyEnv }),
    ...(plan === undefined ? {} : { plan }),
    effort:
      dialect === undefined
        ? (config.effort ?? adapter.capabilities.reasoningEffort)
        : config.effort !== false && effortMap(dialect, adapter.protocol, modelId) !== undefined,
    ...(config.price === undefined ? {} : { price: config.price }),
  };
  if (keyEnv !== undefined && apiKey === undefined) {
    return {
      ...metadata,
      model: unavailableModel(
        legacyCompatible ? config.name : adapter.id,
        modelId,
        missingProviderKeyError,
      ),
      unavailableReason: "missing_api_key",
    };
  }

  const baseURL = base.href.replace(/\/$/, "");
  // Bump the routing format if a journal-enabled SDK or adapter changes its wire defaults.
  const route = JSON.stringify([
    1,
    adapter.id,
    adapter.protocol,
    modelId,
    baseURL,
    keyEnv ?? null,
    metadata.effort,
    config.price ?? null,
  ]);
  const resumeRoute =
    redactText(route, exactCredentialMask(apiKey ?? "")) === route
      ? { resumeRouteFingerprint: createHash("sha256").update(route).digest("hex") }
      : { resumeRouteFingerprint: null };
  const providerFetch: typeof fetch = async (input, init) => {
    if (apiKey !== undefined) {
      const destination = URL.parse(input instanceof Request ? input.url : input);
      if (destination === null || destination.origin !== base.origin)
        throw new CredentialOriginError("untrusted_origin");
      requireCredentialOrigin(destination, adapter, local, keyEnv, approved);
    }
    return boundedModelResponse(
      await (customFetch ?? fetch)(input, { ...init, redirect: "error" }),
      isStreamingRequest(init),
    );
  };
  if (dialect !== undefined && apiKey !== undefined) {
    return {
      ...metadata,
      ...resumeRoute,
      ...paygoModel({
        adapter,
        provider: dialect,
        modelId,
        baseURL,
        apiKey,
        enableEffort: config.effort !== false,
        fetch: providerFetch,
      }),
      maskCredential: exactCredentialMask(apiKey),
    };
  }
  const transport = { baseURL, ...(apiKey ? { apiKey } : {}), fetch: providerFetch };
  const model =
    adapter.protocol === "anthropic"
      ? createAnthropic(transport)(modelId)
      : createOpenAICompatible({
          ...transport,
          name: legacyCompatible ? config.name : adapter.id,
          supportsStructuredOutputs: adapter.capabilities.structuredOutput,
        })(modelId);

  return {
    ...metadata,
    ...resumeRoute,
    model,
    ...(adapter.id === "anthropic"
      ? {
          replayModel: model,
          journalModel: (middleware: LanguageModelMiddleware) =>
            wrapLanguageModel({ model, middleware }),
        }
      : {}),
    ...(apiKey ? { maskCredential: exactCredentialMask(apiKey) } : {}),
  };
}

// No SDK provider or URL is needed when this model cannot authenticate.
function unavailableModel(
  provider: string,
  modelId: string,
  unavailable: () => Error,
): ModelEntry["model"] {
  const refuse = async (): Promise<never> => {
    throw unavailable();
  };
  return {
    specificationVersion: "v4",
    provider,
    modelId,
    supportedUrls: {},
    doGenerate: refuse,
    doStream: refuse,
  };
}
