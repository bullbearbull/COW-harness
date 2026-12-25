import type { RepositoryIdentity } from "../../../../packages/repo-host/src/types.js";
import type { ProjectRow } from "../board.js";
import { ToolFailure } from "../tools/errors.js";
import type { WorkerWorkspace } from "./workspace.js";

export class PreservationLimit extends ToolFailure {
  constructor() {
    super(
      "limit",
      "Preservation limit exceeded. Operator review required; the worktree and branch remain locked.",
    );
  }
}

export type TerminalOutcome = "done" | "error" | "canceled";

export interface PreparationRecovery {
  generation?: string;
  /** Legacy events cannot use a bare absence response as ownership evidence. */
  requirePositiveEvidence?: boolean;
  recordGeneration(generation: string): void;
}

export interface FinalizationWorkspace extends WorkerWorkspace {
  /**
   * Inspect the exact session's worktree. Null is authoritative absence:
   * an unsettled preparation that can still materialize the workspace, or
   * an unavailable/ambiguous inspection, must reject rather than report null.
   */
  inspect(
    sessionId: string,
    attestIndex?: boolean,
  ): Promise<{ branch: string | null; head: string; dirtyPaths: string[] } | null>;
  budgetCancelCheck?(
    sessionId: string,
    generation: string,
  ): Promise<{ head: string; dirty: boolean }>;
  budgetCancelBundle?(sessionId: string, generation: string, head: string): Promise<Uint8Array>;
  /** An authenticated generation-aware check; status/404 alone is not proof. */
  preparationAbsent?(sessionId: string): Promise<boolean>;
  /** Read-only positive evidence; never retire work on a newly trusted Runner. */
  verifyHandoffSeal?(sessionId: string, generation: string): Promise<boolean>;
  /** Retire this preparation scope, without canceling a completed preparation. */
  recoverInterruptedPreparation?(
    sessionId: string,
    recovery: PreparationRecovery,
  ): Promise<boolean>;
  /** Process identity is checked independently of the delivery of stop signals. */
  running(sessionId: string): Promise<number>;
  discard(sessionId: string): Promise<string[]>;
  /** One self-contained Git bundle of the checked branch, not a repository directory. */
  bundle(sessionId: string, branch: string): Promise<Uint8Array>;
  /** Recreate removes the old repo/worktree and all rejected objects before import. */
  restore(
    input: {
      sessionId: string;
      issueId: string;
      branch: string;
      head: string;
      recreate: boolean;
      seed: Uint8Array;
    },
    beforeMutation?: () => void,
  ): Promise<void>;
}

export interface CommitScan {
  sha: string;
  message: string;
  raw: string;
  oversizedPath?: string;
  invalidPathEncoding?: true;
  descendsFromBase: boolean;
  files: { path: string; contents: string[] }[];
}

export interface Quarantine {
  commits(): Promise<string[]>;
  scan(sha: string): Promise<CommitScan>;
  files(from: string, to: string): Promise<string[]>;
  validatePush(project: ProjectRow, repository: RepositoryIdentity | undefined): void;
  /** Publish only the checked SHA and only as a fast-forward from exactly the observed remote. */
  push(
    project: ProjectRow,
    branch: string,
    sha: string,
    expected: string | null,
    repository: RepositoryIdentity | undefined,
  ): Promise<void>;
  /** Bundle reachable checked objects into an engine-only durable ref. */
  keep(ref: string, sha: string, createOnly?: boolean): Promise<void>;
  close(): Promise<void>;
}

export interface FinalizationGit {
  inspect(input: {
    projectId: string;
    sessionId: string;
    branch: string;
    from: string;
    head: string;
    bundle: Uint8Array;
  }): Promise<Quarantine>;
  inspectTemporary?(
    input: Parameters<FinalizationGit["inspect"]>[0],
  ): Promise<Pick<Quarantine, "commits" | "scan" | "close" | "keep">>;
  retained(
    projectId: string,
    ref: string,
    options?: { requireVault?: boolean },
  ): Promise<string | null>;
  seed(projectId: string, ref: string, sha: string): Promise<Uint8Array>;
  drop(projectId: string, ref: string): Promise<void>;
  /** Compare and delete one local ref atomically; never delete a moved ref. */
  dropExpected?(projectId: string, ref: string, sha: string): Promise<void>;
  /** Delete the exact local ref and leave a Git-side receipt in the same transaction. */
  dropExpectedWithReceipt?(
    projectId: string,
    ref: string,
    sha: string,
    receipt: string,
    verifyOnly: boolean,
  ): Promise<void>;
  /** Release the Git receipt only after durable server acknowledgment. */
  clearDeletionReceipt?(projectId: string, receipt: string, sha: string): Promise<void>;
  isAncestor(projectId: string, ancestor: string, descendant: string): Promise<boolean>;
  retainCheckpoint(projectId: string, source: string, target: string, sha: string): Promise<void>;
  purge?(sessionId: string): Promise<void>;
}

export type PublicationRefusal =
  | "repository_mismatch"
  | "push_outcome_unknown"
  | "checkpoint_missing";

export function publicationRefusalMessage(reason: PublicationRefusal): string {
  switch (reason) {
    case "repository_mismatch":
      return "Publication refused: the push URL does not match the repository host.";
    case "push_outcome_unknown":
      return "Publication was not confirmed; the push was not sent again.";
    case "checkpoint_missing":
      return "Publication refused: a required Git checkpoint is missing or changed.";
  }
}

export interface FinishResult {
  /** Internal release evidence, never part of the published Worker result. */
  verifiedRunnerPreparingSeq?: number;
  branch: string;
  headSha: string | null;
  filesChanged: string[];
  rejected?: boolean;
  verificationRejected?: true;
  correctionFailed?: true;
  remoteConflict?: boolean;
  publicationRefused?: PublicationRefusal;
  unpushedRef?: string;
}

export interface FinishControl {
  /** Time limit of the coordinating Worker, including any correction turns. */
  signal?: AbortSignal;
  /** The coordinating Worker releases the branch in its terminal transaction. */
  deferRelease?: boolean;
  /** An explicit failed model result may keep checked work, but not publish it. */
  retainOnly?: boolean;
  /** The bounded prepare never completed and its owned artifacts were confirmed discarded. */
  preparationDiscarded?: boolean;
  /** A durable stage confirms the runner was never asked to create a workspace. */
  preparationNotStarted?: boolean;
  repair?(instruction: string): Promise<void> | Promise<"retain_only" | undefined>;
  unpushedRefs?: string[];
}

/** Distinguishes unconfirmed tool cleanup from a failed correction model response. */
export class CheckpointMissing extends ToolFailure {
  constructor() {
    super("conflict", publicationRefusalMessage("checkpoint_missing"));
  }
}

export class RepairCleanupFailure extends ToolFailure {
  constructor() {
    super("timeout", "Could not verify that Worker correction tools stopped.");
  }
}

/** The host and configured push URL cannot be proven to identify the same repository. */
export class RepositoryIdentityMismatch extends ToolFailure {
  constructor() {
    super("forbidden", "Publication refused: the push URL does not match the repository host.");
  }
}
