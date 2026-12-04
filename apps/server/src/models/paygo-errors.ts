import { APICallError } from "ai";
import type { ModelErrorKind } from "./connector.js";
import type { PaygoProvider } from "./paygo.js";

const REASONS = {
  auth: { kind: "auth", message: "The provider rejected the API key or its permissions." },
  entitlement: { kind: "request", message: "The subscription does not authorize this request." },
  balance: { kind: "request", message: "The provider reports insufficient balance or credits." },
  quota: { kind: "request", message: "The provider reports that the usage quota is exhausted." },
  context: { kind: "request", message: "The model input exceeds the provider's context length." },
  rate: { kind: "rate_limit", message: "The provider is rate-limiting requests or tokens." },
  timeout: { kind: "timeout", message: "The provider timed out." },
  unavailable: { kind: "provider", message: "The provider is temporarily unavailable." },
} as const satisfies Record<string, { kind: ModelErrorKind; message: string }>;

type Reason = keyof typeof REASONS;

function object(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

function vendorReason(provider: PaygoProvider, payload: unknown): Reason | undefined {
  const body = object(payload);
  const error = object(body.error);
  const code = error.code ?? body.code ?? object(body.base_resp).status_code;
  const value = typeof code === "string" || typeof code === "number" ? String(code) : "";
  if (provider === "zai") {
    if (value === "1113") return "balance";
    if (value === "1261") return "context";
    if (value === "1308" || value === "1310") return "quota";
    if (value === "1302") return "rate";
    if (value === "1305") return "unavailable";
    if (["1000", "1001", "1003", "1005", "1220"].includes(value)) return "auth";
  }
  if (provider === "minimax") {
    if (value === "1008" || value === "2053") return "balance";
    if (value === "1004" || value === "2049") return "auth";
    if (["1002", "1039", "1045", "2045", "2046"].includes(value)) return "rate";
    if (value === "1001") return "timeout";
    if (["1000", "1024", "1033"].includes(value)) return "unavailable";
  }
  if (provider === "qwencloud") {
    if (value === "Arrearage" || value === "isv.OUT_OF_SERVICE") return "balance";
    if (value === "context_length_exceeded") return "context";
    if (value === "insufficient_quota") return "quota";
    if (value === "Throttling.RateQuota" || value === "Throttling.AllocationQuota") return "rate";
    if (value === "InvalidApiKey" || value === "invalid_api_key") return "auth";
  }
  return undefined;
}

export class PaygoFailure extends APICallError {
  readonly kind: ModelErrorKind;

  constructor(reason: Reason, statusCode: number, retryAfter: string | null) {
    const { kind, message } = REASONS[reason];
    super({
      message,
      statusCode,
      url: "",
      requestBodyValues: {},
      ...(retryAfter !== null && /^\d{1,5}(?:\.\d{1,3})?$/.test(retryAfter)
        ? { responseHeaders: { "retry-after": retryAfter } }
        : {}),
      isRetryable: kind === "rate_limit" || kind === "timeout" || kind === "provider",
    });
    this.kind = kind;
  }
}

/** A non-retryable subscription usage limit, distinct from provider rate limiting. */
export class PlanQuotaFailure extends APICallError {
  readonly kind = "plan_quota" as const;
  readonly resetAt?: string;

  constructor(statusCode: number, resetAt?: string) {
    super({
      message: "The subscription plan usage quota is exhausted.",
      statusCode,
      url: "",
      requestBodyValues: {},
      isRetryable: false,
    });
    if (resetAt !== undefined) this.resetAt = resetAt;
  }
}

function planCode(payload: unknown): string {
  const body = object(payload);
  const error = object(body.error);
  const raw = error.code ?? body.code ?? object(body.base_resp).status_code ?? error.type;
  return typeof raw === "string" || typeof raw === "number" ? String(raw) : "";
}

function planNonQuotaReason(provider: PaygoProvider, payload: unknown): Reason | undefined {
  const code = planCode(payload);
  if (provider === "zai" && ["1309", "1311", "1313", "1314", "1315"].includes(code))
    return "entitlement";
  if (provider === "minimax") {
    if (code === "2062") return "rate"; // This applies to generation, not account/usage requests.
    if (code === "2057") return "auth";
    if (["2061", "2068", "2069"].includes(code)) return "entitlement";
  }
  return undefined;
}

function planQuota(
  provider: PaygoProvider,
  status: number,
  payload: unknown,
): PlanQuotaFailure | undefined {
  const body = object(payload);
  const error = object(body.error);
  const code = planCode(payload);
  if (
    provider === "zai" &&
    status === 429 &&
    ["1308", "1310", "1316", "1317", "1318", "1319", "1320", "1321"].includes(code)
  ) {
    // The error table documents reset time in the message but not a timezone
    // contract. Accept only an unambiguous, explicitly offset timestamp.
    const message = error.message ?? body.message;
    const stamp =
      typeof message === "string"
        ? /reset(?:s)? at[: ]+([0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]{1,3})?(?:Z|[+-][0-9]{2}:[0-9]{2}))(?![A-Za-z0-9:])/i.exec(
            message,
          )?.[1]
        : undefined;
    const time = stamp === undefined ? NaN : Date.parse(stamp);
    return new PlanQuotaFailure(
      status,
      Number.isNaN(time) ? undefined : new Date(time).toISOString(),
    );
  }
  if (provider === "qwencloud" && status === 429 && code === "insufficient_quota")
    return new PlanQuotaFailure(status);
  if (provider === "minimax" && (code === "2056" || code === "2067"))
    return new PlanQuotaFailure(status);
  // StepFun's public HTTP 402 means balance/insufficient funds, not a
  // documented subscription-quota response. It must not be relabeled.
  return undefined;
}

const MAX_INSPECTION_BYTES = 64 * 1024;
const SKIP_INSPECTION = Symbol("skip inspection");

async function inspectBody(response: Response): Promise<unknown> {
  if (Number(response.headers.get("content-length")) > MAX_INSPECTION_BYTES) {
    return SKIP_INSPECTION;
  }

  const reader = response.clone().body?.getReader();
  if (reader === undefined) return undefined;

  const decoder = new TextDecoder();
  let bytes = 0;
  let text = "";
  let done = false;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) {
        done = true;
        return JSON.parse(text + decoder.decode());
      }
      bytes += chunk.value.byteLength;
      if (bytes > MAX_INSPECTION_BYTES) return SKIP_INSPECTION;
      text += decoder.decode(chunk.value, { stream: true });
    }
  } catch {
    return undefined;
  } finally {
    // The clone is one branch of a tee. Waiting for its cancellation could
    // deadlock until the caller consumes the original branch.
    if (!done) void reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

/** Inspect only known envelopes. Preserve actual HTTP status including MiniMax SDK-style HTTP 200 errors. */
export async function checkPaygoResponse(
  provider: PaygoProvider,
  response: Response,
  subscription = false,
): Promise<Response> {
  const inspect =
    !response.ok ||
    (provider === "minimax" && response.headers.get("content-type")?.includes("application/json"));
  if (!inspect) return response;
  const payload = await inspectBody(response);
  if (payload === SKIP_INSPECTION) return response;
  const status = response.status;
  const quota = subscription ? planQuota(provider, status, payload) : undefined;
  if (quota !== undefined) throw quota;
  const reason =
    (subscription ? planNonQuotaReason(provider, payload) : undefined) ??
    vendorReason(provider, payload) ??
    (status === 401 || status === 403
      ? "auth"
      : status === 402
        ? "balance"
        : status === 429
          ? "rate"
          : status === 408 || status === 504
            ? "timeout"
            : status >= 500
              ? "unavailable"
              : undefined);
  if (reason !== undefined)
    throw new PaygoFailure(reason, status, response.headers.get("retry-after"));
  return response;
}
