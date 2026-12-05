import { createHash } from "node:crypto";
import { redactSecrets } from "@cow-harness/policy";
import { canonicalJson } from "../tools/runner.js";

const OMITTED_METADATA =
  /^(?:headers?|(?:proxy[-_]?)?authorization|(?:set[-_]?)?cookies?|providerOptions|providerMetadata|api[-_]?key|access[-_]?key|access[-_]?token|refresh[-_]?token|client[-_]?secret|credentials?|password|passwd|private[-_]?key)$/i;
const SENSITIVE_KEY =
  /token|auth|secret|password|passwd|cookie|session|credential|apikey|accesskey|privatekey|bearer/i;
// Only these exact configuration names are exempt, and only for numeric values.
const TOKEN_LIMIT_KEYS = new Set([
  "maxcompletiontokens",
  "maxinputtokens",
  "maxoutputtokens",
  "maxtokens",
]);
// Preserve the established handling for quoted cookies (including JSON
// fields), but remove an unquoted cookie header through the end of its line.
const COOKIE_HEADER =
  /\b(?:set[-_ ]?)?cookie["']?[ \t]*:[ \t]*(?:"(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*'|[^"'\r\n][^\r\n]*)/gi;
const URL_TEXT = /\b[a-z][a-z0-9+.-]*:\/\/[^\s<>"'`]+/gi;
const DATA_URL = /\bdata:[^\s<>"'`]+/gi;
const INLINE_AUTH =
  /\b(?:authorization|proxy[-_ ]?authorization|cookies?|set[-_ ]?cookie|api[-_ ]?key|access[-_ ]?(?:token|key)|refresh[-_ ]?token|client[-_ ]?secret|private[-_ ]?key|password|passwd|credentials?)["']?\s*[:=]\s*(?:"(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*'|(?:bearer|basic)\s+[^\s<>"'`]+|[^\s,;]+)|\b(?:bearer|basic)\s+[^\s<>"'`]+/gi;

function stripUrlMetadata(input: string, mask: (text: string) => string): string {
  try {
    const url = new URL(input);
    // Query, fragments and userinfo may contain credentials of any shape.
    url.username = "";
    url.password = "";
    url.search = "";
    url.hash = "";
    url.pathname = url.pathname
      .split("/")
      .map((part) => {
        const decoded = decodeURIComponent(part);
        return redactSecrets(mask(decoded)).text === decoded ? part : "<SECRET>";
      })
      .join("/");
    return url.href;
  } catch {
    // Do not retain a URL-like token when its credential boundary is unclear.
    return "<URL>";
  }
}

/** Capture only JSON-safe content and remove credentials before sorting or hashing. */
function redact(value: unknown, mask: (text: string) => string, stack: Set<object>): unknown {
  const redactText = (text: string) => {
    const transportSafe = text
      .replace(COOKIE_HEADER, "<SECRET>")
      .replace(URL_TEXT, (url) => stripUrlMetadata(url, mask))
      .replace(DATA_URL, "<DATA>")
      .replace(INLINE_AUTH, "<SECRET>");
    return redactSecrets(mask(transportSafe)).text;
  };
  if (typeof value === "string") return redactText(value);
  if (value === null || typeof value === "boolean" || typeof value === "number") return value;
  if (value === undefined) return undefined;
  if (value instanceof URL) return redactText(value.href);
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
      if (OMITTED_METADATA.test(key)) continue;
      const sanitized = redactText(key);
      let unique = sanitized;
      for (let ordinal = 2; result.has(unique); ordinal++) unique = `${sanitized}~${ordinal}`;
      const field = (value as Record<string, unknown>)[key];
      const normalized = key.toLowerCase().replace(/[^a-z0-9]/g, "");
      const numericLimit = TOKEN_LIMIT_KEYS.has(normalized) && typeof field === "number";
      const sensitive = SENSITIVE_KEY.test(normalized) && !numericLimit;
      result.set(unique, sensitive ? "<SECRET>" : redact(field, mask, stack));
    }
    return Object.fromEntries(result);
  } finally {
    stack.delete(value);
  }
}

export type StoredTurnInput = { sha: string; json: string };

export function turnInputSnapshot(
  adapterInput: Record<string, unknown>,
  maskCredential: (text: string) => string,
): StoredTurnInput {
  const json = canonicalJson(redact(adapterInput, maskCredential, new Set()));
  return { sha: createHash("sha256").update(json).digest("hex"), json };
}
