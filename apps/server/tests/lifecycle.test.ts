import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MockLanguageModelV4 } from "ai/test";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runMove } from "../src/agents/move.js";
import { MOVE_SHUTDOWN_MS } from "../src/agents/scheduler.js";
import { ManualClock } from "../src/clock.js";
import { agentWake } from "../src/db/schema.js";
import { BuiltinWorkers, Engine, type EngineOptions } from "../src/engine.js";
import { ModelConnector } from "../src/models/connector.js";
import { effectKey } from "../src/repositories/tools.js";
import { prepareWorkerCall } from "../src/tools/worker-dispatch.js";
import { assertPreservedDiscardRollbackReady } from "../src/workers/discard-rollback.js";
import {
  counterRandom,
  FakeRepo,
  FakeWorkers,
  fails,
  linkMergeFixture,
  ok,
  openThread,
  scriptedModel,
  setup,
  testRole,
} from "./helpers.js";

const dirs: string[] = [];
const open: Engine[] = [];

afterEach(async () => {
  for (const engine of open.splice(0)) engine.close();
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function close(engine: Engine) {
  open.splice(open.indexOf(engine), 1);
  engine.close();
}

async function durable(readModel?: MockLanguageModelV4, orchestratorModel?: MockLanguageModelV4) {
  const dir = await mkdtemp(join(tmpdir(), "cow-lifecycle-"));
  dirs.push(dir);
  const model = scriptedModel([]).model;
  const worker = new FakeWorkers();
  const repo = new FakeRepo();
  const clock = new ManualClock("2026-12-04T06:00:00Z");
  const options: EngineOptions = {
    databasePath: join(dir, "cow.sqlite"),
    models: {
      coordinator: { model },
      orchestrator: { model: orchestratorModel ?? model },
      "test-model": { model },
      ...(readModel === undefined ? {} : { "read-model": { model: readModel } }),
    },
    defaults: { coordinator: "coordinator", orchestrator: "orchestrator" },
    workers: worker,
    repo,
    clock,
    random: counterRandom(),
  };
  const state = setup(options);
  open.push(state.engine);
  return { ...state, options, worker, repo, model, clock };
}

describe("worker lifecycle recovery", () => {
  it.each([false, true])(
    "bounds builtin Worker cleanup while retaining its terminal write opportunity (timeout=%s)",
    async (timeout) => {
      let stopped!: () => void;
      const stopping = new Promise<void>((resolve) => {
        stopped = resolve;
      });
      let release!: () => void;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      let started!: () => void;
      const ready = new Promise<void>((resolve) => {
        started = resolve;
      });
      const quiet = scriptedModel([]).model;
      const model = new MockLanguageModelV4({
        doGenerate: async () => {
          started();
          return new Promise<never>(() => {});
        },
      });
      const workspace = {
        prepare: vi.fn(async () => ({ head: "a".repeat(40) })),
        discardPreparation: vi.fn(async () => {}),
        call: vi.fn(async () => {}),
        stopAll: vi.fn(async () => {
          stopped();
          await held;
          return { stopped: 0 };
        }),
      };
      const f = setup({
        workers: undefined,
        readOnlyWorkers: { workspace: () => workspace, requireStart: () => {} },
        models: {
          coordinator: { model: quiet },
          orchestrator: { model: quiet },
          "test-model": { model },
          "test-model-small": { model },
        },
      });
      const { engine } = f;
      open.push(engine);
      engine.addWorker(testRole("explore"));
      const { call } = await openThread(f);
      const issue = await ok(f, call, "issue_save", { title: "Shutdown fixture" });
      const result = await ok(f, call, "worker_call", {
        issueId: issue.id,
        role: "explore",
        directive: "Read fixture.",
        reason: "Requested.",
      });
      await ready;
      const originalClose = engine.database.close;
      let persisted: string | undefined;
      vi.spyOn(engine.database, "close").mockImplementation(() => {
        persisted = engine.board.getSession(String(result.sessionId))?.state;
        originalClose();
      });
      vi.useFakeTimers();
      const closing = engine.close();
      await stopping;
      await vi.advanceTimersByTimeAsync(MOVE_SHUTDOWN_MS - 1);
      expect(engine.database.sqlite.open).toBe(true);
      if (timeout) await vi.advanceTimersByTimeAsync(1);
      else release();
      await closing;
      expect(persisted).toBe(timeout ? "pending" : "canceled");
      expect(engine.database.sqlite.open).toBe(false);
      if (timeout) {
        release();
        await vi.advanceTimersByTimeAsync(0);
      }
      vi.useRealTimers();
    },
  );

  it("releases an immediate reservation lost before dispatch after recreating the engine", async () => {
    const f = await durable();
    const { thread } = await openThread(f);
    await f.engine.idle();
    const project = f.engine.board.getProject(f.projectId);
    const issue = f.engine.board.createIssue(
      { projectId: f.projectId, threadId: thread.id, title: "Fixture" },
      {
        actor: { kind: "human", id: f.ownerId },
        trust: "principal",
        threadId: thread.id,
      },
    );
    if (project === undefined) throw new Error("project missing");
    const reserve = () =>
      prepareWorkerCall(
        {
          board: f.engine.board,
          log: f.engine.log,
          ids: f.engine.ids,
          workers: f.worker,
          assignments: f.engine.assignments,
          modelAvailable: () => true,
        },
        project,
        issue,
        { role: "worker", directive: "Fixture directive." },
        {
          actor: { kind: "human", id: f.ownerId },
          trust: "principal",
          threadId: thread.id,
        },
        "worker_call",
      );
    reserve(); // crash before post-commit callback
    const row = f.engine.board.listSessions(issue.id)[0];
    if (row === undefined) throw new Error("reservation missing");
    close(f.engine);
    const next = new Engine(f.options);
    open.push(next);
    await next.idle();
    expect(next.board.getSession(row.id)).toMatchObject({
      state: "error",
      finalizedAt: expect.any(String),
    });
    expect(next.log.list({ types: ["session.unstarted_released"] })).toHaveLength(1);
    expect(f.worker.started).toEqual([]);
    close(next);
    const later = new Engine(f.options);
    open.push(later);
    await later.idle();
    expect(later.log.list({ types: ["session.unstarted_released"] })).toHaveLength(1);
  });

  it.each(["error", "canceled"] as const)(
    "retries unconfirmed foreground read cleanup after restart without rewriting %s",
    async (state) => {
      const f = await durable();
      const { thread } = await openThread(f);
      await f.engine.idle();
      const issue = f.engine.board.createIssue(
        { projectId: f.projectId, threadId: thread.id, title: "Closed read cleanup" },
        { threadId: thread.id, actor: { kind: "human", id: f.ownerId }, trust: "principal" },
      );
      const read = f.engine.addWorker(testRole("explore"));
      const meta = {
        projectId: f.projectId,
        threadId: thread.id,
        actor: { kind: "worker", id: read.id } as const,
        trust: "relay" as const,
      };
      const row = f.engine.board.createSession(
        {
          issueId: issue.id,
          workerId: read.id,
          roleId: "explore",
          model: "test-model",
          effort: null,
          trigger: "worker_call",
          directiveCommentId: null,
          branch: null,
          writes: false,
          state: "active",
        },
        meta,
      );
      const payload = { sessionId: row.id, issueId: issue.id };
      f.engine.log.append({ ...meta, type: "session.read_runtime_owned", payload });
      f.engine.log.transaction(() => {
        f.engine.log.append({ ...meta, type: "session.cleanup_failed", payload });
        f.engine.board.setSessionState(row.id, state, meta);
      });
      close(f.engine);
      f.clock.advance(1_000);
      const blocked = new Engine(f.options);
      open.push(blocked);
      await blocked.idle();
      expect(blocked.board.countSessions(read.id, ["active", "pending"])).toBe(1);
      expect(
        blocked.log.list({
          sessionId: row.id,
          types: ["session.read_stop_pending", "session.read_stop_blocked_no_stop_handler"],
        }),
      ).toHaveLength(2);
      close(blocked);
      f.clock.advance(1_000);
      const stopRecoveredRead = vi.fn(async () => undefined);
      vi.useFakeTimers();
      const recovered = new Engine({ ...f.options, stopRecoveredRead });
      open.push(recovered);
      const append = recovered.log.append.bind(recovered.log);
      let failed = false;
      vi.spyOn(recovered.log, "append").mockImplementation((input) => {
        if (input.type === "session.read_runtime_lost" && !failed) {
          failed = true;
          throw new Error("fixture settlement write failed");
        }
        return append(input);
      });
      await recovered.idle();
      expect(failed).toBe(true);
      expect(recovered.board.countSessions(read.id, ["active", "pending"])).toBe(1);
      await vi.advanceTimersByTimeAsync(250);
      await recovered.idle();
      expect(stopRecoveredRead).toHaveBeenCalledTimes(1);
      expect(stopRecoveredRead).toHaveBeenCalledWith(row.id, issue.id, expect.any(AbortSignal));
      expect(recovered.board.getSession(row.id)?.state).toBe(state);
      expect(recovered.board.countSessions(read.id, ["active", "pending"])).toBe(0);
      expect(
        recovered.log.list({ sessionId: row.id, types: ["session.read_runtime_lost"] }),
      ).toHaveLength(1);
      close(recovered);
      f.clock.advance(1_000);
      const checked = new Engine({ ...f.options, stopRecoveredRead });
      open.push(checked);
      await checked.idle();
      expect(stopRecoveredRead).toHaveBeenCalledTimes(1);
    },
  );

  it("recovers only builtin-owned pending and active read Workers, then reserves fresh sessions", async () => {
    vi.useFakeTimers();
    const waiting = new Promise<never>(() => {});
    const readScript = scriptedModel([
      {
        text: JSON.stringify({
          status: "needs_input",
          summary: "Need a choice.",
          questions: ["Which tab?"],
        }),
      },
    ]).model;
    let turns = 0;
    const model = new MockLanguageModelV4({
      provider: "test",
      modelId: "read-test",
      doGenerate: (input) => (++turns === 1 ? readScript.doGenerate(input) : waiting),
    });
    const f = await durable(model);
    const { call } = await openThread(f);
    await f.engine.idle();
    const role = f.engine.addWorker(
      testRole("explore", {
        defaultModel: "read-model",
        limits: { ...testRole("explore").limits, maxConcurrent: 5 },
      }),
    );
    const issue = () => ok(f, call, "issue_save", { title: "Read-only fixture" });
    const addSession = async (state: "pending" | "active") => {
      const parent = await issue();
      return f.engine.board.createSession(
        {
          issueId: String(parent.id),
          workerId: role.id,
          roleId: "explore",
          model: "read-model",
          effort: "medium",
          writes: false,
          branch: null,
          state,
          trigger: "worker_call",
          directiveCommentId: null,
        },
        { actor: call.agent, threadId: call.threadId, trust: "relay" },
      );
    };
    const pending = await addSession("pending");
    const active = await addSession("pending");
    const realQueue = await addSession("pending");
    const external = await addSession("active");
    const workspace = {
      prepare: vi.fn(async (input: { sessionId: string }) =>
        input.sessionId === pending.id ? waiting : { head: "a".repeat(40) },
      ),
      discardPreparation: vi.fn(async () => {}),
      call: vi.fn(async () => {}),
      stopAll: vi.fn(async () => ({ stopped: 0 })),
    };
    const builtin = new BuiltinWorkers({
      board: f.engine.board,
      log: f.engine.log,
      ids: f.engine.ids,
      clock: f.engine.clock,
      connector: f.engine.connector,
      workspace,
    });
    for (const row of [pending, active])
      await builtin.start({
        sessionId: row.id,
        issueId: row.issueId,
        workerId: role.id,
        role: "explore",
        model: "read-model",
        effort: "medium",
        directive: "Read a fixture.",
        branch: null,
        baseRef: "main",
      });
    await vi.advanceTimersByTimeAsync(0);
    expect(f.engine.board.getSession(pending.id)?.state).toBe("pending");
    expect(f.engine.board.getSession(active.id)?.state).toBe("awaitingInput");
    await builtin.prompt(active.id, "Use the first tab.");
    await vi.advanceTimersByTimeAsync(0);
    expect(f.engine.board.getSession(active.id)?.state).toBe("active");
    close(f.engine);
    f.clock.advance(1_000);
    const disconnected = new Engine(f.options);
    open.push(disconnected);
    await disconnected.idle();
    expect(disconnected.board.getSession(pending.id)?.state).toBe("pending");
    expect(disconnected.board.getSession(active.id)?.state).toBe("active");
    expect(disconnected.log.list({ types: ["session.read_stop_pending"] })).toHaveLength(2);
    for (const row of [pending, active]) {
      expect(
        disconnected.board.pageActivities(row.id, { includeEphemeral: false, limit: 20 }).rows,
      ).toContainEqual(
        expect.objectContaining({ body: expect.stringContaining("no authenticated stop handler") }),
      );
    }
    expect(
      (
        await fails({ ...f, engine: disconnected }, call, "worker_prompt", {
          sessionId: active.id,
          text: "Must not reach lost runtime.",
        })
      ).code,
    ).toBe("conflict");
    let confirm!: () => void;
    const confirmation = new Promise<void>((resolve) => {
      confirm = resolve;
    });
    let pendingAttempts = 0;
    const stopRecoveredRead = vi.fn(async (sessionId: string) => {
      if (sessionId === pending.id) {
        if (pendingAttempts++ < 2) throw new Error("Fixture stop failed.");
        await confirmation;
      }
    });
    const next = disconnected;
    next.registerRecoveredReadStop(stopRecoveredRead);
    await vi.advanceTimersByTimeAsync(249);
    expect(stopRecoveredRead).not.toHaveBeenCalled();
    expect(next.board.getSession(pending.id)?.state).toBe("pending");
    await vi.advanceTimersByTimeAsync(1);
    expect(stopRecoveredRead).toHaveBeenCalledTimes(2);
    expect(next.board.getSession(active.id)?.state).toBe("error");
    expect(next.log.list({ types: ["session.read_stop_pending"] })).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(499);
    expect(stopRecoveredRead).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(stopRecoveredRead).toHaveBeenCalledTimes(3);
    expect(next.board.getSession(pending.id)?.state).toBe("pending");
    expect(
      next.board.pageActivities(pending.id, { includeEphemeral: false, limit: 20 }).rows,
    ).toContainEqual(
      expect.objectContaining({ body: expect.stringContaining("after repeated attempts") }),
    );
    await vi.advanceTimersByTimeAsync(1_000);
    expect(stopRecoveredRead).toHaveBeenCalledTimes(4);
    confirm();
    await vi.advanceTimersByTimeAsync(0);
    expect(stopRecoveredRead.mock.calls.map(([id]) => id)).toEqual([
      pending.id,
      active.id,
      pending.id,
      pending.id,
    ]);
    expect(next.board.getSession(pending.id)?.state).toBe("error");
    expect(next.board.getSession(active.id)?.state).toBe("error");
    expect(next.board.getSession(realQueue.id)?.state).toBe("pending");
    expect(next.board.getSession(external.id)?.state).toBe("active");
    expect(
      next.log
        .list({ types: ["session.read_runtime_lost"] })
        .map(({ line }) => line.payload)
        .sort((a, b) => String(a.sessionId).localeCompare(String(b.sessionId))),
    ).toEqual([
      expect.objectContaining({ sessionId: pending.id, previousState: "pending" }),
      expect.objectContaining({ sessionId: active.id, previousState: "active" }),
    ]);
    expect(workspace.stopAll).not.toHaveBeenCalled();
    for (const row of [pending, active]) {
      const fresh = await ok({ ...f, engine: next }, call, "worker_call", {
        issueId: row.issueId,
        role: "explore",
        directive: "Try the read again.",
        reason: "Resume work.",
      });
      expect(fresh).toMatchObject({ sessionId: expect.not.stringMatching(row.id), kind: "open" });
    }
    expect(f.worker.started).toHaveLength(2);
    expect(f.worker.prompted).toHaveLength(0);
  });

  it("releases a read reservation known to have crashed before workspace entry without a runner", async () => {
    const f = await durable();
    const { call } = await openThread(f);
    const issue = await ok(f, call, "issue_save", { title: "Read fixture" });
    const change = { ...call, actor: call.agent, trust: "relay" as const };
    const row = f.engine.board.createSession(
      {
        issueId: String(issue.id),
        workerId: f.workerId,
        roleId: "explore",
        model: "test-model",
        effort: "medium",
        trigger: "worker_call",
        directiveCommentId: null,
        branch: null,
        writes: false,
        state: "pending",
      },
      change,
    );
    f.engine.log.append({
      projectId: f.projectId,
      threadId: call.threadId,
      actor: { kind: "worker", id: row.workerId },
      trust: "relay",
      type: "session.read_runtime_owned",
      payload: { issueId: row.issueId, sessionId: row.id, workspaceEntryFenced: true },
    });
    close(f.engine);
    f.clock.advance(1_000);
    const next = new Engine(f.options);
    open.push(next);
    await next.idle();
    expect(next.board.getSession(row.id)?.state).toBe("error");
    expect(next.log.list({ types: ["session.read_runtime_lost"] })[0]?.line.payload).toMatchObject({
      sessionId: row.id,
      confirmedBy: "workspace_not_entered",
    });
  });

  it("keeps an ambiguous dispatch lease after crash and refuses an unverified cancellation", async () => {
    const f = await durable();
    const { call } = await openThread(f);
    const issue = await ok(f, call, "issue_save", { title: "Fixture" });
    const spawned = await ok(f, call, "worker_call", {
      issueId: issue.id,
      role: "worker",
      directive: "Fixture.",
      reason: "Tests.",
    });
    expect(
      (await fails(f, call, "worker_cancel", { sessionId: spawned.sessionId, reason: "Stop." }))
        .code,
    ).toBe("upstream");
    close(f.engine);
    const next = new Engine(f.options);
    open.push(next);
    await next.idle();
    expect(next.board.getSession(String(spawned.sessionId))).toMatchObject({
      state: "pending",
      finalizedAt: null,
    });
    expect(next.log.list({ types: ["session.unstarted_released"] })).toHaveLength(0);
  });

  it("blocks unavailable configured Worker models before accepting directive or reserving branch", async () => {
    const model = scriptedModel([]).model;
    const f = setup({
      models: {
        coordinator: { model },
        orchestrator: { model },
        "test-model": { model, unavailableReason: "missing_api_key" },
      },
    });
    open.push(f.engine);
    const { call } = await openThread(f);
    const issue = await ok(f, call, "issue_save", { title: "Fixture" });
    const error = await fails(f, call, "worker_call", {
      issueId: issue.id,
      role: "worker",
      branchSlug: "approved",
      directive: "Fixture.",
      reason: "Tests.",
    });
    expect(error).toMatchObject({
      code: "upstream",
      message: expect.stringContaining("model is unavailable"),
    });
    expect(f.engine.board.listSessions(String(issue.id))).toEqual([]);
    expect(f.engine.board.getIssue(String(issue.id))).toMatchObject({
      branch: null,
      delegateId: null,
    });
    expect(
      f.engine.log.list({
        types: ["session.dispatch_reserved", "activity.created", "comment.created"],
      }),
    ).toHaveLength(0);
    expect(f.workers.started).toEqual([]);
  });

  it("cancels an unstarted queue entry and scopes prompting", async () => {
    const f = setup();
    open.push(f.engine);
    const { call } = await openThread(f);
    const other = await openThread(f);
    const issue = await ok(f, call, "issue_save", { title: "Fixture" });
    const issueId = String(issue.id);
    const change = { actor: call.agent, trust: "relay" as const, threadId: call.threadId };
    const queued = f.engine.board.createSession(
      {
        issueId,
        workerId: f.workerId,
        roleId: "worker",
        model: "test-model",
        effort: "medium",
        trigger: "worker_call",
        directiveCommentId: null,
        state: "pending",
        writes: true,
        branch: "cow/lifecycle",
      },
      change,
    );
    f.engine.log.append({
      ...change,
      projectId: f.projectId,
      type: "session.dispatch_queued",
      payload: { issueId, sessionId: queued.id },
    });
    expect(
      (
        await fails(f, other.call, "worker_prompt", {
          sessionId: queued.id,
          text: "Not your session.",
        })
      ).code,
    ).toBe("forbidden");
    await ok(f, call, "worker_prompt", { sessionId: queued.id, text: "Same thread." });
    expect(f.workers.prompted).toEqual([{ sessionId: queued.id, text: "Same thread." }]);
    expect(
      await ok(f, call, "worker_cancel", { sessionId: queued.id, reason: "No longer needed." }),
    ).toMatchObject({ state: "canceled" });
    expect(f.engine.board.getSession(queued.id)).toMatchObject({
      state: "canceled",
      finalizedAt: expect.any(String),
    });
    expect(f.engine.log.list({ types: ["session.unstarted_released"] })).toHaveLength(1);
  });

  it("checks the previously stored model before reserving a Worker follow-up", async () => {
    const f = setup();
    open.push(f.engine);
    const { call } = await openThread(f);
    const issue = await ok(f, call, "issue_save", { title: "Unavailable model" });
    const session = f.engine.board.createSession(
      {
        issueId: String(issue.id),
        workerId: f.workerId,
        roleId: "worker",
        model: "removed-model",
        effort: "medium",
        trigger: "worker_call",
        directiveCommentId: null,
        branch: "work/unavailable",
        writes: true,
        state: "pending",
      },
      { actor: call.agent, trust: "relay", threadId: call.threadId },
    );
    const error = await fails(f, call, "worker_call", {
      issueId: issue.id,
      role: "worker",
      directive: "Follow up.",
      reason: "Tests.",
    });
    expect(error).toMatchObject({
      code: "upstream",
      message: expect.stringContaining("stored Worker model"),
    });
    const promptError = await fails(f, call, "worker_prompt", {
      sessionId: session.id,
      text: "Use the already assigned model.",
    });
    expect(promptError).toMatchObject({
      code: "upstream",
      message: expect.stringContaining("stored Worker model"),
    });
    expect(f.workers.prompted).toHaveLength(0);
    expect(
      f.engine.log.list({ types: ["comment.created", "session.prompt_attempted"] }),
    ).toHaveLength(0);
    expect(f.engine.board.getSession(session.id)?.state).toBe("pending");
  });

  it("keeps legacy pending reads without runner cancellation and records one operator activity", async () => {
    const f = setup();
    open.push(f.engine);
    const { call } = await openThread(f);
    const issue = await ok(f, call, "issue_save", { title: "Legacy read" });
    const row = f.engine.board.createSession(
      {
        issueId: String(issue.id),
        workerId: f.workerId,
        roleId: "worker",
        model: "test-model",
        effort: null,
        trigger: "worker_call",
        directiveCommentId: null,
        branch: null,
        writes: false,
        state: "pending",
      },
      { actor: call.agent, trust: "relay", threadId: call.threadId },
    );
    const input = { sessionId: row.id, reason: "No longer needed." };
    expect((await fails(f, call, "worker_cancel", input)).code).toBe("upstream");
    expect((await fails(f, call, "worker_cancel", input)).code).toBe("upstream");
    expect(f.engine.board.getSession(row.id)).toMatchObject({
      state: "pending",
      finalizedAt: null,
    });
    const { rows } = f.engine.board.pageActivities(row.id, { includeEphemeral: false, limit: 20 });
    expect(
      rows.filter(
        (activity) =>
          activity.type === "error" && activity.body.includes("Operator confirmation required"),
      ),
    ).toHaveLength(1);
    expect(f.engine.log.list({ sessionId: row.id, types: ["session.unstarted_released"] })).toEqual(
      [],
    );
  });

  it("cancels legacy pending writes only after verifying no workspace or running command", async () => {
    const legacyWriteWorkspaceAbsent = vi.fn(async () => false);
    const f = setup({ legacyWriteWorkspaceAbsent });
    open.push(f.engine);
    const { call } = await openThread(f);
    const issue = await ok(f, call, "issue_save", { title: "Legacy lease" });
    const row = f.engine.board.createSession(
      {
        issueId: String(issue.id),
        workerId: f.workerId,
        roleId: "worker",
        model: "test-model",
        effort: null,
        trigger: "worker_call",
        directiveCommentId: null,
        branch: "work/legacy",
        writes: true,
        state: "pending",
      },
      { actor: call.agent, trust: "relay", threadId: call.threadId },
    );
    const input = { sessionId: row.id, reason: "No longer needed." };
    expect((await fails(f, call, "worker_cancel", input)).code).toBe("upstream");
    expect(f.engine.board.getSession(row.id)).toMatchObject({
      state: "pending",
      finalizedAt: null,
    });
    expect(f.engine.log.list({ types: ["session.unstarted_released"] })).toHaveLength(0);
    legacyWriteWorkspaceAbsent.mockResolvedValueOnce(true);
    expect(await ok(f, call, "worker_cancel", input)).toMatchObject({ state: "canceled" });
    expect(f.engine.board.getSession(row.id)).toMatchObject({
      state: "canceled",
      finalizedAt: expect.any(String),
    });
    expect(
      f.engine.log.list({ types: ["session.unstarted_released"] })[0]?.line.payload,
    ).toMatchObject({ sessionId: row.id, reason: "legacy_workspace_verified_absent" });
  });

  it("runs only configured checks against the project and a ref owned by the thread", async () => {
    const fake = new FakeWorkers();
    const checks = vi.fn(async () => ({ checks: [{ exitCode: 1, outputTail: "verifying..." }] }));
    const base = setup({ workers: Object.assign(fake, { checks }) });
    open.push(base.engine);
    const project = base.engine.createProject({
      key: "CHECKS",
      name: "Checks",
      ownerId: base.ownerId,
      settings: { repo: "acme/app", checkProfile: "verify" },
    });
    const result = { ...base, projectId: project.id };
    const { call } = await openThread(result);
    const input = { repo: "acme/app", ref: "main", profile: "verify" };
    expect((await fails(result, call, "checks_run", { ...input, ref: "cow/not-owned" })).code).toBe(
      "forbidden",
    );
    expect(
      (await fails(result, call, "checks_run", { ...input, profile: "unconfigured" })).code,
    ).toBe("forbidden");
    expect(checks).not.toHaveBeenCalled();
    expect(await ok(result, call, "checks_run", input)).toEqual({
      checks: [{ exitCode: 1, outputTail: "verifying..." }],
    });
    expect(checks).toHaveBeenCalledExactlyOnceWith(input);
    const fakeToken = ["AKIA", "ABCDEFGHIJKLMNOP"].join("");
    const fallback = "x".repeat(3995);
    checks.mockResolvedValueOnce({
      checks: [{ exitCode: 1, outputTail: `check ${fakeToken}${fallback}` }],
    });
    const redacted = JSON.stringify(await ok(result, call, "checks_run", input));
    expect(redacted).not.toContain("ABCDEFGHIJKLMNOP");
    expect(redacted).not.toContain(fakeToken.slice(15));
  });
});

describe("decision answer outbox", () => {
  it.each(["live", "restart"])(
    "records cancellation without starting delivery for a withdrawn queued answer (%s)",
    async (mode) => {
      const f = await durable();
      const { call } = await openThread(f);
      await f.engine.idle();
      const card = await ok(f, call, "decision_request", {
        question: "Proceed?",
        recommended: 0,
        options: [
          { label: "Proceed", consequence: "Continue." },
          { label: "Wait", consequence: "Pause." },
        ],
      });
      const id = String(card.decisionId);
      const before = f.model.doGenerateCalls.length;
      const hold =
        mode === "restart"
          ? vi.spyOn(f.engine.scheduler, "enqueue").mockImplementation(() => undefined)
          : undefined;
      const answer = f.engine.answerDecision(id, f.ownerId, 0);
      f.engine.board.withdrawDecision(id);
      hold?.mockRestore();
      let engine = f.engine;
      if (mode === "restart") {
        close(engine);
        engine = new Engine(f.options);
        open.push(engine);
      }
      await engine.idle();
      expect(f.model.doGenerateCalls).toHaveLength(before);
      expect(engine.log.list({ types: ["decision.answer_started"] })).toHaveLength(0);
      expect(engine.log.list({ types: ["decision.answer_processed"] })).toEqual([
        expect.objectContaining({
          line: expect.objectContaining({
            causedBy: answer.id,
            payload: { decisionId: id, outcome: "canceled", reason: "decision_withdrawn" },
          }),
        }),
      ]);
      close(engine);
      const next = new Engine(f.options);
      open.push(next);
      await next.idle();
      expect(next.log.list({ types: ["decision.answer_processed"] })).toHaveLength(1);
      expect(f.model.doGenerateCalls).toHaveLength(before);
    },
  );

  it("blocks rollback while an answered merge is pending replacement review", async () => {
    const f = await durable();
    const { call, thread } = await openThread(f);
    await f.engine.idle();
    linkMergeFixture(f, thread.id, "acme/app", 1, "a".repeat(40));
    const card = await ok(f, call, "decision_request", {
      question: "Merge the reviewed branch?",
      options: [
        { label: "Merge", consequence: "Merge the pinned review.", executes: true },
        { label: "Wait", consequence: "Leave it open." },
      ],
      recommended: 0,
      action: {
        type: "pr.merge",
        repo: "acme/app",
        pr: 1,
        headSha: "a".repeat(40),
        method: "squash",
      },
    });
    const id = String(card.decisionId);
    f.engine.board.answerDecision(id, 0, f.ownerId, "principal");
    f.engine.board.recordExecution(
      id,
      { ok: false, outcome: "no_effect", detail: { reason: "replacement_review_pending" } },
      {
        projectId: f.projectId,
        threadId: thread.id,
        actor: { id: f.ownerId, kind: "human" },
        trust: "principal",
      },
    );
    expect(() => assertPreservedDiscardRollbackReady(f.options.databasePath)).toThrow(
      /replacement review is still pending/,
    );
    f.engine.board.withdrawDecision(id);
    expect(() => assertPreservedDiscardRollbackReady(f.options.databasePath)).not.toThrow();
  });

  async function unansweredMove(mode: "resume" | "invalid" | "claimed" | "legacy") {
    const f = await durable();
    const { call, thread } = await openThread(f);
    await f.engine.idle();
    linkMergeFixture(f, thread.id, "acme/app", 1, "a".repeat(40));
    const card = await ok(f, call, "decision_request", {
      question: "Merge the reviewed branch?",
      options: [
        { label: "Merge", consequence: "Merge the pinned review.", executes: true },
        { label: "Wait", consequence: "Leave it open." },
      ],
      recommended: 0,
      action: {
        type: "pr.merge",
        repo: "acme/app",
        pr: 1,
        headSha: "a".repeat(40),
        method: "squash",
      },
    });
    const id = String(card.decisionId);
    // Simulate the interruption exactly after the principal answer committed and before a model move.
    const deprive = vi.spyOn(f.engine.scheduler, "enqueue").mockImplementation(() => undefined);
    const answer = f.engine.answerDecision(id, f.ownerId, 0, "durable-answer");
    deprive.mockRestore();
    if (mode === "invalid") f.engine.board.setThreadStatus(thread.id, "stopped");
    if (mode === "claimed")
      f.engine.board.claimExternal(effectKey("decision", id), "unknown attempt");
    const before = f.model.doGenerateCalls.length;
    if (mode === "legacy") {
      // Reconstruct the main v11 schema before the lifecycle outbox and
      // publication fields were added, not merely the numeric version.
      f.engine.database.sqlite.exec(`
        ALTER TABLE thread DROP COLUMN hidden;
        DROP INDEX event_model_usage_history;
        DROP INDEX event_model_error_history;
        DROP INDEX agent_activity_latest_elicitation;
        DROP TABLE agent_wake;
        DROP TABLE agent_wake_chain;
        DROP INDEX event_wake_tool_call;
        DROP INDEX event_decision_answer_marker;
        ALTER TABLE agent_session DROP COLUMN publication_anchor;
        ALTER TABLE external_effect DROP COLUMN attempt;
        ALTER TABLE worker_finish DROP COLUMN publication_refusal;
        ALTER TABLE external_effect DROP COLUMN expected_head;
        DROP TABLE model_turn_input;
        DROP TABLE audit_installation;
        PRAGMA user_version = 11;
      `);
    }
    close(f.engine);
    const next = new Engine(f.options);
    open.push(next);
    await next.idle();
    return { ...f, id, answer, next, before };
  }

  it("retires a recovered queued answer when its thread stops before execution", async () => {
    const f = await durable();
    const { call, thread } = await openThread(f);
    await f.engine.idle();
    const card = await ok(f, call, "decision_request", {
      question: "Proceed?",
      recommended: 0,
      options: [
        { label: "Proceed", consequence: "Continue." },
        { label: "Wait", consequence: "Stop." },
      ],
    });
    const hold = vi.spyOn(f.engine.scheduler, "enqueue").mockImplementation(() => undefined);
    const answer = f.engine.answerDecision(String(card.decisionId), f.ownerId, 0);
    hold.mockRestore();
    close(f.engine);
    const before = f.model.doGenerateCalls.length;
    const next = new Engine(f.options);
    open.push(next);
    next.board.setThreadStatus(thread.id, "stopped");
    await next.idle();
    expect(f.model.doGenerateCalls).toHaveLength(before);
    expect(next.log.list({ types: ["decision.answer_started"] })).toHaveLength(0);
    expect(next.log.list({ types: ["decision.answer_processed"] }).map(({ line }) => line)).toEqual(
      [
        expect.objectContaining({
          causedBy: answer.id,
          payload: { decisionId: card.decisionId, reason: "thread_closed" },
        }),
      ],
    );
  });

  it("retries an accepted live answer after its late model reassignment is restored", async () => {
    const quiet = scriptedModel([]).model;
    const f = setup({
      models: {
        coordinator: { model: quiet },
        orchestrator: { model: quiet },
        missing: { model: quiet, unavailableReason: "missing_api_key" },
      },
    });
    open.push(f.engine);
    const { call } = await openThread(f);
    await f.engine.idle();
    const card = await ok(f, call, "decision_request", {
      question: "Proceed?",
      recommended: 0,
      options: [
        { label: "Proceed", consequence: "Continue." },
        { label: "Wait", consequence: "Stop." },
      ],
    });
    vi.useFakeTimers();
    const count = quiet.doGenerateCalls.length;
    const answer = f.engine.answerDecision(String(card.decisionId), f.ownerId, 0);
    const assign = (model: string) =>
      f.engine.changeModelAssignments(f.projectId, f.ownerId, {
        scope: "one",
        target: "orchestrator",
        model,
      });
    const append = f.engine.log.append.bind(f.engine.log);
    let writeFailed = false;
    const marker = vi.spyOn(f.engine.log, "append").mockImplementation((input) => {
      if (input.type === "decision.answer_waiting_on_model" && !writeFailed) {
        writeFailed = true;
        throw new Error("fixture marker write failed");
      }
      return append(input);
    });
    assign("missing");
    await f.engine.idle();
    expect(writeFailed).toBe(true);
    expect(f.engine.log.list({ types: ["decision.answer_waiting_on_model"] })).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(quiet.doGenerateCalls).toHaveLength(count);
    expect(
      f.engine.log.list({ types: ["decision.answer_waiting_on_model"] })[0]?.line.causedBy,
    ).toBe(answer.id);
    expect(f.engine.log.list({ types: ["decision.answer_started"] })).toHaveLength(0);
    marker.mockRestore();
    assign("orchestrator");
    await vi.advanceTimersByTimeAsync(2_000);
    await f.engine.idle();
    expect(quiet.doGenerateCalls).toHaveLength(count + 1);
    expect(
      f.engine.log
        .list({ types: ["decision.answer_started", "decision.answer_processed"] })
        .map(({ line }) => line.causedBy),
    ).toEqual([answer.id, answer.id]);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(quiet.doGenerateCalls).toHaveLength(count + 1);
  });

  it("does not mark an answer started if its queued model becomes unavailable", async () => {
    const quiet = scriptedModel([]).model;
    const f = setup({
      models: {
        coordinator: { model: quiet },
        orchestrator: { model: quiet },
        missing: { model: quiet, unavailableReason: "missing_api_key" },
      },
    });
    open.push(f.engine);
    const { call, thread } = await openThread(f);
    const card = await ok(f, call, "decision_request", {
      question: "Proceed?",
      recommended: 0,
      options: [
        { label: "Proceed", consequence: "Continue." },
        { label: "Wait", consequence: "Stop." },
      ],
    });
    const hold = vi.spyOn(f.engine.scheduler, "enqueue").mockImplementation(() => undefined);
    const answer = f.engine.answerDecision(String(card.decisionId), f.ownerId, 0);
    hold.mockRestore();
    f.engine.changeModelAssignments(f.projectId, f.ownerId, {
      scope: "one",
      target: "orchestrator",
      model: "missing",
    });
    const before = quiet.doGenerateCalls.length;
    await expect(
      runMove(
        {
          log: f.engine.log,
          board: f.engine.board,
          tools: f.engine.tools,
          models: f.engine.connector,
          assignments: f.engine.assignments,
          maxSteps: 8,
        },
        thread.orchestratorId,
        answer.id,
      ),
    ).rejects.toMatchObject({
      error: { code: "conflict", retryable: true },
    });
    expect(quiet.doGenerateCalls).toHaveLength(before);
    expect(
      f.engine.log.list({ types: ["decision.answer_started", "decision.answer_processed"] }),
    ).toHaveLength(0);
  });

  it.each([false, true])(
    "waits durably for an unavailable recovered decision model (queued race: %s)",
    async (race) => {
      const f = await durable();
      const { call } = await openThread(f);
      await f.engine.idle();
      const card = await ok(f, call, "decision_request", {
        question: "Proceed?",
        recommended: 0,
        options: [
          { label: "Proceed", consequence: "Continue." },
          { label: "Wait", consequence: "Stop." },
        ],
      });
      const hold = vi.spyOn(f.engine.scheduler, "enqueue").mockImplementation(() => undefined);
      const answer = f.engine.answerDecision(String(card.decisionId), f.ownerId, 0);
      hold.mockRestore();
      close(f.engine);
      f.clock.advance(1_000);
      vi.useFakeTimers();
      const count = f.model.doGenerateCalls.length;
      const available = ModelConnector.prototype.isAvailable;
      let ready = false;
      let checks = 0;
      const readiness = vi
        .spyOn(ModelConnector.prototype, "isAvailable")
        .mockImplementation(function (this: ModelConnector, name: string) {
          if (name !== "orchestrator") return available.call(this, name);
          return ready || (race && checks++ === 0);
        });
      const types = ["decision.answer_started", "decision.answer_processed"];
      const marker = "decision.answer_waiting_on_model";

      const next = new Engine(f.options);
      open.push(next);
      await next.idle();
      expect(f.model.doGenerateCalls).toHaveLength(count);
      expect(next.log.list({ types })).toHaveLength(0);
      expect(next.log.list({ types: [marker] }).map(({ line }) => line)).toEqual([
        expect.objectContaining({
          causedBy: answer.id,
          payload: { decisionId: card.decisionId, reason: "model_unavailable" },
        }),
      ]);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(next.log.list({ types: [marker] })).toHaveLength(1);
      expect(next.log.list({ types })).toHaveLength(0);

      close(next);
      await vi.advanceTimersByTimeAsync(30_000);
      f.clock.advance(1_000);
      const restarted = new Engine(f.options);
      open.push(restarted);
      await restarted.idle();
      expect(restarted.log.list({ types: [marker] })).toHaveLength(1);
      expect(restarted.log.list({ types })).toHaveLength(0);
      const wakeForAnswer = () =>
        restarted.database.db
          .select()
          .from(agentWake)
          .where(eq(agentWake.triggerId, answer.id))
          .all();
      expect(wakeForAnswer()).toEqual([]);

      ready = true;
      await vi.advanceTimersByTimeAsync(1_000);
      await restarted.idle();
      expect(f.model.doGenerateCalls).toHaveLength(count + 1);
      expect(restarted.log.list({ types }).map(({ line }) => [line.type, line.causedBy])).toEqual([
        ["decision.answer_started", answer.id],
        ["decision.answer_processed", answer.id],
      ]);
      await vi.advanceTimersByTimeAsync(60_000);
      await restarted.idle();
      expect(f.model.doGenerateCalls).toHaveLength(count + 1);
      expect(wakeForAnswer()).toEqual([]);
      readiness.mockRestore();
    },
  );

  it("migrates pre-fence answers to processed without waking a model", async () => {
    const f = await unansweredMove("legacy");
    expect(f.model.doGenerateCalls).toHaveLength(f.before);
    expect(f.next.log.list({ types: ["decision.answer_processed"] })).toEqual([
      expect.objectContaining({
        line: expect.objectContaining({
          causedBy: f.answer.id,
          payload: { decisionId: f.id, reason: "legacy_before_outbox" },
        }),
      }),
    ]);
  });

  it.each(["done", "failed", "stopped"] as const)(
    "closes a nonexecuting answer on a %s thread without waking a model",
    async (status) => {
      const f = await durable();
      const { call, thread } = await openThread(f);
      const card = await ok(f, call, "decision_request", {
        question: "Proceed?",
        recommended: 0,
        options: [
          { label: "Proceed", consequence: "Continue discussion." },
          { label: "Wait", consequence: "Stop discussion." },
        ],
      });
      const ignored = vi.spyOn(f.engine.scheduler, "enqueue").mockImplementation(() => undefined);
      const answer = f.engine.answerDecision(String(card.decisionId), f.ownerId, 1);
      ignored.mockRestore();
      f.engine.board.setThreadStatus(thread.id, status);
      const before = f.model.doGenerateCalls.length;
      close(f.engine);
      f.clock.advance(1_000);
      const next = new Engine(f.options);
      open.push(next);
      await next.idle();
      expect(f.model.doGenerateCalls).toHaveLength(before);
      expect(next.log.list({ types: ["decision.answer_processed"] })).toEqual([
        expect.objectContaining({
          line: expect.objectContaining({
            causedBy: answer.id,
            payload: { decisionId: card.decisionId, reason: "thread_closed" },
          }),
        }),
      ]);
    },
  );

  it("does not re-dispatch a Worker when an answer move is interrupted after its first tool", async () => {
    let generate:
      | ((
          options: Parameters<MockLanguageModelV4["doGenerate"]>[0],
        ) => ReturnType<MockLanguageModelV4["doGenerate"]>)
      | undefined;
    const quiet = scriptedModel([]).model;
    const model = new MockLanguageModelV4({
      provider: "test",
      modelId: "interrupt-fixture",
      doGenerate: (options) => (generate ?? quiet.doGenerate)(options),
    });
    const f = await durable(undefined, model);
    const { call } = await openThread(f);
    const issue = await ok(f, call, "issue_save", { title: "Fixture" });
    const card = await ok(f, call, "decision_request", {
      question: "Proceed?",
      recommended: 0,
      options: [
        { label: "Proceed", consequence: "Continue." },
        { label: "Wait", consequence: "Stop." },
      ],
    });
    const workerCall = scriptedModel([
      {
        calls: [
          {
            name: "worker_call",
            input: {
              issueId: issue.id,
              role: "worker",
              directive: "Read the fixture.",
              reason: "Requested.",
            },
          },
        ],
      },
    ]).model;
    let paused!: () => void;
    const interrupted = new Promise<void>((resolve) => {
      paused = resolve;
    });
    let first = true;
    generate = (options) => {
      if (!first) {
        paused();
        return new Promise<never>(() => {});
      }
      first = false;
      expect(f.engine.log.list({ types: ["decision.answer_started"] })).toHaveLength(1);
      return workerCall.doGenerate(options);
    };
    const answer = f.engine.answerDecision(String(card.decisionId), f.ownerId, 0);
    await interrupted;
    expect(f.worker.started).toHaveLength(1);
    expect(f.engine.log.list({ types: ["decision.answer_processed"] })).toHaveLength(0);
    vi.useFakeTimers();
    const closing = f.engine.close();
    await vi.advanceTimersByTimeAsync(MOVE_SHUTDOWN_MS);
    await closing;
    vi.useRealTimers();
    open.splice(open.indexOf(f.engine), 1);
    f.clock.advance(1_000);
    generate = undefined;
    const before = model.doGenerateCalls.length;
    const next = new Engine(f.options);
    open.push(next);
    await next.idle();
    expect(model.doGenerateCalls).toHaveLength(before);
    expect(f.worker.started).toHaveLength(1);
    expect(next.log.list({ types: ["decision.answer_processed"] })[0]?.line).toMatchObject({
      causedBy: answer.id,
      payload: { decisionId: card.decisionId, reason: "interrupted" },
    });
    expect(next.log.list({ types: ["message.thread.note"] })[0]?.line).toMatchObject({
      causedBy: answer.id,
      actor: { kind: "system" },
      payload: {
        body: { text: expect.stringContaining("이전 결과를 확인하고 새 결정을 요청하세요") },
      },
    });
  });

  it("replays one unanswered model move after restart, then never replays the settled outbox item", async () => {
    const f = await unansweredMove("resume");
    expect(f.model.doGenerateCalls).toHaveLength(f.before + 1);
    expect(f.next.log.list({ types: ["decision.answer_processed"] })[0]?.line.causedBy).toBe(
      f.answer.id,
    );
    close(f.next);
    const third = new Engine(f.options);
    open.push(third);
    await third.idle();
    expect(f.model.doGenerateCalls).toHaveLength(f.before + 1);
    expect(f.repo.merged).toEqual([]);
  });

  it("replays the persisted response across restart without creating a second outbox item", async () => {
    const f = await unansweredMove("resume");
    expect(f.next.answerDecision(f.id, f.ownerId, 0, "durable-answer")).toEqual(f.answer);
    expect(() => f.next.answerDecision(f.id, f.ownerId, 1, "durable-answer")).toThrow(
      "This idempotency key was used with a different decision choice.",
    );
    expect(f.next.log.list({ types: ["message.decision.answer"] })).toHaveLength(1);
    expect(f.next.log.list({ types: ["memory.updated"] })).toHaveLength(1);
    const ledger = f.next.board.readMemory(f.projectId, "decisions")?.content;
    expect(String(ledger).split("\n")).toHaveLength(1);
    expect(JSON.parse(String(ledger))).toMatchObject({
      decisionId: f.id,
      answerEventId: f.answer.id,
    });
    const outsider = f.next.addPerson({ handle: "outsider", displayName: "Outside owner" });
    expect(() => f.next.answerDecision(f.id, outsider.id, 0, "durable-answer")).toThrow(
      "Only the project's owner can act in this project.",
    );
  });

  it("rolls back the answer and unsent outbox if the replay record cannot be saved", async () => {
    const f = await durable();
    const { call } = await openThread(f);
    await f.engine.idle();
    const card = await ok(f, call, "decision_request", {
      question: "Proceed?",
      recommended: 0,
      options: [
        { label: "Proceed", consequence: "Continue discussion." },
        { label: "Wait", consequence: "Stop discussion." },
      ],
    });
    const cardId = String(card.decisionId);
    const fail = vi.spyOn(f.engine.board, "saveIdempotent").mockImplementationOnce(() => {
      throw new Error("Fixture storage was unavailable.");
    });
    expect(() => f.engine.answerDecision(cardId, f.ownerId, 0, "durable-answer")).toThrow(
      "Fixture storage was unavailable.",
    );
    expect(f.engine.board.getDecision(cardId)?.status).toBe("open");
    expect(
      f.engine.log.list({ types: ["message.decision.answer", "memory.updated"] }),
    ).toHaveLength(0);
    expect(f.engine.board.listMemorySubjects(f.projectId)).toEqual([]);
    fail.mockRestore();
    f.engine.answerDecision(cardId, f.ownerId, 0, "durable-answer");
    await f.engine.idle();
    expect(f.engine.log.list({ types: ["message.decision.answer"] })).toHaveLength(1);
    expect(f.engine.log.list({ types: ["memory.updated"] })).toHaveLength(1);
  });

  it("retires an unexecutable merge with an audit record without touching the host", async () => {
    const f = await unansweredMove("invalid");
    expect(f.next.board.getDecision(f.id)).toMatchObject({ status: "withdrawn", chosen: 0 });
    expect(f.next.log.list({ types: ["decision.retired"] })[0]?.line.payload).toEqual({
      decisionId: f.id,
      reason: "thread_closed",
    });
    expect(f.model.doGenerateCalls).toHaveLength(f.before);
    expect(f.repo.merged).toEqual([]);
  });

  it("never replays or retires an uncertain external claim", async () => {
    const f = await unansweredMove("claimed");
    expect(f.next.board.getDecision(f.id)).toMatchObject({ status: "answered" });
    expect(
      f.next.log.list({ types: ["decision.retired", "decision.answer_processed"] }),
    ).toHaveLength(0);
    expect(f.model.doGenerateCalls).toHaveLength(f.before);
    expect(f.repo.merged).toEqual([]);
  });
});

it("routes committed owner decisions ahead of pending messages on the same Orchestrator", async () => {
  const f = await durable();
  const { call, thread } = await openThread(f);
  const request = {
    question: "Proceed?",
    recommended: 0,
    options: [
      { label: "Proceed", consequence: "Continue." },
      { label: "Wait", consequence: "Stop." },
    ],
  };
  const firstCard = await ok(f, call, "decision_request", request);
  const secondCard = await ok(f, call, "decision_request", { ...request, question: "Review?" });
  await f.engine.idle();
  let release!: () => void;
  let enter!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const entered = new Promise<void>((resolve) => {
    enter = resolve;
  });
  vi.spyOn(f.engine.connector, "run").mockImplementationOnce(async () => {
    enter();
    await held;
  });
  f.engine.postThreadMessage(thread.id, f.ownerId, "Hold the current model move.");
  await entered;
  try {
    const normal1 = f.engine.postThreadMessage(thread.id, f.ownerId, "Normal one.");
    const normal2 = f.engine.postThreadMessage(thread.id, f.ownerId, "Normal two.");
    const id = String(firstCard.decisionId);
    const answer1 = f.engine.answerDecision(id, f.ownerId, 0, "priority-fixture-one");
    expect(f.engine.answerDecision(id, f.ownerId, 0, "priority-fixture-one").id).toBe(answer1.id);
    const answer2 = f.engine.answerDecision(String(secondCard.decisionId), f.ownerId, 0);
    const types = ["decision.answer_started", "model.turn"];
    expect(
      f.engine.log.list({ threadId: thread.id, types: ["decision.answer_started"] }),
    ).toHaveLength(0);
    release();
    await f.engine.idle();
    expect(
      f.engine.log.list({ threadId: thread.id, types }).flatMap(({ line }) => {
        if (line.type === "decision.answer_started") return [line.causedBy];
        if (line.causedBy === normal1.id || line.causedBy === normal2.id) return [line.causedBy];
        return [];
      }),
    ).toEqual([answer1.id, answer2.id, normal1.id, normal2.id]);
  } finally {
    release();
  }
});
