import { z } from "zod";
import { ToolFailure } from "../tools/errors.js";
import {
  getAdapter,
  KEY_TRANSPORT_ERROR,
  permitsProviderKey,
  providerBaseURL,
} from "./adapters.js";

const ModelList = z.object({ data: z.array(z.object({ id: z.string().min(1) })) });

interface DiscoverOptions {
  fetch?: typeof fetch;
  timeoutMs?: number;
  apiKey?: string;
}

/** List the model ids returned by one discovery request. The caller chooses the endpoint. */
export async function discoverModels(
  adapterId: string,
  baseURL: string | undefined,
  { fetch: request = fetch, timeoutMs = 5000, apiKey }: DiscoverOptions = {},
): Promise<string[]> {
  const adapter = getAdapter(adapterId);
  const base = providerBaseURL(baseURL ?? adapter?.defaultBaseURL);
  const unavailable = () =>
    new ToolFailure("upstream", `Could not list models at ${base?.host ?? "the configured host"}.`);
  if (adapter === undefined || base === undefined) throw unavailable();

  const endpoint = URL.parse(`${base.href.replace(/\/$/, "")}${adapter.modelsPath ?? "/models"}`);
  if (endpoint === null) throw unavailable();
  if (apiKey !== undefined && !permitsProviderKey(endpoint)) {
    throw new ToolFailure("invalid_input", KEY_TRANSPORT_ERROR);
  }

  try {
    const headers = new Headers({ Accept: "application/json" });
    if (apiKey !== undefined) headers.set("Authorization", `Bearer ${apiKey}`);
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
