import { createHash, randomUUID } from "node:crypto";
import { checkDecisionAnswer, type NameDetector, redactSecrets } from "@cow-harness/policy";
import {
  MessageEnvelope,
  type ModelAssignmentChange,
  RoleSpec,
  ToolError,
} from "@cow-harness/protocol";
import { DecisionAnswerModelUnavailable, recoverDecisionOutbox } from "./agents/decision-outbox.js";
import { runMove } from "./agents/move.js";
import { Router, Scheduler } from "./agents/scheduler.js";
import { WakeStore } from "./agents/wakes.js";
import {
  type ActorRow,
  Board,
  type ChangeMeta,
  ENGINE_SYSTEM_HANDLE,
  type IssueRow,
  type ProjectRow,
  type ThreadRow,
} from "./board.js";
import { type Clock, systemClock } from "./clock.js";
import { type OpenedDatabase, openDatabase } from "./db/open.js";
import { ReadOwnership } from "./db/read-ownership.js";
import {
  consumeReadReentry,
  inspectReadReentry,
  type ReadReentryRequest,
  reserveReadReentry,
} from "./db/read-recovery.js";
import { appendDecisionMemory } from "./decision-memory.js";
import { EventLog } from "./events/log.js";
import { IdGenerator, type IdSource, systemIdSource } from "./ids.js";
import { mergeNeedsReconciliation, observedMerge, reviewChecks } from "./merge-review.js";
import { Messages } from "./messages.js";
import {
  type AssignmentConfirmation,
  type AssignmentDefaults,
  type BalanceSource,
  type GroupInput,
  ModelAssignments,
} from "./models/assignments.js";
import { type ModelCatalog, ModelConnector } from "./models/connector.js";
import type { PlanId } from "./models/plans.js";
import {
  type ExternalMessenger,
  type RepoHost,
  unconnectedWorkers,
  type WorkerGateway,
  WorkerStartRejected,
} from "./ports.js";
import { createIssuePullRefresh } from "./repositories/pull-refresh.js";
import { effectKey, hostCall, projectRepo } from "./repositories/tools.js";
import { roleSpec } from "./settings.js";
import {
  drainBoardDispatches,
  recoverInterruptedBoardDispatches,
  recoverReservedBoardDispatches,
} from "./tools/board-dispatch.js";
import { preparePostMentions } from "./tools/board-post.js";
import { notFound, ToolFailure } from "./tools/errors.js";
import { createHandlers, decisionRecord } from "./tools/handlers.js";
import { ToolRunner } from "./tools/runner.js";
import {
  prepareWorkerCall,
  type WorkerCallDeps,
  type WorkerResume,
} from "./tools/worker-dispatch.js";
import {
  bindBudgetHolds,
  isBudgetHeld,
  isRuntimeBudgetHeld,
  WorkerBudgetHeld,
} from "./workers/budget-hold.js";
import { attachBudgetMonitoring } from "./workers/budgets.js";
import { EngineGit, type EngineGitOptions } from "./workers/engine-git.js";
import type { FinalizationGit, FinalizationWorkspace } from "./workers/finalization-ports.js";
import { WorkerFinalizer } from "./workers/finalize.js";
import { BuiltinWorkers } from "./workers/loop.js";
import { PreservedRefs } from "./workers/preserved-refs.js";
import { attachProjectBudgetMonitoring } from "./workers/project-budget.js";
import { cancelBudgetHeldRead, type HeldCancelRequest } from "./workers/project-budget-resume.js";
import { recoverEphemeralReads } from "./workers/read-runtime-recovery.js";
import { attachRepeatedFailureMonitoring } from "./workers/repeated-failures.js";
import {
  type LegacyWriteWorkspaceAbsent,
  type RecoveredReadStop,
  recoverInterruptedDispatches,
  recoverLostReadRuntimes,
} from "./workers/unstarted.js";
import { attachStaleWorkerMonitoring } from "./workers/watchdog.js";
import type { WorkerWorkspace } from "./workers/workspace.js";
import { fenceFinalizationWorkspace, fenceWorkspace } from "./workers/workspace-fence.js";

export type { FinalizationGit, FinalizationWorkspace } from "./workers/finalization-ports.js";
export { BuiltinWorkers, EngineGit, WorkerFinalizer };

export interface EngineOptions {
  /** SQLite file, or ":memory:". */
  databasePath: string;
  /** The model for each role; the engine calls them only through its model connector. */
  models: ModelCatalog;
  enabledPlans?: ReadonlySet<PlanId>;
  journalReadWorkers?: boolean;
  defaults: AssignmentDefaults;
  workers?: WorkerGateway;
  /** Authenticated runner stop for an owned read session after engine restart. */
  stopRecoveredRead?: RecoveredReadStop;
  /** True only if authenticated inspection confirms neither workspace nor process exists. */
  legacyWriteWorkspaceAbsent?: LegacyWriteWorkspaceAbsent;
  /** Single engine deployment: retire borrowed read sessions from its previous process. */
  recoverEphemeralReadRuntime?: boolean;
  /** Hold both new Worker dispatch and queued dispatch during operator recovery. */
  pauseWorkerDispatch?: boolean;
  /** Only for deployment adapters that cannot safely prepare writable workspaces. */
  readOnlyWorkers?: {
    workspace(board: Board): WorkerWorkspace;
    requireStart(writes: boolean): void;
  };
  finalization?: {
    workspace: FinalizationWorkspace | ((board: Board, log: EventLog) => FinalizationWorkspace);
    requireStart?(writes: boolean): void;
    publicationEnabled?: boolean;
    git: FinalizationGit | EngineGitOptions;
  };
  repo: RepoHost;
  external?: ExternalMessenger;
  clock?: Clock;
  /** Randomness for ids; tests pass a fixed source. */
  random?: IdSource["random"];
  /** Model replies allowed in a single Coordinator or Orchestrator turn. */
  maxSteps?: number;
  maxAgentChain?: number;
  /** Optional P5 detector used before persisting decision memory. */
  decisionMemoryNameDetector?: NameDetector;
}

const DISPATCH_RECOVERY_RETRY_MIN_MS = 100;
const DISPATCH_RECOVERY_RETRY_MAX_MS = 5000;

/**
 * The engine core (02 §2): the event log, the board tables, messages with
 * trust attached, the tool runner with policies, and the Coordinator and
 * Orchestrator moves. People reach it through the methods below (the HTTP API
 * calls them); agents reach it only through tools.
 */
export class Engine {
  readonly database: OpenedDatabase;
  readonly clock: Clock;
  readonly ids: IdGenerator;
  readonly log: EventLog;
  readonly board: Board;
  readonly messages: Messages;
  readonly connector: ModelConnector;
  readonly assignments: ModelAssignments;
  readonly tools: ToolRunner;
  readonly scheduler: Scheduler;
  readonly system: ActorRow;
  readonly #detach: () => void;
  readonly #detachWakePreparation: () => void;
  readonly #detachProjectBudget: () => void;
  readonly #builtin: BuiltinWorkers | undefined;
  readonly #recovery: Promise<void>;
  readonly #cleanup = new Set<Promise<void>>();
  readonly #workers: WorkerGateway;
  readonly reserveReadReentry: (
    request: ReadReentryRequest,
  ) => ReturnType<typeof reserveReadReentry>;
  readonly inspectReadReentry: (
    request: ReadReentryRequest,
    generation: number,
  ) => ReturnType<typeof inspectReadReentry>;
  readonly consumeReadReentry: (
    proof: object,
    signal: AbortSignal,
  ) => ReturnType<typeof consumeReadReentry>;
  readonly cancelBudgetHeldRead: (
    request: HeldCancelRequest,
  ) => ReturnType<typeof cancelBudgetHeldRead>;
  readonly registerRecoveredReadStop: (stop: RecoveredReadStop) => void;
  readonly #resumeWorker: WorkerResume | undefined;
  readonly #repo: RepoHost;
  readonly refreshIssuePulls: ReturnType<typeof createIssuePullRefresh>;
  readonly #decisionMemoryNameDetector: NameDetector | undefined;
  readonly preservedRefs: PreservedRefs;
  readonly approveRunnerHandoff?: WorkerFinalizer["approveRunnerHandoff"];
  readonly #dispatchBootId = randomUUID();
  readonly #dispatchPaused: boolean;
  readonly #dispatchCanSend = () =>
    !this.#dispatchPaused && this.#dispatchRecovered && !this.#dispatchClosed;
  #dispatchRecovery: Promise<void> | undefined;
  #dispatchRecovered = false;
  #dispatchReservationsScanned = false;
  readonly #dispatchReservationRechecks = new Set<string>();
  readonly #dispatchRecoveryAbort = new AbortController();
  readonly #finalizationFence = new AbortController();
  #dispatchRecoveryTimer: ReturnType<typeof setTimeout> | undefined;
  #dispatchRecoveryBackoff = DISPATCH_RECOVERY_RETRY_MIN_MS;
  #drain: Promise<void> | undefined;
  #drainRequested = false;
  readonly #budgetDrainProjects = new Set<string>();
  #dispatchClosed = false;
  #closing: Promise<void> | undefined;

  constructor(options: EngineOptions) {
    this.#repo = options.repo;
    this.#dispatchPaused = options.pauseWorkerDispatch === true;
    this.#decisionMemoryNameDetector = options.decisionMemoryNameDetector;
    this.clock = options.clock ?? systemClock;
    const clock = this.clock;
    this.ids = new IdGenerator({
      now: () => clock.now(),
      random: options.random ?? systemIdSource.random,
    });
    this.connector = new ModelConnector(
      options.models,
      this.clock,
      options.enabledPlans,
      options.journalReadWorkers ? () => this.database.sqlite : undefined,
    );
    for (const target of ["coordinator", "orchestrator"] as const) {
      if (!this.connector.has(options.defaults[target])) {
        throw new Error(`The default ${target} model is not registered with the model connector.`);
      }
    }
    this.database = openDatabase(options.databasePath, { engineLease: true });
    const startupCleanup: (() => void)[] = [];
    try {
      this.log = new EventLog(this.database, this.ids, this.clock);
      this.board = new Board(this.database.db, this.log, this.ids, this.clock);
      this.refreshIssuePulls = createIssuePullRefresh({
        board: this.board,
        log: this.log,
        host: this.#repo,
        clock: this.clock,
        requireMember: (projectId, personId) => this.requireMember(projectId, personId),
      });
      this.messages = new Messages(this.log, this.ids, this.clock);
      this.assignments = new ModelAssignments({
        db: this.database.db,
        log: this.log,
        board: this.board,
        ids: this.ids,
        clock: this.clock,
        catalog: options.models,
        defaults: options.defaults,
      });
      for (const { target, model } of this.assignments.staleTurnAssignments()) {
        const name = JSON.stringify(redactSecrets(model).text);
        console.warn(`Stored ${target} model ${name} is not registered; using the default.`);
      }
      this.system =
        this.board.listActors("system").find((actor) => actor.handle === ENGINE_SYSTEM_HANDLE) ??
        this.board.createActor({
          kind: "system",
          handle: ENGINE_SYSTEM_HANDLE,
          displayName: "Engine",
        });
      const finalization = options.finalization;
      const git =
        finalization === undefined
          ? undefined
          : "inspect" in finalization.git
            ? finalization.git
            : new EngineGit(finalization.git);
      const lifetime = this.#finalizationFence.signal;
      const writableWorkspace =
        finalization === undefined
          ? undefined
          : fenceFinalizationWorkspace(
              typeof finalization.workspace === "function"
                ? finalization.workspace(this.board, this.log)
                : finalization.workspace,
              lifetime,
            );
      this.preservedRefs = new PreservedRefs(
        this.board,
        this.log,
        this.ids,
        this.messages,
        this.system.id,
        writableWorkspace === undefined || git === undefined
          ? undefined
          : { git, workspace: writableWorkspace },
      );
      const finish =
        git === undefined || writableWorkspace === undefined
          ? undefined
          : new WorkerFinalizer({
              board: this.board,
              log: this.log,
              ids: this.ids,
              repo: options.repo,
              messages: this.messages,
              workspace: writableWorkspace,
              lifetime,
              publicationEnabled: finalization?.publicationEnabled,
              systemActorId: this.system.id,
              git,
            });
      this.approveRunnerHandoff = finish?.approveRunnerHandoff.bind(finish);
      const readOwnership = new ReadOwnership(this.database.sqlite, this.#dispatchBootId, () =>
        clock.now(),
      );
      bindBudgetHolds(this.log, this.database.sqlite);
      readOwnership.recover();
      this.reserveReadReentry = (request) => reserveReadReentry(this, readOwnership, request);
      this.inspectReadReentry = (request, generation) =>
        inspectReadReentry(this, readOwnership, request, generation);
      this.consumeReadReentry = (proof, signal) =>
        consumeReadReentry(this, readOwnership, proof, signal);
      if (options.recoverEphemeralReadRuntime)
        recoverEphemeralReads(
          this.board,
          this.log,
          this.system.id,
          options.stopRecoveredRead !== undefined,
        );
      const fenceReadStop =
        (stop: RecoveredReadStop): RecoveredReadStop =>
        async (sessionId, issueId, signal) => {
          const row = this.board.getSession(sessionId);
          const issue = this.board.getIssue(issueId);
          if (!row || !issue || row.issueId !== issueId || row.writes || row.branch !== null)
            throw new Error("Read stop scope is unconfirmed.");
          const key = { projectId: issue.projectId, roleId: row.roleId, sessionId };
          const generation = readOwnership.generationForStop(key);
          await stop(sessionId, issueId, signal);
          signal.throwIfAborted();
          if (generation !== readOwnership.generationForStop(key))
            throw new Error("Read stop generation changed.");
        };
      let recoveredReadStop = options.stopRecoveredRead && fenceReadStop(options.stopRecoveredRead);
      const readRecovery = recoverLostReadRuntimes(
        this.board,
        this.log,
        this.system.id,
        recoveredReadStop,
      );
      this.registerRecoveredReadStop = (stop) => {
        recoveredReadStop = fenceReadStop(stop);
        readRecovery.registerStop(recoveredReadStop);
      };
      startupCleanup.push(readRecovery.close);
      recoverInterruptedDispatches(this.board, this.log, this.system.id);
      const finalizationRecovery = finish?.recover().catch(() => {
        console.error("Worker finalization recovery remains pending.");
      });
      this.#recovery = Promise.all([readRecovery.firstPass, finalizationRecovery]).then(() => {});
      const legacyWriteWorkspaceAbsent =
        options.legacyWriteWorkspaceAbsent ??
        (writableWorkspace === undefined
          ? undefined
          : async (sessionId: string) =>
              (await writableWorkspace.inspect(sessionId)) === null &&
              (await writableWorkspace.running(sessionId)) === 0);
      const readOnly = options.readOnlyWorkers;
      const borrowedWorkspace =
        writableWorkspace === undefined ? readOnly?.workspace(this.board) : undefined;
      const workspace =
        writableWorkspace ?? (borrowedWorkspace && fenceWorkspace(borrowedWorkspace, lifetime));
      const cancelHeld = async (row: NonNullable<ReturnType<Board["getSession"]>>) => {
        const issue = this.board.getIssue(row.issueId);
        if (!issue) return false;
        if (isRuntimeBudgetHeld(this.log, issue.projectId, row.id, row.issueId))
          throw new WorkerBudgetHeld("budget_stop_requested");
        if (!isBudgetHeld(this.log, issue.projectId, row.id, row.issueId)) return false;
        if (row.writes) {
          await finish?.issueReady(row.issueId);
          await finish?.recover(row.id);
        } else {
          const stop = recoveredReadStop;
          if (options.recoverEphemeralReadRuntime)
            recoverEphemeralReads(this.board, this.log, this.system.id, Boolean(stop), row.id);
          const read = recoverLostReadRuntimes(this.board, this.log, this.system.id, stop, row.id);
          await read.firstPass.finally(read.close);
        }
        return this.board.getSession(row.id)?.state === "canceled";
      };
      const builtin =
        workspace === undefined
          ? undefined
          : new BuiltinWorkers({
              board: this.board,
              log: this.log,
              ids: this.ids,
              clock: this.clock,
              connector: this.connector,
              workspace,
              readOwnership,
              cancelHeld,
              ...(legacyWriteWorkspaceAbsent === undefined ? {} : { legacyWriteWorkspaceAbsent }),
              ...(finish === undefined ? {} : { finalizer: finish }),
            });
      const workers: WorkerGateway =
        options.workers ??
        (builtin !== undefined && finalization?.requireStart !== undefined
          ? {
              ephemeralReadRuntime: true,
              durableStartEvents: true,
              cancel: (sessionId, reason) => builtin.cancel(sessionId, reason),
              requireStart: (writes) => finalization.requireStart?.(writes),
              start: async (request) => {
                try {
                  finalization.requireStart?.(request.branch !== null);
                } catch {
                  throw new WorkerStartRejected();
                }
                return builtin.start(request);
              },
              prompt: (sessionId, text, options) => builtin.prompt(sessionId, text, options),
            }
          : readOnly !== undefined && builtin !== undefined && finalization === undefined
            ? {
                ephemeralReadRuntime: true,
                durableStartEvents: true,
                cancel: (sessionId, reason) => builtin.cancel(sessionId, reason),
                requireStart: (writes) => readOnly.requireStart(writes),
                start: async (request) => {
                  const session = this.board.getSession(request.sessionId);
                  if (request.branch !== null || session?.writes !== false)
                    throw new WorkerStartRejected();
                  return builtin.start(request);
                },
                prompt: (sessionId, text, options) => builtin.prompt(sessionId, text, options),
              }
            : (builtin ?? unconnectedWorkers));
      this.#workers = workers;
      this.#builtin = options.workers === undefined ? builtin : undefined;
      this.cancelBudgetHeldRead = (request) =>
        cancelBudgetHeldRead(
          this,
          request,
          this.#dispatchBootId,
          recoveredReadStop,
          this.#builtin,
          finish,
        );
      // A fresh database has nothing for a startup scan to reconcile. Any
      // existing reservations must be classified before event-driven draining.
      this.#dispatchRecovered = this.board.boardDispatchesToRecover().length === 0;
      this.#dispatchReservationsScanned = this.#dispatchRecovered;
      this.#resumeWorker =
        finish === undefined
          ? undefined
          : async (project, issue, branch) => {
              const remote = await hostCall(() =>
                this.#repo.branchHead(projectRepo(project), branch),
              );
              const unpushedRefs = this.board.listWorkerCheckpoints(issue).map(({ ref }) => ref);
              return {
                ...(remote === null ? {} : { resumeFrom: remote }),
                ...(unpushedRefs.length === 0 ? {} : { unpushedRefs }),
              };
            };
      this.tools = new ToolRunner(
        this.log,
        this.board,
        createHandlers({
          log: this.log,
          board: this.board,
          messages: this.messages,
          assignments: this.assignments,
          ids: this.ids,
          systemActorId: this.system.id,
          workers,
          resumeWorker: this.#resumeWorker,
          modelAvailable: (name) => this.connector.isAvailable(name),
          legacyWriteWorkspaceAbsent,
          dispatchCanSend: this.#dispatchCanSend,
          dispatchPaused: this.#dispatchPaused,
          dispatchBootId: this.#dispatchBootId,
          cancelHeld,
          workerReady: finish === undefined ? undefined : (issueId) => finish.issueReady(issueId),
          repo: options.repo,
          external: options.external,
        }),
      );
      const moveDeps = {
        log: this.log,
        board: this.board,
        tools: this.tools,
        models: this.connector,
        assignments: this.assignments,
        maxSteps: options.maxSteps ?? 25,
      };
      let decisionRecovery: ReturnType<typeof recoverDecisionOutbox> | undefined;
      const wakes = new WakeStore(this.database.db, this.clock, {
        log: this.log,
        systemActorId: this.system.id,
      });
      this.scheduler = new Scheduler(async (agentId, triggerId, signal) => {
        try {
          await runMove(moveDeps, agentId, triggerId, signal);
        } catch (error) {
          if (
            signal.aborted ||
            !(error instanceof DecisionAnswerModelUnavailable) ||
            decisionRecovery?.modelUnavailable(triggerId) !== true
          )
            throw error;
        } finally {
          decisionRecovery?.moveSettled(triggerId);
        }
      }, wakes);
      startupCleanup.push(() => {
        void this.scheduler.close();
      });
      const router = new Router(this.board, this.scheduler, wakes, options.maxAgentChain ?? 20);
      const routerHooks = router.attach(this.log, this.system.id);
      this.#detachWakePreparation = routerHooks.prepare;
      startupCleanup.push(routerHooks.prepare, routerHooks.dispatch);
      const detachStaleWorkers = attachStaleWorkerMonitoring(this.board, this.log, this.clock);
      startupCleanup.push(detachStaleWorkers);
      const detachBudgetMonitoring = attachBudgetMonitoring({
        board: this.board,
        log: this.log,
        db: this.database.db,
        clock: this.clock,
        messages: this.messages,
        systemId: this.system.id,
      });
      this.#detachProjectBudget = attachProjectBudgetMonitoring(
        this.board,
        this.database,
        this.log,
        this.clock,
        (id, hard) => {
          finish?.requestBudgetStop(id);
          this.#builtin?.requestBudgetStop(id, hard);
        },
      );
      startupCleanup.push(this.#detachProjectBudget);
      const detachFailureMonitoring = attachRepeatedFailureMonitoring({
        board: this.board,
        log: this.log,
        messages: this.messages,
        systemId: this.system.id,
      });
      startupCleanup.push(detachBudgetMonitoring, detachFailureMonitoring);
      decisionRecovery = recoverDecisionOutbox({
        board: this.board,
        log: this.log,
        messages: this.messages,
        systemActorId: this.system.id,
        hasExternal: options.external !== undefined,
        modelReady: (projectId) =>
          this.connector.isAvailable(this.assignments.forTurn(projectId, "orchestrator").model),
        route: (stored) => router.route(stored),
      });
      startupCleanup.push(decisionRecovery.close);
      const detachRecovery =
        finish === undefined
          ? undefined
          : this.log.subscribe(({ line }) => {
              let cleanup: Promise<void>;
              if (line.type === "issue.updated" && typeof line.payload.issueId === "string") {
                cleanup = finish.cleanupClosed(line.payload.issueId);
              } else if (
                line.type === "session.finalized" &&
                line.actor.kind === "worker" &&
                typeof line.payload.sessionId === "string"
              ) {
                cleanup = finish.cleanupReleasedSession(line.payload.sessionId);
              } else return;
              const task = cleanup
                .catch(() => {
                  console.error("Retained Worker cleanup remains pending.");
                })
                .finally(() => this.#cleanup.delete(task));
              this.#cleanup.add(task);
            });
      const detachDispatch = this.log.subscribe(({ line }) => {
        if (
          line.type === "session.finalized" ||
          (line.type === "session.updated" && changesDrainReadiness(line.payload.state))
        )
          this.#requestDrain();
      });
      const detachWorkerReady = workers.onReady?.(() => {
        void this.recoverBoardDispatches().catch(() => {
          console.error("The engine could not resume Worker dispatch recovery.");
        });
      });
      this.#detach = () => {
        this.#dispatchClosed = true;
        readRecovery.close();
        decisionRecovery?.close();
        detachWorkerReady?.();
        detachDispatch();
        detachBudgetMonitoring();
        detachFailureMonitoring();
        detachStaleWorkers();
        routerHooks.dispatch();
        detachRecovery?.();
      };
    } catch (error) {
      this.#finalizationFence.abort(error);
      for (const cleanup of startupCleanup.reverse()) cleanup();
      this.database.close();
      throw error;
    }
  }

  // Setup

  addPerson(input: { handle: string; displayName: string }): ActorRow {
    return this.board.createActor({ kind: "human", ...input });
  }

  /** 04 §1, 05 §1. A Worker is one role; its handle is the role id. */
  addWorker(input: RoleSpec): ActorRow {
    const spec = RoleSpec.parse(input);
    return this.board.createActor({
      kind: "worker",
      handle: spec.id,
      displayName: spec.displayName,
      workerSpec: spec,
    });
  }

  /** A project with its owner and its Coordinator (02 §3: one Coordinator per project). */
  createProject(input: {
    key: string;
    name: string;
    ownerId: string;
    settings?: Record<string, unknown>;
  }): ProjectRow {
    if (!/^[A-Z][A-Z0-9]{0,9}$/.test(input.key)) {
      throw new ToolFailure("invalid_input", "A project key is 1-10 capital letters or digits.");
    }
    return this.log.transaction(() => {
      if (this.board.getActor(input.ownerId)?.kind !== "human") throw notFound("The owner");
      const coordinator = this.board.createActor({
        kind: "coordinator",
        handle: `coordinator-${input.key.toLowerCase()}`,
        displayName: "Coordinator",
      });
      return this.board.createProject({
        key: input.key,
        name: input.name,
        ownerId: input.ownerId,
        coordinatorId: coordinator.id,
        ...(input.settings === undefined ? {} : { settings: input.settings }),
      });
    });
  }

  // What people do (02 §4: a person's own request is `principal`)

  listProjectsFor(personId: string): Pick<ProjectRow, "id" | "key" | "name">[] {
    // Keep this query aligned with the owner-only policy in requireMember below.
    return this.board.listOwnedProjectSummaries(personId);
  }

  /** Until multi-user permissions are designed, only the project's owner may act in it. */
  requireMember(projectId: string, personId: string): ProjectRow {
    const project = this.board.getProject(projectId);
    if (project === undefined) throw notFound(`Project ${projectId}`);
    if (project.ownerId !== personId) {
      throw new ToolFailure("forbidden", "Only the project's owner can act in this project.");
    }
    return project;
  }

  get boardCalls(): WorkerCallDeps {
    return {
      board: this.board,
      log: this.log,
      assignments: this.assignments,
      modelAvailable: (name) => this.connector.isAvailable(name),
      ids: this.ids,
      workers: this.#workers,
      resumeWorker: this.#resumeWorker,
      dispatchBootId: this.#dispatchBootId,
      dispatchCanSend: this.#dispatchCanSend,
      dispatchPaused: this.#dispatchPaused,
      dispatchRecoverySignal: this.#dispatchRecoveryAbort.signal,
    };
  }

  get readRecoverySignal(): AbortSignal {
    return this.#dispatchRecoveryAbort.signal;
  }

  /** Snapshot for public health; does not probe the runner or start recovery. */
  get workerDispatchState(): "paused" | "waiting_runner" | "recovering" | "ready" | "closed" {
    if (this.#dispatchClosed) return "closed";
    if (this.#dispatchPaused) return "paused";
    if (this.#workers.isReady?.() === false) return "waiting_runner";
    // A failed scan leaves its flag false while the existing retry timer waits.
    return this.#dispatchRecovered && this.#dispatchReservationsScanned ? "ready" : "recovering";
  }

  recoverBoardDispatches(): Promise<void> {
    return this.#recoverBoardDispatches(false);
  }

  async #recoverBoardDispatches(retry: boolean): Promise<void> {
    if (this.#dispatchPaused || this.#dispatchClosed || this.#workers.isReady?.() === false) return;
    if (
      !this.#dispatchReservationsScanned ||
      (retry && this.#dispatchReservationRechecks.size > 0)
    ) {
      // Readiness notifications and explicit calls join the existing backoff,
      // rather than starting an eager duplicate scan for the same reservation.
      if (this.#dispatchRecoveryTimer !== undefined) return;
      this.#dispatchRecovery ??= (async () => {
        await this.#recovery;
        if (this.#dispatchClosed || this.#workers.isReady?.() === false) return;
        if (!this.#dispatchRecovered) {
          const settled = await recoverInterruptedBoardDispatches(this.boardCalls);
          if (!settled || this.#dispatchClosed || this.#workers.isReady?.() === false) return;
          this.#dispatchRecovered = true;
        }
        const scanned = await recoverReservedBoardDispatches(
          this.boardCalls,
          this.#dispatchReservationRechecks,
          this.#dispatchReservationsScanned,
        );
        this.#dispatchReservationsScanned ||= scanned;
      })()
        .catch(() => {
          if (!this.#dispatchClosed)
            console.error("The engine could not resume Worker dispatch recovery.");
        })
        .finally(() => {
          this.#dispatchRecovery = undefined;
          if (!this.#dispatchReservationsScanned || this.#dispatchReservationRechecks.size > 0)
            this.#scheduleDispatchRecovery();
        });
      await this.#dispatchRecovery;
    }
    if (!this.#dispatchRecovered) return;
    if (this.#dispatchReservationRechecks.size > 0) this.#scheduleDispatchRecovery();
    this.#requestDrain();
    await this.#drain;
  }

  #scheduleDispatchRecovery(): void {
    if (
      this.#dispatchClosed ||
      this.#workers.isReady?.() === false ||
      this.#dispatchRecovery !== undefined ||
      this.#dispatchRecoveryTimer !== undefined
    )
      return;
    this.#dispatchRecoveryTimer = setTimeout(() => {
      this.#dispatchRecoveryTimer = undefined;
      void this.#recoverBoardDispatches(true);
    }, this.#dispatchRecoveryBackoff);
    this.#dispatchRecoveryTimer.unref();
    this.#dispatchRecoveryBackoff = Math.min(
      this.#dispatchRecoveryBackoff * 2,
      DISPATCH_RECOVERY_RETRY_MAX_MS,
    );
  }

  hasProjectBudgetFinishing(projectId: string): boolean {
    return this.#builtin?.hasProjectBudgetFinishing(projectId) ?? false;
  }

  resumeBudgetDispatches(projectId: string): void {
    if (this.#dispatchPaused || this.#dispatchClosed) return;
    this.#budgetDrainProjects.add(projectId);
    this.#beginDrain();
  }

  #requestDrain(): void {
    if (this.#dispatchPaused || this.#dispatchClosed) return;
    this.#drainRequested = true;
    this.#beginDrain();
  }

  #beginDrain(): void {
    if (!this.#dispatchRecovered || this.#workers.isReady?.() === false || this.#drain) return;
    this.#drain = Promise.resolve()
      .then(async () => {
        while (
          (this.#drainRequested || this.#budgetDrainProjects.size > 0) &&
          !this.#dispatchClosed &&
          this.#workers.isReady?.() !== false
        ) {
          if (this.#drainRequested) {
            this.#drainRequested = false;
            await drainBoardDispatches(this.boardCalls);
          }
          for (const id of this.#budgetDrainProjects) {
            if (this.#dispatchClosed || this.#workers.isReady?.() === false) break;
            this.#budgetDrainProjects.delete(id);
            await drainBoardDispatches(this.boardCalls, id);
          }
        }
      })
      .catch(() => {
        console.error("The engine could not drain Worker reservations.");
      })
      .finally(() => {
        this.#drain = undefined;
        if ((this.#drainRequested || this.#budgetDrainProjects.size > 0) && !this.#dispatchClosed)
          this.#beginDrain();
      });
  }

  preparePostMentions(
    project: ProjectRow,
    issue: IssueRow,
    directive: string,
    commentId: string | null,
    meta: ChangeMeta,
    delegate?: { workerId: string; call: ReturnType<typeof prepareWorkerCall> },
  ) {
    return preparePostMentions(
      {
        board: this.board,
        log: this.log,
        assignments: this.assignments,
        modelAvailable: (name) => this.connector.isAvailable(name),
        ids: this.ids,
        workers: this.#workers,
        resumeWorker: this.#resumeWorker,
        dispatchCanSend: this.#dispatchCanSend,
        dispatchPaused: this.#dispatchPaused,
      },
      project,
      issue,
      directive,
      commentId,
      meta,
      delegate,
    );
  }

  prepareIssueDelegate(
    issue: IssueRow,
    delegateId: string,
    meta: ChangeMeta,
    persistQueued = false,
  ) {
    const project = this.requireMember(issue.projectId, meta.actor.id);
    const worker = this.board.getActor(delegateId);
    if (worker?.kind !== "worker") throw notFound("The worker");
    const role = roleSpec(worker);
    if (role === undefined) throw new ToolFailure("forbidden", "The role has no usable settings.");
    return prepareWorkerCall(
      {
        board: this.board,
        log: this.log,
        assignments: this.assignments,
        modelAvailable: (name) => this.connector.isAvailable(name),
        ids: this.ids,
        workers: this.#workers,
        resumeWorker: this.#resumeWorker,
        dispatchCanSend: this.#dispatchCanSend,
        dispatchPaused: this.#dispatchPaused,
      },
      project,
      issue,
      { role: role.id, directive: issue.description ?? "" },
      meta,
      "delegate",
      worker.id,
      null,
      persistQueued,
    );
  }

  changeModelAssignments(
    projectId: string,
    personId: string,
    change: ModelAssignmentChange,
    confirm?: AssignmentConfirmation[],
  ) {
    this.requireMember(projectId, personId);
    return this.assignments.change(projectId, personId, change, confirm);
  }

  createModelGroup(
    projectId: string,
    personId: string,
    input: GroupInput,
    idempotencyKey?: string,
  ) {
    this.requireMember(projectId, personId);
    return this.assignments.createGroup(projectId, personId, input, idempotencyKey);
  }

  updateModelGroup(projectId: string, personId: string, groupId: string, input: GroupInput) {
    this.requireMember(projectId, personId);
    return this.assignments.updateGroup(projectId, groupId, input);
  }

  deleteModelGroup(projectId: string, personId: string, groupId: string) {
    this.requireMember(projectId, personId);
    this.assignments.deleteGroup(projectId, groupId);
  }

  saveProviderAccount(
    projectId: string,
    personId: string,
    provider: string,
    balanceSource: BalanceSource,
  ) {
    this.requireMember(projectId, personId);
    return this.assignments.saveAccount(projectId, provider, balanceSource);
  }

  refreshProviderAccount(projectId: string, personId: string, provider: string) {
    if (this.board.getProject(projectId)?.ownerId !== personId) throw notFound("Project");
    return this.assignments.refreshAccount(projectId, provider);
  }

  #requireAvailableTurn(projectId: string, layer: "coordinator" | "orchestrator"): void {
    const { model } = this.assignments.forTurn(projectId, layer);
    if (this.connector.isAvailable(model)) return;

    const role = layer === "coordinator" ? "Coordinator" : "Orchestrator";
    throw new ToolFailure(
      "conflict",
      `${role} 모델 사용 불가(키 설정 필요). 서버 환경 변수에 키를 설정하고 재시작하거나 Models에서 사용 가능한 모델을 선택하세요.`,
    );
  }

  postChat(projectId: string, personId: string, text: string): MessageEnvelope {
    const project = this.requireMember(projectId, personId);
    this.#requireAvailableTurn(project.id, "coordinator");
    return this.messages.post({
      projectId: project.id,
      from: { kind: "human", id: personId },
      to: { kind: "coordinator", id: project.coordinatorId },
      kind: "chat.message",
      body: { text },
      trust: "principal",
    });
  }

  threadFor(threadId: string, personId: string): ThreadRow {
    const thread = this.board.getThread(threadId);
    if (thread === undefined) throw notFound(`Thread ${threadId}`);
    this.requireMember(thread.projectId, personId);
    return thread;
  }

  postThreadMessage(threadId: string, personId: string, text: string): MessageEnvelope {
    const thread = this.threadFor(threadId, personId);
    this.board.requireOpenThread(
      thread,
      {
        actor: { kind: "human", id: personId },
        trust: "principal",
        threadId: thread.id,
      },
      "message",
    );
    this.#requireAvailableTurn(thread.projectId, "orchestrator");
    return this.log.transaction(() => {
      const envelope = this.messages.post({
        projectId: thread.projectId,
        threadId: thread.id,
        from: { kind: "human", id: personId },
        to: { kind: "orchestrator", id: thread.orchestratorId },
        kind: "thread.message",
        body: { text },
        trust: "principal",
      });
      // 02 §6: a person's word puts a waiting thread back to work, unless a card is still open.
      const waiting = thread.status === "review_ready" || thread.status === "blocked";
      const openCard = this.board.listDecisions(thread.id).some((card) => card.status === "open");
      if (waiting && !openCard) this.board.setThreadStatus(thread.id, "working");
      return envelope;
    });
  }

  /** Read the PR currently named by the owner's merge card without answering it. */
  async mergeReview(decisionId: string, personId: string) {
    const card = this.board.getDecision(decisionId);
    if (card === undefined) throw notFound("The decision card");
    const thread = this.threadFor(card.threadId, personId);
    const { action } = decisionRecord(card);
    if (action?.type !== "pr.merge") throw notFound("The merge review");
    const project = this.board.getProject(thread.projectId);
    if (project === undefined) throw notFound("The project");
    projectRepo(project, action.repo);
    const [status, diff] = await Promise.all([
      this.#repo.pullRequestStatus(action.repo, action.pr),
      this.#repo.pullRequestDiff(action.repo, action.pr),
    ]).catch((error: unknown) => {
      const failure = ToolError.safeParse(
        error instanceof Error && "error" in error ? error.error : undefined,
      );
      if (failure.success)
        throw new ToolFailure(failure.data.code, failure.data.message, failure.data.retryable);
      throw error;
    });
    if (status.headSha !== diff.headSha) {
      throw new ToolFailure(
        "conflict",
        "The pull request changed while its review was being read.",
        true,
      );
    }
    // The card and membership may change while repository calls are in progress.
    const current = this.board.getDecision(card.id);
    if (current === undefined) throw notFound("The decision card");
    this.threadFor(current.threadId, personId);
    const currentRecord = decisionRecord(current);
    const headChanged = action.headSha !== diff.headSha;
    const declined =
      currentRecord.answer !== undefined &&
      currentRecord.options[currentRecord.answer.chosen]?.executes !== true;
    const reconciliationRequired = mergeNeedsReconciliation(
      current.execution,
      this.board.getExternal(effectKey("decision", card.id))?.result === null,
    );
    const notEligible =
      reconciliationRequired ||
      headChanged ||
      currentRecord.closed ||
      currentRecord.executed ||
      declined ||
      status.state !== "open";
    return {
      decisionId: card.id,
      pinnedHeadSha: action.headSha,
      currentHeadSha: diff.headSha,
      baseSha: diff.baseSha,
      headChanged,
      ...(reconciliationRequired ? { reconciliationRequired: true } : {}),
      mergeable: notEligible ? false : status.mergeable,
      checks: reviewChecks(status.checks),
      ...(status.partial?.checkRuns || status.partial?.combinedStatuses
        ? { checksPartial: true as const }
        : {}),
      files: diff.files,
      truncated: diff.truncated,
    };
  }

  /** Re-read host evidence without retrying the retired write. */
  async recheckMergeHostOutcome(decisionId: string, personId: string) {
    const before = this.board.mergeHostRecheckTarget(decisionId, personId);
    if (before.alreadyCorrected) return { hostOutcome: "merged", corrected: true } as const;
    const evidence = await observedMerge(this.#repo, before.action);
    const after = this.board.mergeHostRecheckTarget(decisionId, personId);
    if (after.alreadyCorrected) return { hostOutcome: "merged", corrected: true } as const;
    if (after.priorRecordId !== before.priorRecordId)
      throw new ToolFailure("conflict", "The recorded host outcome has changed.");
    if (evidence.kind !== "same_revision")
      return { hostOutcome: "not_merged", corrected: false } as const;
    this.board.correctMergeHostOutcome(decisionId, personId, before.priorRecordId, evidence);
    return { hostOutcome: "merged", corrected: true } as const;
  }

  /** 03 §4, 02 P1. A card takes one answer, from the person, through this path only. */
  answerDecision(
    decisionId: string,
    personId: string,
    chosen: number,
    idempotencyKey?: string,
  ): MessageEnvelope {
    // The read, the check and the write share one transaction, and the write
    // only answers a card that is still open.
    return this.log.transaction(() => {
      const card = this.board.getDecision(decisionId);
      if (card === undefined) throw notFound(`Decision ${decisionId}`);
      const thread = this.threadFor(card.threadId, personId);
      if (decisionRecord(card).action?.type === "preserved_ref.discard")
        throw new ToolFailure(
          "forbidden",
          "Answer this local decision from the issue’s preserved work controls.",
        );
      const scope = `decision.answer:${card.id}`;
      const hash = createHash("sha256").update(String(chosen)).digest("hex");
      if (idempotencyKey !== undefined) {
        const earlier = this.board.findIdempotent(personId, scope, idempotencyKey);
        if (earlier !== undefined) {
          if (earlier.inputHash !== hash) {
            throw new ToolFailure(
              "conflict",
              "This idempotency key was used with a different decision choice.",
            );
          }
          const id = earlier.result.messageId;
          const saved = typeof id === "string" ? this.log.get(id)?.line : undefined;
          const result = MessageEnvelope.safeParse(saved?.payload);
          if (
            !result.success ||
            result.data.kind !== "decision.answer" ||
            result.data.body.decisionId !== card.id ||
            result.data.body.chosen !== chosen ||
            result.data.from.kind !== "human" ||
            result.data.from.id !== personId ||
            result.data.threadId !== thread.id ||
            result.data.projectId !== thread.projectId
          ) {
            throw new ToolFailure("upstream", "The saved decision response is unavailable.");
          }
          return result.data;
        }
      }
      const check = checkDecisionAnswer(decisionRecord(card), { chosen, trust: "principal" });
      if (!check.ok) throw ToolFailure.fromDenial(check);
      this.#requireAvailableTurn(thread.projectId, "orchestrator");
      const answered = this.board.answerDecision(card.id, chosen, personId, "principal");
      if (answered === undefined) {
        throw new ToolFailure("conflict", "The decision card already has an answer.");
      }
      const envelope = this.messages.post({
        projectId: thread.projectId,
        threadId: thread.id,
        from: { kind: "human", id: personId },
        to: { kind: "orchestrator", id: thread.orchestratorId },
        kind: "decision.answer",
        body: { decisionId: card.id, chosen },
        trust: "principal",
        replyTo: card.requestEventId,
      });
      appendDecisionMemory(
        this.board,
        thread.projectId,
        answered,
        this.system.id,
        envelope.id,
        this.#decisionMemoryNameDetector,
      );
      const openCard = this.board.listDecisions(thread.id).some((other) => other.status === "open");
      if (!openCard && thread.status === "blocked")
        this.board.setThreadStatus(thread.id, "working");
      if (idempotencyKey !== undefined) {
        this.board.saveIdempotent(personId, scope, idempotencyKey, hash, {
          messageId: envelope.id,
        });
      }
      return envelope;
    });
  }

  /** Resolves when no agent move is queued or running. */
  async idle(): Promise<void> {
    await this.#recovery;
    await this.scheduler.idle();
    await Promise.all(this.#cleanup);
    while (this.#drain) await this.#drain;
  }

  close(): Promise<void> {
    if (this.#closing !== undefined) return this.#closing;
    this.#detach();
    this.#dispatchRecoveryAbort.abort();
    clearTimeout(this.#dispatchRecoveryTimer);
    this.#dispatchRecoveryTimer = undefined;
    const draining = this.scheduler.close(this.#builtin?.shutdown());
    const closeDatabase = () => {
      this.#finalizationFence.abort(new Error("The engine no longer owns Worker workspaces."));
      this.#detachWakePreparation();
      this.#detachProjectBudget();
      this.database.close();
    };
    if (draining === undefined) {
      closeDatabase();
      this.#closing = Promise.resolve();
    } else {
      this.#closing = draining.then(closeDatabase);
    }
    return this.#closing;
  }
}

function changesDrainReadiness(value: unknown): boolean {
  if (typeof value !== "object" || value === null || !("to" in value)) return false;
  return (
    value.to === "complete" ||
    value.to === "error" ||
    value.to === "canceled" ||
    ("from" in value &&
      value.from === "pending" &&
      (value.to === "active" || value.to === "awaitingInput"))
  );
}
