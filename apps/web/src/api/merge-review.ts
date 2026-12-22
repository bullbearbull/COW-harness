import type { DiffLineComment } from "@cow-harness/protocol";

export interface MergeReviewFile {
  path: string;
  previousPath?: string;
  status: "added" | "modified" | "removed" | "renamed";
  additions: number;
  deletions: number;
  patch: string | null;
  patchTruncated: boolean;
}

export interface MergeReview {
  decisionId: string;
  pinnedHeadSha: string;
  currentHeadSha: string;
  baseSha: string;
  headChanged: boolean;
  mergeable: boolean | null;
  reconciliationRequired?: boolean;
  checks: { name: string; state: "passed" | "failed" | "pending" }[];
  checksPartial?: true;
  files: MergeReviewFile[];
  truncated: boolean;
}

export interface MergeLineCommentPage {
  liveReview: "available" | "unavailable" | "skipped";
  baseSha: string | null;
  headSha: string | null;
  comments: (DiffLineComment & { previousRevision: boolean | null })[];
  nextCursor: string | null;
}

export interface MergeAnswerState {
  status: "unconfirmed" | "submitted" | "retryable";
  attempt?: { chosen: number; key: string };
}

export function storedMergeAnswer(value: string | null): MergeAnswerState | undefined {
  if (value === null) return undefined;
  // Older builds stored a bare flag, including during preflight. Its delivery
  // cannot be inferred; require the same fresh-card recovery as a lost reply.
  if (value === "pending" || value === "unconfirmed") return { status: "unconfirmed" };
  if (value === "submitted") return { status: "submitted" };
  let saved: unknown;
  try {
    saved = JSON.parse(value);
  } catch {
    return { status: "unconfirmed" };
  }
  if (typeof saved !== "object" || saved === null || !("status" in saved))
    return { status: "unconfirmed" };
  const { status } = saved;
  if (status !== "unconfirmed" && status !== "submitted" && status !== "retryable")
    return { status: "unconfirmed" };
  const attempt = "attempt" in saved ? saved.attempt : undefined;
  if (
    typeof attempt === "object" &&
    attempt !== null &&
    "chosen" in attempt &&
    typeof attempt.chosen === "number" &&
    Number.isSafeInteger(attempt.chosen) &&
    attempt.chosen >= 0 &&
    "key" in attempt &&
    typeof attempt.key === "string" &&
    /^[0-9a-f]{32}$/.test(attempt.key)
  ) {
    return { status, attempt: { chosen: attempt.chosen, key: attempt.key } };
  }
  return { status };
}

export function newMergeAnswerKey(): string {
  return Array.from(globalThis.crypto.getRandomValues(new Uint8Array(16)), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

// Display-only masking for untrusted source patches, file names and provider check names.
// The web image has no server/policy sources at build time.
const KNOWN_CREDENTIALS = [
  // Mask this format first so a touching key cannot consume its prefix.
  /ghs_[0-9]{1,32}_eyJ[A-Za-z0-9_-]{8,1024}\.[A-Za-z0-9_-]{8,2048}\.[A-Za-z0-9_-]{8,}/g,
  /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{22,})/g,
  /\bsk-(?:ant-|proj-|svcacct-)?[A-Za-z0-9_-]{20,}/g,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
  /\b(?:xox[abposr]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{35}|lin_(?:api|oauth)_[A-Za-z0-9]{32,})/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----(?:[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----|[\s\S]*$)/g,
];

export function reviewDisplayText(value: string, connectionToken: string): string {
  let masked = connectionToken === "" ? value : value.replaceAll(connectionToken, "<SECRET>");
  for (const pattern of KNOWN_CREDENTIALS) masked = masked.replace(pattern, "<SECRET>");
  return masked
    .replace(/(\b(?:bearer|basic)\s+)[^\s"',;]+/gi, "$1<SECRET>")
    .replace(/(\b[a-z][a-z0-9+.-]*:\/\/)[^/\s:@]+:[^/\s@]+@/gi, "$1<SECRET>@")
    .replace(
      /(\b[\w-]*(?:api[_-]?key|token|secret|password|authorization|credential|private[_-]?key)[\w-]*["']?\s*[:=]\s*)[^\r\n]+/gi,
      "$1<SECRET>",
    );
}
