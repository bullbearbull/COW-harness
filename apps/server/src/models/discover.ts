import process from "node:process";
import { z } from "zod";
import { ToolFailure } from "../tools/errors.js";
import {
  getAdapter,
  KEY_TRANSPORT_ERROR,
  permitsProviderKey,
  providerBaseURL,
} from "./adapters.js";
import {
  type CredentialEnvironment,
  credentialEnvError,
  MISSING_PROVIDER_KEY,
  readModelKey,
} from "./credentials.js";

const ModelList = z.object({ data: z.array(z.object({ id: z.string().min(1) })) });

interface DiscoverOptions {
  fetch?: typeof fetch;
  timeoutMs?: number;
  apiKey?: string;
  apiKeyEnv?: string;
  env?: CredentialEnvironment;
}

/** List the model ids returned by one discovery request. The caller chooses the endpoint. */
export async function discoverModels(
  adapterId: string,
  baseURL: string | undefined,
  {
    fetch: request = fetch,
    timeoutMs = 5000,
    apiKey,
    apiKeyEnv,
    env = process.env,
  }: DiscoverOptions = {},
): Promise<string[]> {
  const adapter = getAdapter(adapterId);
  const base = providerBaseURL(baseURL ?? adapter?.defaultBaseURL);
  const unavailable = () =>
    new ToolFailure("upstream", `Could not list models at ${base?.host ?? "the configured host"}.`);
  if (adapter === undefined || base === undefined) throw unavailable();

  const keyEnv = apiKeyEnv ?? adapter.apiKeyEnv;
  if (keyEnv !== undefined) {
    const error = credentialEnvError(keyEnv);
    if (error !== undefined) throw new ToolFailure("invalid_input", error);
  }
  // Explicitly configured environment credentials cannot silently fall back to
  // another credential or to unauthenticated discovery.
  const key =
    apiKeyEnv !== undefined
      ? readModelKey(apiKeyEnv, env)
      : apiKey === undefined
        ? readModelKey(keyEnv, env)
        : apiKey.trim() || undefined;
  if ((!adapter.local || keyEnv !== undefined || apiKey !== undefined) && key === undefined) {
    throw new ToolFailure("forbidden", MISSING_PROVIDER_KEY);
  }

  const endpoint = URL.parse(`${base.href.replace(/\/$/, "")}${adapter.modelsPath ?? "/models"}`);
  if (endpoint === null) throw unavailable();
  if (key !== undefined && !permitsProviderKey(endpoint)) {
    throw new ToolFailure("invalid_input", KEY_TRANSPORT_ERROR);
  }

  try {
    const headers = new Headers({ Accept: "application/json" });
    if (key !== undefined) headers.set("Authorization", `Bearer ${key}`);
    if (adapter.protocol === "anthropic") headers.set("anthropic-version", "2026-10-21");

    const response = await request(endpoint, {
      method: "GET",
      headers,
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) throw new Error("model endpoint rejected the request");
    const list = ModelList.parse(await response.json());
    return list.data.map(({ id }) => id);
  } catch {
    throw unavailable();
  }
}
