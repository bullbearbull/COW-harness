import { createHash } from "node:crypto";
import {
  type CredentialMask,
  omitSnapshotMetadata,
  redactText,
  sensitiveField,
} from "../redaction.js";
import { canonicalJson } from "../tools/runner.js";

/** Capture only JSON-safe content and remove credentials before sorting or hashing. */
function redact(value: unknown, mask: CredentialMask | undefined, stack: Set<object>): unknown {
  if (typeof value === "string") return redactText(value, mask, false);
  if (value === null || typeof value === "boolean" || typeof value === "number") return value;
  if (value === undefined) return undefined;
  if (value instanceof URL) return redactText(value.href, mask, false);
  if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) return "<BINARY>";
  if (typeof value !== "object") return "<OMITTED>";
  if (stack.has(value)) return "<CIRCULAR>";
  stack.add(value);
  try {
    if (Array.isArray(value)) return value.map((item) => redact(item, mask, stack));
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) return "<OMITTED>";
    const result = new Map<string, unknown>();
    for (const key of Object.keys(value).sort()) {
      if (omitSnapshotMetadata(key)) continue;
      const sanitized = redactText(key, mask, false);
      let unique = sanitized;
      for (let ordinal = 2; result.has(unique); ordinal++) unique = `${sanitized}~${ordinal}`;
      const field = (value as Record<string, unknown>)[key];
      result.set(
        unique,
        sensitiveField(key, field, "snapshot") ? "<SECRET>" : redact(field, mask, stack),
      );
    }
    return Object.fromEntries(result);
  } finally {
    stack.delete(value);
  }
}

export type StoredTurnInput = { sha: string; json: string };

export function turnInputSnapshot(
  adapterInput: Record<string, unknown>,
  maskCredential?: CredentialMask,
): StoredTurnInput {
  const json = canonicalJson(redact(adapterInput, maskCredential, new Set()));
  return { sha: createHash("sha256").update(json).digest("hex"), json };
}
