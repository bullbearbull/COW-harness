import {
  Activity,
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
import type { Board, IssueRow, SessionRow } from "../board.js";
import type { Clock } from "../clock.js";
import type { EventLog } from "../events/log.js";
import type { IdGenerator } from "../ids.js";
import type { ModelConnector } from "../models/connector.js";
import type { WorkerGateway, WorkerStart } from "../ports.js";
import { type ProjectSettings, projectSettings, roleSpec } from "../settings.js";
import { notFound, ToolFailure } from "../tools/errors.js";
import { correctionPrompt, readWorkerResult, workerPrompt, workerSystem } from "./context.js";
import type { FinishControl, FinishResult } from "./finalization-ports.js";
import { brief, inputSummary, mask, toolFailure, type WorkerToolFailure } from "./records.js";
import {
  checkWorkerTool,
  isWorkerTool,
  toolDenied,
  WORKER_INPUTS,
  WORKER_TOOL_DESCRIPTIONS,
  type WorkerToolName,
  workerToolNames,
} from "./tools.js";
import type { WorkerWorkspace } from "./workspace.js";

export interface SessionFinalizer {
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
  connector: Pick<ModelConnector, "run">;
  workspace: WorkerWorkspace;
  finalizer?: SessionFinalizer;
  limits?: { firstActivityMs?: number; formatRetries?: number };
}

type Outcome =
  | { kind: "done"; result: WorkerResult }
  | { kind: "error"; message: string }
  | { kind: "canceled"; reason: string };

type ActivityBody<T = Activity> = T extends Activity
  ? Omit<T, "id" | "sessionId" | "authorId">
  : never;
type Action = Extract<ActivityBody, { type: "action" }>;
type ModelStep = StepResult<ToolSet>;

interface Runtime {
  request: WorkerStart;
  row: SessionRow;
  issue: IssueRow;
  projectId: string;
  callerId: string;
  writes: boolean;
  spec?: RoleSpec;
  history: ModelMessage[];
  prompts: ModelMessage[];
  denied: Map<string, WorkerToolFailure>;
  actions: Map<string, Action>;
  toolTail: Promise<void>;
  inWorkspaceCall: boolean;
  running?: Promise<void>;
  controller?: AbortController;
  firstTimer?: ReturnType<typeof setTimeout>;
  canceled: string | undefined;
  closing: boolean;
  repairing: boolean;
}

const CLOSED = new Set(["complete", "canceled", "error"]);
const MINUTE = 60_000;
const TIMER_MAX_MS = 2_147_483_647;

export class BuiltinWorkers implements WorkerGateway {
  readonly #deps: WorkerDeps;
  readonly #runs = new Map<string, Runtime>();
  readonly #waitingPrompts = new Map<string, ModelMessage[]>();

  constructor(deps: WorkerDeps) {
    this.#deps = deps;
  }

  async start(request: WorkerStart): Promise<void> {
    const { board } = this.#deps;
    const row = board.getSession(request.sessionId);
    if (row === undefined || CLOSED.has(row.state) || this.#runs.has(row.id)) return;
    const issue = board.getIssue(row.issueId);
    if (issue === undefined) return;
    const callerId = this.#caller(board, row, issue);
    const session: Runtime = {
      request: { ...request },
      row,
      issue,
      projectId: issue.projectId,
      callerId,
      writes: row.writes,
      history: [],
      prompts: this.#waitingPrompts.get(row.id) ?? [],
      denied: new Map(),
      actions: new Map(),
      toolTail: Promise.resolve(),
      inWorkspaceCall: false,
      canceled: undefined,
      closing: false,
      repairing: false,
    };
    this.#waitingPrompts.delete(row.id);
    this.#runs.set(row.id, session);
    this.#startTurn(session, true);
  }

  async prompt(sessionId: string, text: string): Promise<void> {
    const { board } = this.#deps;
    const row = board.getSession(sessionId);
    if (row === undefined) throw notFound("The Worker session");
    const session = this.#runs.get(sessionId);
    if (CLOSED.has(row.state) || session?.closing || session?.canceled !== undefined) {
      throw new ToolFailure("conflict", "The Worker session is closed.");
    }
    if (text.trim().length === 0) {
      throw new ToolFailure("invalid_input", "A Worker prompt must not be blank.");
    }
    if (session === undefined) {
      // A session waiting for a slot can receive prompts before start() is called.
      const issue = board.getIssue(row.issueId);
      if (issue === undefined || row.state !== "pending") {
        throw new ToolFailure("conflict", "The Worker session is not available on this engine.");
      }
      this.#emit(
        { row, issue, projectId: issue.projectId, callerId: this.#caller(board, row, issue) },
        { type: "prompt", body: mask(text, Number.MAX_SAFE_INTEGER) },
      );
      const waiting = this.#waitingPrompts.get(row.id) ?? [];
      waiting.push({ role: "user", content: text });
      this.#waitingPrompts.set(row.id, waiting);
      return;
    }
    session.prompts.push({ role: "user", content: text });
    this.#emit(
      session,
      { type: "prompt", body: mask(text, Number.MAX_SAFE_INTEGER) },
      row.state === "pending" ? undefined : "active",
    );
    if (session.running === undefined) this.#startTurn(session, false);
  }

  async cancel(sessionId: string, reason: string): Promise<void> {
    const row = this.#deps.board.getSession(sessionId);
    if (row === undefined) throw notFound("The Worker session");
    const session = this.#runs.get(sessionId);
    if (session === undefined || session.closing || CLOSED.has(row.state)) {
      throw new ToolFailure("conflict", "The Worker session cannot be canceled.");
    }
    session.canceled = reason.trim().length === 0 ? "The Worker session was canceled." : reason;
    session.controller?.abort(new Error("The Worker session was canceled."));
    if (session.running === undefined) {
      await this.#finish(session, { kind: "canceled", reason: session.canceled });
    } else {
      await session.running;
    }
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
    // start() and prompt() acknowledge arrival without waiting on the model. If
    // the backing database itself became unavailable, do not reject those calls
    // or leak raw provider/runner errors into generic process logs.
    session.running = run
      .catch(() => {
        console.error("Could not persist a Worker session outcome.");
      })
      .finally(() => {
        session.running = undefined;
        if (!session.closing && session.canceled !== undefined) {
          void this.#finish(session, { kind: "canceled", reason: session.canceled }).catch(() => {
            console.error("Could not persist Worker session cancellation.");
          });
        } else if (!session.closing && session.prompts.length > 0) {
          this.#startTurn(session, false);
        }
      });
  }

  async #run(session: Runtime, first: boolean): Promise<void> {
    const { request, row, issue, projectId } = session;
    const { board, clock, workspace } = this.#deps;
    const controller = new AbortController();
    session.controller = controller;
    const signal = controller.signal;
    let clearDeadline: (() => void) | undefined;
    let outcome: Outcome;
    try {
      if (first) {
        this.#event(session, "session.started", { unpushedRefs: request.unpushedRefs ?? [] });
        this.#emit(session, {
          type: "prompt",
          body: mask(request.directive, Number.MAX_SAFE_INTEGER),
        });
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
      const available = workerToolNames(spec);
      const project = board.getProject(projectId);
      if (project === undefined) throw notFound("The project");
      const settings = projectSettings(project);
      const window = spec.limits.maxRunMinutes * MINUTE;
      const deadline = clock.now() + window;
      const timeout = new ToolFailure(
        "timeout",
        `The run exceeded ${spec.limits.maxRunMinutes} minutes.`,
      );
      clearDeadline = watchDeadline(window, () => controller.abort(timeout));
      const checkTime = () => {
        if (!signal.aborted && clock.now() >= deadline) controller.abort(timeout);
        signal.throwIfAborted();
      };
      if (session.canceled !== undefined) controller.abort();
      checkTime();
      if (first) {
        // Wait for the prepare handshake before cleanup even when canceled:
        // stopAll must not run before the workspace knows about the session.
        await workspace.prepare({
          sessionId: row.id,
          issueId: issue.id,
          branch: row.branch,
          baseRef: request.baseRef,
          ...(request.resumeFrom === undefined ? {} : { resumeFrom: request.resumeFrom }),
          ...(request.unpushedRefs === undefined
            ? {}
            : { unpushedRefs: [...request.unpushedRefs] }),
          ...(request.readBranch === undefined ? {} : { readBranch: request.readBranch }),
        });
        checkTime();
        session.history = [
          { role: "user", content: workerPrompt(board, row, issue, spec, settings, request) },
        ];
      }
      const result = await this.#generate(session, spec, settings, available, signal, checkTime);
      checkTime();
      if (session.prompts.length === 0 && result.status === "needs_input") {
        this.#emit(
          session,
          {
            type: "elicitation",
            body: [result.summary, ...(result.questions ?? [])].join("\n"),
          },
          "awaitingInput",
        );
        return;
      }
      outcome = { kind: "done", result };
    } catch (error) {
      outcome =
        session.canceled === undefined
          ? {
              kind: "error",
              message: toolFailure(signal.aborted ? signal.reason : error).error.message,
            }
          : { kind: "canceled", reason: session.canceled };
      // Keep the useful, redacted error from a model provider.
      if (
        outcome.kind === "error" &&
        !signal.aborted &&
        error instanceof Error &&
        !(error instanceof ToolFailure) &&
        toolFailure(error).error.code === "upstream"
      ) {
        outcome.message = mask(error.message || "The Worker run failed.", 500);
      }
    } finally {
      clearDeadline?.();
      this.#firstActivity(session);
      session.controller = undefined;
    }
    if (session.canceled !== undefined) outcome = { kind: "canceled", reason: session.canceled };
    await this.#finish(session, outcome);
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
    const tools: ToolSet = {};
    for (const name of available) {
      tools[name] = tool({
        description: WORKER_TOOL_DESCRIPTIONS[name],
        inputSchema: zodSchema<unknown>(WORKER_INPUTS[name]),
        execute: (raw: unknown, { toolCallId }: { toolCallId: string }) =>
          this.#queueTool(session, settings, available, name, raw, toolCallId, checkTime),
      });
    }
    const { request, row, issue, projectId } = session;
    const prompt = session.history[0]?.content;
    if (typeof prompt !== "string") throw new Error("The Worker context is missing.");
    const retries = this.#deps.limits?.formatRetries ?? 2;
    let fixes = 0;
    let correcting = false;
    session.firstTimer = setTimeout(() => {
      session.firstTimer = undefined;
      if (!signal.aborted && (!session.closing || session.repairing))
        this.#event(session, "session.unresponsive", {});
    }, this.#deps.limits?.firstActivityMs ?? 10_000);
    while (true) {
      checkTime();
      let last: ModelStep | undefined;
      let lastRequest = session.history;
      const conversation = session.history;
      const run = connector.run({
        role: request.role,
        model: request.model,
        effort: request.effort,
        system: workerSystem(spec),
        prompt,
        tools,
        maxSteps: spec.limits.maxSteps,
        record: (entry) => {
          if (signal.aborted || (session.closing && !session.repairing)) return;
          const payload =
            "text" in entry && entry.text !== undefined
              ? { ...entry, text: mask(entry.text, Number.MAX_SAFE_INTEGER) }
              : { ...entry };
          this.#deps.log.append({
            projectId,
            threadId: issue.threadId,
            type: "model.turn",
            actor: { kind: "worker", id: row.workerId },
            trust: "relay",
            payload: {
              role: request.role,
              refs: { sessionId: row.id, issueId: issue.id },
              ...payload,
            },
          });
        },
        workerGenerate: (options) =>
          generateText({
            ...options,
            abortSignal: signal,
            prepareStep: ({ messages, stepNumber }) => {
              checkTime();
              lastRequest = this.#rewriteDenied(
                [...(stepNumber === 0 ? conversation : messages), ...session.prompts.splice(0)],
                session.denied,
              );
              return { messages: lastRequest, ...(correcting ? { activeTools: [] } : {}) };
            },
            onStepFinish: async (step) => {
              await options.onStepFinish?.(step);
              if (signal.aborted || (session.closing && !session.repairing)) return;
              last = step;
              this.#observe(session, correcting ? new Set<WorkerToolName>() : available, step);
            },
          }),
      });
      await abortable(run, signal);
      checkTime();
      const step = last as ModelStep | undefined;
      if (step === undefined) throw new Error("The model returned no Worker step.");
      session.history = [
        ...lastRequest,
        ...this.#rewriteDenied(step.response.messages, session.denied),
      ];
      if (step.toolCalls.length > 0 || step.finishReason === "tool-calls") {
        if (step.stepNumber + 1 >= spec.limits.maxSteps) {
          throw new ToolFailure(
            "limit",
            `The run exceeded the limit of ${spec.limits.maxSteps} model steps.`,
          );
        }
        throw new ToolFailure("upstream", "The model stopped before completing its tool calls.");
      }
      if (step.finishReason !== "stop") {
        throw new ToolFailure(
          "upstream",
          `The model did not finish its Worker response: ${step.finishReason}.`,
        );
      }
      if (session.prompts.length > 0) {
        correcting = false;
        continue;
      }
      const result = readWorkerResult(step.text, spec.writesBranch);
      if (result !== undefined) return result;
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
  ): Promise<unknown> {
    this.#firstActivity(session);
    const call = session.toolTail.then(async () => {
      let result: unknown;
      try {
        checkTime();
        if (session.closing && !session.repairing)
          throw new ToolFailure("conflict", "The Worker session is closing.");
        const checked = checkWorkerTool(available, settings.workerCommands, name, raw);
        session.inWorkspaceCall = true;
        try {
          result = await this.#deps.workspace.call(session.row.id, checked.name, checked.input);
        } finally {
          session.inWorkspaceCall = false;
        }
      } catch (error) {
        result = toolFailure(error);
      }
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

  #firstActivity(session: Runtime): void {
    clearTimeout(session.firstTimer);
    session.firstTimer = undefined;
  }

  async #repair(session: Runtime, instruction: string): Promise<void> {
    const { board, workspace, clock } = this.#deps;
    const project = board.getProject(session.projectId);
    const spec = session.spec;
    if (project === undefined || spec === undefined || !spec.writesBranch) {
      throw new ToolFailure("conflict", "The Worker cannot run a finalization correction.");
    }
    const settings = projectSettings(project);
    const signal = new AbortController();
    const max = spec.limits.maxRunMinutes * MINUTE;
    const expires = clock.now() + max;
    const timedOut = new ToolFailure("timeout", "The Worker correction exceeded its time limit.");
    const stopTimer = watchDeadline(max, () => signal.abort(timedOut));
    const check = () => {
      if (clock.now() >= expires && !signal.signal.aborted) signal.abort(timedOut);
      signal.signal.throwIfAborted();
    };
    session.repairing = true;
    session.prompts.push({ role: "user", content: instruction });
    this.#emit(session, { type: "prompt", body: instruction });
    try {
      await this.#generate(session, spec, settings, workerToolNames(spec), signal.signal, check);
    } finally {
      session.repairing = false;
      stopTimer();
      this.#firstActivity(session);
      if (session.inWorkspaceCall) await workspace.stopAll(session.row.id);
      await session.toolTail;
    }
  }

  async #finish(session: Runtime, outcome: Outcome): Promise<void> {
    if (session.closing) return;
    session.closing = true;
    let stopped = false;
    let finalizerFailure: string | undefined;
    try {
      // The runner is the only authority on whether processes stopped. Never
      // advance a failed stop into branch finalization or release.
      const callWasRunning = session.inWorkspaceCall;
      await this.#deps.workspace.stopAll(session.row.id);
      await session.toolTail;
      // A runner call already in flight may straddle the first stop request.
      if (callWasRunning) await this.#deps.workspace.stopAll(session.row.id);
      stopped = true;
    } catch {
      finalizerFailure = "The engine could not verify that Worker tools stopped.";
    }
    let finalized = false;
    let verified: undefined | FinishResult;
    if (session.writes && stopped) {
      if (this.#deps.finalizer === undefined) {
        finalizerFailure = "The Worker finalizer is not connected.";
      } else {
        try {
          verified = await this.#deps.finalizer.finalize(session.row.id, outcome.kind, {
            ...(outcome.kind === "done"
              ? { repair: (instruction) => this.#repair(session, instruction) }
              : {}),
            ...(session.request.unpushedRefs === undefined
              ? {}
              : { unpushedRefs: session.request.unpushedRefs }),
          });
          finalized = true;
        } catch (error) {
          finalizerFailure = mask(
            error instanceof Error ? error.message : "Worker finalization failed.",
            500,
          );
        }
      }
    }
    const rows = this.#deps.board;
    try {
      this.#deps.log.transaction(() => {
        for (const action of session.actions.values()) this.#emit(session, action, "active");
        if (session.writes && finalizerFailure !== undefined) {
          this.#event(session, "session.finalize_failed", { error: finalizerFailure });
        }
        if (finalized) rows.finalizeSession(session.row.id, this.#meta(session));
        if (outcome.kind === "canceled") {
          this.#event(session, "session.canceled", { reason: mask(outcome.reason, 500) });
          rows.setSessionState(session.row.id, "canceled", this.#meta(session));
        } else if (outcome.kind === "error" || !stopped) {
          const body =
            outcome.kind === "error"
              ? outcome.message
              : (finalizerFailure ?? "Worker cleanup failed.");
          this.#emit(session, { type: "error", body: body || "The Worker run failed." }, "error");
        } else {
          const result =
            verified === undefined || verified.headSha === null
              ? outcome.result
              : {
                  ...outcome.result,
                  branch: verified.branch,
                  headSha: verified.headSha,
                  filesChanged: verified.filesChanged,
                };
          const risks = [
            ...(result.risks ?? []),
            ...(verified?.rejected ? ["At least one commit was rejected during checks."] : []),
            ...(verified?.unpushedRef
              ? ["Checked changes are retained locally; the push was not confirmed."]
              : []),
          ];
          this.#emit(
            session,
            { type: "response", body: risks.length === 0 ? result : { ...result, risks } },
            "complete",
          );
        }
      });
    } finally {
      this.#runs.delete(session.row.id);
    }
  }

  #meta(session: Pick<Runtime, "row" | "issue" | "projectId">) {
    return {
      actor: { kind: "worker" as const, id: session.row.workerId },
      trust: "relay" as const,
      threadId: session.issue.threadId,
      projectId: session.projectId,
    };
  }

  #event(session: Runtime, type: string, data: Record<string, unknown>): void {
    this.#deps.log.append({
      ...this.#meta(session),
      type,
      payload: { sessionId: session.row.id, issueId: session.issue.id, ...data },
    });
  }

  #emit(
    session: Pick<Runtime, "row" | "issue" | "projectId" | "callerId">,
    body: ActivityBody,
    state?: SessionState,
  ): void {
    const { board, log, ids } = this.#deps;
    const meta = this.#meta(session);
    const authorId = body.type === "prompt" ? session.callerId : session.row.workerId;
    const activity = Activity.parse({
      id: ids.next("acv"),
      sessionId: session.row.id,
      authorId,
      ...body,
    });
    const authorKind = ActorKind.safeParse(board.getActor(authorId)?.kind);
    const kind = body.type === "prompt" ? (authorKind.data ?? "orchestrator") : "worker";
    log.transaction(() => {
      log.append({
        ...meta,
        actor: { kind, id: authorId },
        trust: body.type === "response" ? "external" : "relay",
        type: "activity.created",
        payload: { ...activity },
      });
      if (state !== undefined) board.setSessionState(session.row.id, state, meta);
    });
  }
}

function watchDeadline(duration: number, onTimeout: () => void): () => void {
  // Node interprets delays above its signed 32-bit timer limit as 1 ms.
  let timer: ReturnType<typeof setTimeout>;
  const arm = (remaining: number) => {
    const delay = Math.min(remaining, TIMER_MAX_MS);
    timer = setTimeout(
      () => (remaining <= TIMER_MAX_MS ? onTimeout() : arm(remaining - delay)),
      delay,
    );
  };
  arm(duration);
  return () => clearTimeout(timer);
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
