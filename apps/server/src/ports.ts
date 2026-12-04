import type { Effort, MergeMethod, RoleId } from "@cow-harness/protocol";
import { ToolFailure } from "./tools/errors.js";

/**
 * What the engine core needs from Workers and the repository host. The real
 * connections (the Worker runner, GitHub) come in later issues; tests use
 * fakes. A port reports a failure by throwing `ToolFailure` with code
 * `upstream`, `timeout` or `not_found`.
 */

export interface WorkerStart {
  sessionId: string;
  issueId: string;
  workerId: string;
  /** 04 §2 `RunContext`: the role, model and effort the session runs with. */
  role: RoleId;
  model: string;
  effort: Effort;
  directive: string;
  /** null for a session that does not write to a branch (02 P2). */
  branch: string | null;
  baseRef: string;
  /**
   * For a session that does not write: the issue's paired branch, whose pushed
   * head the runner checks out detached (04 §5). Absent when the issue has none.
   */
  readBranch?: string;
}

/** The gateway explicitly confirms that it did not start the Worker. */
export class WorkerStartRejected extends ToolFailure {
  constructor() {
    super("upstream", "The Worker did not start.");
  }
}

/** Use only when the gateway knows that it did not accept the follow-up. */
export class WorkerPromptRejected extends ToolFailure {
  constructor(code: "upstream" | "conflict" = "upstream") {
    super(
      code,
      code === "conflict"
        ? "The Worker session is closed."
        : "The Worker did not accept the prompt.",
    );
  }
}

export interface WorkerGateway {
  start(request: WorkerStart): Promise<void>;
  prompt(sessionId: string, text: string): Promise<void>;
}

export interface PullRequestOpened {
  number: number;
  url: string;
  headSha: string;
}

export interface PullRequestDiff {
  headSha: string;
  baseSha: string;
  files: {
    path: string;
    previousPath?: string;
    status: "added" | "modified" | "removed" | "renamed";
    additions: number;
    deletions: number;
    patch: string | null;
    patchTruncated: boolean;
  }[];
  truncated: boolean;
}

export interface PullRequestReviewStatus {
  headSha: string;
  state: "open" | "closed" | "merged";
  mergeable: boolean | null;
  checks: { name: string; status: string; conclusion: string | null }[];
}

export interface RepoHost {
  openPullRequest(input: {
    repo: string;
    head: string;
    base: string;
    title: string;
    body: string;
  }): Promise<PullRequestOpened>;
  /** The pull request's head right now (03 §4 re-check before a merge). */
  pullRequestHead(repo: string, pr: number): Promise<string>;
  pullRequestMergeResult(
    repo: string,
    pr: number,
  ): Promise<{ mergeSha: string; mergedHeadSha: string | null } | null>;
  pullRequestDiff(repo: string, pr: number): Promise<PullRequestDiff>;
  pullRequestStatus(repo: string, pr: number): Promise<PullRequestReviewStatus>;
  mergePullRequest(input: {
    repo: string;
    pr: number;
    headSha: string;
    method: MergeMethod;
  }): Promise<{ sha: string }>;
  /** The branch's head right now, or null when the branch does not exist. */
  branchHead(repo: string, branch: string): Promise<string | null>;
  /**
   * Deletes the branch only while its head is still `sha`, the head the person
   * approved (02 P1). The comparison and the delete must be one step on the
   * host: a separate read followed by a plain delete could remove commits
   * pushed in between. When the head differs the call fails with `ToolFailure`
   * code `conflict` and deletes nothing.
   */
  deleteBranch(input: { repo: string; branch: string; sha: string }): Promise<void>;
}

/** Sends a `message.external` action (03 §4). Optional: without it such cards cannot run. */
export interface ExternalMessenger {
  send(input: { channel: string; to: string[]; body: string }): Promise<void>;
}

/** Stand-ins until the Worker runner and the repository host are connected. */
export const unconnectedWorkers: WorkerGateway = {
  start: () => Promise.reject(new WorkerStartRejected()),
  prompt: () => Promise.reject(new WorkerPromptRejected()),
};

export const unconnectedRepo: RepoHost = {
  openPullRequest: () => Promise.reject(notConnected("The repository host is")),
  pullRequestHead: () => Promise.reject(notConnected("The repository host is")),
  pullRequestMergeResult: () => Promise.reject(notConnected("The repository host is")),
  pullRequestDiff: () => Promise.reject(notConnected("The repository host is")),
  pullRequestStatus: () => Promise.reject(notConnected("The repository host is")),
  mergePullRequest: () => Promise.reject(notConnected("The repository host is")),
  branchHead: () => Promise.reject(notConnected("The repository host is")),
  deleteBranch: () => Promise.reject(notConnected("The repository host is")),
};

function notConnected(what: string): ToolFailure {
  return new ToolFailure("upstream", `${what} not connected to this engine yet.`);
}
