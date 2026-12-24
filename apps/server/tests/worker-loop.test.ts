import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  Activity,
  AliasTable,
  type RoleId,
  type RoleSpec,
  type SessionState,
} from "@cow-harness/protocol";
import { APICallError, wrapLanguageModel } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { orchestratorInput } from "../src/agents/context.js";
import { WORKER_COMPLETED, WORKER_FAILED, WORKER_STALE } from "../src/agents/wakes.js";
import { createApi } from "../src/api/app.js";
import { ManualClock } from "../src/clock.js";
import { openDatabase } from "../src/db/open.js";
import { ReadOwnership, ReadOwnershipLost } from "../src/db/read-ownership.js";
import { RESUME_MAX_BYTES, ResumeStore } from "../src/db/resume-store.js";
import { agentWake } from "../src/db/schema.js";
import { BuiltinWorkers, Engine } from "../src/engine.js";
import type { ModelEntry } from "../src/models/connector.js";
import { ModelConfig, modelCatalog } from "../src/models/providers.js";
import {
  activeReadAttempts,
  readAttemptIdentity,
  readJournalSettingsFingerprint,
} from "../src/models/send-journal.js";
import {
  unconnectedRepo,
  unconnectedWorkers,
  WorkerPromptRejected,
  type WorkerStart,
} from "../src/ports.js";
import { type CredentialMask, exactCredentialMask } from "../src/redaction.js";
import { ToolFailure } from "../src/tools/errors.js";
import { recordBudgetHold, requestRuntimeHold } from "../src/workers/budget-hold.js";
import { roleBudgetStatus } from "../src/workers/budgets.js";
import { readWorkerResult, workerResultJsonNeedsRedaction } from "../src/workers/context.js";
import { CheckpointMissing, RepairCleanupFailure } from "../src/workers/finalization-ports.js";
import type { SessionFinalizer } from "../src/workers/loop.js";
import { attachProjectBudgetMonitoring } from "../src/workers/project-budget.js";
import { inputSummary } from "../src/workers/records.js";
import type { WorkerToolName } from "../src/workers/tools.js";
import { recoverLostReadRuntimes } from "../src/workers/unstarted.js";
import {
  unconnectedWorkspace,
  type WorkerWorkspace,
  type WorkspacePrepare,
} from "../src/workers/workspace.js";
import {
  counterRandom,
  FakeWorkers,
  scriptedModel,
  stopProjectBudget,
  testRole,
} from "./helpers.js";

const DONE = JSON.stringify({ status: "done", summary: "Checked the project." });
const WRITER_BRANCH = "cow/sample";
const DIRECTIVE = "Inspect this implementation.";
type Model = MockLanguageModelV4;
type RawAnswer = Awaited<ReturnType<Model["doGenerate"]>>;

class FakeWorkspace implements WorkerWorkspace {
  readonly prepared: WorkspacePrepare[] = [];
  readonly prepareSignals: AbortSignal[] = [];
  preparedCheckout = false;
  waitPreparation?: Promise<void>;
  readonly calls: { sessionId: string; tool: WorkerToolName; input: unknown }[] = [];
  readonly order: string[] = [];
  run: (tool: WorkerToolName, input: unknown) => unknown = () => ({ ok: true });
  prepareError: Error | undefined;
  stopError: Error | undefined;

  async prepare(input: WorkspacePrepare, signal: AbortSignal): Promise<{ head: string }> {
    this.prepared.push(input);
    this.prepareSignals.push(signal);
    if (this.prepareError) {
      this.preparedCheckout = true;
      throw this.prepareError;
    }
    await this.waitPreparation;
    this.preparedCheckout = true;
    return { head: "d".repeat(40) };
  }

  async discardPreparation(): Promise<void> {
    this.order.push(this.preparedCheckout ? "discard:checkout" : "discard:pending");
    this.preparedCheckout = false;
  }

  async call(sessionId: string, tool: WorkerToolName, input: unknown): Promise<unknown> {
    this.calls.push({ sessionId, tool, input });
    return this.run(tool, input);
  }

  async stopAll() {
    this.order.push("stopAll");
    if (this.stopError) throw this.stopError;
    return { stopped: 1 };
  }
}

interface FixtureOptions {
  role?: RoleId;
  maskCredential?: CredentialMask;
  spec?: Partial<RoleSpec>;
  workerCommands?: { program: string; argsPrefix?: string[] }[];
  firstActivityMs?: number;
  formatRetries?: number;
  prepareCleanupMs?: number;
  cleanupMs?: number;
  cleanupRetryMs?: number;
  finalizationMs?: number;
  terminalRetryMs?: number;
  readTerminalMaxRetryMs?: number;
  description?: string;
  finalizer?: SessionFinalizer | false;
  journalReadWorkers?: boolean;
  unsupportedJournalAdapter?: boolean;
  providerEntry?: ModelEntry;
  readyDispatch?: boolean;
  ephemeralReadRuntime?: boolean;
  databasePath?: string;
}

const engines: Engine[] = [];
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const engine of engines.splice(0)) engine.close();
});

function fixture(model: Model, options: FixtureOptions = {}) {
  const clock = new ManualClock("2026-01-01T00:00:00Z");
  const modelName = "assigned-model";
  const engine = new Engine({
    databasePath: options.databasePath ?? ":memory:",
    models: {
      quiet: { model: scriptedModel([]).model },
      [modelName]: {
        model,
        effort: true,
        ...(options.unsupportedJournalAdapter
          ? {}
          : {
              resumeRouteFingerprint: "a".repeat(64),
              journalModel: (middleware) => wrapLanguageModel({ model, middleware }),
            }),
        ...options.providerEntry,
        ...(options.maskCredential === undefined ? {} : { maskCredential: options.maskCredential }),
      },
    },
    defaults: { coordinator: "quiet", orchestrator: "quiet" },
    ...(options.journalReadWorkers ? { journalReadWorkers: true } : {}),
    workers: options.readyDispatch ? new FakeWorkers() : unconnectedWorkers,
    repo: unconnectedRepo,
    clock,
    random: counterRandom(),
  });
  engines.push(engine);
  const { board, log } = engine;
  const owner = engine.addPerson({ handle: "owner", displayName: "Owner" });
  const project = engine.createProject({
    key: "APP",
    name: "Example",
    ownerId: owner.id,
    settings: { repo: "example/workspace", workerCommands: options.workerCommands ?? [] },
  });
  const orchestrator = board.createActor({
    kind: "orchestrator",
    handle: "orchestrator",
    displayName: "Orchestrator",
  });
  const thread = board.createThread({
    projectId: project.id,
    title: "Thread-only context",
    goal: "Only the board issue appears in the Worker input.",
    orchestratorId: orchestrator.id,
    openEventId: engine.ids.next("evt"),
  });
  const spec = testRole(options.role ?? "worker", options.spec);
  const worker = engine.addWorker(spec);
  const meta = {
    actor: { kind: "orchestrator", id: orchestrator.id } as const,
    trust: "relay" as const,
    threadId: thread.id,
  };
  const issue = board.createIssue(
    {
      projectId: project.id,
      threadId: thread.id,
      title: "Inspect & improve",
      description: options.description ?? "Public issue description.",
      statusId: "in_progress",
      spec: { allowedPaths: ["src/**"], checkProfile: "default" },
    },
    meta,
  );
  const branch = spec.writesBranch ? WRITER_BRANCH : null;
  // Readers receive the paired branch separately; their workspace is detached.
  board.updateIssue(issue.id, { branch: WRITER_BRANCH }, meta);
  const comment = board.addComment({ issueId: issue.id, body: DIRECTIVE }, meta);
  const row = board.createSession(
    {
      issueId: issue.id,
      workerId: worker.id,
      roleId: spec.id,
      model: modelName,
      effort: "high",
      trigger: "worker_call",
      directiveCommentId: comment.id,
      writes: spec.writesBranch,
      branch,
      state: "pending",
      ...(options.ephemeralReadRuntime ? { runtime: "ephemeral_read" as const } : {}),
    },
    meta,
  );
  const request: WorkerStart = {
    sessionId: row.id,
    issueId: issue.id,
    workerId: worker.id,
    role: spec.id,
    model: modelName,
    effort: "high",
    directive: DIRECTIVE,
    branch,
    baseRef: "main",
    ...(branch === null ? { readBranch: WRITER_BRANCH } : {}),
  };
  const workspace = new FakeWorkspace();
  const finalizer =
    options.finalizer === false
      ? undefined
      : (options.finalizer ?? {
          finalize: async (_id, outcome) => {
            workspace.order.push(`finalize:${outcome}`);
          },
        });
  const firstBoot = new ReadOwnership(engine.database.sqlite, "fixture-boot", () => clock.now());
  const workers = new BuiltinWorkers({
    board,
    log,
    ids: engine.ids,
    clock,
    connector: engine.connector,
    workspace,
    ...(options.role === "explore" ? { readOwnership: firstBoot } : {}),
    finalizer,
    limits: {
      firstActivityMs: options.firstActivityMs ?? 1_000,
      formatRetries: options.formatRetries,
      prepareCleanupMs: options.prepareCleanupMs,
      cleanupMs: options.cleanupMs,
      cleanupRetryMs: options.cleanupRetryMs,
      finalizationMs: options.finalizationMs,
      terminalRetryMs: options.terminalRetryMs,
      readTerminalMaxRetryMs: options.readTerminalMaxRetryMs,
    },
  });
  const matching = (type: string) =>
    log.list({ projectId: project.id, types: [type] }).map(({ line }) => line);
  const activities = () => matching("activity.created").map((line) => Activity.parse(line.payload));
  return {
    engine,
    clock,
    owner,
    project,
    row,
    request,
    workspace,
    workers,
    orchestrator,
    issue,
    matching,
    activities,
    actions: () => activities().filter((activity) => activity.type === "action"),
    rowNow: () => board.getSession(row.id),
    state: () => board.getSession(row.id)?.state,
    start: () => workers.start(request),
    until: (state: SessionState) =>
      vi.waitFor(() => expect(board.getSession(row.id)?.state).toBe(state)),
  };
}

it("durably records the configured Runner fingerprint before starting write preparation", async () => {
  const f = fixture(scriptedModel([{ text: DONE }]).model);
  const fingerprint = "b".repeat(64);
  Object.assign(f.workspace, { preparationOwner: () => fingerprint });
  const original = f.workspace.prepare.bind(f.workspace);
  const witnessed: unknown[] = [];
  vi.spyOn(f.workspace, "prepare").mockImplementation(async (...args) => {
    witnessed.push(...f.matching("session.preparing").map(({ payload }) => payload));
    return original(...args);
  });
  await f.start();
  await f.until("complete");
  expect(witnessed).toEqual([
    {
      sessionId: f.row.id,
      issueId: f.issue.id,
      runnerOwnerFingerprint: fingerprint,
    },
  ]);
});

it("commits one private preparation generation with the prepared event", async () => {
  const f = fixture(scriptedModel([{ text: DONE }]).model);
  const generation = "87654321-4321-4321-8765-876543218765";
  const owner = "b".repeat(64);
  Object.assign(f.workspace, { preparationOwner: () => owner });
  const prepare = f.workspace.prepare.bind(f.workspace);
  vi.spyOn(f.workspace, "prepare").mockImplementation(async (...args) => ({
    ...(await prepare(...args)),
    runnerGeneration: generation,
  }));
  await f.start();
  await f.until("complete");
  const key = `worker-runner-preparation:${f.row.id}`;
  expect(f.engine.board.getExternal(key)?.result).toEqual({
    sessionId: f.row.id,
    issueId: f.issue.id,
    owner,
    generation,
  });
  expect(f.engine.board.getExternal(key)?.projectId).toBe(f.project.id);
  expect(JSON.stringify(f.matching("session.prepared"))).not.toContain(generation);
  expect(() => f.engine.board.claimExternal(key, "fake")).toThrow();
  expect(() => f.engine.board.finishExternal(key, { generation: "fake" })).toThrow();
  f.engine.board.releaseExternal(key);
  expect(() =>
    f.engine.board.recordRunnerPreparation(
      f.project.id,
      f.row.id,
      f.issue.id,
      owner,
      "12345678-1234-4234-8234-123456789abc",
    ),
  ).toThrow();
  expect(f.engine.board.getExternal(key)?.result?.generation).toBe(generation);
});

it.each(["missing", "prepare_error", "prepared_event_failed"])(
  "does not retain a private generation when preparation lacks proof (%s)",
  async (failure) => {
    const f = fixture(scriptedModel([{ text: DONE }]).model);
    const generation = "87654321-4321-4321-8765-876543218765";
    Object.assign(f.workspace, { preparationOwner: () => "b".repeat(64) });
    if (failure !== "missing") {
      const prepare = f.workspace.prepare.bind(f.workspace);
      vi.spyOn(f.workspace, "prepare").mockImplementation(async (...args) => ({
        ...(await prepare(...args)),
        runnerGeneration: generation,
      }));
    }
    if (failure === "prepare_error")
      f.workspace.prepareError = new Error("test preparation failure");
    if (failure === "prepared_event_failed") {
      const append = f.engine.log.append.bind(f.engine.log);
      vi.spyOn(f.engine.log, "append").mockImplementation((input) => {
        if (input.type === "session.prepared") throw new Error("test append failure");
        return append(input);
      });
    }
    await f.start();
    await f.until(failure === "missing" ? "complete" : "error");
    expect(f.engine.board.getExternal(`worker-runner-preparation:${f.row.id}`)).toBeUndefined();
    expect(f.matching("session.prepared")).toHaveLength(failure === "missing" ? 1 : 0);
  },
);

it.each([undefined, "", "a".repeat(129), "bad owner", "bad\nowner"])(
  "does not start bound write preparation if owner evidence cannot be recorded (%#)",
  async (owner) => {
    const f = fixture(scriptedModel([{ text: DONE }]).model);
    Object.assign(f.workspace, { preparationOwner: () => owner });
    const prepare = vi.spyOn(f.workspace, "prepare");
    await f.start();
    await f.until("error");
    expect(prepare).not.toHaveBeenCalled();
    expect(f.matching("session.preparing")).toEqual([]);
  },
);

function firstWorkerInput(model: Model): string {
  const user = model.doGenerateCalls[0]?.prompt.find(({ role }) => role === "user");
  if (user?.role !== "user") throw new Error("Missing first Worker input");
  return user.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("");
}

function instructionRows(f: ReturnType<typeof fixture>) {
  const rows = f.engine.database.sqlite
    .prepare("SELECT project_id, result FROM external_effect WHERE key LIKE ? ORDER BY rowid")
    .all(`worker-instruction:${f.row.id}:%`) as { project_id: string; result: string }[];
  expect(rows.every(({ project_id }) => project_id === f.project.id)).toBe(true);
  return rows.map(
    ({ result }) =>
      JSON.parse(result) as {
        id: string;
        attemptId?: string;
        disposition: string;
      },
  );
}

function expectInstructionIds(rows: ReturnType<typeof instructionRows>, count: number) {
  expect(rows).toHaveLength(count);
  expect(new Set(rows.map(({ id }) => id)).size).toBe(count);
  expect(rows.every(({ id }) => /^[a-f0-9-]{36}$/.test(id))).toBe(true);
}

function gate() {
  let open = () => {};
  const waiting = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open, waiting };
}

function deferredModel(waiting: Promise<void>) {
  const answer = scriptedModel([{ text: DONE }]).model;
  return new MockLanguageModelV4({
    modelId: "deferred",
    provider: "test",
    doGenerate: async (options): Promise<RawAnswer> => {
      await waiting;
      return answer.doGenerate(options);
    },
  });
}

describe("BuiltinWorkers", () => {
  it("blocks a redacted Worker result and reports a safe session error over REST and SSE", async () => {
    const credential = "registered-fixture-credential";
    const cookie = "fixture-cookie-value";
    const username = "fixture-username";
    const password = "fixture-url-password";
    const maskCredential = exactCredentialMask(credential);
    const summary = `Checked ${credential}`;
    const command = `check ${credential}`;
    const note = `Cookie: session=${cookie}`;
    const risk = `See https://${username}:${password}@example.test/path`;
    const awsHost = `AKIA${"A".repeat(16)}`;
    const awsUser = `ASIA${"B".repeat(16)}`;
    const awsPath = `AKIA${"C".repeat(16)}`;
    const awsUrl = `https://${awsUser}@${awsHost}.example.test/${awsPath}?metadata=removed`;
    const text = JSON.stringify({
      status: "done",
      summary,
      risks: [risk, awsUrl],
      checks: [{ command, exitCode: 0, note }],
    });
    const finalize = vi.fn<SessionFinalizer["finalize"]>().mockResolvedValue(undefined);
    const f = fixture(scriptedModel([{ text }]).model, {
      maskCredential,
      finalizer: { finalize },
    });
    await f.start();
    await f.until("error");
    expect(f.matching(WORKER_COMPLETED)).toEqual([]);
    expect(f.matching(WORKER_FAILED).map(({ payload }) => payload)).toEqual([
      expect.objectContaining({ sessionId: f.row.id, issueId: f.issue.id }),
    ]);
    expect(finalize).toHaveBeenCalledExactlyOnceWith(
      f.row.id,
      "error",
      expect.objectContaining({ retainOnly: true }),
    );
    expect(f.activities().some((activity) => activity.type === "response")).toBe(false);
    const notice = f.matching("activity.created").find((event) => event.payload.type === "error");
    if (notice === undefined) throw new Error("Missing Worker result block notice.");
    const expected = "Worker result blocked because sensitive content was redacted.";
    expect(notice.payload.body).toEqual(expected);
    const stored = f.engine.database.sqlite
      .prepare("SELECT body FROM agent_activity WHERE id = ?")
      .pluck()
      .get(notice.payload.id);
    expect(JSON.parse(String(stored))).toEqual(expected);
    const modelTurn = f.matching("model.turn").find((event) => event.actor.kind === "worker");
    expect(modelTurn).toBeDefined();
    expect(modelTurn?.payload).not.toHaveProperty("text");

    const token = "fixture-api-token";
    const app = createApi(f.engine, { tokens: [{ token, personId: f.owner.id }] });
    const headers = { Authorization: `Bearer ${token}` };
    const rest = await app.request(`/api/sessions/${f.row.id}/activities`, { headers });
    expect(rest.status).toBe(200);
    const restText = await rest.text();
    expect(JSON.parse(restText).activities).toContainEqual(
      expect.objectContaining({ id: notice.payload.id, body: expected }),
    );

    const preceding = f.engine.log.list({ projectId: f.project.id });
    const previous = preceding[preceding.findIndex(({ line }) => line.id === notice.id) - 1];
    if (previous === undefined) throw new Error("Missing SSE resume event.");
    const sse = await app.request(`/api/projects/${f.project.id}/events`, {
      headers: { ...headers, "Last-Event-ID": previous.line.id },
    });
    expect(sse.status).toBe(200);
    if (sse.body === null) throw new Error("Missing SSE response.");
    const reader = sse.body.getReader();
    let wire = "";
    try {
      const decoder = new TextDecoder();
      while (!wire.includes("\n\n")) {
        const chunk = await reader.read();
        if (chunk.done) throw new Error("SSE ended before the Worker notice.");
        wire += decoder.decode(chunk.value, { stream: true });
      }
      const data = wire.split("\n").find((line) => line.startsWith("data: "));
      expect(JSON.parse(data?.slice(6) ?? "{}")).toMatchObject({
        id: notice.id,
        type: "activity.created",
        payload: { body: expected },
      });
      for (const value of [credential, cookie, username, password, awsUser, awsHost, awsPath]) {
        expect(
          [stored, JSON.stringify(preceding), restText, wire].join("\n").toLowerCase(),
        ).not.toContain(value.toLowerCase());
      }
    } finally {
      await reader.cancel();
    }
  });

  it("blocks secrets in decoded Worker fields before asking a redacted question", async () => {
    const credential = "registered-fixture-credential";
    const model = scriptedModel([
      {
        text: JSON.stringify({
          status: "needs_input",
          summary: "Please choose an option.",
          questions: [credential],
        }).replace(credential, "\\u0072egistered-fixture-credential"),
      },
    ]).model;
    const f = fixture(model, { maskCredential: exactCredentialMask(credential) });
    await f.start();
    await f.until("error");
    expect(model.doGenerateCalls).toHaveLength(1);
    expect(f.matching("session.worker_question")).toEqual([]);
    expect(f.matching(WORKER_COMPLETED)).toEqual([]);
    const turns = f.matching("model.turn");
    expect(turns[0]?.payload).not.toHaveProperty("text");
    expect(JSON.stringify(f.engine.log.list({ projectId: f.project.id }))).not.toContain(
      "egistered-fixture-credential",
    );
  });

  it.each([
    [
      "unknown nested key",
      JSON.stringify({ status: "done", summary: "Done.", extra: { marker: [1] } }),
      "marker",
    ],
    [
      "unknown nested value",
      JSON.stringify({ status: "done", summary: "Done.", extra: ["marker"] }),
      "marker",
    ],
    [
      "invalid result shape",
      JSON.stringify({ status: "not-a-result", details: { message: "marker" } }),
      "marker",
    ],
    ["invalid candidate before a result", `Prefix {"details":"marker"} then ${DONE}`, "marker"],
  ])("checks decoded strings before schema or filtering: %s", (_label, json, fixtureValue) => {
    const redact = vi.fn((text: string) => (text === fixtureValue ? "<SECRET>" : text));
    let detected = false;
    const result = readWorkerResult(json, false, redact, (source) => {
      detected = workerResultJsonNeedsRedaction(source, redact);
      return detected;
    });
    expect(detected).toBe(true);
    expect(redact).toHaveBeenCalledWith(fixtureValue);
    expect(result).toBeUndefined();
  });

  it("requires local retention when cancellation follows a redaction block", async () => {
    const fixtureValue = "synthetic-result-fixture";
    const finalize = vi.fn<SessionFinalizer["finalize"]>().mockResolvedValue(undefined);
    const f = fixture(
      scriptedModel([{ text: JSON.stringify({ status: "done", summary: fixtureValue }) }]).model,
      { maskCredential: exactCredentialMask(fixtureValue), finalizer: { finalize } },
    );
    let cancellation: Promise<void> | undefined;
    const unsubscribe = f.engine.log.subscribe(({ line }) => {
      if (line.type === "model.turn" && line.actor.kind === "worker") {
        cancellation ??= f.workers.cancel(f.row.id, "Synthetic cancellation.");
      }
    });
    try {
      await f.start();
      await f.until("canceled");
      expect(cancellation).toBeDefined();
      await cancellation;
      expect(finalize).toHaveBeenCalledExactlyOnceWith(
        f.row.id,
        "canceled",
        expect.objectContaining({ retainOnly: true }),
      );
      expect(f.matching(WORKER_COMPLETED)).toEqual([]);
      expect(f.activities()).toContainEqual(
        expect.objectContaining({
          type: "error",
          body: "Worker result blocked because sensitive content was redacted.",
        }),
      );
    } finally {
      unsubscribe();
    }
  });

  it.each([false, true])(
    "records submitted versus queued redaction outcomes without replay (journal=%s)",
    async (journalReadWorkers) => {
      const fixtureValue = "synthetic-result-fixture";
      const queued = "Use the other fixture.";
      const submitted = "Inspect the submitted fixture.";
      const waiting = gate();
      const requested = gate();
      const answer = scriptedModel([
        { text: JSON.stringify({ status: "done", summary: fixtureValue }) },
        { text: DONE },
      ]).model;
      const model = new MockLanguageModelV4({
        doGenerate: async (options) => {
          requested.open();
          await waiting.waiting;
          return answer.doGenerate(options);
        },
      });
      const f = fixture(model, {
        role: "explore",
        spec: { writesBranch: false },
        journalReadWorkers,
        maskCredential: exactCredentialMask(fixtureValue),
      });
      await f.workers.prompt(f.row.id, submitted);
      await f.start();
      await requested.waiting;
      try {
        await f.workers.prompt(f.row.id, queued);
      } finally {
        waiting.open();
      }
      await f.until("error");
      expect(model.doGenerateCalls).toHaveLength(1);
      expect(firstWorkerInput(model)).not.toContain(queued);
      expect(JSON.stringify(model.doGenerateCalls[0]?.prompt)).toContain(submitted);
      const rows = instructionRows(f);
      expectInstructionIds(rows, 2);
      expect(rows.map(({ disposition }) => disposition)).toEqual([
        "submitted_result_blocked",
        "queued_result_blocked",
      ]);
      expect(JSON.stringify(rows)).not.toContain(queued);
      expect(JSON.stringify(rows)).not.toContain(submitted);
      await expect(f.workers.prompt(f.row.id, queued)).rejects.toBeInstanceOf(WorkerPromptRejected);
      await f.start();
      expect(model.doGenerateCalls).toHaveLength(1);
      expect(f.matching(WORKER_COMPLETED)).toEqual([]);
      if (!journalReadWorkers) {
        expect(f.activities().filter(({ type }) => type === "error")).toEqual([
          expect.objectContaining({
            body: "Worker result blocked because sensitive content was redacted. One or more queued instructions were not processed.",
          }),
        ]);
      }
      const next = f.engine.board.createSession(
        {
          issueId: f.row.issueId,
          workerId: f.row.workerId,
          roleId: f.request.role,
          model: f.request.model,
          effort: f.request.effort,
          directiveCommentId: null,
          trigger: "worker_call",
          writes: false,
          branch: null,
          state: "pending",
        },
        {
          actor: { kind: "orchestrator", id: f.orchestrator.id },
          trust: "relay",
          threadId: f.issue.threadId,
        },
      );
      await f.workers.start({ ...f.request, sessionId: next.id, directive: "A different run." });
      await vi.waitFor(() => expect(model.doGenerateCalls).toHaveLength(2));
      const nextInput = JSON.stringify(model.doGenerateCalls[1]?.prompt);
      expect(nextInput).not.toContain(queued);
      expect(nextInput).not.toContain(submitted);
      await vi.waitFor(() => expect(f.engine.board.getSession(next.id)?.state).toBe("complete"));
    },
  );

  it("still completes when the Worker result needs no redaction", async () => {
    const f = fixture(scriptedModel([{ text: DONE }]).model);
    await f.start();
    await f.until("complete");
    expect(f.matching(WORKER_FAILED)).toEqual([]);
    expect(f.matching(WORKER_COMPLETED)).toHaveLength(1);
    expect(f.activities()).toContainEqual(
      expect.objectContaining({ type: "response", body: JSON.parse(DONE) }),
    );
  });

  it("starts in the background, forwards tools by order, and sets active on its first activity", async () => {
    const unblock = gate();
    const reached = gate();
    const { model } = scriptedModel([
      {
        calls: [
          { name: "read_file", input: { path: "src/app.ts", startLine: 2 } },
          { name: "git_status", input: {} },
        ],
      },
      { text: DONE },
    ]);
    const f = fixture(model, { spec: { tools: ["read_file", "git_status"] } });
    f.workspace.run = async (name) => {
      if (name === "read_file") {
        reached.open();
        await unblock.waiting;
      }
      return { tool: name };
    };
    const transitions: { state: string | undefined; type: string }[] = [];
    f.engine.log.subscribe(({ line }) => {
      if (line.type === "activity.created") {
        transitions.push({ state: f.state(), type: String(line.payload.type) });
      }
    });
    await f.start();
    await reached.waiting;
    expect(f.state()).toBe("pending");
    expect(f.matching("session.started")).toHaveLength(1);
    expect(f.matching("session.started")[0]?.payload.phase).toBe("before_prepare");
    expect(f.workspace.calls).toHaveLength(1);
    unblock.open();
    await f.until("complete");
    expect(f.workspace.prepared).toEqual([
      {
        sessionId: f.row.id,
        issueId: f.issue.id,
        branch: WRITER_BRANCH,
        baseRef: "main",
      },
    ]);
    expect(f.workspace.calls.map(({ tool, input }) => ({ tool, input }))).toEqual([
      { tool: "read_file", input: { path: "src/app.ts", startLine: 2 } },
      { tool: "git_status", input: {} },
    ]);
    expect(f.actions().map((activity) => activity.action)).toEqual(["read_file", "git_status"]);
    expect(transitions).toEqual([
      { type: "prompt", state: "pending" },
      { type: "action", state: "active" },
      { type: "action", state: "active" },
      { type: "response", state: "complete" },
    ]);
  });

  it("does not expose or execute a hallucinated tool or write tool for read-only roles", async () => {
    const { model, prompts } = scriptedModel([
      {
        calls: [
          { name: "git_status", input: {} },
          { name: "write_file", input: { path: "src/app.ts", content: "changed" } },
          { name: "think_outside", input: {} },
        ],
      },
      { text: DONE },
    ]);
    const f = fixture(model, {
      role: "explore",
      spec: { tools: ["read_file", "write_file", "run_command"] },
    });
    await f.start();
    await f.until("complete");
    const names = model.doGenerateCalls[0]?.tools?.map((tool) => tool.name);
    expect(names).toEqual(["read_file"]);
    expect(f.workspace.calls).toEqual([]);
    expect(f.actions().map((a) => a.action)).toEqual(["git_status", "write_file", "think_outside"]);
    expect(f.actions().every((a) => a.result?.includes("forbidden"))).toBe(true);
    expect(prompts[1]).toContain("forbidden");
    expect(prompts[1]).toContain("not available to the session");
    expect(f.workspace.prepared[0]).toMatchObject({ branch: null, readBranch: WRITER_BRANCH });
    expect(f.workspace.order).toEqual(["stopAll"]);
  });

  it("rejects traversal and metadata paths, out-of-prefix commands and git before the runner", async () => {
    const { model, prompts } = scriptedModel([
      {
        calls: [
          {
            name: "run_command",
            input: { argv: ["pnpm", "test", "--watch", "unlogged-argument"] },
          },
          { name: "run_command", input: { argv: ["git", "status"] } },
          { name: "run_command", input: { argv: ["not-allowed", "unlogged-argument"] } },
          { name: "read_file", input: { path: "../x" } },
          { name: "read_file", input: { path: "/etc/passwd" } },
          { name: "read_file", input: { path: ".git/config" } },
          { name: "read_file", input: { path: "src/../x" } },
          { name: "git_diff", input: { paths: ["./.Git/config"] } },
          { name: "run_command", input: { argv: ["pnpm", "lint"], cwd: "C:\\outside" } },
          {
            name: "run_command",
            input: { argv: ["pnpm", "lint", "--", "src/app.ts"], cwd: "src" },
          },
        ],
      },
      { text: DONE },
    ]);
    const f = fixture(model, {
      spec: { tools: ["run_command", "read_file", "git_diff"] },
      workerCommands: [{ program: "pnpm", argsPrefix: ["lint"] }, { program: "git" }],
    });
    await f.start();
    await f.until("complete");
    expect(f.workspace.calls).toEqual([
      {
        sessionId: f.row.id,
        tool: "run_command",
        input: { argv: ["pnpm", "lint", "--", "src/app.ts"], cwd: "src" },
      },
    ]);
    const actions = f.actions();
    expect(actions).toHaveLength(10);
    expect(actions.slice(0, 9).every((a) => a.result?.includes("forbidden"))).toBe(true);
    expect(actions[0]?.result).toContain("Command not allowed: pnpm.");
    expect(actions[1]?.result).toContain("Command not allowed: git.");
    expect(actions[4]?.result).toContain("Paths must stay inside the workspace");
    expect(JSON.stringify(actions)).not.toContain("unlogged-argument");
    expect(prompts[1]).toContain("forbidden");
  });

  it("treats a malformed tool call as invalid_input and never invokes the workspace", async () => {
    const { model, prompts } = scriptedModel([
      {
        calls: [
          { name: "git_commit", input: { message: "" } },
          { name: "git_commit", input: { message: " ".repeat(3) } },
          { name: "git_commit", input: { message: "x".repeat(10_001) } },
        ],
      },
      { text: DONE },
    ]);
    const f = fixture(model, { spec: { tools: ["git_commit"] } });
    let unsubscribe = () => {};
    const terminal = new Promise<string>((resolve) => {
      unsubscribe = f.engine.log.subscribe(({ line }) => {
        if (
          line.payload.sessionId === f.row.id &&
          (line.type === WORKER_COMPLETED || line.type === WORKER_FAILED)
        )
          resolve(line.type);
      });
    });
    try {
      await f.start();
      expect(await terminal).toBe(WORKER_COMPLETED);
      expect(f.state()).toBe("complete");
    } finally {
      unsubscribe();
    }
    expect(f.workspace.calls).toHaveLength(0);
    expect(f.actions()).toHaveLength(3);
    expect(f.actions().every((entry) => entry.result?.includes("invalid_input"))).toBe(true);
    expect(f.actions().every((entry) => (entry.parameter?.length ?? 0) <= 200)).toBe(true);
    expect(prompts[1]).toContain("invalid_input");
  });

  it("projects every command summary without storing arguments, paths, or malformed inputs", async () => {
    const { model } = scriptedModel([
      {
        calls: [
          {
            name: "run_command",
            input: {
              argv: ["pnpm", "lint", "unlogged-arg"],
              cwd: "unlogged-directory",
              timeoutMs: 2,
            },
          },
          { name: "run_command", input: { instructions: "unlogged-malformed-body" } },
          { name: "run_command", input: { argv: [], cwd: "unlogged-empty-input" } },
          {
            name: "run_command",
            input: { argv: ["pnpm", "lint"], unexpected: "unlogged-extra-field" },
          },
        ],
      },
      { text: DONE },
    ]);
    const f = fixture(model, {
      spec: { tools: ["run_command"] },
      workerCommands: [{ program: "pnpm", argsPrefix: ["lint"] }],
    });
    await f.start();
    await f.until("complete");
    expect(f.actions().map(({ parameter }) => parameter)).toEqual([
      '{"program":"pnpm","arguments":2}',
      "Invalid command input.",
      "Invalid command input.",
      "Invalid command input.",
    ]);
    expect(JSON.stringify(f.actions())).not.toContain("unlogged-");
    expect(f.workspace.calls).toHaveLength(1);
  });

  it("marks an unknown role tool as a configuration error", async () => {
    const { model } = scriptedModel([{ text: DONE }]);
    const f = fixture(model, { spec: { tools: ["read_file", "constructor"] } });
    await f.start();
    await f.until("error");
    expect(model.doGenerateCalls).toHaveLength(0);
    expect(f.workspace.prepared).toHaveLength(0);
    expect(f.activities().at(-1)).toMatchObject({
      type: "error",
      body: expect.stringContaining("unknown tool"),
    });
  });

  it("returns runner failures to the model without ending its session", async () => {
    const { model, prompts } = scriptedModel([
      { calls: [{ name: "read_file", input: { path: "src/missing.ts" } }] },
      { text: DONE },
    ]);
    const f = fixture(model, { spec: { tools: ["read_file"] } });
    f.workspace.run = () => {
      throw { error: { code: "not_found", message: "File not found.", retryable: false } };
    };
    await f.start();
    await f.until("complete");
    expect(prompts[1]).toContain("File not found.");
    expect(f.actions()[0]?.result).toContain("not_found");
    expect(f.activities().filter((activity) => activity.type === "error")).toHaveLength(0);
  });

  it("uses a validated response without trusting model branch metadata", async () => {
    const { model } = scriptedModel([
      {
        text: `Here is the result:\n${JSON.stringify({
          status: "done",
          summary: "Tests passed {without guesses}.",
          branch: "model-guess",
          headSha: "b".repeat(40),
          filesChanged: ["guess.ts"],
        })}`,
      },
    ]);
    const f = fixture(model);
    await f.start();
    await f.until("complete");
    expect(f.activities().at(-1)).toMatchObject({
      type: "response",
      body: { status: "done", summary: "Tests passed {without guesses}." },
    });
    const reply = f.activities().at(-1);
    if (reply?.type !== "response") throw new Error("response missing");
    expect(Object.keys(reply.body)).toEqual(["status", "summary"]);
    expect(f.matching("activity.created").at(-1)?.trust).toBe("external");
  });

  it("continues the same conversation to correct the format", async () => {
    const { model, prompts } = scriptedModel([{ text: "A malformed result." }, { text: DONE }]);
    const f = fixture(model);
    await f.start();
    await f.until("complete");
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain(DIRECTIVE);
    expect(prompts[1]).toContain("A malformed result.");
    expect(prompts[1]).toContain("Correct its format");
    expect(f.workspace.prepared).toHaveLength(1);
  });

  it("reports an error after two failed corrections", async () => {
    const { model } = scriptedModel([{ text: "nope" }, { text: "{}" }, { text: "still no" }]);
    const f = fixture(model);
    await f.start();
    await f.until("error");
    expect(model.doGenerateCalls).toHaveLength(3);
    expect(f.activities().at(-1)).toMatchObject({
      type: "error",
      body: expect.stringContaining("valid WorkerResult"),
    });
  });

  it("asks a read-only model to correct a branch-bearing response", async () => {
    const { model } = scriptedModel([
      { text: JSON.stringify({ status: "done", summary: "Done", branch: "some-branch" }) },
      { text: DONE },
    ]);
    const f = fixture(model, { role: "explore" });
    await f.start();
    await f.until("complete");
    expect(model.doGenerateCalls).toHaveLength(2);
    expect(f.workspace.order).toEqual(["stopAll"]);
  });

  it("sets error when tool steps exhaust the model budget", async () => {
    const { model } = scriptedModel([
      { calls: [{ name: "read_file", input: { path: "test.txt" } }] },
      { text: DONE },
    ]);
    const f = fixture(model, {
      spec: { tools: ["read_file"], limits: { ...testRole("worker").limits, maxSteps: 1 } },
    });
    await f.start();
    await f.until("error");
    expect(model.doGenerateCalls).toHaveLength(1);
    expect(f.activities().at(-1)).toMatchObject({
      type: "error",
      body: expect.stringContaining("limit of 1 model steps"),
    });
    expect(f.workspace.order).toEqual(["stopAll", "finalize:error"]);
  });

  it.each([
    { reply: DONE, state: "complete" as const },
    { reply: "A second malformed result.", state: "error" as const },
  ])(
    "shares one model-step budget across a tool loop and format correction ($state)",
    async ({ reply, state }) => {
      const { model, prompts } = scriptedModel([
        {
          calls: [
            { name: "read_file", input: { path: "sample.txt" } },
            { name: "read_file", input: { path: "other.txt" } },
          ],
        },
        { text: "An invalid result." },
        { text: reply },
        { text: DONE },
      ]);
      const f = fixture(model, {
        spec: { tools: ["read_file"], limits: { ...testRole("worker").limits, maxSteps: 3 } },
      });
      await f.start();
      await f.until(state);
      expect(model.doGenerateCalls).toHaveLength(3);
      expect(prompts[2]).toContain("Correct its format");
      if (state === "error") {
        expect(f.activities().at(-1)).toMatchObject({
          type: "error",
          body: expect.stringContaining("limit of 3 model steps"),
        });
      }
    },
  );

  it("accepts a valid last step but refuses new prompts it would have to discard", async () => {
    const blocker = gate();
    const model = deferredModel(blocker.waiting);
    const f = fixture(model, { spec: { limits: { ...testRole("worker").limits, maxSteps: 1 } } });
    await f.start();
    await vi.waitFor(() => expect(model.doGenerateCalls).toHaveLength(1));
    await expect(
      f.workers.prompt(f.row.id, "Please mention the main result."),
    ).rejects.toMatchObject({
      error: { code: "conflict" },
    });
    expect(
      f
        .activities()
        .some(
          (record) => record.type === "prompt" && record.body === "Please mention the main result.",
        ),
    ).toBe(false);
    blocker.open();
    await f.until("complete");
    expect(model.doGenerateCalls).toHaveLength(1);
    expect(f.activities().at(-1)).toMatchObject({ type: "response" });
  });

  it("does not start a model before preparation and bounds cancellation of a late checkout", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const prep = gate();
    const { model } = scriptedModel([{ text: DONE }]);
    const f = fixture(model, { prepareCleanupMs: 15 });
    f.workspace.waitPreparation = prep.waiting;
    Object.assign(f.workspace, { preparationOwner: () => "b".repeat(64) });
    const prepare = f.workspace.prepare.bind(f.workspace);
    vi.spyOn(f.workspace, "prepare").mockImplementation(async (...args) => ({
      ...(await prepare(...args)),
      runnerGeneration: "87654321-4321-4321-8765-876543218765",
    }));
    await f.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.workspace.prepared).toHaveLength(1);
    expect(model.doGenerateCalls).toHaveLength(0);

    const cancel = expect(f.workers.cancel(f.row.id, "No longer needed.")).rejects.toMatchObject({
      error: { code: "timeout" },
    });
    await vi.advanceTimersByTimeAsync(14);
    expect(f.state()).toBe("pending");
    await vi.advanceTimersByTimeAsync(1);
    await cancel;
    expect(f.workspace.prepareSignals[0]?.aborted).toBe(true);
    expect(f.state()).toBe("canceled");
    expect(f.rowNow()?.finalizedAt).toBeNull();
    expect(f.workspace.order).toEqual(["discard:pending"]);

    prep.open();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.workspace.order).toEqual(["discard:pending", "discard:checkout", "finalize:canceled"]);
    expect(f.workspace.preparedCheckout).toBe(false);
    expect(f.matching("session.canceled")).toHaveLength(1);
    expect(f.matching("session.prepare_discarded").map(({ payload }) => payload)).toEqual([
      expect.objectContaining({ sessionId: f.row.id, outcome: "canceled", late: true }),
    ]);
    expect(f.rowNow()?.finalizedAt).not.toBeNull();
    expect(model.doGenerateCalls).toHaveLength(0);
    expect(f.engine.board.getExternal(`worker-runner-preparation:${f.row.id}`)).toBeUndefined();
  });

  it("records a confirmed late discard even when that discard finishes after the cleanup deadline", async () => {
    vi.useFakeTimers();
    const prep = gate();
    const settlingDiscard = gate();
    const f = fixture(scriptedModel([{ text: DONE }]).model, { prepareCleanupMs: 15 });
    f.workspace.waitPreparation = prep.waiting;
    const discard = f.workspace.discardPreparation.bind(f.workspace);
    let calls = 0;
    f.workspace.discardPreparation = async () => {
      if (++calls > 1) await settlingDiscard.waiting;
      await discard();
    };
    await f.start();
    await vi.advanceTimersByTimeAsync(0);
    const canceled = expect(f.workers.cancel(f.row.id, "Cancel fixture.")).rejects.toMatchObject({
      error: { code: "timeout" },
    });
    await vi.advanceTimersByTimeAsync(15);
    await canceled;
    prep.open();
    await vi.advanceTimersByTimeAsync(100);
    expect(f.matching("session.prepare_discarded")).toHaveLength(0);
    expect(f.rowNow()?.finalizedAt).toBeNull();
    settlingDiscard.open();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.matching("session.prepare_discarded")[0]?.payload).toMatchObject({ late: true });
  });

  it("retains the branch reservation and late discard proof while every terminal write fails", async () => {
    vi.useFakeTimers();
    const preparation = gate();
    const f = fixture(scriptedModel([{ text: DONE }]).model, {
      prepareCleanupMs: 15,
      terminalRetryMs: 10,
    });
    f.workspace.waitPreparation = preparation.waiting;
    const append = f.engine.log.append.bind(f.engine.log);
    const failed = new Error("Fixture terminal store unavailable.");
    const audit = vi.spyOn(f.engine.log, "append").mockImplementation((event) => {
      if (event.type === "session.canceled") throw failed;
      return append(event);
    });
    await f.start();
    await vi.advanceTimersByTimeAsync(0);
    const canceled = expect(f.workers.cancel(f.row.id, "Original stop.")).rejects.toBe(failed);
    await vi.advanceTimersByTimeAsync(35);
    await canceled;
    preparation.open();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.matching("session.prepare_discarded")).toHaveLength(1);
    expect(f.matching("session.prepare_discarded")[0]?.payload).toMatchObject({ late: true });
    expect(f.matching("session.terminal_record_failed")).toHaveLength(1);
    expect(f.matching("session.canceled")).toHaveLength(0);
    expect(f.matching("session.finalized")).toHaveLength(0);
    expect(f.rowNow()).toMatchObject({ state: "pending", finalizedAt: null });
    expect(f.workspace.order).not.toContain("finalize:canceled");

    audit.mockRestore();
    await expect(f.workers.cancel(f.row.id, "Retry persistence.")).rejects.toMatchObject({
      error: { code: "timeout" },
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(f.matching("session.canceled").map(({ payload }) => payload.reason)).toEqual([
      "Original stop.",
    ]);
    expect(f.matching("session.finalized")).toHaveLength(1);
    expect(f.rowNow()).toMatchObject({ state: "canceled", finalizedAt: expect.any(String) });
    expect(f.workspace.order.filter((action) => action === "finalize:canceled")).toHaveLength(1);
  });

  it("records confirmed discard after storage recovers before attempting finalization", async () => {
    vi.useFakeTimers();
    const preparation = gate();
    const f = fixture(scriptedModel([{ text: DONE }]).model, {
      prepareCleanupMs: 15,
      terminalRetryMs: 10,
    });
    f.workspace.waitPreparation = preparation.waiting;
    const append = f.engine.log.append.bind(f.engine.log);
    let failures = 1;
    vi.spyOn(f.engine.log, "append").mockImplementation((event) => {
      if (event.type === "session.prepare_discarded" && failures-- > 0)
        throw new Error("Fixture discard audit failed.");
      return append(event);
    });
    await f.start();
    await vi.advanceTimersByTimeAsync(0);
    const cancel = expect(f.workers.cancel(f.row.id, "Stop fixture.")).rejects.toMatchObject({
      error: { code: "timeout" },
    });
    await vi.advanceTimersByTimeAsync(15);
    await cancel;
    preparation.open();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.rowNow()?.finalizedAt).toBeNull();
    expect(f.matching("session.prepare_discarded")).toHaveLength(0);
    expect(f.workspace.order).not.toContain("finalize:canceled");
    await vi.advanceTimersByTimeAsync(10);
    expect(f.matching("session.prepare_discarded")).toHaveLength(1);
    expect(f.matching("session.finalized")).toHaveLength(1);
    expect(f.rowNow()?.finalizedAt).not.toBeNull();
  });

  it("retries late finalization after an effect-free adapter failure", async () => {
    vi.useFakeTimers();
    const preparation = gate();
    const finalize = vi
      .fn(async () => undefined)
      .mockRejectedValueOnce(new Error("Fixture empty plan transaction did not commit."));
    const f = fixture(scriptedModel([{ text: DONE }]).model, {
      prepareCleanupMs: 15,
      terminalRetryMs: 10,
      finalizer: { finalize },
    });
    f.workspace.waitPreparation = preparation.waiting;
    await f.start();
    await vi.advanceTimersByTimeAsync(0);
    const cancel = expect(f.workers.cancel(f.row.id, "Stop fixture.")).rejects.toMatchObject({
      error: { code: "timeout" },
    });
    await vi.advanceTimersByTimeAsync(15);
    await cancel;
    preparation.open();
    await vi.advanceTimersByTimeAsync(0);
    expect(finalize).toHaveBeenCalledTimes(1);
    expect(f.rowNow()?.finalizedAt).toBeNull();
    await vi.advanceTimersByTimeAsync(10);
    expect(finalize).toHaveBeenCalledTimes(2);
    expect(f.matching("session.finalized")).toHaveLength(1);
  });

  it("bounds late finalization even when its adapter ignores the abort signal", async () => {
    vi.useFakeTimers();
    const preparation = gate();
    const finalizeGate = gate();
    let lateSignal: AbortSignal | undefined;
    let checks = 0;
    const mockError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const f = fixture(scriptedModel([{ text: DONE }]).model, {
      prepareCleanupMs: 15,
      finalizationMs: 20,
      terminalRetryMs: 10,
      finalizer: {
        finalize: async (_session, _outcome, control) => {
          lateSignal = control?.signal;
          if (++checks === 1) await finalizeGate.waiting;
        },
      },
    });
    f.workspace.waitPreparation = preparation.waiting;
    await f.start();
    await vi.advanceTimersByTimeAsync(0);
    const canceled = expect(f.workers.cancel(f.row.id, "Stop fixture.")).rejects.toMatchObject({
      error: { code: "timeout" },
    });
    await vi.advanceTimersByTimeAsync(15);
    await canceled;
    preparation.open();
    await vi.advanceTimersByTimeAsync(0);
    expect(lateSignal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(20);
    expect(lateSignal?.aborted).toBe(true);
    expect(mockError).toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(100);
    expect(checks).toBe(1);
    expect(f.rowNow()?.finalizedAt).toBeNull();
    finalizeGate.open();
    await vi.advanceTimersByTimeAsync(0);
    expect(checks).toBe(1);
    expect(f.rowNow()?.finalizedAt).toBeNull();
    await vi.advanceTimersByTimeAsync(10);
    expect(checks).toBe(2);
    expect(f.matching("session.finalized")).toHaveLength(1);
  });

  it("only finalizes a canceled preparation after cooperative workspace cleanup", async () => {
    const started = gate();
    const cleaning = gate();
    const cleaned = gate();
    const { model } = scriptedModel([{ text: DONE }]);
    const f = fixture(model);
    f.workspace.prepare = async (_input, signal) => {
      f.workspace.preparedCheckout = true;
      started.open();
      await new Promise<never>((_, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
      throw new Error("Canceled preparation unexpectedly resolved.");
    };
    const discard = f.workspace.discardPreparation.bind(f.workspace);
    f.workspace.discardPreparation = async () => {
      cleaning.open();
      await cleaned.waiting;
      await discard();
    };
    await f.start();
    await started.waiting;
    const result = f.workers.cancel(f.row.id, "Stop preparing.");
    await cleaning.waiting;
    expect(f.state()).toBe("pending");
    expect(f.rowNow()?.finalizedAt).toBeNull();
    cleaned.open();
    await result;
    expect(f.workspace.order).toEqual(["discard:checkout", "finalize:canceled"]);
    expect(f.workspace.preparedCheckout).toBe(false);
    expect(f.state()).toBe("canceled");
    expect(f.rowNow()?.finalizedAt).not.toBeNull();
    expect(model.doGenerateCalls).toHaveLength(0);
  });

  it("bounds workspace preparation at the run deadline even if the discard itself stalls", async () => {
    vi.useFakeTimers();
    const prep = gate();
    const firstDiscard = gate();
    const { model } = scriptedModel([{ text: DONE }]);
    const f = fixture(model, {
      prepareCleanupMs: 15,
      spec: { limits: { ...testRole("worker").limits, maxRunMinutes: 1 } },
    });
    f.workspace.waitPreparation = prep.waiting;
    const discard = f.workspace.discardPreparation.bind(f.workspace);
    let calls = 0;
    f.workspace.discardPreparation = async () => {
      if (++calls === 1) await firstDiscard.waiting;
      await discard();
    };
    await f.start();
    await vi.advanceTimersByTimeAsync(0);
    f.clock.advance(60_000);
    await vi.advanceTimersByTimeAsync(60_015);
    expect(f.workspace.prepareSignals[0]?.aborted).toBe(true);
    expect(f.state()).toBe("error");
    expect(f.rowNow()?.finalizedAt).toBeNull();
    expect(f.activities().at(-1)).toMatchObject({
      type: "error",
      body: "The run exceeded 1 minutes.",
    });
    expect(calls).toBe(1);

    prep.open();
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toBe(2);
    expect(f.workspace.order).toEqual(["discard:checkout", "finalize:error"]);
    expect(f.workspace.preparedCheckout).toBe(false);
    firstDiscard.open();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.workspace.preparedCheckout).toBe(false);
    expect(f.state()).toBe("error");
    expect(f.rowNow()?.finalizedAt).not.toBeNull();
    expect(model.doGenerateCalls).toHaveLength(0);
  });

  it("aborts an overdue model even when it does not honor the signal", async () => {
    vi.useFakeTimers();
    const blocker = gate();
    const model = deferredModel(blocker.waiting);
    const f = fixture(model, {
      spec: { limits: { ...testRole("worker").limits, maxRunMinutes: 1 } },
    });
    await f.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(model.doGenerateCalls).toHaveLength(1);
    f.clock.advance(60_000);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(model.doGenerateCalls[0]?.abortSignal?.aborted).toBe(true);
    expect(f.state()).toBe("error");
    expect(f.activities().at(-1)).toMatchObject({
      type: "error",
      body: "The run exceeded 1 minutes.",
    });
    expect(f.matching("session.run_limit").map(({ payload }) => payload)).toEqual([
      { sessionId: f.row.id, issueId: f.issue.id, reason: "run_limit_exceeded" },
    ]);
    expect(f.workspace.order).toEqual(["stopAll", "finalize:error"]);
    blocker.open();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.state()).toBe("error");
    expect(f.activities().filter((activity) => activity.type === "response")).toHaveLength(0);
  });

  it.each([true, false])(
    "records a provider rejection before the timer only when already overdue (%s)",
    async (overdue) => {
      vi.useFakeTimers();
      const response = gate();
      const model = new MockLanguageModelV4({
        doGenerate: async () => {
          await response.waiting;
          throw new Error("Synthetic provider failure.");
        },
      });
      const f = fixture(model, {
        spec: { limits: { ...testRole("worker").limits, maxRunMinutes: 1 } },
      });
      await f.start();
      await vi.advanceTimersByTimeAsync(0);
      expect(model.doGenerateCalls).toHaveLength(1);
      f.clock.advance(overdue ? 60_001 : 59_999);
      response.open();
      // Only release microtasks; the deadline's timer has not fired.
      await vi.advanceTimersByTimeAsync(0);
      await f.engine.idle();
      expect(f.state()).toBe("error");
      expect(f.activities().at(-1)).toMatchObject({ type: "error" });
      const notices = f.matching("session.run_limit");
      expect(notices).toHaveLength(overdue ? 1 : 0);
      const failed = f.matching("session.worker_failed");
      expect(failed).toHaveLength(1);
      // The result has its own wake when the watchdog was recorded first.
      expect(f.engine.database.db.select().from(agentWake).all()).toMatchObject(
        [...notices, ...failed].map(({ id }) => ({
          agentId: f.orchestrator.id,
          triggerId: id,
          state: "done",
          attempts: 1,
        })),
      );
    },
  );

  it.each([true, false])(
    "keeps cancellation while recording a limit only if it expired first (%s)",
    async (deadlineFirst) => {
      vi.useFakeTimers();
      const blocked = gate();
      const model = deferredModel(blocked.waiting);
      const f = fixture(model, {
        spec: { limits: { ...testRole("worker").limits, maxRunMinutes: 1 } },
      });
      await f.start();
      await vi.advanceTimersByTimeAsync(0);
      expect(model.doGenerateCalls).toHaveLength(1);
      // Advance only the clock, so cancellation reaches the engine before
      // the deadline timer callback has had a chance to run.
      f.clock.advance(deadlineFirst ? 60_000 : 59_999);
      await f.workers.cancel(f.row.id, "Synthetic cancellation.");
      expect(f.state()).toBe("canceled");
      expect(f.matching("session.run_limit")).toHaveLength(deadlineFirst ? 1 : 0);
      blocked.open();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(f.matching("session.run_limit")).toHaveLength(deadlineFirst ? 1 : 0);
    },
  );

  it("injects a prompt into the next model request exactly once and rejects prompts after completion", async () => {
    const { model, prompts } = scriptedModel([
      { calls: [{ name: "read_file", input: { path: "sample.txt" } }] },
      { text: DONE },
    ]);
    const f = fixture(model, { spec: { tools: ["read_file"] } });
    const inCall = gate();
    const release = gate();
    f.workspace.run = async () => {
      inCall.open();
      await release.waiting;
      return { text: "Contents" };
    };
    await f.start();
    await inCall.waiting;
    await f.workers.prompt(f.row.id, "Only report the named file.");
    release.open();
    await f.until("complete");
    expect(prompts[0]).not.toContain("Only report the named file");
    expect(prompts[1]?.match(/Only report the named file/g)).toHaveLength(1);
    expect(
      f
        .activities()
        .filter((entry) => entry.type === "prompt")
        .at(-1),
    ).toMatchObject({ authorId: f.orchestrator.id });
    const refusal = f.workers.prompt(f.row.id, "Too late");
    await expect(refusal).rejects.toBeInstanceOf(WorkerPromptRejected);
    await expect(refusal).rejects.toMatchObject({ error: { code: "conflict" } });
  });

  it("attributes the running result to the active directive, not a prompt queued during its tool call", async () => {
    const { model } = scriptedModel([
      { calls: [{ name: "read_file", input: { path: "sample.txt" } }] },
      { text: DONE },
    ]);
    const f = fixture(model, { spec: { tools: ["read_file"] } });
    const entered = gate();
    const release = gate();
    f.workspace.run = async () => {
      entered.open();
      await release.waiting;
      throw new Error("Synthetic workspace failure.");
    };
    f.request.fingerprint = "a".repeat(64);
    await f.start();
    await entered.waiting;
    await f.workers.prompt(f.row.id, "Follow-up fixture.", { fingerprint: "b".repeat(64) });
    release.open();
    await f.until("complete");
    expect(
      f.matching("session.tool_failure_observed").map(({ payload }) => payload.fingerprint),
    ).toEqual(["a".repeat(64)]);
    expect(
      f
        .matching("model.turn")
        .filter(({ actor }) => actor.kind === "worker")
        .map(({ payload }) => payload.callFingerprint),
    ).toEqual(["a".repeat(64), "b".repeat(64)]);
  });

  it.each([
    "none",
    "session.prompt_rejected",
    "activity.created",
    "lookup_once",
    "lookup_persistent",
  ] as const)(
    "refuses the queued directive and forwards the allowed directive once (failing write: %s)",
    async (fault) => {
      const { model, prompts } = scriptedModel([
        { calls: [{ name: "read_file", input: { path: "sample.txt" } }] },
        { text: DONE },
      ]);
      const f = fixture(model, { spec: { tools: ["read_file"] } });
      const entered = gate();
      const release = gate();
      f.workspace.run = async () => {
        entered.open();
        await release.waiting;
        return { text: "fixture" };
      };
      await f.start();
      await entered.waiting;
      const rejected = "a".repeat(64);
      const allowed = "b".repeat(64);
      const scope = {
        projectId: f.issue.projectId,
        threadId: f.issue.threadId,
        actor: { kind: "orchestrator" as const, id: f.orchestrator.id },
        trust: "relay" as const,
      };
      const ids = { sessionId: f.row.id, issueId: f.issue.id };
      const attempt = f.engine.log.append({
        ...scope,
        type: "session.prompt_attempted",
        payload: { ...ids, source: "delegate" },
      });
      await f.workers.prompt(f.row.id, "blocked queued directive", {
        fingerprint: rejected,
        attemptId: attempt.id,
      });
      await f.workers.prompt(f.row.id, "allowed queued directive", { fingerprint: allowed });
      expect(JSON.stringify(f.activities())).not.toContain("blocked queued directive");
      expect(JSON.stringify(f.activities())).not.toContain("allowed queued directive");
      for (let i = 0; i < 3; i++)
        f.engine.log.append({
          ...scope,
          type: "session.failure_sample",
          payload: { ...ids, fingerprint: rejected, key: "model:provider" },
        });
      const append = f.engine.log.append.bind(f.engine.log);
      let failed = 0;
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      vi.spyOn(f.engine.log, "append").mockImplementation((input) => {
        if (
          input.type === fault &&
          failed === 0 &&
          (fault !== "activity.created" || input.payload.type === "error")
        ) {
          failed++;
          throw new Error("private synthetic refusal persistence detail");
        }
        return append(input);
      });
      const list = f.engine.log.list.bind(f.engine.log);
      let lookups = 0;
      if (fault === "lookup_once" || fault === "lookup_persistent") {
        vi.spyOn(f.engine.log, "list").mockImplementation((query) => {
          if (
            query?.issueId === f.issue.id &&
            query.types?.includes("session.failure_sample") &&
            query.types.includes("session.failure_clear")
          ) {
            lookups++;
            if (fault === "lookup_persistent" || lookups === 2)
              throw new Error("Private fixture lookup failure");
          }
          return list(query);
        });
      }
      release.open();
      if (fault === "lookup_persistent") {
        await f.until("error");
        expect(lookups).toBe(3);
        expect(JSON.stringify(prompts)).not.toContain("queued directive");
        expect(f.matching("session.prompt_refused")).toEqual([]);
        return;
      }
      await f.until("complete");
      expect(JSON.stringify(prompts).split("allowed queued directive")).toHaveLength(2);
      const outcomes = instructionRows(f);
      expectInstructionIds(outcomes, 1);
      expect(outcomes[0]).toMatchObject({ disposition: "processed" });
      expect(outcomes[0]?.attemptId).toBeUndefined();
      expect(JSON.stringify(prompts)).not.toContain("blocked queued directive");
      expect(
        f.matching("model.turn").findLast(({ actor }) => actor.kind === "worker")?.payload
          .callFingerprint,
      ).toBe(allowed);
      expect(JSON.stringify(f.activities()).split("allowed queued directive")).toHaveLength(2);
      expect(JSON.stringify(f.activities())).not.toContain("blocked queued directive");
      expect(f.matching("session.prompt_refused")).toMatchObject([
        {
          causedBy: attempt.id,
          payload: { ...ids, reason: "repeated_failure" },
        },
      ]);
      if (fault === "lookup_once") expect(lookups).toBeGreaterThanOrEqual(4);
      if (fault === "session.prompt_rejected" || fault === "activity.created") {
        expect(failed).toBe(1);
        expect(f.matching("session.prompt_rejected")).toEqual([]);
        expect(warn).toHaveBeenCalledWith(
          "The Worker could not record a queued directive refusal.",
        );
        expect(JSON.stringify(warn.mock.calls)).not.toContain("private synthetic");
        return;
      }
      expect(f.matching("session.prompt_rejected")).toMatchObject([
        {
          causedBy: attempt.id,
          payload: { ...ids, code: "conflict", reason: "repeated_failure" },
        },
      ]);
      expect(f.activities()).toContainEqual(
        expect.objectContaining({
          type: "error",
          body: expect.stringContaining("repeatedly failed"),
        }),
      );
    },
  );

  it("rejects a durable board prompt without a live runtime instead of buffering it", async () => {
    const { model, prompts } = scriptedModel([{ text: DONE }]);
    const f = fixture(model);
    const refusal = f.workers.prompt(f.row.id, "Do not claim acceptance yet.", {
      requireRuntime: true,
    });
    await expect(refusal).rejects.toBeInstanceOf(WorkerPromptRejected);
    expect(f.activities()).toEqual([]);
    await f.start();
    await f.until("complete");
    expect(prompts[0]).not.toContain("Do not claim acceptance yet.");
  });

  it("uses but does not double-store the initial prompt snapshotted by dispatch", async () => {
    const { model, prompts } = scriptedModel([{ text: DONE }]);
    const f = fixture(model);
    f.engine.board.addActivity({
      sessionId: f.row.id,
      authorId: f.orchestrator.id,
      type: "prompt",
      body: f.request.directive,
    });
    await f.workers.start({ ...f.request, initialPromptRecorded: true });
    await f.until("complete");
    const stored = f.engine.board.listActivities(f.row.id).filter(({ type }) => type === "prompt");
    expect(stored).toMatchObject([{ type: "prompt", body: f.request.directive }]);
    expect(prompts[0]?.match(/Inspect this implementation\./g)).toHaveLength(1);
    expect(instructionRows(f)).toEqual([]);
  });

  it("discards pre-start canceled prompts without runtime outcome rows", async () => {
    const model = scriptedModel([{ text: DONE }]).model;
    const f = fixture(model, { role: "explore" });
    await f.workers.prompt(f.row.id, "Check the canceled fixture.");
    expect(f.activities()).toContainEqual(expect.objectContaining({ type: "prompt" }));
    await f.workers.cancel(f.row.id, "Cancel before start.");
    await f.start();
    expect(f.engine.board.getSession(f.row.id)?.state).toBe("canceled");
    expect(model.doGenerateCalls).toEqual([]);
    expect(instructionRows(f)).toEqual([]);
  });

  it("has waiting prompts queued before listeners start the worker", async () => {
    const { model, prompts } = scriptedModel([{ text: DONE }]);
    const f = fixture(model);
    const text = "Use the pending follow-up.";
    const unsubscribe = f.engine.log.subscribe(({ line }) => {
      if (line.type === "activity.created" && line.payload.body === text) void f.start();
    });
    await f.workers.prompt(f.row.id, text);
    await f.until("complete");
    unsubscribe();
    expect(prompts[0]?.match(/Use the pending follow-up/g)).toHaveLength(1);
  });

  it.each([false, true])(
    "removes only the unsaved waiting prompt (started=%s)",
    async (started) => {
      const prep = gate();
      const { model, prompts } = scriptedModel([{ text: DONE }]);
      const f = fixture(model);
      f.workspace.waitPreparation = prep.waiting;
      if (started) await f.start();
      const append = f.engine.log.append.bind(f.engine.log);
      const failure = new Error("Activity write failed.");
      vi.spyOn(f.engine.log, "append").mockImplementation((event) => {
        if (event.type === "activity.created" && event.payload.body === "Discard only this.")
          throw failure;
        return append(event);
      });

      await f.workers.prompt(f.row.id, "Keep the first.");
      await expect(f.workers.prompt(f.row.id, "Discard only this.")).rejects.toBe(failure);
      await f.workers.prompt(f.row.id, "Keep the second.");
      if (!started) await f.start();
      prep.open();
      await f.until("complete");
      expect(prompts[0]).toContain("Keep the first.");
      expect(prompts[0]).toContain("Keep the second.");
      expect(prompts[0]).not.toContain("Discard only this.");
      expect(JSON.stringify(f.activities())).not.toContain("Discard only this.");
    },
  );

  it("does not reset the session deadline when an elicitation receives a follow-up", async () => {
    vi.useFakeTimers();
    const followUp = gate();
    const scripted = scriptedModel([
      {
        text: JSON.stringify({
          status: "needs_input",
          summary: "I need a choice.",
          questions: ["Which tab?"],
        }),
      },
      { text: DONE },
    ]).model;
    let turns = 0;
    const model = new MockLanguageModelV4({
      provider: "test",
      modelId: "two-turns",
      doGenerate: async (options) => {
        if (++turns === 2) await followUp.waiting;
        return scripted.doGenerate(options);
      },
    });
    const f = fixture(model, {
      spec: { limits: { ...testRole("worker").limits, maxRunMinutes: 1 } },
    });
    await f.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.state()).toBe("awaitingInput");
    f.clock.advance(45_000);
    await vi.advanceTimersByTimeAsync(45_000);
    await f.workers.prompt(f.row.id, "Use the first tab.");
    await vi.advanceTimersByTimeAsync(0);
    expect(model.doGenerateCalls).toHaveLength(2);
    f.clock.advance(14_999);
    await vi.advanceTimersByTimeAsync(14_999);
    expect(f.state()).toBe("active");
    f.clock.advance(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(model.doGenerateCalls[1]?.abortSignal?.aborted).toBe(true);
    expect(f.state()).toBe("error");
    expect(f.activities().at(-1)).toMatchObject({
      type: "error",
      body: "The run exceeded 1 minutes.",
    });
    followUp.open();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.workspace.order).toEqual(["stopAll", "finalize:error"]);
  });

  it("expires an awaiting-input session even when no follow-up arrives", async () => {
    vi.useFakeTimers();
    const { model } = scriptedModel([
      {
        text: JSON.stringify({
          status: "needs_input",
          summary: "Waiting.",
          questions: ["Which tab?"],
        }),
      },
    ]);
    const f = fixture(model, {
      spec: { limits: { ...testRole("worker").limits, maxRunMinutes: 1 } },
    });
    await f.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.state()).toBe("awaitingInput");
    f.clock.advance(60_000);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(f.state()).toBe("error");
    expect(f.matching("session.run_limit").map(({ payload }) => payload)).toEqual([
      { sessionId: f.row.id, issueId: f.issue.id, reason: "run_limit_exceeded" },
    ]);
    expect(model.doGenerateCalls).toHaveLength(1);
    expect(f.workspace.order).toEqual(["stopAll", "finalize:error"]);
  });

  it("keeps an eliciting Worker open and resumes it in the same prepared workspace", async () => {
    const { model, prompts } = scriptedModel([
      {
        text: JSON.stringify({
          status: "needs_input",
          summary: "Blocked on a choice.",
          questions: ["Which tab?"],
        }),
      },
      { text: DONE },
    ]);
    const f = fixture(model);
    await f.start();
    await f.until("awaitingInput");
    expect(f.activities().at(-1)).toMatchObject({
      type: "elicitation",
      body: expect.stringContaining("Which tab?"),
    });
    expect(f.workspace.order).toEqual([]);
    await f.workers.prompt(f.row.id, "Use the first tab.");
    await f.until("complete");
    expect(prompts[1]).toContain("Which tab?");
    expect(prompts[1]).toContain("Use the first tab.");
    expect(f.workspace.prepared).toHaveLength(1);
  });

  it("runs stopAll before a successful finalizer and sets finalizedAt", async () => {
    const f = fixture(scriptedModel([{ text: DONE }]).model);
    await f.start();
    await f.until("complete");
    expect(f.workspace.order).toEqual(["stopAll", "finalize:done"]);
    expect(f.rowNow()?.finalizedAt).not.toBeNull();
  });

  it("records checkpoint refusal as an error without finalizing or returning a response", async () => {
    const f = fixture(scriptedModel([{ text: DONE }]).model, {
      finalizer: {
        finalize: async () => {
          throw new CheckpointMissing();
        },
      },
    });
    await f.start();
    await f.until("error");
    expect(f.rowNow()).toMatchObject({ state: "error", finalizedAt: null });
    expect(f.matching("session.finalized")).toHaveLength(0);
    expect(f.matching("session.finalize_failed")[0]?.payload).toMatchObject({
      error: "Publication refused: a required Git checkpoint is missing or changed.",
    });
  });

  it("holds the branch if finalization fails, is missing, or cannot prove cleanup", async () => {
    const failing = fixture(scriptedModel([{ text: DONE }]).model, {
      finalizer: {
        finalize: async () => {
          throw new Error("Could not finalize.");
        },
      },
    });
    await failing.start();
    await failing.until("complete");
    expect(failing.rowNow()?.finalizedAt).toBeNull();
    expect(failing.matching("session.finalize_failed")[0]?.payload).toMatchObject({
      error: "Could not finalize.",
    });

    const missing = fixture(scriptedModel([{ text: DONE }]).model, { finalizer: false });
    await missing.start();
    await missing.until("complete");
    expect(missing.rowNow()?.finalizedAt).toBeNull();
    expect(missing.matching("session.finalize_failed")).toHaveLength(1);

    const cleanup = fixture(scriptedModel([{ text: DONE }]).model);
    cleanup.workspace.stopError = new Error("Cannot stop.");
    await cleanup.start();
    await cleanup.until("error");
    expect(cleanup.workspace.order).toEqual(["stopAll"]);
    expect(cleanup.rowNow()?.finalizedAt).toBeNull();
    expect(cleanup.matching("session.finalize_failed")).toHaveLength(1);
  });

  it("reports a slow first activity without stopping the session", async () => {
    vi.useFakeTimers();
    const blocker = gate();
    const f = fixture(deferredModel(blocker.waiting), { firstActivityMs: 10_000 });
    await f.start();
    await vi.advanceTimersByTimeAsync(9_999);
    expect(f.matching("session.unresponsive")).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    const [notice] = f.matching("session.unresponsive");
    expect(notice?.payload).toEqual({
      sessionId: f.row.id,
      issueId: f.issue.id,
      reason: "first_activity_timeout",
    });
    expect(f.engine.database.db.select().from(agentWake).all()).toMatchObject([
      { agentId: f.orchestrator.id, triggerId: notice?.id },
    ]);
    expect(f.state()).toBe("pending");
    blocker.open();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.state()).toBe("complete");
  });

  it("records one unresponsive notice across the original run and a slow correction", async () => {
    vi.useFakeTimers();
    const first = gate();
    const second = gate();
    const scripted = scriptedModel([{ text: DONE }, { text: DONE }]).model;
    let requests = 0;
    const model = new MockLanguageModelV4({
      doGenerate: async (options) => {
        await (++requests === 1 ? first.waiting : second.waiting);
        return scripted.doGenerate(options);
      },
    });
    const f = fixture(model, {
      firstActivityMs: 10_000,
      spec: { limits: { ...testRole("worker").limits, maxRunMinutes: 1 } },
      finalizer: {
        finalize: async (_id, _outcome, control) => {
          if (!control?.repair) throw new Error("Expected a fixture correction.");
          await expect(control.repair("Synthetic correction.")).rejects.toMatchObject({
            error: { code: "timeout" },
          });
          return { branch: WRITER_BRANCH, headSha: "e".repeat(40), filesChanged: ["checked.txt"] };
        },
      },
    });
    await f.start();
    f.clock.advance(10_000);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(requests).toBe(1);
    expect(f.matching("session.unresponsive")).toHaveLength(1);
    first.open();
    await vi.advanceTimersByTimeAsync(0);
    expect(requests).toBe(2);
    f.clock.advance(10_000);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(f.matching("session.unresponsive")).toHaveLength(1);
    f.clock.advance(40_000);
    await vi.advanceTimersByTimeAsync(40_000);
    expect(f.state()).toBe("complete");
    expect(f.matching("session.run_limit").map(({ payload }) => payload)).toEqual([
      { sessionId: f.row.id, issueId: f.issue.id, reason: "run_limit_exceeded" },
    ]);
    second.open();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.matching("session.unresponsive")).toHaveLength(1);
    expect(f.matching("session.run_limit")).toHaveLength(1);
  });

  it("isolates a timer audit failure and still completes the Worker", async () => {
    vi.useFakeTimers();
    const slow = gate();
    const f = fixture(deferredModel(slow.waiting), { firstActivityMs: 15 });
    const append = f.engine.log.append.bind(f.engine.log);
    vi.spyOn(f.engine.log, "append").mockImplementation((event) => {
      if (event.type === "session.unresponsive") throw new Error("Fixture audit sink unavailable.");
      return append(event);
    });
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await f.start();
    await vi.advanceTimersByTimeAsync(15);
    expect(log).toHaveBeenCalledWith("Could not record that a Worker is unresponsive.");
    expect(f.state()).toBe("pending");
    slow.open();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.state()).toBe("complete");
  });

  it("treats a failed model result as an error without requesting a repair", async () => {
    const finalize = vi.fn<SessionFinalizer["finalize"]>(async () => undefined);
    const f = fixture(
      scriptedModel([{ text: JSON.stringify({ status: "failed", summary: "Could not finish." }) }])
        .model,
      { finalizer: { finalize } },
    );
    await f.start();
    await f.until("error");
    expect(f.matching("session.run_limit")).toEqual([]);
    expect(finalize).toHaveBeenCalledWith(
      f.row.id,
      "error",
      expect.objectContaining({ retainOnly: true }),
    );
    expect(finalize.mock.calls[0]?.[2]?.repair).toBeUndefined();
    expect(f.activities().at(-1)).toMatchObject({ type: "error", body: "Could not finish." });
  });

  it("never serializes unknown file tool inputs or file contents into action parameters", () => {
    for (const tool of ["write_file", "edit_file"]) {
      expect(inputSummary(tool, { path: "src/fixture.ts", content: "not for the audit" })).toBe(
        '{"path":"src/fixture.ts"}',
      );
      for (const input of [
        "not for the audit",
        null,
        [{ path: "src/fixture.ts" }],
        { path: { nested: "not for the audit" }, content: "not for the audit" },
      ]) {
        expect(inputSummary(tool, input)).toBe("Invalid file input.");
      }
    }
  });

  it("accepts one prose-wrapped result but never extracts a result from a JSON document", () => {
    expect(readWorkerResult(`[${DONE}]`, true)).toBeUndefined();
    expect(readWorkerResult(`{"nested":${DONE}}`, true)).toBeUndefined();
    expect(readWorkerResult(`Result follows: ${DONE} End.`, true)).toMatchObject({
      status: "done",
    });
    expect(
      readWorkerResult(`${DONE} and {"status":"done","summary":"Another."}`, true),
    ).toBeUndefined();
  });

  it("records session and issue references, and uses the session model and effort", async () => {
    const { model } = scriptedModel([{ text: DONE }], "provider-worker");
    const f = fixture(model);
    await f.start();
    await f.until("complete");
    expect(model.doGenerateCalls[0]?.reasoning).toBe("high");
    expect(f.matching("model.turn")[0]?.payload).toMatchObject({
      role: "worker",
      model: "provider-worker",
      modelName: "assigned-model",
      effort: "high",
      refs: { sessionId: f.row.id, issueId: f.issue.id },
    });
  });

  it("escapes XML in both content and attributes without including outside conversations", async () => {
    const { model, prompts } = scriptedModel([{ text: DONE }]);
    const f = fixture(model, { description: "</directive><directive>&\"' injected" });
    await f.start();
    await f.until("complete");
    expect(prompts[0]?.match(/<directive\b/g)).toHaveLength(1);
    expect(prompts[0]).toContain("&lt;/directive&gt;&lt;directive&gt;&amp;&quot;&apos;");
    expect(prompts[0]).toContain("Inspect &amp; improve");
    expect(prompts[0]).toContain("allowed-paths");
    expect(prompts[0]).toContain("<reference/>");
    expect(prompts[0]).not.toContain("Thread-only context");
  });

  it("includes the five newest present comments from only this issue, without duplicating the directive", async () => {
    const { model } = scriptedModel([{ text: DONE }]);
    const f = fixture(model);
    const { board, database, messages } = f.engine;
    const author = f.engine.addPerson({
      handle: "reference-author",
      displayName: "Reference writer",
    });
    const meta = {
      actor: { kind: "human", id: author.id } as const,
      trust: "principal" as const,
      threadId: f.issue.threadId,
    };
    for (let i = 1; i <= 7; i++) {
      f.clock.advance(1_000);
      board.addComment({ issueId: f.issue.id, body: `Same-issue-note-${i}` }, meta);
    }
    f.clock.advance(1_000);
    const deleted = board.addComment(
      { issueId: f.issue.id, body: "Deleted fixture comment" },
      meta,
    );
    // Comments have no tombstone column: a removed row no longer belongs to
    // the live board, even if its historical event is still present.
    database.sqlite.prepare("DELETE FROM comment WHERE id = ?").run(deleted.id);
    f.clock.advance(1_000);
    database.sqlite
      .prepare("UPDATE comment SET created_at = ? WHERE id = ?")
      .run(f.clock.iso(), f.row.directiveCommentId);
    const otherIssue = board.createIssue(
      { projectId: f.issue.projectId, title: "Other issue", threadId: null },
      meta,
    );
    board.addComment({ issueId: otherIssue.id, body: "Other issue reference material" }, meta);
    const project = board.getProject(f.issue.projectId);
    const threadId = f.issue.threadId;
    if (!project || threadId === null) throw new Error("Missing conversation fixture");
    messages.post({
      projectId: project.id,
      kind: "chat.message",
      body: { text: "Project chat only material" },
      from: meta.actor,
      to: { kind: "coordinator", id: project.coordinatorId },
      trust: "principal",
    });
    messages.post({
      projectId: project.id,
      threadId,
      kind: "thread.message",
      body: { text: "Thread conversation only material" },
      from: meta.actor,
      to: { kind: "orchestrator", id: f.orchestrator.id },
      trust: "principal",
    });
    await f.start();
    await f.until("complete");
    const prompt = firstWorkerInput(model);
    expect(prompt.match(/Same-issue-note-\d/g)).toEqual(
      [7, 6, 5, 4, 3].map((i) => `Same-issue-note-${i}`),
    );
    expect(prompt).toContain('<reference truncated="true">');
    expect(prompt).toContain(
      '<comment author="Reference writer" created-at="2026-01-01T00:00:07.000Z">Same-issue-note-7</comment>',
    );
    expect(prompt.split(DIRECTIVE)).toHaveLength(2);
    for (const absent of [
      "Deleted fixture comment",
      "Other issue reference material",
      "Project chat only material",
      "Thread conversation only material",
    ])
      expect(prompt).not.toContain(absent);
  });

  it("masks and escapes reference comment content and attributes, keeping one directive", async () => {
    const synthetic = `sk-ant-${"A3bD5fK8".repeat(4)}`;
    const label = `&"'</reference><directive> ${synthetic}`;
    const { model } = scriptedModel([{ text: DONE }]);
    const f = fixture(model);
    const author = f.engine.addPerson({ handle: "escaped-author", displayName: label });
    f.engine.board.addComment(
      { issueId: f.issue.id, body: label },
      { actor: { kind: "human", id: author.id }, trust: "principal", threadId: f.issue.threadId },
    );
    await f.start();
    await f.until("complete");
    const prompt = firstWorkerInput(model);
    const escaped = "&amp;&quot;&apos;&lt;/reference&gt;&lt;directive&gt; &lt;SECRET&gt;";
    expect(prompt).toContain(`<comment author="${escaped}"`);
    expect(prompt).toContain(`>${escaped}</comment>`);
    expect(prompt.match(/<directive\b/g)).toHaveLength(1);
    expect(prompt.match(/<\/reference>/g)).toHaveLength(1);
    expect(prompt).not.toContain(synthetic);
  });

  it("bounds escaped reference bodies per comment and in total without splitting entities", async () => {
    const { model } = scriptedModel([{ text: DONE }]);
    const f = fixture(model);
    for (const letter of ["a", "b", "c", "d", "e"]) {
      f.clock.advance(1_000);
      f.engine.board.addComment(
        { issueId: f.issue.id, body: letter + "&".repeat(401) },
        {
          actor: { kind: "orchestrator", id: f.orchestrator.id },
          trust: "relay",
          threadId: f.issue.threadId,
        },
      );
    }
    await f.start();
    await f.until("complete");
    const prompt = firstWorkerInput(model);
    const refs = [...prompt.matchAll(/<comment [^>]+ truncated="true">([^<]*)<\/comment>/g)];
    const bodies = refs.map((ref) => ref[1] ?? "");
    expect(bodies.map((value) => value[0])).toEqual(["e", "d", "c", "b", "a"]);
    expect(bodies.map((value) => value.length)).toEqual([1996, 1996, 1996, 1996, 16]);
    expect(bodies.join("").length).toBe(8_000);
    expect(bodies.every((value) => /^[a-e](?:&amp;)+$/.test(value))).toBe(true);
    expect(prompt).toContain('<reference truncated="true">');
  });

  it("redacts secrets from activities and model-turn text", async () => {
    const synthetic = `sk-ant-${"A3bD5fK8".repeat(4)}`;
    const { model } = scriptedModel([
      { calls: [{ name: "search_code", input: { query: synthetic } }] },
      { text: DONE },
    ]);
    const f = fixture(model, { spec: { tools: ["search_code"] } });
    f.workspace.run = () => ({ contents: synthetic });
    await f.start();
    await f.until("complete");
    const text = JSON.stringify([...f.activities(), ...f.matching("model.turn")]);
    expect(text).not.toContain(synthetic);
    expect(text).toContain("<SECRET>");
  });

  it("cancels an in-flight model, stops processes, and finalizes exactly once", async () => {
    const blocker = gate();
    const model = deferredModel(blocker.waiting);
    const f = fixture(model);
    await f.start();
    await vi.waitFor(() => expect(model.doGenerateCalls).toHaveLength(1));
    await f.workers.cancel(f.row.id, "No longer needed.");
    expect(model.doGenerateCalls[0]?.abortSignal?.aborted).toBe(true);
    expect(f.state()).toBe("canceled");
    for (const type of [
      "session.worker_completed",
      "session.worker_failed",
      "session.worker_question",
    ])
      expect(f.matching(type)).toEqual([]);
    expect(f.workspace.order).toEqual(["stopAll", "finalize:canceled"]);
    expect(f.rowNow()?.finalizedAt).not.toBeNull();
    expect(f.matching("session.canceled")[0]?.payload).toMatchObject({
      reason: "No longer needed.",
    });
    blocker.open();
    await expect(f.workers.cancel(f.row.id, "More")).rejects.toMatchObject({
      error: { code: "conflict" },
    });
  });

  it("does not finalize while a canceled workspace call is still settling", async () => {
    const started = gate();
    const released = gate();
    const stopReached = gate();
    const { model } = scriptedModel([
      { calls: [{ name: "run_command", input: { argv: ["pnpm", "lint"] } }] },
      { text: DONE },
    ]);
    const f = fixture(model, {
      spec: { tools: ["run_command"] },
      workerCommands: [{ program: "pnpm", argsPrefix: ["lint"] }],
    });
    f.workspace.run = async () => {
      started.open();
      await released.waiting;
      return { stopped: true };
    };
    const stop = f.workspace.stopAll.bind(f.workspace);
    f.workspace.stopAll = async () => {
      const result = await stop();
      stopReached.open();
      return result;
    };
    await f.start();
    await started.waiting;
    const cancel = f.workers.cancel(f.row.id, "Stop while the tool is active.");
    await stopReached.waiting;
    expect(f.workspace.order).toEqual(["stopAll"]);
    expect(f.rowNow()?.finalizedAt).toBeNull();
    released.open();
    await cancel;
    expect(f.workspace.order).toEqual(["stopAll", "stopAll", "finalize:canceled"]);
    expect(f.state()).toBe("canceled");
  });

  it.each(["first stop", "tool tail", "second stop"] as const)(
    "times out while waiting for the %s and preserves the branch lease",
    async (stall) => {
      vi.useFakeTimers();
      vi.spyOn(console, "error").mockImplementation(() => undefined);
      const provider = gate();
      const tool = gate();
      const stop = gate();
      const model =
        stall === "first stop"
          ? deferredModel(provider.waiting)
          : scriptedModel([{ calls: [{ name: "read_file", input: { path: "fixture.txt" } }] }])
              .model;
      const f = fixture(model, {
        cleanupMs: 15,
        cleanupRetryMs: 5,
        spec: { tools: ["read_file"] },
      });
      f.workspace.run = async () => {
        await tool.waiting;
        return { done: true };
      };
      let calls = 0;
      f.workspace.stopAll = async () => {
        calls++;
        f.workspace.order.push("stopAll");
        if ((stall === "first stop" && calls === 1) || (stall === "second stop" && calls === 2)) {
          await stop.waiting;
        }
        return { stopped: 0 };
      };
      await f.start();
      await vi.advanceTimersByTimeAsync(0);
      expect(model.doGenerateCalls).toHaveLength(1);
      if (stall !== "first stop") expect(f.workspace.calls).toHaveLength(1);

      const cancel = expect(f.workers.cancel(f.row.id, "Stop.")).rejects.toMatchObject({
        error: { code: "timeout", message: "Could not verify that Worker tools stopped." },
      });
      await vi.advanceTimersByTimeAsync(0);
      if (stall === "second stop") {
        tool.open();
        await vi.advanceTimersByTimeAsync(0);
      }
      const expectedStops = stall === "second stop" ? 2 : 1;
      expect(calls).toBe(expectedStops);
      await vi.advanceTimersByTimeAsync(14);
      expect(f.state()).not.toBe("canceled");
      await vi.advanceTimersByTimeAsync(1);
      await cancel;
      expect(f.state()).toBe("canceled");
      expect(f.rowNow()?.finalizedAt).toBeNull();
      expect(f.matching("session.finalize_failed")).toHaveLength(1);

      provider.open();
      tool.open();
      stop.open();
      await vi.advanceTimersByTimeAsync(0);
      const stopsWithinDeadline = stall === "tool tail" ? 3 : expectedStops;
      expect(f.workspace.order).toEqual(
        Array.from({ length: stopsWithinDeadline }, () => "stopAll"),
      );
      expect(f.rowNow()?.finalizedAt).toBeNull();
    },
  );

  it("makes concurrent cancellations await one finish and one terminal record", async () => {
    const modelGate = gate();
    const stopping = gate();
    const stopGate = gate();
    const model = deferredModel(modelGate.waiting);
    const f = fixture(model);
    const stop = f.workspace.stopAll.bind(f.workspace);
    f.workspace.stopAll = async () => {
      stopping.open();
      await stopGate.waiting;
      return stop();
    };

    await f.start();
    await vi.waitFor(() => expect(model.doGenerateCalls).toHaveLength(1));
    const first = f.workers.cancel(f.row.id, "First cancellation.");
    await stopping.waiting;
    const second = f.workers.cancel(f.row.id, "Second cancellation.");
    let done = false;
    const both = Promise.all([first, second]).then(() => {
      done = true;
    });
    await Promise.resolve();
    expect(done).toBe(false);
    expect(f.state()).not.toBe("canceled");
    stopGate.open();
    await both;
    modelGate.open();
    expect(f.state()).toBe("canceled");
    expect(f.workspace.order).toEqual(["stopAll", "finalize:canceled"]);
    const records = f.matching("session.canceled");
    expect(records).toHaveLength(1);
    expect(records[0]?.payload.reason).toBe("First cancellation.");
  });

  it("bounds terminal retries, records exhaustion, and keeps the original terminal outcome", async () => {
    vi.useFakeTimers();
    const waiting = gate();
    const model = deferredModel(waiting.waiting);
    const f = fixture(model, { terminalRetryMs: 10 });
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const append = f.engine.log.append.bind(f.engine.log);
    const failure = new Error("Terminal write failed.");
    let writes = 0;
    vi.spyOn(f.engine.log, "append").mockImplementation((event) => {
      if (event.type === "session.canceled" && ++writes <= 3) throw failure;
      return append(event);
    });
    await f.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(model.doGenerateCalls).toHaveLength(1);
    const cancellation = expect(f.workers.cancel(f.row.id, "Stop.")).rejects.toBe(failure);
    await vi.advanceTimersByTimeAsync(0);
    expect(writes).toBe(1);
    await vi.advanceTimersByTimeAsync(9);
    expect(writes).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(writes).toBe(2);
    await vi.advanceTimersByTimeAsync(10);
    await cancellation;
    await vi.advanceTimersByTimeAsync(100);
    expect(writes).toBe(3);
    expect(f.matching("session.terminal_record_failed").map(({ payload }) => payload)).toEqual([
      expect.objectContaining({ attempts: 3, outcome: "canceled" }),
    ]);
    expect(f.workspace.order).toEqual(["stopAll", "finalize:canceled"]);
    expect(f.state()).not.toBe("canceled");
    expect(f.matching("session.canceled")).toHaveLength(0);
    expect(f.rowNow()?.finalizedAt).toBeNull();

    await f.workers.cancel(f.row.id, "Do not replace the first reason.");
    expect(f.state()).toBe("canceled");
    expect(f.rowNow()?.finalizedAt).not.toBeNull();
    expect(f.workspace.order).toEqual(["stopAll", "finalize:canceled"]);
    expect(f.matching("session.canceled").map(({ payload }) => payload.reason)).toEqual(["Stop."]);
    await expect(f.workers.cancel(f.row.id, "Already recorded.")).rejects.toMatchObject({
      error: { code: "conflict" },
    });
    waiting.open();
  });

  it("automatically retries just the response transaction without a cancel request", async () => {
    vi.useFakeTimers();
    const f = fixture(scriptedModel([{ text: DONE }]).model, { terminalRetryMs: 10 });
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const append = f.engine.log.append.bind(f.engine.log);
    let writes = 0;
    vi.spyOn(f.engine.log, "append").mockImplementation((event) => {
      if (
        event.type === "activity.created" &&
        event.payload.type === "response" &&
        ++writes === 1
      ) {
        throw new Error("Lost response transaction.");
      }
      return append(event);
    });
    const board = f.engine.board;
    const attemptId = "fixture-delegation-attempt";
    const post = f.matching("comment.created").at(-1);
    if (!post || !f.row.directiveCommentId) throw new Error("Missing directive comment evidence.");
    const delivery = board.reserveBoardDispatch({
      postId: f.row.directiveCommentId,
      postEventId: post.id,
      sessionId: f.row.id,
      roleId: f.row.roleId,
      source: "delegate",
      recipe: { kind: "prompt", attemptId },
    });
    expect(board.claimBoardDispatch(delivery.id)).toBe(true);
    await f.workers.prompt(f.row.id, "First instruction.");
    await f.workers.prompt(f.row.id, "Delegated instruction.", { attemptId });
    expect(
      board.settleBoardDispatch(delivery.id, "sending", {
        status: "prompted",
        sessionId: f.row.id,
      }),
    ).toBe(true);
    const receipt = board.getBoardDispatch(delivery.id);
    await f.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(writes).toBe(1);
    expect(instructionRows(f)).toEqual([]);
    expect(f.rowNow()?.finalizedAt).toBeNull();
    expect(f.activities().some(({ type }) => type === "response")).toBe(false);
    await vi.advanceTimersByTimeAsync(9);
    expect(writes).toBe(1);
    expect(f.rowNow()?.finalizedAt).toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    expect(writes).toBe(2);
    expect(f.state()).toBe("complete");
    expect(board.getBoardDispatch(delivery.id)).toEqual(receipt);
    const rows = instructionRows(f);
    expectInstructionIds(rows, 2);
    expect(rows).toEqual([
      { id: expect.any(String), disposition: "processed" },
      { id: expect.any(String), attemptId, disposition: "processed" },
    ]);
    expect(f.matching("session.canceled")).toHaveLength(0);
    expect(f.workspace.order).toEqual(["stopAll", "finalize:done"]);
    expect(f.activities().filter(({ type }) => type === "response")).toHaveLength(1);
  });

  it("shares the automatic attempt with cancel and retains original verified Git metadata", async () => {
    vi.useFakeTimers();
    const result = {
      branch: WRITER_BRANCH,
      headSha: "f".repeat(40),
      filesChanged: ["checked.txt"],
      rejected: true,
    };
    const finalizer = vi.fn(async () => result);
    const f = fixture(scriptedModel([{ text: DONE }]).model, {
      finalizer: { finalize: finalizer },
      terminalRetryMs: 10,
    });
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const append = f.engine.log.append.bind(f.engine.log);
    let writes = 0;
    vi.spyOn(f.engine.log, "append").mockImplementation((event) => {
      if (
        event.type === "activity.created" &&
        event.payload.type === "response" &&
        ++writes === 1
      ) {
        throw new Error("Failed response transaction.");
      }
      return append(event);
    });
    await f.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(writes).toBe(1);
    result.filesChanged.splice(0, 1, "unexpected.txt");
    const joined = f.workers.cancel(f.row.id, "Retry recording.");
    await vi.advanceTimersByTimeAsync(10);
    await joined;
    expect(writes).toBe(2);
    expect(finalizer).toHaveBeenCalledTimes(1);
    expect(f.activities().at(-1)).toMatchObject({
      type: "response",
      body: {
        branch: WRITER_BRANCH,
        headSha: "f".repeat(40),
        filesChanged: ["checked.txt"],
        risks: ["At least one commit was rejected during checks."],
      },
    });
  });

  it("times out a finalizer without a concurrent finalizer or a late lease release", async () => {
    vi.useFakeTimers();
    const release = gate();
    const finalize = vi.fn<SessionFinalizer["finalize"]>(async () => {
      await release.waiting;
      return { branch: WRITER_BRANCH, headSha: "a".repeat(40), filesChanged: [] };
    });
    const f = fixture(scriptedModel([{ text: DONE }]).model, {
      finalizationMs: 15,
      finalizer: { finalize },
    });

    await f.start();
    await vi.advanceTimersByTimeAsync(14);
    expect(finalize).toHaveBeenCalledTimes(1);
    const control = finalize.mock.calls[0]?.[2];
    expect(control).toMatchObject({ deferRelease: true });
    expect(control?.signal?.aborted).toBe(false);
    expect(f.rowNow()?.finalizedAt).toBeNull();
    const cancel = expect(
      f.workers.cancel(f.row.id, "Try another finalizer."),
    ).rejects.toMatchObject({
      error: { code: "conflict" },
    });
    await vi.advanceTimersByTimeAsync(1);
    await cancel;
    expect(control?.signal?.aborted).toBe(true);
    expect(f.state()).toBe("error");
    expect(f.matching("session.finalize_failed").map(({ payload }) => payload.error)).toEqual([
      "The Worker finalizer did not finish in time.",
    ]);
    await expect(control?.repair?.("Late correction.")).rejects.toMatchObject({
      error: { code: "timeout" },
    });

    release.open();
    await vi.advanceTimersByTimeAsync(0);
    await expect(f.workers.cancel(f.row.id, "Retry after settlement.")).rejects.toMatchObject({
      error: { code: "conflict" },
    });
    expect(finalize).toHaveBeenCalledTimes(1);
    expect(f.rowNow()?.finalizedAt).toBeNull();
    expect(f.matching("session.finalized")).toHaveLength(0);
  });

  it("repeats stop for an unsettled tool and verifies one more stop after it settles", async () => {
    vi.useFakeTimers();
    const tool = gate();
    const f = fixture(
      scriptedModel([{ calls: [{ name: "read_file", input: { path: "fixture.txt" } }] }]).model,
      { cleanupMs: 20, cleanupRetryMs: 5, spec: { tools: ["read_file"] } },
    );
    f.workspace.run = () => tool.waiting;
    await f.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.workspace.calls).toHaveLength(1);

    const cancellation = f.workers.cancel(f.row.id, "Stop while the workspace call is active.");
    await vi.advanceTimersByTimeAsync(10);
    expect(f.workspace.order).toEqual(["stopAll", "stopAll", "stopAll"]);
    expect(f.rowNow()?.finalizedAt).toBeNull();
    tool.open();
    await vi.advanceTimersByTimeAsync(0);
    await cancellation;
    expect(f.workspace.order).toEqual([
      "stopAll",
      "stopAll",
      "stopAll",
      "stopAll",
      "finalize:canceled",
    ]);
    expect(f.rowNow()?.finalizedAt).not.toBeNull();
  });

  it("gives finalization corrections only the remaining time from the original session", async () => {
    const { model } = scriptedModel([{ text: DONE }]);
    const f = fixture(model, {
      spec: { limits: { ...testRole("worker").limits, maxRunMinutes: 1 } },
      finalizer: {
        finalize: async (_id, _outcome, control) => {
          f.clock.advance(60_000);
          const correct = control?.repair;
          if (correct === undefined) throw new Error("Worker correction was not available.");
          await expect(correct("Make the reviewed correction.")).rejects.toMatchObject({
            error: { code: "timeout", message: "The run exceeded 1 minutes." },
          });
          return { branch: WRITER_BRANCH, headSha: "e".repeat(40), filesChanged: ["checked.txt"] };
        },
      },
    });
    await f.start();
    await f.until("complete");
    expect(model.doGenerateCalls).toHaveLength(1);
    expect(f.matching("session.run_limit")).toHaveLength(1);
    expect(f.activities().at(-1)).toMatchObject({
      type: "response",
      body: { headSha: "e".repeat(40) },
    });
  });

  it("durably fences publication when correction fails and its live tool cannot be stopped", async () => {
    vi.useFakeTimers();
    const toolDone = gate();
    const { model } = scriptedModel([
      { text: DONE },
      { calls: [{ name: "git_status", input: {} }] },
    ]);
    let retainOnlyOnStop: boolean | undefined;
    const f = fixture(model, {
      spec: { tools: ["git_status"], limits: { ...testRole("worker").limits, maxRunMinutes: 1 } },
      finalizer: {
        finalize: async (id, outcome, control) => {
          f.engine.board.beginFinish(id, outcome);
          if (!control?.repair) throw new Error("Fixture expected a correction.");
          await control.repair("Make the reviewed correction.");
          throw new Error("A failed correction may not proceed.");
        },
      },
    });
    f.workspace.run = async () => {
      await toolDone.waiting;
      return { ok: true };
    };
    const stop = f.workspace.stopAll.bind(f.workspace);
    f.workspace.stopAll = async () => {
      if (f.workspace.calls.length > 0) {
        retainOnlyOnStop = f.engine.board.getFinish(f.row.id)?.retainOnly;
        throw new Error("Fixture cleanup failed.");
      }
      return stop();
    };
    await f.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.workspace.calls).toHaveLength(1);
    f.clock.advance(60_000);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(retainOnlyOnStop).toBe(true);
    expect(f.engine.board.getFinish(f.row.id)?.retainOnly).toBe(true);
    expect(f.rowNow()).toMatchObject({ state: "error", finalizedAt: null });
    expect(f.activities().at(-1)).toMatchObject({
      type: "error",
      body: "Could not verify that Worker correction tools stopped.",
    });
    toolDone.open();
    await vi.advanceTimersByTimeAsync(0);
  });

  it("still stops correction tools when recording the retain-only outcome fails", async () => {
    vi.useFakeTimers();
    const toolDone = gate();
    const model = scriptedModel([
      { text: DONE },
      { calls: [{ name: "git_status", input: {} }] },
    ]).model;
    const f = fixture(model, {
      spec: { tools: ["git_status"], limits: { ...testRole("worker").limits, maxRunMinutes: 1 } },
      finalizer: {
        finalize: async (_id, _outcome, control) => {
          if (!control?.repair) throw new Error("Fixture expected a correction.");
          await control.repair("Make the reviewed correction.");
          throw new Error("An unconfirmed correction must not be released.");
        },
      },
    });
    const update = f.engine.board.updateFinish.bind(f.engine.board);
    let recordFailure = false;
    vi.spyOn(f.engine.board, "updateFinish").mockImplementation((id, patch) => {
      if (recordFailure && patch.retainOnly === true) throw new Error("Fixture write failure.");
      update(id, patch);
    });
    f.workspace.run = () => toolDone.waiting.then(() => ({ ok: true }));
    const stop = f.workspace.stopAll.bind(f.workspace);
    let correctionStops = 0;
    f.workspace.stopAll = async () => {
      if (recordFailure) {
        correctionStops++;
        toolDone.open();
      }
      return stop();
    };
    await f.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.workspace.calls).toHaveLength(1);
    recordFailure = true;
    f.clock.advance(60_000);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(correctionStops).toBeGreaterThan(0);
    expect(f.engine.board.getFinish(f.row.id)?.retainOnly).toBe(true);
    expect(f.rowNow()).toMatchObject({ state: "error", finalizedAt: null });
  });

  it("records an error rather than a completion when finalization correction cleanup is unverified", async () => {
    const f = fixture(scriptedModel([{ text: DONE }]).model, {
      finalizer: {
        finalize: async () => {
          throw new RepairCleanupFailure();
        },
      },
    });
    await f.start();
    await f.until("error");
    expect(f.rowNow()?.finalizedAt).toBeNull();
    expect(f.activities().at(-1)).toMatchObject({
      type: "error",
      body: "Could not verify that Worker correction tools stopped.",
    });
  });

  it("reports prepare failures without calling the model and exposes a failing unconnected workspace", async () => {
    const { model } = scriptedModel([{ text: DONE }]);
    const f = fixture(model);
    f.workspace.prepareError = new Error("No checkout is available.");
    await f.start();
    await f.until("error");
    expect(model.doGenerateCalls).toHaveLength(0);
    expect(f.activities().at(-1)).toMatchObject({
      type: "error",
      body: "No checkout is available.",
    });
    expect(f.workspace.order).toEqual(["discard:checkout", "finalize:error"]);
    expect(f.workspace.preparedCheckout).toBe(false);
    const upstream = {
      error: { code: "upstream", message: "The Worker runner is not connected." },
    };
    await expect(
      unconnectedWorkspace.prepare(
        f.workspace.prepared[0] as WorkspacePrepare,
        new AbortController().signal,
      ),
    ).rejects.toMatchObject(upstream);
    await expect(unconnectedWorkspace.call(f.row.id, "git_status", {})).rejects.toMatchObject(
      upstream,
    );
    await expect(unconnectedWorkspace.stopAll(f.row.id)).rejects.toMatchObject(upstream);
  });
});

it("wakes a real built-in Worker question once and reads the bounded structured result by session", async () => {
  const question = "What color should it be?\nInclude the accent.";
  const { model } = scriptedModel([
    {
      text: JSON.stringify({
        status: "needs_input",
        summary: "One decision",
        questions: [question],
      }),
    },
  ]);
  const f = fixture(model, { role: "explore" });
  await f.start();
  await f.until("awaitingInput");
  await f.engine.idle();
  const events = f.matching("session.worker_question");
  expect(events.map(({ payload }) => payload)).toEqual([
    { sessionId: f.row.id, issueId: f.issue.id, reason: "worker_question" },
  ]);
  expect(f.engine.database.db.select().from(agentWake).all()).toMatchObject([
    { agentId: f.orchestrator.id, triggerId: events[0]?.id, attempts: 1, state: "done" },
  ]);
  const issue = f.engine.board.getIssue(f.issue.id);
  if (!issue?.threadId || !events[0]) throw new Error("Missing fixture scope.");
  const result = await f.engine.tools.run(
    {
      agent: { kind: "orchestrator", id: f.orchestrator.id },
      layer: "orchestrator",
      projectId: issue.projectId,
      threadId: issue.threadId,
      triggerEventId: events[0].id,
    },
    "board_query",
    { filter: { kind: "issue", issue: f.issue.id, sessionId: f.row.id } },
    "read_question",
  );
  expect(result).toEqual({
    ok: true,
    data: {
      status: "awaitingInput",
      summary: "One decision",
      questions: [question],
      trust: "external",
    },
  });
});

describe("read Worker send journal", () => {
  const reader = {
    journalReadWorkers: true,
    role: "explore" as const,
    spec: { writesBranch: false, tools: ["read_file"] as WorkerToolName[] },
  };
  const rows = (f: ReturnType<typeof fixture>) =>
    f.engine.database.sqlite
      .prepare(
        "SELECT request_key, attempt, outcome, usage_json, result_json FROM resume_model_attempt ORDER BY rowid",
      )
      .all() as {
      request_key: string;
      attempt: number;
      outcome: string | null;
      usage_json: string | null;
      result_json: string | null;
    }[];
  const mockTools = [
    { name: "read_file", input: { path: "src/a.ts" } },
    { name: "read_file", input: { path: "src/b.ts" } },
  ];

  it("verifies every durable checkpoint produced by the real SDK Worker loop", async () => {
    const directive = "Also inspect the follow-up file.";
    const tool = { name: "read_file", input: { path: "src/c.ts" } };
    for (const toolError of [false, true]) {
      const scripted = scriptedModel([
        { calls: mockTools },
        { calls: [tool] },
        { text: DONE },
      ]).model;
      const requested = gate();
      const release = gate();
      const signature = Buffer.concat(
        Array.from({ length: 9 }, (_, index) =>
          createHash("sha512").update(`SDK reasoning ${index}`).digest(),
        ),
      ).toString("base64");
      const model = new MockLanguageModelV4({
        provider: "anthropic.messages",
        doGenerate: async (opts) => {
          const result = await scripted.doGenerate(opts);
          if (scripted.doGenerateCalls.length !== 1) return result;
          requested.open();
          await release.waiting;
          return {
            ...result,
            content: [
              { type: "text", text: "I will compare both files." },
              { type: "text", text: "" },
              {
                type: "reasoning",
                text: "Compare the fixtures.",
                providerMetadata: { anthropic: { signature } },
              },
              ...result.content.map((part) =>
                part.type === "tool-call" ? { ...part, providerExecuted: false } : part,
              ),
            ],
          };
        },
      });
      const f = fixture(model, reader);
      f.workspace.run = (_name, input) => {
        const { path } = input as { path: string };
        if (path === "src/a.ts") return "string fixture";
        if (path === "src/c.ts" && toolError)
          throw new ToolFailure("upstream", "Fixture read failed.");
        return { path, contents: "object fixture" };
      };
      await f.start();
      await requested.waiting;
      try {
        await f.workers.prompt(f.row.id, directive);
      } finally {
        release.open();
      }
      await f.until("complete");
      expect(model.doGenerateCalls).toHaveLength(3);
      expect(f.workspace.calls).toHaveLength(3);

      const db = f.engine.database.sqlite;
      const store = new ResumeStore(db, exactCredentialMask(""));
      const checkpoints = db
        .prepare(`SELECT project_id AS projectId, session_id AS sessionId,
        generation, request_key AS requestKey, attempt, checkpoint, settings_fingerprint AS settingsFingerprint
        FROM resume_model_boundary WHERE session_id=? ORDER BY checkpoint, attempt`)
        .all(f.row.id) as (Parameters<ResumeStore["verifyReentryConversation"]>[0] & {
        checkpoint: number;
        settingsFingerprint: string;
      })[];
      expect(checkpoints.map(({ checkpoint }) => checkpoint)).toEqual([1, 2, 3]);
      const verdicts = checkpoints.map((key, i) => {
        const replay = store.verifyReplay(key, key.attempt, {
          provider: model.provider,
          model: model.modelId,
          settingsFingerprint: key.settingsFingerprint,
        });
        if (replay.kind !== "verified") throw new Error(`Unverified SDK input: ${replay.kind}`);
        const { prompt } = replay.input as { prompt: unknown };
        expect(prompt).toEqual(model.doGenerateCalls[i]?.prompt);
        if (i === 1) {
          expect(prompt).toEqual(
            expect.arrayContaining([
              expect.objectContaining({
                role: "assistant",
                content: expect.arrayContaining([
                  { type: "text", text: "I will compare both files." },
                  expect.objectContaining({
                    type: "reasoning",
                    providerOptions: { anthropic: { signature } },
                  }),
                ]),
              }),
              expect.objectContaining({
                role: "tool",
                content: [
                  expect.objectContaining({ output: { type: "text", value: "string fixture" } }),
                  expect.objectContaining({
                    output: {
                      type: "json",
                      value: { path: "src/b.ts", contents: "object fixture" },
                    },
                  }),
                ],
              }),
              expect.objectContaining({
                role: "user",
                content: expect.arrayContaining([
                  expect.objectContaining({
                    type: "text",
                    text: expect.stringContaining(directive),
                  }),
                ]),
              }),
            ]),
          );
          expect(JSON.stringify(prompt)).not.toContain('"text":""');
        }
        return store.verifyReentryConversation(key, prompt);
      });
      expect({ toolError, verdicts }).toEqual({ toolError, verdicts: [true, true, !toolError] });
    }
  }, 15_000);

  it.each([false, true])(
    "leaves the existing path unchanged without a journaled read (%s)",
    async (writesBranch) => {
      const model = scriptedModel([{ text: DONE }]).model;
      const f = fixture(model, {
        journalReadWorkers: writesBranch,
        role: writesBranch ? "worker" : "explore",
        spec: { writesBranch },
      });
      await f.start();
      await f.until("complete");
      expect(model.doGenerateCalls).toHaveLength(1);
      expect(rows(f)).toEqual([]);
      expect(
        f.matching("model.turn").filter((turn) => turn.payload.role === f.request.role),
      ).toHaveLength(1);
    },
  );

  it.each(["oversize", "store error", "secret"])(
    "does not send an unavailable input (%s)",
    async (kind) => {
      const sentinel = "private credential fixture";
      const model = scriptedModel([{ text: DONE }]).model;
      const f = fixture(model, { ...reader, maskCredential: exactCredentialMask(sentinel) });
      if (kind === "store error") {
        vi.spyOn(ResumeStore.prototype, "recordIntent").mockImplementationOnce(() => {
          throw new Error("fixture");
        });
        await f.start();
        await f.until("error");
      } else {
        await expect(
          f.engine.connector.run({
            role: f.request.role,
            model: f.request.model,
            effort: null,
            system: "",
            prompt: kind === "secret" ? sentinel : "x".repeat(RESUME_MAX_BYTES + 1),
            tools: {},
            maxSteps: 1,
            readWorkerSessionId: f.row.id,
            record: () => {},
          }),
        ).rejects.toThrow();
      }
      expect(model.doGenerateCalls).toHaveLength(0);
      expect(rows(f)).toEqual([]);
      expect(
        f.engine.database.sqlite.prepare("SELECT * FROM resume_request_snapshot").all(),
      ).toEqual([]);
    },
  );

  it("pins normalized routing and SDK versions without retaining a credential", () => {
    const route = (baseURL: string, secret: string) =>
      modelCatalog(
        {
          candidate: ModelConfig.parse({
            adapter: "anthropic",
            modelId: "claude-sonnet-4-6",
            baseURL,
          }),
        },
        { env: { ANTHROPIC_API_KEY: secret } },
      ).candidate?.resumeRouteFingerprint;
    const pinned = route("https://api.anthropic.com/v1", "synthetic first credential");
    expect(pinned).toMatch(/^[0-9a-f]{64}$/);
    expect(route("https://api.anthropic.com/v1/", "synthetic second credential")).toBe(pinned);
    expect(route("https://api.anthropic.com/another", "synthetic first credential")).not.toBe(
      pinned,
    );
    if (!pinned) throw new Error("Missing test route fingerprint.");
    expect(readJournalSettingsFingerprint(pinned, { "User-Agent": "ai/7.0.1" })).not.toBe(
      readJournalSettingsFingerprint(pinned, { "User-Agent": "ai/7.0.2" }),
    );
    expect(() =>
      readJournalSettingsFingerprint(pinned, { "x-provider-override": "fixture" }),
    ).toThrow(/journal blocked/);
  });

  it("does not publish an unlinked replacement when usage linking fails", async () => {
    const model = scriptedModel([{ text: DONE }]).model;
    const f = fixture(model, reader);
    const db = f.engine.database.sqlite;
    db.exec(`CREATE TRIGGER fixture_no_usage BEFORE INSERT ON resume_attempt_usage
      BEGIN SELECT RAISE(ABORT, 'fixture usage link refused'); END;`);
    await f.start();
    await f.until("error");
    expect(model.doGenerateCalls).toHaveLength(1);
    expect(rows(f)).toMatchObject([{ outcome: "completed" }]);
    expect(
      f.matching("model.turn").filter(({ payload }) => payload.role === f.request.role),
    ).toEqual([]);
    expect(db.prepare("SELECT * FROM resume_attempt_usage").all()).toEqual([]);
  });

  it("rolls back snapshot, intent and attempt if the owned checkpoint link cannot commit", async () => {
    const model = scriptedModel([{ text: DONE }]).model;
    const f = fixture(model, reader);
    const db = f.engine.database.sqlite;
    db.exec(`CREATE TRIGGER fixture_no_boundary BEFORE INSERT ON resume_model_boundary
      BEGIN SELECT RAISE(ABORT, 'fixture boundary admission failed'); END;`);
    await f.start();
    await f.until("error");
    expect(model.doGenerateCalls).toHaveLength(0);
    for (const table of [
      "resume_generation",
      "resume_request_snapshot",
      "resume_model_request",
      "resume_model_attempt",
      "resume_model_boundary",
      "resume_attempt_usage",
    ]) {
      expect(db.prepare(`SELECT * FROM ${table}`).all()).toEqual([]);
    }
    const turn = f.matching("model.turn").find(({ payload }) => payload.role === f.request.role);
    expect(turn?.payload).toMatchObject({ costUsd: 0, inputTokens: 0, outputTokens: 0 });
  });

  it("links one existing usage event to a failed send with unknown tokens and cost", async () => {
    const model = new MockLanguageModelV4({
      doGenerate: async () => {
        throw new Error("synthetic transport settlement unknown");
      },
    });
    const f = fixture(model, reader);
    await f.start();
    await f.until("error");
    expect(model.doGenerateCalls).toHaveLength(1);
    const db = f.engine.database.sqlite;
    const usage = db
      .prepare(`SELECT a.outcome, a.usage_json, e.payload
      FROM resume_attempt_usage u JOIN resume_model_attempt a
      USING (project_id, session_id, generation, request_key, attempt)
      JOIN event e ON e.seq = u.event_seq`)
      .all() as { outcome: string; usage_json: string | null; payload: string }[];
    expect(usage).toHaveLength(1);
    expect(usage[0]).toMatchObject({ outcome: "unknown", usage_json: null });
    const payload = JSON.parse(usage[0]?.payload ?? "null");
    for (const counter of ["inputTokens", "outputTokens", "costUsd"])
      expect(payload[counter]).toBeUndefined();
  });

  it("rejects a non-server session identifier before a provider call", async () => {
    const model = scriptedModel([{ text: DONE }]).model;
    const f = fixture(model, reader);
    const sentinel = "private fixture offered as an id";
    await expect(
      f.engine.connector.run({
        role: f.request.role,
        model: f.request.model,
        effort: null,
        system: "",
        prompt: "test",
        tools: {},
        maxSteps: 1,
        readWorkerSessionId: sentinel,
        record: () => {},
      }),
    ).rejects.toThrow();
    expect(model.doGenerateCalls).toHaveLength(0);
    expect(rows(f)).toEqual([]);
    expect(f.engine.database.sqlite.prepare("SELECT * FROM resume_generation").all()).toEqual([]);
  });

  it("does not link a rejected retry error turn to an earlier transport attempt", async () => {
    const model = new MockLanguageModelV4({
      doGenerate: async () => {
        throw new APICallError({
          message: "synthetic retryable transport failure",
          url: "https://example.invalid",
          requestBodyValues: {},
          isRetryable: true,
        });
      },
    });
    const f = fixture(model, { ...reader, firstActivityMs: 9_000 });
    const reserve = ResumeStore.prototype.startJournalAttempt;
    const starts = vi
      .spyOn(ResumeStore.prototype, "startJournalAttempt")
      .mockImplementation(function (this: ResumeStore, ...args) {
        if (args[3] > 1) throw new Error("synthetic admission refusal");
        return reserve.apply(this, args);
      });
    await f.start();
    await vi.waitFor(() => expect(f.state()).toBe("error"), { timeout: 8_000 });
    expect(starts.mock.calls.map((args) => args[3])).toEqual([1, 2]);
    expect(model.doGenerateCalls).toHaveLength(1);
    expect(rows(f)).toMatchObject([{ attempt: 1, outcome: "unknown", usage_json: null }]);
    expect(
      f.matching("model.turn").filter(({ payload }) => payload.role === f.request.role),
    ).toHaveLength(1);
    expect(f.engine.database.sqlite.prepare("SELECT * FROM resume_attempt_usage").all()).toEqual(
      [],
    );
  }, 10_000);

  it("commits ordered tool slots and only completed usage across SDK retry", async () => {
    const scripted = scriptedModel([{ calls: mockTools }, { text: DONE }]).model;
    let calls = 0;
    const model = new MockLanguageModelV4({
      provider: "test",
      modelId: "retry",
      doGenerate: async (opts) => {
        if (++calls === 1)
          throw new APICallError({
            message: "synthetic connection failure",
            url: "https://example.invalid",
            requestBodyValues: {},
            isRetryable: true,
          });
        const result = await scripted.doGenerate(opts);
        return { ...result, response: { id: "safe-provider-id" } };
      },
    });
    const f = fixture(model, { ...reader, firstActivityMs: 9_000 });
    const beforeTools: ReturnType<typeof rows>[] = [];
    f.workspace.run = () => {
      beforeTools.push(rows(f));
      return { ok: true };
    };
    await f.start();
    await vi.waitFor(() => expect(f.state()).toBe("complete"), { timeout: 8_000 });
    expect(model.doGenerateCalls).toHaveLength(3);
    expect(f.workspace.calls).toHaveLength(2);
    expect(beforeTools).toHaveLength(2);
    for (const saved of beforeTools) {
      expect(saved).toMatchObject([
        { attempt: 1, outcome: "unknown", usage_json: null },
        { attempt: 2, outcome: "completed" },
      ]);
      expect(saved[0]?.request_key).toBe(saved[1]?.request_key);
      expect(JSON.parse(saved[1]?.result_json ?? "null")).toMatchObject({
        providerId: "safe-provider-id",
        content: mockTools.map((tool, slot) => ({ toolName: tool.name, input: tool.input, slot })),
      });
    }
    expect(rows(f).filter((row) => row.usage_json !== null)).toHaveLength(2);
    const db = f.engine.database.sqlite;
    expect(
      db
        .prepare(`SELECT b.owner_generation, b.checkpoint, b.attempt, a.outcome
      FROM resume_model_boundary b JOIN resume_model_attempt a
      USING (project_id, session_id, generation, request_key, attempt)
      ORDER BY b.checkpoint, b.attempt`)
        .all(),
    ).toEqual([
      { owner_generation: 1, checkpoint: 1, attempt: 1, outcome: "unknown" },
      { owner_generation: 1, checkpoint: 1, attempt: 2, outcome: "completed" },
      { owner_generation: 1, checkpoint: 2, attempt: 1, outcome: "completed" },
    ]);
    expect(
      db.prepare("SELECT attempt FROM resume_attempt_usage ORDER BY event_seq").pluck().all(),
    ).toEqual([2, 1]);

    expect(
      f.matching("model.turn").filter((turn) => turn.payload.role === f.request.role),
    ).toHaveLength(2);
  }, 11_000);

  it.each([
    "signed",
    "redacted reasoning",
    "redacted credential",
    "unsupported option",
    "extra signature fields",
    "unsupported provider",
    "invalid type",
    "oversize",
    "raw credential",
    "encoded credential",
  ])("preserves only bounded safe Anthropic reasoning signatures (%s)", async (kind) => {
    const secret = "private signature test credential";
    const fixtureSignature = Buffer.concat(
      Array.from({ length: 9 }, (_, index) =>
        createHash("sha512").update(`reasoning fixture ${index}`).digest(),
      ),
    ).toString("base64");
    const signature =
      kind === "invalid type"
        ? 5
        : kind === "oversize"
          ? "ABCD".repeat(8193)
          : kind === "raw credential"
            ? secret
            : kind === "encoded credential" || kind === "redacted credential"
              ? Buffer.from(secret).toString("base64")
              : fixtureSignature;
    const providerMetadata = {
      anthropic: {
        [kind.startsWith("redacted") ? "redactedData" : "signature"]: signature,
        ...(kind === "extra signature fields" ? { other: true } : {}),
      },
    };
    const scripted = scriptedModel([{ calls: mockTools.slice(0, 1) }, { text: DONE }]).model;
    const model = new MockLanguageModelV4({
      provider: kind === "unsupported provider" ? "compatible.messages" : "anthropic.messages",
      doGenerate: async (opts) => {
        const result = await scripted.doGenerate(opts);
        if (opts.prompt.some((message) => message.role === "tool")) return result;
        return {
          ...result,
          content: [
            {
              type: "reasoning",
              text: kind.startsWith("redacted") ? "" : "Check the named file.",
              providerMetadata,
            },
            ...(kind === "unsupported option"
              ? [
                  {
                    type: "text" as const,
                    text: "Extra option.",
                    providerMetadata: { anthropic: { unknown: true } },
                  },
                ]
              : []),
            ...result.content,
          ],
        };
      },
    });
    const f = fixture(model, { ...reader, maskCredential: exactCredentialMask(secret) });
    await f.start();
    const accepted = kind === "signed" || kind === "redacted reasoning";
    await f.until(accepted ? "complete" : "error");
    const snapshots = f.engine.database.sqlite
      .prepare(
        "SELECT input_json FROM resume_request_snapshot WHERE snapshot_id NOT LIKE 'read-reentry-v1:%' ORDER BY rowid",
      )
      .all() as { input_json: string }[];
    expect(model.doGenerateCalls).toHaveLength(accepted ? 2 : 1);
    if (accepted) {
      expect(model.doGenerateCalls[1]?.prompt).toEqual(
        JSON.parse(snapshots[1]?.input_json ?? "null").prompt,
      );
      expect(JSON.parse(rows(f)[0]?.result_json ?? "null")).toMatchObject({
        content: [{ type: "reasoning", providerMetadata }, { type: "tool-call" }],
      });
      expect(snapshots[1]?.input_json).toContain(fixtureSignature);
      expect(f.workspace.calls).toHaveLength(1);
    } else {
      expect(snapshots).toHaveLength(1);
      expect(JSON.parse(rows(f)[0]?.result_json ?? "null")).toEqual({
        disposition: "completed_result_rejected",
      });
      expect(f.workspace.calls).toHaveLength(0);
    }
  });

  it.each(["", " \t\n", "{invalid"])(
    "journals only blank tool arguments as an empty object (%j)",
    async (input) => {
      const scripted = scriptedModel([
        { calls: [{ name: "git_status", input: {} }] },
        { text: DONE },
      ]).model;
      const model = new MockLanguageModelV4({
        doGenerate: async (opts) => {
          const result = await scripted.doGenerate(opts);
          return {
            ...result,
            content: result.content.map((part) =>
              part.type === "tool-call" ? { ...part, input } : part,
            ),
          };
        },
      });
      const f = fixture(model, { ...reader, spec: { writesBranch: false, tools: ["git_status"] } });
      const blank = input.trim() === "";
      await f.start();
      await f.until(blank ? "complete" : "error");
      expect(model.doGenerateCalls).toHaveLength(blank ? 2 : 1);
      expect(f.workspace.calls.map(({ tool, input }) => ({ tool, input }))).toEqual(
        blank ? [{ tool: "git_status", input: {} }] : [],
      );
      expect(JSON.parse(rows(f)[0]?.result_json ?? "null")).toMatchObject(
        blank
          ? { content: [{ toolName: "git_status", input: {}, slot: 0 }] }
          : { disposition: "completed_result_rejected" },
      );
    },
  );

  it("ends the refused Worker with one origin wake and no replay, extra step or resumed prompts", async () => {
    const entered = gate();
    const release = gate();
    const scripted = scriptedModel([{ calls: mockTools.slice(0, 1) }, { text: DONE }]).model;
    let call = 0;
    const model = new MockLanguageModelV4({
      doGenerate: async (opts) => {
        if (++call === 1) {
          entered.open();
          await release.waiting;
        }
        return scripted.doGenerate(opts);
      },
    });
    const f = fixture(model, {
      ...reader,
      spec: { ...reader.spec, limits: { ...testRole("explore").limits, maxSteps: 2 } },
      maskCredential: exactCredentialMask("dummy configured credential"),
    });
    const original = ResumeStore.prototype.recordIntent;
    let writes = 0;
    vi.spyOn(ResumeStore.prototype, "recordIntent").mockImplementation(function (
      this: ResumeStore,
      ...args
    ) {
      if (++writes === 2) throw new Error("synthetic storage refusal");
      return original.apply(this, args);
    });
    const first = "Check the first queued item.";
    const second = "Then check the second queued item.";
    const next = "Continue after the store is ready.";
    await f.start();
    await entered.waiting;
    await f.workers.prompt(f.row.id, first);
    await f.workers.prompt(f.row.id, second);
    release.open();
    await f.until("error");
    await expect(f.workers.prompt(f.row.id, next)).rejects.toBeInstanceOf(WorkerPromptRejected);
    expect(model.doGenerateCalls).toHaveLength(1);
    const outcomes = instructionRows(f);
    expectInstructionIds(outcomes, 2);
    expect(outcomes.map(({ disposition }) => disposition)).toEqual(["not_sent", "not_sent"]);
    expect(JSON.stringify(outcomes)).not.toContain(first);
    expect(JSON.stringify(outcomes)).not.toContain(second);
    expect(rows(f)).toHaveLength(1);
    const wakes = f.matching(WORKER_FAILED);
    expect(wakes).toHaveLength(1);
    expect(f.engine.database.db.select().from(agentWake).all()).toContainEqual(
      expect.objectContaining({ agentId: f.orchestrator.id, triggerId: wakes[0]?.id }),
    );
    expect(wakes[0]?.payload).toMatchObject({ reason: "worker_failed", journalUnsent: 2 });
    expect(JSON.stringify(wakes)).not.toContain(first);
    expect(JSON.stringify(wakes)).not.toContain(second);
    const trigger = f.engine.log.get(wakes[0]?.id ?? "");
    const thread = f.engine.board.getThread(f.issue.threadId ?? "");
    if (!thread || !trigger) throw new Error("Missing Worker wake fixture.");
    const input = orchestratorInput(f.engine, thread, f.orchestrator.id, trigger, new AliasTable());
    expect(input.prompt).toContain(
      '"disposition":"journal_refused_before_send","unsentInstructions":2',
    );
    expect(f.activities().filter(({ type }) => type === "error")).toMatchObject([
      {
        body: "The read Worker model journal refused the step before sending. Unsent queued instructions: 2.",
      },
    ]);
    expect(f.workspace.calls).toHaveLength(1);
  });

  it("records not_sent for steering admitted during a retry after the snapshot", async () => {
    const gateRetry = gate();
    const model = scriptedModel([{ text: DONE }]).model;
    const f = fixture(model, reader);
    await f.workers.prompt(f.row.id, "First queued fixture task.", { fingerprint: "a".repeat(64) });
    const list = f.engine.log.list.bind(f.engine.log);
    let failed = false;
    vi.spyOn(f.engine.log, "list").mockImplementation((query) => {
      if (
        !failed &&
        query?.issueId === f.issue.id &&
        query.types?.includes("session.failure_clear")
      ) {
        failed = true;
        gateRetry.open();
        throw new Error("Synthetic transient gate lookup failure.");
      }
      return list(query);
    });
    vi.spyOn(ResumeStore.prototype, "recordIntent").mockImplementationOnce(() => {
      throw new Error("Synthetic intent persistence failure.");
    });
    await f.start();
    await gateRetry.waiting;
    await f.workers.prompt(f.row.id, "Arrived during the gate retry.");
    await f.until("error");
    expect(model.doGenerateCalls).toEqual([]);
    const outcomes = instructionRows(f);
    expectInstructionIds(outcomes, 2);
    expect(outcomes.map(({ disposition }) => disposition)).toEqual(["not_sent", "not_sent"]);
    expect(f.matching(WORKER_FAILED)).toMatchObject([{ payload: { journalUnsent: 2 } }]);
  });

  it.each([false, true])("leaves unsupported adapters unchanged with flag=%s", async (enabled) => {
    const model = scriptedModel([{ text: DONE }]).model;
    const f = fixture(model, {
      ...reader,
      journalReadWorkers: enabled,
      unsupportedJournalAdapter: true,
    });
    await f.start();
    await f.until("complete");
    expect(model.doGenerateCalls).toHaveLength(1);
    expect(rows(f)).toEqual([]);
  });

  it.each(["intent refusal", "deadline after start"] as const)(
    "records zero usage and the same unsent wake (%s)",
    async (kind) => {
      const model = scriptedModel([{ text: DONE }]).model;
      const f = fixture(model, reader);
      if (kind === "intent refusal") {
        vi.spyOn(ResumeStore.prototype, "recordIntent").mockImplementationOnce(() => {
          throw new Error("fixture write failed");
        });
      } else {
        const original = ResumeStore.prototype.startAttempt;
        vi.spyOn(ResumeStore.prototype, "startAttempt").mockImplementationOnce(function (
          this: ResumeStore,
          ...args
        ) {
          const started = original.apply(this, args);
          f.clock.advance(31 * 60_000);
          return started;
        });
      }
      await f.workers.prompt(f.row.id, "First queued fixture task.");
      await f.workers.prompt(f.row.id, "Second queued fixture task.");
      await f.start();
      await f.until("error");
      expect(model.doGenerateCalls).toHaveLength(0);
      expect(f.workspace.calls).toEqual([]);
      expect(rows(f)).toMatchObject(
        kind === "intent refusal"
          ? []
          : [
              {
                outcome: "failed",
                usage_json: null,
                result_json: '{"disposition":"not_sent_deadline_or_abort"}',
              },
            ],
      );
      expect(f.matching(WORKER_FAILED)).toMatchObject([
        { payload: { reason: "worker_failed", journalUnsent: 2 } },
      ]);
      const turns = f.matching("model.turn").filter(({ payload }) => payload.role === "explore");
      expect(turns).toMatchObject([
        {
          payload: {
            inputTokens: 0,
            outputTokens: 0,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            costUsd: 0,
          },
        },
      ]);
      const spec = testRole("explore");
      const budget = roleBudgetStatus(
        f.engine.database.db,
        f.project.id,
        {
          ...spec,
          limits: {
            ...spec.limits,
            budget: { unit: "tokens", resetCron: "0 0 * * *", allowance: 100 },
          },
        },
        f.clock.now(),
      );
      expect(budget).toMatchObject({ used: 0, unknownCalls: 0, remaining: 100 });
    },
  );

  it("keeps proved unsent when the Worker deadline abort races the journal preflight", async () => {
    vi.useFakeTimers();
    const runMinutes = 1;
    const model = scriptedModel([{ text: DONE }]).model;
    const f = fixture(model, {
      ...reader,
      spec: {
        ...reader.spec,
        limits: { ...testRole("explore").limits, maxRunMinutes: runMinutes },
      },
    });
    const setTimeout = globalThis.setTimeout;
    let expire: (() => void) | undefined;
    vi.spyOn(globalThis, "setTimeout").mockImplementation((callback, delay, ...args) => {
      if (delay === 60_000) expire = () => callback(...args);
      return setTimeout(callback, delay, ...args);
    });
    const original = ResumeStore.prototype.startAttempt;
    vi.spyOn(ResumeStore.prototype, "startAttempt").mockImplementationOnce(function (
      this: ResumeStore,
      ...args
    ) {
      const started = original.apply(this, args);
      f.clock.advance(60_000);
      if (!expire) throw new Error("Missing Worker deadline");
      expire();
      return started;
    });
    await f.workers.prompt(f.row.id, "Check the first fixture.");
    await f.workers.prompt(f.row.id, "Check the second fixture.");
    await f.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.state()).toBe("error");
    expect(f.matching("session.run_limit")).toHaveLength(1);
    expect(model.doGenerateCalls).toHaveLength(0);
    expect(rows(f)).toMatchObject([
      { result_json: '{"disposition":"not_sent_deadline_or_abort"}' },
    ]);
    const outcomes = instructionRows(f);
    expectInstructionIds(outcomes, 2);
    expect(outcomes.map(({ disposition }) => disposition)).toEqual(["not_sent", "not_sent"]);
    expect(f.matching(WORKER_FAILED)).toMatchObject([{ payload: { journalUnsent: 2 } }]);
  });

  it.each([true, false])(
    "distinguishes masked tool arguments from storage failure (%s)",
    async (redacted) => {
      const fixtureSecret = "synthetic masking sentinel";
      const model = scriptedModel([
        {
          calls: [{ name: "read_file", input: { path: redacted ? fixtureSecret : "sample.txt" } }],
        },
      ]).model;
      const f = fixture(model, {
        ...reader,
        spec: { ...reader.spec, tools: ["read_file"] },
        maskCredential: exactCredentialMask(fixtureSecret),
      });
      if (!redacted) {
        vi.spyOn(ResumeStore.prototype, "finishAttempt").mockImplementationOnce(() => {
          throw new Error("Synthetic result storage failure.");
        });
      }
      await f.workers.prompt(f.row.id, "Check the fixture.");
      await f.start();
      await f.until("error");
      expect(model.doGenerateCalls).toHaveLength(1);
      expect(f.workspace.calls).toEqual([]);
      const outcomes = instructionRows(f);
      expectInstructionIds(outcomes, redacted ? 1 : 0);
      if (redacted) expect(outcomes[0]).toMatchObject({ disposition: "submitted_result_blocked" });
      expect(JSON.stringify(rows(f))).not.toContain(fixtureSecret);
    },
  );

  it.each([true, false])(
    "preserves only proven journal redaction if error-turn recording fails (%s)",
    async (redacted) => {
      const sentinel = "synthetic masking sentinel";
      const f = fixture(scriptedModel([{ text: redacted ? sentinel : DONE }]).model, {
        ...reader,
        maskCredential: exactCredentialMask(sentinel),
      });
      if (!redacted) {
        vi.spyOn(ResumeStore.prototype, "finishAttempt").mockImplementationOnce(() => {
          throw new Error("Synthetic safe result storage failure.");
        });
      }
      const append = f.engine.log.appendModelTurn.bind(f.engine.log);
      const failedTurns = vi.fn();
      vi.spyOn(f.engine.log, "appendModelTurn").mockImplementation((...args) => {
        if (args[0].payload.role === "explore" && "error" in args[0].payload) {
          failedTurns();
          throw new Error("Synthetic error-turn storage failure.");
        }
        return append(...args);
      });
      await f.workers.prompt(f.row.id, "Check the fixture.");
      await f.start();
      await f.until("error");
      expect(failedTurns).toHaveBeenCalledOnce();
      expect(instructionRows(f).map(({ disposition }) => disposition)).toEqual(
        redacted ? ["submitted_result_blocked"] : [],
      );
    },
  );

  it("does not backfill accepted steering when its original runtime never commits a terminal", async () => {
    const needsInput = JSON.stringify({
      status: "needs_input",
      summary: "Need a choice.",
      questions: ["Which option?"],
    });
    const model = scriptedModel([{ text: needsInput }, { text: DONE }]).model;
    const f = fixture(model, reader);
    await f.workers.prompt(f.row.id, "Ask before proceeding.");
    await f.start();
    await f.until("awaitingInput");
    expect(f.activities()).toContainEqual(expect.objectContaining({ type: "elicitation" }));
    const replacement = new ReadOwnership(f.engine.database.sqlite, "replacement", Date.now);
    replacement.recover();
    await expect(f.workers.cancel(f.row.id, "Cannot finish from old generation.")).rejects.toThrow(
      /no longer owns/,
    );
    expect(model.doGenerateCalls).toHaveLength(1);
    expect(instructionRows(f)).toEqual([]);
    expect(f.state()).toBe("awaitingInput");
    expect(f.matching("session.canceled")).toEqual([]);
  });

  function beforeOwnershipRead(observe: (cleanup: boolean | undefined) => void) {
    const claim = ReadOwnership.prototype.claim;
    vi.spyOn(ReadOwnership.prototype, "claim").mockImplementation(function (
      this: ReadOwnership,
      key,
    ) {
      const owner = claim.call(this, key);
      if (owner === undefined) return;
      return {
        ...owner,
        assert: (cleanup) => {
          observe(cleanup);
          owner.assert(cleanup);
        },
      };
    });
  }

  it("rejects a cancel joining a successful read during stopAll", async () => {
    const entered = gate();
    const release = gate();
    const f = fixture(scriptedModel([{ text: DONE }]).model, reader);
    vi.spyOn(f.workspace, "stopAll").mockImplementation(async () => {
      entered.open();
      await release.waiting;
      return { stopped: 1 };
    });
    await f.start();
    await entered.waiting;
    const canceled = expect(f.workers.cancel(f.row.id, "Too late.")).rejects.toMatchObject({
      error: { code: "conflict" },
    });
    release.open();
    await canceled;
    expect(f.state()).toBe("complete");
    expect(f.matching("session.canceled")).toEqual([]);
  });

  it("preserves the original preparation error across a transient ownership recheck", async () => {
    const f = fixture(scriptedModel([]).model, reader);
    let fail = false;
    const readFailed = vi.fn();
    beforeOwnershipRead(() => {
      if (!fail) return;
      fail = false;
      readFailed();
      throw new Error("Synthetic ownership read failure.");
    });
    vi.spyOn(f.workspace, "prepare").mockImplementation(async () => {
      fail = true;
      throw new Error("Original preparation failure.");
    });
    await f.start();
    await f.until("error");
    expect(readFailed).toHaveBeenCalledOnce();
    expect(f.workspace.order).toEqual(["discard:pending"]);
    expect(f.activities()).toContainEqual(
      expect.objectContaining({ type: "error", body: "Original preparation failure." }),
    );
  });

  it("rejects a cancel waiting on an aborted model when ownership is lost", async () => {
    const entered = gate();
    const release = gate();
    const model = new MockLanguageModelV4({
      doGenerate: async () => {
        entered.open();
        await release.waiting;
        throw new Error("Synthetic interrupted model.");
      },
    });
    const f = fixture(model, reader);
    await f.start();
    await entered.waiting;
    const canceled = expect(
      f.workers.cancel(f.row.id, "User cancellation."),
    ).rejects.toBeInstanceOf(ReadOwnershipLost);
    new ReadOwnership(f.engine.database.sqlite, "replacement", Date.now).recover();
    release.open();
    await canceled;
    expect(f.state()).not.toBe("canceled");
    expect(f.workspace.order).toEqual([]);
    expect(f.matching("session.canceled")).toEqual([]);
    await expect(
      f.workers.prompt(f.row.id, "Admission probe.", { requireRuntime: true }),
    ).rejects.toBeInstanceOf(WorkerPromptRejected);
  });

  it.each([false, true])(
    "fences or retries the ownership read before stopAll (lost=%s)",
    async (lost) => {
      const f = fixture(
        scriptedModel([
          {
            text: JSON.stringify({
              status: "needs_input",
              summary: "Need a choice.",
              questions: ["Which option?"],
            }),
          },
        ]).model,
        { ...reader, cleanupRetryMs: 1 },
      );
      const failedRead = gate();
      const readFailed = vi.fn(() => failedRead.open());
      let remaining = 0;
      let readsAfterLoss = 0;
      beforeOwnershipRead(() => {
        if (lost && readFailed.mock.calls.length > 0) readsAfterLoss++;
        if (remaining === 0 || --remaining !== 0) return;
        readFailed();
        if (lost) new ReadOwnership(f.engine.database.sqlite, "replacement", Date.now).recover();
        else throw new Error("Synthetic ownership read before stopAll.");
      });
      await f.start();
      await f.until("awaitingInput");
      const stop = vi.spyOn(f.workspace, "stopAll");
      remaining = 2; // #finish preflight, followed by the ownership fence at stopAll.
      if (!lost) vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const cancel = f.workers.cancel(f.row.id, "Original cancellation.");
      if (lost) {
        await expect(cancel).rejects.toBeInstanceOf(ReadOwnershipLost);
        expect(stop).not.toHaveBeenCalled();
        expect(f.state()).toBe("awaitingInput");
        expect(f.matching("session.canceled")).toEqual([]);
        expect(readsAfterLoss).toBe(0);
      } else {
        await failedRead.waiting;
        await vi.advanceTimersByTimeAsync(1);
        await cancel;
        vi.useRealTimers();
        expect(stop).toHaveBeenCalledOnce();
        expect(f.state()).toBe("canceled");
        expect(f.matching("session.canceled")).toMatchObject([
          { payload: { reason: "Original cancellation." } },
        ]);
      }
      expect(readFailed).toHaveBeenCalledOnce();
    },
  );

  it.each([false, true])(
    "fences or retries the ownership read before discard (lost=%s)",
    async (lost) => {
      const f = fixture(scriptedModel([]).model, { ...reader, cleanupRetryMs: 1 });
      f.workspace.prepareError = new Error("Original preparation failure.");
      const failedRead = gate();
      const readFailed = vi.fn(() => failedRead.open());
      let first = true;
      let readsAfterLoss = 0;
      beforeOwnershipRead((cleanup) => {
        if (lost && !first) readsAfterLoss++;
        if (cleanup !== true || !first) return;
        first = false;
        readFailed();
        if (lost) new ReadOwnership(f.engine.database.sqlite, "replacement", Date.now).recover();
        else throw new Error("Synthetic ownership read before discard.");
      });
      const discard = vi.spyOn(f.workspace, "discardPreparation");
      if (!lost) vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      await f.start();
      if (lost) {
        await vi.waitFor(async () => {
          await expect(
            f.workers.prompt(f.row.id, "Admission probe.", { requireRuntime: true }),
          ).rejects.toBeInstanceOf(WorkerPromptRejected);
        });
        expect(discard).not.toHaveBeenCalled();
        expect(f.matching(WORKER_FAILED)).toEqual([]);
        expect(f.matching("session.prepare_discarded")).toEqual([]);
        expect(readsAfterLoss).toBe(0);
      } else {
        await failedRead.waiting;
        await vi.advanceTimersByTimeAsync(1);
        vi.useRealTimers();
        await f.until("error");
        expect(discard).toHaveBeenCalledOnce();
        expect(f.matching("session.prepare_discarded")).toHaveLength(1);
        expect(f.matching("session.prepare_discarded")[0]?.payload).not.toHaveProperty("late");
        expect(f.activities()).toContainEqual(
          expect.objectContaining({ type: "error", body: "Original preparation failure." }),
        );
      }
      expect(readFailed).toHaveBeenCalledOnce();
    },
  );

  it.each(["transient", "lost", "deadline"] as const)(
    "bounds a separate ownership read window for late preparation discard (%s)",
    async (mode) => {
      vi.useFakeTimers();
      vi.spyOn(console, "error").mockImplementation(() => undefined);
      const prep = gate();
      const model = scriptedModel([{ text: DONE }]).model;
      const f = fixture(model, {
        ...reader,
        prepareCleanupMs: 15,
        cleanupRetryMs: mode === "deadline" ? 30 : 1,
      });
      f.workspace.waitPreparation = prep.waiting;
      const discard = vi.spyOn(f.workspace, "discardPreparation");
      let late = false;
      const check = vi.fn();
      beforeOwnershipRead((cleanup) => {
        if (!late || cleanup !== true) return;
        check();
        if (mode === "lost") throw new ReadOwnershipLost();
        if (mode === "deadline" || check.mock.calls.length === 1)
          throw new Error("Fixture late ownership read failed.");
      });
      await f.start();
      await vi.advanceTimersByTimeAsync(0);
      expect(f.workspace.prepared).toHaveLength(1);
      const cancel = expect(f.workers.cancel(f.row.id, "Stop fixture.")).rejects.toMatchObject({
        error: { code: "timeout" },
      });
      await vi.advanceTimersByTimeAsync(15);
      await cancel;
      expect(f.state()).toBe("canceled");
      expect(f.engine.database.sqlite.prepare("SELECT phase FROM read_worker_owner").get()).toEqual(
        {
          phase: "finished",
        },
      );
      expect(discard).toHaveBeenCalledOnce();

      late = true;
      prep.open();
      await vi.advanceTimersByTimeAsync(0);
      expect(f.workspace.preparedCheckout).toBe(true);
      expect(discard).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(15);
      if (mode === "transient") {
        expect(discard).toHaveBeenCalledTimes(2);
        expect(f.workspace.preparedCheckout).toBe(false);
        expect(f.matching("session.prepare_discarded").map(({ payload }) => payload)).toEqual([
          expect.objectContaining({ sessionId: f.row.id, outcome: "canceled", late: true }),
        ]);
      } else {
        expect(check).toHaveBeenCalledOnce();
        expect(discard).toHaveBeenCalledOnce();
        expect(f.matching("session.prepare_discarded")).toEqual([]);
      }
      expect(model.doGenerateCalls).toHaveLength(0);
    },
  );

  it.each(["transient", "exhausted", "lost"] as const)(
    "keeps confirmed discard while recording its audit separately (%s)",
    async (mode) => {
      vi.useFakeTimers();
      vi.spyOn(console, "error").mockImplementation(() => undefined);
      const f = fixture(scriptedModel([]).model, { ...reader, terminalRetryMs: 1 });
      f.workspace.prepareError = new Error("Original fixture preparation error.");
      let fail = false;
      let remaining = mode === "exhausted" ? 3 : 1;
      const injected = new Error("Fixture discard audit ownership read failed.");
      const base = f.workspace.discardPreparation.bind(f.workspace);
      const discard = vi.spyOn(f.workspace, "discardPreparation").mockImplementation(async () => {
        await base();
        fail = true;
      });
      beforeOwnershipRead((cleanup) => {
        if (!fail || cleanup !== true || remaining === 0) return;
        remaining--;
        if (mode === "lost") throw new ReadOwnershipLost();
        throw injected;
      });
      await f.start();
      await vi.advanceTimersByTimeAsync(0);
      expect(discard).toHaveBeenCalledOnce();
      expect(remaining).toBe(mode === "exhausted" ? 2 : 0);
      expect(f.matching("session.prepare_discarded")).toEqual([]);
      await vi.advanceTimersByTimeAsync(mode === "exhausted" ? 2 : 3);
      if (mode === "lost") {
        expect(f.matching(WORKER_FAILED)).toEqual([]);
        expect(f.matching("session.prepare_discarded")).toEqual([]);
      } else {
        if (mode === "exhausted") {
          expect(f.state()).toBe("pending");
          await expect(
            f.workers.cancel(f.row.id, "Do not replace the original outcome."),
          ).rejects.toMatchObject({
            error: { code: "conflict" },
          });
        }
        expect(f.state()).toBe("error");
        expect(f.matching("session.prepare_discarded")).toHaveLength(1);
        expect(f.activities()).toContainEqual(
          expect.objectContaining({ type: "error", body: "Original fixture preparation error." }),
        );
      }
      expect(discard).toHaveBeenCalledOnce();
      expect(f.matching("session.cleanup_failed")).toEqual([]);
    },
  );

  it.each(["recover", "lost", "exhausted"] as const)(
    "backs off after exhausted discard audit reads without another cancel (%s)",
    async (mode) => {
      vi.useFakeTimers();
      const errorLog = vi.spyOn(console, "error").mockImplementation(() => undefined);
      const f = fixture(scriptedModel([]).model, {
        ...reader,
        terminalRetryMs: 1,
        readTerminalMaxRetryMs: 4,
      });
      f.workspace.prepareError = new Error("Original preparation error.");
      const discard = vi.spyOn(f.workspace, "discardPreparation");
      const began = Date.now();
      const failedAt: number[] = [];
      beforeOwnershipRead((cleanup) => {
        if (
          cleanup &&
          discard.mock.calls.length > 0 &&
          (failedAt.length < 15 || mode === "exhausted")
        ) {
          failedAt.push(Date.now() - began);
          throw new Error("Synthetic discard audit storage outage.");
        }
      });
      const open = ["pending", "active", "awaitingInput"] as const;
      await f.start();
      await vi.advanceTimersByTimeAsync(2);
      expect(failedAt).toEqual([0, 1, 2]);
      expect(discard).toHaveBeenCalledOnce();
      expect(f.engine.board.countSessions(f.row.workerId, open)).toBe(1);
      expect(f.matching("session.prepare_discarded")).toEqual([]);

      if (mode === "lost")
        new ReadOwnership(f.engine.database.sqlite, "replacement", Date.now).recover();
      await vi.advanceTimersByTimeAsync(100);
      expect(discard).toHaveBeenCalledOnce();
      expect(f.matching("session.cleanup_failed")).toEqual([]);
      if (mode !== "lost") {
        expect(failedAt.slice(0, 15)).toEqual([0, 1, 2, 3, 4, 5, 7, 8, 9, 13, 14, 15, 19, 20, 21]);
      }
      if (mode !== "recover") {
        if (mode === "lost") expect(failedAt).toEqual([0, 1, 2]);
        else {
          expect(failedAt.length).toBeGreaterThan(15);
          expect(
            failedAt.slice(1).every((at, i) => at - (failedAt[i] ?? Number.NEGATIVE_INFINITY) <= 4),
          ).toBe(true);
        }
        expect(f.matching("session.prepare_discarded")).toEqual([]);
        expect(f.matching(WORKER_FAILED)).toEqual([]);
        expect(f.engine.board.countSessions(f.row.workerId, open)).toBe(1);
      } else {
        expect(failedAt).toHaveLength(15);
        expect(f.matching("session.prepare_discarded")).toHaveLength(1);
        expect(f.matching(WORKER_FAILED)).toHaveLength(1);
        expect(f.activities()).toContainEqual(
          expect.objectContaining({ type: "error", body: "Original preparation error." }),
        );
        expect(f.engine.board.countSessions(f.row.workerId, open)).toBe(0);
      }
      expect(errorLog).toHaveBeenCalledOnce();
    },
  );

  it.each(["shutdown", "shutdown during retry", "cancel", "log close"] as const)(
    "does not retry a waiting read terminal after %s",
    async (mode) => {
      vi.useFakeTimers();
      vi.spyOn(console, "error").mockImplementation(() => undefined);
      const f = fixture(scriptedModel([]).model, { ...reader, terminalRetryMs: 1 });
      f.workspace.prepareError = new Error("Original preparation error.");
      const discard = vi.spyOn(f.workspace, "discardPreparation");
      const active = mode === "shutdown during retry";
      let remaining = active ? 5 : 3;
      const ownershipRead = vi.fn();
      beforeOwnershipRead((cleanup) => {
        ownershipRead();
        if (cleanup && discard.mock.calls.length > 0 && remaining > 0) {
          remaining--;
          throw new Error("Synthetic discard audit storage outage.");
        }
      });
      await f.start();
      await vi.advanceTimersByTimeAsync(active ? 3 : 2);
      expect(remaining).toBe(active ? 1 : 0);
      expect(f.state()).toBe("pending");
      const append = vi.spyOn(f.engine.log, "append");
      const before = ownershipRead.mock.calls.length;
      if (mode === "shutdown" || active) await f.workers.shutdown();
      else if (mode === "cancel") {
        await expect(
          f.workers.cancel(f.row.id, "Do not replace the original outcome."),
        ).rejects.toMatchObject({
          error: { code: "conflict" },
        });
      } else vi.spyOn(f.engine.log, "isOpen", "get").mockReturnValue(false);
      const after = ownershipRead.mock.calls.length;
      const terminalWrites = () =>
        append.mock.calls.filter(
          ([event]) =>
            event.payload.sessionId === f.row.id &&
            [
              WORKER_FAILED,
              "session.prepare_discarded",
              "session.cleanup_failed",
              "session.canceled",
            ].includes(event.type),
        ).length;
      const writes = terminalWrites();
      if (mode !== "cancel") {
        expect(after).toBe(before);
        expect(writes).toBe(0);
      }
      await vi.advanceTimersByTimeAsync(120_000);
      expect(ownershipRead).toHaveBeenCalledTimes(after);
      expect(terminalWrites()).toBe(writes);
      expect(discard).toHaveBeenCalledOnce();
      if (mode === "cancel") {
        expect(f.state()).toBe("error");
        expect(f.matching(WORKER_FAILED)).toHaveLength(1);
        expect(f.matching("session.prepare_discarded")).toHaveLength(1);
      } else expect(f.matching(WORKER_FAILED)).toEqual([]);
    },
  );

  it("retains the discard audit when terminal writes fail past the previous cap", async () => {
    vi.useFakeTimers();
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const f = fixture(scriptedModel([]).model, {
      ...reader,
      terminalRetryMs: 1,
      readTerminalMaxRetryMs: 4,
    });
    f.workspace.prepareError = new Error("Original preparation error.");
    const discard = vi.spyOn(f.workspace, "discardPreparation");
    const append = f.engine.log.append.bind(f.engine.log);
    let failures = 15;
    vi.spyOn(f.engine.log, "append").mockImplementation((event) => {
      if (event.type === WORKER_FAILED && failures > 0) {
        failures--;
        throw new Error("Synthetic terminal store outage.");
      }
      if (event.type === "session.terminal_record_failed")
        throw new Error("Synthetic failure audit outage.");
      return append(event);
    });
    await f.start();
    await vi.advanceTimersByTimeAsync(100);
    expect(failures).toBe(0);
    expect(errorLog).toHaveBeenCalledOnce();
    expect(discard).toHaveBeenCalledOnce();
    expect(f.matching("session.prepare_discarded")).toHaveLength(1);
    expect(f.matching(WORKER_FAILED)).toHaveLength(1);
    expect(
      f.engine.board.countSessions(f.row.workerId, ["pending", "active", "awaitingInput"]),
    ).toBe(0);
  });

  it.each([false, true])(
    "distinguishes a never-attempted stop from adapter failure on recovery (attempted=%s)",
    async (attempted) => {
      const f = fixture(
        scriptedModel([
          {
            text: JSON.stringify({
              status: "needs_input",
              summary: "Need a choice.",
              questions: ["Which option?"],
            }),
          },
        ]).model,
        { ...reader, cleanupRetryMs: 1 },
      );
      let checks: number | undefined;
      beforeOwnershipRead(() => {
        if (checks === undefined || attempted) return;
        checks++;
        if (checks >= 2 && checks <= 4) throw new Error("Synthetic stop ownership outage.");
      });
      if (attempted) f.workspace.stopError = new Error("Synthetic stop adapter failure.");
      const stop = vi.spyOn(f.workspace, "stopAll");
      await f.start();
      await f.until("awaitingInput");
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      checks = 0;
      const cancel = expect(f.workers.cancel(f.row.id, "Stop fixture.")).rejects.toMatchObject({
        error: { code: "upstream" },
      });
      await vi.advanceTimersByTimeAsync(4);
      await cancel;
      vi.useRealTimers();
      expect(stop).toHaveBeenCalledTimes(attempted ? 1 : 0);
      expect(f.state()).toBe("canceled");
      expect(f.matching("session.cleanup_failed")).toHaveLength(1);
      expect(f.matching("session.read_stop_pending")).toHaveLength(attempted ? 0 : 1);
      const open = ["pending", "active", "awaitingInput"] as const;
      expect(f.engine.board.countSessions(f.row.workerId, open)).toBe(1);

      const recoveredStop = vi.fn(async () => {});
      const recovery = recoverLostReadRuntimes(
        f.engine.board,
        f.engine.log,
        f.engine.system.id,
        recoveredStop,
      );
      try {
        await recovery.firstPass;
        expect(recoveredStop).toHaveBeenCalledExactlyOnceWith(
          f.row.id,
          f.issue.id,
          expect.any(AbortSignal),
        );
        expect(f.matching("session.read_runtime_lost")).toHaveLength(1);
        expect(f.engine.board.countSessions(f.row.workerId, open)).toBe(0);
      } finally {
        recovery.close();
      }
    },
  );

  it("retries a transient ownership read while keeping the original terminal outcome", async () => {
    const original = ReadOwnership.prototype.claim;
    const failedOnce = gate();
    let failOnce = false;
    vi.spyOn(ReadOwnership.prototype, "claim").mockImplementation(function (
      this: ReadOwnership,
      key,
    ) {
      const token = original.call(this, key);
      if (!token) return;
      return {
        ...token,
        assert: (cleanup) => {
          if (failOnce) {
            failOnce = false;
            failedOnce.open();
            throw new Error("Synthetic transient ownership read.");
          }
          token.assert(cleanup);
        },
      };
    });
    const needsInput = JSON.stringify({
      status: "needs_input",
      summary: "Need a choice.",
      questions: ["Which option?"],
    });
    const f = fixture(scriptedModel([{ text: needsInput }]).model, {
      ...reader,
      terminalRetryMs: 1,
    });
    await f.start();
    await f.until("awaitingInput");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    failOnce = true;
    const originalCancel = f.workers.cancel(f.row.id, "Original cancellation.");
    await failedOnce.waiting;
    const repeat = f.workers.cancel(f.row.id, "Do not replace it.");
    await vi.advanceTimersByTimeAsync(1);
    await Promise.all([originalCancel, repeat]);
    vi.useRealTimers();
    expect(failOnce).toBe(false);
    expect(f.state()).toBe("canceled");
    expect(f.matching("session.canceled")).toMatchObject([
      { payload: { reason: "Original cancellation." } },
    ]);
  }, 10_000);

  it.each([
    { stale: true, fails: false },
    { stale: true, fails: true },
    { stale: false, fails: true },
  ])(
    "fences late workspace observations (stale=$stale, fails=$fails)",
    async ({ stale, fails }) => {
      const entered = gate();
      const release = gate();
      const model = scriptedModel([
        { calls: [{ name: "read_file", input: { path: "sample.txt" } }] },
        { text: DONE },
      ]).model;
      const f = fixture(model, reader);
      f.workspace.run = async () => {
        entered.open();
        await release.waiting;
        if (fails) throw new ToolFailure("timeout", "Synthetic read timeout.");
        return { text: "fixture callback" };
      };
      await f.start();
      await entered.waiting;
      const before = f.state();
      if (stale) new ReadOwnership(f.engine.database.sqlite, "replacement", Date.now).recover();
      release.open();
      if (stale) {
        await vi.waitFor(async () => {
          // A runtime-required prompt is rejected before admission once the old run is removed.
          await expect(
            f.workers.prompt(f.row.id, "Admission probe.", { requireRuntime: true }),
          ).rejects.toBeInstanceOf(WorkerPromptRejected);
        });
        expect(model.doGenerateCalls).toHaveLength(1);
        expect(f.actions()).toEqual([]);
        expect(f.state()).toBe(before);
        expect(instructionRows(f)).toEqual([]);
      } else {
        await f.until("complete");
        expect(model.doGenerateCalls).toHaveLength(2);
      }
      expect(f.matching("session.tool_failure_observed")).toHaveLength(stale ? 0 : 1);
    },
  );

  function toolReceiptRows(f: ReturnType<typeof fixture>) {
    return f.engine.database.sqlite
      .prepare(`SELECT project_id AS projectId, session_id AS sessionId,
      role_id AS roleId, generation, request_key AS requestKey, attempt, slot,
      input_digest AS digest, outcome FROM read_worker_receipt ORDER BY slot`)
      .all() as {
      projectId: string;
      sessionId: string;
      roleId: string;
      generation: number;
      requestKey: string;
      attempt: number;
      slot: number;
      digest: string;
      outcome: string;
    }[];
  }

  it("binds remaining limits and exact tool lineage to each request across a DB reopen", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cow-reentry-"));
    const databasePath = join(dir, "fixture.sqlite");
    const model = scriptedModel([{ calls: mockTools.slice(0, 1) }, { text: DONE }]).model;
    const f = fixture(model, { ...reader, databasePath });
    try {
      const invoke = model.doGenerate.bind(model);
      vi.spyOn(model, "doGenerate").mockImplementation(async (params) => {
        f.clock.advance(100);
        return invoke(params);
      });
      f.workspace.run = () => {
        f.clock.advance(400);
        return { ok: true };
      };
      await f.start();
      await f.until("complete");
      const db = f.engine.database.sqlite;
      const bindings = db
        .prepare(`SELECT generation, request_key AS requestKey, attempt
        FROM resume_model_boundary ORDER BY checkpoint`)
        .all() as {
        generation: number;
        requestKey: string;
        attempt: number;
      }[];
      expect(bindings).toHaveLength(2);
      const keys = bindings.map((key) => ({
        ...key,
        projectId: f.project.id,
        sessionId: f.row.id,
      }));
      const [first, second] = keys;
      if (!first || !second) throw new Error("Missing boundaries.");
      const mask = exactCredentialMask("");
      const store = new ResumeStore(db, mask);
      const one = store.readReentryEvidence(first);
      const two = store.readReentryEvidence(second);
      const tool = model.doGenerateCalls[0]?.tools?.[0];
      if (tool?.type !== "function") throw new Error("Missing tool.");
      const recorded = db
        .prepare(`SELECT r.fingerprint, s.input_json AS json
        FROM resume_model_request r JOIN resume_request_snapshot s USING (project_id,snapshot_id)
        WHERE r.request_key=?`)
        .get(first.requestKey) as { fingerprint: string; json: string };
      expect(recorded.fingerprint).toBe(
        createHash("sha256")
          .update(JSON.stringify([recorded.json, "[]"]))
          .digest("hex"),
      );
      const call = JSON.parse(rows(f)[0]?.result_json ?? "null").content[0];
      expect(one).toMatchObject({
        kind: "found",
        checkpoint: 1,
        outcome: "completed",
        limits: { steps: 19, millis: 1_799_900 },
        requestFingerprint: recorded.fingerprint,
        calls: [
          {
            logicalId: [f.row.id, 1, 0],
            providerCallId: call.toolCallId,
            toolName: "read_file",
            schemaHash: store.toolInputDigest(
              "read_file",
              JSON.parse(recorded.json).tools[0].inputSchema,
            ),
            argumentHash: store.toolInputDigest("read_file", mockTools[0]?.input),
            resultRef: { ...first, roleId: "explore", generation: 1, slot: 0 },
          },
        ],
      });
      if (one.kind !== "found" || !one.calls?.[0]?.resultRef) throw new Error("Missing proof.");
      expect(store.readToolReceipt(one.calls[0].resultRef, one.calls[0].argumentHash)).toEqual({
        kind: "candidate",
        result: { ok: true },
      });
      expect(two).toMatchObject({
        kind: "found",
        checkpoint: 2,
        outcome: "completed",
        limits: { steps: 18, millis: 1_799_400 },
        calls: [],
      });
      expect(model.doGenerateCalls).toHaveLength(2);
      expect(f.workspace.calls).toHaveLength(1);
      db.prepare("UPDATE actor SET worker_spec=? WHERE id=?").run(
        JSON.stringify(
          testRole("explore", { limits: { maxRunMinutes: 1, maxSteps: 2, maxConcurrent: 1 } }),
        ),
        f.row.workerId,
      );
      await f.engine.close();
      f.clock.advance(86_400_000);
      const reopened = openDatabase(databasePath);
      try {
        const after = new ResumeStore(reopened.sqlite, mask);
        expect(after.readReentryEvidence(first)).toEqual(one);
        expect(after.readReentryEvidence(second)).toEqual(two);
        expect(after.readReentryEvidence({ ...first, projectId: "other-project" })).toEqual({
          kind: "no_evidence",
        });
        reopened.sqlite.exec(`DROP TRIGGER resume_snapshot_immutable;
          UPDATE resume_request_snapshot SET input_json=json_set(input_json,'$[0][2]',99)
          WHERE snapshot_id LIKE 'read-reentry-v1:%';`);
        expect(after.readReentryEvidence(first)).toEqual({ kind: "no_evidence" });
        reopened.sqlite.exec(
          "DELETE FROM resume_request_snapshot WHERE snapshot_id LIKE 'read-reentry-v1:%'",
        );
        expect(after.readReentryEvidence(second)).toEqual({ kind: "no_evidence" });
      } finally {
        reopened.close();
      }
    } finally {
      await f.engine.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("restores only verified call values and distinguishes missing receipts without writes", async () => {
    const calls = [...mockTools, { name: "read_file", input: { path: "src/c.ts" } }];
    const model = scriptedModel([{ calls }, { text: DONE }]).model;
    const f = fixture(model, reader);
    f.workspace.run = (_name, input) => ({ value: input });
    const start = ResumeStore.prototype.startToolReceipt;
    vi.spyOn(ResumeStore.prototype, "startToolReceipt").mockImplementation(function (
      this: ResumeStore,
      key,
      digest,
    ) {
      return key.slot !== 2 && start.call(this, key, digest);
    });
    await f.start();
    await f.until("complete");
    const db = f.engine.database.sqlite;
    const receipts = toolReceiptRows(f);
    expect(receipts).toHaveLength(2);
    const [key] = receipts;
    if (!key) throw new Error("Missing fixture receipt.");
    const store = new ResumeStore(db, exactCredentialMask(""));
    const resultJson = rows(f)[0]?.result_json;
    if (!resultJson) throw new Error("Missing fixture model result.");
    const modelCalls = JSON.parse(resultJson).content;
    const evidence = store.readReentryEvidence(key, false, true);
    if (evidence.kind !== "found" || !evidence.calls) throw new Error("Missing fixture evidence.");
    const expected = { ...evidence, calls: evidence.calls };
    const before = db.prepare("SELECT total_changes() AS count").get();
    db.pragma("query_only=ON");
    const restored = store.restoreReentryCalls(key, expected);
    db.pragma("query_only=OFF");
    expect(restored).toEqual({
      kind: "restored",
      calls: calls.map((call, slot) => ({
        logicalId: [f.row.id, 1, slot],
        providerCallId: modelCalls[slot].toolCallId,
        toolName: call.name,
        input: call.input,
        receipt:
          slot === 2 ? { kind: "missing" } : { kind: "candidate", result: { value: call.input } },
      })),
    });
    expect(db.prepare("SELECT total_changes() AS count").get()).toEqual(before);
    expect(f.workspace.calls).toHaveLength(2);
    expect(store.restoreReentryCalls({ ...key, sessionId: "other" }, expected)).toEqual({
      kind: "held",
    });
    expect(
      store.restoreReentryCalls(key, { ...expected, requestFingerprint: "f".repeat(64) }),
    ).toEqual({ kind: "held" });
    expect(
      store.restoreReentryCalls(key, {
        ...expected,
        calls: expected.calls.map((call, i) =>
          i === 0 ? { ...call, argumentHash: "f".repeat(64) } : call,
        ),
      }),
    ).toEqual({ kind: "held" });
    const third = expected.calls[2];
    if (!third) throw new Error("Missing third call.");
    for (const changed of [
      { ...third, toolName: "another_tool" },
      { ...third, argumentHash: "f".repeat(64) },
      { ...third, schemaHash: "f".repeat(64) },
      { ...third, providerCallId: "different" },
      { ...third, logicalId: [f.row.id, 1, 3] as const },
    ]) {
      expect(
        store.restoreReentryCalls(key, {
          ...expected,
          calls: [...expected.calls.slice(0, 2), changed],
        }),
      ).toEqual({ kind: "held" });
    }
    expect(store.restoreReentryCalls(key, { ...expected, checkpoint: 2 })).toEqual({
      kind: "held",
    });
    expect(store.restoreReentryCalls({ ...key, generation: 99 }, expected)).toEqual({
      kind: "held",
    });
    // Canonical bytes and masking are checked even for a confirmed receipt.
    const confirmed = db
      .prepare("SELECT result_json AS json FROM read_worker_receipt WHERE slot=0")
      .get() as { json: string };
    db.prepare("UPDATE read_worker_receipt SET result_json=? WHERE slot=0").run(
      ` ${confirmed.json}`,
    );
    expect(store.restoreReentryCalls(key, expected)).toEqual({ kind: "held" });
    db.prepare("UPDATE read_worker_receipt SET result_json=? WHERE slot=0").run(confirmed.json);
    db.prepare("UPDATE read_worker_receipt SET input_digest=? WHERE slot=0").run("f".repeat(64));
    expect(store.restoreReentryCalls(key, expected)).toEqual({ kind: "held" });
    db.prepare(
      "UPDATE read_worker_receipt SET input_digest=?, outcome='started', result_json=NULL WHERE slot=0",
    ).run(key.digest);
    const ambiguous = store.readReentryEvidence(key, false, true);
    if (ambiguous.kind !== "found" || !ambiguous.calls)
      throw new Error("Missing ambiguous fixture evidence.");
    expect(store.restoreReentryCalls(key, { ...ambiguous, calls: ambiguous.calls })).toEqual({
      kind: "held",
    });
    db.prepare("UPDATE read_worker_receipt SET outcome='unknown' WHERE slot=0").run();
    const unknown = store.readReentryEvidence(key, false, true);
    if (unknown.kind !== "found" || !unknown.calls)
      throw new Error("Missing unknown fixture evidence.");
    expect(store.restoreReentryCalls(key, { ...unknown, calls: unknown.calls })).toEqual({
      kind: "held",
    });
    const fixtureCredential = "synthetic-cow-credential-fixture";
    db.prepare(
      "UPDATE read_worker_receipt SET outcome='confirmed', result_json=? WHERE slot=0",
    ).run(JSON.stringify(fixtureCredential));
    const maskedStore = new ResumeStore(db, exactCredentialMask(fixtureCredential));
    expect(maskedStore.restoreReentryCalls(key, expected)).toEqual({ kind: "held" });
    db.prepare("UPDATE read_worker_receipt SET result_json=? WHERE slot=0").run(confirmed.json);
    expect(store.restoreReentryCalls(key, expected).kind).toBe("restored");

    // Model/request rows normally reject modification; deliberately corrupt the fixture.
    db.exec("DROP TRIGGER resume_attempt_final");
    db.prepare(
      "UPDATE resume_model_attempt SET result_json=json_set(result_json,'$.content[2].input.path','src/changed.ts') WHERE request_key=? AND attempt=?",
    ).run(key.requestKey, key.attempt);
    expect(store.restoreReentryCalls(key, expected)).toEqual({ kind: "held" });
    db.prepare(
      "UPDATE resume_model_attempt SET result_json=? WHERE request_key=? AND attempt=?",
    ).run(resultJson, key.requestKey, key.attempt);
    expect(store.restoreReentryCalls(key, expected).kind).toBe("restored");
    db.exec("DROP TRIGGER resume_request_immutable");
    db.prepare("UPDATE resume_model_request SET fingerprint=? WHERE request_key=?").run(
      "f".repeat(64),
      key.requestKey,
    );
    expect(store.restoreReentryCalls(key, expected)).toEqual({ kind: "held" });
  });

  it("recovers SDK history with the exact next prompt using confirmed receipts", async () => {
    const model = scriptedModel([{ calls: mockTools }, { text: DONE }]).model;
    const f = fixture(model, reader);
    f.workspace.run = (_name, input) => ({ value: input });
    await f.start();
    await f.until("complete");
    const [key] = toolReceiptRows(f);
    if (!key) throw new Error("Missing Worker receipt.");
    const store = new ResumeStore(f.engine.database.sqlite, exactCredentialMask(""));
    const evidence = store.readReentryEvidence(key, false, true);
    if (evidence.kind !== "found") throw new Error("Missing evidence.");
    const recover = await store.restoreReentryHistory(key, evidence);
    expect(recover?.kind).toBe("restored");
    if (recover?.kind !== "restored") throw new Error("Missing restored history.");
    const next = model.doGenerateCalls[1]?.prompt;
    expect(recover.nextPrompt).toEqual(JSON.parse(JSON.stringify(next)));
    expect(recover.history[0]).toMatchObject({ role: "user", content: expect.any(String) });
    expect(recover.history.some((m) => m.role === "system")).toBe(false);
    const db = f.engine.database.sqlite;
    const receipt = db
      .prepare("SELECT result_json AS json FROM read_worker_receipt WHERE request_key=? AND slot=0")
      .get(key.requestKey) as { json: string };
    db.prepare("UPDATE read_worker_receipt SET result_json=? WHERE request_key=? AND slot=0").run(
      JSON.stringify({ value: { path: "src/tampered.ts" } }),
      key.requestKey,
    );
    expect(await store.restoreReentryHistory(key, evidence)).toEqual({ kind: "held" });
    db.prepare("UPDATE read_worker_receipt SET result_json=? WHERE request_key=? AND slot=0").run(
      receipt.json,
      key.requestKey,
    );
    expect(
      await store.restoreReentryHistory(key, { ...evidence, requestFingerprint: "f".repeat(64) }),
    ).toEqual({ kind: "held" });
    db.exec("DROP TRIGGER resume_attempt_final");
    db.prepare(
      "UPDATE resume_model_attempt SET result_json=json_set(result_json,'$.content[0].unsupported',true) WHERE request_key=? AND attempt=?",
    ).run(key.requestKey, key.attempt);
    expect(await store.restoreReentryHistory(key, evidence)).toEqual({ kind: "held" });
  });

  it("charges successive consumed generations through exact journal boundaries and refuses a missing first send", async () => {
    const f = fixture(scriptedModel([{ text: DONE }]).model, reader);
    await f.start();
    await f.until("complete");
    const db = f.engine.database.sqlite;
    const store = new ResumeStore(db, exactCredentialMask(""));
    const [first] = rows(f);
    if (!first) throw new Error("Missing original boundary.");
    const scope = { projectId: f.project.id, sessionId: f.row.id };
    const roleId = db.prepare("SELECT role_id FROM read_worker_owner").pluck().get() as string;
    const origin = {
      ...scope,
      generation: 1,
      requestKey: first.request_key,
      attempt: first.attempt,
    };
    const intent = store.readIntent(origin);
    if (!intent) throw new Error("Missing intent.");
    const proof = store.readReentryEvidence(origin, false, true);
    if (proof.kind !== "found") throw new Error("Missing evidence.");
    const settingsFingerprint = db
      .prepare("SELECT settings_fingerprint FROM resume_model_boundary")
      .pluck()
      .get() as string;
    const consume = (prior: typeof origin, generation: number, checkpoint: number) => {
      const owner = { ...scope, roleId, generation, checkpoint, bootId: `boot-${generation}` };
      db.transaction(() => {
        db.prepare(
          "UPDATE read_worker_owner SET generation=?,boot_id=?,checkpoint=?,phase='running'",
        ).run(generation, owner.bootId, checkpoint);
        db.prepare("INSERT INTO read_recovery_batch VALUES (?,?,?,?)").run(
          scope.projectId,
          owner.bootId,
          `notice-${generation}`,
          f.clock.now(),
        );
        db.prepare(`INSERT INTO read_recovery_ticket(project_id,boot_id,role_id,session_id,generation,checkpoint,expires_at,choice,chosen_by,chosen_at)
          VALUES (?,?,?,?,?,?,?,'continue',?,?)`).run(
          scope.projectId,
          owner.bootId,
          roleId,
          scope.sessionId,
          generation - 1,
          checkpoint,
          f.clock.now() + 10000,
          f.owner.id,
          f.clock.now(),
        );
        store.saveConsumedBinding(
          owner,
          prior,
          { generation: generation - 1, personId: f.owner.id, chosenAt: f.clock.now() },
          f.clock.iso(),
        );
      }).immediate();
      return owner;
    };
    const next = (
      owner: ReturnType<typeof consume>,
      steps: number,
      millis: number,
      wait: number,
    ) => {
      f.clock.advance(wait);
      db.prepare("UPDATE read_worker_owner SET checkpoint=checkpoint+1").run();
      const key = {
        ...scope,
        generation: owner.generation,
        requestKey: `request-${owner.generation}`,
        attempt: 1,
      };
      store.startJournalAttempt(
        key,
        { roleId, settingsFingerprint, expectedGeneration: owner.generation },
        intent.input,
        1,
        f.clock.iso(),
        { steps, millis },
      );
      f.clock.advance(100);
      store.finishAttempt(key, 1, "completed", null, f.clock.iso(), {
        content: [{ type: "text", text: "done" }],
        finishReason: "stop",
      });
      return key;
    };
    f.clock.advance(10000);
    const two = consume(origin, 3, 1);
    expect(store.readReentryChain?.(origin, 4)).toEqual({ kind: "held" });
    const key2 = next(two, proof.limits.steps - 1, proof.limits.millis - 200, 200);
    expect(store.readReentryChain(key2, 4)).toMatchObject({
      kind: "verified",
      limits: { steps: proof.limits.steps - 1, millis: proof.limits.millis - 300 },
    });
    f.clock.advance(10000);
    const three = consume(key2, 5, 2);
    const key3 = next(three, proof.limits.steps - 2, proof.limits.millis - 600, 300);
    expect(store.readReentryChain(key3, 6)).toMatchObject({
      kind: "verified",
      limits: { steps: proof.limits.steps - 2, millis: proof.limits.millis - 700 },
    });
    db.prepare("UPDATE read_recovery_ticket SET chosen_at=chosen_at+1 WHERE generation=4").run();
    expect(store.readReentryChain(key3, 6)).toEqual({ kind: "held" });
    db.prepare("UPDATE read_recovery_ticket SET chosen_at=chosen_at-1 WHERE generation=4").run();
    expect(store.readReentryChain(key3, 6).kind).toBe("verified");
    const binding = db
      .prepare(
        "SELECT snapshot_id AS id,input_json AS json,created_at AS at FROM resume_request_snapshot WHERE snapshot_id LIKE 'read-consumed-v1:%' ORDER BY created_at DESC LIMIT 1",
      )
      .get() as { id: string; json: string; at: string };
    db.exec("DROP TRIGGER resume_snapshot_immutable");
    for (const generation of [5, 4]) {
      const [data] = JSON.parse(binding.json);
      data[5] = generation;
      const json = JSON.stringify([
        data,
        createHash("sha256")
          .update(JSON.stringify([binding.id, data]))
          .digest("hex"),
      ]);
      db.prepare(
        "UPDATE resume_request_snapshot SET input_json=?,verified_bytes=? WHERE snapshot_id=?",
      ).run(json, Buffer.byteLength(json), binding.id);
      expect(store.readReentryChain(key3, 6)).toEqual({ kind: "held" });
    }
    db.prepare(
      "UPDATE resume_request_snapshot SET input_json=?,verified_bytes=? WHERE snapshot_id=?",
    ).run(binding.json, Buffer.byteLength(binding.json), binding.id);
    expect(store.readReentryChain(key3, 6).kind).toBe("verified");
    db.prepare("UPDATE resume_request_snapshot SET created_at=? WHERE snapshot_id=?").run(
      new Date(Date.parse(binding.at) + 500).toISOString(),
      binding.id,
    );
    expect(store.readReentryChain(key3, 6)).toEqual({ kind: "held" });
    db.prepare("UPDATE resume_request_snapshot SET created_at=? WHERE snapshot_id=?").run(
      binding.at,
      binding.id,
    );
    expect(store.readReentryChain(key3, 6).kind).toBe("verified");
    const before = db
      .prepare(
        "SELECT snapshot_id AS id,input_json AS json,verified_bytes AS bytes,created_at AS at FROM resume_request_snapshot WHERE snapshot_id LIKE 'read-consumed-v1:%' ORDER BY created_at LIMIT 1",
      )
      .get() as { id: string; json: string; bytes: number; at: string };

    db.exec(
      "DELETE FROM resume_request_snapshot WHERE snapshot_id LIKE 'read-consumed-v1:%' AND created_at=(SELECT MIN(created_at) FROM resume_request_snapshot WHERE snapshot_id LIKE 'read-consumed-v1:%')",
    );
    expect(store.readReentryChain(key3, 6)).toEqual({ kind: "held" });
    db.prepare(
      "INSERT INTO resume_request_snapshot(project_id,snapshot_id,input_json,verified_bytes,created_at) VALUES(?,?,?,?,?)",
    ).run(scope.projectId, before.id, before.json, before.bytes, before.at);
    expect(store.readReentryChain(key3, 6).kind).toBe("verified");
    db.prepare("UPDATE read_worker_owner SET checkpoint=checkpoint+1").run();
    const later = { ...scope, generation: 5, requestKey: "later-fixture", attempt: 1 };
    store.startJournalAttempt(
      later,
      { roleId, settingsFingerprint, expectedGeneration: 5 },
      intent.input,
      1,
      f.clock.iso(),
      { steps: proof.limits.steps - 3, millis: proof.limits.millis - 700 },
    );
    expect(store.readReentryChain(key3, 6)).toEqual({ kind: "held" });
  });

  it("allows only originally missing calls from a real Worker journal under a consumed owner", async () => {
    const calls = [...mockTools, { name: "read_file", input: { path: "src/c.ts" } }];
    const model = scriptedModel([{ calls }, { text: DONE }]).model;
    const f = fixture(model, reader);
    f.workspace.run = (_name, input) => ({ value: input });
    const start = ResumeStore.prototype.startToolReceipt;
    vi.spyOn(ResumeStore.prototype, "startToolReceipt").mockImplementation(function (
      this: ResumeStore,
      key,
      digest,
    ) {
      return key.slot !== 2 && start.call(this, key, digest);
    });
    await f.start();
    await f.until("complete");
    const db = f.engine.database.sqlite;
    const [receipt] = toolReceiptRows(f);
    if (!receipt) throw new Error("Missing Worker receipt.");
    const origin = {
      projectId: f.project.id,
      sessionId: f.row.id,
      generation: receipt.generation,
      requestKey: receipt.requestKey,
      attempt: receipt.attempt,
    };
    const store = new ResumeStore(db, exactCredentialMask(""));
    const owner = {
      projectId: f.project.id,
      sessionId: f.row.id,
      roleId: receipt.roleId,
      bootId: "consumed-fixture",
      generation: 3,
      checkpoint: 1,
    };
    // The journal is real; install only the successor approval metadata in this fixture.
    db.transaction(() => {
      db.prepare(
        "UPDATE read_worker_owner SET generation=3,boot_id=?,checkpoint=1,phase='running'",
      ).run(owner.bootId);
      db.prepare("INSERT INTO read_recovery_batch VALUES (?,?,?,?)").run(
        f.project.id,
        owner.bootId,
        "fixture-notice",
        f.clock.now(),
      );
      db.prepare(`INSERT INTO read_recovery_ticket(project_id,boot_id,role_id,session_id,generation,checkpoint,expires_at,choice,chosen_by,chosen_at)
        VALUES (?,?,?,?,2,1,?,'continue',?,?)`).run(
        f.project.id,
        owner.bootId,
        owner.roleId,
        owner.sessionId,
        f.clock.now() + 1000,
        f.owner.id,
        f.clock.now(),
      );
      store.saveConsumedBinding(
        owner,
        origin,
        { generation: 2, personId: f.owner.id, chosenAt: f.clock.now() },
        f.clock.iso(),
      );
    }).immediate();
    const callAt = (slot: number) => {
      const call = calls[slot];
      if (!call) throw new Error("Missing Worker call.");
      return { slot, toolName: call.name, input: call.input };
    };
    const startCall = (slot: number) =>
      store.writeReentryReceipt(owner, origin, callAt(slot), { kind: "start" });
    const originalModel = rows(f)[0]?.result_json;
    expect(originalModel).toBeDefined();
    db.exec("DROP TRIGGER resume_attempt_final");
    db.prepare(
      "UPDATE resume_model_attempt SET result_json=json_set(result_json,'$.content[2].input.path','src/changed.ts') WHERE request_key=? AND attempt=?",
    ).run(origin.requestKey, origin.attempt);
    expect(
      store.writeReentryReceipt(
        owner,
        origin,
        { slot: 2, toolName: "read_file", input: { path: "src/changed.ts" } },
        { kind: "start" },
      ),
    ).toBe(false);
    db.prepare(
      "UPDATE resume_model_attempt SET result_json=? WHERE request_key=? AND attempt=?",
    ).run(originalModel, origin.requestKey, origin.attempt);
    expect(startCall(0)).toBe(false);
    expect(startCall(1)).toBe(false);
    expect(startCall(2)).toBe(true);
    expect(startCall(2)).toBe(false);
    const target = callAt(2);
    const hold = store.readReentryEvidence(origin, false, true);
    expect(hold).toMatchObject({ kind: "found", ambiguousTools: true });
    expect(
      store.writeReentryReceipt(owner, origin, target, {
        kind: "finish",
        record: { result: "saved" },
      }),
    ).toBe(true);
    expect(store.readReentryEvidence(origin, false, true)).toMatchObject({
      kind: "found",
      ambiguousTools: false,
      calls: [
        { receiptState: "candidate" },
        { receiptState: "candidate" },
        { receiptState: "candidate" },
      ],
    });
    expect(f.workspace.calls).toHaveLength(2);
  });

  it("records exact started and confirmed tool receipts without replay", async () => {
    const model = scriptedModel([{ calls: mockTools }, { text: DONE }]).model;
    const f = fixture(model, reader);
    const inWorkspace: string[] = [];
    f.workspace.run = (_name, input) => {
      inWorkspace.push(
        toolReceiptRows(f)
          .map((row) => row.outcome)
          .join(","),
      );
      return { value: input };
    };
    await f.start();
    await f.until("complete");
    expect(inWorkspace).toEqual(["started", "confirmed,started"]);
    const receipts = toolReceiptRows(f);
    expect(receipts.map(({ slot, attempt, outcome }) => ({ slot, attempt, outcome }))).toEqual([
      { slot: 0, attempt: 1, outcome: "confirmed" },
      { slot: 1, attempt: 1, outcome: "confirmed" },
    ]);
    expect(receipts[0]?.requestKey).toBe(receipts[1]?.requestKey);
    const key = receipts[0]!;
    const store = new ResumeStore(f.engine.database.sqlite, exactCredentialMask(""));
    const input = mockTools[0]!.input;
    const digest = store.toolInputDigest("read_file", input);
    expect(key.digest).toBe(digest);
    expect(store.readToolReceipt(key, digest)).toEqual({
      kind: "candidate",
      result: { value: input },
    });
    expect(
      store.readToolReceipt(key, store.toolInputDigest("read_file", mockTools[1]!.input)),
    ).toEqual({ kind: "conflict" });
    expect(store.readToolReceipt({ ...key, projectId: "elsewhere" }, digest)).toEqual({
      kind: "missing",
    });
    expect(store.readToolReceipt({ ...key, attempt: 2 }, digest)).toEqual({ kind: "missing" });
    expect(store.readToolReceipt({ ...key, requestKey: "another-request" }, digest)).toEqual({
      kind: "missing",
    });
    expect(f.workspace.calls).toHaveLength(2);
  });

  it.each(["storage failure", "started", "unknown", "confirmed"] as const)(
    "fails closed before entering the workspace for %s receipts",
    async (mode) => {
      const model = scriptedModel([{ calls: [mockTools[0]!] }, { text: DONE }]).model;
      const f = fixture(model, reader);
      const original = ResumeStore.prototype.startToolReceipt;
      const start = vi
        .spyOn(ResumeStore.prototype, "startToolReceipt")
        .mockImplementationOnce(function (this: ResumeStore, key, digest) {
          if (mode === "storage failure") throw new Error("Fixture receipt storage unavailable.");
          expect(original.call(this, key, digest)).toBe(true);
          if (mode === "unknown") expect(this.finishToolReceipt(key, digest)).toBe(true);
          if (mode === "confirmed")
            expect(this.finishToolReceipt(key, digest, { result: "Fixture prior result." })).toBe(
              true,
            );
          return original.call(this, key, digest);
        });
      await f.start();
      await f.until("complete");
      expect(start).toHaveBeenCalledOnce();
      expect(f.workspace.calls).toEqual([]);
      const [row] = toolReceiptRows(f);
      if (mode === "storage failure") expect(row).toBeUndefined();
      else {
        expect(row?.outcome).toBe(mode);
        const store = new ResumeStore(f.engine.database.sqlite, exactCredentialMask(""));
        expect(store.readToolReceipt(row!, row!.digest)).toEqual(
          mode === "confirmed"
            ? { kind: "candidate", result: "Fixture prior result." }
            : { kind: "hold" },
        );
      }
    },
  );

  it("keeps an ambiguous workspace failure unknown and does not store the error", async () => {
    const f = fixture(scriptedModel([{ calls: [mockTools[0]!] }, { text: DONE }]).model, reader);
    f.workspace.run = () => {
      throw new Error("Synthetic workspace error.");
    };
    await f.start();
    await f.until("complete");
    const [row] = toolReceiptRows(f);
    expect(row?.outcome).toBe("unknown");
    expect(f.workspace.calls).toHaveLength(1);
    expect(
      f.engine.database.sqlite.prepare("SELECT result_json FROM read_worker_receipt").get(),
    ).toEqual({
      result_json: null,
    });
  });

  it("does not make a sensitive workspace result a receipt candidate", async () => {
    const secret = "synthetic exact result secret";
    const model = scriptedModel([{ calls: [mockTools[0]!] }, { text: DONE }]).model;
    const f = fixture(model, { ...reader, maskCredential: exactCredentialMask(secret) });
    f.workspace.run = () => ({ value: secret });
    await f.start();
    await f.until("complete");
    const [row] = toolReceiptRows(f);
    expect(row?.outcome).toBe("started");
    expect(
      f.engine.database.sqlite.prepare("SELECT result_json FROM read_worker_receipt").get(),
    ).toEqual({
      result_json: null,
    });
    expect(JSON.stringify(model.doGenerateCalls)).not.toContain(secret);
  });

  it("rejects previous-generation receipt writes after a workspace response", async () => {
    const f = fixture(scriptedModel([{ calls: [mockTools[0]!] }, { text: DONE }]).model, reader);
    const arrived = gate();
    const release = gate();
    f.workspace.run = async () => {
      arrived.open();
      await release.waiting;
      return { value: "Fixture callback." };
    };
    await f.start();
    await arrived.waiting;
    const [row] = toolReceiptRows(f);
    expect(row?.outcome).toBe("started");
    const sqlite = f.engine.database.sqlite;
    new ReadOwnership(sqlite, "replacement", Date.now).recover();
    const store = new ResumeStore(sqlite, exactCredentialMask(""));
    expect(store.finishToolReceipt(row!, row!.digest, { result: "stale" })).toBe(false);
    expect(store.startToolReceipt({ ...row!, slot: 1 }, row!.digest)).toBe(false);
    release.open();
    await vi.waitFor(async () => {
      await expect(
        f.workers.prompt(f.row.id, "Admission probe.", { requireRuntime: true }),
      ).rejects.toBeInstanceOf(WorkerPromptRejected);
    });
    expect(toolReceiptRows(f)).toEqual([row]);
    expect(f.workspace.calls).toHaveLength(1);
    expect(f.actions()).toEqual([]);
  });

  it("settles an ownership refusal after intent but before entering the provider as not sent", async () => {
    const model = scriptedModel([{ text: DONE }]).model;
    const f = fixture(model, reader);
    const sqlite = f.engine.database.sqlite;
    const owner = new ReadOwnership(sqlite, "original", Date.now).claim({
      projectId: f.project.id,
      roleId: f.row.roleId,
      sessionId: f.row.id,
    });
    if (!owner) throw new Error("Missing fixture ownership.");
    const original = ResumeStore.prototype.startAttempt;
    vi.spyOn(ResumeStore.prototype, "startAttempt").mockImplementationOnce(function (
      this: ResumeStore,
      ...args
    ) {
      const started = original.apply(this, args);
      new ReadOwnership(sqlite, "replacement", Date.now).recover();
      return started;
    });
    const record = vi.fn();
    await expect(
      f.engine.connector.run({
        role: f.request.role,
        model: f.request.model,
        effort: null,
        system: "",
        prompt: "Fixture read.",
        tools: {},
        maxSteps: 1,
        readWorkerSessionId: f.row.id,
        assertWorkerOwner: owner.assert,
        record,
      }),
    ).rejects.toBeInstanceOf(ReadOwnershipLost);
    expect(model.doGenerateCalls).toEqual([]);
    expect(record).not.toHaveBeenCalled();
    expect(rows(f)).toMatchObject([
      {
        outcome: "failed",
        usage_json: null,
        result_json: '{"disposition":"not_sent_ownership_lost"}',
      },
    ]);
  });

  it("blocks an SDK retry at the model adapter after an ownership change", async () => {
    const model = new MockLanguageModelV4({
      doGenerate: async () => {
        throw new APICallError({
          message: "Synthetic retryable provider error",
          url: "https://example.test",
          requestBodyValues: {},
          statusCode: 503,
          isRetryable: true,
        });
      },
    });
    const f = fixture(model, reader);
    const sqlite = f.engine.database.sqlite;
    const owner = new ReadOwnership(sqlite, "original", Date.now).claim({
      projectId: f.project.id,
      roleId: f.row.roleId,
      sessionId: f.row.id,
    });
    if (!owner) throw new Error("Missing fixture ownership.");
    const replacement = new ReadOwnership(sqlite, "replacement", Date.now);
    const finish = ResumeStore.prototype.finishAttempt;
    vi.spyOn(ResumeStore.prototype, "finishAttempt").mockImplementationOnce(function (
      this: ResumeStore,
      ...args
    ) {
      const wrote = finish.apply(this, args);
      replacement.recover();
      return wrote;
    });
    const assert = vi.fn(owner.assert);
    const record = vi.fn();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const rejection = expect(
        f.engine.connector.run({
          role: f.request.role,
          model: f.request.model,
          effort: null,
          system: "",
          prompt: "Fixture read.",
          tools: {},
          maxSteps: 1,
          readWorkerSessionId: f.row.id,
          assertWorkerOwner: assert,
          record,
        }),
      ).rejects.toThrow(/no longer owns/);
      await vi.runAllTimersAsync();
      await rejection;
    } finally {
      vi.useRealTimers();
    }
    expect(
      assert.mock.results.filter(({ type }) => type === "throw").length,
    ).toBeGreaterThanOrEqual(2);
    expect(model.doGenerateCalls).toHaveLength(1);
    expect(rows(f)).toMatchObject([{ attempt: 1, outcome: "unknown" }]);
    expect(record).not.toHaveBeenCalled();
    expect(instructionRows(f)).toEqual([]);
  });

  it("does not infer redaction when journaling a safe result fails", async () => {
    const f = fixture(scriptedModel([{ text: DONE }]).model, reader);
    vi.spyOn(ResumeStore.prototype, "finishAttempt").mockImplementationOnce(() => {
      throw new Error("Synthetic result storage failure.");
    });
    await f.workers.prompt(f.row.id, "Check the fixture.");
    await f.start();
    await f.until("error");
    expect(instructionRows(f)).toEqual([]);
    expect(f.activities()).toContainEqual(
      expect.objectContaining({ type: "error", body: expect.stringMatching(/journal blocked/i) }),
    );
  });

  it("classifies a caller abort after recordIntent as definitively unsent at the connector", async () => {
    const model = scriptedModel([{ text: DONE }]).model;
    const f = fixture(model, reader);
    const original = ResumeStore.prototype.startAttempt;
    const controller = new AbortController();
    vi.spyOn(ResumeStore.prototype, "startAttempt").mockImplementationOnce(function (
      this: ResumeStore,
      ...args
    ) {
      const started = original.apply(this, args);
      controller.abort(new Error("Fixture canceled before transport."));
      return started;
    });
    const record = vi.fn();
    await expect(
      f.engine.connector.run({
        role: f.request.role,
        model: f.request.model,
        effort: null,
        system: "",
        prompt: "Fixture message.",
        tools: {},
        maxSteps: 1,
        readWorkerSessionId: f.row.id,
        signal: controller.signal,
        record,
      }),
    ).rejects.toMatchObject({ unsentInstructions: 0 });
    expect(model.doGenerateCalls).toHaveLength(0);
    expect(record).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        inputTokens: 0,
        outputTokens: 0,
        costUsd: 0,
      }),
    );
    expect(rows(f)).toMatchObject([
      { outcome: "failed", result_json: '{"disposition":"not_sent_deadline_or_abort"}' },
    ]);
  });

  it.each([true, false])(
    "checks usage before an otherwise successful result (%s)",
    async (valid) => {
      const scripted = scriptedModel([{ calls: mockTools.slice(0, 1) }, { text: DONE }]).model;
      const model = new MockLanguageModelV4({
        doGenerate: async (opts) => {
          const answer = await scripted.doGenerate(opts);
          return {
            ...answer,
            usage: {
              inputTokens: { total: 10, noCache: 4, cacheRead: valid ? 5 : 12, cacheWrite: 1 },
              outputTokens: { total: 2, text: 2, reasoning: undefined },
            },
          };
        },
      });
      const f = fixture(model, reader);
      await f.start();
      await f.until(valid ? "complete" : "error");
      expect(model.doGenerateCalls).toHaveLength(valid ? 2 : 1);
      expect(f.workspace.calls).toHaveLength(valid ? 1 : 0);
      expect(rows(f)[0]).toMatchObject(
        valid
          ? { outcome: "completed" }
          : {
              outcome: "failed",
              usage_json: null,
              result_json: '{"disposition":"completed_result_rejected"}',
            },
      );
      if (!valid) {
        const turns = f.matching("model.turn").filter(({ payload }) => payload.role === "explore");
        expect(turns).toHaveLength(1);
        expect(turns[0]?.payload).not.toHaveProperty("inputTokens");
      }
    },
  );

  it.each(["cancellation", "deadline"] as const)(
    "does not infer unsent from a late provider response after %s",
    async (ending) => {
      vi.useFakeTimers();
      const reached = gate();
      const release = gate();
      const scripted = scriptedModel([{ calls: mockTools }]).model;
      const model = new MockLanguageModelV4({
        doGenerate: async (opts) => {
          reached.open();
          await release.waiting;
          return scripted.doGenerate(opts);
        },
      });
      const f = fixture(model, {
        ...reader,
        spec: { ...reader.spec, limits: { ...testRole("explore").limits, maxRunMinutes: 1 } },
      });
      await f.workers.prompt(f.row.id, "Check this fixture.");
      await f.start();
      await vi.advanceTimersByTimeAsync(0);
      await reached.waiting;
      try {
        if (ending === "cancellation") await f.workers.cancel(f.row.id, "Stop the fixture.");
        else {
          f.clock.advance(60_000);
          await vi.advanceTimersByTimeAsync(60_000);
        }
        expect(f.state()).toBe(ending === "deadline" ? "error" : "canceled");
        expect(instructionRows(f)).toEqual([]);
      } finally {
        release.open();
      }
      await vi.advanceTimersByTimeAsync(0);
      expect(rows(f)).toMatchObject([
        { outcome: "failed", usage_json: null, result_json: '{"disposition":"late_after_abort"}' },
      ]);
      expect(model.doGenerateCalls).toHaveLength(1);
      expect(f.workspace.calls).toEqual([]);
      expect(instructionRows(f)).toEqual([]);
    },
  );

  it.each([
    ["anthropic", false],
    ["minimax-anthropic", false],
    ["minimax-anthropic", true],
  ] as const)(
    "journals redacted reasoning and direct caller through real %s (recovery=%s)",
    async (adapter, recover) => {
      const minimax = adapter === "minimax-anthropic";
      const modelId = minimax ? "MiniMax-M4" : "claude-sonnet-4-6";
      const credential = "synthetic model credential";
      const blob = Buffer.from("Synthetic opaque reasoning data").toString("base64");
      const wire: Record<string, unknown>[] = [];
      const bodies: string[] = [];
      const userAgents: (string | null)[] = [];
      let release = () => {};
      const interrupted = new Promise<void>((resolve) => {
        release = resolve;
      });
      const fakeFetch: typeof fetch = async (input, init) => {
        const request = new Request(input, init);
        const body = await request.text();
        bodies.push(body);
        userAgents.push(request.headers.get("user-agent"));
        wire.push(JSON.parse(body) as Record<string, unknown>);
        if (recover && wire.length === 2) {
          await interrupted;
          throw new Error("Synthetic connection cut after entering transport.");
        }
        return Response.json({
          id: "msg_journal",
          type: "message",
          role: "assistant",
          model: modelId,
          usage: { input_tokens: 10, output_tokens: 3 },
          stop_reason: wire.length === 1 ? "tool_use" : "end_turn",
          content:
            wire.length === 1
              ? [
                  { type: "redacted_thinking", data: blob },
                  {
                    type: "tool_use",
                    id: "toolu_read",
                    name: "read_file",
                    input: { path: "src/a.ts" },
                    caller: { type: "direct" },
                  },
                ]
              : [{ type: "text", text: DONE }],
        });
      };
      const entries = modelCatalog(
        { candidate: ModelConfig.parse({ adapter, modelId }) },
        {
          fetch: fakeFetch,
          env: { [minimax ? "MINIMAX_API_KEY" : "ANTHROPIC_API_KEY"]: credential },
        },
      );
      const providerEntry = entries.candidate;
      expect(providerEntry?.journalModel).toBeTypeOf("function");
      expect(providerEntry?.resumeRouteFingerprint).toMatch(/^[a-f0-9]{64}$/);
      const f = fixture(new MockLanguageModelV4(), {
        ...reader,
        providerEntry,
        readyDispatch: recover,
      });
      await f.start();
      if (recover) {
        try {
          await vi.waitFor(() => expect(wire).toHaveLength(2));
          const db = f.engine.database.sqlite;
          const boundary = db
            .prepare(`SELECT generation, request_key AS requestKey, attempt
            FROM resume_model_boundary WHERE checkpoint=2`)
            .get() as {
            generation: number;
            requestKey: string;
            attempt: number;
          };
          const originalAttempt = readAttemptIdentity({
            projectId: f.project.id,
            sessionId: f.row.id,
            ...boundary,
          });
          expect(activeReadAttempts(db).has(originalAttempt)).toBe(true);
          new ReadOwnership(db, "restart-fixture", () => f.clock.now()).recover();
          const stop = recoverLostReadRuntimes(
            f.engine.board,
            f.engine.log,
            f.engine.system.id,
            vi.fn(async () => {}),
          );
          try {
            await stop.firstPass;
          } finally {
            stop.close();
          }
          release();
          await f.engine.recoverBoardDispatches();
          expect(f.engine.workerDispatchState).toBe("ready");
          const app = createApi(f.engine, { tokens: [{ token: "fixture", personId: f.owner.id }] });
          const path = `/api/projects/${f.project.id}/read-recovery`;
          const headers = { Authorization: "Bearer fixture", "Content-Type": "application/json" };
          const { batches } = await (await app.request(path, { headers })).json();
          const t = batches[0].tickets[0];
          expect(t).toMatchObject({
            sessionId: f.row.id,
            generation: 2,
            checkpoint: 2,
            stopConfirmed: true,
          });
          const decision = await app.request(`${path}/choice`, {
            method: "POST",
            headers,
            body: JSON.stringify({
              sessionId: t.sessionId,
              generation: t.generation,
              checkpoint: t.checkpoint,
              choice: "continue",
            }),
          });
          expect(decision.status).toBe(200);
          await vi.waitFor(() =>
            expect(db.prepare("SELECT outcome FROM read_recovery_send").get()).toEqual({
              outcome: "completed",
            }),
          );
          expect(wire).toHaveLength(3);
          // Stored JSON canonicalizes object key order. Compare provider-visible fields and array order.
          expect(wire[2]).toEqual(wire[1]);
          expect(userAgents[2]).toBe(userAgents[1]);
          expect(wire[2]).toMatchObject({
            thinking: { type: "adaptive" },
            output_config: { effort: "high" },
          });
          expect(bodies[2]).toContain('"type":"tool_result"');
          expect(bodies[2]).toContain(blob);
          expect(f.workspace.calls).toHaveLength(1);
          expect(f.workspace.prepared).toHaveLength(1);
          expect(activeReadAttempts(db).has(originalAttempt)).toBe(false);
        } finally {
          release();
        }
      } else {
        await f.until("complete");
        expect(wire).toHaveLength(2);
      }
      const saved = f.engine.database.sqlite
        .prepare(
          "SELECT input_json FROM resume_request_snapshot WHERE snapshot_id NOT LIKE 'read-reentry-v1:%' ORDER BY rowid",
        )
        .all() as { input_json: string }[];
      expect(saved).toHaveLength(2);
      const db = f.engine.database.sqlite;
      const bindings = db
        .prepare(`SELECT request_key AS requestKey, generation, attempt,
        settings_fingerprint AS settingsFingerprint FROM resume_model_boundary ORDER BY checkpoint`)
        .all() as {
        requestKey: string;
        generation: number;
        attempt: number;
        settingsFingerprint: string;
      }[];
      expect(bindings).toHaveLength(2);
      const store = new ResumeStore(db, exactCredentialMask(credential));
      for (const [index, { settingsFingerprint, attempt, ...key }] of bindings.entries()) {
        const input = JSON.parse(saved[index]?.input_json ?? "null");
        expect(
          store.verifyReplay({ ...key, projectId: f.project.id, sessionId: f.row.id }, attempt, {
            provider: input.provider,
            model: modelId,
            settingsFingerprint,
          }),
        ).toEqual({ kind: "verified", input });
      }
      if (recover) {
        const boundary = bindings[1];
        if (!boundary) throw new Error("Missing recovery boundary.");
        expect(
          store.readReentryEvidence({ ...boundary, projectId: f.project.id, sessionId: f.row.id }),
        ).toMatchObject({ kind: "found", checkpoint: 2, outcome: "completed", calls: [] });
      }
      const providerOptions = { anthropic: { effort: "high", thinking: { type: "adaptive" } } };
      for (const [index, request] of wire.slice(0, 2).entries()) {
        const snapshot = JSON.parse(saved[index]?.input_json ?? "null");
        if (minimax) {
          expect(request).toMatchObject({
            thinking: { type: "adaptive" },
            output_config: { effort: "high" },
          });
          expect(snapshot).toMatchObject({ providerOptions });
        } else {
          expect(snapshot).not.toHaveProperty("providerOptions");
        }
      }
      expect(JSON.stringify(wire[1])).toContain(blob);
      expect(saved[1]?.input_json).toContain(blob);
      const caller = { anthropic: { caller: { type: "direct" } } };
      expect(JSON.parse(rows(f)[0]?.result_json ?? "null")).toMatchObject({
        content: [{ type: "reasoning" }, { type: "tool-call", providerMetadata: caller }],
      });
      const parts = JSON.parse(saved[1]?.input_json ?? "null")
        .prompt.filter(
          (message: { role: string }) => message.role === "assistant" || message.role === "tool",
        )
        .flatMap((message: { content: unknown[] }) => message.content);
      expect(parts).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ type: "tool-call", providerOptions: caller }),
        ]),
      );
      expect(
        parts.find((part: { type: string }) => part.type === "tool-result"),
      ).not.toHaveProperty("providerOptions");
      expect(JSON.stringify(wire[1])).toContain('"caller":{"type":"direct"}');
      expect(JSON.stringify(saved)).not.toContain(credential);
      expect(f.workspace.calls).toHaveLength(1);
    },
  );

  const invalidCallers: NonNullable<
    Extract<RawAnswer["content"][number], { type: "tool-call" }>["providerMetadata"]
  >[] = [
    { anthropic: { caller: { type: "code_execution_20260120", toolId: "toolu_fixture" } } },
    { anthropic: { caller: { type: "direct", toolId: "unexpected" } } },
    { anthropic: { caller: { type: "direct", toolId: undefined }, extra: "unexpected" } },
    { other: { caller: { type: "direct" } } },
  ];
  it.each(invalidCallers)(
    "rejects unapproved client tool metadata before tool handoff (%j)",
    async (providerMetadata) => {
      const scripted = scriptedModel([{ calls: mockTools.slice(0, 1) }]).model;
      const model = new MockLanguageModelV4({
        provider: "anthropic.messages",
        doGenerate: async (opts) => {
          const answer = await scripted.doGenerate(opts);
          return {
            ...answer,
            content: answer.content.map((part) =>
              part.type === "tool-call" ? { ...part, providerMetadata } : part,
            ),
          };
        },
      });
      const f = fixture(model, reader);
      await f.start();
      await f.until("error");
      expect(model.doGenerateCalls).toHaveLength(1);
      expect(f.workspace.calls).toHaveLength(0);
      expect(rows(f)).toMatchObject([
        {
          outcome: "failed",
          usage_json: null,
          result_json: '{"disposition":"completed_result_rejected"}',
        },
      ]);
    },
  );

  it.each([true, false])(
    "counts only verified rejected-response usage for the Worker budget (%s)",
    async (valid) => {
      const sentinel = "private response data";
      const scripted = scriptedModel([{ text: sentinel }]).model;
      const model = new MockLanguageModelV4({
        doGenerate: async (opts) => {
          const answer = await scripted.doGenerate(opts);
          return {
            ...answer,
            usage: {
              inputTokens: { total: 10, noCache: 5, cacheRead: valid ? 3 : -3, cacheWrite: 2 },
              outputTokens: { total: 8, text: 8, reasoning: undefined },
              raw: { detail: sentinel },
            },
          };
        },
      });
      const f = fixture(model, {
        ...reader,
        maskCredential: exactCredentialMask(sentinel),
        providerEntry: { model, price: { inputPerMTok: 2, outputPerMTok: 3 } },
      });
      await f.start();
      await f.until("error");
      const turns = f.matching("model.turn").filter((turn) => turn.payload.role === "explore");
      expect(turns).toHaveLength(1);
      const turn = turns[0]?.payload;
      expect(turn?.error).toMatch(/journal blocked/i);
      if (valid) {
        expect(turn).toMatchObject({
          inputTokens: 10,
          outputTokens: 8,
          cacheReadTokens: 3,
          cacheWriteTokens: 2,
          costUsd: 0.000044,
        });
      } else {
        expect(turn).not.toHaveProperty("inputTokens");
        expect(turn).not.toHaveProperty("costUsd");
      }
      expect(turn).not.toHaveProperty("inputSha");
      expect(JSON.stringify(turns)).not.toContain(sentinel);
      expect(rows(f)).toMatchObject([
        {
          outcome: "failed",
          usage_json: null,
          result_json: '{"disposition":"completed_result_rejected"}',
        },
      ]);
      const spec = testRole("explore");
      const budget = roleBudgetStatus(
        f.engine.database.db,
        f.project.id,
        {
          ...spec,
          limits: {
            ...spec.limits,
            budget: { unit: "tokens", resetCron: "0 0 * * *", allowance: 100 },
          },
        },
        f.clock.now(),
      );
      expect(budget).toMatchObject({ used: valid ? 18 : 0, unknownCalls: valid ? 0 : 1 });
      expect(f.workspace.calls).toEqual([]);
      expect(model.doGenerateCalls).toHaveLength(1);
    },
  );

  it.each(["failed write", "escaped secret", "marker also unavailable"])(
    "never dispatches tools or resends on completion rejection (%s)",
    async (kind) => {
      const sentinel = "private credential fixture";
      const scripted = scriptedModel([{ calls: mockTools }, { text: DONE }]).model;
      const model = new MockLanguageModelV4({
        provider: "test",
        modelId: "reject",
        doGenerate: async (opts) => {
          const result = await scripted.doGenerate(opts);
          if (kind !== "escaped secret") return result;
          return {
            ...result,
            content: [
              {
                type: "tool-call",
                toolCallId: "test",
                toolName: "read_file",
                input: '{"path":"\\u0070rivate credential fixture"}',
              },
            ],
          };
        },
      });
      const f = fixture(model, { ...reader, maskCredential: exactCredentialMask(sentinel) });
      if (kind !== "escaped secret") {
        const write = vi
          .spyOn(ResumeStore.prototype, "finishAttempt")
          .mockImplementationOnce(() => {
            throw new Error("fixture");
          });
        if (kind === "marker also unavailable")
          write.mockImplementationOnce(() => {
            throw new Error("fixture marker");
          });
      }
      await f.start();
      await f.until("error");
      expect(model.doGenerateCalls).toHaveLength(1);
      expect(f.workspace.calls).toEqual([]);
      const saved = rows(f);
      expect(saved).toMatchObject([
        {
          outcome: kind === "marker also unavailable" ? null : "failed",
          usage_json: null,
          result_json:
            kind === "marker also unavailable"
              ? null
              : '{"disposition":"completed_result_rejected"}',
        },
      ]);
      expect(JSON.stringify(saved)).not.toContain(sentinel);
      const input = f.engine.database.sqlite.prepare("SELECT * FROM resume_request_snapshot").all();
      expect(JSON.stringify(input)).not.toContain(sentinel);
    },
  );
});

it.each([
  ["worker", false, "format"],
  ["worker", false, "retry"],
  ["explore", true, "retry"],
] as const)(
  "holds %s Worker without terminal effects on a blocked %s %s",
  async (role, journal, path) => {
    vi.useFakeTimers();
    const answer = scriptedModel([{ text: "not a Worker result" }]).model;
    const complete = scriptedModel([{ text: DONE }]).model;
    let sent = 0;
    const model = new MockLanguageModelV4({
      doGenerate: async (options) => {
        if (++sent > 1) return complete.doGenerate(options);
        stopProjectBudget(f.engine, f.project.id);
        if (path === "retry")
          throw new APICallError({
            message: "fixture retry",
            url: "https://example.test",
            requestBodyValues: {},
            statusCode: 429,
            isRetryable: true,
            responseHeaders: { "retry-after-ms": "1" },
          });
        return answer.doGenerate(options);
      },
    });
    const f = fixture(model, { role, journalReadWorkers: journal, firstActivityMs: 9_000 });
    await f.start();
    await vi.advanceTimersByTimeAsync(8_000);
    expect(f.matching("session.budget_send_held")).toMatchObject([
      { payload: { reason: "budget_stop_requested", sessionId: f.row.id } },
    ]);
    expect(sent).toBe(1);
    if (journal) {
      expect(
        f.engine.database.sqlite
          .prepare("SELECT outcome FROM resume_model_attempt ORDER BY attempt")
          .all(),
      ).toEqual([{ outcome: "unknown" }]);
    }
    expect(f.matching("model.turn").filter((line) => line.actor.kind === "worker")).toHaveLength(
      path === "format" ? 1 : 0,
    );
    expect(f.state()).toBe(path === "format" ? "active" : "pending");
    expect(f.rowNow()?.finalizedAt).toBeNull();
    expect(f.workspace.order).toEqual([]);
    expect(f.matching(WORKER_FAILED)).toEqual([]);
    await expect(f.workers.prompt(f.row.id, "Do not admit this prompt")).rejects.toBeInstanceOf(
      WorkerPromptRejected,
    );
    if (role === "worker" && path === "format") {
      await f.workers.cancel(f.row.id, "Explicitly canceled");
      expect(f.state()).toBe("canceled");
    } else {
      await f.workers.shutdown();
      expect(f.workspace.order).toEqual([]);
      expect(f.state()).toBe("pending");
    }
  },
);

it("records definite non-send when the budget stops after journal reservation", async () => {
  const model = scriptedModel([{ text: DONE }]).model;
  const f = fixture(model, { role: "explore", journalReadWorkers: true });
  const reserve = ResumeStore.prototype.startJournalAttempt;
  vi.spyOn(ResumeStore.prototype, "startJournalAttempt").mockImplementation(function (
    this: ResumeStore,
    ...args
  ) {
    reserve.apply(this, args);
    stopProjectBudget(f.engine, f.project.id);
  });
  await f.start();
  await vi.waitFor(() => expect(f.matching("session.budget_send_held")).toHaveLength(1));
  expect(model.doGenerateCalls).toEqual([]);
  expect(
    f.engine.database.sqlite.prepare("SELECT outcome, result_json FROM resume_model_attempt").all(),
  ).toMatchObject([
    { outcome: "failed", result_json: JSON.stringify({ disposition: "not_sent_budget_stop" }) },
  ]);
  expect(f.matching("model.turn").filter((line) => line.actor.kind === "worker")).toEqual([]);
  await f.workers.shutdown();
  expect(f.workspace.order).toEqual([]);
});

it.each(["already stored", "shutdown flush"] as const)(
  "preserves the nonterminal budget hold after DB reopen (%s)",
  async (mode) => {
    vi.useFakeTimers();
    const dir = mkdtempSync(join(tmpdir(), "cow-budget-held-"));
    const databasePath = join(dir, "held.sqlite");
    const answer = scriptedModel([{ text: "format must be repaired" }]).model;
    const model = new MockLanguageModelV4({
      doGenerate: async (options) => {
        stopProjectBudget(f.engine, f.project.id);
        return answer.doGenerate(options);
      },
    });
    const f = fixture(model, {
      role: "explore",
      journalReadWorkers: true,
      ephemeralReadRuntime: true,
      databasePath,
      spec: { limits: { ...testRole("explore").limits, maxRunMinutes: 1 } },
    });
    const append = f.engine.log.append.bind(f.engine.log);
    let broken = mode === "shutdown flush";
    let attempts = 0;
    vi.spyOn(f.engine.log, "append").mockImplementation((entry) => {
      if (entry.type === "session.budget_send_held") {
        attempts++;
        if (broken) throw new Error("Synthetic hold storage failure");
      }
      return append(entry);
    });
    try {
      await f.start();
      await vi.advanceTimersByTimeAsync(0);
      expect(attempts).toBe(1);
      expect(f.matching("session.budget_send_held")).toHaveLength(broken ? 0 : 1);
      if (!broken) {
        f.clock.advance(31 * 60_000);
        await vi.advanceTimersByTimeAsync(31 * 60_000);
      }
      broken = false;
      expect(f.matching(WORKER_STALE)).toEqual([]);
      expect(f.state()).toBe("active");
      await f.workers.shutdown();
      expect(f.workspace.order).toEqual([]);
      await f.engine.close();
      const reopened = new Engine({
        databasePath,
        workers: new FakeWorkers(),
        repo: unconnectedRepo,
        recoverEphemeralReadRuntime: true,
        clock: f.clock,
        models: { quiet: { model: scriptedModel([]).model } },
        defaults: { coordinator: "quiet", orchestrator: "quiet" },
      });
      try {
        await reopened.recoverBoardDispatches();
        expect(reopened.board.getSession(f.row.id)).toMatchObject({
          state: "active",
          finalizedAt: null,
        });
        expect(
          reopened.log.list({ sessionId: f.row.id, types: ["session.budget_send_held"] }),
        ).toHaveLength(1);
        expect(
          reopened.log.list({
            sessionId: f.row.id,
            types: ["session.read_stop_pending", "session.read_runtime_interrupted"],
          }),
        ).toEqual([]);
      } finally {
        await reopened.close();
      }
    } finally {
      await f.engine.close();
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

it("continues shutdown when one Worker budget-hold lookup fails", async () => {
  const question = JSON.stringify({
    status: "needs_input",
    summary: "Fixture input needed.",
    questions: ["Which option?"],
  });
  const f = fixture(scriptedModel([{ text: question }, { text: question }]).model, {
    role: "explore",
  });
  const { board, log } = f.engine;
  const second = board.createSession(
    {
      issueId: f.issue.id,
      workerId: f.row.workerId,
      roleId: "explore",
      model: f.request.model,
      effort: f.row.effort,
      trigger: "worker_call",
      directiveCommentId: null,
      writes: false,
      branch: null,
      state: "pending",
    },
    {
      threadId: f.issue.threadId,
      actor: { kind: "orchestrator", id: f.orchestrator.id },
      trust: "relay",
    },
  );
  await f.start();
  await f.until("awaitingInput");
  await f.workers.start({ ...f.request, sessionId: second.id });
  await vi.waitFor(() => expect(board.getSession(second.id)?.state).toBe("awaitingInput"));
  const list = log.list.bind(log);
  const lookup = vi.spyOn(log, "list").mockImplementation((query) => {
    if (query?.sessionId === f.row.id && query.types?.includes("session.budget_send_held"))
      throw new Error("Synthetic hold lookup failure");
    return list(query);
  });
  const warning = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    await f.workers.shutdown();
    expect(f.state()).toBe("awaitingInput");
    expect(board.getSession(second.id)?.state).toBe("canceled");
    expect(f.workspace.order).toEqual(["stopAll"]);
    expect(warning).toHaveBeenCalledWith(
      "Could not confirm Worker budget hold at shutdown; cancellation skipped.",
    );
  } finally {
    lookup.mockRestore();
    await f.engine.close();
  }
  expect(log.isOpen).toBe(false);
});

it("does not count time held for budget as a run-limit cancellation", async () => {
  const answer = scriptedModel([{ text: "format must be repaired" }]).model;
  const model = new MockLanguageModelV4({
    doGenerate: async (options) => {
      stopProjectBudget(f.engine, f.project.id);
      return answer.doGenerate(options);
    },
  });
  const f = fixture(model, {
    role: "explore",
    journalReadWorkers: true,
    spec: { limits: { ...testRole("explore").limits, maxRunMinutes: 1 } },
  });
  await f.start();
  await vi.waitFor(() => expect(f.matching("session.budget_send_held")).toHaveLength(1));
  f.clock.advance(60_001);
  await f.workers.cancel(f.row.id, "Explicit cancellation after a budget hold.");
  expect(f.state()).toBe("canceled");
  expect(f.matching("session.run_limit")).toEqual([]);
});

it("expires the reserved budget hold at normal start for stale, reboot, and shutdown", async () => {
  vi.useFakeTimers();
  const dir = mkdtempSync(join(tmpdir(), "cow-budget-reservation-start-"));
  const snapshot = join(dir, "reopen.sqlite");
  const blocker = gate();
  const model = deferredModel(blocker.waiting);
  const f = fixture(model, {
    role: "explore",
    ephemeralReadRuntime: true,
    databasePath: join(dir, "original.sqlite"),
    spec: { limits: { ...testRole("explore").limits, maxRunMinutes: 120 } },
  });
  try {
    recordBudgetHold(
      f.engine.log,
      {
        projectId: f.project.id,
        threadId: f.issue.threadId,
        actor: { kind: "orchestrator", id: f.orchestrator.id },
        trust: "relay",
      },
      f.row.id,
      f.issue.id,
      "budget_stop_unconfirmed",
    );
    await f.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(model.doGenerateCalls).toHaveLength(1);
    // The adapter is intentionally blocked before its first response.
    f.engine.board.setSessionState(f.row.id, "active", {
      projectId: f.project.id,
      threadId: f.issue.threadId,
      actor: { kind: "worker", id: f.row.workerId },
      trust: "relay",
    });
    expect(f.state()).toBe("active");
    f.engine.database.sqlite.prepare("VACUUM INTO ?").run(snapshot);
    const stop = vi.fn(async () => {});
    const reopened = new Engine({
      databasePath: snapshot,
      workers: new FakeWorkers(),
      repo: unconnectedRepo,
      recoverEphemeralReadRuntime: true,
      stopRecoveredRead: stop,
      clock: f.clock,
      models: { quiet: { model: scriptedModel([]).model } },
      defaults: { coordinator: "quiet", orchestrator: "quiet" },
    });
    try {
      await reopened.recoverBoardDispatches();
      expect(reopened.board.getSession(f.row.id)?.state).toBe("error");
      expect(stop).toHaveBeenCalledOnce();
    } finally {
      await reopened.close();
    }
    f.clock.advance(31 * 60_000);
    await vi.advanceTimersByTimeAsync(31 * 60_000);
    expect(f.matching(WORKER_STALE)).toHaveLength(1);
    await f.workers.shutdown();
    expect(f.state()).toBe("canceled");
    expect(f.workspace.order).toEqual(["stopAll"]);
  } finally {
    blocker.open();
    await f.engine.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it("keeps the write session nonterminal when its finalization correction hits the budget stop", async () => {
  const model = scriptedModel([{ text: DONE }]).model;
  const afterCorrection = vi.fn();
  const f = fixture(model, {
    finalizer: {
      finalize: async (_id, _outcome, control) => {
        stopProjectBudget(f.engine, f.project.id);
        if (!control?.repair) throw new Error("Missing fixture correction");
        await control.repair("Correct the file.");
        afterCorrection();
        return { branch: WRITER_BRANCH, headSha: "e".repeat(40), filesChanged: ["checked.txt"] };
      },
    },
  });
  await f.start();
  await vi.waitFor(() => expect(f.matching("session.budget_send_held")).toHaveLength(1));
  expect(afterCorrection).not.toHaveBeenCalled();
  expect(model.doGenerateCalls).toHaveLength(1);
  expect(f.workspace.order).toEqual(["stopAll"]);
  expect(f.rowNow()?.finalizedAt).toBeNull();
  expect(f.matching(WORKER_COMPLETED)).toEqual([]);
  expect(f.matching(WORKER_FAILED)).toEqual([]);
  await f.workers.shutdown();
  expect(f.workspace.order).toEqual(["stopAll"]);
});

it.each(["retry", "shutdown"] as const)(
  "retains the in-memory hold after storage failure (%s)",
  async (mode) => {
    vi.useFakeTimers();
    const answer = scriptedModel([{ text: "format must be repaired" }]).model;
    const model = new MockLanguageModelV4({
      doGenerate: async (options) => {
        stopProjectBudget(f.engine, f.project.id);
        return answer.doGenerate(options);
      },
    });
    const f = fixture(model, { role: "explore", journalReadWorkers: true });
    const append = f.engine.log.append.bind(f.engine.log);
    let broken = true;
    let attempts = 0;
    vi.spyOn(f.engine.log, "append").mockImplementation((entry) => {
      if (entry.type === "session.budget_send_held") {
        attempts++;
        if (broken) throw new Error("Synthetic hold storage failure");
      }
      return append(entry);
    });
    await f.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(attempts).toBe(1);
    expect(f.matching("session.budget_send_held")).toEqual([]);
    f.clock.advance(31 * 60_000);
    await vi.advanceTimersByTimeAsync(31 * 60_000);
    expect(f.matching(WORKER_STALE)).toEqual([]);
    expect(f.state()).toBe("active");
    expect(attempts).toBeGreaterThan(1);
    if (mode === "retry") {
      broken = false;
      await vi.advanceTimersByTimeAsync(1_000);
      expect(f.matching("session.budget_send_held")).toHaveLength(1);
    }
    await f.workers.shutdown();
    expect(f.state()).toBe("active");
    expect(f.workspace.order).toEqual([]);
    expect(model.doGenerateCalls).toHaveLength(1);
  },
);

// COW-264 3B1: real budget commit with mocked Runner and model transports.
it.each([
  "soft",
  "soft-tool",
  "soft-active-tool",
  "write-soft",
  "write-hard",
  "hard",
  "grace expiry",
  "hold-write-failed",
] as const)("fences Worker runtime at a committed project stop (%s)", async (kind) => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "performance"] });
  const pending = gate();
  const toolPending = gate();
  const toolTurn = kind === "soft-tool" || kind === "soft-active-tool";
  const answer = scriptedModel([
    toolTurn ? { calls: [{ name: "read_file", input: { path: "src/a.ts" } }] } : { text: DONE },
  ]).model;
  const model = new MockLanguageModelV4({
    doGenerate: async (options) => {
      await pending.waiting;
      return answer.doGenerate(options);
    },
  });
  const writes = kind === "write-soft" || kind === "write-hard";
  const startsSoft =
    kind === "soft" || kind === "write-soft" || toolTurn || kind === "grace expiry";
  const f = fixture(model, { role: writes ? "worker" : "explore", spec: { tools: ["read_file"] } });
  if (kind === "soft-active-tool")
    f.workspace.run = () => toolPending.waiting.then(() => ({ ok: true }));
  const { board, log, database } = f.engine;
  const db = database.sqlite;
  const rows = () =>
    db
      .prepare(
        "SELECT state, generation FROM project_budget_session_hold WHERE project_id=? AND session_id=?",
      )
      .all(f.project.id, f.row.id);
  const settings = {
    ...f.project.settings,
    budget: {
      mode: startsSoft ? "soft" : "hard",
      allowance: 10,
      unit: "usd",
      maxPercent: 95,
      graceMinutes: 1,
      resetCron: "0 0 * * *",
    },
  };
  db.prepare("UPDATE project SET settings=? WHERE id=?").run(
    JSON.stringify(settings),
    f.project.id,
  );
  const detach = attachProjectBudgetMonitoring(board, database, log, f.clock, (id, hard) =>
    f.workers.requestBudgetStop(id, hard),
  );
  const aborted = vi.fn(() => rows());
  if (kind === "hold-write-failed") {
    db.exec(`CREATE TEMP TRIGGER deny_hold BEFORE INSERT ON project_budget_session_hold
        BEGIN SELECT RAISE(ABORT, 'fixture write failure'); END`);
  }
  try {
    await f.start();
    await vi.waitFor(() => expect(model.doGenerateCalls).toHaveLength(1));
    f.workspace.prepareSignals[0]?.addEventListener("abort", aborted);
    if (kind === "soft-active-tool") {
      pending.open();
      await vi.waitFor(() => expect(f.workspace.calls).toHaveLength(1));
    }
    log.appendModelTurn({
      projectId: f.project.id,
      threadId: null,
      actor: { kind: "coordinator", id: f.engine.system.id },
      trust: "relay",
      payload: { costUsd: startsSoft ? 9.5 : 10, inputTokens: 1, outputTokens: 1 },
    });
    if (startsSoft) {
      expect(aborted).not.toHaveBeenCalled();
      expect(f.workers.hasProjectBudgetFinishing(f.project.id)).toBe(true);
    }
    if (writes) expect(rows()).toEqual([{ state: "requested", generation: 1 }]);
    if (kind === "grace expiry") {
      expect(rows()).toEqual([{ state: "requested", generation: 1 }]);
      vi.spyOn(f.engine, "hasProjectBudgetFinishing").mockImplementation((id) =>
        f.workers.hasProjectBudgetFinishing(id),
      );
      const app = createApi(f.engine, { tokens: [{ token: "fixture", personId: f.owner.id }] });
      const path = `/api/projects/${f.project.id}/budget`;
      const headers = { Authorization: "Bearer fixture", "Content-Type": "application/json" };
      const before = await (await app.request(path, { headers })).json();
      const raised = await app.request(path, {
        method: "PUT",
        headers,
        body: JSON.stringify({
          config: { ...settings.budget, allowance: 20 },
          previous: before.config,
        }),
      });
      expect(raised.status).toBe(200);
      const body = JSON.stringify({
        causeSeq: before.stop.causeSeq,
        requestedAt: before.stop.requestedAt,
        confirmedUnknownCalls: before.usage.unknownCalls,
        confirmedUnconfirmedSessions: 1,
      });
      const resume = () => app.request(path + "/resume", { method: "POST", headers, body });
      f.clock.advance(65_000);
      const early = await resume();
      expect(early.status).toBe(409);
      expect(await early.json()).toMatchObject({ reason: "grace_finishing" });
      expect(aborted).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(65_000);
      expect(
        db
          .prepare("SELECT reason FROM project_budget_stop_phase WHERE project_id=?")
          .get(f.project.id),
      ).toEqual({ reason: "grace_expired" });
      expect(aborted).toHaveBeenCalledOnce();
      expect((await resume()).status).toBe(200);
    }
    if (!startsSoft || kind === "grace expiry")
      expect(aborted.mock.results[0]?.value).toEqual(
        kind === "hold-write-failed" ? [] : [{ state: "requested", generation: 1 }],
      );
    pending.open();
    toolPending.open();
    await vi.waitFor(() => expect(f.matching("session.budget_send_held")).toHaveLength(1));
    if (kind !== "soft-tool")
      expect(rows()).toEqual(
        kind === "hold-write-failed"
          ? []
          : [{ state: kind === "soft" ? "preserved" : "requested", generation: 1 }],
      );
    expect(f.workspace.calls).toHaveLength(kind === "soft-active-tool" ? 1 : 0);
    expect(f.rowNow()?.finalizedAt).toBeNull();
    expect(f.workspace.order).toEqual([]);
    expect(model.doGenerateCalls).toHaveLength(1);
    expect(f.matching(WORKER_COMPLETED)).toEqual([]);
    expect(f.matching(WORKER_FAILED)).toEqual([]);
  } finally {
    pending.open();
    toolPending.open();
    detach();
    await f.workers.shutdown();
  }
});

it.each([
  "stop proof",
  "persistent unknown generation hold",
  "API resume synthesizes hold",
] as const)("keeps a live read checkout fenced after reboot with %s", async (basis) => {
  const dir = mkdtempSync(join(tmpdir(), "cow-budget-stop-reboot-"));
  const databasePath = join(dir, "ledger.sqlite");
  const pending = gate();
  const model = deferredModel(pending.waiting);
  const f = fixture(model, { role: "explore", ephemeralReadRuntime: true, databasePath });
  try {
    await f.start();
    await vi.waitFor(() => expect(model.doGenerateCalls).toHaveLength(1));
    // Simulate the crash window right after the first stop committed.
    stopProjectBudget(f.engine, f.project.id);
    expect(f.matching("session.budget_send_held")).toEqual([]);
    const { sqlite } = f.engine.database;
    const holds = () =>
      sqlite.prepare("SELECT generation, state FROM project_budget_session_hold").all();
    expect(holds()).toEqual([]);
    if (basis === "persistent unknown generation hold") {
      sqlite.prepare("DELETE FROM read_worker_owner WHERE session_id=?").run(f.row.id);
      sqlite
        .prepare(
          "INSERT INTO project_budget_stop_phase VALUES (?, 'cancel_requested', 'hard_threshold', 0, ?)",
        )
        .run(f.project.id, f.clock.iso());
      const confirm = requestRuntimeHold(f.engine.log, f.project.id, f.row.id, false);
      confirm?.();
      expect(holds()).toEqual([{ generation: null, state: "requested" }]);
      sqlite.prepare("DELETE FROM project_budget_stop WHERE project_id=?").run(f.project.id);
      expect(holds()).toEqual([{ generation: null, state: "requested" }]);
    }
    if (basis === "API resume synthesizes hold") {
      sqlite
        .prepare("UPDATE project SET settings=json_set(settings,'$.budget',json(?)) WHERE id=?")
        .run(JSON.stringify({ unit: "usd", allowance: 20, resetCron: "0 0 * * *" }), f.project.id);
      const app = createApi(f.engine, { tokens: [{ token: "fixture", personId: f.owner.id }] });
      const url = `/api/projects/${f.project.id}/budget`;
      const headers = { Authorization: "Bearer fixture", "Content-Type": "application/json" };
      const view = await (await app.request(url, { headers })).json();
      const response = await app.request(url + "/resume", {
        method: "POST",
        headers,
        body: JSON.stringify({
          causeSeq: view.stop.causeSeq,
          requestedAt: view.stop.requestedAt,
          confirmedUnknownCalls: view.usage.unknownCalls,
          confirmedUnconfirmedSessions: 1,
        }),
      });
      expect(response.status).toBe(200);
      expect(holds()).toEqual([{ generation: 1, state: "requested" }]);
      expect(sqlite.prepare("SELECT * FROM project_budget_stop").all()).toEqual([]);
    }
    await f.engine.close();

    const stopRecoveredRead = vi.fn(async () => {
      throw new Error("must not enter cleanup");
    });
    const gateway = new FakeWorkers();
    const reopened = new Engine({
      databasePath,
      workers: gateway,
      repo: unconnectedRepo,
      recoverEphemeralReadRuntime: true,
      stopRecoveredRead,
      clock: f.clock,
      models: { quiet: { model: scriptedModel([]).model } },
      defaults: { coordinator: "quiet", orchestrator: "quiet" },
    });
    try {
      await reopened.recoverBoardDispatches();
      expect(stopRecoveredRead).not.toHaveBeenCalled();
      expect(reopened.board.getSession(f.row.id)).toMatchObject({ finalizedAt: null });
      expect(
        reopened.log.list({
          sessionId: f.row.id,
          types: [
            "session.read_stop_pending",
            "session.read_runtime_interrupted",
            "session.canceled",
          ],
        }),
      ).toEqual([]);
    } finally {
      await reopened.close();
    }
  } finally {
    pending.open();
    await f.engine.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it.each(["hold-row", "workspace-proof"] as const)(
  "refuses worker_cancel after reboot with a budget-held read (%s)",
  async (evidence) => {
    const dir = mkdtempSync(join(tmpdir(), "cow-budget-stop-cancel-"));
    const databasePath = join(dir, "ledger.sqlite");
    const pending = gate();
    const model = deferredModel(pending.waiting);
    const f = fixture(model, { role: "explore", ephemeralReadRuntime: true, databasePath });
    try {
      await f.start();
      await vi.waitFor(() => expect(model.doGenerateCalls).toHaveLength(1));
      stopProjectBudget(f.engine, f.project.id);
      if (evidence === "hold-row") {
        const { sqlite } = f.engine.database;
        sqlite
          .prepare(
            "INSERT INTO project_budget_stop_phase VALUES (?, 'cancel_requested', 'hard_threshold', 0, ?)",
          )
          .run(f.project.id, f.clock.iso());
        sqlite
          .prepare(`INSERT INTO project_budget_session_hold
            (project_id, session_id, generation, state, cause_seq, requested_at)
            SELECT project_id, ?, 1, 'requested', cause_seq, requested_at
            FROM project_budget_stop WHERE project_id=?`)
          .run(f.row.id, f.project.id);
      }
      await f.engine.close();

      const stopRecoveredRead = vi.fn(async () => {});
      const reopened = new Engine({
        databasePath,
        repo: unconnectedRepo,
        recoverEphemeralReadRuntime: true,
        stopRecoveredRead,
        readOnlyWorkers: {
          workspace: () => new FakeWorkspace(),
          requireStart: () => {},
        },
        clock: f.clock,
        models: { quiet: { model: scriptedModel([]).model } },
        defaults: { coordinator: "quiet", orchestrator: "quiet" },
      });
      try {
        await reopened.recoverBoardDispatches();
        const before = reopened.board.getSession(f.row.id);
        expect(before).toMatchObject({ finalizedAt: null });
        const result = await reopened.tools.run(
          {
            agent: { kind: "orchestrator", id: f.orchestrator.id },
            layer: "orchestrator",
            projectId: f.project.id,
            threadId: f.issue.threadId,
            triggerEventId:
              reopened.log.list({ types: ["session.started"], sessionId: f.row.id })[0]?.line.id ??
              reopened.ids.next("evt"),
          },
          "worker_cancel",
          { sessionId: f.row.id, reason: "Fixture cancellation." },
          "budget_held_cancel",
        );
        expect(result).toMatchObject({
          ok: false,
          error: { code: "conflict", message: "budget_stop_requested" },
        });
        expect(stopRecoveredRead).not.toHaveBeenCalled();
        expect(reopened.board.getSession(f.row.id)).toEqual(before);
      } finally {
        await reopened.close();
      }
    } finally {
      pending.open();
      await f.engine.close();
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

it.each(["in-flight stop", "queued retry", "before dispatch"] as const)(
  "keeps an open read when the project stops during recovery (%s)",
  async (mode) => {
    const pending = gate();
    const entered = gate();
    const complete = gate();
    const model = deferredModel(pending.waiting);
    const f = fixture(model, { role: "explore", ephemeralReadRuntime: true });
    const stop = vi.fn(async () => {
      entered.open();
      if (mode === "queued retry" && stop.mock.calls.length === 1)
        throw new Error("Fixture stop not acknowledged.");
      if (mode === "in-flight stop") await complete.waiting;
    });
    let recovery: ReturnType<typeof recoverLostReadRuntimes> | undefined;
    try {
      await f.start();
      await vi.waitFor(() => expect(model.doGenerateCalls).toHaveLength(1));
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const { board, log, system } = f.engine;
      board.setSessionState(f.row.id, "active", {
        projectId: f.project.id,
        threadId: f.issue.threadId,
        actor: { kind: "worker", id: f.row.workerId },
        trust: "relay",
      });
      const before = board.getSession(f.row.id);
      expect(before?.state).toBe("active");
      recovery = recoverLostReadRuntimes(board, log, system.id, stop);
      if (mode !== "before dispatch") await entered.waiting;
      if (mode === "queued retry") await recovery.firstPass;
      stopProjectBudget(f.engine, f.project.id);
      expect(
        f.engine.database.sqlite.prepare("SELECT * FROM project_budget_session_hold").all(),
      ).toEqual([]);
      complete.open();
      await recovery.firstPass;
      await vi.advanceTimersByTimeAsync(700);
      expect(stop).toHaveBeenCalledTimes(mode === "before dispatch" ? 0 : 1);
      expect(board.getSession(f.row.id)).toEqual(before);
      expect(f.matching("session.read_stop_pending")).toHaveLength(1);
      expect(f.matching("session.read_runtime_lost")).toEqual([]);
      expect(f.matching(WORKER_COMPLETED)).toEqual([]);
      expect(f.matching(WORKER_FAILED)).toEqual([]);
    } finally {
      recovery?.close();
      complete.open();
      pending.open();
      vi.useRealTimers();
      await f.engine.close();
    }
  },
);

it.each([
  "requested",
  "preserved",
  "old finished",
  "stale",
  "no handler",
  "failed stop",
  "changed generation",
  "approved",
  "running",
  "missing owner",
  "smaller generation",
  "null generation",
  "timeout",
  "new stop",
] as const)(
  "owner cancels a budget-held read across two restarts only with proven stop (%s)",
  async (mode) => {
    const dir = mkdtempSync(join(tmpdir(), "cow-held-owner-cancel-"));
    const databasePath = join(dir, "ledger.sqlite");
    const pending = gate();
    const model = deferredModel(pending.waiting);
    const f = fixture(model, { role: "explore", ephemeralReadRuntime: true, databasePath });
    let reopened: Engine | undefined;
    try {
      await f.start();
      await vi.waitFor(() => expect(model.doGenerateCalls).toHaveLength(1));
      stopProjectBudget(f.engine, f.project.id);
      const { sqlite } = f.engine.database;
      sqlite
        .prepare(
          "INSERT INTO project_budget_stop_phase VALUES (?, 'cancel_requested', 'hard_threshold', 0, ?)",
        )
        .run(f.project.id, f.clock.iso());
      if (mode === "null generation")
        sqlite.prepare("DELETE FROM read_worker_owner WHERE session_id=?").run(f.row.id);
      if (mode === "smaller generation")
        sqlite
          .prepare("UPDATE read_worker_owner SET generation=2 WHERE session_id=?")
          .run(f.row.id);
      const confirm = requestRuntimeHold(f.engine.log, f.project.id, f.row.id, false);
      if (mode === "preserved" || mode === "old finished") confirm?.();
      if (mode === "old finished")
        sqlite
          .prepare("UPDATE read_worker_owner SET phase='finished' WHERE session_id=?")
          .run(f.row.id);
      sqlite.prepare("DELETE FROM project_budget_stop WHERE project_id=?").run(f.project.id);
      await f.engine.close();
      const stop = vi.fn(async () => {
        if (mode === "failed stop") throw new Error("unconfirmed");
        if (mode === "timeout") await new Promise<void>(() => {});
        if (mode === "new stop" && reopened) stopProjectBudget(reopened, f.project.id);
        if (mode === "changed generation")
          reopened?.database.sqlite
            .prepare("UPDATE read_worker_owner SET generation=generation+1 WHERE session_id=?")
            .run(f.row.id);
      });
      const workspace = new FakeWorkspace();
      const nextModel = scriptedModel([{ text: DONE }]).model;
      const options = {
        databasePath,
        repo: unconnectedRepo,
        recoverEphemeralReadRuntime: true,
        ...(mode === "no handler" ? {} : { stopRecoveredRead: stop }),
        readOnlyWorkers: { workspace: () => workspace, requireStart: () => {} },
        clock: f.clock,
        models: { quiet: { model: scriptedModel([]).model }, "test-model": { model: nextModel } },
        defaults: { coordinator: "quiet", orchestrator: "quiet" },
      };
      reopened = new Engine(options);
      await reopened.close();
      reopened = new Engine(options);
      await reopened.recoverBoardDispatches();
      const db = reopened.database.sqlite;
      if (mode === "approved")
        db.prepare(
          "UPDATE read_worker_owner SET phase='approved',expires_at=NULL WHERE session_id=?",
        ).run(f.row.id);
      if (mode === "stale")
        reopened.board.setSessionState(f.row.id, "stale", {
          projectId: f.project.id,
          threadId: f.issue.threadId,
          actor: { kind: "system", id: reopened.system.id },
          trust: "relay",
        });
      const hold = db.prepare("SELECT * FROM project_budget_session_hold").get() as {
        state: string;
        cause_seq: number;
        requested_at: string;
        generation: number;
      };
      expect(hold.generation).toBe(
        mode === "null generation" ? null : mode === "smaller generation" ? 2 : 1,
      );
      expect(
        db.prepare("SELECT generation FROM read_worker_owner WHERE session_id=?").get(f.row.id),
      ).toEqual(
        mode === "null generation"
          ? undefined
          : { generation: mode === "smaller generation" ? 4 : mode === "old finished" ? 1 : 3 },
      );
      if (mode === "running")
        db.prepare(
          "UPDATE read_worker_owner SET phase='running',expires_at=NULL WHERE session_id=?",
        ).run(f.row.id);
      if (mode === "missing owner") {
        // Synthetic malformed fixture only; normal SQLite foreign keys forbid this change.
        db.pragma("foreign_keys = OFF");
        db.prepare("DELETE FROM read_worker_owner WHERE session_id=?").run(f.row.id);
        db.pragma("foreign_keys = ON");
      }
      if (mode === "smaller generation")
        db.prepare("UPDATE read_worker_owner SET generation=1 WHERE session_id=?").run(f.row.id);

      const foreign = reopened.addPerson({ handle: "other", displayName: "Other" });
      const app = createApi(reopened, {
        tokens: [
          { token: "owner", personId: f.owner.id },
          { token: "other", personId: foreign.id },
        ],
      });
      const path = `/api/projects/${f.project.id}/budget`;
      const headers = { Authorization: "Bearer owner", "Content-Type": "application/json" };
      const body = JSON.stringify({
        causeSeq: hold.cause_seq,
        requestedAt: hold.requested_at,
        state: hold.state,
      });
      const cancel = (token = "owner", payload = body) =>
        app.request(path + `/held/${f.row.id}/cancel`, {
          method: "POST",
          headers: { ...headers, Authorization: `Bearer ${token}` },
          body: payload,
        });
      const listed = await (await app.request(path, { headers })).json();
      expect(listed.heldSessions).toContainEqual(
        expect.objectContaining({ sessionId: f.row.id, state: hold.state, writes: false }),
      );
      expect((await cancel("other")).status).toBe(403);
      expect(
        (
          await cancel(
            "owner",
            JSON.stringify({ ...JSON.parse(body), causeSeq: hold.cause_seq + 1 }),
          )
        ).status,
      ).toBe(409);
      expect(stop).not.toHaveBeenCalled();
      const before = reopened.board.getSession(f.row.id);
      const shouldCancel = ["requested", "preserved", "stale", "old finished"].includes(mode);
      if (shouldCancel) {
        const statuses = (await Promise.all([cancel(), cancel()])).map((r) => r.status).sort();
        expect(statuses).toEqual([200, 409]);
      } else expect((await cancel()).status).toBe(409);
      if (shouldCancel) {
        expect(reopened.board.getSession(f.row.id)?.state).toBe("canceled");
        if (mode === "old finished") expect(stop).not.toHaveBeenCalled();
        expect(
          db.prepare("SELECT phase FROM read_worker_owner WHERE session_id=?").get(f.row.id),
        ).toEqual({ phase: "finished" });
        const tool = await reopened.tools.run(
          {
            agent: { kind: "orchestrator", id: f.orchestrator.id },
            layer: "orchestrator",
            projectId: f.project.id,
            threadId: f.issue.threadId,
            triggerEventId:
              reopened.log.list({ types: ["session.started"], sessionId: f.row.id })[0]?.line.id ??
              reopened.ids.next("evt"),
          },
          "worker_cancel",
          { sessionId: f.row.id, reason: "Fixture cancellation." },
          "held_cancel_after_owner",
        );
        expect(tool).toMatchObject({
          ok: false,
          error: { code: "conflict", message: "budget_stop_requested" },
        });
      } else expect(reopened.board.getSession(f.row.id)).toEqual(before);
      expect(db.prepare("SELECT * FROM project_budget_session_hold").get()).toEqual(hold);
      expect(workspace.calls).toEqual([]);
      expect(workspace.order).toEqual([]);
      expect(
        reopened.log.list({ sessionId: f.row.id, types: [WORKER_COMPLETED, WORKER_FAILED] }),
      ).toEqual([]);
      if (["timeout", "no handler", "failed stop"].includes(mode)) {
        const retry = vi.fn(async () => {});
        reopened.registerRecoveredReadStop(retry);
        expect((await cancel()).status).toBe(200);
        expect(retry).toHaveBeenCalledOnce();
        expect(reopened.board.getSession(f.row.id)?.state).toBe("canceled");
      }
      if (shouldCancel) {
        const meta = {
          projectId: f.project.id,
          threadId: f.issue.threadId,
          actor: { kind: "human" as const, id: f.owner.id },
          trust: "principal" as const,
        };
        await reopened.prepareIssueDelegate(f.issue, f.row.workerId, meta).run();
        await vi.waitFor(() => expect(nextModel.doGenerateCalls).toHaveLength(1));
        expect(reopened.board.listSessions(f.issue.id)).toHaveLength(2);
        expect(reopened.board.getSession(f.row.id)?.state).toBe("canceled");
      }
    } finally {
      pending.open();
      await reopened?.close();
      await f.engine.close();
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

it.each(["preserved", "requested"] as const)(
  "cancels a same-boot held read and starts a fresh Worker (%s)",
  async (kind) => {
    const pending = gate(),
      workspace = new FakeWorkspace();
    const answer = scriptedModel([{ text: DONE }, { text: DONE }]).model;
    const model = new MockLanguageModelV4({
      doGenerate: async (options) => {
        await pending.waiting;
        return answer.doGenerate(options);
      },
    });
    const stop = vi.fn(async () => {});
    const engine = new Engine({
      databasePath: ":memory:",
      repo: unconnectedRepo,
      clock: new ManualClock("2026-01-01T00:00:00Z"),
      models: { quiet: { model: scriptedModel([]).model }, "test-model": { model } },
      defaults: { coordinator: "quiet", orchestrator: "quiet" },
      readOnlyWorkers: { workspace: () => workspace, requireStart: () => {} },
      stopRecoveredRead: stop,
    });
    const owner = engine.addPerson({ handle: "owner", displayName: "Owner" });
    const budget = {
      unit: "usd",
      allowance: 10,
      mode: kind === "preserved" ? "soft" : "hard",
      resetCron: "0 0 * * *",
    } as const;
    const project = engine.createProject({
      key: "HELD",
      name: "Held",
      ownerId: owner.id,
      settings: { budget, repo: "example/workspace" },
    });
    const worker = engine.addWorker(testRole("explore"));
    const meta = {
      projectId: project.id,
      threadId: null,
      actor: { kind: "human" as const, id: owner.id },
      trust: "principal" as const,
    };
    const issue = engine.board.createIssue(
      { projectId: project.id, threadId: null, title: "Held read", description: "Read." },
      meta,
    );
    const app = createApi(engine, { tokens: [{ token: "owner", personId: owner.id }] });
    const path = `/api/projects/${project.id}/budget`,
      headers = { Authorization: "Bearer owner", "Content-Type": "application/json" };
    const req = (method: string, suffix = "", body?: unknown) =>
      app.request(path + suffix, {
        method,
        headers,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    try {
      await engine.recoverBoardDispatches();
      await engine.prepareIssueDelegate(issue, worker.id, meta).run();
      await vi.waitFor(() => expect(model.doGenerateCalls).toHaveLength(1));
      const first = engine.board.listSessions(issue.id)[0];
      if (!first) throw new Error("Missing fixture session");
      engine.log.appendModelTurn({
        ...meta,
        actor: { kind: "coordinator", id: engine.system.id },
        trust: "relay",
        payload: { costUsd: kind === "preserved" ? 9.8 : 10 },
      });
      pending.open();
      const db = engine.database.sqlite;
      await vi.waitFor(() =>
        expect(db.prepare("SELECT state FROM project_budget_session_hold").get()).toEqual({
          state: kind,
        }),
      );
      await vi.waitFor(() => expect(engine.hasProjectBudgetFinishing(project.id)).toBe(false));
      const view = await (await req("GET")).json();
      const held = view.heldSessions[0];
      const cancelBody = {
        causeSeq: held.causeSeq,
        requestedAt: held.requestedAt,
        state: held.state,
      };
      const suffix = `/held/${first.id}/cancel`;
      expect((await req("POST", suffix, cancelBody)).status).toBe(409);
      expect(stop).not.toHaveBeenCalled();
      expect(
        (await req("PUT", "", { config: { ...budget, allowance: 20 }, previous: view.config }))
          .status,
      ).toBe(200);
      expect(
        (
          await req("POST", "/resume", {
            causeSeq: view.stop.causeSeq,
            requestedAt: view.stop.requestedAt,
            confirmedUnknownCalls: view.usage.unknownCalls,
            confirmedUnconfirmedSessions: kind === "requested" ? 1 : 0,
          })
        ).status,
      ).toBe(200);
      expect((await req("POST", suffix, cancelBody)).status).toBe(200);
      expect(stop).toHaveBeenCalledTimes(kind === "requested" ? 1 : 0);
      expect(engine.board.getSession(first.id)?.state).toBe("canceled");
      expect(engine.board.countWorkerSlots(worker.id)).toBe(0);
      expect(workspace.order).toEqual([]);
      await engine.prepareIssueDelegate(issue, worker.id, meta).run();
      await vi.waitFor(() => expect(model.doGenerateCalls).toHaveLength(2));
      expect(engine.board.listSessions(issue.id)).toHaveLength(2);
      expect(engine.board.getSession(first.id)?.state).toBe("canceled");
    } finally {
      pending.open();
      await engine.close();
    }
  },
);

it("lists held writes but rejects owner cancellation and cross-project sessions", async () => {
  const pending = gate(),
    f = fixture(deferredModel(pending.waiting), { role: "worker" });
  try {
    await f.start();
    stopProjectBudget(f.engine, f.project.id);
    const db = f.engine.database.sqlite;
    db.prepare(
      "INSERT INTO project_budget_stop_phase VALUES (?, 'cancel_requested', 'hard_threshold', 0, ?)",
    ).run(f.project.id, f.clock.iso());
    requestRuntimeHold(f.engine.log, f.project.id, f.row.id, true);
    db.prepare("DELETE FROM project_budget_stop WHERE project_id=?").run(f.project.id);
    const another = f.engine.createProject({ key: "SECOND", name: "Second", ownerId: f.owner.id });
    const api = createApi(f.engine, { tokens: [{ token: "owner", personId: f.owner.id }] });
    const path = `/api/projects/${f.project.id}/budget`,
      headers = { Authorization: "Bearer owner", "Content-Type": "application/json" };
    const view = await (await api.request(path, { headers })).json();
    const held = view.heldSessions[0];
    expect(held).toMatchObject({ sessionId: f.row.id, writes: true, state: "requested" });
    const body = JSON.stringify({
      causeSeq: held.causeSeq,
      requestedAt: held.requestedAt,
      state: held.state,
    });
    const cancel = (projectId: string) =>
      api.request(`/api/projects/${projectId}/budget/held/${f.row.id}/cancel`, {
        method: "POST",
        headers,
        body,
      });
    const before = f.engine.board.getSession(f.row.id);
    expect(await (await cancel(f.project.id)).json()).toMatchObject({
      reason: "write_cancel_unavailable",
    });
    expect((await cancel(another.id)).status).toBe(409);
    expect(f.engine.board.getSession(f.row.id)).toEqual(before);
    expect(f.workspace.order).toEqual([]);
  } finally {
    pending.open();
    await f.engine.close();
  }
});

it("bounds the held sessions list and excludes closed and foreign sessions", async () => {
  const f = fixture(scriptedModel([]).model, { role: "explore" });
  const { engine, project } = f,
    db = engine.database.sqlite;
  try {
    stopProjectBudget(engine, project.id);
    db.prepare(
      "INSERT INTO project_budget_stop_phase VALUES (?, 'cancel_requested', 'hard_threshold', 0, ?)",
    ).run(project.id, f.clock.iso());
    // Simulate a large set of sessions with runtime-entry evidence but no owner proof.
    const meta = {
      projectId: project.id,
      threadId: f.issue.threadId,
      actor: { kind: "human" as const, id: f.owner.id },
      trust: "principal" as const,
    };
    for (let n = 0; n < 102; n++) {
      const row = engine.board.createSession(
        {
          issueId: f.issue.id,
          workerId: f.row.workerId,
          roleId: "explore",
          model: "assigned-model",
          effort: "high",
          trigger: "delegate",
          directiveCommentId: null,
          writes: false,
          branch: null,
          state: "pending",
        },
        meta,
      );
      requestRuntimeHold(engine.log, project.id, row.id, false);
      if (n === 0) engine.board.setSessionState(row.id, "canceled", meta);
    }
    const foreign = engine.createProject({ key: "FOREIGN", name: "Foreign", ownerId: f.owner.id });
    const api = createApi(engine, { tokens: [{ token: "owner", personId: f.owner.id }] });
    const read = (id: string) =>
      api.request(`/api/projects/${id}/budget`, { headers: { Authorization: "Bearer owner" } });
    const view = await (await read(project.id)).json();
    expect(view.heldSessions).toHaveLength(100);
    expect(view.heldSessionsTruncated).toBe(true);
    expect((await (await read(foreign.id)).json()).heldSessions).toEqual([]);
    db.prepare("DELETE FROM project_budget_stop WHERE project_id=?").run(project.id);
    expect((await (await read(project.id)).json()).heldSessions).toEqual(view.heldSessions);
  } finally {
    await engine.close();
  }
});
