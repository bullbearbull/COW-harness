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
  files: MergeReviewFile[];
  truncated: boolean;
}

export type MergeAnswerState = "pending" | "unconfirmed" | "submitted";

// Display-only masking for untrusted source patches, file names and provider check names.
// The web image has no server/policy sources at build time.
const KNOWN_CREDENTIALS = [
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
