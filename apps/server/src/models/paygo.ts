import type { Effort } from "@cow-harness/protocol";
import type { AdapterProtocol, ProviderAdapter } from "./adapters.js";

export type PaygoProvider = "zai" | "minimax" | "stepfun" | "qwencloud";
export type OutputMode = "none" | "json_object" | "json_schema";
type EffortMap = Readonly<Record<Effort, string>>;

const FOUR = { low: "low", medium: "medium", high: "high", max: "max" } as const;
const THREE_HIGH = { low: "low", medium: "medium", high: "high", max: "high" } as const;
const LOW_HIGH_MAX = { low: "low", medium: "high", high: "high", max: "max" } as const;
const LOW_HIGH = { low: "low", medium: "high", high: "high", max: "high" } as const;
const QWEN_MAX = { low: "low", medium: "high", high: "high", max: "xhigh" } as const;
const QWEN_XHIGH = { low: "low", medium: "medium", high: "xhigh", max: "xhigh" } as const;
const HIGH_MAX = { low: "high", medium: "high", high: "high", max: "max" } as const;

const ZAI_MODELS = ["glm-5.4", "glm-5.3", "glm-5.3-flash"];
const STEP_MODELS = [
  "step-5",
  "step-5-preview",
  "step-3.7-flash",
  "step-3.5-flash",
  "step-3.5-flash-2603",
];
const QWEN_SCHEMA = [
  "qwen4-max",
  "qwen3.8-max",
  "qwen3.8-max-0902",
  "qwen3.8-flash",
  "qwen3.7-max",
  "qwen3.7-plus",
  "qwen3.7-flash",
  "deepseek-v4.1-flash",
  "deepseek-v4.1-flash-1017",
  "deepseek-v4-pro",
];
const QWEN_ANTHROPIC_SCHEMA = [...QWEN_SCHEMA, "glm-5", "glm-5.1", "glm-5.2", "glm-5.3"];

const QWEN_HOST = "https://ap-southeast-1.maas.qwencloudapi.com";
const DIALECTS = {
  zai: {
    key: "ZAI_API_KEY",
    chat: "https://api.z.ai/api/paas/v4",
    messages: "https://api.z.ai/api/anthropic/v1",
    list: false,
    listMessages: false,
  },
  minimax: {
    key: "MINIMAX_API_KEY",
    chat: "https://api.minimax.io/v1",
    messages: "https://api.minimax.io/anthropic/v1",
    list: true,
    listMessages: true,
  },
  stepfun: {
    key: "STEPFUN_API_KEY",
    chat: "https://api.stepfun.ai/v1",
    messages: "https://api.stepfun.ai/v1",
    list: true,
    listMessages: false,
  },
  qwencloud: {
    key: "QWENCLOUD_API_KEY",
    chat: `${QWEN_HOST}/compatible-mode/v1`,
    messages: `${QWEN_HOST}/apps/anthropic/v1`,
    list: false,
    listMessages: false,
  },
} as const;

export function standardCredentialEnv(provider: PaygoProvider): string {
  return DIALECTS[provider].key;
}

function paygo(provider: PaygoProvider, protocol: AdapterProtocol): ProviderAdapter {
  const metadata = DIALECTS[provider];
  const isMessages = protocol === "anthropic";
  return {
    paygo: provider,
    id: isMessages ? `${provider}-anthropic` : provider,
    protocol,
    local: false,
    defaultBaseURL: isMessages ? metadata.messages : metadata.chat,
    apiKeyEnv: metadata.key,
    modelsPath: (isMessages ? metadata.listMessages : metadata.list) ? "/models" : null,
    capabilities: {
      tools: true,
      structuredOutput: provider === "qwencloud" || (!isMessages && provider !== "minimax"),
      reasoningEffort: provider !== "zai" || !isMessages,
      streaming: true,
    },
  };
}

export const PAYGO_ADAPTERS = Object.fromEntries(
  (Object.keys(DIALECTS) as PaygoProvider[])
    .flatMap((provider) => [paygo(provider, "openai-compatible"), paygo(provider, "anthropic")])
    .map((adapter) => [adapter.id, adapter]),
);

export function effortMap(
  provider: PaygoProvider,
  protocol: AdapterProtocol,
  model: string,
): EffortMap | undefined {
  switch (provider) {
    case "zai":
      return protocol === "openai-compatible" && ZAI_MODELS.includes(model)
        ? LOW_HIGH_MAX
        : undefined;
    case "minimax":
      return model === "MiniMax-M4" || model === "MiniMax-M3.1-Flash" ? FOUR : undefined;
    case "stepfun":
      if (model === "step-5") return FOUR;
      if (model === "step-5-preview" || model === "step-3.7-flash") return THREE_HIGH;
      return model === "step-3.5-flash-2603" ? LOW_HIGH : undefined;
    case "qwencloud":
      if (model === "qwen4-max") return QWEN_MAX;
      if (["qwen3.8-max", "qwen3.8-flash"].includes(model)) return QWEN_XHIGH;
      if (
        protocol === "openai-compatible" &&
        [
          "qwen3.8-max-0902",
          "qwen3.8-2.4t-a95b",
          "qwen3.8-27b",
          "qwen3.8-omni-flash",
          "qwen3.6-flash",
        ].includes(model)
      )
        return QWEN_XHIGH;
      if (model === "kimi-k3.1-pro") return FOUR;
      if (model === "glm-5.3") return LOW_HIGH_MAX;
      if (["glm-5.2", "deepseek-v4-pro", "deepseek-v4-flash-0731"].includes(model))
        return protocol === "openai-compatible" && model === "deepseek-v4-flash-0731"
          ? LOW_HIGH_MAX
          : HIGH_MAX;
      if (
        protocol === "openai-compatible" &&
        [
          "glm-5",
          "glm-5.1",
          "deepseek-v4.1-flash",
          "deepseek-v4.1-flash-1017",
          "deepseek-v4-pro-0813",
          "kimi-k3",
        ].includes(model)
      )
        return model === "glm-5" || model === "glm-5.1" ? HIGH_MAX : LOW_HIGH_MAX;
      return undefined;
  }
}

export function outputMode(
  provider: PaygoProvider,
  protocol: AdapterProtocol,
  model: string,
): OutputMode {
  switch (provider) {
    case "zai":
      return protocol === "openai-compatible" && ZAI_MODELS.includes(model)
        ? "json_object"
        : "none";
    case "minimax":
      return "none";
    case "stepfun":
      return protocol === "openai-compatible" && STEP_MODELS.includes(model)
        ? "json_schema"
        : "none";
    case "qwencloud":
      if (protocol === "anthropic")
        return QWEN_ANTHROPIC_SCHEMA.includes(model) ? "json_schema" : "none";
      if (QWEN_SCHEMA.includes(model)) return "json_schema";
      return [
        "qwen4-35b-a3b",
        "qwen3.8-omni-flash",
        "kimi-k3.1-pro",
        "kimi-k3",
        "glm-5.1",
        "deepseek-v4-pro-0813",
        "deepseek-v4-flash-0731",
      ].includes(model)
        ? "json_object"
        : "none";
  }
}

export function stepReasoningFormat(model: string): boolean {
  return STEP_MODELS.includes(model);
}

/** A named preset must use its documented endpoint and credential variable. */
export function validatePaygoConfig(
  adapter: ProviderAdapter,
  baseURL: string | undefined,
  keyEnv: string | undefined,
): void {
  if (adapter.paygo === undefined && adapter.plan === undefined) return;
  if (
    (baseURL !== undefined && baseURL.replace(/\/$/, "") !== adapter.defaultBaseURL) ||
    (keyEnv !== undefined && keyEnv !== adapter.apiKeyEnv)
  )
    throw new Error(
      `The ${adapter.id} preset uses its fixed API address and ${adapter.apiKeyEnv}.`,
    );
}
