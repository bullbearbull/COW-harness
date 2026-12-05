import { ToolFailure } from "../tools/errors.js";
import { standardCredentialEnv } from "./paygo.js";

export const BALANCE_PROVIDER = "stepfun";
export const BALANCE_UNAVAILABLE =
  "No supported official balance API for this provider or plan. Only StepFun pay-as-you-go is supported.";
// Provider-wide in-memory throttle; successful samples are stored only by requesting projects.
export const BALANCE_REFRESH_COOLDOWN_MS = 30_000;

const URL = "https://api.stepfun.ai/v1/accounts";
const MAX_BALANCE_RESPONSE_BYTES = 16_384;

export async function readProviderBalance(): Promise<number> {
  try {
    const key = process.env[standardCredentialEnv(BALANCE_PROVIDER)]?.trim();
    if (!key) throw new Error();
    const response = await fetch(URL, {
      method: "GET",
      headers: { Authorization: `Bearer ${key}`, Accept: "application/json" },
      redirect: "error",
      signal: AbortSignal.timeout(5_000),
    });
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      throw new Error();
    }
    const reader = response.body?.getReader();
    if (!reader) throw new Error();
    const decoder = new TextDecoder();
    let bytes = 0;
    let json = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_BALANCE_RESPONSE_BYTES) {
        void reader.cancel().catch(() => {});
        throw new Error();
      }
      json += decoder.decode(value, { stream: true });
    }
    const result: unknown = JSON.parse(json + decoder.decode());
    if (
      result === null ||
      typeof result !== "object" ||
      !Object.hasOwn(result, "balance") ||
      !("balance" in result) ||
      typeof result.balance !== "number" ||
      !Number.isFinite(result.balance)
    ) {
      throw new Error();
    }
    return result.balance;
  } catch {
    // Do not echo the key, upstream body, response, or exception.
    throw new ToolFailure("upstream", "Provider balance could not be refreshed.", true);
  }
}
