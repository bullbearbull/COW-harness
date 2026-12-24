import { checkpointAlias, MAX_CHECKPOINTS } from "../../../runner/src/bundles.js";
import type { RunnerClient } from "../../../runner/src/client.js";
import { RunnerError, RunnerRouteUnsupported } from "../../../runner/src/errors.js";
import type { SessionGeneration } from "../../../runner/src/generation.js";
import type { WorkspaceStatus } from "../../../runner/src/workspaces.js";
import type { Board } from "../board.js";
import type { RepoHost } from "../ports.js";
import { hostCall, projectRepo } from "../repositories/tools.js";
import { projectSettings } from "../settings.js";
import { ToolFailure } from "../tools/errors.js";
import type { EngineGit } from "./engine-git.js";
import {
  type FinalizationWorkspace,
  type PreparationRecovery,
  PreservationLimit,
} from "./finalization-ports.js";
import { CHECKPOINT_SELECTION, isCheckpointTool, type WorkerToolName } from "./tools.js";
import type { WorkerWorkspace, WorkspacePrepare } from "./workspace.js";

type Source = (
  repository: string,
) => Omit<Parameters<EngineGit["checkoutSeed"]>[0], "head" | "branch">;
type Client = Pick<
  RunnerClient,
  | "importCheckpoint"
  | "inspectWorkspaceCheckpoint"
  | "applyWorkspaceCheckpoint"
  | "prepareBundle"
  | "status"
  | "cancelPreparation"
  | "inspectInterruptedPreparation"
  | "sealInterruptedPreparation"
  | "verifyPreparationSeal"
  | "preparationStatus"
  | "terminationStatus"
  | "discard"
  | "exportBundle"
  | "stopAll"
  | "call"
>;
type Attempt = { sent: boolean; pending: boolean; refused: boolean; confirmed: boolean };
const unknown = () =>
  new ToolFailure(
    "conflict",
    "The runner did not verify the exact Worker workspace or process state.",
  );
const notReady = () => new ToolFailure("forbidden", "A verified writable runner is not available.");

async function checked<T>(invoke: () => Promise<T>): Promise<T> {
  try {
    return await invoke();
  } catch (error) {
    if (error instanceof ToolFailure) throw error;
    if (error instanceof RunnerError) {
      const { code, retryable } = error.error;
      throw new ToolFailure(
        // Keep runner-only diagnostics out of the public tool protocol.
        code === "absence_unverified"
          ? "conflict"
          : code === "cleanup_failed"
            ? "upstream"
            : code === "bundle_init_required"
              ? "forbidden"
              : code,
        "The runner could not confirm the scoped workspace operation.",
        retryable,
      );
    }
    throw new ToolFailure("upstream", "The runner workspace operation could not be verified.");
  }
}

export class RunnerWriteWorkspace implements FinalizationWorkspace {
  readonly #attempts = new Map<string, Attempt>();
  readonly preparationOwner?: () => string | undefined;

  constructor(
    private readonly deps: {
      board: Board;
      client: Client;
      read: WorkerWorkspace;
      repo: RepoHost;
      git: Pick<EngineGit, "checkoutSeed" | "retained" | "seed">;
      source: Source;
      admit: () => boolean;
      preparationOwner?: () => string | undefined;
    },
  ) {
    if (deps.preparationOwner !== undefined) this.preparationOwner = deps.preparationOwner;
  }

  #load(sessionId: string) {
    const { board } = this.deps;
    const session = board.getSession(sessionId);
    const issue = session && board.getIssue(session.issueId);
    const project = issue && board.getProject(issue.projectId);
    if (!session || !issue || !project) throw unknown();
    return { session, issue, project };
  }

  #scope(status: WorkspaceStatus, issueId: string, sessionId: string): SessionGeneration {
    if (status.sessionId !== sessionId || !status.generation) throw unknown();
    return { issueId, sessionId, generation: status.generation };
  }

  async #status(
    issueId: string,
    includeIgnored = false,
    attestIndex?: boolean,
  ): Promise<WorkspaceStatus | null> {
    return checked(async () => {
      try {
        return attestIndex === undefined
          ? await this.deps.client.status(issueId, includeIgnored)
          : await this.deps.client.status(issueId, includeIgnored, attestIndex);
      } catch (error) {
        if (error instanceof RunnerError && error.error.code === "not_found") return null;
        throw error;
      }
    });
  }

  async #owned(sessionId: string) {
    const { issue, session } = this.#load(sessionId);
    if (!session.writes || session.branch === null || issue.branch !== session.branch)
      throw unknown();
    const status = await this.#status(issue.id);
    if (
      !status ||
      status.worktreeMissing ||
      status.prepareComplete !== true ||
      status.branch !== session.branch
    )
      throw unknown();
    return { session, status, scope: this.#scope(status, issue.id, sessionId) };
  }

  async prepare(input: WorkspacePrepare, signal: AbortSignal) {
    if (input.branch === null) return this.deps.read.prepare(input, signal);
    for (const id of this.#attempts.keys()) {
      // Finalized sessions have a durable disposition, so their live attempt
      // evidence is no longer needed. Never evict unresolved attempts.
      if (this.deps.board.getSession(id)?.finalizedAt != null) this.#attempts.delete(id);
    }
    const { session, issue, project } = this.#load(input.sessionId);
    const { client, repo, git, source } = this.deps;
    const settings = projectSettings(project);
    if (
      !session.writes ||
      session.issueId !== input.issueId ||
      issue.branch !== input.branch ||
      session.branch !== input.branch ||
      (settings.baseBranch ?? "main") !== input.baseRef
    )
      throw unknown();
    const attempt: Attempt = { sent: false, pending: true, refused: false, confirmed: false };
    this.#attempts.set(input.sessionId, attempt);
    try {
      if (!this.deps.admit()) throw notReady();
      const repository = projectRepo(project);
      const branch = input.resumeFrom === undefined ? input.baseRef : input.branch;
      const head =
        input.resumeFrom ?? (await hostCall(() => repo.branchHead(repository, input.baseRef)));
      if (head === null)
        throw new ToolFailure("not_found", "The project base branch does not exist.");
      if (session.publicationAnchor && session.publicationAnchor.base !== head) throw unknown();
      const references = this.deps.board.listWorkerCheckpoints(issue);
      const requestedRefs = input.unpushedRefs ?? [];
      if (requestedRefs.length > MAX_CHECKPOINTS)
        throw new ToolFailure("limit", "Too many retained checkpoints for one Worker.");
      for (const ref of requestedRefs) {
        const recorded = references.find((entry) => entry.ref === ref);
        if (recorded === undefined || (await git.retained(project.id, ref)) !== recorded.sha)
          throw unknown();
      }
      const seed = await git.checkoutSeed({ branch, head, ...source(repository) });
      signal.throwIfAborted();
      if (!this.deps.admit()) throw notReady();
      attempt.sent = true;
      const prepared = await checked(async () => {
        try {
          return await client.prepareBundle(
            { issueId: issue.id, sessionId: session.id, branch: input.branch ?? "", head },
            seed,
          );
        } catch (error) {
          attempt.refused =
            error instanceof RunnerError &&
            ["conflict", "forbidden", "limit", "invalid_input", "bundle_init_required"].includes(
              error.error.code,
            );
          throw error;
        }
      });
      signal.throwIfAborted();
      const owned = await this.#owned(session.id);
      if (
        head !== prepared.head ||
        owned.scope.generation !== prepared.generation ||
        !owned.status.clean
      )
        throw unknown();
      attempt.confirmed = true;
      for (const [slot, reference] of requestedRefs.entries()) {
        const checkedRef = this.deps.board
          .listWorkerCheckpoints(issue)
          .find((entry) => entry.ref === reference);
        if (
          checkedRef === undefined ||
          (await git.retained(project.id, reference)) !== checkedRef.sha
        )
          throw unknown();
        const alias = checkpointAlias(session.id, slot);
        const bundle = await git.seed(project.id, reference, checkedRef.sha, alias);
        signal.throwIfAborted();
        // Record before crossing the runner boundary: an alias can exist
        // even when the HTTP acknowledgment never reaches this process.
        this.deps.board.recordRunnerCheckpointAlias(
          issue,
          session.id,
          reference,
          alias,
          checkedRef.sha,
          "authorized",
        );
        await checked(() =>
          client.importCheckpoint(
            { ...owned.scope, head: checkedRef.sha, reference: alias, slot },
            bundle,
          ),
        );
        this.deps.board.recordRunnerCheckpointAlias(
          issue,
          session.id,
          reference,
          alias,
          checkedRef.sha,
          "verified",
        );
      }
      signal.throwIfAborted();
      return { head, runnerGeneration: owned.scope.generation };
    } finally {
      attempt.pending = false;
    }
  }

  async discardPreparation(sessionId: string, beforeMutation?: () => void) {
    const { issue, session } = this.#load(sessionId);
    if (!session.writes) return this.deps.read.discardPreparation(sessionId);
    const local = this.#attempts.get(sessionId);
    if (local?.pending) throw unknown();
    if (local?.sent === false) {
      this.#attempts.delete(sessionId);
      return;
    }
    const { client } = this.deps;
    const current = await this.#status(issue.id);
    if (current === null || current.sessionId !== sessionId) {
      // Do not turn a lost prepare response into a confirmed absence.
      if (local?.sent && !local.refused && !local.confirmed) throw unknown();
      if (
        (await checked(() => client.preparationStatus({ issueId: issue.id, sessionId }))).state !==
          "absent" ||
        (await this.running(sessionId)) !== 0
      )
        throw unknown();
      this.#attempts.delete(sessionId);
      return;
    }
    const scope = this.#scope(current, issue.id, sessionId);
    beforeMutation?.();
    await checked(() => client.stopAll(sessionId, issue.id, scope.generation));
    beforeMutation?.();
    await checked(() => client.cancelPreparation(scope));
    if (
      (await checked(() => client.preparationStatus(scope))).state !== "absent" ||
      (await this.running(sessionId)) !== 0
    )
      throw unknown();
    this.#attempts.delete(sessionId);
  }

  async #checkpoint(
    sessionId: string,
    tool: "inspect_checkpoint" | "apply_checkpoint",
    input: unknown,
  ) {
    const parsed = CHECKPOINT_SELECTION.safeParse(input);
    if (!parsed.success)
      throw new ToolFailure("invalid_input", "An exact checkpoint alias is required.");
    const { session, issue, project } = this.#load(sessionId);
    if (!session.writes || session.branch === null) throw notReady();
    const branch = session.branch;
    const base = session.publicationAnchor?.base;
    if (base === undefined) throw unknown();

    const { board, git, client } = this.deps;
    return board.withWorkspacePreparation(issue.id, async () => {
      const find = () =>
        board
          .listVerifiedRunnerCheckpoints(sessionId)
          .find(({ alias }) => alias === parsed.data.alias);
      const approved = find();
      if (!approved)
        throw new ToolFailure(
          "forbidden",
          "The checkpoint alias is not approved for this session.",
        );
      const { scope } = await this.#owned(sessionId);
      if ((await git.retained(project.id, approved.source)) !== approved.sha) throw unknown();
      const current = find();
      if (
        !current ||
        current.source !== approved.source ||
        current.sha !== approved.sha ||
        current.slot !== approved.slot
      )
        throw unknown();

      const target = {
        ...scope,
        branch,
        base,
        head: approved.sha,
        slot: approved.slot,
        reference: approved.alias,
      };
      if (tool === "inspect_checkpoint") {
        const result = await checked(() => client.inspectWorkspaceCheckpoint(target));
        if (result.base !== base || result.head !== approved.sha) throw unknown();
        return result;
      }
      const result = await checked(() => client.applyWorkspaceCheckpoint(target));
      if (result.head !== approved.sha) throw unknown();
      return result;
    });
  }

  async call(sessionId: string, tool: WorkerToolName, input: unknown) {
    if (isCheckpointTool(tool)) return this.#checkpoint(sessionId, tool, input);
    const { session, project } = this.#load(sessionId);
    if (!session.writes) return this.deps.read.call(sessionId, tool, input);
    const { scope } = await this.#owned(sessionId);
    const policy = projectSettings(project);
    const { result } = await checked(() =>
      this.deps.client.call({
        ...scope,
        tool,
        input,
        ...(tool !== "run_command"
          ? {}
          : {
              allow: policy.workerCommands.map((rule) => ({
                program: rule.program,
                argsPrefix: rule.argsPrefix,
              })),
            }),
      }),
    );
    return result;
  }

  async stopAll(sessionId: string) {
    const { session, issue } = this.#load(sessionId);
    if (!session.writes) return this.deps.read.stopAll(sessionId);
    const current = await this.#status(issue.id);
    if (current === null || current.sessionId !== sessionId) {
      if ((await this.running(sessionId)) !== 0) throw unknown();
      return { stopped: 0 };
    }
    const scope = this.#scope(current, issue.id, sessionId);
    return checked(() => this.deps.client.stopAll(sessionId, issue.id, scope.generation));
  }

  async inspect(sessionId: string, attestIndex = true) {
    const { session, issue } = this.#load(sessionId);
    const status = await this.#status(issue.id, true, attestIndex);
    if (status === null || status.sessionId !== sessionId) {
      const attempt = this.#attempts.get(sessionId);
      if (
        attempt?.pending ||
        (attempt?.sent && !attempt.refused && !attempt.confirmed) ||
        (status !== null && status.sessionId === undefined)
      )
        throw unknown();
      if (
        attempt?.confirmed &&
        (!(await this.preparationAbsent(sessionId)) || (await this.running(sessionId)) !== 0)
      )
        throw unknown();
      return null;
    }
    if (
      status.worktreeMissing ||
      status.prepareComplete !== true ||
      status.branch !== session.branch
    )
      throw unknown();
    return {
      branch: status.branch,
      head: status.head,
      dirtyPaths: status.changed.map(({ path }) => path),
    };
  }

  async #budgetOwned(sessionId: string, generation: string, attestIndex: boolean) {
    const { session, issue } = this.#load(sessionId);
    const status = await this.#status(issue.id, true, attestIndex);
    if (
      !session.writes ||
      !session.branch ||
      issue.branch !== session.branch ||
      this.#attempts.get(sessionId)?.pending ||
      !status ||
      status.worktreeMissing ||
      status.prepareComplete !== true ||
      status.branch !== session.branch ||
      status.sessionId !== sessionId ||
      status.generation !== generation
    )
      throw unknown();
    return { session, status, scope: this.#scope(status, issue.id, sessionId) };
  }

  async budgetCancelCheck(sessionId: string, generation: string) {
    const first = await this.#budgetOwned(sessionId, generation, false);
    if (!first.status.clean || first.status.changed.length)
      return { head: first.status.head, dirty: true };
    const result = await checked(() => this.deps.client.terminationStatus(first.scope));
    if (result.state !== "gone") throw unknown();
    const after = await this.#budgetOwned(sessionId, generation, true);
    if (first.status.head !== after.status.head) throw unknown();
    return {
      head: after.status.head,
      dirty: !after.status.clean || after.status.changed.length > 0,
    };
  }

  async budgetCancelBundle(sessionId: string, generation: string, head: string) {
    const { session, status, scope } = await this.#budgetOwned(sessionId, generation, true);
    const base = session.publicationAnchor?.base;
    if (!base || !session.branch || head !== status.head || !status.clean || status.changed.length)
      throw unknown();
    return checked(() =>
      this.deps.client.exportBundle({
        ...scope,
        branch: session.branch ?? "",
        base,
        head,
        selfContained: true,
      }),
    );
  }

  async preparationAbsent(sessionId: string) {
    const { issue, session } = this.#load(sessionId);
    if (!session.writes || this.#attempts.get(sessionId)?.pending) return false;
    const current = await this.#status(issue.id);
    const scope =
      current?.sessionId === session.id
        ? this.#scope(current, issue.id, sessionId)
        : { issueId: issue.id, sessionId };
    return (await checked(() => this.deps.client.preparationStatus(scope))).state === "absent";
  }

  async verifyHandoffSeal(sessionId: string, generation: string) {
    const { issue, session } = this.#load(sessionId);
    if (!session.writes || this.#attempts.get(sessionId)?.pending) return false;
    const scope = { issueId: issue.id, sessionId, generation };
    return (await checked(() => this.deps.client.verifyPreparationSeal(scope))).state === "sealed";
  }

  async recoverInterruptedPreparation(sessionId: string, recovery: PreparationRecovery) {
    const { issue, session } = this.#load(sessionId);
    if (!session.writes || this.#attempts.get(sessionId)?.pending) return false;
    const identity = { issueId: issue.id, sessionId };
    const { client } = this.deps;
    let generation = recovery.generation;
    if (generation === undefined || recovery.requirePositiveEvidence) {
      const state = await checked(() => client.inspectInterruptedPreparation(identity));
      if (state.state === "pending") {
        if (generation !== undefined && generation !== state.generation) return false;
        if (generation === undefined) {
          generation = state.generation;
          recovery.recordGeneration(generation);
        }
      } else if (state.state !== "absent") {
        return false;
      } else if (recovery.requirePositiveEvidence) {
        // Looking back at an absent legacy workspace cannot mint new evidence.
        const scope = generation === undefined ? identity : { ...identity, generation };
        try {
          return (await client.verifyPreparationSeal(scope)).state === "sealed";
        } catch (error) {
          if (!(error instanceof RunnerRouteUnsupported) || generation === undefined) return false;
          // Old Runner admits an absent, exact-generation call only for a saved seal.
          return (
            (await checked(() => client.sealInterruptedPreparation({ ...identity, generation })))
              .state === "sealed"
          );
        }
      }
    }
    // Reuse a previously selected exact generation without probing or
    // switching scopes. The runner atomically rejects completion or change.
    const scope = generation === undefined ? identity : { ...identity, generation };
    return (await checked(() => client.sealInterruptedPreparation(scope))).state === "sealed";
  }

  async running(sessionId: string) {
    const { session, issue } = this.#load(sessionId);
    const status = await this.#status(issue.id);
    if (status !== null && status.sessionId === undefined) throw unknown();
    const scope =
      status?.sessionId === session.id
        ? this.#scope(status, issue.id, sessionId)
        : { sessionId, issueId: issue.id };
    const result = await checked(() => this.deps.client.terminationStatus(scope));
    return result.state === "gone" ? 0 : 1;
  }

  async discard(sessionId: string) {
    const { scope } = await this.#owned(sessionId);
    const { paths } = await checked(() => this.deps.client.discard(scope.issueId, scope));
    return paths;
  }

  async bundle(sessionId: string, branch: string) {
    const { scope, session, status } = await this.#owned(sessionId);
    const base = session.publicationAnchor?.base;
    if (base === undefined || branch !== session.branch || !status.clean) throw unknown();
    return checked(async () => {
      try {
        return await this.deps.client.exportBundle({
          ...scope,
          branch,
          base,
          head: status.head,
          selfContained: true,
        });
      } catch (error) {
        if (error instanceof RunnerError && error.error.code === "limit" && !error.error.retryable)
          throw new PreservationLimit();
        throw error;
      }
    });
  }

  async restore(
    input: Parameters<FinalizationWorkspace["restore"]>[0],
    beforeMutation?: () => void,
  ) {
    const { issue, session } = this.#load(input.sessionId);
    if (
      !session.writes ||
      input.issueId !== issue.id ||
      input.branch !== session.branch ||
      input.branch !== issue.branch ||
      (await this.running(session.id)) !== 0
    )
      throw unknown();
    const current = await this.#status(issue.id);
    if (current && current.sessionId !== session.id) throw unknown();
    if (input.recreate && current !== null)
      await this.discardPreparation(session.id, beforeMutation);
    beforeMutation?.();
    const restored = await checked(() => this.deps.client.prepareBundle(input, input.seed));
    const owned = await this.#owned(session.id);
    if (
      restored.head !== input.head ||
      owned.scope.generation !== restored.generation ||
      !owned.status.clean
    )
      throw unknown();
  }
}
