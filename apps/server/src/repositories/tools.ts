import { createHash } from "node:crypto";
import path from "node:path";
import { checkBoundary, type OutboundKind, redactSecrets } from "@cow-harness/policy";
import { IssueSpec, ToolError } from "@cow-harness/protocol";
import type { Board, ChangeMeta, IssuePullRow, IssueRow, ProjectRow } from "../board.js";
import { boundaryConfig, projectSettings } from "../settings.js";
import { ToolFailure } from "../tools/errors.js";
import { canonicalJson } from "../tools/runner.js";

export function projectRepo(project: ProjectRow, requested?: string): string {
  const repo = projectSettings(project).repo;
  if (repo === undefined) {
    throw new ToolFailure(
      "forbidden",
      "No repository is connected. Set it in First-run setup or PUT the project setup repository endpoint.",
    );
  }
  if (requested !== undefined && requested !== repo) {
    throw new ToolFailure(
      "forbidden",
      "The repository is not the project's configured repository.",
    );
  }
  return repo;
}

export function assertProjectBase(project: ProjectRow, base: string): void {
  if (base !== (projectSettings(project).baseBranch ?? "main")) {
    throw new ToolFailure("forbidden", "The base branch does not match the project configuration.");
  }
}

export function safeHostError(error: unknown): ToolFailure {
  const raw: unknown =
    error !== null && typeof error === "object" && "error" in error ? error.error : undefined;
  const known = ToolError.safeParse(raw);
  if (known.success) {
    const { code, message, retryable } = known.data;
    return new ToolFailure(code, redactSecrets(message).text.slice(0, 500), retryable);
  }
  return new ToolFailure(
    "upstream",
    "The repository or messaging adapter did not return a verified result.",
  );
}

export async function hostCall<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    throw safeHostError(error);
  }
}

export function maskValue(value: string): string;
export function maskValue(value: unknown): unknown;
export function maskValue(value: unknown): unknown {
  if (typeof value === "string") return redactSecrets(value).text;
  if (Array.isArray(value)) return value.map(maskValue);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, value]) => [key, maskValue(value)]));
  }
  return value;
}

export function effectKey(scope: string, ...parts: string[]): string {
  return `${scope}:${createHash("sha256").update(canonicalJson(parts)).digest("hex")}`;
}

export function effectClaim(
  board: Board,
  key: string,
  details: unknown,
  repository?: Parameters<Board["claimExternal"]>[2],
) {
  const hash = createHash("sha256").update(canonicalJson(details)).digest("hex");
  const result = board.claimExternal(key, hash, repository);
  if (result.fresh) return null;
  if (result.inputHash !== hash)
    throw new ToolFailure("conflict", "The operation was already requested with different data.");
  if (result.result === null) {
    throw new ToolFailure(
      "conflict",
      "The outside effect may already have happened. Reconcile it before issuing another operation.",
    );
  }
  return result.result;
}

export function boundaryResult(
  board: Board,
  project: ProjectRow,
  text: string,
  kind: OutboundKind,
) {
  return checkBoundary(text, kind, boundaryConfig(project, board.listActors("human")));
}

function allowedPattern(pattern: string): boolean {
  return (
    pattern !== "" &&
    !path.posix.isAbsolute(pattern) &&
    !path.win32.isAbsolute(pattern) &&
    !pattern.split(/[\\/]/u).some((part) => part === "..") &&
    !pattern.includes("\0")
  );
}

export function allowedFile(file: string, patterns: readonly string[]): boolean {
  return (
    allowedPattern(file) &&
    patterns.some((pattern) => allowedPattern(pattern) && path.posix.matchesGlob(file, pattern))
  );
}

export function issuePaths(issue: IssueRow): string[] | undefined {
  const typed = IssueSpec.safeParse(issue.spec);
  return typed.success ? typed.data.allowedPaths : undefined;
}

export function updateLinkedIssue(
  board: Board,
  issue: IssueRow,
  link: Omit<IssuePullRow, "statusBasis">,
  previous: IssuePullRow | undefined,
  firstBasis: string | undefined,
  meta: ChangeMeta & { projectId: string },
  useFirstBasis = false,
): void {
  // Previously linked rows with no recorded basis cannot prove that a
  // person has not changed their status. Preserve them rather than guessing.
  const expected =
    useFirstBasis || previous === undefined ? firstBasis : (previous.statusBasis ?? undefined);
  if (expected === undefined) return;
  if (previous === undefined) board.setPullStatusBasis(issue.id, link.repo, link.pr, expected);
  if (previous?.state === link.state && previous.relation === link.relation) return;
  if (board.issueStatusRevision(issue) !== expected) return;

  const current = board.getStatus(issue.projectId, issue.statusId)?.type;
  if (current === "completed" || current === "canceled") return;
  const next =
    link.state === "merged" && link.relation === "closes"
      ? "completed"
      : link.state === "open"
        ? "review"
        : undefined;
  const id =
    next === undefined
      ? undefined
      : board.statusOfType(issue.projectId, next, issue.teamId ?? undefined)?.id;
  if (id === undefined || id === issue.statusId) return;
  const changed = board.updateIssue(issue.id, { statusId: id }, meta);
  board.setPullStatusBasis(issue.id, link.repo, link.pr, board.issueStatusRevision(changed));
}
