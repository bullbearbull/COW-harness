// P6: secret scan. Known token formats come first, then assignments, then a
// high-entropy sweep. Findings never carry the value itself.

import { AnyId } from "@cow-harness/protocol";

import type { PolicyDenial } from "./result.js";

export type SecretKind =
  | "github_token"
  | "anthropic_key"
  | "openai_key"
  | "aws_access_key"
  | "slack_token"
  | "google_api_key"
  | "linear_api_key"
  | "private_key"
  | "jwt"
  | "url_credentials"
  | "assignment"
  | "high_entropy";

export interface SecretFinding {
  kind: SecretKind;
  start: number;
  end: number;
  line: number;
}

export const ENTROPY_BASE64_MIN_LENGTH = 20;
export const ENTROPY_BASE64_THRESHOLD = 4.5;
export const ENTROPY_HEX_MIN_LENGTH = 32;
export const ENTROPY_HEX_THRESHOLD = 3.0;

/** One known format: the kind, and a global pattern whose group 1 is the value. */
const KNOWN_FORMATS: readonly { kind: SecretKind; pattern: RegExp; valueGroup: number }[] = [
  { kind: "github_token", pattern: /gh[pousr]_[A-Za-z0-9]{36,}/g, valueGroup: 0 },
  { kind: "github_token", pattern: /github_pat_[A-Za-z0-9_]{22,}/g, valueGroup: 0 },
  { kind: "anthropic_key", pattern: /sk-ant-[A-Za-z0-9_-]{20,}/g, valueGroup: 0 },
  { kind: "openai_key", pattern: /sk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{20,}/g, valueGroup: 0 },
  { kind: "aws_access_key", pattern: /(?:AKIA|ASIA)[0-9A-Z]{16}/g, valueGroup: 0 },
  { kind: "slack_token", pattern: /xox[abposr]-[A-Za-z0-9-]{10,}/g, valueGroup: 0 },
  { kind: "google_api_key", pattern: /AIza[0-9A-Za-z_-]{35}/g, valueGroup: 0 },
  { kind: "linear_api_key", pattern: /lin_(?:api|oauth)_[A-Za-z0-9]{32,}/g, valueGroup: 0 },
  {
    kind: "private_key",
    pattern:
      /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----(?:[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----|[\s\S]*$)/g,
    valueGroup: 0,
  },
  {
    // Keep this after OpenAI detection so a touching token does not suppress the earlier key.
    kind: "github_token",
    pattern: /ghs_[0-9]{1,32}_eyJ[A-Za-z0-9_-]{8,1024}\.[A-Za-z0-9_-]{8,2048}\.[A-Za-z0-9_-]{8,}/g,
    valueGroup: 0,
  },
  {
    kind: "jwt",
    // Skip an unmatched first segment once, instead of retrying every embedded eyJ.
    pattern: /(eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,})|eyJ[A-Za-z0-9_-]{8,}/g,
    valueGroup: 1,
  },
  {
    kind: "url_credentials",
    // Find the delimiter first so a long non-URL run is not rescanned from every letter.
    pattern: /:\/\/(?<=[a-z][a-z0-9+.-]*:\/\/)[^\s:/@]+:([^\s/@]+)@/g,
    valueGroup: 1,
  },
  {
    kind: "assignment",
    pattern:
      /(?:password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key)["']?\s*[:=]\s*["']?([A-Za-z0-9_\-+/=!@#%^&*~]{8,})/gi,
    valueGroup: 1,
  },
];

const ENTROPY_CHUNK = /[A-Za-z0-9+/=_-]{20,}/g;
// Only the end of the scheme is needed; anchor the work at the delimiter.
const URL_START = /:\/\/(?<=[a-z][a-z0-9+.-]*:\/\/)/gi;
const HEX_ONLY = /^[0-9a-f]+$/;
const UUID = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const INTEGRITY = /^sha(?:1|256|384|512)-/;

type Range = { start: number; end: number };

function byPosition(left: Range, right: Range): number {
  return left.start - right.start || left.end - right.end;
}

/** Sorted spans are disjoint. Touching endpoints do not overlap. */
function mergeOverlaps<T extends Range>(ranges: readonly T[]): T[] {
  const result: T[] = [];
  for (const range of [...ranges].sort(byPosition)) {
    const last = result.at(-1);
    if (last !== undefined && range.start < last.end) {
      last.end = Math.max(last.end, range.end);
    } else {
      // The stable sort keeps the same winner as the original sweep: earliest
      // start, then shortest range, then first encountered among exact ties.
      result.push({ ...range });
    }
  }
  return result;
}

function lowerBound<T>(items: readonly T[], before: (item: T) => boolean): number {
  let low = 0;
  let high = items.length;
  while (low < high) {
    const mid = low + Math.floor((high - low) / 2);
    const item = items[mid];
    if (item !== undefined && before(item)) low = mid + 1;
    else high = mid;
  }
  return low;
}

function lineStarts(text: string): number[] {
  const starts = [0];
  for (let index = 0; index < text.length; index += 1) {
    if (text[index] === "\n") starts.push(index + 1);
  }
  return starts;
}

function lineAt(starts: number[], position: number): number {
  let low = 0;
  let high = starts.length - 1;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if ((starts[middle] ?? 0) <= position) low = middle;
    else high = middle - 1;
  }
  return low + 1;
}

function shannonEntropy(value: string): number {
  const counts = new Map<string, number>();
  for (const char of value) counts.set(char, (counts.get(char) ?? 0) + 1);
  let entropy = 0;
  for (const count of counts.values()) {
    const probability = count / value.length;
    entropy -= probability * Math.log2(probability);
  }
  return entropy;
}

/**
 * Position of the value in the text. The `d` flag is added so that the real
 * capture position is used: `indexOf` would find the first occurrence of the
 * same characters, which is not the captured one when a URL has equal
 * username and password.
 */
function captureRange(match: RegExpExecArray, valueGroup: number): Range {
  const base = match.index ?? 0;
  const indices = match.indices?.[valueGroup];
  if (indices !== undefined) return { start: indices[0], end: indices[1] };
  const value = match[valueGroup];
  if (value === undefined) return { start: base, end: base + match[0].length };
  const offset = match[0].indexOf(value);
  return { start: base + Math.max(0, offset), end: base + Math.max(0, offset) + value.length };
}

function collectKnown(text: string): SecretFinding[] {
  const findings: SecretFinding[] = [];
  for (const format of KNOWN_FORMATS) {
    const pattern = new RegExp(format.pattern.source, `${format.pattern.flags}d`);
    // The global pattern's own matches cannot overlap each other, so only
    // earlier formats need to be indexed for OpenAI's suppression rule.
    const earlier = format.kind === "openai_key" ? mergeOverlaps(findings) : undefined;
    for (const match of text.matchAll(pattern)) {
      const value = match[format.valueGroup];
      if (format.kind === "assignment") {
        if (value === undefined) continue;
        if (!/[A-Za-z]/.test(value) || !/[0-9]/.test(value)) continue;
        if (value.startsWith("$") || value.startsWith("<") || value.startsWith("process")) continue;
      }
      if (value === undefined) continue;
      const range = captureRange(match, format.valueGroup);
      if (earlier !== undefined) {
        const candidate = earlier[lowerBound(earlier, (known) => known.end <= range.start)];
        if (candidate !== undefined && candidate.start < range.end) continue;
      }
      findings.push({ kind: format.kind, ...range, line: 1 });
    }
  }
  return findings;
}

/**
 * URL path pieces. Each URL is split on `/` from after `scheme://` up to the
 * first `?` or whitespace, so that every piece is judged on its own; the query
 * portion is not covered here and stays part of the chunk that starts in it.
 */
function urlPieces(text: string): Range[] {
  const pieces: Range[] = [];
  let coveredThrough = -1;
  for (const match of text.matchAll(URL_START)) {
    const start = match.index ?? 0;
    const schemeEnd = start + match[0].length;
    // A nested scheme ends just after a slash within the current path. Its
    // pieces would repeat a suffix in identical order up to the same delimiter.
    // Repeating that suffix changes neither its first/last piece nor first-wins.
    if (schemeEnd <= coveredThrough) continue;
    let end = schemeEnd;
    while (end < text.length && text[end] !== "?" && !/\s/.test(text[end] ?? "")) end += 1;
    coveredThrough = end;
    let pieceStart = schemeEnd;
    let cursor = schemeEnd;
    while (cursor < end) {
      if (text[cursor] === "/") {
        pieces.push({ start: pieceStart, end: cursor });
        pieceStart = cursor + 1;
      }
      cursor += 1;
    }
    pieces.push({ start: pieceStart, end });
  }
  return pieces;
}

type IndexedUrlPiece = Range & { ordinal: number };

/** One value to judge: the chunk itself, or one piece of a URL path. */
function entropyCandidates(
  start: number,
  end: number,
  urlPaths: readonly IndexedUrlPiece[],
): Range[] {
  const pieces: IndexedUrlPiece[] = [];
  for (
    let index = lowerBound(urlPaths, (piece) => piece.start < start);
    index < urlPaths.length;
    index += 1
  ) {
    const piece = urlPaths[index];
    if (piece === undefined || piece.start >= end) break;
    if (piece.end <= end) pieces.push(piece);
  }
  // Nested URL paths can produce pieces out of position order, so retain
  // the parser's first-wins candidate order after indexing by start.
  pieces.sort((left, right) => left.ordinal - right.ordinal);
  if (pieces.length === 0) return [{ start, end }];
  const candidates = pieces.map((piece) => ({ start: piece.start, end: piece.end }));
  if (pieces[0]?.start !== start) candidates.unshift({ start, end: pieces[0]?.start ?? start });
  const lastEnd = pieces[pieces.length - 1]?.end ?? end;
  if (lastEnd !== end) candidates.push({ start: lastEnd, end });
  return candidates;
}

function isHighEntropy(value: string): boolean {
  if (INTEGRITY.test(value)) return false;
  if (UUID.test(value)) return false;
  if (AnyId.safeParse(value).success) return false;
  if (HEX_ONLY.test(value)) {
    if (value.length === 40 || value.length === 64) return false;
    return value.length >= ENTROPY_HEX_MIN_LENGTH && shannonEntropy(value) > ENTROPY_HEX_THRESHOLD;
  }
  const mixed = /[A-Z]/.test(value) && /[a-z]/.test(value) && /[0-9]/.test(value);
  return (
    mixed &&
    value.length >= ENTROPY_BASE64_MIN_LENGTH &&
    shannonEntropy(value) > ENTROPY_BASE64_THRESHOLD
  );
}

/** The sub-ranges of `range` that no range in `covered` overlaps. */
function uncoveredRanges(range: Range, covered: readonly Range[]): Range[] {
  const gaps: Range[] = [];
  let cursor = range.start;
  for (
    let index = lowerBound(covered, (block) => block.end <= cursor);
    index < covered.length && cursor < range.end;
    index += 1
  ) {
    const block = covered[index];
    if (block === undefined || block.start >= range.end) break;
    if (cursor < block.start) gaps.push({ start: cursor, end: block.start });
    cursor = Math.max(cursor, block.end);
  }
  if (cursor < range.end) gaps.push({ start: cursor, end: range.end });
  return gaps;
}

/** Earliest accepted candidate wins, even when nested URL pieces arrive out of order. */
function collectChunkEntropy(
  text: string,
  candidates: readonly Range[],
  findings: SecretFinding[],
): void {
  if (candidates.length <= 1) {
    const range = candidates[0];
    if (range !== undefined && isHighEntropy(text.slice(range.start, range.end)))
      findings.push({ kind: "high_entropy", ...range, line: 1 });
    return;
  }
  const starts = [...new Set(candidates.map(({ start }) => start))].sort((a, b) => a - b);
  // Fenwick tree of prefix maximum ends. A prefix query before range.end
  // detects overlap only if an accepted range also ends after range.start.
  const maxEnd = new Float64Array(starts.length + 1);
  for (const range of candidates) {
    let prefix = lowerBound(starts, (start) => start < range.end);
    let furthest = 0;
    while (prefix > 0) {
      furthest = Math.max(furthest, maxEnd[prefix] ?? 0);
      prefix -= prefix & -prefix;
    }
    if (furthest > range.start || !isHighEntropy(text.slice(range.start, range.end))) continue;
    findings.push({ kind: "high_entropy", ...range, line: 1 });
    for (
      let index = lowerBound(starts, (start) => start < range.start) + 1;
      index < maxEnd.length;
      index += index & -index
    ) {
      maxEnd[index] = Math.max(maxEnd[index] ?? 0, range.end);
    }
  }
}

function collectEntropy(text: string, claimed: SecretFinding[]): SecretFinding[] {
  const findings: SecretFinding[] = [];
  const urlPaths = urlPieces(text)
    .map((piece, ordinal) => ({ ...piece, ordinal }))
    .filter((piece) => piece.end > piece.start)
    .sort(byPosition);
  const covered = mergeOverlaps(claimed);

  for (const match of text.matchAll(ENTROPY_CHUNK)) {
    const start = match.index ?? 0;
    const end = start + match[0].length;
    // Chunks cannot overlap each other. Only this chunk's candidate gaps
    // participate in first-wins selection; known formats are fixed.
    const candidates = entropyCandidates(start, end, urlPaths);
    collectChunkEntropy(
      text,
      candidates.flatMap((candidate) => uncoveredRanges(candidate, covered)),
      findings,
    );
  }
  return findings;
}

/**
 * 02 §7 P6. Finds known token formats, assignments and high-entropy values.
 * Random values shorter than 32 chars are poorly caught by entropy, so rely on
 * known formats and assignment for those.
 */
export function scanSecrets(text: string): SecretFinding[] {
  const known = collectKnown(text);
  const kept = mergeOverlaps([...known, ...collectEntropy(text, known)]);
  const starts = lineStarts(text);
  for (const finding of kept) finding.line = lineAt(starts, finding.start);
  return kept;
}

/** 06 §4. Replaces every finding with `<SECRET>`. */
export function redactSecrets(text: string): { text: string; findings: SecretFinding[] } {
  const findings = scanSecrets(text);
  let output = "";
  let cursor = 0;
  for (const finding of findings) {
    output += text.slice(cursor, finding.start);
    output += "<SECRET>";
    cursor = finding.end;
  }
  output += text.slice(cursor);
  return { text: output, findings };
}

/** 02 §7 P6. Blocks text that carries a secret. */
export function checkSecrets(
  text: string,
): { ok: true } | { ok: false; findings: SecretFinding[]; denial: PolicyDenial } {
  const findings = scanSecrets(text);
  if (findings.length === 0) return { ok: true };

  const first = findings[0];
  const kind = first?.kind ?? "high_entropy";
  const line = first?.line ?? 1;
  return {
    ok: false,
    findings,
    denial: {
      ok: false,
      rule: "P6",
      code: "forbidden",
      message: `The text contains a ${kind} secret on line ${line}.`,
      retryable: false,
    },
  };
}
