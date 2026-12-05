import { redactSecrets } from "@cow-harness/policy";

export function maskValue(value: string): string;
export function maskValue(value: unknown): unknown;
export function maskValue(value: unknown): unknown {
  if (typeof value === "string") return redactSecrets(value).text;
  if (Array.isArray(value)) return value.map(maskValue);
  if (value !== null && typeof value === "object") {
    const fields = Object.keys(value)
      .sort()
      .map((key) => ({ key, masked: redactSecrets(key).text }));
    const used = new Set(fields.filter(({ key, masked }) => key === masked).map(({ key }) => key));
    return Object.fromEntries(
      fields.map(({ key, masked }) => {
        let name = masked;
        if (masked !== key) {
          for (let suffix = 2; used.has(name); suffix++) name = `${masked}#${suffix}`;
          used.add(name);
        }
        return [name, maskValue((value as Record<string, unknown>)[key])];
      }),
    );
  }
  return value;
}

/** Idempotency keys are opaque replay identifiers, not audit data. */
export function maskToolInput(value: unknown): unknown {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return maskValue(value);
  const fields = value as Record<string, unknown>;
  return maskValue(
    typeof fields.idempotencyKey === "string" ? { ...fields, idempotencyKey: "<SECRET>" } : fields,
  );
}
