import { createAnthropic } from "@ai-sdk/anthropic";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { z } from "zod";
import type { ModelCatalog, ModelEntry } from "./connector.js";

/** US dollars per million tokens (see `ModelPrice`). */
const Price = z.strictObject({
  inputPerMTok: z.number().nonnegative(),
  outputPerMTok: z.number().nonnegative(),
  cacheReadPerMTok: z.number().nonnegative().optional(),
  cacheWritePerMTok: z.number().nonnegative().optional(),
});

/**
 * 02 §2. A model any layer can be assigned: the Anthropic API,
 * or any OpenAI-compatible server (a local model, or later the fine-tuned
 * Coordinator). Keys come from the environment, never from a file in the repo.
 */
export const ModelConfig = z.discriminatedUnion("provider", [
  z.strictObject({
    provider: z.literal("anthropic"),
    model: z.string().min(1),
    apiKey: z.string().min(1).optional(),
    baseURL: z.url().optional(),
    price: Price.optional(),
    effort: z.boolean().optional(),
  }),
  z.strictObject({
    provider: z.literal("openai-compatible"),
    model: z.string().min(1),
    baseURL: z.url(),
    name: z.string().min(1).default("local"),
    apiKey: z.string().min(1).optional(),
    price: Price.optional(),
    effort: z.boolean().optional(),
  }),
]);
export type ModelConfig = z.infer<typeof ModelConfig>;

/** The connector's entry for one catalog name: the model and, when configured, its price. */
export function modelEntry(config: ModelConfig): ModelEntry {
  return {
    model: createModel(config),
    effort: config.effort ?? config.provider === "anthropic",
    ...(config.price === undefined ? {} : { price: config.price }),
  };
}

export const ModelCatalogConfig = z.record(z.string().min(1).max(100), ModelConfig);

export function modelCatalog(configs: Record<string, ModelConfig>): ModelCatalog {
  return Object.fromEntries(
    Object.entries(configs).map(([name, config]) => [name, modelEntry(config)]),
  );
}

export function createModel(config: ModelConfig): ModelEntry["model"] {
  if (config.provider === "anthropic") {
    const anthropic = createAnthropic({
      ...(config.apiKey === undefined ? {} : { apiKey: config.apiKey }),
      ...(config.baseURL === undefined ? {} : { baseURL: config.baseURL }),
    });
    return anthropic(config.model);
  }
  const provider = createOpenAICompatible({
    name: config.name,
    baseURL: config.baseURL,
    ...(config.apiKey === undefined ? {} : { apiKey: config.apiKey }),
  });
  return provider(config.model);
}
