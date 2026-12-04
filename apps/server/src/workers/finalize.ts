import { setTimeout as delay } from "node:timers/promises";
import { checkSecrets, redactSecrets } from "@cow-harness/policy";
import { Activity } from "@cow-harness/protocol";
import { z } from "zod";
import type { Board, FinishRow, IssueRow, ProjectRow, SessionRow } from "../board.js";
import type { EventLog } from "../events/log.js";
import type { IdGenerator } from "../ids.js";
import type { Messages } from "../messages.js";
import type { RepoHost } from "../ports.js";
import {
  allowedFile,
  boundaryResult,
  hostCall,
  issuePaths,
  projectRepo,
} from "../repositories/tools.js";
import { projectSettings } from "../settings.js";
import { notFound, ToolFailure } from "../tools/errors.js";
import {
  type FinalizationGit,
  type FinalizationWorkspace,
  type FinishControl,
  type FinishResult,
  type Quarantine,
  RepairCleanupFailure,
  type TerminalOutcome,
} from "./finalization-ports.js";

export interface FinalizerOptions {
  board: Board;
  log: EventLog;
  ids: IdGenerator;
  repo: RepoHost;
  workspace: FinalizationWorkspace;
  git: FinalizationGit;
  systemActorId: string;
  messages?: Messages;
  attempts?: number;
  repairAttempts?: number;
  retryDelayMs?: number;
  cleanupMs?: number;
}

interface Target {
  row: SessionRow;
  issue: IssueRow;
  project: ProjectRow;
  repo: string;
  branch: string;
  base: string;
  unpushed: string;
  reset: string;
  candidate: string;
}

const Plan = z.strictObject({
  headSha: z.string().nullable(),
  filesChanged: z.array(z.string()),
  resetHead: z.string().nullable(),
  unpushedSha: z.string().nullable(),
  consume: z.boolean(),
  resetSource: z.enum(["candidate", "reset"]).optional(),
  remoteConflict: z.boolean().optional(),
  consumedProof: z.array(z.strictObject({ ref: z.string(), sha: z.string() })).optional(),
});
type Plan = z.infer<typeof Plan>;
const Proposal = z.strictObject({
  base: z.string(),
  expected: z.string().nullable(),
  candidate: z.string(),
  checkedFiles: z.array(z.string()).optional(),
  rebuild: z.boolean().optional(),
});

export class WorkerFinalizer {
  readonly #deps: FinalizerOptions;
  readonly #inFlight = new Map<string, Promise<FinishResult>>();

  constructor(deps: FinalizerOptions) {
    this.#deps = deps;
  }

  finalize(
    sessionId: string,
    outcome: TerminalOutcome,
    control: FinishControl = {},
  ): Promise<FinishResult> {
    const existing = this.#inFlight.get(sessionId);
    if (existing !== undefined) return existing;
    const started = this.#finish(sessionId, outcome, control).finally(() =>
      this.#inFlight.delete(sessionId),
    );
    this.#inFlight.set(sessionId, started);
    return started;
  }

  /** Resume durable finalization, never restart a model or a never-started queue entry. */
  async recover(): Promise<void> {
    const { log, board } = this.#deps;
    for (const id of board.pendingCheckpointCleanups()) {
      await this.cleanupReleasedSession(id);
    }
    const started = new Map(
      log.list({ types: ["session.started"], limit: Number.MAX_SAFE_INTEGER }).map(({ line }) => {
        const refs = z.array(z.string()).safeParse(line.payload.unpushedRefs);
        return [line.payload.sessionId, refs.success ? refs.data : []] as const;
      }),
    );
    const preparation = new Map(
      log
        .list({
          types: ["session.preparing", "session.prepared", "session.prepare_discarded"],
          limit: Number.MAX_SAFE_INTEGER,
        })
        .map(
          ({ line }) =>
            [line.payload.sessionId, { phase: line.type, outcome: line.payload.outcome }] as const,
        ),
    );
    for (const { session, finish } of board.unfinished()) {
      if (finish === null && session.state === "pending" && !started.has(session.id)) continue;
      const prepare = preparation.get(session.id);
      if (prepare?.phase === "session.preparing") {
        this.#eventForSession(session, "session.finalize_failed", {
          error: "Unconfirmed Worker preparation remains locked after restart.",
        });
        continue;
      }
      const outcome =
        finish?.outcome ??
        (prepare?.phase === "session.prepare_discarded" && prepare.outcome === "canceled"
          ? "canceled"
          : undefined) ??
        (session.state === "complete"
          ? "done"
          : session.state === "canceled"
            ? "canceled"
            : "error");
      try {
        const result = await this.finalize(session.id, outcome, {
          unpushedRefs: started.get(session.id) ?? [],
          ...(finish === null && outcome === "error" ? { retainOnly: true } : {}),
          ...(prepare?.phase === "session.prepare_discarded" ? { preparationDiscarded: true } : {}),
        });
        if (
          session.state !== "canceled" &&
          session.state !== "complete" &&
          session.state !== "error"
        ) {
          const target = this.#target(session.id);
          const state = outcome === "done" ? "complete" : outcome;
          log.transaction(() => {
            const activity = Activity.parse({
              id: this.#deps.ids.next("acv"),
              sessionId: session.id,
              authorId: this.#deps.systemActorId,
              ...(outcome === "done"
                ? {
                    type: "response",
                    body: {
                      status: "done",
                      summary: "Worker finalization recovered after an interrupted engine run.",
                      ...(result.remoteConflict
                        ? { risks: ["The remote branch moved after its verified update."] }
                        : {}),
                      ...(result.headSha === null
                        ? {}
                        : {
                            branch: result.branch,
                            headSha: result.headSha,
                            filesChanged: result.filesChanged,
                          }),
                    },
                  }
                : {
                    type: "error",
                    body: "Worker finalization recovered after an interrupted engine run.",
                  }),
            });
            log.append({
              ...this.#meta(target),
              type: "activity.created",
              payload: { ...activity },
            });
            board.setSessionState(session.id, state, this.#meta(target));
          });
        }
      } catch (error) {
        this.#eventForSession(session, "session.finalize_failed", {
          error:
            error instanceof ToolFailure
              ? redactSecrets(error.error.message).text
              : "Worker finalization could not resume.",
        });
      }
    }
    for (const row of board.listClosedRecoveryIssues()) {
      try {
        await this.cleanupClosed(row.id);
      } catch {
        try {
          log.append({
            actor: { kind: "system", id: this.#deps.systemActorId },
            trust: "relay",
            type: "issue.recovery_cleanup_failed",
            projectId: row.projectId,
            threadId: row.threadId,
            payload: { issueId: row.id },
          });
        } catch {
          console.error("Could not record an issue recovery cleanup failure.");
        }
      }
    }
  }

  async cleanupClosed(issueId: string): Promise<void> {
    const { board, git } = this.#deps;
    const eligible = () => {
      const issue = board.getIssue(issueId);
      if (issue === undefined) return undefined;
      const state = board.getStatus(issue.projectId, issue.statusId)?.type;
      if (state !== "completed" && state !== "canceled") return undefined;
      if (
        board
          .listSessions(issueId)
          .some((session) => session.writes && session.finalizedAt === null)
      ) {
        return undefined;
      }
      return issue;
    };
    await board.withClosedRecovery(issueId, async () => {
      if (eligible() === undefined) return;
      for (const { ref } of board.listUnpushed(issueId)) {
        const issue = eligible();
        if (issue === undefined) return;
        await git.drop(issue.projectId, ref);
        board.clearUnpushed(issueId, [ref]);
      }
    });
  }

  async #finish(
    id: string,
    outcome: TerminalOutcome,
    control: FinishControl,
  ): Promise<FinishResult> {
    const { board, log, workspace, git } = this.#deps;
    control.signal?.throwIfAborted();
    const target = this.#target(id);
    const start = board.beginFinish(id, outcome, control.unpushedRefs ?? [], control.retainOnly);
    if (target.row.finalizedAt !== null) {
      const plan = Plan.safeParse(start.plan);
      return {
        branch: target.branch,
        headSha: target.row.headSha,
        filesChanged: plan.success ? plan.data.filesChanged : [],
        ...(start.rejected ? { rejected: true } : {}),
        ...(plan.success && plan.data.remoteConflict ? { remoteConflict: true } : {}),
        ...(plan.success && plan.data.unpushedSha !== null ? { unpushedRef: target.unpushed } : {}),
      };
    }
    if (control.preparationDiscarded) {
      // The prepare never became model-visible. The confirmed discard is the
      // cleanup barrier; there is no session worktree to inspect or push.
      const empty: Plan = {
        headSha: null,
        filesChanged: [],
        resetHead: null,
        unpushedSha: null,
        consume: false,
      };
      log.transaction(() => {
        board.updateFinish(id, { plan: { ...empty } });
        if (!control.deferRelease)
          board.finalizeSession(id, this.#meta(target), { headSha: null, filesChanged: [] });
      });
      return { branch: target.branch, headSha: null, filesChanged: [] };
    }
    await this.#quiet(target);
    control.signal?.throwIfAborted();
    let plan: Plan;
    if (start.plan !== null) {
      plan = Plan.parse(start.plan);
    } else {
      const prior = start.proposal === null ? undefined : Proposal.parse(start.proposal);
      if (prior !== undefined && prior.checkedFiles !== undefined) {
        plan = await this.#recoverProposal(target, prior, control.signal);
      } else {
        const remote =
          prior === undefined
            ? await hostCall(() => this.#deps.repo.branchHead(target.repo, target.branch))
            : prior.expected;
        control.signal?.throwIfAborted();
        const baseSha =
          prior?.base ??
          remote ??
          (await hostCall(() => this.#deps.repo.branchHead(target.repo, target.base)));
        if (baseSha === null) throw notFound("The project base branch");
        control.signal?.throwIfAborted();
        // A previous attempt can retain a ref before the board transaction.
        const unpushed = await git.retained(target.project.id, target.unpushed);
        control.signal?.throwIfAborted();
        if (unpushed !== null) {
          const reset = await git.retained(target.project.id, target.reset);
          if (reset === null)
            throw new ToolFailure("upstream", "The trusted workspace reset checkpoint is missing.");
          plan = {
            headSha: start.retainOnly ? null : remote,
            filesChanged: [],
            resetHead: reset,
            unpushedSha: unpushed,
            consume: false,
          };
        } else {
          plan = await this.#plan(target, start, remote, baseSha, control);
        }
      }
      control.signal?.throwIfAborted();
      board.updateFinish(id, { plan: { ...plan } });
    }

    if (plan.resetHead !== null) {
      const persistent = board.beginFinish(id, outcome);
      const reset = plan.resetSource === "candidate" ? target.candidate : target.reset;
      const seed = await git.seed(target.project.id, reset, plan.resetHead);
      control.signal?.throwIfAborted();
      await workspace.restore({
        sessionId: id,
        issueId: target.issue.id,
        branch: target.branch,
        head: plan.resetHead,
        recreate: persistent.rejected,
        seed,
      });
    }
    control.signal?.throwIfAborted();
    await this.#quiet(target);
    control.signal?.throwIfAborted();
    await git.purge?.(id);
    control.signal?.throwIfAborted();
    // Recheck the actual PR-facing ref; never turn a moved remote ref into
    // a verified Worker result or release a branch with an unrecorded plan.
    if (!start.retainOnly && plan.unpushedSha === null && !plan.remoteConflict) {
      const current = await hostCall(() => this.#deps.repo.branchHead(target.repo, target.branch));
      control.signal?.throwIfAborted();
      if (current !== plan.headSha) {
        plan = { ...plan, consume: false, remoteConflict: true };
        log.transaction(() => {
          board.updateFinish(id, { plan: { ...plan } });
          this.#event(target, "session.remote_conflict", { verifiedHead: plan.headSha });
        });
      }
    }

    const confirmedHead = plan.headSha;
    if (
      plan.consume &&
      confirmedHead !== null &&
      start.outcome === "done" &&
      (await git.retained(target.project.id, target.candidate)) === confirmedHead
    ) {
      for (const retained of board.listUnpushed(target.issue.id)) {
        if (!start.consumed.includes(retained.ref)) continue;
        control.signal?.throwIfAborted();
        const current = await git.retained(target.project.id, retained.ref);
        const proof = plan.consumedProof ?? [];
        if (proof.some((item) => item.ref === retained.ref && item.sha === retained.sha)) {
          // Reconcile a crash after the Git removal but before the row update.
          if (current === null) board.clearUnpushed(target.issue.id, [retained.ref]);
          else if (current === retained.sha) {
            await git.drop(target.project.id, retained.ref);
            board.clearUnpushed(target.issue.id, [retained.ref]);
          }
        } else if (
          current === retained.sha &&
          (await git.isAncestor(target.project.id, retained.sha, confirmedHead))
        ) {
          control.signal?.throwIfAborted();
          plan = { ...plan, consumedProof: [...proof, { ref: retained.ref, sha: retained.sha }] };
          board.updateFinish(id, { plan: { ...plan } });
          await git.drop(target.project.id, retained.ref);
          board.clearUnpushed(target.issue.id, [retained.ref]);
        }
      }
    }
    control.signal?.throwIfAborted();
    log.transaction(() => {
      if (plan.unpushedSha !== null)
        board.recordUnpushed(target.issue.id, target.unpushed, plan.unpushedSha);
      if (!control.deferRelease) {
        board.finalizeSession(id, this.#meta(target), {
          headSha: plan.headSha,
          filesChanged: plan.filesChanged,
          ...(plan.unpushedSha === null ? {} : { unpushedRef: target.unpushed }),
          ...(plan.remoteConflict ? { remoteConflict: true } : {}),
        });
      }
    });
    if (!control.deferRelease) await this.cleanupReleasedSession(id);
    return {
      branch: target.branch,
      headSha: plan.headSha,
      filesChanged: plan.filesChanged,
      ...(board.getFinish(id)?.rejected ? { rejected: true } : {}),
      ...(plan.remoteConflict ? { remoteConflict: true } : {}),
      ...(plan.unpushedSha === null ? {} : { unpushedRef: target.unpushed }),
    };
  }

  async #recoverProposal(
    target: Target,
    prior: z.infer<typeof Proposal>,
    signal?: AbortSignal,
  ): Promise<Plan> {
    const { git, repo } = this.#deps;
    const projectId = target.project.id;
    if (
      (await git.retained(projectId, target.candidate)) !== prior.candidate ||
      (await git.retained(projectId, target.reset)) !== prior.base
    ) {
      throw new ToolFailure("conflict", "A checked Git publication checkpoint is missing.");
    }
    signal?.throwIfAborted();
    const current = await hostCall(() => repo.branchHead(target.repo, target.branch));
    signal?.throwIfAborted();
    if (current === prior.candidate) {
      return {
        headSha: prior.candidate,
        filesChanged: prior.checkedFiles ?? [],
        resetHead: prior.rebuild ? prior.candidate : null,
        resetSource: "candidate",
        unpushedSha: null,
        consume: true,
      };
    }
    await git.retainCheckpoint(projectId, target.candidate, target.unpushed, prior.candidate);
    this.#deferred(target, "push_not_confirmed");
    return {
      headSha: current === prior.expected ? prior.expected : null,
      filesChanged: [],
      resetHead: prior.base,
      resetSource: "reset",
      unpushedSha: prior.candidate,
      consume: false,
    };
  }

  /** Checkpoints are dropped only after the terminal transaction commits, with durable retry. */
  async cleanupReleasedSession(id: string): Promise<void> {
    const { board, git } = this.#deps;
    const row = board.getSession(id);
    if (row === undefined || row.finalizedAt === null || !row.writes) return;
    const issue = board.getIssue(row.issueId);
    if (issue === undefined) return;
    try {
      if (board.getFinish(id)?.checkpointsPending) {
        await git.drop(issue.projectId, `refs/cow/reset/${id}`);
        await git.drop(issue.projectId, `refs/cow/candidate/${id}`);
        board.updateFinish(id, { checkpointsPending: false });
      }
      await this.cleanupClosed(issue.id);
    } catch {
      try {
        this.#eventForSession(row, "session.cleanup_pending", {});
      } catch {
        console.error("Could not record pending Worker checkpoint cleanup.");
      }
    }
  }

  #deferred(target: Target, reason: "push_not_confirmed" | "model_failed"): void {
    this.#event(target, "session.push_deferred", { ref: target.unpushed, reason });
    this.#activity(target, "push_deferred", [
      target.unpushed,
      reason === "model_failed"
        ? "The model reported failure; checked work was retained without a push."
        : "The host did not confirm the push.",
    ]);
  }

  async #plan(
    target: Target,
    progress: FinishRow,
    remote: string | null,
    base: string,
    control: FinishControl,
  ): Promise<Plan> {
    const { board, workspace, git } = this.#deps;
    const repairs = this.#deps.repairAttempts ?? 2;
    const canRepair =
      !progress.retainOnly && progress.outcome === "done" && control.repair !== undefined;
    let repairCount = 0;
    let rejectedPreviously = progress.rejected;
    while (true) {
      control.signal?.throwIfAborted();
      let state = await workspace.inspect(target.row.id);
      control.signal?.throwIfAborted();
      if (state === null)
        throw new ToolFailure("not_found", "The worker workspace is missing before inspection.");
      this.#paired(target, state.branch);
      if (state.dirtyPaths.length > 0) {
        if (canRepair && repairCount < repairs) {
          repairCount++;
          await this.#repair(
            target,
            control,
            "Finish or remove uncommitted changes in the issue workspace. Commit only work that is in the stated issue scope. Do not push.",
          );
          continue;
        }
        const discarded = await workspace.discard(target.row.id);
        control.signal?.throwIfAborted();
        this.#activity(
          target,
          "discard_uncommitted",
          discarded.map((file) => redactSecrets(file).text),
        );
        state = await workspace.inspect(target.row.id);
        control.signal?.throwIfAborted();
        if (state === null || state.dirtyPaths.length > 0) {
          throw new ToolFailure(
            "conflict",
            "Uncommitted changes remained in the Worker workspace.",
          );
        }
        this.#paired(target, state.branch);
      }
      if (state.head === base && !rejectedPreviously) {
        return {
          headSha: progress.retainOnly ? null : remote,
          filesChanged: [],
          resetHead: null,
          unpushedSha: null,
          consume: false,
        };
      }
      const bundle = await workspace.bundle(target.row.id, target.branch);
      control.signal?.throwIfAborted();
      const quarantine = await git.inspect({
        projectId: target.project.id,
        sessionId: target.row.id,
        branch: target.branch,
        from: base,
        head: state.head,
        bundle,
      });
      let instruction: string | undefined;
      try {
        control.signal?.throwIfAborted();
        let accepted = base;
        for (const sha of await quarantine.commits()) {
          control.signal?.throwIfAborted();
          const commit = await quarantine.scan(sha);
          control.signal?.throwIfAborted();
          const problem = this.#check(target, commit);
          if (problem !== undefined) {
            rejectedPreviously = true;
            board.updateFinish(target.row.id, { rejected: true });
            this.#event(target, "session.commit_rejected", {
              sha,
              paths: problem.files,
              rule: problem.rule,
            });
            this.#activity(target, "commit_rejected", [sha, problem.rule, ...problem.files]);
            if (canRepair && repairCount < repairs) {
              instruction =
                "Rewrite or remove the rejected commit " +
                sha +
                ". Do not include the rejected value in your response or in a new commit. Do not push." +
                (problem.files.length === 0
                  ? ""
                  : `\nAffected files:\n${problem.files.join("\n")}`);
            }
            break;
          }
          if (commit.descendsFromBase) accepted = sha;
        }

        if (instruction === undefined) {
          const changed =
            accepted === base
              ? []
              : (await quarantine.files(base, accepted)).map((file) => redactSecrets(file).text);
          control.signal?.throwIfAborted();
          let pushed = false;
          let recovery: string | null = null;
          if (accepted !== base) {
            if (!progress.retainOnly) {
              const repository = this.#deps.repo.repositoryIdentity?.(target.repo);
              quarantine.validatePush(target.project, repository);
              await quarantine.keep(target.candidate, accepted);
              control.signal?.throwIfAborted();
              await quarantine.keep(target.reset, base);
              control.signal?.throwIfAborted();
              board.updateFinish(target.row.id, {
                proposal: {
                  base,
                  expected: remote,
                  candidate: accepted,
                  checkedFiles: changed,
                  rebuild: rejectedPreviously,
                },
              });
              pushed = await this.#push(target, quarantine, remote, accepted, control.signal);
              control.signal?.throwIfAborted();
            } else {
              await quarantine.keep(target.reset, base);
              control.signal?.throwIfAborted();
            }
            if (!pushed) {
              await quarantine.keep(target.unpushed, accepted);
              control.signal?.throwIfAborted();
              recovery = accepted;
              this.#deferred(target, progress.retainOnly ? "model_failed" : "push_not_confirmed");
            }
          } else if (rejectedPreviously) {
            await quarantine.keep(target.reset, base);
          }
          const restore = rejectedPreviously || (accepted !== base && !pushed);
          return {
            headSha: pushed ? accepted : progress.retainOnly ? null : remote,
            filesChanged: pushed ? changed : [],
            resetHead: restore ? (pushed ? accepted : base) : null,
            ...(restore ? { resetSource: pushed ? "candidate" : "reset" } : {}),
            unpushedSha: recovery,
            consume: pushed,
          };
        }
      } finally {
        await quarantine.close();
      }
      repairCount++;
      await this.#repair(target, control, instruction);
    }
  }

  #check(
    target: Target,
    commit: Awaited<ReturnType<Quarantine["scan"]>>,
  ): { rule: string; files: string[] } | undefined {
    const { board } = this.#deps;
    const pathScope = issuePaths(target.issue);
    if (!checkSecrets(commit.raw).ok || !checkSecrets(commit.message).ok) {
      return { rule: "secret", files: [] };
    }
    if (commit.oversizedPath !== undefined) {
      return { rule: "blob_limit", files: [redactSecrets(commit.oversizedPath).text] };
    }
    if (
      !boundaryResult(board, target.project, commit.message, "commit_message").ok ||
      !boundaryResult(board, target.project, target.branch, "branch_name").ok
    ) {
      return { rule: "boundary", files: [] };
    }
    const leaks = commit.files.filter(
      ({ path, contents }) =>
        !checkSecrets(path).ok || contents.some((body) => !checkSecrets(body).ok),
    );
    if (leaks.length > 0)
      return { rule: "secret", files: leaks.map(({ path }) => redactSecrets(path).text) };
    const outside =
      pathScope === undefined
        ? []
        : commit.files.filter(({ path }) => !allowedFile(path, pathScope));
    if (outside.length > 0)
      return { rule: "path_scope", files: outside.map(({ path }) => redactSecrets(path).text) };
    return undefined;
  }

  async #push(
    target: Target,
    quarantine: Quarantine,
    expected: string | null,
    sha: string,
    signal?: AbortSignal,
  ): Promise<boolean> {
    const { repo, attempts = 3, retryDelayMs = 500 } = this.#deps;
    for (let attempt = 0; attempt < Math.max(1, attempts); attempt++) {
      signal?.throwIfAborted();
      try {
        const actual = await repo.branchHead(target.repo, target.branch);
        signal?.throwIfAborted();
        if (actual === sha) return true;
        if (actual === expected) {
          await quarantine.push(
            target.project,
            target.branch,
            sha,
            expected,
            repo.repositoryIdentity?.(target.repo),
          );
          signal?.throwIfAborted();
          if ((await repo.branchHead(target.repo, target.branch)) === sha) return true;
        }
      } catch {
        // A lost Git response may have applied the update. The next attempt
        // always looks at the actual remote ref before repeating the push.
      }
      signal?.throwIfAborted();
      if (attempt + 1 < attempts) await delay(retryDelayMs, undefined, { signal });
    }
    try {
      return (await repo.branchHead(target.repo, target.branch)) === sha;
    } catch {
      return false;
    }
  }

  async #quiet(target: Target): Promise<void> {
    const clock = new AbortController();
    const timeout = delay(this.#deps.cleanupMs ?? 5_000, undefined, { signal: clock.signal }).then(
      () => {
        throw new ToolFailure("timeout", "Could not verify that Worker tools stopped.");
      },
    );
    const cleanup = async () => {
      await this.#deps.workspace.stopAll(target.row.id);
      clock.signal.throwIfAborted();
      if ((await this.#deps.workspace.running(target.row.id)) !== 0) {
        throw new ToolFailure("conflict", "The session still has running processes.");
      }
    };
    try {
      await Promise.race([cleanup(), timeout]);
    } finally {
      clock.abort();
    }
  }

  async #repair(target: Target, control: FinishControl, instruction: string): Promise<void> {
    control.signal?.throwIfAborted();
    try {
      await control.repair?.(instruction);
    } catch (error) {
      control.signal?.throwIfAborted();
      if (error instanceof RepairCleanupFailure) throw error;
      this.#activity(target, "repair_stopped", [
        "The Worker did not finish the requested correction.",
      ]);
    }
    control.signal?.throwIfAborted();
    await this.#quiet(target);
  }

  #paired(target: Target, actual: string | null): void {
    if (actual !== target.branch)
      throw new ToolFailure("forbidden", "The worktree is not on the issue's paired branch.");
  }

  #target(id: string): Target {
    const { board } = this.#deps;
    const row = board.getSession(id);
    if (row === undefined) throw notFound("The Worker session");
    const issue = board.getIssue(row.issueId);
    if (issue === undefined) throw notFound("The Worker issue");
    const project = board.getProject(issue.projectId);
    if (project === undefined) throw notFound("The Worker project");
    const base = projectSettings(project).baseBranch ?? "main";
    if (!row.writes || row.branch === null || row.branch !== issue.branch || row.branch === base) {
      throw new ToolFailure("forbidden", "The finalization is not for an authorized issue branch.");
    }
    return {
      row,
      issue,
      project,
      base,
      repo: projectRepo(project),
      branch: row.branch,
      unpushed: `refs/cow/unpushed/${id}`,
      reset: `refs/cow/reset/${id}`,
      candidate: `refs/cow/candidate/${id}`,
    };
  }

  #meta(target: Target) {
    return {
      actor: { kind: "system" as const, id: this.#deps.systemActorId },
      trust: "relay" as const,
      projectId: target.project.id,
      threadId: target.issue.threadId,
    };
  }

  #event(target: Target, type: string, data: Record<string, unknown>): void {
    this.#deps.log.append({
      ...this.#meta(target),
      type,
      payload: { sessionId: target.row.id, issueId: target.issue.id, ...data },
    });
  }

  #eventForSession(row: SessionRow, type: string, data: Record<string, unknown>) {
    const issue = this.#deps.board.getIssue(row.issueId);
    if (issue === undefined) return;
    this.#deps.log.append({
      projectId: issue.projectId,
      threadId: issue.threadId,
      type,
      actor: { kind: "system", id: this.#deps.systemActorId },
      trust: "relay",
      payload: { sessionId: row.id, issueId: issue.id, ...data },
    });
  }

  #activity(target: Target, action: string, lines: string[]) {
    const activity = Activity.parse({
      id: this.#deps.ids.next("acv"),
      sessionId: target.row.id,
      authorId: this.#deps.systemActorId,
      type: "action",
      action,
      result: lines
        .map((line) => redactSecrets(line).text)
        .join("\n")
        .slice(0, 6000),
    });
    const line = this.#deps.log.append({
      ...this.#meta(target),
      type: "activity.created",
      payload: { ...activity },
    });
    const { board, messages } = this.#deps;
    const thread =
      target.issue.threadId === null ? undefined : board.getThread(target.issue.threadId);
    if (
      messages !== undefined &&
      thread !== undefined &&
      (action === "commit_rejected" || action === "push_deferred")
    ) {
      for (const to of [
        { kind: "orchestrator" as const, id: thread.orchestratorId },
        { kind: "human" as const, id: target.project.ownerId },
      ]) {
        messages.post({
          ...this.#meta(target),
          from: this.#meta(target).actor,
          to,
          kind: "session.event",
          body: { sessionId: target.row.id, issueId: target.issue.id, activity },
          causedBy: line.id,
        });
      }
    }
  }
}
