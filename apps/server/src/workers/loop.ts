import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import {
  type Activity,
  ActorKind,
  type RoleSpec,
  type SessionState,
  type WorkerResult,
} from "@cow-harness/protocol";
import {
  generateText,
  type ModelMessage,
  type StepResult,
  type ToolSet,
  tool,
  zodSchema,
} from "ai";
import {
  WORKER_COMPLETED,
  WORKER_FAILED,
  WORKER_QUESTION,
  WORKER_RUN_LIMIT,
  WORKER_UNRESPONSIVE,
  workerWakeReason,
} from "../agents/wakes.js";
import type { Board, IssueRow, SessionRow } from "../board.js";
import type { Clock } from "../clock.js";
import { type ReadOwner, type ReadOwnership, ReadOwnershipLost } from "../db/read-ownership.js";
import type {
  ReadCheckoutProof,
  ReentryLimits,
  ResumeAttemptKey,
  ResumeStore,
} from "../db/resume-store.js";
import type { EventLog } from "../events/log.js";
import type { IdGenerator } from "../ids.js";
import type { ModelConnector } from "../models/connector.js";
import {
  type BeginReadToolReceipt,
  ReadWorkerJournalResultRejected,
  ReadWorkerJournalUnsent,
} from "../models/send-journal.js";
import {
  type WorkerGateway,
  WorkerPromptRejected,
  type WorkerStart,
  WorkerStartRejected,
} from "../ports.js";
import { redactText } from "../redaction.js";
import { type ProjectSettings, projectSettings, roleSpec } from "../settings.js";
import { notFound, ToolFailure } from "../tools/errors.js";
import {
  assertWorkerBudget,
  flushPendingBudgetHolds,
  isBudgetHeld,
  recordRuntimeBudgetHold,
  requestRuntimeHold,
  WorkerBudgetHeld,
} from "./budget-hold.js";
import {
  correctionPrompt,
  readWorkerResult,
  workerPrompt,
  workerResultJsonNeedsRedaction,
  workerSystem,
} from "./context.js";
import {
  CheckpointMissing,
  type FinishControl,
  type FinishResult,
  publicationRefusalMessage,
  RepairCleanupFailure,
} from "./finalization-ports.js";
import { brief, inputSummary, mask, toolFailure, type WorkerToolFailure } from "./records.js";
import {
  assertWorkerCallNotRepeated,
  REPEATED_WORKER_FAILURE_MESSAGE,
  recordCallIdentity,
  workerToolObservation,
} from "./repeated-failures.js";
import {
  REDACTED_HOLD_STORAGE_NOTICE,
  REDACTED_RESULT_NOTICE,
  REDACTED_RESULT_REASON,
} from "./result-protection.js";
import { runnerReadCheckout } from "./runner-workspace.js";
import {
  checkWorkerTool,
  isWorkerTool,
  toolDenied,
  WORKER_INPUTS,
  WORKER_TOOL_DESCRIPTIONS,
  type WorkerToolName,
  workerToolNames,
} from "./tools.js";
import { cancelUnstartedWorker } from "./unstarted.js";
import { recordWorkerWatchdog } from "./watchdog.js";
import type { WorkerWorkspace, WorkspacePrepare } from "./workspace.js";
import { isPreparationOwner } from "./workspace.js";

export interface SessionFinalizer {
  pinPublication?(
    sessionId: string,
    resumeFrom: string | undefined,
    signal: AbortSignal,
  ): Promise<void>;
  finalize(
    sessionId: string,
    outcome: "done" | "canceled" | "error",
    control?: FinishControl,
  ): Promise<undefined | FinishResult>;
}

interface WorkerDeps {
  board: Board;
  log: EventLog;
  ids: IdGenerator;
  clock: Clock;
  connector: Pick<ModelConnector, "run"> &
    Partial<Pick<ModelConnector, "redactOutputText" | "readReplayEnabled">>;
  workspace: WorkerWorkspace;
  readOwnership?: ReadOwnership;
  legacyWriteWorkspaceAbsent?: (sessionId: string) => Promise<boolean>;
  finalizer?: SessionFinalizer;
  cancelHeld?: (row: SessionRow) => Promise<boolean>;
  limits?: {
    firstActivityMs?: number;
    formatRetries?: number;
    prepareCleanupMs?: number;
    cleanupMs?: number;
    cleanupRetryMs?: number;
    finalizationMs?: number;
    terminalRetryMs?: number;
    readTerminalMaxRetryMs?: number;
  };
}

type Outcome =
  | { kind: "done"; result: WorkerResult }
  | {
      kind: "error";
      message: string;
      retainOnly?: true;
      journalUnsent?: number;
      acceptedResult?: true;
    }
  | { kind: "canceled"; reason: string };

type ActivityBody<T = Activity> = T extends Activity
  ? Omit<T, "id" | "sessionId" | "authorId">
  : never;
type Action = Extract<ActivityBody, { type: "action" }>;
type ModelStep = StepResult<ToolSet>;

interface Preparation {
  settled: () => boolean;
  done: Promise<void>;
}

interface TerminalRecord {
  outcome: Outcome;
  actions: Action[];
  stopped: boolean;
  readStopNotAttempted: boolean;
  finalized: boolean;
  cleanupError?: ToolFailure | undefined;
  finalizerFailure?: string | undefined;
  verified?: FinishResult | undefined;
  checkpointMissing?: boolean;
  holdFailed?: boolean;
}

interface Deadline {
  at: number;
  failure: ToolFailure;
  clear: () => void;
}

type AdmittedInstruction = { id: string; attemptId?: string };

interface QueuedPrompt {
  instruction?: AdmittedInstruction;
  message: ModelMessage;
  fingerprint?: string;
  attemptId?: string;
  deferredActivity?: string;
}

type WorkerRunRequest = Omit<WorkerStart, "effort"> & { effort: WorkerStart["effort"] | null };

interface ConsumedRead {
  owner: ReadOwner & { projectId: string; sessionId: string; checkout: ReadCheckoutProof };
  binding: Parameters<ResumeStore["readReentryTiming"]>[0];
  store: ResumeStore;
  origin: ResumeAttemptKey;
  expected: Parameters<ResumeStore["restoreReentryHistory"]>[1];
  limits: ReentryLimits;
}

interface Runtime {
  reentry?: ConsumedRead;
  reentryReady?: true;
  request: WorkerRunRequest;
  row: SessionRow;
  issue: IssueRow;
  projectId: string;
  callerId: string;
  writes: boolean;
  startedAt: number;
  deadline?: Deadline;
  readCheckout?: ReadCheckoutProof | undefined;
  runLimitReached?: true;
  budgetHeld?: true;
  projectHold?: WorkerBudgetHeld;
  budgetUncertain?: true;
  publication?: AbortController;
  resultRedacted?: true;
  journalResultRedacted?: true;
  terminal?: TerminalRecord;
  readTerminalIntent?: Outcome;
  readTerminalRetryDelay?: number;
  readTerminalRetryScheduled?: boolean;
  terminalFailureRecorded?: boolean;
  terminalCommitted?: boolean;
  latePreparationDiscarded?: Outcome["kind"];
  lateDiscardRecord?: Promise<void>;
  lateFinalization?: Promise<void>;
  spec?: RoleSpec;
  history: ModelMessage[];
  prompts: QueuedPrompt[];
  repairPrompt?: QueuedPrompt;
  submittedInstructions: Map<string, AdmittedInstruction>;
  acceptedInstructions: Set<string>;
  owner?: ReadOwner;
  unsentInstructions: AdmittedInstruction[];
  activeFingerprint: string | null;
  denied: Map<string, WorkerToolFailure>;
  actions: Map<string, Action>;
  toolTail: Promise<void>;
  inWorkspaceCall: boolean;
  running?: Promise<void>;
  finishing?: Promise<void>;
  abandonedPreparation?: Preparation;
  readPreparationDiscarded?: true;
  preparationStarted: boolean;
  controller?: AbortController;
  stopFirstActivityWatch?: () => void;
  firstActivityNoticeFinished?: true;
  canceled: string | undefined;
  closing: boolean;
  acceptingPrompts: boolean;
  repairing: boolean;
}

const CLOSED = new Set(["complete", "canceled", "error"]);
const MINUTE = 60_000;
const CLEANUP_MS = 5_000;
const CLEANUP_RETRY_MS = 100;
const FINALIZATION_MS = 120_000;
const TERMINAL_ATTEMPTS = 3;
const QUEUED_GATE_ATTEMPTS = 3;
const TERMINAL_RETRY_MS = 100;
const READ_TERMINAL_MAX_RETRY_MS = 60_000;
const FIRST_ACTIVITY_NOTICE_RETRIES = 3;
const FIRST_ACTIVITY_NOTICE_RETRY_MS = 1_000;
const TIMER_MAX_MS = 2_147_483_647;

export class BuiltinWorkers implements WorkerGateway {
  readonly durableStartEvents = true;
  readonly #deps: WorkerDeps;
  readonly #runs = new Map<string, Runtime>();
  readonly #waitingPrompts = new Map<string, QueuedPrompt[]>();
  readonly #shutdown = new AbortController();

  constructor(deps: WorkerDeps) {
    this.#deps = deps;
  }

  async settleBudgetRead(id: string, signal: AbortSignal): Promise<void> {
    const session = this.#runs.get(id);
    if (!session) return;
    if (session.row.writes || !session.projectHold)
      throw new WorkerBudgetHeld("budget_stop_requested");
    await abortable(Promise.all([session.running, session.toolTail, session.finishing]), signal);
    if (session.running || session.finishing || session.inWorkspaceCall)
      throw new WorkerBudgetHeld("budget_stop_requested");
  }

  forgetBudgetRead(id: string): void {
    this.#runs.delete(id);
    this.#waitingPrompts.delete(id);
  }

  hasProjectBudgetFinishing(projectId: string): boolean {
    return [...this.#runs.values()].some(
      (session) =>
        session.projectId === projectId &&
        !session.terminalCommitted &&
        session.canceled === undefined &&
        (session.running !== undefined ||
          session.finishing !== undefined ||
          session.inWorkspaceCall),
    );
  }

  requestBudgetStop(projectId: string, hard: boolean): void {
    for (const session of this.#runs.values()) {
      if (
        session.projectId !== projectId ||
        session.canceled !== undefined ||
        session.terminalCommitted
      )
        continue;
      if (!session.projectHold) {
        const preserve = requestRuntimeHold(
          this.#deps.log,
          projectId,
          session.row.id,
          session.row.writes,
        );
        session.projectHold = new WorkerBudgetHeld("budget_stop_requested");
        session.acceptingPrompts = false;
        session.deadline?.clear();
        this.#firstActivity(session);
        if (session.inWorkspaceCall || session.finishing || session.controller?.signal.aborted)
          session.budgetUncertain = true;
        void Promise.all([session.running, session.toolTail])
          .then(() => {
            // Settling local promises does not certify a write Runner stopped.
            if (!session.row.writes && !session.budgetUncertain && !session.abandonedPreparation)
              preserve?.();
          })
          .catch(() => {
            console.warn("The Worker budget hold remains unconfirmed.");
          });
      }
      // Do not allow the already-entered finalizer to cross a new publication boundary.
      session.publication?.abort(session.projectHold);
      if (hard && session.controller && !session.controller.signal.aborted) {
        session.budgetUncertain = true;
        session.controller.abort(session.projectHold);
      }
      if (!session.running && !session.finishing && !session.budgetHeld)
        this.#holdForBudget(session, session.projectHold);
    }
  }

  /** Cancel and await every in-process session, within Engine’s shared shutdown budget. */
  shutdown(): Promise<void> | undefined {
    if (!this.#shutdown.signal.aborted) flushPendingBudgetHolds(this.#deps.log);
    this.#shutdown.abort(new Error("The engine is shutting down."));
    if (this.#runs.size === 0) return undefined;
    return Promise.allSettled(
      [...this.#runs.values()]
        .filter((s) => {
          try {
            return (
              !s.projectHold && !isBudgetHeld(this.#deps.log, s.projectId, s.row.id, s.issue.id)
            );
          } catch {
            console.error(
              "Could not confirm Worker budget hold at shutdown; cancellation skipped.",
            );
            return false;
          }
        })
        .map((s) => this.cancel(s.row.id, "The engine is shutting down.")),
    ).then(() => undefined);
  }

  async start(request: WorkerStart): Promise<void> {
    this.#register(request);
  }

  /** Internal staged replay only; no next provider attempt or public gateway entry. */
  async resumeConsumedRead(
    request: WorkerRunRequest,
    reentry: ConsumedRead,
  ): Promise<{ state: "ready" } | { state: "held" }> {
    try {
      const owner = reentry.owner;
      owner.assert();
      const timing = reentry.store.readReentryTiming(reentry.binding, reentry.origin);
      const row = this.#deps.board.getSession(request.sessionId);
      if (
        this.#deps.connector.readReplayEnabled !== true ||
        !timing ||
        timing.settledAt !== undefined ||
        row?.writes !== false ||
        owner.sessionId !== request.sessionId ||
        owner.projectId !== reentry.binding.projectId ||
        owner.sessionId !== reentry.binding.sessionId ||
        reentry.binding.roleId !== row.roleId ||
        this.#deps.workspace.borrowSavedReadCheckout === undefined ||
        this.#waitingPrompts.has(row.id) ||
        this.#runs.has(row.id) ||
        !Number.isSafeInteger(reentry.limits.millis) ||
        reentry.limits.millis <= 0 ||
        !Number.isSafeInteger(reentry.limits.steps) ||
        reentry.limits.steps <= 0
      )
        return { state: "held" };
      const runtime = this.#register(request, { reentry, startedAt: timing.consumedAt });
      if (!runtime) return { state: "held" };
      await runtime.running;
      owner.assert();
      return runtime.reentryReady === true &&
        this.#runs.get(row.id) === runtime &&
        !runtime.closing &&
        !runtime.projectHold &&
        runtime.canceled === undefined &&
        runtime.deadline !== undefined &&
        this.#deps.clock.now() < runtime.deadline.at
        ? { state: "ready" }
        : { state: "held" };
    } catch {
      return { state: "held" };
    }
  }

  #register(
    request: WorkerRunRequest,
    saved?: { reentry: ConsumedRead; startedAt: number },
  ): Runtime | undefined {
    if (this.#shutdown.signal.aborted) throw new WorkerStartRejected();
    const { board } = this.#deps;
    const row = board.getSession(request.sessionId);
    if (row === undefined || CLOSED.has(row.state) || this.#runs.has(row.id)) return;
    const issue = board.getIssue(row.issueId);
    if (issue === undefined) return;
    assertWorkerBudget(board, issue.projectId);
    const callerId = this.#caller(board, row, issue);
    const session: Runtime = {
      request: { ...request },
      row,
      issue,
      projectId: issue.projectId,
      callerId,
      writes: row.writes,
      startedAt: saved?.startedAt ?? this.#deps.clock.now(),
      ...(saved ? { reentry: saved.reentry } : {}),
      history: [],
      // The dispatch directive is initial context, not a separately admitted steering prompt.
      prompts: this.#waitingPrompts.get(row.id) ?? [],
      submittedInstructions: new Map(),
      acceptedInstructions: new Set(),
      unsentInstructions: [],
      activeFingerprint: request.fingerprint ?? null,
      denied: new Map(),
      actions: new Map(),
      toolTail: Promise.resolve(),
      inWorkspaceCall: false,
      preparationStarted: false,
      canceled: undefined,
      closing: false,
      acceptingPrompts: saved === undefined,
      repairing: false,
    };
    if (!row.writes) {
      // This evidence belongs to the in-process Worker, even if a gateway
      // wrapper (for example the read-only runner binding) delegates to it.
      try {
        this.#deps.log.savepoint(() => {
          if (saved) {
            if (saved.reentry.owner.projectId !== issue.projectId) throw new WorkerStartRejected();
            session.owner = saved.reentry.owner;
          } else if (this.#deps.readOwnership !== undefined) {
            const owner = this.#deps.readOwnership.claim({
              projectId: issue.projectId,
              roleId: row.roleId,
              sessionId: row.id,
            });
            if (!owner) throw new WorkerStartRejected();
            session.owner = owner;
          }
          this.#event(session, "session.read_runtime_owned", { workspaceEntryFenced: true });
        });
      } catch {
        // This transaction rolled back before registering a runtime or entering the workspace.
        throw new WorkerStartRejected();
      }
    }
    this.#waitingPrompts.delete(row.id);
    this.#runs.set(row.id, session);
    this.#startTurn(session, true);
    return session;
  }

  async prompt(
    sessionId: string,
    text: string,
    options?: { requireRuntime?: boolean; fingerprint?: string; attemptId?: string },
  ): Promise<void> {
    if (this.#shutdown.signal.aborted) throw new WorkerPromptRejected("conflict");
    const { board } = this.#deps;
    const row = board.getSession(sessionId);
    if (row === undefined) throw notFound("The Worker session");
    const session = this.#runs.get(sessionId);
    if (
      CLOSED.has(row.state) ||
      session?.closing ||
      session?.acceptingPrompts === false ||
      session?.canceled !== undefined
    ) {
      throw new WorkerPromptRejected("conflict");
    }
    if (text.trim().length === 0) {
      throw new ToolFailure("invalid_input", "A Worker prompt must not be blank.");
    }
    const body = mask(text, Number.MAX_SAFE_INTEGER);
    const pending: QueuedPrompt = {
      message: { role: "user", content: text },
      instruction: {
        id: randomUUID(),
        ...(options?.attemptId === undefined ? {} : { attemptId: options.attemptId }),
      },
      ...(options?.attemptId === undefined ? {} : { attemptId: options.attemptId }),
      ...(options?.fingerprint === undefined
        ? {}
        : { fingerprint: options.fingerprint, deferredActivity: body }),
    };
    const record = (
      scope: Pick<Runtime, "row" | "issue" | "projectId" | "callerId">,
      state?: SessionState,
    ) => {
      if (pending.deferredActivity === undefined) {
        this.#emit(scope, { type: "prompt", body }, state);
        return;
      }
      // Preserve admission/state evidence without logging the directive
      // before the repeated-failure gate decides it can reach the model.
      this.#deps.log.transaction(() => {
        this.#event(scope, "session.prompt_buffered", {}, pending.attemptId);
        if (state !== undefined) board.setSessionState(row.id, state, this.#meta(scope));
      });
    };
    if (session === undefined) {
      if (options?.requireRuntime === true) throw new WorkerPromptRejected("conflict");
      // A session waiting for a slot can receive prompts before start() is called.
      const issue = board.getIssue(row.issueId);
      if (issue === undefined || row.state !== "pending") {
        throw new ToolFailure("conflict", "The Worker session is not available on this engine.");
      }
      const waiting = this.#waitingPrompts.get(row.id) ?? [];
      waiting.push(pending);
      this.#waitingPrompts.set(row.id, waiting);
      try {
        record({
          row,
          issue,
          projectId: issue.projectId,
          callerId: this.#caller(board, row, issue),
        });
      } catch (error) {
        removePrompt(waiting, pending);
        if (waiting.length === 0 && this.#waitingPrompts.get(row.id) === waiting) {
          this.#waitingPrompts.delete(row.id);
        }
        throw error;
      }
      return;
    }
    session.prompts.push(pending);
    try {
      record(session, row.state === "pending" ? undefined : "active");
    } catch (error) {
      removePrompt(session.prompts, pending);
      throw error;
    }
    if (session.running === undefined) this.#startTurn(session, false);
  }

  async cancel(sessionId: string, reason: string): Promise<void> {
    const row = this.#deps.board.getSession(sessionId);
    if (row === undefined) throw notFound("The Worker session");
    const session = this.#runs.get(sessionId);
    const previous = session?.terminal?.outcome ?? session?.readTerminalIntent;
    if (session !== undefined && previous !== undefined) {
      // A prior terminal attempt may have failed before or after its one-time
      // effects. Reuse the captured outcome, not this new reason.
      await this.#finish(session, previous);
      if (session.owner !== undefined && previous.kind !== "canceled") {
        throw new ToolFailure("conflict", "The Worker session is already finishing.");
      }
      return;
    }
    if (session === undefined) {
      const { board, log } = this.#deps;
      const issue = board.getIssue(row.issueId);
      if (
        issue !== undefined &&
        (await cancelUnstartedWorker(
          board,
          log,
          row,
          {
            projectId: issue.projectId,
            threadId: issue.threadId,
            actor: { kind: "worker", id: row.workerId },
            trust: "relay",
          },
          this.#deps.legacyWriteWorkspaceAbsent,
        ))
      ) {
        // Pre-start cancellation drops the buffer outside the runtime outcome ledger.
        this.#waitingPrompts.delete(row.id);
        return;
      }
      if (!CLOSED.has(row.state) && (await this.#deps.cancelHeld?.(row))) return;
    }
    if (session === undefined || CLOSED.has(row.state)) {
      throw new ToolFailure("conflict", "The Worker session cannot be canceled.");
    }
    if (session.projectHold) throw session.projectHold;
    if (session.finishing !== undefined) {
      await session.finishing;
      if (session.canceled === undefined && !this.#shutdown.signal.aborted) {
        throw new ToolFailure("conflict", "The Worker session is already finishing.");
      }
      return;
    }
    if (
      session.canceled === undefined &&
      !session.controller?.signal.aborted &&
      !session.budgetHeld &&
      session.deadline !== undefined &&
      this.#deps.clock.now() >= session.deadline.at
    ) {
      // Cancellation keeps its existing outcome; a delayed timer must not
      // erase a limit that had already expired before cancellation arrived.
      session.runLimitReached = true;
    }
    session.canceled ??= reason.trim().length === 0 ? "The Worker session was canceled." : reason;
    session.controller?.abort(new Error("The Worker session was canceled."));
    await session.running;
    await this.#finish(session, { kind: "canceled", reason: session.canceled });
  }

  #caller(board: Board, row: SessionRow, issue: IssueRow): string {
    const thread = issue.threadId === null ? undefined : board.getThread(issue.threadId);
    return (
      thread?.orchestratorId ??
      (row.directiveCommentId === null
        ? undefined
        : board.getComment(row.directiveCommentId)?.authorId) ??
      row.workerId
    );
  }

  #startTurn(session: Runtime, first: boolean): void {
    const run = Promise.resolve().then(() => this.#run(session, first));
    // Observe failures in the background without replacing the promise awaited by cancel().
    session.running = run;
    void run.then(
      () => this.#turnSettled(session),
      () => {
        session.running = undefined;
        console.error("Could not finish a Worker session.");
      },
    );
  }

  #turnSettled(session: Runtime): void {
    session.running = undefined;
    if (!session.closing && session.canceled !== undefined) {
      void this.#finish(session, { kind: "canceled", reason: session.canceled }).catch(() => {
        console.error("Could not finish Worker session cancellation.");
      });
    } else if (!session.projectHold && !session.closing && session.prompts.length > 0) {
      this.#startTurn(session, false);
    }
  }

  #holdForBudget(session: Runtime, error: WorkerBudgetHeld): void {
    session.budgetHeld = true;
    session.closing = true;
    session.acceptingPrompts = false;
    session.deadline?.clear();
    recordRuntimeBudgetHold(
      this.#deps.log,
      this.#meta(session),
      session.row.id,
      session.issue.id,
      error.reason,
      this.#shutdown.signal,
    );
  }

  async #run(session: Runtime, first: boolean): Promise<void> {
    const { request, row, issue, projectId } = session;
    const { board, clock } = this.#deps;
    const controller = new AbortController();
    session.controller = controller;
    const signal = controller.signal;
    let outcome: Outcome;
    try {
      if (first) {
        this.#event(session, "session.started", {
          phase: "before_prepare",
          unpushedRefs: request.unpushedRefs ?? [],
        });
        if (!session.reentry && !request.initialPromptRecorded) {
          this.#emit(session, {
            type: "prompt",
            body: mask(request.directive, Number.MAX_SAFE_INTEGER),
          });
        }
      }
      const actor = board.getActor(row.workerId);
      const spec = session.spec ?? (actor === undefined ? undefined : roleSpec(actor));
      if (
        spec === undefined ||
        actor?.kind !== "worker" ||
        actor.disabled ||
        request.workerId !== row.workerId ||
        request.issueId !== row.issueId ||
        request.role !== spec.id ||
        row.roleId !== spec.id ||
        request.model !== row.model ||
        request.effort !== row.effort ||
        spec.writesBranch !== row.writes ||
        request.branch !== row.branch ||
        (spec.writesBranch
          ? row.branch === null || row.branch !== issue.branch
          : row.branch !== null) ||
        (request.readBranch !== undefined &&
          (spec.writesBranch || request.readBranch !== issue.branch))
      ) {
        throw new ToolFailure("invalid_input", "Worker session settings do not match the request.");
      }
      session.spec = spec;
      // Reject unknown configured tools before workspace preparation.
      let available = workerToolNames(spec);
      const project = board.getProject(projectId);
      if (project === undefined) throw notFound("The project");
      const settings = projectSettings(project);
      if (session.reentry) {
        const { store, origin, expected, limits } = session.reentry;
        const proof = store.readReentryEvidence(origin, false, true);
        if (
          proof.kind !== "found" ||
          !proof.checkout ||
          proof.toolMillis === undefined ||
          proof.requestFingerprint !== expected.requestFingerprint ||
          proof.checkpoint !== expected.checkpoint ||
          limits.steps > Math.min(proof.limits.steps, spec.limits.maxSteps) ||
          limits.millis >
            Math.min(proof.limits.millis - proof.toolMillis, spec.limits.maxRunMinutes * MINUTE) ||
          proof.checkout.head !== session.reentry.owner.checkout.head ||
          proof.checkout.repository !== settings.repo
        )
          throw new ToolFailure("conflict", "Consumed read evidence changed.");
      }
      const deadline = this.#deadline(session, spec);
      const checkTime = () => {
        if (session.projectHold) throw session.projectHold;
        session.owner?.assert();
        if (!signal.aborted && clock.now() >= deadline.at) {
          session.runLimitReached = true;
          controller.abort(deadline.failure);
        }
        signal.throwIfAborted();
      };
      if (session.canceled !== undefined) controller.abort();
      checkTime();
      if (first) {
        if (row.writes)
          await this.#deps.finalizer?.pinPublication?.(row.id, request.resumeFrom, signal);
        checkTime();
        const identifyOwner = this.#deps.workspace.preparationOwner;
        const owner = row.writes ? identifyOwner?.call(this.#deps.workspace) : undefined;
        if (row.writes && identifyOwner !== undefined && !isPreparationOwner(owner)) {
          throw new ToolFailure("conflict", "The Runner preparation owner could not be recorded.");
        }
        this.#event(
          session,
          "session.preparing",
          owner === undefined ? {} : { runnerOwnerFingerprint: owner },
        );
        session.preparationStarted = true;
        const generation = await this.#prepareWorkspace(
          session,
          {
            sessionId: row.id,
            issueId: issue.id,
            branch: row.branch,
            baseRef: request.baseRef,
            ...(request.resumeFrom === undefined ? {} : { resumeFrom: request.resumeFrom }),
            ...(request.unpushedRefs === undefined
              ? {}
              : { unpushedRefs: [...request.unpushedRefs] }),
            ...(request.readBranch === undefined ? {} : { readBranch: request.readBranch }),
          },
          signal,
        );
        checkTime();
        this.#deps.log.transaction(() => {
          if (row.writes && owner !== undefined && generation !== undefined)
            board.recordRunnerPreparation(projectId, row.id, issue.id, owner, generation);
          this.#event(session, "session.prepared", {});
        });
        checkTime();
        if (session.reentry) {
          await this.#replayReadTools(session, spec, settings, available, checkTime);
          return;
        }
        const checkpoints = board.listVerifiedRunnerCheckpoints(row.id);
        available = workerToolNames(spec, checkpoints.length > 0);
        session.history = [
          {
            role: "user",
            content: workerPrompt(
              board,
              row,
              issue,
              spec,
              settings,
              request,
              available.has("inspect_checkpoint") || available.has("apply_checkpoint")
                ? checkpoints
                : [],
            ),
          },
        ];
      } else {
        available = workerToolNames(spec, board.listVerifiedRunnerCheckpoints(row.id).length > 0);
      }
      const result = await this.#generate(session, spec, settings, available, signal, checkTime);
      checkTime();
      if (result.status === "needs_input") {
        session.acceptingPrompts = true;
        this.#emit(
          session,
          {
            type: "elicitation",
            body: [result.summary, ...(result.questions ?? [])].join("\n"),
          },
          "awaitingInput",
          {
            status: "needs_input",
            summary: mask(result.summary, 2048),
            questions: result.questions?.slice(0, 5).map((question) => mask(question, 1024)) ?? [],
          },
        );
        // Accepted steering here is runtime-local. Only this runtime's committed
        // terminal transaction records instruction outcomes; restart never backfills them.
        for (const id of session.submittedInstructions.keys()) session.acceptedInstructions.add(id);
        return;
      }
      outcome =
        result.status === "failed"
          ? { kind: "error", message: result.summary, retainOnly: true, acceptedResult: true }
          : { kind: "done", result };
    } catch (error) {
      session.acceptingPrompts = false;
      if (session.projectHold) {
        if (error !== session.projectHold && !(error instanceof WorkerBudgetHeld))
          session.budgetUncertain = true;
        this.#holdForBudget(session, session.projectHold);
        return;
      }
      let lost = error instanceof ReadOwnershipLost ? error : undefined;
      if (lost === undefined) {
        try {
          session.owner?.assert();
        } catch (ownershipError) {
          if (ownershipError instanceof ReadOwnershipLost) lost = ownershipError;
          // A storage error here is not a lost lease. Let #finish retry the read.
        }
      }
      if (lost !== undefined) {
        session.closing = true;
        session.deadline?.clear();
        this.#runs.delete(row.id);
        if (session.canceled !== undefined) throw lost;
        return;
      }
      if (error instanceof WorkerBudgetHeld && session.canceled === undefined) {
        this.#holdForBudget(session, error);
        return;
      }
      // A provider may reject after the wall-clock limit, but before the
      // deadline callback runs. Keep normal cleanup and the original outcome.
      if (
        session.canceled === undefined &&
        !signal.aborted &&
        !this.#shutdown.signal.aborted &&
        session.deadline !== undefined &&
        clock.now() >= session.deadline.at
      ) {
        session.runLimitReached = true;
      }
      outcome =
        session.canceled === undefined
          ? {
              kind: "error",
              message: toolFailure(signal.aborted ? signal.reason : error).error.message,
            }
          : { kind: "canceled", reason: session.canceled };
      if (outcome.kind === "error" && error instanceof ReadWorkerJournalUnsent) {
        outcome.message = error.message;
        outcome.journalUnsent = error.unsentInstructions;
      }
      // Keep the useful, redacted error from a model provider.
      else if (
        outcome.kind === "error" &&
        !signal.aborted &&
        error instanceof Error &&
        !(error instanceof ToolFailure) &&
        toolFailure(error).error.code === "upstream"
      ) {
        outcome.message = mask(error.message || "The Worker run failed.", 500);
      }
    } finally {
      this.#firstActivity(session);
      session.controller = undefined;
    }
    if (session.canceled !== undefined) outcome = { kind: "canceled", reason: session.canceled };
    await this.#finish(session, outcome);
  }

  #deadline(session: Runtime, spec: RoleSpec): Deadline {
    if (session.deadline !== undefined) return session.deadline;
    const at =
      session.startedAt +
      Math.min(session.reentry?.limits.millis ?? Infinity, spec.limits.maxRunMinutes * MINUTE);
    const failure = new ToolFailure(
      "timeout",
      `The run exceeded ${spec.limits.maxRunMinutes} minutes.`,
    );
    const clear = watchDeadline(
      Math.max(0, at - this.#deps.clock.now()),
      () => {
        if (session.closing) return;
        if (session.canceled === undefined && !session.controller?.signal.aborted)
          session.runLimitReached = true;
        if (session.controller !== undefined) {
          session.controller.abort(failure);
        } else {
          // Waiting for a person's reply is still part of this session.
          void this.#finish(session, {
            kind: "error",
            message: failure.error.message,
          }).catch(() => {
            console.error("Could not record a Worker deadline.");
          });
        }
      },
      true,
    );
    session.deadline = { at, failure, clear };
    return session.deadline;
  }

  async #prepareWorkspace(
    session: Runtime,
    input: WorkspacePrepare,
    signal: AbortSignal,
  ): Promise<string | undefined> {
    // Normalize a synchronous adapter exception to the same preparation path.
    let preparing: Promise<{ head: string; runnerGeneration?: string }>;
    try {
      preparing = this.#deps.board.withWorkspacePreparation(session.issue.id, () => {
        session.owner?.assert();
        if (session.reentry) {
          const borrow = this.#deps.workspace.borrowSavedReadCheckout;
          if (!borrow) throw new ToolFailure("conflict", "Saved read checkout cannot be borrowed.");
          return borrow.call(this.#deps.workspace, this.#deps.board, session.reentry.owner, signal);
        }
        return this.#deps.workspace.prepare(input, signal);
      });
    } catch (error) {
      preparing = Promise.reject(error);
    }
    let settled = false;
    const confirmSettlement = () => {
      settled = true;
    };
    const done = preparing.then(confirmSettlement, confirmSettlement);
    try {
      const prepared = await abortable(preparing, signal);
      signal.throwIfAborted();
      if (!session.writes)
        session.readCheckout = runnerReadCheckout(prepared, input.sessionId, input.issueId);
      if (
        session.reentry &&
        (session.readCheckout?.head !== session.reentry.owner.checkout.head ||
          session.readCheckout.repository !== session.reentry.owner.checkout.repository)
      )
        throw new ToolFailure("conflict", "Saved read checkout changed.");
      return prepared.runnerGeneration;
    } catch (error) {
      session.abandonedPreparation = { settled: () => settled, done };
      throw error;
    }
  }

  async #discardPreparation(
    session: Runtime,
    preparation: Preparation,
    outcome: Outcome["kind"],
  ): Promise<void> {
    const discard = () => {
      if (session.projectHold) return Promise.reject(session.projectHold);
      return this.#deps.workspace.discardPreparation(session.row.id);
    };
    const ownedDiscard = (signal: AbortSignal) =>
      this.#withCleanupOwner(session, signal, discard, true);
    const timeout = new ToolFailure("timeout", "Could not verify that Worker preparation stopped.");
    const cleanupMs = this.#deps.limits?.prepareCleanupMs ?? CLEANUP_MS;
    let postSettlement: Promise<void> | undefined;
    try {
      await withCleanupDeadline(cleanupMs, timeout, async (signal) => {
        if (!preparation.settled()) {
          await abortable(ownedDiscard(signal), signal);
          await abortable(preparation.done, signal);
        }
        signal.throwIfAborted();
        await abortable(
          this.#withCleanupOwner(session, signal, () => (postSettlement = discard()), true),
          signal,
        );
      });
    } catch (error) {
      if (error instanceof ReadOwnershipLost) throw error;
      // A late discard can confirm cleanup only after the old preparation has
      // settled. The runner contract permits it to overlap an earlier discard.
      // The foreground deadline remains bounded; this observer can still
      // record the exact call's eventual success without blocking the Worker.
      const confirmation =
        postSettlement ??
        preparation.done.then(() =>
          session.owner === undefined
            ? discard()
            : withCleanupDeadline(cleanupMs, timeout, ownedDiscard),
        );
      void confirmation
        .then(async () => {
          session.latePreparationDiscarded = outcome;
          await this.#recordLateDiscardAndRelease(session);
        })
        .catch(() => {
          console.error("Could not confirm a late Worker preparation discard.");
        });
      throw error;
    }
  }

  async #recordLateDiscardAndRelease(session: Runtime): Promise<void> {
    if (session.projectHold || !this.#deps.log.isOpen) return;
    const outcome = session.latePreparationDiscarded;
    if (outcome === undefined) return;
    session.lateDiscardRecord ??= this.#retryTerminalStorage(() =>
      this.#event(session, "session.prepare_discarded", { outcome, late: true }),
    ).catch((error: unknown) => {
      session.lateDiscardRecord = undefined;
      throw error;
    });
    await session.lateDiscardRecord;
    await this.#releaseAfterLateDiscard(session);
  }

  async #retryTerminalStorage(operation: () => void, signal?: AbortSignal): Promise<void> {
    for (let attempt = 1; ; attempt++) {
      signal?.throwIfAborted();
      try {
        operation();
        return;
      } catch (error) {
        if (error instanceof ReadOwnershipLost || attempt >= TERMINAL_ATTEMPTS) throw error;
        await waitForInterval(this.#deps.limits?.terminalRetryMs ?? TERMINAL_RETRY_MS, signal);
      }
    }
  }

  async #releaseAfterLateDiscard(session: Runtime): Promise<void> {
    const { finalizer, board } = this.#deps;
    const outcome = session.latePreparationDiscarded;
    if (
      session.projectHold ||
      !session.writes ||
      finalizer === undefined ||
      outcome === undefined ||
      !session.terminalCommitted ||
      session.terminal?.finalized === true ||
      session.lateFinalization !== undefined
    )
      return;
    const timeout = new ToolFailure(
      "timeout",
      "The late Worker finalization did not finish in time.",
    );
    session.lateFinalization = (async () => {
      for (let attempt = 1; ; attempt++) {
        let settlement: Promise<undefined | FinishResult> | undefined;
        try {
          await withCleanupDeadline(
            this.#deps.limits?.finalizationMs ?? FINALIZATION_MS,
            timeout,
            async (signal) => {
              // This preparation-discard path has no worktree or remote effect;
              // the finalizer's only effect is its idempotent durable empty plan.
              settlement = finalizer.finalize(
                session.row.id,
                outcome === "canceled" ? "canceled" : "error",
                {
                  preparationDiscarded: true,
                  signal,
                  deferRelease: true,
                },
              );
              await abortable(settlement, signal);
              signal.throwIfAborted();
              board.finalizeSession(session.row.id, this.#meta(session));
            },
          );
          return;
        } catch (error) {
          if (error === timeout) {
            // Deadline bounds the foreground wait, not the underlying operation.
            // Do not overlap an unknown attempt; settle it before retrying.
            console.error("Late Worker finalization timed out; awaiting confirmation.");
            await settlement?.catch(() => undefined);
          }
          if (attempt >= TERMINAL_ATTEMPTS) throw error;
          if (board.getSession(session.row.id)?.finalizedAt != null) return;
          await waitForInterval(this.#deps.limits?.terminalRetryMs ?? TERMINAL_RETRY_MS);
        }
      }
    })().catch((error: unknown) => {
      session.lateFinalization = undefined;
      throw error;
    });
    await session.lateFinalization;
  }

  async #replayReadTools(
    session: Runtime,
    spec: RoleSpec,
    settings: ProjectSettings,
    available: ReadonlySet<WorkerToolName>,
    checkTime: () => void,
  ): Promise<void> {
    const resume = session.reentry;
    if (!resume) throw new Error("Missing consumed read.");
    const { store, origin, binding, expected } = resume;
    const unverified = () =>
      new ToolFailure("conflict", "Read replay evidence could not be confirmed.");
    const history = await store.restoreReentryHistory(origin, expected);
    checkTime();
    if (history.kind !== "restored" || history.system !== workerSystem(spec)) throw unverified();
    for (const [slot, call] of history.calls.entries()) {
      if (!isWorkerTool(call.toolName) || !available.has(call.toolName)) throw unverified();
      if (call.receipt.kind === "candidate") continue;
      const input = { slot, toolName: call.toolName, input: call.input };
      let confirmed = false;
      await this.#queueTool(
        session,
        settings,
        available,
        call.toolName,
        call.input,
        call.providerCallId,
        checkTime,
        () => {
          if (!store.writeReentryReceipt(binding, origin, input, { kind: "start" }))
            throw unverified();
          return (record) => {
            checkTime();
            confirmed = store.writeReentryReceipt(binding, origin, input, {
              kind: "finish",
              record,
            });
            if (!confirmed) throw unverified();
          };
        },
      );
      checkTime();
      if (!confirmed) throw unverified();
    }
    const evidence = store.readReentryEvidence(origin, false, true);
    if (evidence.kind !== "found") throw unverified();
    const restored = await store.restoreReentryHistory(origin, evidence);
    checkTime();
    if (
      restored.kind !== "restored" ||
      restored.nextPrompt === null ||
      !store.settleReentryTools(binding, origin, this.#deps.clock.iso())
    )
      throw unverified();
    session.history = restored.next;
    session.reentryReady = true;
  }

  async #generate(
    session: Runtime,
    spec: RoleSpec,
    settings: ProjectSettings,
    available: ReadonlySet<WorkerToolName>,
    signal: AbortSignal,
    checkTime: () => void,
  ): Promise<WorkerResult> {
    const { connector } = this.#deps;
    let beginReceipt: BeginReadToolReceipt | undefined;
    const tools: ToolSet = {};
    for (const name of available) {
      tools[name] = tool({
        description: WORKER_TOOL_DESCRIPTIONS[name],
        inputSchema: zodSchema<unknown>(WORKER_INPUTS[name]),
        execute: (raw: unknown, { toolCallId }: { toolCallId: string }) =>
          this.#queueTool(
            session,
            settings,
            available,
            name,
            raw,
            toolCallId,
            checkTime,
            beginReceipt,
          ),
      });
    }
    const { request, row, issue, projectId } = session;
    const redact = connector.redactOutputText?.bind(connector, request.model) ?? redactText;
    const prompt = session.history[0]?.content;
    if (typeof prompt !== "string") throw new Error("The Worker context is missing.");
    const retries = this.#deps.limits?.formatRetries ?? 2;
    let remaining = spec.limits.maxSteps;
    const stepLimit = () =>
      new ToolFailure(
        "limit",
        `The run exceeded the limit of ${spec.limits.maxSteps} model steps.`,
      );
    let fixes = 0;
    let correcting = false;
    this.#watchFirstActivity(session, signal);
    while (true) {
      checkTime();
      if (remaining === 0) throw stepLimit();
      let last: ModelStep | undefined;
      let result: WorkerResult | undefined;
      let lastRequest = session.history;
      const conversation = session.history;
      let unsent: QueuedPrompt[] = [];
      let preflight: Promise<boolean> | undefined;
      const run = connector.run({
        role: request.role,
        assertWorkerBudget: () => assertWorkerBudget(this.#deps.board, projectId),
        model: request.model,
        effort: request.effort,
        system: workerSystem(spec),
        prompt,
        tools,
        maxSteps: remaining,
        captureInput: true,
        ...(row.writes
          ? {}
          : {
              readWorkerSessionId: row.id,
              bindWorkerToolReceipt: (begin) => {
                beginReceipt = begin;
              },
              ...(session.owner === undefined ? {} : { assertWorkerOwner: session.owner.assert }),
              observeWorkerPreflight: (notSent) => {
                preflight = notSent;
              },
              ...(session.readCheckout === undefined
                ? {}
                : { readWorkerCheckout: session.readCheckout }),
              readWorkerLimits: () =>
                session.deadline === undefined
                  ? undefined
                  : {
                      steps: remaining,
                      millis: Math.max(0, session.deadline.at - this.#deps.clock.now()),
                    },
              checkWorkerTime: () => {
                // Let the journal classify a definitely unsent attempt before
                // the generic abort race can replace it with an untyped timeout.
                const deadline = session.deadline;
                if (deadline && this.#deps.clock.now() >= deadline.at) throw deadline.failure;
              },
            }),
        signal,
        record: (entry, snapshot, captureFailed, attempt) => {
          if (signal.aborted || (session.closing && !session.repairing)) return;
          const { text, ...metadata } = entry as typeof entry & { text?: string };
          const payload =
            text !== undefined && !session.resultRedacted
              ? { ...metadata, text: mask(text, Number.MAX_SAFE_INTEGER) }
              : metadata;
          this.#deps.log.appendModelTurn(
            {
              projectId,
              threadId: issue.threadId,
              actor: { kind: "worker", id: row.workerId },
              trust: "relay",
              payload: {
                role: request.role,
                refs: { sessionId: row.id, issueId: issue.id },
                callFingerprint: session.activeFingerprint,
                ...payload,
              },
            },
            snapshot,
            captureFailed,
            attempt,
          );
        },
        workerGenerate: (options) =>
          generateText({
            ...options,
            abortSignal: signal,
            prepareStep: async ({ messages, stepNumber }) => {
              checkTime();
              if (remaining === 0) throw stepLimit();
              session.owner?.checkpoint();
              preflight = undefined;
              const priorMessages = stepNumber === 0 ? conversation : messages;
              remaining--;
              // The last step includes everything previously accepted. Refuse
              // new prompts until a further turn is known to be possible.
              if (remaining === 0) session.acceptingPrompts = false;
              const queued = session.prompts.slice();
              let allowed: boolean[] | undefined;
              for (let attempt = 0; allowed === undefined; attempt++) {
                try {
                  // A transient lookup cannot consume prompts or write
                  // partial refusal effects. Recheck the whole same batch.
                  allowed = queued.map((entry) => {
                    if (entry === session.repairPrompt) return true;
                    try {
                      assertWorkerCallNotRepeated(
                        this.#deps.log,
                        projectId,
                        issue.id,
                        entry.fingerprint,
                      );
                      return true;
                    } catch (error) {
                      if (
                        error instanceof ToolFailure &&
                        error.message === REPEATED_WORKER_FAILURE_MESSAGE
                      )
                        return false;
                      throw error;
                    }
                  });
                } catch {
                  if (attempt + 1 >= QUEUED_GATE_ATTEMPTS)
                    throw new ToolFailure(
                      "upstream",
                      "The Worker could not verify queued directives.",
                    );
                  await delay(10, undefined, { signal });
                  checkTime();
                }
              }
              // New arrivals, if any, stay queued for the next request.
              session.prompts.splice(0, queued.length);
              const pending = queued.filter((entry, index) => {
                if (allowed[index]) {
                  if (entry.deferredActivity !== undefined) {
                    try {
                      this.#emit(session, { type: "prompt", body: entry.deferredActivity });
                    } catch {
                      console.warn("The Worker could not record an accepted queued directive.");
                    }
                  }
                  return true;
                }
                // Gate refusals are outside the outcome ledger: the directive never
                // enters the request batch, and the refusal has its own audit path.
                if (entry.attemptId !== undefined) {
                  // Persist mechanically scoped delegate retry evidence
                  // independently of the optional denial audit and UI note.
                  try {
                    this.#deps.log.savepoint(() => {
                      this.#event(
                        session,
                        "session.prompt_refused",
                        { reason: "repeated_failure" },
                        entry.attemptId,
                      );
                    });
                  } catch {
                    console.warn("The Worker could not record the queued directive outcome.");
                  }
                }
                try {
                  this.#deps.log.savepoint(() => {
                    this.#event(
                      session,
                      "session.prompt_rejected",
                      { reason: "repeated_failure", code: "conflict" },
                      entry.attemptId,
                    );
                    this.#emit(session, { type: "error", body: REPEATED_WORKER_FAILURE_MESSAGE });
                  });
                } catch {
                  console.warn("The Worker could not record a queued directive refusal.");
                }
                return false;
              });
              const submitted = pending.filter((entry) => entry !== session.repairPrompt);
              unsent = submitted;
              for (const { instruction } of submitted) {
                if (instruction) session.submittedInstructions.set(instruction.id, instruction);
              }
              if (submitted.length > 0) {
                // Use the directive(s) consumed by this request, never a later
                // queued submission. A mixed batch cannot prove one identity.
                const fingerprints = new Set(
                  submitted.map(({ fingerprint }) => fingerprint ?? null),
                );
                session.activeFingerprint =
                  fingerprints.size === 1 ? (submitted[0]?.fingerprint ?? null) : null;
                try {
                  this.#deps.log.savepoint(() =>
                    recordCallIdentity(
                      this.#deps.log,
                      this.#meta(session),
                      issue.id,
                      row.id,
                      session.activeFingerprint,
                    ),
                  );
                } catch {
                  // This optional observation cannot interrupt a Worker request.
                }
              }
              lastRequest = this.#rewriteDenied(
                [...priorMessages, ...pending.map(({ message }) => message)],
                session.denied,
              );
              return { messages: lastRequest, ...(correcting ? { activeTools: [] } : {}) };
            },
            onStepFinish: async (step) => {
              if (
                !signal.aborted &&
                (!session.closing || session.repairing) &&
                step.toolCalls.length === 0 &&
                step.finishReason === "stop"
              ) {
                // Scan raw output as well as all decoded JSON tokens before
                // the parser validates or discards any result fields.
                let changed = redact(step.text) !== step.text;
                if (!changed) {
                  result = readWorkerResult(step.text, spec.writesBranch, redact, (json) => {
                    changed = workerResultJsonNeedsRedaction(json, redact);
                    return changed;
                  });
                }
                // Set the disposition before the connector records model output.
                // Usage metadata is retained, but the result body is not.
                if (changed) {
                  result = undefined;
                  session.resultRedacted = true;
                  session.acceptingPrompts = false;
                }
              }
              await options.onStepFinish?.(step);
              if (signal.aborted || (session.closing && !session.repairing)) return;
              last = step;
              this.#observe(session, correcting ? new Set<WorkerToolName>() : available, step);
            },
          }),
      });
      try {
        await abortable(run, signal);
      } catch (error) {
        if (error instanceof WorkerBudgetHeld) throw error;
        if (
          error instanceof ReadWorkerJournalUnsent ||
          (session.runLimitReached && session.canceled === undefined && (await preflight))
        ) {
          session.acceptingPrompts = false;
          for (const { instruction } of unsent) {
            if (!instruction) continue;
            session.submittedInstructions.delete(instruction.id);
            session.unsentInstructions.push(instruction);
          }
          const queued = session.prompts.filter((entry) => entry !== session.repairPrompt);
          for (const { instruction } of queued) {
            if (instruction) session.unsentInstructions.push(instruction);
          }
          throw new ReadWorkerJournalUnsent(unsent.length + queued.length);
        }
        if (
          error instanceof ReadWorkerJournalResultRejected &&
          error.resultRedacted &&
          !signal.aborted
        ) {
          session.journalResultRedacted = true;
          session.acceptingPrompts = false;
        }
        throw error;
      }
      if (session.resultRedacted) throw new ToolFailure("forbidden", REDACTED_RESULT_NOTICE);
      checkTime();
      const step = last as ModelStep | undefined;
      if (step === undefined) throw new Error("The model returned no Worker step.");
      session.history = [
        ...lastRequest,
        ...this.#rewriteDenied(step.response.messages, session.denied),
      ];
      if (step.toolCalls.length > 0 || step.finishReason === "tool-calls") {
        if (remaining === 0) throw stepLimit();
        throw new ToolFailure("upstream", "The model stopped before completing its tool calls.");
      }
      if (step.finishReason !== "stop") {
        throw new ToolFailure(
          "upstream",
          `The model did not finish its Worker response: ${step.finishReason}.`,
        );
      }
      if (result !== undefined && session.prompts.length === 0) {
        if (result.status !== "needs_input") session.acceptingPrompts = false;
        return result;
      }
      if (remaining === 0) throw stepLimit();
      if (session.prompts.length > 0) {
        correcting = false;
        continue;
      }
      if (fixes >= retries) {
        throw new ToolFailure("invalid_input", "The model did not return a valid WorkerResult.");
      }
      fixes++;
      if (step.text.trim().length > 0) {
        this.#emit(
          session,
          { type: "thought", body: mask(step.text, 4_000), ephemeral: true },
          "active",
        );
      }
      correcting = true;
      session.history.push({ role: "user", content: correctionPrompt() });
    }
  }

  #rewriteDenied(
    messages: readonly ModelMessage[],
    denied: ReadonlyMap<string, WorkerToolFailure>,
  ): ModelMessage[] {
    return messages.map((message): ModelMessage => {
      if (message.role !== "tool") return message;
      return {
        ...message,
        content: message.content.map((part) => {
          const failure = part.type === "tool-result" ? denied.get(part.toolCallId) : undefined;
          return part.type === "tool-result" && failure !== undefined
            ? { ...part, output: { type: "error-json", value: failure } }
            : part;
        }),
      };
    });
  }

  #observe(session: Runtime, allowed: ReadonlySet<WorkerToolName>, step: ModelStep): void {
    if (step.text.trim().length > 0 || step.toolCalls.length > 0) this.#firstActivity(session);
    if (step.text.trim().length > 0 && step.toolCalls.length > 0) {
      this.#emit(
        session,
        { type: "thought", body: mask(step.text, 4_000), ephemeral: true },
        "active",
      );
    }
    for (const call of step.toolCalls) {
      let action = session.actions.get(call.toolCallId);
      session.actions.delete(call.toolCallId);
      if (action === undefined) {
        const absent = !isWorkerTool(call.toolName) || !allowed.has(call.toolName);
        const error = absent
          ? toolDenied()
          : new ToolFailure("invalid_input", "Invalid Worker tool input.");
        const failure = toolFailure(error);
        session.denied.set(call.toolCallId, failure);
        action = {
          type: "action",
          action: mask(call.toolName || "(unnamed tool)", 200),
          parameter: inputSummary(call.toolName, call.input),
          result: brief(failure, 500),
        };
      }
      this.#emit(session, action, "active");
    }
  }

  #queueTool(
    session: Runtime,
    settings: ProjectSettings,
    available: ReadonlySet<WorkerToolName>,
    name: WorkerToolName,
    raw: unknown,
    callId: string,
    checkTime: () => void,
    beginReceipt?: BeginReadToolReceipt,
  ): Promise<unknown> {
    this.#firstActivity(session);
    const fingerprint = session.activeFingerprint;
    const call = session.toolTail.then(async () => {
      let result: unknown;
      try {
        checkTime();
        if (session.closing && !session.repairing)
          throw new ToolFailure("conflict", "The Worker session is closing.");
        const checked = checkWorkerTool(available, settings.workerCommands, name, raw);
        if (session.projectHold) throw session.projectHold;
        const finishReceipt = beginReceipt?.(callId, name, raw);
        session.inWorkspaceCall = true;
        try {
          result = await this.#deps.workspace.call(session.row.id, checked.name, checked.input);
        } catch (error) {
          session.budgetUncertain = true;
          finishReceipt?.();
          throw error;
        } finally {
          session.inWorkspaceCall = false;
        }
        finishReceipt?.({ result });
      } catch (error) {
        result = toolFailure(error);
      }
      if (session.projectHold) return result;
      session.owner?.assert();
      workerToolObservation(
        this.#deps.log,
        this.#meta(session),
        session.issue.id,
        session.row.id,
        name,
        raw,
        result,
        fingerprint,
      );
      session.actions.set(callId, {
        type: "action",
        action: name,
        parameter: inputSummary(name, raw),
        result: brief(result, 500),
      });
      return result;
    });
    // File mutations and commands sharing a worktree must finish in submission order.
    session.toolTail = call.then(
      () => undefined,
      () => undefined,
    );
    return call;
  }

  #watchFirstActivity(session: Runtime, signal: AbortSignal): void {
    this.#firstActivity(session);
    const shutdown = this.#shutdown.signal;
    if (signal.aborted || shutdown.aborted || session.firstActivityNoticeFinished) return;

    const { board, log } = this.#deps;
    const { row, issue } = session;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let unsubscribe: (() => void) | undefined;
    let retries = 0;
    const stop = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", stop);
      shutdown.removeEventListener("abort", stop);
      unsubscribe?.();
      if (session.stopFirstActivityWatch === stop) session.stopFirstActivityWatch = undefined;
    };
    const finish = () => {
      session.firstActivityNoticeFinished = true;
      stop();
    };
    const attempt = () => {
      if (
        signal.aborted ||
        shutdown.aborted ||
        (session.closing && !session.repairing) ||
        !log.isOpen
      ) {
        stop();
        return;
      }
      try {
        session.owner?.assert();
        const current = board.getSession(row.id);
        if (current === undefined || CLOSED.has(current.state)) {
          stop();
          return;
        }
        // This is a transactional insert-or-no-op scoped to the same notice.
        recordWorkerWatchdog(log, row, issue, WORKER_UNRESPONSIVE);
        finish();
      } catch (error) {
        if (error instanceof ReadOwnershipLost) return stop();
        if (retries === 0) console.error("Could not record that a Worker is unresponsive.");
        if (retries >= FIRST_ACTIVITY_NOTICE_RETRIES) {
          console.error("Could not record that a Worker is unresponsive after retrying.");
          finish();
          return;
        }
        if (session.stopFirstActivityWatch !== stop) return;
        unsubscribe ??= log.subscribe(({ line }) => {
          if (
            line.project !== issue.projectId ||
            line.payload.sessionId !== row.id ||
            line.payload.issueId !== issue.id
          )
            return;
          if (line.type === WORKER_UNRESPONSIVE) finish();
          else if (line.type === "session.updated") {
            const state = line.payload.state as { to?: string } | undefined;
            if (state?.to !== undefined && CLOSED.has(state.to)) stop();
          }
        });
        retries++;
        timer = setTimeout(attempt, FIRST_ACTIVITY_NOTICE_RETRY_MS);
      }
    };
    session.stopFirstActivityWatch = stop;
    signal.addEventListener("abort", stop, { once: true });
    shutdown.addEventListener("abort", stop, { once: true });
    timer = setTimeout(attempt, this.#deps.limits?.firstActivityMs ?? 10_000);
  }

  #firstActivity(session: Runtime): void {
    session.stopFirstActivityWatch?.();
  }

  async #repair(
    session: Runtime,
    instruction: string,
    finalization: AbortSignal,
  ): Promise<"retain_only" | undefined> {
    finalization.throwIfAborted();
    const shutdown = this.#shutdown.signal;
    const { board, clock, log } = this.#deps;
    // Do not start, inspect or release a correction during shutdown. Recovery
    // still owns any worktree whose settlement could not be verified in time.
    if (shutdown.aborted || !log.isOpen) throw new RepairCleanupFailure();
    const project = board.getProject(session.projectId);
    const spec = session.spec;
    if (project === undefined || spec === undefined || !spec.writesBranch) {
      throw new ToolFailure("conflict", "The Worker cannot run a finalization correction.");
    }
    const settings = projectSettings(project);
    const timer = new AbortController();
    const signal = AbortSignal.any([timer.signal, finalization, shutdown]);
    const deadline = this.#deadline(session, spec);
    const remaining = deadline.at - clock.now();
    if (remaining <= 0) {
      session.runLimitReached = true;
      throw deadline.failure;
    }
    const expire = () => {
      if (!signal.aborted) {
        session.runLimitReached = true;
        timer.abort(deadline.failure);
      }
    };
    const stopTimer = watchDeadline(remaining, expire);
    const check = () => {
      if (clock.now() >= deadline.at) expire();
      signal.throwIfAborted();
    };
    session.repairing = true;
    const prompt: QueuedPrompt = { message: { role: "user", content: instruction } };
    let failure: { cause: unknown } | undefined;
    let recordFailure: { cause: unknown } | undefined;
    let retainOnly = false;
    try {
      // Persist closed-by-default before correction can begin. A crash or a
      // failed write of the correction disposition cannot authorize publication.
      board.beginFinish(session.row.id, "done");
      board.updateFinish(session.row.id, { retainOnly: true });
      session.repairPrompt = prompt;
      session.prompts.push(prompt);
      this.#emit(session, { type: "prompt", body: instruction });
      const result = await this.#generate(
        session,
        spec,
        settings,
        workerToolNames(spec, board.listVerifiedRunnerCheckpoints(session.row.id).length > 0),
        signal,
        check,
      );
      retainOnly = result.status === "failed";
      if (retainOnly) {
        // Persist the model's refusal before cleanup or recovery can interrupt the turn.
        board.updateFinish(session.row.id, { retainOnly: true });
      }
    } catch (cause) {
      // Keep the original failed disposition even if audit storage is down.
      if (cause instanceof WorkerBudgetHeld) throw cause;
      failure = { cause };
      try {
        if (session.resultRedacted) {
          // Correction has already committed retain-only before calling the model.
          // This adds the reason without clearing that preexisting hold on failure.
          await this.#persistRedactedHold(session, "done");
        } else if (log.isOpen) {
          board.updateFinish(session.row.id, { retainOnly: true });
        }
      } catch (error) {
        recordFailure = { cause: error };
      }
    } finally {
      removePrompt(session.prompts, prompt);
      delete session.repairPrompt;
      session.repairing = false;
      stopTimer();
      this.#firstActivity(session);
    }
    try {
      if (session.inWorkspaceCall) await this.#stopWorkspace(session);
      else await session.toolTail;
    } catch {
      // The finalizer cannot safely inspect or release this worktree.
      throw new RepairCleanupFailure();
    }
    if (shutdown.aborted || !log.isOpen || recordFailure !== undefined)
      throw new RepairCleanupFailure();
    if (retainOnly && failure === undefined) return "retain_only";
    if (failure !== undefined) throw failure.cause;
    // The correction and its cleanup both completed, so publication may again
    // be considered under the normal finalizer checks.
    try {
      board.updateFinish(session.row.id, { retainOnly: false });
    } catch {
      throw new RepairCleanupFailure();
    }
    return undefined;
  }

  #finish(session: Runtime, outcome: Outcome): Promise<void> {
    // A cancel awaiting the main turn can resume after that turn committed.
    if (this.#runs.get(session.row.id) !== session) return Promise.resolve();
    if (session.finishing === undefined) {
      // Shutdown drains active work; it must not restart a sleeping retry.
      if (session.readTerminalRetryScheduled && this.#shutdown.signal.aborted)
        return Promise.resolve();
      session.closing = true;
      session.deadline?.clear();
      if (session.owner !== undefined) session.readTerminalIntent ??= outcome;
      session.finishing = Promise.resolve()
        .then(async () => {
          if (session.projectHold) throw session.projectHold;
          if (session.owner !== undefined) {
            await this.#retryTerminalStorage(
              () => session.owner?.assert(),
              session.readTerminalRetryDelay === undefined ? undefined : this.#shutdown.signal,
            );
          }
          session.terminal ??= await this.#collectTerminal(
            session,
            session.readTerminalIntent ?? outcome,
          );
          await this.#recordTerminal(session, session.terminal);
        })
        .catch((error: unknown) => {
          if (error instanceof ReadOwnershipLost) this.#runs.delete(session.row.id);
          if (error instanceof WorkerBudgetHeld) return this.#holdForBudget(session, error);
          else if (session.readPreparationDiscarded) this.#scheduleReadTerminal(session);
          throw error;
        })
        .finally(() => {
          session.finishing = undefined;
        });
    }
    return session.finishing;
  }

  #scheduleReadTerminal(session: Runtime): void {
    const signal = this.#shutdown.signal;
    const outcome = session.readTerminalIntent;
    const canRetry = () =>
      !signal.aborted &&
      !session.projectHold &&
      this.#deps.log.isOpen &&
      !session.terminalCommitted &&
      this.#runs.get(session.row.id) === session;
    if (outcome === undefined || session.readTerminalRetryScheduled || !canRetry()) return;

    const cap = this.#deps.limits?.readTerminalMaxRetryMs ?? READ_TERMINAL_MAX_RETRY_MS;
    const delay = Math.min(
      session.readTerminalRetryDelay ?? this.#deps.limits?.terminalRetryMs ?? TERMINAL_RETRY_MS,
      cap,
    );
    session.readTerminalRetryDelay = Math.min(delay * 2, cap);
    session.readTerminalRetryScheduled = true;
    void waitForInterval(delay, signal)
      .then(() => {
        session.readTerminalRetryScheduled = false;
        if (canRetry()) return this.#finish(session, outcome);
      })
      // The first failure is observed by the turn or caller, not logged on every retry.
      .catch(() => {});
  }

  async #persistRedactedHold(session: Runtime, outcome: Outcome["kind"]): Promise<boolean> {
    const { board, log } = this.#deps;
    for (let attempt = 1; log.isOpen; attempt++) {
      try {
        log.transaction(() => {
          const finish = board.beginFinish(
            session.row.id,
            outcome,
            session.request.unpushedRefs ?? [],
            true,
          );
          board.updateFinish(session.row.id, {
            retainOnly: true,
            proposal: { ...finish.proposal, holdReason: REDACTED_RESULT_REASON },
          });
        });
        return true;
      } catch {
        if (attempt === TERMINAL_ATTEMPTS) break;
        await waitForInterval(this.#deps.limits?.terminalRetryMs ?? TERMINAL_RETRY_MS);
      }
    }
    return false;
  }

  async #collectTerminal(session: Runtime, outcome: Outcome): Promise<TerminalRecord> {
    const { log } = this.#deps;
    if (session.projectHold) throw session.projectHold;
    let holdFailed = false;
    if (session.writes && session.resultRedacted) {
      holdFailed = !(await this.#persistRedactedHold(session, outcome.kind));
      // An unrecorded canceled disposition could be interpreted as publishable
      // on restart. An error without a finish record defaults to retain-only.
      if (holdFailed) {
        outcome = { kind: "error", message: REDACTED_HOLD_STORAGE_NOTICE, retainOnly: true };
      }
    }
    if (session.projectHold) throw session.projectHold;
    const abandoned = holdFailed ? undefined : session.abandonedPreparation;
    const preparationNotStarted = !session.preparationStarted;
    let stopped = false;
    let stopAttempted = false;
    let cleanupError: ToolFailure | undefined;
    let finalizerFailure = holdFailed ? REDACTED_HOLD_STORAGE_NOTICE : undefined;
    try {
      // The runner is the only authority on whether processes stopped. Never
      // advance a failed stop into branch finalization or release.
      if (abandoned !== undefined) {
        if (!session.readPreparationDiscarded) {
          await this.#discardPreparation(session, abandoned, outcome.kind);
          if (session.owner !== undefined) session.readPreparationDiscarded = true;
        }
        if (session.owner === undefined)
          this.#event(session, "session.prepare_discarded", { outcome: outcome.kind });
      } else if (!preparationNotStarted) {
        await this.#stopWorkspace(session, () => {
          stopAttempted = true;
        });
      }
      stopped = true;
    } catch (error) {
      if (error instanceof ReadOwnershipLost) throw error;
      const subject = abandoned === undefined ? "tools" : "preparation";
      cleanupError =
        error instanceof ToolFailure && error.error.code === "timeout"
          ? new ToolFailure("timeout", `Could not verify that Worker ${subject} stopped.`)
          : new ToolFailure(
              "upstream",
              `The engine could not verify that Worker ${subject} stopped.`,
            );
      finalizerFailure = cleanupError.error.message;
    }
    if (stopped && abandoned !== undefined && session.owner !== undefined) {
      // A failed audit read is not evidence that discard failed. Retain the
      // confirmed result so retrying terminal work cannot re-call the adapter.
      await this.#retryTerminalStorage(
        () => this.#event(session, "session.prepare_discarded", { outcome: outcome.kind }),
        session.readTerminalRetryDelay === undefined ? undefined : this.#shutdown.signal,
      );
    }
    if (session.projectHold) throw session.projectHold;
    let finalized = false;
    let verified: undefined | FinishResult;
    let checkpointMissing = false;
    if (session.writes && stopped && !holdFailed && log.isOpen) {
      if (this.#deps.finalizer === undefined) {
        finalizerFailure = "The Worker finalizer is not connected.";
      } else {
        const finalizer = this.#deps.finalizer;
        const timeout = new ToolFailure("timeout", "The Worker finalizer did not finish in time.");
        const publication = new AbortController();
        session.publication = publication;
        try {
          verified = await withCleanupDeadline(
            this.#deps.limits?.finalizationMs ?? FINALIZATION_MS,
            timeout,
            (deadline) => {
              const signal = AbortSignal.any([deadline, publication.signal]);
              return abortable(
                finalizer.finalize(session.row.id, outcome.kind, {
                  signal,
                  deferRelease: true,
                  ...(session.resultRedacted ||
                  (outcome.kind === "error" && outcome.retainOnly === true)
                    ? { retainOnly: true }
                    : {}),
                  ...(abandoned === undefined ? {} : { preparationDiscarded: true }),
                  ...(preparationNotStarted ? { preparationNotStarted: true } : {}),
                  ...(outcome.kind === "done"
                    ? { repair: (instruction) => this.#repair(session, instruction, signal) }
                    : {}),
                  ...(session.request.unpushedRefs === undefined
                    ? {}
                    : { unpushedRefs: session.request.unpushedRefs }),
                }),
                signal,
              );
            },
          );
          finalized = true;
        } catch (error) {
          if (error instanceof WorkerBudgetHeld) throw error;
          checkpointMissing = error instanceof CheckpointMissing;
          if (error === timeout || error instanceof RepairCleanupFailure) {
            stopped = false;
            cleanupError = error instanceof RepairCleanupFailure ? error : timeout;
          }
          finalizerFailure = mask(
            error instanceof Error ? error.message : "Worker finalization failed.",
            500,
          );
        } finally {
          session.publication = undefined;
        }
      }
    }
    return {
      outcome,
      actions: [...session.actions.values()],
      stopped,
      readStopNotAttempted:
        !stopped &&
        !stopAttempted &&
        abandoned === undefined &&
        !preparationNotStarted &&
        session.owner !== undefined,
      finalized,
      cleanupError,
      finalizerFailure,
      checkpointMissing,
      holdFailed,
      verified:
        verified === undefined
          ? undefined
          : { ...verified, filesChanged: [...verified.filesChanged] },
    };
  }

  #withCleanupOwner<T>(
    session: Runtime,
    signal: AbortSignal,
    action: () => Promise<T>,
    allowFinished = false,
  ): Promise<T> {
    if (session.owner === undefined) return action();
    const owner = session.owner;
    const delay = this.#deps.limits?.cleanupRetryMs ?? CLEANUP_RETRY_MS;
    return (async () => {
      for (let attempt = 1; ; attempt++) {
        signal.throwIfAborted();
        try {
          owner.assert(allowFinished);
        } catch (error) {
          if (error instanceof ReadOwnershipLost || attempt >= TERMINAL_ATTEMPTS) throw error;
          await waitForInterval(delay, signal);
          continue;
        }
        // Retry only the ownership read, never the workspace action.
        return action();
      }
    })();
  }

  async #stopWorkspace(session: Runtime, onAttempt?: () => void): Promise<void> {
    const stop = (signal: AbortSignal) =>
      this.#withCleanupOwner(session, signal, () => {
        if (session.projectHold) throw session.projectHold;
        onAttempt?.();
        return this.#deps.workspace.stopAll(session.row.id);
      });
    const timeout = new ToolFailure("timeout", "Could not verify that Worker tools stopped.");
    const callWasRunning = session.inWorkspaceCall;
    const retryMs = this.#deps.limits?.cleanupRetryMs ?? CLEANUP_RETRY_MS;
    await withCleanupDeadline(
      this.#deps.limits?.cleanupMs ?? CLEANUP_MS,
      timeout,
      async (signal) => {
        await abortable(stop(signal), signal);
        if (callWasRunning) {
          // A call that straddled the first stop can still create processes.
          // Poll while it drains, then require one stop after its settlement.
          while (session.inWorkspaceCall) {
            await waitForInterval(retryMs, signal, session.toolTail);
            signal.throwIfAborted();
            if (session.inWorkspaceCall) await abortable(stop(signal), signal);
          }
        }
        await abortable(session.toolTail, signal);
        signal.throwIfAborted();
        if (callWasRunning) await abortable(stop(signal), signal);
      },
    );
  }

  async #recordTerminal(session: Runtime, terminal: TerminalRecord): Promise<void> {
    const signal = session.readTerminalRetryDelay === undefined ? undefined : this.#shutdown.signal;
    for (let attempt = 1; ; attempt++) {
      if (session.projectHold) throw session.projectHold;
      signal?.throwIfAborted();
      if (!this.#deps.log.isOpen) return;
      try {
        this.#persistTerminal(session, terminal);
        break;
      } catch (error) {
        if (error instanceof ReadOwnershipLost) throw error;
        if (attempt === TERMINAL_ATTEMPTS) {
          if (!session.terminalFailureRecorded) {
            try {
              this.#event(session, "session.terminal_record_failed", {
                attempts: attempt,
                outcome: terminal.outcome.kind,
                error: "The Worker terminal transaction could not be recorded.",
              });
              session.terminalFailureRecorded = true;
            } catch {
              // If even this stand-alone event is unwritable, fail visibly.
              if (!session.readPreparationDiscarded)
                console.error("Could not record the Worker terminal write failure.");
            }
          }
          throw error;
        }
        await waitForInterval(this.#deps.limits?.terminalRetryMs ?? TERMINAL_RETRY_MS, signal);
      }
    }
    session.terminalCommitted = true;
    this.#runs.delete(session.row.id);
    if (!terminal.holdFailed) {
      void this.#recordLateDiscardAndRelease(session).catch(() => {
        console.error("Could not finalize after the confirmed late Worker discard.");
      });
    }
    if (terminal.outcome.kind === "canceled" && terminal.cleanupError !== undefined) {
      throw terminal.cleanupError;
    }
  }

  #persistTerminal(session: Runtime, terminal: TerminalRecord): void {
    const { board, log } = this.#deps;
    const { outcome, stopped, finalized, finalizerFailure, verified } = terminal;
    log.transaction(() => {
      session.owner?.assert();
      const record = (
        instruction: AdmittedInstruction,
        disposition: Parameters<Board["recordWorkerInstructionOutcome"]>[2],
      ) =>
        board.recordWorkerInstructionOutcome(
          { projectId: session.projectId, sessionId: session.row.id },
          instruction,
          disposition,
        );
      const recordNewlyProcessed = () => {
        for (const instruction of session.submittedInstructions.values()) {
          if (!session.acceptedInstructions.has(instruction.id)) record(instruction, "processed");
        }
      };
      const resultBlocked = session.resultRedacted || session.journalResultRedacted;
      for (const instruction of session.unsentInstructions) record(instruction, "not_sent");
      for (const instruction of session.submittedInstructions.values()) {
        if (session.acceptedInstructions.has(instruction.id)) record(instruction, "processed");
        else if (resultBlocked) record(instruction, "submitted_result_blocked");
      }
      if (resultBlocked) {
        for (const { instruction } of session.prompts) {
          if (instruction) record(instruction, "queued_result_blocked");
        }
      }
      for (const action of terminal.actions) this.#emit(session, action, "active");
      if (session.runLimitReached) {
        recordWorkerWatchdog(log, session.row, session.issue, WORKER_RUN_LIMIT);
      }
      if (finalizerFailure !== undefined) {
        this.#event(
          session,
          session.writes ? "session.finalize_failed" : "session.cleanup_failed",
          {
            error: finalizerFailure,
          },
        );
      }
      if (terminal.readStopNotAttempted) {
        // Keep the existing cleanup-failed slot fence, but explicitly hand off
        // the never-attempted stop to the same startup recovery queue.
        this.#event(session, "session.read_stop_pending", {
          previousState: board.getSession(session.row.id)?.state ?? session.row.state,
        });
      }
      if (finalized) {
        board.finalizeSession(
          session.row.id,
          this.#meta(session),
          verified === undefined
            ? undefined
            : {
                headSha: verified.headSha,
                filesChanged: verified.filesChanged,
                ...(verified.verifiedRunnerPreparingSeq === undefined
                  ? {}
                  : { verifiedRunnerPreparingSeq: verified.verifiedRunnerPreparingSeq }),
                ...(verified.unpushedRef === undefined
                  ? {}
                  : { unpushedRef: verified.unpushedRef }),
                ...(verified.remoteConflict ? { remoteConflict: true } : {}),
                ...(verified.publicationRefused
                  ? { publicationRefused: verified.publicationRefused }
                  : {}),
              },
        );
      }
      const redactionNotice =
        REDACTED_RESULT_NOTICE +
        (terminal.holdFailed ? ` ${REDACTED_HOLD_STORAGE_NOTICE}` : "") +
        (session.prompts.some((prompt) => prompt !== session.repairPrompt)
          ? " One or more queued instructions were not processed."
          : "");
      if (outcome.kind === "canceled") {
        this.#event(session, "session.canceled", { reason: mask(outcome.reason, 500) });
        board.setSessionState(session.row.id, "canceled", this.#meta(session));
        if (session.resultRedacted) this.#emit(session, { type: "error", body: redactionNotice });
      } else if (session.resultRedacted) {
        // The session error is visible to people; the normal failure wake
        // carries only its standard reason and scoped session/issue IDs.
        this.#emit(session, { type: "error", body: redactionNotice }, "error");
      } else if (terminal.checkpointMissing) {
        this.#emit(
          session,
          { type: "error", body: publicationRefusalMessage("checkpoint_missing") },
          "error",
        );
      } else if (verified?.publicationRefused) {
        this.#emit(
          session,
          {
            type: "error",
            body:
              publicationRefusalMessage(verified.publicationRefused) +
              (verified.unpushedRef === undefined ? "" : " Checked changes were retained."),
          },
          "error",
        );
      } else if (verified?.verificationRejected || verified?.correctionFailed) {
        this.#emit(
          session,
          {
            type: "error",
            body: verified.verificationRejected
              ? "Git verification limits were exceeded; unverified work was not published."
              : "The Worker correction failed; checked changes, if any, were retained without publication.",
          },
          "error",
        );
      } else if (outcome.kind === "error" || !stopped) {
        if (outcome.kind === "error" && outcome.acceptedResult) recordNewlyProcessed();
        const body =
          outcome.kind === "error"
            ? outcome.message
            : (finalizerFailure ?? "Worker cleanup failed.");
        this.#emit(
          session,
          { type: "error", body: body || "The Worker run failed." },
          "error",
          undefined,
          outcome.kind === "error" ? outcome.journalUnsent : undefined,
        );
      } else {
        let result = outcome.result;
        if (session.writes || verified !== undefined) {
          // The completion envelope has one source of truth for Git fields.
          const { branch: _branch, headSha: _headSha, filesChanged: _files, ...narrative } = result;
          result =
            verified === undefined || verified.headSha === null
              ? narrative
              : {
                  ...narrative,
                  branch: verified.branch,
                  headSha: verified.headSha,
                  filesChanged: verified.filesChanged,
                };
        }
        const risks = [
          ...(result.risks ?? []),
          ...(session.writes && !finalized
            ? ["Branch finalization is unverified; the branch remains locked."]
            : []),
          ...(verified?.rejected ? ["At least one commit was rejected during checks."] : []),
          ...(verified?.remoteConflict
            ? ["The remote branch moved after its verified update."]
            : []),
          ...(verified?.unpushedRef
            ? ["Checked changes are retained locally; the push was not confirmed."]
            : []),
        ];
        recordNewlyProcessed();
        this.#emit(
          session,
          { type: "response", body: risks.length === 0 ? result : { ...result, risks } },
          "complete",
        );
      }
      session.owner?.finish();
    });
  }

  #meta(session: Pick<Runtime, "row" | "issue" | "projectId">) {
    return {
      actor: { kind: "worker" as const, id: session.row.workerId },
      trust: "relay" as const,
      threadId: session.issue.threadId,
      projectId: session.projectId,
    };
  }

  #event(
    session: Pick<Runtime, "row" | "issue" | "projectId" | "owner">,
    type: string,
    data: Record<string, unknown>,
    causedBy?: string,
  ): void {
    session.owner?.assert(type === "session.prepare_discarded");
    this.#deps.log.append({
      ...this.#meta(session),
      type,
      causedBy,
      payload: { sessionId: session.row.id, issueId: session.issue.id, ...data },
    });
  }

  #emit(
    session: Pick<Runtime, "row" | "issue" | "projectId" | "callerId" | "owner">,
    body: ActivityBody,
    state?: SessionState,
    questionResult?: Record<string, unknown>,
    journalUnsent?: number,
  ): void {
    session.owner?.assert();
    const { board, log } = this.#deps;
    const meta = this.#meta(session);
    const authorId = body.type === "prompt" ? session.callerId : session.row.workerId;
    const authorKind = ActorKind.safeParse(board.getActor(authorId)?.kind);
    const kind = body.type === "prompt" ? (authorKind.data ?? "orchestrator") : "worker";
    log.transaction(() => {
      board.addActivity(
        { sessionId: session.row.id, authorId, ...body },
        {
          ...meta,
          actor: { kind, id: authorId },
          trust: body.type === "response" ? "external" : "relay",
        },
        "flat",
      );
      if (body.type === "elicitation")
        board.setWorkerQuestionResult(session.row.id, questionResult ?? null);
      if (state !== undefined) board.setSessionState(session.row.id, state, meta);
      const type =
        state === "complete" && body.type === "response"
          ? WORKER_COMPLETED
          : state === "error" && body.type === "error"
            ? WORKER_FAILED
            : state === "awaitingInput" && body.type === "elicitation"
              ? WORKER_QUESTION
              : undefined;
      if (type !== undefined)
        this.#event(session, type, {
          reason: workerWakeReason(type),
          ...(journalUnsent === undefined ? {} : { journalUnsent }),
        });
    });
  }
}

function removePrompt(queue: QueuedPrompt[], prompt: QueuedPrompt): void {
  const index = queue.indexOf(prompt);
  if (index !== -1) queue.splice(index, 1);
}

async function withCleanupDeadline<T>(
  duration: number,
  timeout: ToolFailure,
  cleanup: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  const clear = watchDeadline(duration, () => controller.abort(timeout));
  try {
    return await cleanup(controller.signal);
  } finally {
    clear();
  }
}

function watchDeadline(duration: number, onTimeout: () => void, unref = false): () => void {
  // Node interprets delays above its signed 32-bit timer limit as 1 ms.
  let timer: ReturnType<typeof setTimeout>;
  const arm = (remaining: number) => {
    const delay = Math.min(remaining, TIMER_MAX_MS);
    timer = setTimeout(
      () => (remaining <= TIMER_MAX_MS ? onTimeout() : arm(remaining - delay)),
      delay,
    );
    if (unref) timer.unref();
  };
  arm(duration);
  return () => clearTimeout(timer);
}

async function waitForInterval(
  duration: number,
  signal?: AbortSignal,
  settled?: Promise<void>,
): Promise<void> {
  let clear = () => {};
  const elapsed = new Promise<void>((resolve) => {
    clear = watchDeadline(duration, resolve);
  });
  try {
    const wait = settled === undefined ? elapsed : Promise.race([elapsed, settled]);
    await (signal === undefined ? wait : abortable(wait, signal));
  } finally {
    clear();
  }
}

function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const cancel = () => reject(signal.reason);
    if (signal.aborted) cancel();
    else signal.addEventListener("abort", cancel, { once: true });
    // Both handlers remain attached if a provider ignores the signal, so a
    // late rejection is handled and a late resolution cannot change the result.
    void promise.then(
      (value) => {
        signal.removeEventListener("abort", cancel);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", cancel);
        reject(error);
      },
    );
  });
}
