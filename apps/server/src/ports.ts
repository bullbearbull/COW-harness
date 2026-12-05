import type { Effort, RoleId } from "@cow-harness/protocol";
import type { RepoHost } from "../../../packages/repo-host/src/types.js";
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
  /** Internal equality evidence for the directive that is actually executed. */
  fingerprint?: string;
  /** The board reservation already persisted the immutable initial activity. */
  initialPromptRecorded?: boolean;
  /** null for a session that does not write to a branch (02 P2). */
  branch: string | null;
  baseRef: string;
  resumeFrom?: string;
  unpushedRefs?: string[];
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
  /** Start evidence is durable before this in-process gateway touches a workspace. */
  durableStartEvents?: true;
  /** Only the in-process borrowed read runtime may record this restart proof. */
  ephemeralReadRuntime?: true;
  /** Synchronous deployment capability check before reserving a new session. */
  requireStart?(writes: boolean): void;
  /** Omitted by adapters that are ready for their whole lifetime. */
  isReady?(): boolean;
  onReady?(listener: () => void): () => void;
  start(request: WorkerStart): Promise<void>;
  prompt(
    sessionId: string,
    text: string,
    options?: { requireRuntime?: boolean; fingerprint?: string; attemptId?: string },
  ): Promise<void>;
  cancel?(sessionId: string, reason: string): Promise<void>;
  checks?(input: {
    repo: string;
    ref: string;
    profile: string;
  }): Promise<{ checks: { exitCode: number; outputTail: string }[] }>;
}

export type {
  PullRequestDiff,
  PullRequestOpened,
  RepoHost,
} from "../../../packages/repo-host/src/types.js";
export type PullRequestReviewStatus = Pick<
  import("../../../packages/repo-host/src/types.js").PullRequestStatus,
  "headSha" | "state" | "mergeable" | "checks"
>;

/** Sends a `message.external` action (03 §4). Optional: without it such cards cannot run. */
export interface ExternalMessenger {
  send(input: { channel: string; to: string[]; body: string; actionId: string }): Promise<void>;
}

/** Stand-ins until the Worker runner and the repository host are connected. */
export const unconnectedWorkers: WorkerGateway = {
  isReady: () => false,
  start: () => Promise.reject(new WorkerStartRejected()),
  prompt: () => Promise.reject(new WorkerPromptRejected()),
};

export const unconnectedRepo: RepoHost = {
  openPullRequest: () => Promise.reject(notConnected("The repository host is")),
  pullRequestHead: () => Promise.reject(notConnected("The repository host is")),
  pullRequestMergeResult: () => Promise.reject(notConnected("The repository host is")),
  pullRequestDiff: () => Promise.reject(notConnected("The repository host is")),
  pullRequestIdentity: () => Promise.reject(notConnected("The repository host is")),
  pullRequestStatus: () => Promise.reject(notConnected("The repository host is")),
  mergePullRequest: () => Promise.reject(notConnected("The repository host is")),
  branchHead: () => Promise.reject(notConnected("The repository host is")),
  deleteBranch: () => Promise.reject(notConnected("The repository host is")),
  compareBranches: () => Promise.reject(notConnected("The repository host is")),
};

function notConnected(what: string): ToolFailure {
  return new ToolFailure("upstream", `${what} not connected to this engine yet.`);
}
