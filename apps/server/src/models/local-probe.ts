import process from "node:process";
import { z } from "zod";
import { getAdapter, providerBaseURL } from "./adapters.js";
import {
  CredentialOriginError,
  type CredentialOriginErrorCode,
  readCredentialOrigins,
  requireCredentialOrigin,
} from "./credential-origins.js";
import { type CredentialEnvironment, credentialEnvError, readModelKey } from "./credentials.js";
import { isLocalModelConfig, type ModelConfig } from "./providers.js";

const REQUEST_TIMEOUT_MS = 5000;
const RESPONSE_LIMIT_BYTES = 128 * 1024;
const VERIFICATION_TOOL = "cow_probe";
const ModelList = z.object({ data: z.array(z.object({ id: z.string() })) });
const ChatReply = z.object({
  choices: z.array(
    z.object({
      finish_reason: z.string(),
      message: z.object({
        content: z.string().nullish(),
        tool_calls: z
          .array(
            z.object({
              type: z.literal("function"),
              function: z.object({ name: z.string(), arguments: z.string() }),
            }),
          )
          .optional(),
      }),
    }),
  ),
});
const Proof = z.strictObject({ ok: z.literal(true) });
const PROOF_SCHEMA = {
  type: "object",
  properties: { ok: { type: "boolean", enum: [true] } },
  required: ["ok"],
  additionalProperties: false,
};

type ProbeFailure =
  | "http_error"
  | "timeout"
  | "unreachable"
  | "body_too_large"
  | "invalid_response";
type RequestResult =
  | { ok: true; body: unknown; httpStatus: number }
  | { ok: false; reason: ProbeFailure; httpStatus?: number };
type ServerCheck =
  | { status: "responded"; httpStatus: number }
  | {
      status: "key_origin";
      reason: Exclude<CredentialOriginErrorCode, "invalid_allowlist" | "insecure_transport">;
    }
  | { status: "unreachable" | "timeout" | "invalid_base" | "key_transport" | "missing_api_key" };
type ListingCheck =
  | { status: "listed" | "not_listed" | "not_run" }
  | { status: "failed"; reason: ProbeFailure };
type CapabilityCheck =
  | { status: "supported" | "not_observed" | "not_run" }
  | { status: "failed"; reason: ProbeFailure; httpStatus?: number };

export interface LocalProbeRow {
  name: string;
  adapter: string;
  modelId: string;
  server: ServerCheck;
  model: ListingCheck;
  tools: CapabilityCheck;
  json: CapabilityCheck;
}

interface ProbeOptions {
  capabilities?: boolean;
  env?: CredentialEnvironment;
  timeoutMs?: number;
  responseLimitBytes?: number;
}

const NOT_RUN = { status: "not_run" } as const;

/** Manual-only. Check the configured OpenAI-compatible prefix, never search for servers. */
export async function probeLocalModels(
  configs: Readonly<Record<string, ModelConfig>>,
  {
    capabilities = false,
    env = process.env,
    timeoutMs = REQUEST_TIMEOUT_MS,
    responseLimitBytes = RESPONSE_LIMIT_BYTES,
  }: ProbeOptions = {},
): Promise<LocalProbeRow[]> {
  const approved = readCredentialOrigins(env);
  const local = Object.entries(configs)
    .filter(([, config]) => isLocalModelConfig(config))
    .map(([name, config]) => {
      const { apiKeyEnv } = config;
      if (apiKeyEnv !== undefined) {
        const error = credentialEnvError(apiKeyEnv);
        if (error !== undefined) throw new Error(error);
      }
      return { name, config, key: readModelKey(apiKeyEnv, env) };
    });
  const secrets = new Set(local.flatMap(({ key }) => (key === undefined ? [] : [key])));
  const result: LocalProbeRow[] = [];
  for (const { name, config, key } of local) {
    const adapter = "adapter" in config ? config.adapter : config.provider;
    const modelId = "modelId" in config ? config.modelId : config.model;
    const preset = getAdapter(adapter);
    const base = providerBaseURL(config.baseURL ?? preset?.defaultBaseURL);
    const row: LocalProbeRow = {
      name: safeLabel(name, secrets),
      adapter,
      modelId: safeLabel(modelId, secrets),
      server: { status: "invalid_base" },
      model: NOT_RUN,
      tools: NOT_RUN,
      json: NOT_RUN,
    };
    result.push(row);
    if (base === undefined) continue;
    if (config.apiKeyEnv !== undefined && key === undefined) {
      row.server = { status: "missing_api_key" };
      continue;
    }
    if (preset !== undefined && config.apiKeyEnv !== undefined) {
      try {
        requireCredentialOrigin(base, preset, true, config.apiKeyEnv, approved);
      } catch (error) {
        if (!(error instanceof CredentialOriginError) || error.code === "invalid_allowlist")
          throw error;
        row.server =
          error.code === "insecure_transport"
            ? { status: "key_transport" }
            : { status: "key_origin", reason: error.code };
        continue;
      }
    }
    const prefix = base.href.replace(/\/$/, "");
    const request = (suffix: string, body?: object) =>
      requestJson(`${prefix}${suffix}`, key, body, timeoutMs, responseLimitBytes);
    // A single GET assesses both HTTP reachability and the configured model's presence.
    const reply = await request(getAdapter(adapter)?.modelsPath ?? "/models");
    row.server =
      reply.httpStatus !== undefined
        ? { status: "responded", httpStatus: reply.httpStatus }
        : { status: !reply.ok && reply.reason === "timeout" ? "timeout" : "unreachable" };
    if (!reply.ok) {
      if (reply.httpStatus !== undefined) row.model = { status: "failed", reason: reply.reason };
      continue;
    }
    const listing = ModelList.safeParse(reply.body);
    if (!listing.success) {
      row.model = { status: "failed", reason: "invalid_response" };
      continue;
    }
    const listed = listing.data.data.some(({ id }) => id === modelId);
    row.model = { status: listed ? "listed" : "not_listed" };
    if (!listed || !capabilities) continue;

    const basePayload = { model: modelId, stream: false, max_tokens: 32, temperature: 0 };
    row.tools = capability(
      await request("/chat/completions", {
        ...basePayload,
        messages: [{ role: "user", content: `Call ${VERIFICATION_TOOL} with {"ok":true}.` }],
        tools: [
          {
            type: "function",
            function: {
              name: VERIFICATION_TOOL,
              description: "No-op capability probe",
              parameters: PROOF_SCHEMA,
            },
          },
        ],
        tool_choice: { type: "function", function: { name: VERIFICATION_TOOL } },
      }),
      (message) =>
        message.tool_calls?.some(
          (call) =>
            call.function.name === VERIFICATION_TOOL && matchesProof(call.function.arguments),
        ) === true,
    );
    row.json = capability(
      await request("/chat/completions", {
        ...basePayload,
        messages: [{ role: "user", content: 'Return {"ok":true} as a JSON object.' }],
        response_format: {
          type: "json_schema",
          json_schema: { name: VERIFICATION_TOOL, strict: true, schema: PROOF_SCHEMA },
        },
      }),
      (message) => typeof message.content === "string" && matchesProof(message.content),
    );
  }
  return result;
}

function safeLabel(value: string, secrets: ReadonlySet<string>): string {
  for (const secret of secrets) if (value.includes(secret)) return "[redacted]";
  // Keep control characters and escape sequences out of the terminal table.
  return [...value]
    .slice(0, 200)
    .map((char) => {
      const code = char.codePointAt(0) ?? 0;
      return code < 32 || (code >= 127 && code <= 159) ? "?" : char;
    })
    .join("");
}

function matchesProof(value: string): boolean {
  try {
    return Proof.safeParse(JSON.parse(value)).success;
  } catch {
    return false;
  }
}

function capability(
  reply: RequestResult,
  matches: (message: z.infer<typeof ChatReply>["choices"][number]["message"]) => boolean,
): CapabilityCheck {
  if (!reply.ok) {
    const { reason, httpStatus } = reply;
    return { status: "failed", reason, ...(httpStatus === undefined ? {} : { httpStatus }) };
  }
  const result = ChatReply.safeParse(reply.body);
  const choice = result.success ? result.data.choices[0] : undefined;
  if (choice === undefined)
    return { status: "failed", reason: "invalid_response", httpStatus: reply.httpStatus };
  return {
    status:
      choice.finish_reason !== "length" && matches(choice.message) ? "supported" : "not_observed",
  };
}

async function requestJson(
  url: string,
  key: string | undefined,
  body: object | undefined,
  timeoutMs: number,
  limit: number,
): Promise<RequestResult> {
  const signal = AbortSignal.timeout(timeoutMs);
  let httpStatus: number | undefined;
  try {
    const headers = new Headers({ Accept: "application/json" });
    if (key !== undefined) headers.set("Authorization", `Bearer ${key}`);
    if (body !== undefined) headers.set("Content-Type", "application/json");
    const response = await fetch(url, {
      method: body === undefined ? "GET" : "POST",
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      redirect: "manual",
      signal,
    });
    httpStatus = response.status;
    if (!response.ok || Number(response.headers.get("Content-Length")) > limit) {
      void response.body?.cancel().catch(() => {});
      return { ok: false, reason: response.ok ? "body_too_large" : "http_error", httpStatus };
    }
    if (response.body === null) return { ok: false, reason: "invalid_response", httpStatus };
    const reader = response.body.getReader();
    let decoded = "";
    let bytes = 0;
    const decoder = new TextDecoder();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        bytes += value.byteLength;
        if (bytes > limit) {
          void reader.cancel().catch(() => {});
          return { ok: false, reason: "body_too_large", httpStatus };
        }
        decoded += decoder.decode(value, { stream: true });
      }
    } finally {
      reader.releaseLock();
    }
    try {
      return { ok: true, body: JSON.parse(decoded + decoder.decode()), httpStatus };
    } catch {
      return { ok: false, reason: "invalid_response", httpStatus };
    }
  } catch {
    return {
      ok: false,
      reason: signal.aborted ? "timeout" : "unreachable",
      ...(httpStatus === undefined ? {} : { httpStatus }),
    };
  }
}
