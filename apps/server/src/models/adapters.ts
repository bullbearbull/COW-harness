import { isIPv4 } from "node:net";
import { PAYGO_ADAPTERS, type PaygoProvider } from "./paygo.js";

import { PLAN_ADAPTERS, type PlanPreset } from "./plans.js";

export type AdapterProtocol = "anthropic" | "openai-compatible";

export interface AdapterCapabilities {
  tools: boolean;
  structuredOutput: boolean;
  reasoningEffort: boolean;
  streaming: boolean;
}

export interface ProviderAdapter {
  id: string;
  protocol: AdapterProtocol;
  local: boolean;
  paygo?: PaygoProvider;
  plan?: PlanPreset;
  defaultBaseURL?: string;
  apiKeyEnv?: string;
  capabilities: AdapterCapabilities;
  /** Relative to the API base; defaults to /models. Null means unsupported. */
  modelsPath?: string | null;
  /** Reserved for providers that need differences from the protocol defaults. */
  requestBody?: Readonly<Record<string, unknown>>;
  reasoningEffortField?: string;
  normalizeToolResponse?: (body: unknown) => unknown;
}

function capabilities(reasoningEffort: boolean, structuredOutput: boolean): AdapterCapabilities {
  return { tools: true, structuredOutput, reasoningEffort, streaming: true };
}

function local(
  id: string,
  port: number,
  reasoningEffort: boolean,
  structuredOutput = true,
): ProviderAdapter {
  return {
    id,
    protocol: "openai-compatible",
    local: true,
    defaultBaseURL: `http://localhost:${port}/v1`,
    capabilities: capabilities(reasoningEffort, structuredOutput),
  };
}

/** Protocol support is a server baseline; individual models and templates can vary. */
export const ADAPTERS: Readonly<Record<string, ProviderAdapter>> = {
  anthropic: {
    id: "anthropic",
    protocol: "anthropic",
    local: false,
    defaultBaseURL: "https://api.anthropic.com/v1",
    apiKeyEnv: "ANTHROPIC_API_KEY",
    capabilities: capabilities(true, true),
  },
  "openai-compatible": {
    id: "openai-compatible",
    protocol: "openai-compatible",
    local: false,
    capabilities: capabilities(false, false),
  },
  ollama: local("ollama", 11434, true),
  llamacpp: local("llamacpp", 9931, true),
  vllm: local("vllm", 8000, true),
  lmstudio: local("lmstudio", 1234, false),
  mlx: local("mlx", 8080, false, false),
  sglang: local("sglang", 30000, false),
  ...PAYGO_ADAPTERS,
  ...PLAN_ADAPTERS,
};

export function getAdapter(id: string): ProviderAdapter | undefined {
  return Object.hasOwn(ADAPTERS, id) ? ADAPTERS[id] : undefined;
}

/** The base is an HTTP API prefix, not an endpoint with credentials or parameters. */
export function providerBaseURL(value: string | undefined): URL | undefined {
  if (value === undefined) return undefined;
  try {
    const url = new URL(value);
    if (
      (url.protocol !== "http:" && url.protocol !== "https:") ||
      url.username ||
      url.password ||
      url.search ||
      url.hash
    )
      return undefined;

    return url;
  } catch {
    return undefined;
  }
}

export const KEY_TRANSPORT_ERROR = "API keys require HTTPS or a loopback address.";

/** Restrict cleartext credentials to loopback hosts without resolving DNS. */
export function permitsProviderKey(url: URL): boolean {
  if (url.protocol === "https:") return true;
  if (url.protocol !== "http:") return false;

  const host = url.hostname;
  return (
    host === "localhost" ||
    host === "localhost." ||
    host === "[::1]" ||
    (isIPv4(host) && host.startsWith("127."))
  );
}
