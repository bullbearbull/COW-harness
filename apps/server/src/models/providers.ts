import process from "node:process";
import { createAnthropic } from "@ai-sdk/anthropic";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { z } from "zod";
import {
  getAdapter,
  KEY_TRANSPORT_ERROR,
  permitsProviderKey,
  providerBaseURL,
} from "./adapters.js";
import type { ModelCatalog, ModelEntry } from "./connector.js";
import {
  type CredentialEnvironment,
  credentialEnvError,
  missingProviderKeyError,
  readModelKey,
} from "./credentials.js";
import { standardCredentialEnv, validatePaygoConfig } from "./paygo.js";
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
export const ModelConfig = z.union([AdapterModelConfig, LegacyModelConfig]);
export type ModelConfig = z.infer<typeof ModelConfig>;
export const ModelCatalogConfig = z.record(z.string().min(1).max(100), ModelConfig);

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
  const enabled = enabledPlanPresets(options.env ?? process.env);
  return Object.fromEntries(
    Object.entries(configs).map(([name, config]) => [
      name,
      modelEntry(name, config, options, enabled),
    ]),
  );
}

function modelEntry(
  name: string,
  config: ModelConfig,
  { env = process.env, fetch: customFetch }: CatalogOptions,
  enabled: ReadonlySet<PlanId>,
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
    throw new Error("A subscription key variable is reserved for its fixed plan preset.");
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
  const apiKey = readModelKey(keyEnv, env);
  if (!local && keyEnv === undefined) throw new Error(`Model "${name}" must set apiKeyEnv.`);
  if (!local && plan === undefined && !apiKey) {
    throw new Error(`Model "${name}" needs the environment variable ${keyEnv}.`);
  }
  if (plan !== undefined && apiKey !== undefined && !acceptsPlanKey(plan, apiKey))
    throw new Error("The configured credential does not match this plan’s documented key prefix.");

  if (
    plan !== undefined &&
    apiKey !== undefined &&
    apiKey === readModelKey(standardCredentialEnv(plan.provider), env)
  )
    throw new Error("A subscription plan and pay-as-you-go must use different credentials.");

  const legacyBaseURL =
    "provider" in config && config.provider === "anthropic" ? env.ANTHROPIC_BASE_URL : undefined;
  const base = providerBaseURL(config.baseURL ?? legacyBaseURL ?? adapter.defaultBaseURL);
  if (base === undefined) throw new Error(`Model "${name}" needs a valid API baseURL.`);
  if (apiKey && !permitsProviderKey(base)) throw new Error(KEY_TRANSPORT_ERROR);

  const metadata = {
    adapter: adapter.id,
    local,
    ...(plan === undefined ? {} : { plan }),
    effort: config.effort ?? adapter.capabilities.reasoningEffort,
    ...(config.price === undefined ? {} : { price: config.price }),
  };
  if (keyEnv !== undefined && apiKey === undefined) {
    return {
      ...metadata,
      model: unavailableModel(`${adapter.id}.chat`, modelId, missingProviderKeyError),
      unavailableReason: "missing_api_key",
    };
  }

  const baseURL = base.href.replace(/\/$/, "");
  const providerFetch: typeof fetch = (input, init) => {
    if (apiKey !== undefined) {
      const destination = URL.parse(input instanceof Request ? input.url : input);
      if (destination === null || !permitsProviderKey(destination)) {
        throw new Error(KEY_TRANSPORT_ERROR);
      }
    }
    return (customFetch ?? fetch)(input, { ...init, redirect: "error" });
  };
  const dialect = adapter.paygo ?? plan?.provider;
  if (dialect !== undefined && apiKey !== undefined) {
    return {
      ...paygoModel({
        adapter,
        provider: dialect,
        modelId,
        baseURL,
        apiKey,
        enableEffort: config.effort !== false,
        fetch: providerFetch,
      }),
      adapter: adapter.id,
      local: false,
      ...(plan === undefined ? {} : { plan }),
      ...(config.price === undefined ? {} : { price: config.price }),
      maskCredential: (text: string) => text.replaceAll(apiKey, "<SECRET>"),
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
    model,
    ...(apiKey ? { maskCredential: (text: string) => text.replaceAll(apiKey, "<SECRET>") } : {}),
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
