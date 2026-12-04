import { redactSecrets } from "@cow-harness/policy";

export function maskValue(value: unknown): unknown {
  if (typeof value === "string") return redactSecrets(value).text;
  if (Array.isArray(value)) return value.map(maskValue);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, value]) => [key, maskValue(value)]));
  }
  return value;
}
