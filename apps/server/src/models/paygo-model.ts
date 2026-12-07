import { createAnthropic } from "@ai-sdk/anthropic";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { Effort } from "@cow-harness/protocol";
import { type LanguageModelMiddleware, UnsupportedFunctionalityError, wrapLanguageModel } from "ai";
import type { ProviderAdapter } from "./adapters.js";
import { effortMap, outputMode, type PaygoProvider, stepReasoningFormat } from "./paygo.js";
import { checkPaygoResponse } from "./paygo-errors.js";

type ChatSettings = Parameters<typeof createOpenAICompatible>[0];
type UsageConverter = NonNullable<ChatSettings["convertUsage"]>;

function tokenCount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function usageConverter(provider: PaygoProvider): UsageConverter {
  return (usage) => {
    const input = tokenCount(usage?.prompt_tokens);
    const output = tokenCount(usage?.completion_tokens);
    const read = tokenCount(
      provider === "stepfun"
        ? (usage?.cached_tokens ?? usage?.prompt_tokens_details?.cached_tokens)
        : usage?.prompt_tokens_details?.cached_tokens,
    );
    const reasoning = tokenCount(usage?.completion_tokens_details?.reasoning_tokens);
    return {
      inputTokens: {
        total: input,
        noCache: input === undefined || read === undefined ? undefined : Math.max(0, input - read),
        cacheRead: read,
        cacheWrite: undefined,
      },
      outputTokens: {
        total: output,
        text:
          output === undefined || reasoning === undefined
            ? undefined
            : Math.max(0, output - reasoning),
        reasoning,
      },
    };
  };
}

interface PaygoModelOptions {
  adapter: ProviderAdapter;
  provider: PaygoProvider;
  modelId: string;
  baseURL: string;
  apiKey: string;
  enableEffort: boolean;
  fetch: typeof fetch;
}

/** Only the provider preset, not SDK defaults for other vendors, controls optional settings. */
export function paygoModel(options: PaygoModelOptions) {
  const { adapter, provider, modelId, baseURL, apiKey } = options;
  const isMessages = adapter.protocol === "anthropic";
  const output = outputMode(provider, adapter.protocol, modelId);
  const levels = options.enableEffort ? effortMap(provider, adapter.protocol, modelId) : undefined;
  const request: typeof fetch = async (input, init) =>
    checkPaygoResponse(provider, await options.fetch(input, init), adapter.plan !== undefined);
  const name = adapter.id;
  const optionsKey = name.replace(/-([a-z])/g, (_, letter: string) => letter.toUpperCase());
  const transport = { baseURL, fetch: request };
  const model = isMessages
    ? createAnthropic({
        ...transport,
        name: `${name}.messages`,
        ...(provider === "qwencloud" ? { apiKey } : { authToken: apiKey }),
      })(modelId)
    : createOpenAICompatible({
        ...transport,
        apiKey,
        name,
        supportsStructuredOutputs: output === "json_schema",
        includeUsage: provider === "minimax" || provider === "qwencloud",
        convertUsage: usageConverter(provider),
        transformRequestBody: (body) => ({
          ...body,
          ...(provider === "stepfun" && stepReasoningFormat(modelId)
            ? { reasoning_format: "deepseek-style" }
            : {}),
          ...(provider === "minimax" &&
          ["MiniMax-M4", "MiniMax-M3.1-Flash", "MiniMax-M3"].includes(modelId)
            ? { reasoning_split: true }
            : {}),
        }),
      })(modelId);

  const preset = (inner = model) =>
    wrapLanguageModel({
      model: inner,
      middleware: {
        transformParams: async ({ params, type }) => {
          if (adapter.plan !== undefined) {
            if (type === "stream" && !adapter.capabilities.streaming)
              throw new UnsupportedFunctionalityError({
                functionality: "streaming on this subscription preset",
              });
            if ((params.tools?.length ?? 0) > 0 && !adapter.capabilities.tools)
              throw new UnsupportedFunctionalityError({
                functionality: "tools on this subscription preset",
              });
            if (params.reasoning !== undefined && levels === undefined)
              throw new UnsupportedFunctionalityError({
                functionality:
                  "configurable reasoning effort on this subscription model and protocol",
              });
            if (
              provider === "zai" &&
              isMessages &&
              params.toolChoice !== undefined &&
              params.toolChoice.type !== "auto"
            )
              throw new UnsupportedFunctionalityError({
                functionality: "explicit tool selection on Z.AI plan Messages",
              });
          }
          const { reasoning, providerOptions: _vendorOptions, ...plain } = params;
          const format = params.responseFormat;
          const json = format?.type === "json";
          if (json && (output === "none" || (isMessages && format.schema === undefined)))
            throw new UnsupportedFunctionalityError({
              functionality: "structured output for this model and protocol",
            });
          if (
            isMessages &&
            provider === "minimax" &&
            params.toolChoice &&
            params.toolChoice.type !== "auto"
          )
            throw new UnsupportedFunctionalityError({
              functionality: "explicit tool selection on MiniMax Messages",
            });
          const parsed = Effort.safeParse(reasoning);
          const effort = parsed.success ? levels?.[parsed.data] : undefined;
          if (isMessages)
            return {
              ...plain,
              providerOptions: {
                anthropic: {
                  ...(effort === undefined ? {} : { effort }),
                  ...(effort !== undefined && provider === "minimax"
                    ? { thinking: { type: "adaptive" } }
                    : {}),
                  ...(json ? { structuredOutputMode: "outputFormat" } : {}),
                },
              },
            };

          const jsonInstruction =
            json && (output === "json_object" || format.schema === undefined)
              ? format.schema === undefined
                ? "Return a JSON object."
                : `Return a JSON object. Match this JSON Schema:\n${JSON.stringify(format.schema)}`
              : undefined;
          return {
            ...plain,
            ...(json && output === "json_object" && format.schema !== undefined
              ? { responseFormat: { type: "json" as const } }
              : {}),
            ...(jsonInstruction === undefined
              ? {}
              : { prompt: [{ role: "system", content: jsonInstruction }, ...plain.prompt] }),
            ...(effort === undefined
              ? {}
              : { providerOptions: { [optionsKey]: { reasoningEffort: effort } } }),
          };
        },
      },
    });
  return {
    effort: levels !== undefined,
    model: preset(),
    ...(name === "minimax-anthropic"
      ? {
          replayModel: model,
          journalModel: (middleware: LanguageModelMiddleware) =>
            preset(wrapLanguageModel({ model, middleware })),
        }
      : {}),
  };
}
