// P5: boundary check. Text that leaves for the repository host must not carry
// board references, internal names, person names, schedules or signatures.

import type { PolicyDenial } from "./result.js";

export type BoundaryCategory =
  | "board_ref"
  | "internal_name"
  | "person_name"
  | "unknown_name"
  | "mention"
  | "schedule"
  | "signature";

/** Categories a project turns on or off; `unknown_name` follows `person_name`. */
export type ToggleCategory = Exclude<BoundaryCategory, "unknown_name">;

export type OutboundKind = "pr_title" | "pr_body" | "pr_comment" | "commit_message" | "branch_name";

export interface BoundaryConfig {
  enabled: Record<ToggleCategory, boolean>;
  issueKeyPrefixes: string[];
  boardUrls: string[];
  internalNames: string[];
  personNames: string[];
  allowedSnippets: string[];
}

/** 02 §1 R2. Only names and mentions are on by default. */
export const DEFAULT_BOUNDARY_ENABLED: Record<ToggleCategory, boolean> = {
  person_name: true,
  mention: true,
  internal_name: true,
  board_ref: false,
  schedule: false,
  signature: false,
};

/** 06 §4. A name detector returns the ranges of name candidates it found. */
export type NameDetector = (text: string) => { start: number; end: number }[];

type NameCheck = "off" | "listed" | "detector";

interface NameCheckResult {
  nameCheck: NameCheck;
  nameCoverage: "list" | "list_and_detector";
}

export interface BoundaryFinding {
  category: BoundaryCategory;
  start: number;
  end: number;
  line: number;
}

/** Calendar and deadline words that should stay on the board. */
export const SCHEDULE_PATTERNS: readonly RegExp[] = [
  /\d{4}-\d{2}-\d{2}/g,
  /\b(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\.?\s+\d{1,2}(?!\d)/gi,
  /\bQ[1-4] ?\d{4}\b/gi,
  /\d{1,2}월 \d{1,2}일/g,
  /\b(?:deadline|ETA|tomorrow|next week|next month)\b/gi,
  /(?:마감|내일|다음 주|다음 달)/g,
];

const MENTION = /@([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))/g;
// An email address: its local part and domain. The `@` inside is not a mention.
// Consume plain words once rather than retrying each suffix as an email.
const EMAIL = /[A-Za-z0-9_.+-]+(@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+)?/g;
const CODE_FENCE_LINE = /^\s*```/;
const INLINE_CODE = /`[^`]*`/g;
const ASCII_NAME = /^[A-Za-z0-9 .-]+$/;
const LATIN_ALNUM = /^[A-Za-z0-9]$/;
// A line of dashes only (a markdown horizontal rule) is not a signature: the
// dash prefix must be followed by non-dash text. A bare `--` or `-- ` still is.
const SIGNATURE_LINE_PATTERNS: readonly RegExp[] = [
  /^(?:—|–)\s*\S/,
  /^--(?!-)\s*\S/,
  /^Signed-off-by:/i,
  /^Co-authored-by:/i,
  /^(?:Regards,|Best regards,|Thanks,|Cheers,)$/i,
];

type Range = { start: number; end: number };

/** Line numbers of the lines that sit between ``` fences. */
function codeFenceLines(text: string): number[] {
  const lines = text.split("\n");
  const inside: number[] = [];
  let open = false;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    if (CODE_FENCE_LINE.test(line)) {
      open = !open;
      inside.push(index + 1);
      continue;
    }
    if (open) inside.push(index + 1);
  }
  return inside;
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

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Finds a listed name in the original text, case-insensitively. Searching the
 * original text keeps offsets valid: lowercasing can change the length of a
 * character (for example U+0130), so offsets into a lowercased copy drift.
 */
function findNames(
  text: string,
  names: string[],
  category: "internal_name" | "person_name",
): BoundaryFinding[] {
  const findings: BoundaryFinding[] = [];
  for (const raw of names) {
    const name = raw.normalize("NFC");
    if (name.length === 0) continue;
    const asciiOnly = ASCII_NAME.test(name);
    const pattern = new RegExp(escapeRegExp(name), "giu");
    // A rejected match restarts one character after its start, so an occurrence
    // that sits inside a longer word does not hide a later valid occurrence.
    for (;;) {
      const match = pattern.exec(text);
      if (match === null) break;
      const start = match.index;
      const end = start + match[0].length;
      if (asciiOnly) {
        const before = start === 0 ? "" : (text[start - 1] ?? "");
        const after = end >= text.length ? "" : (text[end] ?? "");
        if (LATIN_ALNUM.test(before) || LATIN_ALNUM.test(after)) {
          pattern.lastIndex = start + 1;
          continue;
        }
      }
      findings.push({ category, start, end, line: 1 });
    }
  }
  return findings;
}

function findMentions(text: string): Range[] {
  const fenced = new Set(codeFenceLines(text));
  const starts = lineStarts(text);
  const inCode = new Set<number>();

  for (let index = 0; index < text.length; index += 1) {
    if (fenced.has(lineAt(starts, index))) inCode.add(index);
  }
  for (const match of text.matchAll(INLINE_CODE)) {
    const from = match.index ?? 0;
    for (let index = from; index < from + match[0].length; index += 1) inCode.add(index);
  }
  // The `@` of an email address is not a mention.
  const inEmail = new Set<number>();
  for (const match of text.matchAll(EMAIL)) {
    if (match[1] === undefined) continue;
    const from = match.index ?? 0;
    for (let index = from; index < from + match[0].length; index += 1) inEmail.add(index);
  }

  const ranges: Range[] = [];
  for (const match of text.matchAll(MENTION)) {
    const at = match.index ?? 0;
    const before = at === 0 ? "" : (text[at - 1] ?? "");
    if (before !== "" && /[A-Za-z0-9_.@/-]/.test(before)) continue;
    if (inCode.has(at) || inEmail.has(at)) continue;
    ranges.push({ start: at, end: at + match[0].length });
  }
  return ranges;
}

/** Translate a lowercased UTF-16 boundary without changing the searched string. */
function lowercaseOffsets(text: string) {
  const starts: number[] = [];
  const changes: { source: number; width: number; end: number }[] = [];
  let source = 0;
  let folded = 0;
  for (const character of text) {
    const width = character.length;
    // The context-sensitive final sigma mapping changes the letter, not its width.
    const lowerWidth = character.toLowerCase().length;
    if (lowerWidth !== width) {
      starts.push(folded);
      changes.push({ source, width, end: folded + lowerWidth });
    }
    source += width;
    folded += lowerWidth;
  }
  return (offset: number, right: boolean): number => {
    if (starts.length === 0 || offset < (starts[0] ?? 0)) return offset;
    const index = lineAt(starts, offset) - 1;
    const start = starts[index];
    const change = changes[index];
    if (start === undefined || change === undefined) return offset;
    if (offset === start) return change.source;
    if (offset < change.end) return change.source + (right ? change.width : 0);
    return change.source + change.width + offset - change.end;
  };
}

function findBoardRefs(text: string, config: BoundaryConfig): Range[] {
  const ranges: Range[] = [];
  for (const prefix of config.issueKeyPrefixes) {
    const key = prefix.trim();
    if (key.length === 0) continue;
    const pattern = new RegExp(`(?<![A-Za-z0-9])${escapeRegExp(key)}-\\d+(?![0-9])`, "gi");
    for (const match of text.matchAll(pattern)) {
      const at = match.index ?? 0;
      ranges.push({ start: at, end: at + match[0].length });
    }
  }
  let lower: string | undefined;
  let originalOffset: ReturnType<typeof lowercaseOffsets> | undefined;
  for (const url of config.boardUrls) {
    const entry = url.trim().toLowerCase();
    if (entry.length === 0) continue;
    lower ??= text.toLowerCase();
    let from = 0;
    for (;;) {
      const at = lower.indexOf(entry, from);
      if (at === -1) break;
      from = at + 1;
      if (lower.length !== text.length) originalOffset ??= lowercaseOffsets(text);
      ranges.push({
        start: originalOffset?.(at, false) ?? at,
        end: originalOffset?.(at + entry.length, true) ?? at + entry.length,
      });
    }
  }
  return ranges;
}

function findSchedules(text: string): Range[] {
  const ranges: Range[] = [];
  for (const pattern of SCHEDULE_PATTERNS) {
    for (const match of text.matchAll(pattern)) {
      const at = match.index ?? 0;
      ranges.push({ start: at, end: at + match[0].length });
    }
  }
  return ranges;
}

function findSignatures(text: string): Range[] {
  const ranges: Range[] = [];
  let offset = 0;
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (trimmed !== "" && SIGNATURE_LINE_PATTERNS.some((pattern) => pattern.test(trimmed))) {
      ranges.push({ start: offset, end: offset + line.length });
    } else if (/^-- ?$/.test(line)) {
      ranges.push({ start: offset, end: offset + line.length });
    }
    offset += line.length + 1;
  }
  return ranges;
}

/** A listed name found by personNames or internalNames, whatever the category setting. */
function findListedNames(text: string, config: BoundaryConfig): BoundaryFinding[] {
  return [
    ...findNames(text, config.internalNames, "internal_name"),
    ...findNames(text, config.personNames, "person_name"),
  ];
}

/**
 * 02 §7 P5. Checks one piece of outbound text. Offsets and lines refer to the
 * NFC-normalized text with allowed snippets blanked out.
 */
export function checkBoundary(
  text: string,
  kind: OutboundKind,
  config: BoundaryConfig,
  detector?: NameDetector,
): NameCheckResult &
  ({ ok: true } | { ok: false; findings: BoundaryFinding[]; denial: PolicyDenial }) {
  const normalized = text.normalize("NFC");
  let transformed = normalized;
  for (const snippet of config.allowedSnippets) {
    const target = snippet.normalize("NFC");
    if (target.length === 0) continue;
    transformed = transformed.split(target).join(" ".repeat(target.length));
  }

  const enabled = config.enabled;
  const nameCheck = enabled.person_name ? (detector === undefined ? "listed" : "detector") : "off";
  // Coverage records whether the detector ran; nameCheck still distinguishes a disabled check.
  const nameCoverage = nameCheck === "detector" ? "list_and_detector" : "list";
  const findings: BoundaryFinding[] = [];

  // Name ranges are always located, whatever the category settings: a disabled
  // category still suppresses the same name as `unknown_name` (02 §7 P5).
  const listedNames = findListedNames(transformed, config);

  if (enabled.internal_name) {
    findings.push(...listedNames.filter((finding) => finding.category === "internal_name"));
  }
  if (enabled.person_name) {
    findings.push(...listedNames.filter((finding) => finding.category === "person_name"));
  }
  if (enabled.board_ref) {
    for (const range of findBoardRefs(transformed, config)) {
      findings.push({ category: "board_ref", ...range, line: 1 });
    }
  }
  if (enabled.mention) {
    for (const range of findMentions(transformed)) {
      findings.push({ category: "mention", ...range, line: 1 });
    }
  }
  if (enabled.schedule) {
    for (const range of findSchedules(transformed)) {
      findings.push({ category: "schedule", ...range, line: 1 });
    }
  }
  if (enabled.signature) {
    for (const range of findSignatures(transformed)) {
      findings.push({ category: "signature", ...range, line: 1 });
    }
  }

  if (enabled.person_name && detector !== undefined) {
    for (const candidate of detector(transformed)) {
      const start = Math.max(0, Math.min(candidate.start, transformed.length));
      const end = Math.max(start, Math.min(candidate.end, transformed.length));
      if (end <= start) continue;
      const range = { start, end };
      // Only a listed name that fully contains the candidate exempts it: a
      // candidate that merely overlaps a shorter listed name is still unknown.
      const listed = listedNames.some((finding) => finding.start <= start && end <= finding.end);
      if (listed) continue;
      findings.push({ category: "unknown_name", ...range, line: 1 });
    }
  }

  const starts = lineStarts(transformed);
  for (const finding of findings) finding.line = lineAt(starts, finding.start);
  findings.sort((a, b) => a.start - b.start || a.end - b.end);

  if (findings.length === 0) return { ok: true, nameCheck, nameCoverage };

  const line = findings[0]?.line ?? 1;
  const category = findings[0]?.category ?? "unknown_name";
  const message =
    kind === "branch_name"
      ? `The branch name contains a forbidden ${category} on line ${line}.`
      : `The text contains a forbidden ${category} on line ${line}.`;

  return {
    ok: false,
    nameCheck,
    nameCoverage,
    findings,
    denial: {
      ok: false,
      rule: "P5",
      code: kind === "branch_name" ? "invalid_input" : "forbidden",
      message,
      retryable: false,
    },
  };
}
