import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { checkSecrets, OPEN_SESSION_STATES, redactSecrets } from "@cow-harness/policy";
import { Activity } from "@cow-harness/protocol";
import { z } from "zod";
import { RepoHostError } from "../../../../packages/repo-host/src/errors.js";
import type { RepositoryIdentity } from "../../../../packages/repo-host/src/types.js";
import { isGeneration } from "../../../runner/src/generation.js";
import { WORKER_COMPLETED, WORKER_FAILED, workerWakeReason } from "../agents/wakes.js";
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
  budgetCancelSnapshot,
  isBudgetHeld,
  isRuntimeBudgetHeld,
  WorkerBudgetHeld,
} from "./budget-hold.js";
import {
  CheckpointMissing,
  type FinalizationGit,
  type FinalizationWorkspace,
  type FinishControl,
  type FinishResult,
  PreservationLimit,
  type PublicationRefusal,
  publicationRefusalMessage,
  type Quarantine,
  RepairCleanupFailure,
  RepositoryIdentityMismatch,
  type TerminalOutcome,
} from "./finalization-ports.js";
import type { HeldCancelRequest } from "./project-budget-resume.js";
import {
  PRESERVATION_BLOCKED_NOTICE,
  REDACTED_RESULT_NOTICE,
  REDACTED_RESULT_REASON,
  UNKNOWN_RESULT_HOLD_NOTICE,
  UNKNOWN_RESULT_HOLD_REASON,
} from "./result-protection.js";
import { isPreparationOwner } from "./workspace.js";

export interface FinalizerOptions {
  board: Board;
  log: EventLog;
  ids: IdGenerator;
  repo: RepoHost;
  workspace: FinalizationWorkspace;
  lifetime?: AbortSignal;
  publicationEnabled?: boolean;
  git: FinalizationGit;
  systemActorId: string;
  messages?: Messages;
  attempts?: number;
  repairAttempts?: number;
  retryDelayMs?: number;
  cleanupMs?: number;
  recoveryMs?: number;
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
  verificationRejected: z.literal("limit").optional(),
  preservationBlockedHead: z.string().optional(),
  resetSource: z.enum(["candidate", "reset"]).optional(),
  remoteConflict: z.boolean().optional(),
  publicationRefused: z
    .enum(["repository_mismatch", "push_outcome_unknown", "checkpoint_missing"])
    .optional(),
  consumedProof: z.array(z.strictObject({ ref: z.string(), sha: z.string() })).optional(),
});
type Plan = z.infer<typeof Plan>;
const Proposal = z.strictObject({
  base: z.string(),
  expected: z.string().nullable(),
  candidate: z.string(),
  checkedFiles: z.array(z.string()).optional(),
  rebuild: z.boolean().optional(),
  preflightConflict: z.literal(true).optional(),
});

function resultHoldNotice(finish: FinishRow | null | undefined): string | undefined {
  if (finish?.retainOnly !== true) return;
  if (finish.proposal?.holdReason === REDACTED_RESULT_REASON) return REDACTED_RESULT_NOTICE;
  if (finish.outcome === "error" && finish.proposal?.holdReason === UNKNOWN_RESULT_HOLD_REASON)
    return UNKNOWN_RESULT_HOLD_NOTICE;
}

export class WorkerFinalizer {
  readonly #deps: FinalizerOptions;
  readonly #inFlight = new Map<string, Promise<FinishResult>>();
  readonly #recovering = new Map<string, Promise<void>>();
  readonly #recoveryStops = new Map<AbortController, string>();
  readonly #missingNotices = new Map<string, Map<string, { id: string; notice: string }>>();

  constructor(deps: FinalizerOptions) {
    this.#deps = deps;
  }

  readonly #budgetCancels = new Set<string>();

  async cancelBudgetWrite(
    request: HeldCancelRequest,
    settle: (id: string, signal: AbortSignal) => Promise<void>,
  ) {
    const { id, sessionId, owner, input } = request;
    const reject = (reason: string) => ({ ok: false as const, reason });
    if (this.#budgetCancels.has(sessionId)) return reject("cancel_in_progress");
    const signal = this.#signal(AbortSignal.timeout(30_000)) ?? AbortSignal.timeout(30_000);
    this.#budgetCancels.add(sessionId);
    const task = this.#budgetCancel(sessionId, input, settle, signal, { id, owner }).finally(() =>
      this.#budgetCancels.delete(sessionId),
    );
    let onAbort: (() => void) | undefined;
    try {
      return await Promise.race([
        task,
        new Promise<ReturnType<typeof reject>>((resolve) => {
          onAbort = () => resolve(reject("stop_unconfirmed"));
          signal.addEventListener("abort", onAbort, { once: true });
          if (signal.aborted) onAbort();
        }),
      ]);
    } finally {
      if (onAbort) signal.removeEventListener("abort", onAbort);
    }
  }

  /** Human cancel preflight only; never call for a view or periodic polling. */
  async preflightBudgetCancel(
    id: string,
    expected: { causeSeq: number; requestedAt: string; state: "requested" | "preserved" },
    settle: (id: string, signal: AbortSignal) => Promise<void>,
    parent: AbortSignal,
  ) {
    return this.#budgetCancel(id, expected, settle, parent);
  }

  async #budgetCancel(
    id: string,
    expected: { causeSeq: number; requestedAt: string; state: "requested" | "preserved" },
    settle: (id: string, signal: AbortSignal) => Promise<void>,
    parent: AbortSignal,
    release?: { id: string; owner: string },
  ) {
    const { board, log, workspace, git } = this.#deps;
    const signal = this.#signal(parent) ?? parent;
    const reject = (reason: string) => ({ ok: false as const, reason });
    try {
      signal.throwIfAborted();
      const target = this.#target(id);
      const base = target.row.publicationAnchor?.base;
      if (release && (release.id !== target.project.id || release.owner !== target.project.ownerId))
        return reject("hold_changed");
      const snapshot = () => ({
        hold: budgetCancelSnapshot(log, target.project.id, id),
        row: board.getSession(id),
        issue: board.getIssue(target.issue.id),
        project: board.getProject(target.project.id),
        people: board.listActors("human"),
        finish: board.getFinish(id),
        proof: board.getExternal(`worker-runner-preparation:${id}`),
        ...(release ? { unpushed: board.listUnpushed(target.issue.id) } : {}),
      });
      const before = snapshot();
      const hold = before.hold;
      if (
        !hold ||
        hold.stopped ||
        board.workerBudgetBlock(target.project.id) ||
        !isBudgetHeld(log, target.project.id, id, target.issue.id) ||
        hold.generation !== 1 ||
        hold.causeSeq !== expected.causeSeq ||
        hold.requestedAt !== expected.requestedAt ||
        hold.state !== expected.state ||
        target.row.finalizedAt !== null ||
        !OPEN_SESSION_STATES.some((s) => s === target.row.state)
      )
        return reject("hold_changed");
      const finish = before.finish;
      if (
        target.row.headSha !== null ||
        finish?.proposal ||
        finish?.plan ||
        finish?.rejected ||
        finish?.publicationRefusal ||
        finish?.consumed.length ||
        finish?.checkpointsPending
      )
        return reject("previous_publication");
      const proof = before.proof?.result;
      if (
        !base ||
        before.proof?.projectId !== target.project.id ||
        !proof ||
        proof.sessionId !== id ||
        proof.issueId !== target.issue.id ||
        !isGeneration(proof.generation) ||
        !isPreparationOwner(proof.owner) ||
        proof.owner !== workspace.preparationOwner?.()
      )
        return reject("preparation_missing");
      const generation = proof.generation;
      if (!workspace.budgetCancelCheck || !workspace.budgetCancelBundle || !git.inspectTemporary)
        return reject("stop_unconfirmed");
      const unchanged = () =>
        !this.#inFlight.has(id) &&
        !this.#recovering.has(target.issue.id) &&
        !board.workerBudgetBlock(target.project.id) &&
        proof.owner === workspace.preparationOwner?.() &&
        isDeepStrictEqual(before, snapshot());
      const checked = async () => {
        signal.throwIfAborted();
        await settle(id, signal);
        if (!unchanged()) throw new ToolFailure("conflict", "Held session changed.");
        const result = await workspace.budgetCancelCheck?.(id, generation);
        signal.throwIfAborted();
        if (!result || !unchanged()) throw new ToolFailure("conflict", "Held session changed.");
        return result;
      };
      // Ordinary finalization can create these refs before its SQL plan is written.
      const noPriorCheckpoints = async () => {
        for (const ref of [target.reset, target.candidate]) {
          if ((await git.retained(target.project.id, ref)) !== null) return false;
          signal.throwIfAborted();
          if (!unchanged()) return false;
        }
        return true;
      };
      const retain = async (head: string, quarantine?: Pick<Quarantine, "keep">) => {
        if (!release) return { ok: true as const };
        if (!(await noPriorCheckpoints())) return reject("previous_publication");
        const hasCommits = head !== base;
        const current = await git.retained(target.project.id, target.unpushed);
        signal.throwIfAborted();
        if (!unchanged()) return reject("hold_changed");
        if (board.listUnpushed(target.issue.id).some(({ ref }) => ref === target.unpushed))
          return reject("previous_publication");
        if (current !== null && (!hasCommits || current !== head))
          return reject("retained_ref_changed");
        if (hasCommits && current === null) {
          if (!quarantine) return reject("verification_limit");
          await quarantine.keep(target.unpushed, head, true);
          signal.throwIfAborted();
          if (!unchanged()) return reject("hold_changed");
        }
        if ((await git.retained(target.project.id, target.unpushed)) !== (hasCommits ? head : null))
          return reject("retained_ref_changed");
        return { ok: true as const };
      };
      const complete = async (head: string) => {
        if (!release) return { ok: true as const, head, generation };
        const hasCommits = head !== base;
        if (!(await noPriorCheckpoints())) return reject("previous_publication");
        const last = await checked();
        if (last.dirty || last.head !== head) return reject("workspace_changed");
        if ((await git.retained(target.project.id, target.unpushed)) !== (hasCommits ? head : null))
          return reject("retained_ref_changed");
        signal.throwIfAborted();
        const committed = log.transaction(() => {
          signal.throwIfAborted();
          if (!unchanged() || board.getProject(release.id)?.ownerId !== release.owner) return false;
          if (hasCommits) board.recordUnpushed(target.issue.id, target.unpushed, head);
          board.setSessionState(id, "canceled", {
            projectId: target.project.id,
            threadId: target.issue.threadId,
            actor: { kind: "human", id: release.owner },
            trust: "principal",
          });
          board.finalizeSession(id, this.#meta(target), {
            headSha: null,
            filesChanged: [],
            ...(hasCommits ? { unpushedRef: target.unpushed } : {}),
          });
          board.recordBudgetWriteCancel(target.project.id, id, hold, head, generation);
          return true;
        }, "immediate");
        return committed ? { ok: true as const, head, generation } : reject("hold_changed");
      };
      const first = await checked();
      if (first.dirty) return reject("uncommitted_files");
      if (first.head === base) {
        const second = await checked();
        if (second.dirty || second.head !== base) return reject("workspace_changed");
        const saved = await retain(base);
        if (!saved.ok) return saved;
        return await complete(base);
      }
      const bundle = await workspace.budgetCancelBundle(id, generation, first.head);
      const second = await checked();
      if (second.dirty || second.head !== first.head) return reject("workspace_changed");
      const quarantine = await git.inspectTemporary({
        projectId: target.project.id,
        sessionId: id,
        branch: target.branch,
        from: base,
        head: first.head,
        bundle,
      });
      try {
        signal.throwIfAborted();
        let accepted = base;
        for (const sha of await quarantine.commits()) {
          signal.throwIfAborted();
          const commit = await quarantine.scan(sha);
          signal.throwIfAborted();
          const problem = this.#check(target, commit);
          if (problem)
            return reject(problem.rule === "blob_limit" ? "verification_limit" : "rejected_tail");
          if (commit.descendsFromBase) accepted = sha;
        }
        if (accepted !== first.head) return reject("rejected_tail");
        const last = await checked();
        if (last.dirty || last.head !== first.head) return reject("workspace_changed");
        const saved = await retain(first.head, quarantine);
        if (!saved.ok) return saved;
      } finally {
        await quarantine.close();
      }
      signal.throwIfAborted();
      if (!unchanged()) return reject("hold_changed");
      return await complete(first.head);
    } catch (error) {
      return reject(
        error instanceof ToolFailure && error.error.code === "limit"
          ? "verification_limit"
          : "stop_unconfirmed",
      );
    }
  }

  requestBudgetStop(projectId: string): void {
    for (const [controller, project] of this.#recoveryStops) {
      if (project === projectId) controller.abort(new WorkerBudgetHeld("budget_stop_requested"));
    }
  }

  async #withRecoveryStop(
    session: SessionRow,
    parent: AbortSignal,
    work: (signal: AbortSignal) => Promise<void>,
  ): Promise<void> {
    const project = this.#deps.board.getIssue(session.issueId)?.projectId;
    if (!project || !OPEN_SESSION_STATES.some((state) => state === session.state))
      return work(parent);
    const controller = new AbortController();
    this.#recoveryStops.set(controller, project);
    try {
      await work(AbortSignal.any([parent, controller.signal]));
    } catch (error) {
      if (!(error instanceof WorkerBudgetHeld)) throw error;
    } finally {
      this.#recoveryStops.delete(controller);
    }
  }

  finalize(
    sessionId: string,
    outcome: TerminalOutcome,
    control: FinishControl = {},
  ): Promise<FinishResult> {
    const existing = this.#inFlight.get(sessionId);
    if (existing !== undefined) return existing;
    const signal = this.#signal(control.signal);
    const started = this.#finish(
      sessionId,
      outcome,
      signal ? { ...control, signal } : control,
    ).finally(() => this.#inFlight.delete(sessionId));
    this.#inFlight.set(sessionId, started);
    return started;
  }

  #handoff(projectId: string, issueId: string, sessionId: string) {
    const { board, log, workspace, systemActorId } = this.#deps;
    const session = board.getSession(sessionId);
    if (
      !session?.writes ||
      session.finalizedAt !== null ||
      session.issueId !== issueId ||
      board.getIssue(issueId)?.projectId !== projectId
    )
      return;
    const scope = { projectId, issueId, sessionId };
    const preparing = log
      .list({
        ...scope,
        types: ["session.preparing", "session.prepared", "session.prepare_discarded"],
        latest: 1,
      })
      .at(-1);
    const selection =
      preparing &&
      log
        .list({
          ...scope,
          types: ["session.prepare_retirement_selected"],
          afterSeq: preparing.seq,
          latest: 1,
        })
        .at(-1)?.line;
    const generation = selection?.payload.generation;
    const owner = workspace.preparationOwner?.();
    const old = preparing?.line.payload.runnerOwnerFingerprint;
    if (
      preparing?.line.type !== "session.preparing" ||
      preparing.line.actor.kind !== "worker" ||
      preparing.line.actor.id !== session.workerId ||
      preparing.line.trust !== "relay" ||
      selection?.actor.kind !== "system" ||
      selection.actor.id !== systemActorId ||
      selection.trust !== "relay" ||
      !isGeneration(generation) ||
      !isPreparationOwner(old) ||
      !isPreparationOwner(owner) ||
      owner === old
    )
      return;
    const scopeKey = `runner-token-handoff:${projectId}:${issueId}:${sessionId}:${preparing.seq}`;
    const digest = log.workerMonitorDigest([scopeKey, generation, owner]);
    // The one-use record is only discoverable by the currently configured credential.
    if (digest) return { key: `${scopeKey}:${digest}`, digest, generation };
  }

  async approveRunnerHandoff(
    projectId: string,
    issueId: string,
    sessionId: string,
    generation: string,
  ) {
    const { board, log, workspace } = this.#deps;
    const handoff = this.#handoff(projectId, issueId, sessionId);
    const invalid = () =>
      new ToolFailure("conflict", "The exact Runner handoff could not be approved.");
    if (handoff?.generation !== generation || board.getExternal(handoff.key)) throw invalid();
    if (!(await workspace.verifyHandoffSeal?.(sessionId, generation).catch(() => false)))
      throw invalid();
    log.transaction(() => {
      if (
        this.#handoff(projectId, issueId, sessionId)?.digest !== handoff.digest ||
        !board.claimExternal(handoff.key, handoff.digest).fresh
      )
        throw invalid();
      board.finishExternal(handoff.key, { phase: "approved" });
    });
  }

  /** Resume durable finalization, never restart a model or a never-started queue entry. */
  async recover(cancelId?: string): Promise<void> {
    const { log, board } = this.#deps;
    this.#deps.lifetime?.throwIfAborted();
    if (!cancelId) this.#retryTerminalNotices();
    const started = new Map(
      log.list({ types: ["session.started"], limit: Number.MAX_SAFE_INTEGER }).map(({ line }) => {
        const refs = z.array(z.string()).safeParse(line.payload.unpushedRefs);
        return [
          line.payload.sessionId,
          {
            refs: refs.success ? refs.data : [],
            beforePrepare: line.payload.phase === "before_prepare",
          },
        ] as const;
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
            [
              line.payload.sessionId,
              {
                phase: line.type,
                outcome: line.payload.outcome,
                owner: line.payload.runnerOwnerFingerprint,
                actor: line.actor,
                trust: line.trust,
                issueId: line.payload.issueId,
              },
            ] as const,
        ),
    );
    const sessions = board
      .unfinished()
      .filter(({ session }) => !cancelId || session.id === cancelId);
    const checkpoints = cancelId ? [] : board.pendingCheckpointCleanups();
    const issues = new Set(sessions.map(({ session }) => session.issueId));
    for (const id of checkpoints) {
      const session = board.getSession(id);
      if (session !== undefined) issues.add(session.issueId);
    }
    if (!cancelId) for (const issue of board.listClosedRecoveryIssues()) issues.add(issue.id);

    const tasks = [...issues].map((id) => {
      const existing = this.#recovering.get(id);
      if (existing !== undefined) return existing;
      const task = Promise.resolve()
        .then(() =>
          withRecoveryBudget(this.#deps.recoveryMs ?? 30_000, async (budget) => {
            const signal = this.#signal(budget) ?? budget;
            for (const { session, finish } of sessions) {
              if (session.issueId === id) {
                signal.throwIfAborted();
                const start = started.get(session.id);
                const prep = preparation.get(session.id);
                const cancel = session.id === cancelId;
                await this.#withRecoveryStop(session, signal, (run) =>
                  this.#recoverSession(session, finish, start, prep, run, false, cancel),
                );
              }
            }
            signal.throwIfAborted();
            if (!cancelId) await this.cleanupClosed(id, signal);
          }).then(() =>
            withRecoveryBudget(this.#deps.recoveryMs ?? 30_000, async (budget) => {
              const signal = this.#signal(budget) ?? budget;
              signal.throwIfAborted();
              for (const checkpoint of checkpoints) {
                if (board.getSession(checkpoint)?.issueId === id) {
                  signal.throwIfAborted();
                  await this.cleanupReleasedSession(checkpoint, signal);
                }
              }
            }),
          ),
        )
        .catch((error: unknown) => this.#issueRecoveryFailure(id, error))
        .finally(() => this.#recovering.delete(id));
      this.#recovering.set(id, task);
      return task;
    });
    await Promise.all(tasks);
  }

  async issueReady(issueId: string): Promise<void> {
    const existing = this.#recovering.get(issueId);
    if (existing !== undefined) return existing;
    const pending = this.#missingNotices.get(issueId);
    if (!pending?.size) return;
    const { board } = this.#deps;
    const task = Promise.resolve()
      .then(() =>
        withRecoveryBudget(this.#deps.recoveryMs ?? 30_000, async (budget) => {
          const signal = this.#signal(budget) ?? budget;
          for (const [key, { id, notice }] of [...pending]) {
            signal.throwIfAborted();
            const session = board.getSession(id);
            if (session?.issueId !== issueId) {
              pending.delete(key);
              continue;
            }
            const finish = board.getFinish(id);
            const resultHold = resultHoldNotice(finish) === notice;
            if (
              !resultHold &&
              (notice !== PRESERVATION_BLOCKED_NOTICE ||
                Plan.safeParse(finish?.plan).data?.preservationBlockedHead === undefined)
            ) {
              this.#trackRecoveryNotice(session, notice, false);
              continue;
            }
            if (
              resultHold &&
              finish !== undefined &&
              session.finalizedAt !== null &&
              OPEN_SESSION_STATES.some((state) => state === session.state)
            ) {
              // Complete the original deferred state/wake once, without redoing cleanup.
              await this.#withRecoveryStop(session, signal, (signal) =>
                this.#recoverSession(session, finish, undefined, undefined, signal, true),
              );
              const current = board.getSession(id);
              if (current && OPEN_SESSION_STATES.some((state) => state === current.state))
                this.#trackRecoveryNotice(session, notice, true);
            } else {
              // Pure advisory retries, including unfinalized preservation holds.
              this.#tryRecoveryNotice(session, notice);
            }
          }
        }),
      )
      .catch((error: unknown) => this.#issueRecoveryFailure(issueId, error))
      .finally(() => {
        if (pending.size === 0 && this.#missingNotices.get(issueId) === pending)
          this.#missingNotices.delete(issueId);
        this.#recovering.delete(issueId);
      });
    this.#recovering.set(issueId, task);
    return task;
  }

  #retryTerminalNotices(): void {
    try {
      const finishes = this.#deps.board.finalizedWorkerHolds([
        REDACTED_RESULT_REASON,
        UNKNOWN_RESULT_HOLD_REASON,
      ]);
      for (const finish of finishes) {
        if (this.#deps.lifetime?.aborted) return;
        const notice = resultHoldNotice(finish);
        // Deduplicate against the durable audit record. Never reenter finalization.
        const session = this.#deps.board.getSession(finish.sessionId);
        if (notice !== undefined && session !== undefined) this.#tryRecoveryNotice(session, notice);
      }
    } catch {
      console.warn("Could not check finalized Worker recovery notices.");
    }
  }

  #signal(signal?: AbortSignal): AbortSignal | undefined {
    const lifetime = this.#deps.lifetime;
    return signal && lifetime ? AbortSignal.any([signal, lifetime]) : (signal ?? lifetime);
  }

  #issueRecoveryFailure(issueId: string, error: unknown): void {
    if (this.#deps.lifetime?.aborted) return;
    const { board, log } = this.#deps;
    const issue = board.getIssue(issueId);
    if (issue === undefined) return;
    try {
      log.append({
        actor: { kind: "system", id: this.#deps.systemActorId },
        trust: "relay",
        type: "issue.recovery_cleanup_failed",
        projectId: issue.projectId,
        threadId: issue.threadId,
        payload: {
          issueId,
          ...(error instanceof ToolFailure && error.error.code === "timeout"
            ? { code: "timeout" }
            : {}),
        },
      });
    } catch {
      console.error("Could not record an issue recovery failure.");
    }
  }

  async #recoverSession(
    session: SessionRow,
    finish: FinishRow | null,
    started: { refs: string[]; beforePrepare: boolean } | undefined,
    prepare:
      | {
          phase: string;
          outcome: unknown;
          owner: unknown;
          actor: { kind: string; id: string };
          trust: string;
          issueId: unknown;
        }
      | undefined,
    signal: AbortSignal,
    noticeOnly = false,
    cancelHeld = false,
  ): Promise<void> {
    const { log, board } = this.#deps;
    if (finish === null && session.state === "pending" && started === undefined) return;
    const budgetIssue = board.getIssue(session.issueId);
    if (
      budgetIssue &&
      OPEN_SESSION_STATES.some((state) => state === session.state) &&
      (isRuntimeBudgetHeld(log, budgetIssue.projectId, session.id, session.issueId) ||
        (!cancelHeld &&
          finish?.outcome !== "canceled" &&
          isBudgetHeld(log, budgetIssue.projectId, session.id, session.issueId)))
    )
      return;
    const holdNotice = resultHoldNotice(finish);
    const redacted = holdNotice === REDACTED_RESULT_NOTICE;
    const preservationBlocked =
      Plan.safeParse(finish?.plan).data?.preservationBlockedHead !== undefined;
    const newUnknownHold =
      finish === null &&
      !cancelHeld &&
      started !== undefined &&
      prepare?.phase === "session.prepared" &&
      prepare.actor.kind === "worker" &&
      prepare.actor.id === session.workerId &&
      prepare.trust === "relay" &&
      prepare.issueId === session.issueId &&
      session.state !== "canceled" &&
      session.state !== "complete" &&
      session.state !== "error";
    const notice =
      holdNotice ??
      (newUnknownHold
        ? UNKNOWN_RESULT_HOLD_NOTICE
        : preservationBlocked
          ? PRESERVATION_BLOCKED_NOTICE
          : undefined);
    signal.throwIfAborted();
    const readNotice = () =>
      notice !== undefined
        ? this.#tryRecoveryNotice(session, notice)
        : finish?.retainOnly === true && finish.outcome === "error"
          ? (this.#tryRecoveryNotice(session, UNKNOWN_RESULT_HOLD_NOTICE, false) ?? undefined)
          : undefined;
    let noticeEvidence = readNotice();
    if (preservationBlocked) {
      if (notice !== PRESERVATION_BLOCKED_NOTICE)
        this.#tryRecoveryNotice(session, PRESERVATION_BLOCKED_NOTICE);
      return;
    }
    let confirmedAbsent = false;
    let handoffKey: string | undefined;
    if (prepare?.phase === "session.preparing") {
      const { workspace } = this.#deps;
      try {
        signal.throwIfAborted();
        const recordedOwner = prepare.owner;
        const issue = board.getIssue(session.issueId);
        if (issue === undefined) throw new Error("Missing recovery issue.");
        const changed =
          recordedOwner !== undefined && recordedOwner !== workspace.preparationOwner?.();
        const approved = changed ? this.#handoff(issue.projectId, issue.id, session.id) : undefined;
        const receipt = approved && board.getExternal(approved.key);
        if (
          recordedOwner !== undefined &&
          (!isPreparationOwner(recordedOwner) ||
            prepare.actor.kind !== "worker" ||
            prepare.actor.id !== session.workerId ||
            prepare.trust !== "relay" ||
            prepare.issueId !== session.issueId ||
            (changed &&
              (receipt?.result?.phase !== "approved" || receipt.inputHash !== approved?.digest)))
        ) {
          this.#eventForSession(session, "session.finalize_failed", {
            error:
              "Worker preparation remains locked. Use the original safe Runner configuration or a verified handoff. Never restore a compromised credential.",
          });
          return;
        }
        const requirePositiveEvidence =
          workspace.preparationOwner !== undefined && recordedOwner === undefined;
        if (approved) {
          confirmedAbsent =
            (await untilAborted(
              workspace.verifyHandoffSeal?.(session.id, approved.generation) ??
                Promise.resolve(false),
              signal,
            )) === true &&
            this.#handoff(issue.projectId, issue.id, session.id)?.digest === approved.digest;
          if (confirmedAbsent) handoffKey = approved.key;
        } else if (workspace.recoverInterruptedPreparation !== undefined) {
          const query = {
            projectId: issue.projectId,
            sessionId: session.id,
            types: ["session.prepare_retirement_selected"],
            latest: 1,
          };
          const readGeneration = (): string | undefined => {
            const record = log.list(query).at(-1)?.line;
            if (!record) return undefined;
            const generation = record.payload.generation;
            if (
              record.actor.kind !== "system" ||
              record.actor.id !== this.#deps.systemActorId ||
              record.trust !== "relay" ||
              record.payload.issueId !== issue.id ||
              typeof generation !== "string" ||
              generation.length === 0
            )
              throw new Error("Unverified preparation retirement selection.");
            return generation;
          };
          const generation = readGeneration();
          confirmedAbsent =
            (await untilAborted(
              workspace.recoverInterruptedPreparation(session.id, {
                ...(generation === undefined ? {} : { generation }),
                ...(requirePositiveEvidence ? { requirePositiveEvidence: true } : {}),
                recordGeneration: (selected) => {
                  signal.throwIfAborted();
                  log.transaction(() => {
                    const existing = readGeneration();
                    if (existing !== undefined) {
                      if (existing !== selected) throw new Error("Preparation generation changed.");
                      return;
                    }
                    this.#eventForSession(session, "session.prepare_retirement_selected", {
                      generation: selected,
                    });
                  });
                },
              }),
              signal,
            )) === true;
        } else if (
          !requirePositiveEvidence &&
          (await untilAborted(workspace.inspect(session.id), signal)) === null
        ) {
          signal.throwIfAborted();
          confirmedAbsent =
            (await untilAborted(workspace.running(session.id), signal)) === 0 &&
            (workspace.preparationAbsent === undefined ||
              (await untilAborted(workspace.preparationAbsent(session.id), signal)) === true);
        }
      } catch {
        confirmedAbsent = false;
        // Missing is proof only when both authenticated runner checks succeed.
        signal.throwIfAborted();
      }
      signal.throwIfAborted();
      if (!confirmedAbsent) {
        this.#eventForSession(session, "session.finalize_failed", {
          error: "Unconfirmed Worker preparation remains locked after restart.",
        });
        return;
      }
    }
    if (cancelHeld && finish?.outcome !== "canceled" && (finish?.plan || finish?.proposal)) return; // An existing effect may require reconciliation.
    const outcome =
      (cancelHeld ? "canceled" : finish?.outcome) ??
      (prepare?.phase === "session.prepare_discarded" && prepare.outcome === "canceled"
        ? "canceled"
        : undefined) ??
      (session.state === "complete" ? "done" : session.state === "canceled" ? "canceled" : "error");
    try {
      if (newUnknownHold) {
        // Commit the classification with the first finish, separately from
        // advisory activity writes. Neither a failed notice nor failed cleanup
        // should turn this interruption into a generic error on restart.
        log.transaction(() => {
          if (board.getFinish(session.id) !== undefined) return;
          board.beginFinish(session.id, "error", started?.refs ?? [], true);
          board.updateFinish(session.id, {
            proposal: { holdReason: UNKNOWN_RESULT_HOLD_REASON },
          });
        });
      }
      if (confirmedAbsent) {
        log.transaction(() => {
          if (handoffKey !== undefined) {
            if (board.getExternal(handoffKey)?.result?.phase !== "approved")
              throw new Error("Runner handoff is not available.");
            board.finishExternal(handoffKey, { phase: "consumed" });
          }
          this.#eventForSession(session, "session.prepare_discarded", { outcome, recovered: true });
        });
      }
      const result = await this.finalize(session.id, outcome, {
        unpushedRefs: started?.refs ?? [],
        signal,
        ...(prepare === undefined && started?.beforePrepare ? { preparationNotStarted: true } : {}),
        ...(cancelHeld || (finish === null && outcome === "error") ? { retainOnly: true } : {}),
        ...(confirmedAbsent || prepare?.phase === "session.prepare_discarded"
          ? { preparationDiscarded: true }
          : {}),
        ...(started?.beforePrepare && prepare === undefined ? { preparationNotStarted: true } : {}),
      });
      signal.throwIfAborted();
      if (noticeEvidence === null) noticeEvidence = readNotice();
      log.transaction(() => {
        if (
          budgetIssue &&
          isRuntimeBudgetHeld(log, budgetIssue.projectId, session.id, session.issueId)
        )
          return;
        if (!noticeOnly && result.unpushedRef !== undefined && result.headSha === null) {
          const target = this.#target(session.id);
          this.#activity(target, "recovery_retained", [
            "Recovered checked changes were preserved locally without publication.",
          ]);
        }
        const current = board.getSession(session.id);
        if (
          current !== undefined &&
          current.state !== "canceled" &&
          current.state !== "complete" &&
          current.state !== "error"
        ) {
          const target = this.#target(session.id);
          if (
            outcome === "canceled" &&
            result.verificationRejected &&
            current.finalizedAt !== null &&
            isBudgetHeld(log, target.project.id, session.id, session.issueId)
          ) {
            board.setSessionState(session.id, "canceled", this.#meta(target));
            return;
          }
          const state =
            result.publicationRefused || result.verificationRejected || result.correctionFailed
              ? "error"
              : outcome === "done"
                ? "complete"
                : outcome;
          // A narrow notice is the causal evidence for this failure. Leave
          // the state eligible for recovery if both advisory writes failed.
          if (state === "error" && notice !== undefined && noticeEvidence == null) return;
          const activity = Activity.parse({
            id: this.#deps.ids.next("acv"),
            sessionId: session.id,
            authorId: this.#deps.systemActorId,
            ...(state === "complete"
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
                  body: redacted
                    ? REDACTED_RESULT_NOTICE
                    : result.publicationRefused
                      ? publicationRefusalMessage(result.publicationRefused)
                      : "Worker finalization recovered after an interrupted engine run.",
                }),
          });
          const stored =
            activity.type === "error" && noticeEvidence == null
              ? board.addActivity(activity, this.#meta(target), "flat")
              : activity;
          const evidence =
            activity.type === "error"
              ? (noticeEvidence ??
                log.list({ sessionId: session.id, types: ["activity.created"], latest: 1 })[0]
                  ?.line)
              : log.append({
                  ...this.#meta(target),
                  type: "activity.created",
                  payload: { ...activity },
                });
          if (
            evidence === undefined ||
            ((activity.type !== "error" || noticeEvidence == null) &&
              evidence.payload.id !== stored.id)
          ) {
            throw new Error("The recovered Worker activity has no matching audit event.");
          }
          board.setSessionState(session.id, state, this.#meta(target));
          const type =
            state === "complete" ? WORKER_COMPLETED : state === "error" ? WORKER_FAILED : undefined;
          if (type !== undefined)
            log.append({
              ...this.#meta(target),
              // Recovery tracks the issue's current thread; the router derives
              // the authorized recipient from the immutable session origin.
              threadId: null,
              type,
              causedBy: evidence.id,
              payload: {
                sessionId: session.id,
                issueId: target.issue.id,
                reason: workerWakeReason(type),
              },
            });
        }
      });
    } catch (error) {
      if (error instanceof WorkerBudgetHeld) return;
      // A bundle may return after the per-issue deadline, but its durable
      // preservation decision still needs the advisory before unwinding.
      this.#deps.lifetime?.throwIfAborted();
      if (
        Plan.safeParse(board.getFinish(session.id)?.plan).data?.preservationBlockedHead !==
        undefined
      ) {
        this.#tryRecoveryNotice(session, PRESERVATION_BLOCKED_NOTICE);
        if (redacted && noticeEvidence === null) readNotice();
      }
      signal.throwIfAborted();
      log.transaction(() => {
        this.#eventForSession(session, "session.finalize_failed", {
          error:
            error instanceof ToolFailure
              ? redactSecrets(error.error.message).text
              : "Worker finalization could not resume.",
        });
      });
    }
  }

  #trackRecoveryNotice(session: SessionRow, notice: string, missing: boolean): void {
    const key = `${session.id}:${notice}`;
    const previous = this.#missingNotices.get(session.issueId);
    if (missing) {
      const pending = previous ?? new Map();
      pending.set(key, { id: session.id, notice });
      this.#missingNotices.set(session.issueId, pending);
    } else if (previous) {
      previous.delete(key);
      if (previous.size === 0) this.#missingNotices.delete(session.issueId);
    }
  }

  #tryRecoveryNotice(session: SessionRow, notice: string, create = true) {
    try {
      const evidence = this.#deps.log.transaction(() =>
        this.#recordRecoveryNotice(session.id, notice, create),
      );
      if (create) this.#trackRecoveryNotice(session, notice, false);
      return evidence;
    } catch {
      if (create) this.#trackRecoveryNotice(session, notice, true);
      console.warn("Could not record a Worker recovery notice.");
      return null;
    }
  }

  #recordRecoveryNotice(sessionId: string, notice: string, create = true) {
    const { board, log, systemActorId } = this.#deps;
    const row = board.getSession(sessionId);
    if (row === undefined) return;
    const issue = board.getIssue(row.issueId);
    if (issue === undefined) return;
    // Include existing log-only notices from earlier server versions when
    // deduplicating. Scan in small pages to account for long session histories.
    let afterSeq: number | undefined;
    for (;;) {
      const page = log.list({
        projectId: issue.projectId,
        sessionId,
        types: ["activity.created"],
        ...(afterSeq === undefined ? {} : { afterSeq }),
        limit: 100,
      });
      const existing = page.find(
        ({ line }) =>
          (line.actor.kind === "worker" || line.actor.kind === "system") &&
          line.trust === "relay" &&
          line.payload.type === "error" &&
          typeof line.payload.body === "string" &&
          line.payload.body.startsWith(notice),
      );
      if (existing !== undefined) return existing.line;
      const last = page.at(-1);
      if (!last || page.length < 100) break;
      afterSeq = last.seq;
    }
    if (!create) return;
    const activity = board.addActivity(
      { sessionId, authorId: systemActorId, type: "error", body: notice },
      this.#meta({ issue, project: { id: issue.projectId } }),
      "flat",
    );
    const evidence = log.list({
      projectId: issue.projectId,
      sessionId,
      types: ["activity.created"],
      latest: 1,
    })[0]?.line;
    if (evidence?.payload.id !== activity.id)
      throw new Error("The recovered Worker activity has no matching audit event.");
    return evidence;
  }

  async cleanupClosed(issueId: string, parent?: AbortSignal): Promise<void> {
    const signal = this.#signal(parent);
    signal?.throwIfAborted();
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
      for (const { ref, sha } of board.listUnpushed(issueId)) {
        signal?.throwIfAborted();
        const issue = eligible();
        if (issue === undefined) return;
        if (board.protectsPreservedRefFromClosedCleanup(issue, ref, sha)) continue;
        await git.drop(issue.projectId, ref);
        // A confirmed deletion can settle beyond the local recovery budget,
        // but not after this Engine has released ownership of the board.
        this.#deps.lifetime?.throwIfAborted();
        board.clearUnpushed(issueId, [ref], {
          projectId: issue.projectId,
          threadId: issue.threadId,
          actor: { kind: "system", id: this.#deps.systemActorId },
          trust: "relay",
        });
        signal?.throwIfAborted();
      }
    });
  }

  async pinPublication(
    id: string,
    resumeFrom: string | undefined,
    parent: AbortSignal,
  ): Promise<void> {
    const signal = this.#signal(parent) ?? parent;
    signal.throwIfAborted();
    const target = this.#target(id);
    if (target.row.publicationAnchor !== null) return;
    const expected = resumeFrom ?? null;
    const base = expected ?? (await this.#branchHead(target, target.base, signal));
    if (base === null) throw notFound("The project base branch");
    signal.throwIfAborted();
    this.#deps.board.pinSessionPublication(id, { expected, base });
  }

  #observeRefusal(target: Target, reason: PublicationRefusal, refs: string[] = []): void {
    this.#deps.log.transaction(() => {
      const prior = this.#deps.board.getFinish(target.row.id)?.publicationRefusal;
      // Missing restore evidence never overwrites a different disposition.
      if (reason !== "checkpoint_missing" || !prior || prior === "checkpoint_missing")
        this.#deps.board.updateFinish(target.row.id, { publicationRefusal: reason });
      this.#event(target, "session.publication_refused", {
        reason,
        refs: refs.map((ref) => redactSecrets(ref).text),
      });
      this.#activity(target, "publication_refused", [publicationRefusalMessage(reason)]);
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
    const start =
      outcome === "canceled" &&
      target.row.finalizedAt === null &&
      isBudgetHeld(log, target.project.id, id, target.issue.id)
        ? log.transaction(() => {
            const prior = board.beginFinish(id, "canceled", control.unpushedRefs ?? [], true);
            if (prior.outcome === "canceled" && (prior.retainOnly || prior.plan || prior.proposal))
              return prior;
            // Do not rewrite a plan or proposal that may describe a prior publication.
            if (prior.plan || prior.proposal)
              throw new ToolFailure(
                "conflict",
                "Prior Worker finalization requires reconciliation.",
              );
            board.updateFinish(id, { outcome: "canceled", retainOnly: true });
            return board.beginFinish(id, "canceled");
          })
        : board.beginFinish(id, outcome, control.unpushedRefs ?? [], control.retainOnly);
    if (target.row.finalizedAt !== null) {
      const plan = Plan.safeParse(start.plan);
      return {
        branch: target.branch,
        headSha: target.row.headSha,
        filesChanged: plan.success ? plan.data.filesChanged : [],
        ...(start.rejected ? { rejected: true } : {}),
        ...(plan.success && plan.data.verificationRejected ? { verificationRejected: true } : {}),
        ...(start.outcome === "done" && start.retainOnly && !plan.data?.verificationRejected
          ? { correctionFailed: true }
          : {}),
        ...(plan.success && plan.data.remoteConflict ? { remoteConflict: true } : {}),
        ...(plan.success && plan.data.publicationRefused
          ? { publicationRefused: plan.data.publicationRefused }
          : {}),
        ...(plan.success && plan.data.unpushedSha !== null ? { unpushedRef: target.unpushed } : {}),
      };
    }
    if (Plan.safeParse(start.plan).data?.preservationBlockedHead !== undefined)
      throw new PreservationLimit();
    if (control.preparationDiscarded || control.preparationNotStarted) {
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
        this.#assertRuntimeNotHeld(target);
        board.updateFinish(id, { plan: { ...empty } });
        if (!control.deferRelease)
          board.finalizeSession(id, this.#meta(target), { headSha: null, filesChanged: [] });
      });
      return { branch: target.branch, headSha: null, filesChanged: [] };
    }
    await this.#quiet(target, control.signal);
    control.signal?.throwIfAborted();
    let plan: Plan;
    if (start.plan !== null) {
      plan = Plan.parse(start.plan);
    } else {
      // An internal policy marker can coexist with an existing proposal, but
      // does not by itself provide any checked candidate or publication evidence.
      let proposal = start.proposal;
      if (
        start.retainOnly &&
        (proposal?.holdReason === REDACTED_RESULT_REASON ||
          proposal?.holdReason === UNKNOWN_RESULT_HOLD_REASON)
      ) {
        const { holdReason: _holdReason, ...original } = proposal;
        proposal = Object.keys(original).length === 0 ? null : original;
      }
      const prior = proposal === null ? undefined : Proposal.parse(proposal);
      if (prior !== undefined && prior.checkedFiles !== undefined) {
        plan = await this.#recoverProposal(target, prior, control.signal);
      } else {
        // Never accept a moving branch as the trusted scan base. Legacy
        // sessions have no lease proof and may only create an absent branch.
        const anchor = prior ?? target.row.publicationAnchor;
        const remote = anchor?.expected ?? null;
        const baseSha =
          anchor?.base ?? (await this.#branchHead(target, target.base, control.signal));
        if (baseSha === null) throw notFound("The project base branch");
        control.signal?.throwIfAborted();
        // A previous attempt can retain a ref before the board transaction.
        const unpushed = await git.retained(target.project.id, target.unpushed);
        control.signal?.throwIfAborted();
        if (unpushed !== null) {
          const reset = anchor?.base;
          if (
            reset === undefined ||
            (await git.retained(target.project.id, target.reset)) !== reset
          ) {
            this.#observeRefusal(target, "checkpoint_missing", [target.reset]);
            throw new CheckpointMissing();
          }
          plan = {
            headSha: null,
            filesChanged: [],
            resetHead: reset,
            unpushedSha: unpushed,
            consume: false,
            ...(start.publicationRefusal === null ||
            start.publicationRefusal === "checkpoint_missing"
              ? {}
              : { publicationRefused: start.publicationRefusal }),
          };
        } else {
          try {
            plan = await this.#plan(target, start, remote, baseSha, control, prior);
          } catch (error) {
            if (!(error instanceof VerificationLimit)) throw error;
            control.signal?.throwIfAborted();
            // A verification limit is not an authorization to publish unchecked work.
            // Release only after the runner confirms removal of this preparation's artifacts.
            plan = {
              headSha: null,
              filesChanged: [],
              resetHead: null,
              unpushedSha: null,
              consume: false,
              verificationRejected: "limit",
            };
            log.transaction(() => {
              board.updateFinish(id, { plan: { ...plan }, retainOnly: true, rejected: true });
              this.#event(target, "session.verification_rejected", { code: "limit" });
              this.#activity(target, "verification_rejected", [
                "Git verification limits were exceeded; unverified work was intentionally discarded, without publication or a retained ref.",
              ]);
            });
          }
        }
      }
      control.signal?.throwIfAborted();
      board.updateFinish(id, { plan: { ...plan } });
    }

    if (plan.unpushedSha !== null && plan.headSha !== null) {
      plan = { ...plan, headSha: null, consume: false };
      board.updateFinish(id, { plan: { ...plan } });
    }

    this.#assertRuntimeNotHeld(target);
    if (plan.verificationRejected) {
      // Keep the rejected plan durable before cleanup so a restart between
      // cleanup and release does not need to inspect the removed workspace.
      await workspace.discardPreparation(target.row.id);
      control.signal?.throwIfAborted();
    }
    if (plan.resetHead !== null) {
      const persistent = board.beginFinish(id, outcome);
      const reset = plan.resetSource === "candidate" ? target.candidate : target.reset;
      if ((await git.retained(target.project.id, reset)) !== plan.resetHead) {
        // This is a failed restore attempt, not a change to the verified plan.
        this.#observeRefusal(target, "checkpoint_missing", [reset]);
        throw new CheckpointMissing();
      }
      try {
        const seed = await git.seed(target.project.id, reset, plan.resetHead);
        control.signal?.throwIfAborted();
        this.#assertRuntimeNotHeld(target);
        await workspace.restore(
          {
            sessionId: id,
            issueId: target.issue.id,
            branch: target.branch,
            head: plan.resetHead,
            recreate: persistent.rejected,
            seed,
          },
          () => {
            control.signal?.throwIfAborted();
            this.#assertRuntimeNotHeld(target);
          },
        );
        control.signal?.throwIfAborted();
        const restored = await workspace.inspect(id);
        control.signal?.throwIfAborted();
        if (
          restored === null ||
          restored.branch !== target.branch ||
          restored.head !== plan.resetHead ||
          restored.dirtyPaths.length !== 0
        )
          throw new CheckpointMissing();
      } catch (error) {
        if (error instanceof CheckpointMissing)
          this.#observeRefusal(target, "checkpoint_missing", [reset]);
        throw error;
      }
      if (
        board.getFinish(id)?.publicationRefusal === "checkpoint_missing" &&
        plan.publicationRefused !== "checkpoint_missing"
      ) {
        board.updateFinish(id, { publicationRefusal: plan.publicationRefused ?? null });
      }
    }
    control.signal?.throwIfAborted();
    await this.#quiet(target, control.signal);
    control.signal?.throwIfAborted();
    const preparingSeq = this.#verifiedRunnerPreparation(target);
    const runnerEvidence =
      preparingSeq === undefined ? {} : { verifiedRunnerPreparingSeq: preparingSeq };
    await git.purge?.(id);
    control.signal?.throwIfAborted();
    // Recheck the actual PR-facing ref; never turn a moved remote ref into
    // a verified Worker result or release a branch with an unrecorded plan.
    if (
      !(board.getFinish(id)?.retainOnly ?? start.retainOnly) &&
      plan.unpushedSha === null &&
      !plan.remoteConflict
    ) {
      const current = await this.#branchHead(target, target.branch, control.signal);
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
        control.signal?.throwIfAborted();
        if (
          board.preservedDiscardState(
            target.project.id,
            target.issue.id,
            retained.ref,
            retained.sha,
          ) !== "none"
        )
          continue;
        const proof = plan.consumedProof ?? [];
        if (proof.some((item) => item.ref === retained.ref && item.sha === retained.sha)) {
          // Reconcile a crash after the Git removal but before the row update.
          if (current === null)
            board.clearUnpushed(target.issue.id, [retained.ref], this.#meta(target));
          else if (current === retained.sha) {
            await git.drop(target.project.id, retained.ref);
            control.signal?.throwIfAborted();
            board.clearUnpushed(target.issue.id, [retained.ref], this.#meta(target));
          }
        } else if (
          current === retained.sha &&
          (await git.isAncestor(target.project.id, retained.sha, confirmedHead))
        ) {
          control.signal?.throwIfAborted();
          plan = { ...plan, consumedProof: [...proof, { ref: retained.ref, sha: retained.sha }] };
          board.updateFinish(id, { plan: { ...plan } });
          await git.drop(target.project.id, retained.ref);
          control.signal?.throwIfAborted();
          board.clearUnpushed(target.issue.id, [retained.ref], this.#meta(target));
        }
      }
    }
    control.signal?.throwIfAborted();
    log.transaction(() => {
      this.#assertRuntimeNotHeld(target);
      if (plan.unpushedSha !== null)
        board.recordUnpushed(target.issue.id, target.unpushed, plan.unpushedSha);
      if (!control.deferRelease) {
        board.finalizeSession(id, this.#meta(target), {
          ...runnerEvidence,
          headSha: plan.headSha,
          filesChanged: plan.filesChanged,
          ...(plan.unpushedSha === null ? {} : { unpushedRef: target.unpushed }),
          ...(plan.remoteConflict ? { remoteConflict: true } : {}),
          ...(plan.publicationRefused ? { publicationRefused: plan.publicationRefused } : {}),
        });
      }
    });
    if (!control.deferRelease) await this.cleanupReleasedSession(id, control.signal);
    return {
      ...runnerEvidence,
      branch: target.branch,
      headSha: plan.headSha,
      filesChanged: plan.filesChanged,
      ...(board.getFinish(id)?.rejected ? { rejected: true } : {}),
      ...(plan.verificationRejected ? { verificationRejected: true } : {}),
      ...(outcome === "done" && board.getFinish(id)?.retainOnly && !plan.verificationRejected
        ? { correctionFailed: true }
        : {}),
      ...(plan.remoteConflict ? { remoteConflict: true } : {}),
      ...(plan.publicationRefused ? { publicationRefused: plan.publicationRefused } : {}),
      ...(plan.unpushedSha === null ? {} : { unpushedRef: target.unpushed }),
    };
  }

  async #recoverProposal(
    target: Target,
    prior: z.infer<typeof Proposal>,
    signal?: AbortSignal,
  ): Promise<Plan> {
    const { git } = this.#deps;
    const projectId = target.project.id;
    if (
      (await git.retained(projectId, target.candidate)) !== prior.candidate ||
      (await git.retained(projectId, target.reset)) !== prior.base
    ) {
      this.#observeRefusal(target, "checkpoint_missing", [target.candidate, target.reset]);
      throw new CheckpointMissing();
    }
    signal?.throwIfAborted();
    const repositoryMismatch =
      this.#deps.board.getFinish(target.row.id)?.publicationRefusal === "repository_mismatch";
    if (prior.preflightConflict || repositoryMismatch) {
      await git.retainCheckpoint(projectId, target.candidate, target.unpushed, prior.candidate);
      this.#deferred(target, repositoryMismatch ? "repository_mismatch" : "push_not_confirmed");
      return {
        headSha: null,
        ...(prior.preflightConflict ? { remoteConflict: true } : {}),
        ...(repositoryMismatch ? { publicationRefused: "repository_mismatch" as const } : {}),
        filesChanged: [],
        resetHead: prior.base,
        resetSource: "reset",
        unpushedSha: prior.candidate,
        consume: false,
      };
    }
    const current = await this.#branchHead(target, target.branch, signal);
    signal?.throwIfAborted();
    if (current === prior.candidate) {
      const priorRefusal = this.#deps.board.getFinish(target.row.id)?.publicationRefusal;
      if (
        priorRefusal === "push_outcome_unknown" ||
        (priorRefusal === "checkpoint_missing" && !prior.rebuild)
      )
        this.#deps.board.updateFinish(target.row.id, { publicationRefusal: null });
      return {
        headSha: prior.candidate,
        filesChanged: prior.checkedFiles ?? [],
        resetHead: prior.rebuild ? prior.candidate : null,
        resetSource: "candidate",
        unpushedSha: null,
        consume: true,
      };
    }
    if (current === prior.expected) this.#observeRefusal(target, "push_outcome_unknown");
    await git.retainCheckpoint(projectId, target.candidate, target.unpushed, prior.candidate);
    this.#deferred(target, "push_not_confirmed");
    return {
      headSha: null,
      ...(current === prior.expected
        ? { publicationRefused: "push_outcome_unknown" as const }
        : { remoteConflict: true }),
      filesChanged: [],
      resetHead: prior.base,
      resetSource: "reset",
      unpushedSha: prior.candidate,
      consume: false,
    };
  }

  /** Checkpoints are dropped only after the terminal transaction commits, with durable retry. */
  async cleanupReleasedSession(id: string, parent?: AbortSignal): Promise<void> {
    const signal = this.#signal(parent);
    signal?.throwIfAborted();
    const { board, git } = this.#deps;
    const row = board.getSession(id);
    if (row === undefined || row.finalizedAt === null || !row.writes) return;
    const issue = board.getIssue(row.issueId);
    if (issue === undefined) return;
    try {
      if (board.getFinish(id)?.checkpointsPending) {
        signal?.throwIfAborted();
        await git.drop(issue.projectId, `refs/cow/reset/${id}`);
        signal?.throwIfAborted();
        await git.drop(issue.projectId, `refs/cow/candidate/${id}`);
        signal?.throwIfAborted();
        board.updateFinish(id, { checkpointsPending: false });
      }
      await this.cleanupClosed(issue.id, signal);
    } catch {
      signal?.throwIfAborted();
      try {
        this.#eventForSession(row, "session.cleanup_pending", {});
      } catch {
        console.error("Could not record pending Worker checkpoint cleanup.");
      }
    }
  }

  #deferred(
    target: Target,
    reason: "push_not_confirmed" | "model_failed" | "repository_mismatch" | "publication_disabled",
  ): void {
    this.#event(target, "session.push_deferred", { ref: target.unpushed, reason });
    this.#activity(target, "push_deferred", [
      target.unpushed,
      reason === "model_failed"
        ? "The model reported failure; checked work was retained without a push."
        : reason === "publication_disabled"
          ? "Publication is disabled; checked work was retained without a push."
          : reason === "repository_mismatch"
            ? "Publication refused: the push URL does not match the repository host."
            : "The host did not confirm the push.",
    ]);
  }

  #publicationRepository(repo: string): RepositoryIdentity | undefined {
    try {
      return this.#deps.repo.repositoryIdentity?.(repo);
    } catch (error) {
      if (error instanceof RepoHostError) throw new RepositoryIdentityMismatch();
      throw error;
    }
  }

  async #plan(
    target: Target,
    progress: FinishRow,
    remote: string | null,
    base: string,
    control: FinishControl,
    legacyProposal?: z.infer<typeof Proposal>,
  ): Promise<Plan> {
    const { board, workspace, git } = this.#deps;
    const repairs = this.#deps.repairAttempts ?? 2;
    let retainOnly = progress.retainOnly;
    const canRepair = () =>
      !retainOnly && progress.outcome === "done" && control.repair !== undefined;
    let repairCount = 0;
    let rejectedPreviously = progress.rejected;
    while (true) {
      control.signal?.throwIfAborted();
      // First inspect for cleanup without treating a dirty index as an
      // authorization to export or publish. Verification after cleanup stays strict.
      let state = await workspace.inspect(target.row.id, false);
      control.signal?.throwIfAborted();
      if (state === null)
        throw new ToolFailure("not_found", "The worker workspace is missing before inspection.");
      this.#paired(target, state.branch);
      if (state.dirtyPaths.length > 0) {
        if (canRepair() && repairCount < repairs) {
          repairCount++;
          retainOnly = await this.#repair(
            target,
            control,
            "Finish or remove uncommitted changes in the issue workspace. Commit only work that is in the stated issue scope. Do not push.",
          );
          continue;
        }
        this.#assertRuntimeNotHeld(target);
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
      let refused: PublicationRefusal | undefined = progress.publicationRefusal ?? undefined;
      const requiredRefs = new Set(progress.consumed);
      const recorded = new Map(
        board.listUnpushed(target.issue.id).map(({ ref, sha }) => [ref, sha]),
      );
      const missing: string[] = [];
      for (const ref of requiredRefs) {
        const expected = recorded.get(ref);
        if (expected === undefined || (await git.retained(target.project.id, ref)) !== expected)
          missing.push(ref);
      }
      if (missing.length > 0) {
        refused ??= "checkpoint_missing";
        this.#observeRefusal(target, "checkpoint_missing", missing);
      } else if (requiredRefs.size > 0 && refused === "checkpoint_missing") {
        // These exact retained refs are usable again; this was a temporary refusal.
        this.#deps.board.updateFinish(target.row.id, { publicationRefusal: null });
        refused = undefined;
      }
      if (state.head === base && !rejectedPreviously) {
        // Even a no-change release must attest the index, not just see a clean status.
        const verified = await workspace.inspect(target.row.id, true);
        control.signal?.throwIfAborted();
        if (verified === null || verified.head !== base || verified.dirtyPaths.length > 0) {
          throw new ToolFailure(
            "conflict",
            "The Worker workspace could not be verified at its base.",
          );
        }
        this.#paired(target, verified.branch);
        return {
          headSha: retainOnly || refused !== undefined ? null : remote,
          filesChanged: [],
          resetHead: null,
          unpushedSha: null,
          consume: false,
          ...(refused === undefined ? {} : { publicationRefused: refused }),
        };
      }
      const bundle = await verification(async () => {
        try {
          return await workspace.bundle(target.row.id, target.branch);
        } catch (error) {
          if (!(error instanceof PreservationLimit)) throw error;
          this.#deps.log.transaction(() => {
            this.#deps.board.updateFinish(target.row.id, {
              plan: {
                headSha: null,
                filesChanged: [],
                resetHead: null,
                unpushedSha: null,
                consume: false,
                preservationBlockedHead: state.head,
              },
            });
            this.#event(target, "session.preservation_blocked", {
              head: state.head,
              reason: "full_bundle_limit",
              operatorRequired: true,
            });
            this.#activity(target, "preservation_blocked", [error.error.message]);
          });
          throw error;
        }
      });
      control.signal?.throwIfAborted();
      const quarantine = await verification(() =>
        git.inspect({
          projectId: target.project.id,
          sessionId: target.row.id,
          branch: target.branch,
          from: base,
          head: state.head,
          bundle,
        }),
      );
      let instruction: string | undefined;
      try {
        control.signal?.throwIfAborted();
        let accepted = base;
        for (const sha of await verification(() => quarantine.commits())) {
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
            if (canRepair() && repairCount < repairs) {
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
          let publication: {
            pushed: boolean;
            headSha: string | null;
            remoteConflict?: true;
            unconfirmed?: true;
          } = { pushed: false, headSha: retainOnly ? null : remote };
          let recovery: string | null = null;
          if (accepted !== base) {
            if (!retainOnly && refused === undefined && legacyProposal !== undefined) {
              // Old proposals did not persist checked file evidence. Re-scan
              // only to validate the original candidate, never send a second push.
              const observed = await this.#branchHead(target, target.branch, control.signal);
              if (accepted === legacyProposal.candidate && observed === legacyProposal.candidate) {
                await quarantine.keep(target.candidate, accepted);
                publication = { pushed: true, headSha: accepted };
              } else if (observed !== legacyProposal.expected) {
                this.#event(target, "session.remote_conflict", {
                  verifiedHead: legacyProposal.expected,
                });
                publication = { pushed: false, headSha: null, remoteConflict: true };
              } else {
                publication = { pushed: false, headSha: null, unconfirmed: true };
              }
              if (!publication.pushed) await quarantine.keep(target.reset, base);
            } else if (
              !retainOnly &&
              refused === undefined &&
              this.#deps.publicationEnabled !== false
            ) {
              try {
                const repository = this.#publicationRepository(target.repo);
                quarantine.validatePush(target.project, repository);
                await quarantine.keep(target.candidate, accepted);
                control.signal?.throwIfAborted();
                await quarantine.keep(target.reset, base);
                control.signal?.throwIfAborted();
                publication = await this.#push(
                  target,
                  quarantine,
                  remote,
                  accepted,
                  repository,
                  (preflightConflict) =>
                    board.updateFinish(target.row.id, {
                      proposal: {
                        base,
                        expected: remote,
                        candidate: accepted,
                        checkedFiles: changed,
                        rebuild: rejectedPreviously,
                        ...(preflightConflict ? { preflightConflict: true } : {}),
                      },
                    }),
                  control.signal,
                );
              } catch (error) {
                if (!(error instanceof RepositoryIdentityMismatch)) throw error;
                refused = "repository_mismatch";
                this.#observeRefusal(target, refused);
                publication = { pushed: false, headSha: null };
              }
            }
            control.signal?.throwIfAborted();
            if (publication.unconfirmed) {
              refused = "push_outcome_unknown";
              this.#observeRefusal(target, refused);
            }
            if (!publication.pushed) {
              if (
                retainOnly ||
                this.#deps.publicationEnabled === false ||
                (refused !== undefined && refused !== "push_outcome_unknown")
              )
                await quarantine.keep(target.reset, base);
              control.signal?.throwIfAborted();
              await quarantine.keep(target.unpushed, accepted);
              control.signal?.throwIfAborted();
              recovery = accepted;
              this.#deferred(
                target,
                refused === "repository_mismatch"
                  ? "repository_mismatch"
                  : retainOnly
                    ? "model_failed"
                    : this.#deps.publicationEnabled === false
                      ? "publication_disabled"
                      : "push_not_confirmed",
              );
            }
          } else if (rejectedPreviously) {
            await quarantine.keep(target.reset, base);
          }
          const restore = rejectedPreviously || (accepted !== base && !publication.pushed);
          return {
            headSha: refused === undefined ? publication.headSha : null,
            filesChanged: publication.pushed ? changed : [],
            resetHead: restore ? (publication.pushed ? accepted : base) : null,
            ...(restore ? { resetSource: publication.pushed ? "candidate" : "reset" } : {}),
            ...(publication.remoteConflict ? { remoteConflict: true } : {}),
            ...(refused ? { publicationRefused: refused } : {}),
            unpushedSha: recovery,
            consume: publication.pushed,
          };
        }
      } finally {
        await quarantine.close();
      }
      repairCount++;
      retainOnly = await this.#repair(target, control, instruction);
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
    if (commit.invalidPathEncoding) return { rule: "path_encoding", files: [] };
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

  async #branchHead(target: Target, branch: string, signal?: AbortSignal): Promise<string | null> {
    signal?.throwIfAborted();
    const result = hostCall(() => this.#deps.repo.branchHead(target.repo, branch));
    return signal === undefined ? result : untilAborted(result, signal);
  }

  #assertRuntimeNotHeld(target: Target): void {
    if (isRuntimeBudgetHeld(this.#deps.log, target.project.id, target.row.id, target.issue.id))
      throw new WorkerBudgetHeld("budget_stop_requested");
  }

  async #push(
    target: Target,
    quarantine: Quarantine,
    expected: string | null,
    sha: string,
    repository: RepositoryIdentity | undefined,
    persistProposal: (preflightConflict: boolean) => void,
    signal?: AbortSignal,
  ): Promise<{
    pushed: boolean;
    headSha: string | null;
    remoteConflict?: true;
    unconfirmed?: true;
  }> {
    signal?.throwIfAborted();
    const actual = await this.#branchHead(target, target.branch, signal);
    this.#assertRuntimeNotHeld(target);
    if (actual !== expected) {
      signal?.throwIfAborted();
      persistProposal(true);
      this.#event(target, "session.remote_conflict", { verifiedHead: expected });
      return { pushed: false, headSha: null, remoteConflict: true };
    }
    // A failed preflight has no external effect. Fence only once the read
    // succeeds and the dispatch is imminent, never after issuing the push.
    signal?.throwIfAborted();
    persistProposal(false);
    try {
      await untilAborted(
        quarantine.push(target.project, target.branch, sha, expected, repository),
        signal,
      );
    } catch (error) {
      if (error instanceof RepositoryIdentityMismatch) throw error;
      // An exception after dispatch is not proof that Git made no mutation.
    }
    signal?.throwIfAborted();
    try {
      const after = await this.#branchHead(target, target.branch, signal);
      if (after === sha) return { pushed: true, headSha: sha };
      if (after !== expected) {
        this.#event(target, "session.remote_conflict", { verifiedHead: expected });
        return { pushed: false, headSha: null, remoteConflict: true };
      }
    } catch {
      signal?.throwIfAborted();
    }
    return { pushed: false, headSha: null, unconfirmed: true };
  }

  #verifiedRunnerPreparation(target: Target): number | undefined {
    try {
      const owner = this.#deps.workspace.preparationOwner?.();
      if (!isPreparationOwner(owner)) return undefined;
      const record = this.#deps.log
        .list({
          projectId: target.project.id,
          sessionId: target.row.id,
          types: ["session.preparing"],
          latest: 1,
        })
        .at(-1);
      // The scoped event sequence identifies the exact server preparation generation.
      if (
        record?.line.actor.kind === "worker" &&
        record.line.actor.id === target.row.workerId &&
        record.line.trust === "relay" &&
        record.line.payload.issueId === target.issue.id &&
        record.line.payload.runnerOwnerFingerprint === owner
      )
        return record.seq;
    } catch {
      // Unavailable ownership proof must not change normal release behavior.
    }
  }

  async #quiet(target: Target, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    const clock = new AbortController();
    const timeout = delay(this.#deps.cleanupMs ?? 5_000, undefined, { signal: clock.signal }).then(
      () => {
        throw new ToolFailure("timeout", "Could not verify that Worker tools stopped.");
      },
    );
    const cleanup = async () => {
      await this.#deps.workspace.stopAll(target.row.id);
      signal?.throwIfAborted();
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

  async #repair(target: Target, control: FinishControl, instruction: string): Promise<boolean> {
    control.signal?.throwIfAborted();
    let retainOnly = false;
    try {
      retainOnly = (await control.repair?.(instruction)) === "retain_only";
    } catch (error) {
      control.signal?.throwIfAborted();
      if (error instanceof RepairCleanupFailure || error instanceof WorkerBudgetHeld) throw error;
      retainOnly = true;
      this.#activity(target, "repair_stopped", [
        "The Worker did not finish the requested correction.",
      ]);
    }
    control.signal?.throwIfAborted();
    if (retainOnly) {
      this.#deps.board.updateFinish(target.row.id, { retainOnly: true });
      this.#event(target, "session.correction_failed", {});
    }
    await this.#quiet(target);
    return retainOnly;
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

  #meta(target: { issue: Pick<IssueRow, "threadId">; project: Pick<ProjectRow, "id"> }) {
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
      ((thread !== undefined && (action === "commit_rejected" || action === "push_deferred")) ||
        action === "recovery_retained" ||
        action === "verification_rejected" ||
        action === "preservation_blocked")
    ) {
      const recipients = [
        ...(thread === undefined
          ? []
          : [{ kind: "orchestrator" as const, id: thread.orchestratorId }]),
        { kind: "human" as const, id: target.project.ownerId },
      ];
      for (const to of recipients) {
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

class VerificationLimit extends Error {}

async function verification<T>(check: () => Promise<T>): Promise<T> {
  try {
    return await check();
  } catch (error) {
    if (error instanceof PreservationLimit) throw error;
    if (error instanceof ToolFailure && error.error.code === "limit") {
      throw new VerificationLimit(error.error.message);
    }
    throw error;
  }
}

async function withRecoveryBudget(
  millis: number,
  work: (signal: AbortSignal) => Promise<void>,
): Promise<void> {
  const controller = new AbortController();
  const timer = setTimeout(
    () =>
      controller.abort(new ToolFailure("timeout", "Issue recovery did not finish in time.", true)),
    millis,
  );
  try {
    await untilAborted(work(controller.signal), controller.signal);
  } finally {
    clearTimeout(timer);
  }
}

async function untilAborted<T>(pending: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (signal === undefined) return pending;
  let abort = () => {};
  try {
    const aborted = new Promise<never>((_, reject) => {
      abort = () => reject(signal.reason);
      if (signal.aborted) abort();
      else signal.addEventListener("abort", abort, { once: true });
    });
    return await Promise.race([pending, aborted]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}
