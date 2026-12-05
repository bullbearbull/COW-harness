import { type CredentialMask, redactText, sensitiveField } from "../redaction.js";

export function maskValue(value: string, mask?: CredentialMask): string;
export function maskValue(value: unknown, mask?: CredentialMask): unknown;
export function maskValue(value: unknown, mask?: CredentialMask): unknown {
  if (typeof value === "string") return redactText(value, mask);
  if (Array.isArray(value)) return value.map((entry) => maskValue(entry, mask));
  if (value !== null && typeof value === "object") {
    const fields = Object.keys(value)
      .sort()
      .map((key) => ({ key, masked: redactText(key, mask) }));
    const used = new Set(fields.filter(({ key, masked }) => key === masked).map(({ key }) => key));
    return Object.fromEntries(
      fields.map(({ key, masked }) => {
        let name = masked;
        if (masked !== key) {
          for (let suffix = 2; used.has(name); suffix++) name = `${masked}#${suffix}`;
          used.add(name);
        }
        const field = (value as Record<string, unknown>)[key];
        return [name, sensitiveField(key, field, "audit") ? "<SECRET>" : maskValue(field, mask)];
      }),
    );
  }
  return value;
}

/** Idempotency keys are opaque replay identifiers, not audit data. */
export function maskToolInput(value: unknown, mask?: CredentialMask): unknown {
  if (value === null || typeof value !== "object" || Array.isArray(value))
    return maskValue(value, mask);
  const fields = value as Record<string, unknown>;
  return maskValue(
    typeof fields.idempotencyKey === "string" ? { ...fields, idempotencyKey: "<SECRET>" } : fields,
    mask,
  );
}
