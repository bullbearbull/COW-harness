import { redactSecrets, scanSecrets } from "@cow-harness/policy";
import { ActorId, SessionId } from "@cow-harness/protocol";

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
// Consume non-URL scheme-like words once, instead of retrying every later word boundary.
const URL_TEXT = /\b[a-z][a-z0-9+.-]*(:\/\/[^\s<>"'`]+)?/gi;
const DATA_URL = /\bdata:[^\s<>"'`]+/gi;
const INLINE_AUTH =
  /\b(?:authorization|proxy[-_ ]?authorization|cookies?|set[-_ ]?cookie|api[-_ ]?key|access[-_ ]?(?:token|key)|refresh[-_ ]?token|client[-_ ]?secret|private[-_ ]?key|password|passwd|credentials?)["']?\s*[:=]\s*(?:"(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*'|(?:bearer|basic)\s+[^\s<>"'`]+|[^\s,;]+)|\b(?:bearer|basic)\s+[^\s<>"'`]+/gi;

let previousToken: string | undefined;
let previousPattern: RegExp | undefined;

function mcpTokenPattern(): RegExp | undefined {
  const token = process.env.COW_MCP_READ_TOKEN;
  if (token === previousToken) return previousPattern;
  previousToken = token;
  previousPattern =
    token !== undefined && token.length >= 24
      ? new RegExp(
          Array.from(token, (char) => {
            const literal = `\\u{${char.codePointAt(0)?.toString(16)}}`;
            const bytes = Array.from(
              Buffer.from(char),
              (byte) =>
                `%${byte
                  .toString(16)
                  .padStart(2, "0")
                  .replace(/[a-f]/g, (hex) => `[${hex}${hex.toUpperCase()}]`)}`,
            ).join("");
            return `(?:${literal}|${bytes})`;
          }).join(""),
          // WHATWG URL serialization lowercases host names.
          "giu",
        )
      : undefined;
  return previousPattern;
}

type Range = { start: number; end: number };

/** Reports exact credential spans against the unmodified input. */
export type CredentialMask = {
  ranges(text: string): Range[];
};

export function exactCredentialMask(credential: string): CredentialMask {
  return {
    ranges(text: string): Range[] {
      const ranges: Range[] = [];
      if (credential === "") return ranges;
      for (
        let start = text.indexOf(credential);
        start !== -1;
        start = text.indexOf(credential, start + 1)
      ) {
        ranges.push({ start, end: start + credential.length });
      }
      return ranges;
    },
  };
}

export function maskExactCredentials(text: string, mask?: CredentialMask): string {
  return mask === undefined ? text : maskRanges(text, [...mask.ranges(text)], "<SECRET>");
}

function matches(text: string, pattern: RegExp | undefined): Range[] {
  if (pattern === undefined) return [];
  return Array.from(text.matchAll(pattern), ({ index, 0: value }) => ({
    start: index,
    end: index + value.length,
  }));
}

function maskRanges(text: string, ranges: Range[], replacement: string): string {
  ranges.sort((left, right) => left.start - right.start || left.end - right.end);
  const merged: Range[] = [];
  for (const range of ranges) {
    const last = merged.at(-1);
    if (last !== undefined && range.start < last.end) last.end = Math.max(last.end, range.end);
    else merged.push({ ...range });
  }
  let output = "";
  let cursor = 0;
  for (const range of merged) {
    output += text.slice(cursor, range.start) + replacement;
    cursor = range.end;
  }
  return output + text.slice(cursor);
}

function exactRanges(
  text: string,
  token: RegExp | undefined,
  mask: CredentialMask | undefined,
): Range[] {
  return [...matches(text, token), ...(mask?.ranges(text) ?? [])];
}

function credentialRanges(
  text: string,
  token: RegExp | undefined,
  mask: CredentialMask | undefined,
): Range[] {
  return [...exactRanges(text, token, mask), ...matches(text, INLINE_AUTH), ...scanSecrets(text)];
}

function decodedExactRanges(
  path: string,
  token: RegExp | undefined,
  mask: CredentialMask | undefined,
): Range[] {
  if ((token === undefined && mask === undefined) || !path.includes("%")) return [];
  const decoded = decodeURIComponent(path);
  const ranges = exactRanges(decoded, token, mask);
  if (ranges.length === 0) return [];
  // Match decoded UTF-16 indices back to serialized path offsets, including encoded slashes.
  const offsets = [0];
  let offset = 0;
  for (const char of decoded) {
    if (char.length === 2) offsets.push(offset);
    offset += path[offset] === "%" ? Buffer.byteLength(char) * 3 : char.length;
    offsets.push(offset);
  }
  return ranges.map(({ start, end }) => ({
    start: offsets[start] ?? 0,
    end: offsets[end] ?? path.length,
  }));
}

function stripUrlMetadata(
  input: string,
  mask: CredentialMask | undefined,
  preserveCleanAddress: boolean,
  mcpToken: RegExp | undefined,
): string {
  try {
    const url = new URL(input);
    const hasMetadata = Boolean(url.username || url.password || url.search || url.hash);
    const originalPath = url.pathname;
    // Query, fragments and userinfo may contain credentials of any shape.
    url.username = "";
    url.password = "";
    url.search = "";
    url.hash = "";
    // Tokens can span literal or encoded slashes. Collect raw and decoded
    // matches before reading the original individual segments for other credentials.
    const ranges = [
      ...exactRanges(originalPath, mcpToken, mask),
      ...decodedExactRanges(originalPath, mcpToken, mask),
    ];
    let start = 0;
    for (const part of originalPath.split("/")) {
      const decoded = decodeURIComponent(part);
      if (credentialRanges(decoded, undefined, undefined).length > 0) {
        ranges.push({ start, end: start + part.length });
      }
      start += part.length + 1;
    }
    url.pathname = maskRanges(originalPath, ranges, "%3CSECRET%3E");
    if (preserveCleanAddress && !hasMetadata && url.pathname === originalPath) return input;

    // URL serialization can lowercase DNS labels before the outer scanner runs.
    // Match only values already detected on the raw URL against the rendered host.
    const serialized = url.href;
    const host = url.hostname;
    const foldedHost = host.toLowerCase();
    const hostRanges: Range[] = [];
    if (host !== "") {
      const values = new Set<string>();
      for (const { start, end } of [
        ...scanSecrets(input),
        ...exactRanges(input, undefined, mask),
      ]) {
        if (start < end) values.add(input.slice(start, end).toLowerCase());
      }
      // Both detectors and repeated labels may name the same folded value.
      // Search it once: duplicated offsets would be merged by maskRanges anyway.
      for (const value of values) {
        for (
          let offset = foldedHost.indexOf(value);
          offset !== -1;
          offset = foldedHost.indexOf(value, offset + 1)
        ) {
          hostRanges.push({ start: offset, end: offset + value.length });
        }
      }
    }
    if (hostRanges.length === 0) return serialized;
    const prefix = `${url.protocol}//`;
    if (!serialized.startsWith(prefix + host)) return "<URL>";
    // The mask is display text, not a DNS label for the URL parser to consume.
    return (
      prefix +
      maskRanges(host, hostRanges, "<SECRET>") +
      serialized.slice(prefix.length + host.length)
    );
  } catch {
    // Do not retain a URL-like token when its credential boundary is unclear.
    return "<URL>";
  }
}

export function replaceUrlText(text: string, replaceUrl: (url: string) => string): string {
  return text.replace(URL_TEXT, (url, suffix: string | undefined) =>
    suffix === undefined ? url : replaceUrl(url),
  );
}

export function redactText(
  text: string,
  mask?: CredentialMask,
  preserveCleanAddress = true,
): string {
  const token = mcpTokenPattern();
  const transportSafe = replaceUrlText(text.replace(COOKIE_HEADER, "<SECRET>"), (url) =>
    stripUrlMetadata(url, mask, preserveCleanAddress, token),
  ).replace(DATA_URL, "<DATA>");
  const credentialsSafe = maskRanges(
    transportSafe,
    credentialRanges(transportSafe, token, mask),
    "<SECRET>",
  );
  return redactSecrets(credentialsSafe).text;
}

/** Only for the journal's bounded, structured reasoning signature field. */
export function reasoningSignatureHasCredential(value: string, mask: CredentialMask): boolean {
  const findings = scanSecrets(value);
  const decoded = Buffer.from(value, "base64").toString("utf8");
  // High entropy over the entire signature is expected; concrete matches are not.
  return (
    exactRanges(value, mcpTokenPattern(), mask).length !== 0 ||
    findings.some(
      ({ kind, start, end }) => kind !== "high_entropy" || start !== 0 || end !== value.length,
    ) ||
    redactText(decoded, mask) !== decoded
  );
}

/** Snapshots omit adapter transport metadata; other records preserve the field shape. */
export function omitSnapshotMetadata(key: string): boolean {
  return OMITTED_METADATA.test(key);
}

/** The same field classifier is applied before masking strings and nested values. */
export function sensitiveField(
  key: string,
  value: unknown,
  surface: "snapshot" | "audit",
): boolean {
  // Persisted tool records may contain this collision placeholder as a key.
  // Its value is still recursively scanned; don't turn old non-secret values into placeholders.
  if (surface === "audit" && /^<SECRET>(?:#[2-9][0-9]*|#1[0-9]+)?$/.test(key)) return false;
  const normalized = key.toLowerCase().replace(/[^a-z0-9]/g, "");
  if (TOKEN_LIMIT_KEYS.has(normalized) && typeof value === "number") return false;
  // The tool protocol needs its own typed session reference (not an authentication token).
  // A snapshot still masks it, and arbitrary values under this key are always masked.
  if (surface === "audit" && key === "sessionId" && SessionId.safeParse(value).success)
    return false;
  if (surface === "audit" && key === "authorId" && ActorId.safeParse(value).success) return false;
  if (
    surface === "audit" &&
    key === "sessions" &&
    Array.isArray(value) &&
    value.every(
      (entry: unknown) =>
        entry !== null &&
        typeof entry === "object" &&
        "id" in entry &&
        SessionId.safeParse(entry.id).success,
    )
  )
    return false;
  return key === "idempotencyKey" || OMITTED_METADATA.test(key) || SENSITIVE_KEY.test(normalized);
}
