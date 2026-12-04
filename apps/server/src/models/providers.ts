import process from "node:process";
import { createAnthropic } from "@ai-sdk/anthropic";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { z } from "zod";
import { isReservedServerSecretEnv } from "../settings.js";
import {
  getAdapter,
  KEY_TRANSPORT_ERROR,
  permitsProviderKey,
  providerBaseURL,
} from "./adapters.js";
import type { ModelCatalog, ModelEntry } from "./connector.js";
import { validatePaygoConfig } from "./paygo.js";
import { paygoModel } from "./paygo-model.js";

/** US dollars per million tokens (see `ModelPrice`). */
const Price = z.strictObject({
  inputPerMTok: z.number().nonnegative(),
  outputPerMTok: z.number().nonnegative(),
  cacheReadPerMTok: z.number().nonnegative().optional(),
  cacheWritePerMTok: z.number().nonnegative().optional(),
});

const BaseURL = z.url().refine((value) => providerBaseURL(value) !== undefined);
const RESERVED_KEY_ERROR = "apiKeyEnv must refer to a dedicated model key.";
const ApiKeyEnv = z
  .string()
  .regex(/^[A-Za-z_][A-Za-z0-9_]*$/)
  .refine((name) => !isReservedServerSecretEnv(name), RESERVED_KEY_ERROR);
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

interface CatalogOptions {
  env?: Readonly<Record<string, string | undefined>>;
  fetch?: typeof fetch;
}

export function modelCatalog(
  configs: Record<string, ModelConfig>,
  options: CatalogOptions = {},
): ModelCatalog {
  return Object.fromEntries(
    Object.entries(configs).map(([name, config]) => [name, modelEntry(name, config, options)]),
  );
}

function modelEntry(
  name: string,
  config: ModelConfig,
  { env = process.env, fetch: customFetch }: CatalogOptions,
): ModelEntry {
  const adapterId = "adapter" in config ? config.adapter : config.provider;
  const adapter = getAdapter(adapterId);
  if (adapter === undefined) throw new Error(`Model "${name}" has an unknown adapter.`);
  validatePaygoConfig(adapter, config.baseURL, config.apiKeyEnv);
  const modelId = "modelId" in config ? config.modelId : config.model;
  const legacyCompatible = "provider" in config && config.provider === "openai-compatible";
  const local = adapter.local || (legacyCompatible && config.apiKeyEnv === undefined);
  const keyEnv = config.apiKeyEnv ?? adapter.apiKeyEnv;
  if (keyEnv !== undefined && isReservedServerSecretEnv(keyEnv)) {
    throw new Error(RESERVED_KEY_ERROR);
  }
  const apiKey =
    keyEnv !== undefined && Object.hasOwn(env, keyEnv) ? env[keyEnv]?.trim() : undefined;
  if (!local && keyEnv === undefined) throw new Error(`Model "${name}" must set apiKeyEnv.`);
  if (keyEnv !== undefined && !apiKey && (!local || config.apiKeyEnv !== undefined)) {
    throw new Error(`Model "${name}" needs the environment variable ${keyEnv}.`);
  }

  const legacyBaseURL =
    "provider" in config && config.provider === "anthropic" ? env.ANTHROPIC_BASE_URL : undefined;
  const base = providerBaseURL(config.baseURL ?? legacyBaseURL ?? adapter.defaultBaseURL);
  if (base === undefined) throw new Error(`Model "${name}" needs a valid API baseURL.`);
  if (apiKey && !permitsProviderKey(base)) throw new Error(KEY_TRANSPORT_ERROR);

  const baseURL = base.href.replace(/\/$/, "");
  const providerFetchWithKey: typeof fetch = (input, init) => {
    const destination = URL.parse(input instanceof Request ? input.url : input);
    if (destination === null || !permitsProviderKey(destination)) {
      throw new Error(KEY_TRANSPORT_ERROR);
    }
    return (customFetch ?? fetch)(input, { ...init, redirect: "error" });
  };
  if (adapter.paygo !== undefined && apiKey !== undefined) {
    return {
      ...paygoModel({
        adapter,
        provider: adapter.paygo,
        modelId,
        baseURL,
        apiKey,
        enableEffort: config.effort !== false,
        fetch: providerFetchWithKey,
      }),
      adapter: adapter.id,
      local: false,
      ...(config.price === undefined ? {} : { price: config.price }),
      maskCredential: (text: string) => text.replaceAll(apiKey, "<SECRET>"),
    };
  }
  const providerFetch = apiKey ? providerFetchWithKey : customFetch;
  const transport = {
    baseURL,
    ...(apiKey ? { apiKey } : {}),
    ...(providerFetch === undefined ? {} : { fetch: providerFetch }),
  };
  const model =
    adapter.protocol === "anthropic"
      ? createAnthropic(transport)(modelId)
      : createOpenAICompatible({
          ...transport,
          name: legacyCompatible ? config.name : adapter.id,
          supportsStructuredOutputs: adapter.capabilities.structuredOutput,
        })(modelId);

  return {
    model,
    adapter: adapter.id,
    local,
    effort: config.effort ?? adapter.capabilities.reasoningEffort,
    ...(config.price === undefined ? {} : { price: config.price }),
    ...(apiKey ? { maskCredential: (text: string) => text.replaceAll(apiKey, "<SECRET>") } : {}),
  };
}
