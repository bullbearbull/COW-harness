import type { MergeMethod } from "@cow-harness/protocol";

export interface PullRequestOpened {
  number: number;
  url: string;
  headSha: string;
  /** Present only when the host confirmed draft status, including non-draft. */
  draft?: boolean;
}

export interface BranchComparison {
  baseSha: string;
  headSha: string;
  mergeBaseSha: string;
  aheadBy: number;
  behindBy: number;
  commits: { sha: string; message: string }[];
  commitsTruncated: boolean;
  files: {
    path: string;
    status: "added" | "removed" | "modified" | "renamed" | "copied" | "changed";
    previousPath?: string;
  }[];
  filesTruncated: boolean;
}

export interface PullRequestFile {
  path: string;
  previousPath?: string;
  status: "added" | "modified" | "removed" | "renamed";
  additions: number;
  deletions: number;
  /** Null for binary files or when a patch was unavailable. */
  patch: string | null;
  patchTruncated: boolean;
}

export interface PullRequestDiff {
  headSha: string;
  baseSha: string;
  files: PullRequestFile[];
  /** At least one file or patch was omitted or shortened by our limits. */
  truncated: boolean;
}

export interface PullRequestIdentity {
  number: number;
  url: string;
  state: "open" | "closed" | "merged";
  headRef: string;
  /** Canonical owner/name; null when the head repository cannot be resolved. */
  headRepo: string | null;
  baseRef: string;
  headSha: string;
}

export interface PullRequestStatus extends PullRequestIdentity {
  mergeable: boolean | null;
  /** Omitted when all review evidence was read. A true entry means that source is incomplete. */
  partial?: {
    checkRuns: boolean;
    combinedStatuses: boolean;
    reviews: boolean;
    reviewComments: boolean;
  };
  checks: { name: string; status: string; conclusion: string | null }[];
  reviews: {
    author: string;
    authorIsBot: boolean;
    state: string;
    submittedAt: string | null;
    body: string;
  }[];
  reviewComments: {
    author: string;
    authorIsBot: boolean;
    path: string;
    line: number | null;
    body: string;
  }[];
}

export interface PullRequestMergeResult {
  mergeSha: string;
  /** Original merged head proven by immutable evidence, never the live PR head. */
  mergedHeadSha: string | null;
}

export interface RepositoryIdentity {
  host: string;
  name: string;
}

export type BranchProtectionStatus =
  | {
      status: "protected" | "unprotected";
      branch: string;
      /** Null means existing read permissions cannot attest that particular rule. */
      pullRequestRequired: boolean | null;
      forcePushBlocked: boolean | null;
      /** Positive evidence only; missing lists cannot disprove bypass exceptions. */
      bypassVisibility: "exceptions_visible" | "unknown";
    }
  | {
      status: "unknown";
      reason:
        | "access_unavailable"
        | "host_unavailable"
        | "unsupported"
        | "incomplete"
        | "default_branch_changed";
    };

export interface RepoHost {
  /** Whether this host can be asked to open a draft pull request. */
  readonly supportsDraftPullRequests?: true;
  defaultBranchProtection?(repo: string): Promise<BranchProtectionStatus>;
  /** The hosting service behind branch queries, not an address selected by an agent. */
  repositoryIdentity?(repo: string): RepositoryIdentity | undefined;
  /** Omit for a host whose repository names use exact comparison. */
  sameRepositoryName?(expected: string, observed: string): boolean;
  openPullRequest(input: {
    repo: string;
    head: string;
    base: string;
    title: string;
    body: string;
    draft?: true;
  }): Promise<PullRequestOpened>;
  /** Find only an exact, uniquely matching open pull after a lost create response. */
  findOpenPullRequest?(
    input: Parameters<RepoHost["openPullRequest"]>[0],
  ): Promise<PullRequestOpened | null>;
  pullRequestHead(repo: string, pr: number): Promise<string>;
  /** Read immutable merge evidence without merging or writing. */
  pullRequestMergeResult(repo: string, pr: number): Promise<PullRequestMergeResult | null>;
  mergePullRequest(input: {
    repo: string;
    pr: number;
    headSha: string;
    method: MergeMethod;
  }): Promise<{ sha: string }>;
  branchHead(repo: string, branch: string): Promise<string | null>;
  deleteBranch(input: { repo: string; branch: string; sha: string }): Promise<void>;
  compareBranches(repo: string, base: string, head: string): Promise<BranchComparison>;
  /** Read only the scoped pull identity and state, without checks, reviews or merge work. */
  pullRequestIdentity(repo: string, pr: number): Promise<PullRequestIdentity>;
  pullRequestStatus(repo: string, pr: number): Promise<PullRequestStatus>;
  pullRequestDiff(repo: string, pr: number): Promise<PullRequestDiff>;
}
