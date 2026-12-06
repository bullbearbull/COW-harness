import { GitSha, type GuardedAction } from "@cow-harness/protocol";
import type { PullRequestReviewStatus, RepoHost } from "./ports.js";

export type MergeAction = Extract<GuardedAction, { type: "pr.merge" }>;

export const MERGE_OUTCOME_UNKNOWN = "merge_outcome_unknown";
export const RECONCILIATION_REQUIRED =
  "The previous merge outcome is still unknown. It requires confirmation before another review. Reconcile it before retrying.";

export function replacementReviewPending(execution: Record<string, unknown> | null): boolean {
  const detail = execution?.detail;
  return (
    execution?.outcome === "no_effect" &&
    typeof detail === "object" &&
    detail !== null &&
    "reason" in detail &&
    detail.reason === "replacement_review_pending"
  );
}

export function mergeNeedsReconciliation(
  execution: Record<string, unknown> | null,
  unfinishedEffect: boolean,
): boolean {
  if (unfinishedEffect) return true;
  if (execution?.ok !== false || execution.outcome === "no_effect") return false;
  if (execution.outcome === "result_unknown") return true;
  const { detail } = execution;
  if (typeof detail !== "object" || detail === null) return false;
  if ("reason" in detail) return detail.reason === MERGE_OUTCOME_UNKNOWN;

  // Older cards retained an error but did not distinguish confirmed refusals
  // from a lost merge response. In those cases require proof before acting again.
  return (
    "code" in detail &&
    (detail.code === "conflict" || detail.code === "timeout" || detail.code === "upstream")
  );
}

type ObservedMerge =
  | { kind: "same_revision"; mergeSha: string; mergedHeadSha: string }
  | { kind: "different_revision" | "unverified_revision" | "unobserved" };

export async function observedMerge(repo: RepoHost, action: MergeAction): Promise<ObservedMerge> {
  const result = await repo.pullRequestMergeResult(action.repo, action.pr).catch(() => null);
  if (result === null) return { kind: "unobserved" };
  const merge = GitSha.safeParse(result.mergeSha);
  const head = GitSha.safeParse(result.mergedHeadSha);
  if (!merge.success || !head.success) return { kind: "unverified_revision" };
  if (head.data !== action.headSha) return { kind: "different_revision" };
  return { kind: "same_revision", mergeSha: merge.data, mergedHeadSha: head.data };
}

export function reviewChecks(checks: PullRequestReviewStatus["checks"]) {
  return checks.map((check) => ({
    name: check.name,
    state:
      check.status !== "completed" || check.conclusion === null
        ? ("pending" as const)
        : ["success", "neutral", "skipped"].includes(check.conclusion)
          ? ("passed" as const)
          : ("failed" as const),
  }));
}

export async function replacementReview(
  repo: RepoHost,
  action: MergeAction,
  decisionId: string,
  observedHead: string,
): Promise<{ headSha: string; text: string }> {
  const [diffResult, statusResult] = await Promise.allSettled([
    repo.pullRequestDiff(action.repo, action.pr),
    repo.pullRequestStatus(action.repo, action.pr),
  ]);
  const diff = diffResult.status === "fulfilled" ? diffResult.value : undefined;
  const status = statusResult.status === "fulfilled" ? statusResult.value : undefined;
  const commonHead =
    diff !== undefined && diff.headSha === status?.headSha
      ? GitSha.safeParse(diff.headSha).data
      : undefined;
  const head = commonHead ?? observedHead;
  let changes = "Diff preview is unavailable for this revision.";
  if (diff?.headSha === head) {
    const counts = diff.files.reduce(
      (sum, file) => ({
        additions: sum.additions + file.additions,
        deletions: sum.deletions + file.deletions,
      }),
      { additions: 0, deletions: 0 },
    );
    const files = `${diff.files.length} ${diff.files.length === 1 ? "file" : "files"}`;
    changes = `Diff preview: ${files}, +${counts.additions}/-${counts.deletions}${diff.truncated ? " (truncated)" : ""}.`;
  }
  let checks = "Check results are unavailable for this revision.";
  const evidence: string[] = [];
  if (status?.headSha === head) {
    const counts = { passed: 0, failed: 0, pending: 0 };
    for (const { state } of reviewChecks(status.checks)) counts[state]++;
    const checkCounts = `${counts.passed} passed, ${counts.failed} failed, ${counts.pending} pending`;
    checks =
      status.partial?.checkRuns || status.partial?.combinedStatuses
        ? `Checks (partial): observed ${checkCounts}.`
        : status.checks.length === 0
          ? "Checks: none reported."
          : `Checks: ${checkCounts}.`;
    if (status.partial?.reviews || status.partial?.reviewComments) {
      evidence.push(
        `Review evidence is partial: ${status.reviews.length} reviews and ${status.reviewComments.length} review comments read.`,
      );
    }
  }
  // Use bounded counts and validated identifiers, not untrusted patch or check text.
  const text = [
    `Merge decision ${decisionId} was closed because the pull request head changed.`,
    `Current observed head: ${head}.`,
    changes,
    checks,
    ...evidence,
    "Review this revision and ask the owner to confirm a new merge decision. The previous approval does not apply.",
  ].join("\n");
  return { headSha: head, text };
}
