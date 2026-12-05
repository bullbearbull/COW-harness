import process from "node:process";
import { z } from "zod";
import { ToolFailure } from "../tools/errors.js";
import { getAdapter, type ProviderAdapter, providerBaseURL } from "./adapters.js";
import {
  CredentialOriginError,
  readCredentialOrigins,
  requireCredentialOrigin,
} from "./credential-origins.js";
import {
  type CredentialEnvironment,
  credentialEnvError,
  MISSING_PROVIDER_KEY,
  readModelKey,
} from "./credentials.js";
import { validatePaygoConfig } from "./paygo.js";
import { checkPaygoResponse, PaygoFailure } from "./paygo-errors.js";
import { isPlanCredentialEnv, planModels } from "./plans.js";

const ModelList = z.object({
  data: z.array(z.object({ id: z.string().min(1) })),
  has_more: z.boolean().optional(),
  last_id: z.string().min(1).nullable().optional(),
});
const MAX_PAGES = 20;

interface DiscoverOptions {
  fetch?: typeof fetch;
  timeoutMs?: number;
  /** Only for generic adapters. Named presets use their fixed environment variable. */
  apiKey?: string;
  /** An explicitly configured key name is required even for a local preset. */
  apiKeyEnv?: string;
  env?: CredentialEnvironment;
}

function discoveryKey(
  adapter: ProviderAdapter,
  baseURL: string | undefined,
  base: URL,
  { apiKey, apiKeyEnv, env = process.env }: DiscoverOptions,
): string | undefined {
  if (adapter.paygo !== undefined) {
    try {
      validatePaygoConfig(adapter, baseURL, apiKeyEnv);
      if (apiKey !== undefined) throw new Error();
    } catch {
      throw new ToolFailure(
        "invalid_input",
        `The ${adapter.id} preset requires its fixed API address and ${adapter.apiKeyEnv}.`,
      );
    }
  }
  const keyEnv = apiKeyEnv ?? adapter.apiKeyEnv;
  if (keyEnv !== undefined) {
    if (isPlanCredentialEnv(keyEnv))
      throw new ToolFailure(
        "invalid_input",
        "A subscription key variable is reserved for its fixed plan preset.",
      );
    const error = credentialEnvError(keyEnv);
    if (error !== undefined) throw new ToolFailure("invalid_input", error);
  }
  const usesEnvironment = apiKeyEnv !== undefined || apiKey === undefined;
  if (keyEnv !== undefined || apiKey !== undefined)
    requireCredentialOrigin(
      base,
      adapter,
      adapter.local,
      usesEnvironment ? keyEnv : undefined,
      readCredentialOrigins(env),
    );
  // Explicit environment credentials cannot silently fall back to a supplied
  // raw key or to unauthenticated discovery.
  const key = usesEnvironment ? readModelKey(keyEnv, env) : apiKey.trim() || undefined;
  if ((!adapter.local || keyEnv !== undefined || apiKey !== undefined) && key === undefined) {
    throw new ToolFailure("forbidden", MISSING_PROVIDER_KEY);
  }
  return key;
}

/** List model IDs from documented discovery endpoints; never infer an API URL. */
export async function discoverModels(
  adapterId: string,
  baseURL: string | undefined,
  options: DiscoverOptions = {},
): Promise<string[]> {
  const { fetch: request = fetch, timeoutMs = 5000 } = options;
  const adapter = getAdapter(adapterId);
  const base = providerBaseURL(baseURL ?? adapter?.defaultBaseURL);
  const unavailable = () =>
    new ToolFailure("upstream", `Could not list models at ${base?.host ?? "the configured host"}.`);
  if (adapter === undefined || base === undefined) throw unavailable();
  if (adapter.plan !== undefined) {
    const { apiKey, apiKeyEnv } = options;
    try {
      validatePaygoConfig(adapter, baseURL, apiKeyEnv);
      if (apiKey !== undefined) throw new Error();
    } catch {
      throw new ToolFailure(
        "invalid_input",
        `The ${adapter.id} preset requires its fixed API address and credential variable.`,
      );
    }
    // This is the public static chat list, not a claim of account entitlement.
    return [...planModels(adapter.plan.id)];
  }
  if (adapter.modelsPath === null)
    throw new ToolFailure("invalid_input", "This preset has no documented model list endpoint.");

  let key: string | undefined;
  try {
    key = discoveryKey(adapter, baseURL, base, options);
  } catch (error) {
    if (error instanceof CredentialOriginError) {
      // ToolFailure codes are stable for consumers; do not disclose endpoint or key.
      throw new ToolFailure(
        error.code === "untrusted_origin" ? "forbidden" : "invalid_input",
        error.message,
      );
    }
    throw error;
  }
  const endpoint = URL.parse(`${base.href.replace(/\/$/, "")}${adapter.modelsPath ?? "/models"}`);
  if (endpoint === null) throw unavailable();

  try {
    const headers = new Headers({ Accept: "application/json" });
    const paginated = adapter.id === "minimax-anthropic";
    if (key !== undefined) {
      if (paginated) headers.set("X-Api-Key", key);
      else headers.set("Authorization", `Bearer ${key}`);
    }
    if (adapter.id === "anthropic") headers.set("anthropic-version", "2026-10-21");

    const signal = AbortSignal.timeout(timeoutMs);
    const seen = new Set<string>();
    const ids: string[] = [];
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const response = await request(new URL(endpoint), {
        method: "GET",
        headers,
        redirect: "error",
        signal,
      });
      if (adapter.paygo !== undefined) await checkPaygoResponse(adapter.paygo, response);
      if (!response.ok) throw new Error("model endpoint rejected the request");
      const list = ModelList.parse(await response.json());
      ids.push(...list.data.map(({ id }) => id));
      if (!paginated || list.has_more !== true) return ids;
      if (!list.last_id || seen.has(list.last_id)) throw new Error("invalid model list cursor");
      seen.add(list.last_id);
      endpoint.searchParams.set("after_id", list.last_id);
    }
    throw new Error("too many model list pages");
  } catch (error) {
    if (error instanceof PaygoFailure) throw error;
    throw unavailable();
  }
}
