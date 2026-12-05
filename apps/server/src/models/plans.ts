import { APICallError } from "ai";
import type { AdapterProtocol, ProviderAdapter } from "./adapters.js";
import type { CredentialEnvironment } from "./credentials.js";
import type { PaygoProvider } from "./paygo.js";

const QWEN = "https://token-plan.maas.qwencloudapi.com";

const PLANS = {
  "zai-coding-plan": {
    provider: "zai",
    key: "ZAI_CODING_PLAN_API_KEY",
    chat: "https://api.z.ai/api/coding/paas/v4",
    messages: "https://api.z.ai/api/anthropic/v1",
    chatModels: ["glm-5.4", "glm-5.3", "glm-5.3-flash"],
    terms: "https://docs.z.ai/legal-agreement/subscription-terms",
    documentation: "https://docs.z.ai/devpack/notice/api-key-management",
    authorization: "Separate written provider authorization is required for direct server use.",
    usage: "5 hours and weekly",
  },
  "qwen-token-plan": {
    provider: "qwencloud",
    key: "QWENCLOUD_TOKEN_PLAN_API_KEY",
    chat: `${QWEN}/compatible-mode/v1`,
    messages: `${QWEN}/apps/anthropic/v1`,
    chatModels: [
      "qwen4-max",
      "qwen3.8-max",
      "qwen3.8-flash",
      "qwen3.7-max",
      "qwen3.7-plus",
      "qwen3.6-flash",
      "glm-5.3",
      "glm-5.2",
      "deepseek-v4-pro",
      "deepseek-v4-pro-0813",
      "deepseek-v4-flash-0731",
      "deepseek-v4.1-flash",
      "deepseek-v4.1-flash-1017",
    ],
    terms: "https://docs.qwencloud.com/token-plan/token-plan-permissions-and-usage",
    documentation: "https://docs.qwencloud.com/token-plan/personal/token-plan-personal-overview",
    authorization: "The public plan prohibits custom backends and unattended calls.",
    usage: "Monthly Credits",
  },
  "stepfun-step-plan": {
    provider: "stepfun",
    key: "STEPFUN_PLAN_API_KEY",
    chat: "https://api.stepfun.ai/step_plan/v1",
    messages: "https://api.stepfun.ai/step_plan/v1",
    chatModels: [
      "step-5",
      "step-5-preview",
      "step-3.7-flash",
      "step-3.5-flash",
      "step-3.5-flash-2603",
    ],
    terms: "https://platform.stepfun.ai/docs/en/step-plan/paid-service-agreement",
    documentation: "https://platform.stepfun.ai/docs/en/step-plan/quick-start",
    authorization:
      "Use only through methods StepFun supports or explicitly identifies as compatible.",
    usage: "Monthly Credits",
  },
  "minimax-m-plan": {
    provider: "minimax",
    key: "MINIMAX_M_PLAN_API_KEY",
    chat: "https://api.minimax.io/v1",
    messages: "https://api.minimax.io/anthropic/v1",
    chatModels: ["MiniMax-M4", "MiniMax-M3.1-Flash"],
    terms: "https://platform.minimax.io/protocol/terms-of-service",
    documentation: "https://platform.minimax.io/docs/m-plan/faq",
    authorization: "Intended for individual interactive development; use PAYGO for production.",
    usage: "Weekly; some models and tiers also have a 5-hour window",
  },
} as const satisfies Record<
  string,
  {
    provider: PaygoProvider;
    key: string;
    chat: string;
    messages: string;
    chatModels: readonly string[];
    terms: string;
    documentation: string;
    authorization: string;
    usage: string;
  }
>;

export type PlanId = keyof typeof PLANS;
type Plan = (typeof PLANS)[PlanId];

export type PlanPreset = {
  id: PlanId;
  provider: PaygoProvider;
  termsURL: string;
};
export const PLAN_ENABLE_ENV = "COW_PLAN_PRESETS_ENABLED";

export class PlanPresetDisabled extends APICallError {
  readonly kind = "plan_preset_disabled" as const;
  readonly planId: PlanId;
  readonly termsURL: string;

  constructor(plan: PlanPreset) {
    super({
      message: `플랜 프리셋이 활성화되지 않음: ${plan.id}. 서버에서 ${PLAN_ENABLE_ENV}에 이 ID를 추가한 뒤 재시작하세요. 약관: ${plan.termsURL}`,
      url: "",
      requestBodyValues: {},
      statusCode: 403,
      isRetryable: false,
    });
    this.planId = plan.id;
    this.termsURL = plan.termsURL;
  }
}

function makeAdapter(id: PlanId, plan: Plan, protocol: AdapterProtocol): ProviderAdapter {
  const messages = protocol === "anthropic";
  return {
    id: messages ? `${id}-anthropic` : id,
    protocol,
    defaultBaseURL: messages ? plan.messages : plan.chat,
    apiKeyEnv: plan.key,
    local: false,
    plan: { id, provider: plan.provider, termsURL: plan.terms },
    // A plan-specific allowlist is not the provider's full product catalog.
    modelsPath: null,
    capabilities: {
      tools: true,
      streaming: true,
      structuredOutput: id === "qwen-token-plan" || (!messages && id !== "minimax-m-plan"),
      reasoningEffort: !messages || id !== "zai-coding-plan",
    },
  };
}

export const PLAN_ADAPTERS: Readonly<Record<string, ProviderAdapter>> = Object.fromEntries(
  (Object.keys(PLANS) as PlanId[]).flatMap((id) =>
    (["openai-compatible", "anthropic"] as const).map((protocol) => {
      const adapter = makeAdapter(id, PLANS[id], protocol);
      return [adapter.id, adapter] as const;
    }),
  ),
);

export function isPlanCredentialEnv(name: string): boolean {
  return Object.values(PLANS).some(({ key }) => key === name.toUpperCase());
}

export function planModels(id: PlanId): readonly string[] {
  return PLANS[id].chatModels;
}

export function validatePlanModel(plan: PlanPreset, modelId: string): void {
  if (!planModels(plan.id).includes(modelId)) {
    throw new Error(
      `The ${plan.id} preset requires a documented chat model from its built-in list.`,
    );
  }
}

export function acceptsPlanKey(plan: PlanPreset, value: string): boolean {
  // Only QwenCloud documents a stable plan-specific prefix. Never infer a
  // particular subscription tier from the format or print any key.
  return plan.id !== "qwen-token-plan" || value.startsWith("sk-sp-");
}

export function enabledPlanPresets(env: CredentialEnvironment): ReadonlySet<PlanId> {
  const raw = Object.hasOwn(env, PLAN_ENABLE_ENV) ? env[PLAN_ENABLE_ENV] : undefined;
  if (raw === undefined || raw.trim() === "") return new Set();
  const ids = new Set<PlanId>();
  for (const entry of raw.split(",")) {
    const id = entry.trim();
    if (!Object.hasOwn(PLANS, id))
      // Untrusted environment values may be secrets mistakenly pasted into this setting.
      throw new Error(
        `${PLAN_ENABLE_ENV} contains an unknown or empty plan ID. Use a comma-separated list of: ${Object.keys(PLANS).join(", ")}.`,
      );
    ids.add(id as PlanId);
  }
  return ids;
}

export function warnEnabledPlans(ids: ReadonlySet<PlanId>, warn: (message: string) => void): void {
  for (const id of ids) {
    const plan = PLANS[id];
    warn(
      `Subscription preset ${id} is enabled. Enabling is not provider permission; the operator is responsible for use. ${plan.authorization} Terms: ${plan.terms}. Pay-as-you-go is recommended for unattended workloads.`,
    );
  }
}

export function planDiagnosticRows() {
  return Object.values(PLAN_ADAPTERS).flatMap((adapter) => {
    const preset = adapter.plan;
    if (preset === undefined) return [];
    const plan = PLANS[preset.id];
    return [
      {
        preset: adapter.id,
        protocol: adapter.protocol,
        baseURL: adapter.defaultBaseURL,
        credentialEnv: adapter.apiKeyEnv,
        models: plan.chatModels,
        usage: plan.usage,
        documentation: plan.documentation,
        terms: plan.terms,
      },
    ];
  });
}
