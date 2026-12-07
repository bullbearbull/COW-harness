import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MockLanguageModelV4 } from "ai/test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MOVE_SHUTDOWN_MS, Router, Scheduler } from "../src/agents/scheduler.js";
import { WakeStore } from "../src/agents/wakes.js";
import { createApi } from "../src/api/app.js";
import { ManualClock } from "../src/clock.js";
import { MIGRATIONS, migrate } from "../src/db/migrations.js";
import { agentWake } from "../src/db/schema.js";
import { Engine } from "../src/engine.js";
import { recordWorkerWatchdog } from "../src/workers/watchdog.js";
import { counterRandom, FakeRepo, scriptedModel, setup, testRole } from "./helpers.js";

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const close of cleanup.splice(0).reverse()) await close();
  vi.restoreAllMocks();
});

async function closeAfterFakeDeadline(engine: Engine): Promise<void> {
  const closing = engine.close();
  try {
    await vi.advanceTimersByTimeAsync(MOVE_SHUTDOWN_MS + 1);
    await closing;
  } finally {
    vi.useRealTimers();
  }
}

function fixture(maxAgentChain?: number) {
  const dir = mkdtempSync(join(tmpdir(), "cow-wake-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const clock = new ManualClock("2026-12-04T06:00:00Z");
  const random = counterRandom();
  const quiet = scriptedModel([]);
  const start = (model = quiet.model) => {
    clock.advance(1_000);
    const engine = new Engine({
      databasePath: join(dir, "fixture.sqlite"),
      models: { coordinator: { model }, orchestrator: { model } },
      defaults: { coordinator: "coordinator", orchestrator: "orchestrator" },
      repo: new FakeRepo(),
      clock,
      random,
      ...(maxAgentChain === undefined ? {} : { maxAgentChain }),
    });
    cleanup.push(() => {
      if (engine.database.sqlite.open) return engine.close();
    });
    return engine;
  };
  const engine = start();
  const owner = engine.addPerson({ handle: "owner", displayName: "Fixture owner" });
  const project = engine.createProject({
    key: "WAKE",
    name: "Wake fixture",
    ownerId: owner.id,
    settings: {},
  });
  return { engine, owner, project, start, clock, quiet };
}

const rows = (engine: Engine) => engine.database.db.select().from(agentWake).all();

function unresponsiveScope(
  engine: Engine,
  projectId: string,
  unthreaded = false,
  ownerId?: string,
  decisionOnly = false,
) {
  const { board } = engine;
  const orchestrator = board.createActor({
    kind: "orchestrator",
    handle: "fixture-orchestrator",
    displayName: "Fixture orchestrator",
  });
  const thread = board.createThread({
    projectId,
    title: "Fixture thread",
    goal: "Fixture goal",
    orchestratorId: orchestrator.id,
    openEventId: decisionOnly
      ? engine.log.append({
          projectId,
          threadId: null,
          type: "issue.decision_thread_opened",
          actor: { kind: "system", id: engine.system.id },
          trust: "relay",
          payload: {},
        }).id
      : engine.ids.next("evt"),
  });
  const meta = {
    ...(ownerId === undefined
      ? { actor: { kind: "orchestrator", id: orchestrator.id } as const, trust: "relay" as const }
      : { actor: { kind: "human", id: ownerId } as const, trust: "principal" as const }),
    threadId: unthreaded ? null : thread.id,
  };
  const issue = board.createIssue(
    {
      projectId,
      threadId: unthreaded ? null : thread.id,
      title: "Fixture issue",
      description: "Fixture description",
      statusId: "in_progress",
      spec: { allowedPaths: [] },
    },
    meta,
  );
  const workerRole = testRole("explore");
  const worker = engine.addWorker(workerRole);
  const session = board.createSession(
    {
      issueId: issue.id,
      workerId: worker.id,
      roleId: workerRole.id,
      model: "fixture",
      effort: null,
      trigger: "worker_call",
      directiveCommentId: null,
      writes: false,
      branch: null,
      state: "pending",
    },
    meta,
  );
  const notice = {
    projectId,
    threadId: unthreaded ? null : thread.id,
    actor: { kind: "worker", id: worker.id } as const,
    trust: "relay" as const,
    type: "session.unresponsive",
    payload: { sessionId: session.id, issueId: issue.id, reason: "first_activity_timeout" },
  };
  return { orchestrator, thread, notice };
}

describe("durable routing", () => {
  it("wakes at the stale deadline after activity and restart without a session view", async () => {
    vi.useFakeTimers();
    const { engine, project, clock, start, quiet } = fixture();
    const { orchestrator, notice } = unresponsiveScope(engine, project.id);
    const { sessionId, issueId } = notice.payload;
    engine.board.setSessionState(sessionId, "active", notice);
    clock.advance(20 * 60_000);
    await vi.advanceTimersByTimeAsync(20 * 60_000);
    engine.board.addActivity({
      sessionId,
      authorId: notice.actor.id,
      type: "thought",
      body: "Fixture",
    });
    await engine.close();
    clock.advance(10 * 60_000);
    const next = start();
    await vi.advanceTimersByTimeAsync(0);
    expect(next.log.list({ types: ["session.stale"] })).toEqual([]);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    let rollback = true;
    const remove = next.log.subscribeBeforeCommit(({ line }) => {
      if (line.type === "session.stale" && rollback) {
        rollback = false;
        throw new Error("Synthetic stale event transaction failure.");
      }
    });
    clock.advance(20 * 60_000);
    await vi.advanceTimersByTimeAsync(20 * 60_000 - 1_000);
    expect(next.log.list({ types: ["session.stale"] })).toEqual([]);
    expect(rows(next)).toEqual([]);
    expect(warn).toHaveBeenCalledWith("Could not record a stale Worker session.");
    remove();
    clock.advance(1_000);
    await vi.advanceTimersByTimeAsync(1_000);
    await next.idle();

    const stale = next.log.list({ types: ["session.stale"] });
    expect(stale.map(({ line }) => line.payload)).toEqual([
      { sessionId, issueId, reason: "activity_stale" },
    ]);
    expect(rows(next)).toMatchObject([
      { agentId: orchestrator.id, triggerId: stale[0]?.line.id, state: "done" },
    ]);
    expect(quiet.prompts).toHaveLength(1);
    expect(quiet.prompts[0]).toContain("activity_stale");
    expect(quiet.prompts[0]).not.toContain(sessionId);
    expect(next.board.getSession(sessionId)?.state).toBe("active");

    await next.close();
    const restarted = start();
    clock.advance(60 * 60_000);
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    await restarted.idle();
    expect(restarted.log.list({ types: ["session.stale"] })).toHaveLength(1);
    expect(rows(restarted)).toHaveLength(1);
    expect(quiet.prompts).toHaveLength(1);
  });

  it.each([
    { type: "session.stale", reason: "activity_stale" },
    { type: "session.run_limit", reason: "run_limit_exceeded" },
  ])(
    "keeps $type scoped, content-free, and deduplicated across restart",
    async ({ type, reason }) => {
      const { engine, project, start, quiet } = fixture();
      const { orchestrator, notice } = unresponsiveScope(engine, project.id);
      const signal = { ...notice, type, payload: { ...notice.payload, reason } };
      engine.log.append({ ...signal, actor: { kind: "worker", id: orchestrator.id } });
      engine.log.append({ ...signal, payload: { ...signal.payload, reason: "wrong" } });
      expect(rows(engine)).toEqual([]);
      const first = engine.log.append({
        ...signal,
        payload: {
          ...signal.payload,
          directive: "fixture-never-render-directive",
          output: "fixture-never-render-output",
          original: "fixture-never-render-original",
        },
      });
      await engine.idle();
      await engine.close();
      const restarted = start();
      restarted.log.append(signal);
      await restarted.idle();
      expect(rows(restarted)).toMatchObject([
        { agentId: orchestrator.id, triggerId: first.id, state: "done", attempts: 1 },
      ]);
      expect(quiet.prompts).toHaveLength(1);
      expect(quiet.prompts[0]).toContain(reason);
      expect(quiet.prompts[0]).not.toContain("fixture-never-render");
    },
  );

  it.each([
    { type: "session.stale", reason: "activity_stale" },
    { type: "session.run_limit", reason: "run_limit_exceeded" },
  ])("applies the closed-thread and project chain fences to $type", async ({ type, reason }) => {
    const { engine, project, quiet } = fixture(0);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { thread, notice } = unresponsiveScope(engine, project.id);
    const signal = { ...notice, type, payload: { ...notice.payload, reason } };
    const limited = engine.log.append(signal);
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      `agent chain limit reached in ${project.id}; ${limited.id} wakes nobody`,
    );
    engine.board.setThreadStatus(thread.id, "hidden");
    const closed = engine.log.append(signal);
    expect(
      engine.log.list({ types: ["thread.work_rejected"], causedBy: closed.id })[0]?.line.payload,
    ).toMatchObject({ operation: "wake", reason: "thread_closed" });
    await engine.idle();
    expect(rows(engine)).toEqual([]);
    expect(quiet.prompts).toEqual([]);
  });

  it.each(["worker", "scoped message", "threadless message"] as const)(
    "leaves a queued %s wake untouched if the thread closes before its claim",
    async (kind) => {
      const { engine, owner, project, quiet, start } = fixture();
      const { orchestrator, thread, notice } = unresponsiveScope(engine, project.id);
      const trigger =
        kind === "worker"
          ? engine.log.append({
              ...notice,
              type: "session.run_limit",
              payload: { ...notice.payload, reason: "run_limit_exceeded" },
            })
          : engine.messages.post({
              projectId: project.id,
              ...(kind === "scoped message" ? { threadId: thread.id } : {}),
              from: { kind: "human", id: owner.id },
              to: { kind: "orchestrator", id: orchestrator.id },
              body: { text: "A queued fixture message." },
              kind: "chat.message",
              trust: "principal",
            });
      engine.board.setThreadStatus(thread.id, "hidden");
      await engine.idle();
      expect(rows(engine)).toMatchObject([{ triggerId: trigger.id, state: "queued", attempts: 0 }]);
      expect(engine.log.list({ types: ["thread.work_rejected"], causedBy: trigger.id })).toEqual(
        [],
      );
      expect(quiet.prompts).toHaveLength(0);
      await engine.close();

      const next = start();
      await next.idle();
      expect(rows(next)).toMatchObject([{ triggerId: trigger.id, state: "queued", attempts: 0 }]);
      expect(
        next.board.changeThreadLifecycle(thread.id, "reopen", {
          threadId: thread.id,
          actor: { kind: "human", id: owner.id },
          trust: "principal",
        }),
      ).toMatchObject({ accepted: true, status: "working" });
      await next.idle();
      expect(rows(next)).toMatchObject([{ triggerId: trigger.id, state: "done", attempts: 1 }]);
      expect(quiet.prompts).toHaveLength(1);
    },
  );

  it("does not repeat a Worker watchdog reason when the issue acquires a thread", () => {
    const { engine, project } = fixture();
    const { thread, notice } = unresponsiveScope(engine, project.id, true);
    const { sessionId, issueId } = notice.payload;
    const row = engine.board.getSession(sessionId);
    const issue = engine.board.getIssue(issueId);
    if (!row || !issue) throw new Error("Missing fixture scope.");
    recordWorkerWatchdog(engine.log, row, issue, "session.stale");
    engine.board.linkIssueDecisionThread(issue, thread, {
      actor: { kind: "system", id: engine.system.id },
      trust: "relay",
      threadId: thread.id,
    });
    const linked = engine.board.getIssue(issueId);
    if (!linked) throw new Error("Missing linked fixture issue.");
    expect(linked.threadId).toBe(thread.id);
    recordWorkerWatchdog(engine.log, row, linked, "session.stale");
    const notices = engine.log.list({ types: ["session.stale"], sessionId, issueId });
    expect(notices.map(({ line }) => line.thread)).toEqual([null]);
    expect(rows(engine)).toMatchObject([
      { agentId: thread.orchestratorId, triggerId: notices[0]?.line.id },
    ]);
  });

  it.each([
    { type: "session.stale", reason: "activity_stale" },
    { type: "session.run_limit", reason: "run_limit_exceeded" },
  ] as const)(
    "delivers threadless $type to the original caller rather than a later different thread",
    async ({ type, reason }) => {
      const { engine, project, owner, quiet, start } = fixture();
      const original = unresponsiveScope(engine, project.id, true);
      const differentActor = engine.board.createActor({
        kind: "orchestrator",
        handle: "fixture-different",
        displayName: "Different fixture orchestrator",
      });
      const different = engine.board.createThread({
        projectId: project.id,
        title: "Different fixture thread",
        goal: "Must not receive this notice.",
        orchestratorId: differentActor.id,
        openEventId: engine.ids.next("evt"),
      });
      const pending = {
        ...original.notice,
        type,
        payload: { ...original.notice.payload, reason },
      };
      const recorded = engine.log.append(pending);
      await engine.idle();
      expect(rows(engine)).toMatchObject([
        { agentId: original.orchestrator.id, triggerId: recorded.id, state: "done" },
      ]);
      const issue = engine.board.getIssue(pending.payload.issueId);
      if (!issue) throw new Error("Missing fixture issue.");
      engine.board.linkIssueDecisionThread(issue, different, {
        actor: { kind: "human", id: owner.id },
        trust: "principal",
        threadId: different.id,
      });
      await engine.idle();
      await engine.close();
      const recovered = start();
      await recovered.idle();
      expect(rows(recovered)).toMatchObject([
        { agentId: original.orchestrator.id, triggerId: recorded.id, state: "done", attempts: 1 },
      ]);
      expect(quiet.prompts).toHaveLength(1);
    },
  );

  it.each([
    { type: "session.stale", reason: "activity_stale" },
    { type: "session.run_limit", reason: "run_limit_exceeded" },
  ] as const)(
    "keeps an owner-started threadless $type journal-only even after a decision link and restart",
    async ({ type, reason }) => {
      const { engine, owner, project, quiet, start } = fixture();
      const { thread, notice } = unresponsiveScope(engine, project.id, true, owner.id);
      const pending = {
        ...notice,
        type,
        payload: {
          ...notice.payload,
          reason,
          directive: "fixture-hidden-directive",
          output: "fixture-hidden-output",
          original: "fixture-hidden-conversation",
        },
      };
      const recorded = engine.log.append(pending);
      await engine.idle();
      expect(rows(engine)).toEqual([]);
      expect(quiet.prompts).toEqual([]);
      await engine.close();
      const restarted = start();
      const issue = restarted.board.getIssue(notice.payload.issueId);
      if (!issue) throw new Error("Missing fixture issue.");
      restarted.board.linkIssueDecisionThread(issue, thread, {
        actor: { kind: "human", id: owner.id },
        trust: "principal",
        threadId: thread.id,
      });
      await restarted.idle();
      expect(restarted.board.getIssue(issue.id)?.threadId).toBe(thread.id);
      expect(rows(restarted)).toEqual([]);
      await restarted.close();
      const next = start();
      await next.idle();
      expect(rows(next)).toEqual([]);
      expect(
        next.log.list({ types: [type], issueId: issue.id }).map(({ line }) => line.id),
      ).toEqual([recorded.id]);
      expect(quiet.prompts).toEqual([]);
    },
  );

  it.each([
    { type: "session.stale", reason: "activity_stale" },
    { type: "session.run_limit", reason: "run_limit_exceeded" },
  ] as const)(
    "keeps owner-started $type journal-only on an ordinary linked thread",
    async ({ type, reason }) => {
      const { engine, owner, project, quiet, start } = fixture();
      const { thread, notice } = unresponsiveScope(engine, project.id, false, owner.id);
      const { sessionId, issueId } = notice.payload;
      const session = engine.board.getSession(sessionId);
      const issue = engine.board.getIssue(issueId);
      if (!session || !issue) throw new Error("Missing fixture issue or session.");
      recordWorkerWatchdog(engine.log, session, issue, type);
      recordWorkerWatchdog(engine.log, session, issue, type);
      await engine.idle();
      expect(rows(engine)).toEqual([]);
      expect(quiet.prompts).toEqual([]);
      await engine.close();
      const next = start();
      await next.idle();
      expect(next.log.list({ types: [type], issueId, sessionId })).toMatchObject([
        { line: { thread: thread.id, payload: { reason } } },
      ]);
      expect(rows(next)).toEqual([]);
      expect(quiet.prompts).toEqual([]);
    },
  );

  it.each([
    { type: "session.stale", reason: "activity_stale" },
    { type: "session.run_limit", reason: "run_limit_exceeded" },
  ] as const)(
    "does not wake a decision-only thread for $type first recorded after linking",
    async ({ type, reason }) => {
      const { engine, owner, project, quiet, start } = fixture();
      const { thread, notice } = unresponsiveScope(engine, project.id, true, owner.id);
      const { sessionId, issueId } = notice.payload;
      const session = engine.board.getSession(sessionId);
      const issue = engine.board.getIssue(issueId);
      if (!session || !issue) throw new Error("Missing fixture issue or session.");
      engine.board.linkIssueDecisionThread(issue, thread, {
        actor: { kind: "human", id: owner.id },
        trust: "principal",
        threadId: thread.id,
      });
      const linked = engine.board.getIssue(issueId);
      if (!linked) throw new Error("Missing linked fixture issue.");
      expect(linked.threadId).toBe(thread.id);
      expect(engine.log.list({ types: [type], issueId, sessionId })).toEqual([]);
      recordWorkerWatchdog(engine.log, session, linked, type);
      await engine.idle();
      expect(rows(engine)).toEqual([]);
      expect(quiet.prompts).toEqual([]);
      await engine.close();
      const next = start();
      await next.idle();
      expect(next.log.list({ types: [type], issueId, sessionId })).toMatchObject([
        { line: { thread: thread.id, payload: { reason } } },
      ]);
      expect(rows(next)).toEqual([]);
      expect(quiet.prompts).toEqual([]);
    },
  );

  it("blocks completion for the intended orchestrator's queued threadless wake", () => {
    const { engine, owner, project } = fixture();
    const { thread, notice } = unresponsiveScope(engine, project.id, true);
    vi.spyOn(engine.scheduler, "enqueue").mockImplementation(() => {});
    const recorded = engine.log.append({
      ...notice,
      type: "session.run_limit",
      payload: { ...notice.payload, reason: "run_limit_exceeded" },
    });
    const meta = {
      threadId: thread.id,
      actor: { kind: "human", id: owner.id } as const,
      trust: "principal" as const,
    };
    expect(engine.board.changeThreadLifecycle(thread.id, "complete", meta)).toMatchObject({
      accepted: false,
      blockers: [{ kind: "wake", id: recorded.id }],
    });
  });

  it("recovers one queued unresponsive wake and ignores repeat notices after restart", async () => {
    const { engine, project, start, quiet } = fixture();
    const { orchestrator, notice } = unresponsiveScope(engine, project.id);
    const enqueue = vi.spyOn(engine.scheduler, "enqueue").mockImplementation(() => {});
    const first = engine.log.append({
      ...notice,
      payload: {
        ...notice.payload,
        directive: "fixture-never-render-this",
        output: "fixture-never-render-that",
      },
    });
    expect(rows(engine)).toMatchObject([
      { agentId: orchestrator.id, triggerId: first.id, state: "queued" },
    ]);
    enqueue.mockRestore();
    await engine.close();
    const recovered = start();
    recovered.log.append(notice);
    await recovered.idle();
    expect(rows(recovered)).toMatchObject([
      { agentId: orchestrator.id, triggerId: first.id, state: "done", attempts: 1 },
    ]);
    expect(quiet.prompts).toHaveLength(1);
    expect(quiet.prompts[0]).toContain("first_activity_timeout");
    expect(quiet.prompts[0]).not.toContain("fixture-never-render");
  });

  it("logs a chain-limited Worker notice without changing its session or reviving the wake", async () => {
    const { engine, owner, project, quiet, start } = fixture(1);
    const { notice } = unresponsiveScope(engine, project.id);
    const session = engine.board.getSession(notice.payload.sessionId);
    expect(session?.state).toBe("pending");

    const relay = engine.messages.post({
      projectId: project.id,
      from: { kind: "system", id: engine.system.id },
      to: { kind: "coordinator", id: project.coordinatorId },
      kind: "chat.message",
      trust: "relay",
      body: { text: "Spend the project relay budget." },
    });
    await engine.idle();
    expect(rows(engine)).toMatchObject([{ triggerId: relay.id, state: "done" }]);
    expect(quiet.prompts).toHaveLength(1);

    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const limited = engine.log.append(notice);
    await engine.idle();
    expect(engine.log.get(limited.id)?.line).toMatchObject({
      type: "session.unresponsive",
      payload: notice.payload,
    });
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      `agent chain limit reached in ${project.id}; ${limited.id} wakes nobody`,
    );
    expect(rows(engine).some(({ triggerId }) => triggerId === limited.id)).toBe(false);
    expect(engine.board.getSession(notice.payload.sessionId)).toEqual(session);
    expect(quiet.prompts).toHaveLength(1);

    const reset = engine.postChat(project.id, owner.id, "Reset the project chain.");
    await engine.idle();
    await engine.close();
    const recovered = start();
    await recovered.idle();
    expect(rows(recovered)).toMatchObject([
      { triggerId: relay.id, state: "done" },
      { triggerId: reset.id, state: "done" },
    ]);
    expect(recovered.log.get(limited.id)?.line.type).toBe("session.unresponsive");
    expect(recovered.board.getSession(notice.payload.sessionId)).toEqual(session);
    expect(quiet.prompts).toHaveLength(2);
  });

  it("uses the closed-thread fence for a Worker unresponsive notice", async () => {
    const { engine, project, quiet } = fixture();
    const { thread, notice } = unresponsiveScope(engine, project.id);
    engine.board.setThreadStatus(thread.id, "done");
    const first = engine.log.append(notice);
    await engine.idle();
    expect(rows(engine)).toEqual([]);
    expect(quiet.prompts).toEqual([]);
    expect(engine.board.getThread(thread.id)?.status).toBe("done");
    expect(
      engine.log.list({ types: ["thread.work_rejected"], causedBy: first.id })[0]?.line.payload,
    ).toMatchObject({ operation: "wake", reason: "thread_closed" });
  });

  it("migrates main v17 through durable wakes without changing publication receipts, audit or model input", () => {
    const { engine } = fixture();
    const { sqlite } = engine.database;
    const auditKey = () => sqlite.prepare("SELECT key FROM audit_installation").pluck().get();
    const originalKey = auditKey();
    const snapshot = { sha: "a".repeat(64), json: JSON.stringify({ fixture: "redacted request" }) };
    sqlite
      .prepare("INSERT INTO model_turn_input (sha, json) VALUES (?, ?)")
      .run(snapshot.sha, snapshot.json);
    const receipt = {
      key: "publication-fixture",
      input_hash: "b".repeat(64),
      result: JSON.stringify({ pullNumber: 42 }),
      created_at: "2026-12-04T06:00:00Z",
      attempt: "fixture-attempt",
      expected_head: "c".repeat(40),
    };
    sqlite
      .prepare(`
      INSERT INTO external_effect (key, input_hash, result, created_at, attempt, expected_head)
      VALUES (@key, @input_hash, @result, @created_at, @attempt, @expected_head)
    `)
      .run(receipt);
    sqlite.exec(`
      ALTER TABLE thread DROP COLUMN hidden;
      DROP INDEX event_model_usage_history;
      DROP INDEX event_model_error_history;
      DROP INDEX agent_activity_latest_elicitation;
      DROP TABLE agent_wake;
      DROP TABLE agent_wake_chain;
      DROP INDEX event_wake_tool_call;
      PRAGMA user_version = 17;
    `);
    migrate(sqlite);
    expect(sqlite.pragma("user_version", { simple: true })).toBe(MIGRATIONS.length);
    expect(rows(engine)).toEqual([]);
    expect(auditKey()).toEqual(originalKey);
    expect(
      sqlite
        .prepare(`
        SELECT key, input_hash, result, created_at, attempt, expected_head
        FROM external_effect WHERE key = ?
      `)
        .get(receipt.key),
    ).toEqual(receipt);
    expect(sqlite.prepare("SELECT sha, json FROM model_turn_input").all()).toEqual([snapshot]);
  });

  it.each(["postChat", "thread_open"] as const)(
    "preserves the %s wake committed after close starts",
    async (kind) => {
      const { engine: seed, owner, project, start, quiet } = fixture();
      await seed.close();
      let entered!: () => void;
      const ready = new Promise<void>((resolve) => {
        entered = resolve;
      });
      let release!: () => void;
      const waiting = new Promise<void>((resolve) => {
        release = resolve;
      });
      const opener = () =>
        scriptedModel([
          {
            calls: [
              {
                name: "thread_open",
                input: {
                  title: "Shutdown fixture",
                  goal: "Persist the Orchestrator wake.",
                  citeMessageIds: [initial.id],
                },
              },
            ],
          },
        ]).model;
      const silent = scriptedModel([]).model;
      let first = true;
      const model = new MockLanguageModelV4({
        doGenerate: async (options) => {
          if (!first) return silent.doGenerate(options);
          first = false;
          entered();
          await waiting;
          return (kind === "thread_open" ? opener() : silent).doGenerate(options);
        },
      });
      const running = start(model);
      const initial = running.postChat(project.id, owner.id, "Finish while closing.");
      await ready;
      const closing = running.close();
      const chat =
        kind === "postChat"
          ? running.postChat(project.id, owner.id, "Accepted during shutdown.")
          : undefined;
      release();
      await closing;
      const next = start();
      const target = chat?.id ?? next.log.list({ types: ["message.thread.open"] })[0]?.line.id;
      expect(target).toBeDefined();
      expect(rows(next).find(({ triggerId }) => triggerId === target)).toMatchObject({
        state: "queued",
        attempts: 0,
      });
      await next.idle();
      expect(quiet.prompts).toHaveLength(1);
      expect(rows(next).find(({ triggerId }) => triggerId === target)).toMatchObject({
        state: "done",
        attempts: 1,
      });
    },
  );

  it("commits the wake with its trigger and resumes it after immediate shutdown", async () => {
    const { engine, owner, project, start, quiet } = fixture();
    const trigger = engine.postChat(project.id, owner.id, "Queued fixture");
    expect(rows(engine)).toMatchObject([{ triggerId: trigger.id, state: "queued", attempts: 0 }]);
    engine.close();
    const next = start();
    await next.idle();
    expect(quiet.prompts).toHaveLength(1);
    expect(rows(next)).toMatchObject([{ state: "done", attempts: 1 }]);
    next.close();
    await start().idle();
    expect(quiet.prompts).toHaveLength(1);
  });

  it("parks an unknown wake through queue processing and restarts, diagnosing it once", async () => {
    const { engine, owner, project, start, quiet } = fixture();
    const unknown = engine.log.append({
      projectId: project.id,
      threadId: null,
      actor: { kind: "human", id: owner.id },
      trust: "principal",
      type: "decision.future_wake",
      payload: { text: "Fixture trigger content must not reach the diagnostic." },
    });
    engine.database.db
      .insert(agentWake)
      .values({
        agentId: project.coordinatorId,
        triggerId: unknown.id,
        state: "queued",
        attempts: 0,
        queuedAt: unknown.ts,
      })
      .run();
    engine.scheduler.enqueue(project.coordinatorId, unknown.id);
    expect(await engine.idle()).toBeUndefined();
    const diagnostics = (e: Engine) =>
      e.log.list({ types: ["agent.wake_interrupted"] }).map(({ line }) => line.payload);
    expect(rows(engine)).toMatchObject([{ triggerId: unknown.id, state: "queued", attempts: 0 }]);
    expect(diagnostics(engine)).toEqual([
      {
        wakeId: `${project.coordinatorId}:${unknown.id}`,
        triggerType: "decision.future_wake",
      },
    ]);
    expect(quiet.prompts).toHaveLength(0);
    const known = engine.postChat(project.id, owner.id, "Known wake");
    await engine.close();
    const second = start();
    await second.idle();
    expect(rows(second)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ triggerId: unknown.id, state: "queued", attempts: 0 }),
        expect.objectContaining({ triggerId: known.id, state: "done", attempts: 1 }),
      ]),
    );
    expect(quiet.prompts).toHaveLength(1);
    expect(diagnostics(second)).toHaveLength(1);
    await second.close();
    const third = start();
    await third.idle();
    expect(diagnostics(third)).toHaveLength(1);
    expect(rows(third)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ triggerId: unknown.id, state: "queued", attempts: 0 }),
      ]),
    );
  });

  it("fails unsupported running wakes without exact durable completion and never reruns them", async () => {
    const { engine, owner, project, start, clock, quiet } = fixture();
    const store = new WakeStore(engine.database.db, clock, {
      log: engine.log,
      systemActorId: engine.system.id,
    });
    function running() {
      const event = engine.log.append({
        projectId: project.id,
        threadId: null,
        actor: { kind: "human", id: owner.id },
        trust: "principal",
        type: "decision.future_running_wake",
        payload: { text: "Unknown fixture body." },
      });
      engine.database.db
        .insert(agentWake)
        .values({
          agentId: project.coordinatorId,
          triggerId: event.id,
          state: "running",
          attempts: 1,
          queuedAt: event.ts,
          startedAt: event.ts,
        })
        .run();
      return event;
    }
    const done = running();
    const failed = running();
    const unconfirmed = running();
    store.recordCompletion(project.coordinatorId, done.id, 1, "done");
    store.recordCompletion(project.coordinatorId, failed.id, 1, "failed");
    // A different attempt or a principal's asserted outcome is not trusted.
    store.recordCompletion(project.coordinatorId, unconfirmed.id, 2, "done");
    engine.log.append({
      projectId: project.id,
      threadId: null,
      actor: { kind: "human", id: owner.id },
      trust: "principal",
      type: "agent.wake_completed",
      causedBy: unconfirmed.id,
      payload: { agentId: project.coordinatorId, attempts: 1, state: "done" },
    });
    await engine.close();
    for (let boot = 0; boot < 2; boot++) {
      const next = start();
      await next.idle();
      expect(rows(next)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            triggerId: done.id,
            state: "done",
            attempts: 1,
            finishedAt: expect.any(String),
          }),
          expect.objectContaining({
            triggerId: failed.id,
            state: "failed",
            attempts: 1,
            finishedAt: expect.any(String),
          }),
          expect.objectContaining({
            triggerId: unconfirmed.id,
            state: "failed",
            attempts: 1,
            finishedAt: expect.any(String),
          }),
        ]),
      );
      expect(
        next.log.list({ types: ["agent.wake_interrupted"] }).map(({ line }) => line.payload),
      ).toEqual([
        {
          wakeId: `${project.coordinatorId}:${unconfirmed.id}`,
          triggerType: "decision.future_running_wake",
        },
      ]);
      expect(
        next.log
          .list({ types: ["agent.wake_completed"] })
          .map(({ line }) => line)
          .filter(
            (line) =>
              line.causedBy === unconfirmed.id &&
              line.actor.kind === "system" &&
              line.payload.attempts === 1,
          )
          .map((line) => line.payload),
      ).toEqual([
        {
          agentId: project.coordinatorId,
          attempts: 1,
          state: "failed",
          reason: "unsupported_trigger_interrupted",
        },
      ]);
      expect(quiet.prompts).toHaveLength(0);
      await next.close();
    }
  });

  it("rolls the trigger and its prepared wake back together, before scheduling either", async () => {
    const { engine, owner, project, quiet } = fixture();
    const unsubscribe = engine.log.subscribeBeforeCommit(({ line }) => {
      if (line.type === "message.chat.message") {
        expect(rows(engine)).toMatchObject([{ triggerId: line.id, state: "queued" }]);
        throw new Error("fixture transaction abort");
      }
    });
    expect(() => engine.postChat(project.id, owner.id, "Rollback fixture")).toThrow(
      "fixture transaction abort",
    );
    unsubscribe();
    await engine.idle();
    expect(engine.log.list({ types: ["message.chat.message"] })).toEqual([]);
    expect(rows(engine)).toEqual([]);
    expect(quiet.prompts).toEqual([]);
  });

  it("replays a running wake without model or tool evidence once, but not after a second interruption", async () => {
    const { engine, owner, project, start, clock, quiet } = fixture();
    const trigger = engine.postChat(project.id, owner.id, "Interrupted fixture");
    const store = new WakeStore(engine.database.db, clock);
    expect(store.start(project.coordinatorId, trigger.id)).toBe(1);
    engine.close();

    let entered!: () => void;
    const running = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const signalModel = new MockLanguageModelV4({
      doGenerate: async () => {
        entered();
        return new Promise<never>(() => {});
      },
    });
    const retry = start(signalModel);
    await running;
    expect(rows(retry)).toMatchObject([{ state: "running", attempts: 2 }]);
    expect(retry.log.list({ types: ["agent.wake_interrupted"] })[0]?.line.payload).toMatchObject({
      status: "queued_for_retry",
    });
    vi.useFakeTimers();
    await closeAfterFakeDeadline(retry);
    const stopped = start();
    await stopped.idle();
    expect(quiet.prompts).toEqual([]);
    expect(rows(stopped)).toMatchObject([{ state: "failed", attempts: 2 }]);
    expect(
      stopped.log.list({ types: ["agent.wake_interrupted"] }).at(-1)?.line.payload,
    ).toMatchObject({
      status: "operator_review_required",
      reason: "retry_limit",
    });
  });

  it("never replays a running wake with tool.call evidence", async () => {
    const { engine, owner, project, start, clock, quiet } = fixture();
    const trigger = engine.postChat(project.id, owner.id, "Tool fence fixture");
    const store = new WakeStore(engine.database.db, clock);
    expect(store.start(project.coordinatorId, trigger.id)).toBe(1);
    engine.log.append({
      projectId: project.id,
      threadId: null,
      type: "tool.call",
      actor: { kind: "coordinator", id: project.coordinatorId },
      trust: "relay",
      causedBy: trigger.id,
      payload: { tool: "thread_list", callId: "fixture-call", input: {} },
    });
    engine.close();
    const next = start();
    await next.idle();
    expect(quiet.prompts).toEqual([]);
    expect(rows(next)).toMatchObject([{ state: "failed", attempts: 1 }]);
    expect(next.log.list({ types: ["agent.wake_interrupted"] })[0]?.line).toMatchObject({
      causedBy: trigger.id,
      payload: { status: "operator_review_required", reason: "tool_call_recorded", attempts: 1 },
    });
  });

  it("does not replay a wake with a recorded model turn even without a tool call", async () => {
    const { engine, owner, project, start, clock, quiet } = fixture();
    const trigger = engine.postChat(project.id, owner.id, "Model fence fixture");
    const store = new WakeStore(engine.database.db, clock);
    expect(store.start(project.coordinatorId, trigger.id)).toBe(1);
    engine.log.append({
      projectId: project.id,
      threadId: null,
      type: "model.turn",
      actor: { kind: "coordinator", id: project.coordinatorId },
      trust: "relay",
      causedBy: trigger.id,
      payload: { role: "coordinator" },
    });
    await engine.close();
    const next = start();
    await next.idle();
    expect(quiet.prompts).toEqual([]);
    expect(rows(next)).toMatchObject([{ triggerId: trigger.id, state: "failed", attempts: 1 }]);
    expect(next.log.list({ types: ["agent.wake_interrupted"] })[0]?.line).toMatchObject({
      causedBy: trigger.id,
      payload: { status: "operator_review_required", reason: "model_turn_recorded", attempts: 1 },
    });
  });

  it.each([false, true])(
    "retries only the completion write and recovers its marker if retries exhaust (%s)",
    async (exhausted) => {
      const { engine: seed, owner, project, start, quiet } = fixture();
      await seed.close();
      const model = scriptedModel([
        { calls: [{ name: "thread_list", input: {} }] },
        { text: "Done." },
      ]);
      const engine = start(model.model);
      vi.useFakeTimers();
      const retry = vi.spyOn(WakeStore.prototype, "finish");
      const busy = () => {
        throw Object.assign(new Error("Fixture completion contention."), { code: "SQLITE_BUSY" });
      };
      if (exhausted) retry.mockImplementation(busy);
      else retry.mockImplementationOnce(busy);
      const warn = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        const trigger = engine.postChat(project.id, owner.id, "Completion fixture.");
        const idle = engine.idle();
        await vi.runAllTimersAsync();
        await idle;
        expect(retry).toHaveBeenCalledTimes(exhausted ? 5 : 2);
        expect(retry.mock.calls).toEqual(
          Array.from({ length: exhausted ? 5 : 2 }, () => [
            project.coordinatorId,
            trigger.id,
            1,
            "done",
          ]),
        );
        expect(warn).toHaveBeenCalledTimes(exhausted ? 1 : 0);
        expect(engine.log.list({ types: ["tool.call"] })).toHaveLength(1);
        const marker = engine.log.list({ types: ["agent.wake_completed"] });
        expect(marker).toHaveLength(1);
        expect(marker[0]?.line).toMatchObject({
          causedBy: trigger.id,
          payload: { agentId: project.coordinatorId, attempts: 1, state: "done" },
        });
        expect(rows(engine)).toMatchObject([
          { triggerId: trigger.id, attempts: 1, state: exhausted ? "running" : "done" },
        ]);
        retry.mockRestore();
        await engine.close();
        const next = start();
        await next.idle();
        expect(quiet.prompts).toEqual([]);
        expect(rows(next)).toMatchObject([{ triggerId: trigger.id, attempts: 1, state: "done" }]);
        expect(next.log.list({ types: ["agent.wake_interrupted"] })).toEqual([]);
      } finally {
        retry.mockRestore();
        await closeAfterFakeDeadline(engine);
      }
    },
  );

  it("does not make duplicate moves from a repeated committed notification", async () => {
    const { engine, owner, project, quiet, clock } = fixture();
    const trigger = engine.postChat(project.id, owner.id, "Dedup fixture");
    const store = new WakeStore(engine.database.db, clock);
    const router = new Router(engine.board, engine.scheduler, store, 20);
    const stored = engine.log.get(trigger.id);
    if (stored === undefined) throw new Error("fixture trigger missing");
    router.route(stored);
    router.route(stored);
    await engine.idle();
    router.route(stored);
    await engine.idle();
    expect(quiet.prompts).toHaveLength(1);
    expect(rows(engine)).toMatchObject([{ state: "done", attempts: 1 }]);
  });

  it("keeps running and queued wakes durable when closing", async () => {
    let enter!: (signal: AbortSignal | undefined) => void;
    const entered = new Promise<AbortSignal | undefined>((resolve) => {
      enter = resolve;
    });
    const startedModel = new MockLanguageModelV4({
      doGenerate: async (options) => {
        enter(options.abortSignal);
        return new Promise<never>(() => {});
      },
    });
    const { engine: seed, owner, project, start, quiet } = fixture();
    seed.close();
    const engine = start(startedModel);
    const running = engine.postChat(project.id, owner.id, "Running fixture");
    const queued = engine.postChat(project.id, owner.id, "Waiting fixture");
    const wake = (e: Engine, id: string) => rows(e).find(({ triggerId }) => triggerId === id);
    const signal = await entered;
    const idle = engine.idle();
    expect(wake(engine, running.id)).toMatchObject({ state: "running" });
    expect(wake(engine, queued.id)).toMatchObject({ state: "queued" });
    vi.useFakeTimers();
    try {
      engine.close();
      expect(signal?.aborted).toBe(false);
      expect(() => start()).toThrow("already open by another COW Engine");
      await vi.advanceTimersByTimeAsync(MOVE_SHUTDOWN_MS - 1);
      expect(signal?.aborted).toBe(false);
      expect(wake(engine, running.id)).toMatchObject({ state: "running" });
      expect(wake(engine, queued.id)).toMatchObject({ state: "queued" });
    } finally {
      await closeAfterFakeDeadline(engine);
    }
    expect(signal?.aborted).toBe(true);
    await idle;
    const next = start();
    await next.idle();
    expect(quiet.prompts).toHaveLength(2);
    expect(wake(next, running.id)).toMatchObject({ attempts: 2, state: "done" });
    expect(wake(next, queued.id)).toMatchObject({ attempts: 1, state: "done" });
  });

  it("does not replay a tool-bearing move that exceeded the shutdown deadline", async () => {
    const { engine: seed, owner, project, start, quiet } = fixture();
    await seed.close();
    const model = scriptedModel([{ calls: [{ name: "thread_list", input: {} }] }]).model;
    const engine = start(model);
    const run = engine.tools.run.bind(engine.tools);
    let entered!: () => void;
    const toolPending = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let release!: () => void;
    const acknowledgement = new Promise<void>((resolve) => {
      release = resolve;
    });
    vi.spyOn(engine.tools, "run").mockImplementation(async (...args) => {
      const result = await run(...args);
      entered();
      await acknowledgement;
      return result;
    });
    const trigger = engine.postChat(project.id, owner.id, "Tool is in progress");
    await toolPending;
    expect(engine.log.list({ types: ["tool.call"] })[0]?.line.causedBy).toBe(trigger.id);
    vi.useFakeTimers();
    try {
      engine.close();
      expect(() => start()).toThrow("already open by another COW Engine");
    } finally {
      await closeAfterFakeDeadline(engine);
    }
    const next = start();
    release();
    await next.idle();
    expect(quiet.prompts).toEqual([]);
    expect(rows(next)).toMatchObject([{ triggerId: trigger.id, state: "failed", attempts: 1 }]);
    expect(next.log.list({ types: ["agent.wake_interrupted"] })[0]?.line.payload).toMatchObject({
      status: "operator_review_required",
      reason: "tool_call_recorded",
    });
  });

  it("allows a running move to settle before releasing the database lease", async () => {
    const { engine: seed, owner, project, start, quiet } = fixture();
    await seed.close();
    let started!: () => void;
    const entered = new Promise<void>((resolve) => {
      started = resolve;
    });
    let finish!: () => void;
    const completion = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const model = new MockLanguageModelV4({
      doGenerate: async (options) => {
        started();
        await completion;
        return quiet.model.doGenerate(options);
      },
    });
    const engine = start(model);
    const trigger = engine.postChat(project.id, owner.id, "Finish while closing");
    await entered;
    engine.postChat(project.id, owner.id, "Queued while closing");
    const closing = engine.close();
    expect(() => start()).toThrow("already open by another COW Engine");
    finish();
    await closing;
    const next = start();
    expect(rows(next).find(({ triggerId }) => triggerId === trigger.id)).toMatchObject({
      state: "done",
      attempts: 1,
    });
    await next.idle();
    expect(quiet.prompts).toHaveLength(2);
  });

  it.each([false, true])(
    "retries a transient claim without running a wake taken by another attempt (taken=%s)",
    async (taken) => {
      vi.useFakeTimers();
      const busy = Object.assign(new Error("fixture lock contention"), { code: "SQLITE_BUSY" });
      const start = vi.fn<(agentId: string, triggerId: string) => number | undefined>();
      start.mockImplementationOnce(() => {
        throw new Error("fixture wrapped query", { cause: busy });
      });
      start.mockReturnValueOnce(taken ? undefined : 1);
      const finish = vi.fn();
      const run = vi.fn(async () => {});
      const scheduler = new Scheduler(run, { start, finish });
      scheduler.enqueue("fixture-agent", "fixture-trigger");
      await vi.advanceTimersByTimeAsync(0);
      expect(start).toHaveBeenCalledTimes(1);
      expect(run).not.toHaveBeenCalled();
      scheduler.enqueue("fixture-agent", "fixture-trigger");
      await vi.runAllTimersAsync();
      await scheduler.idle();
      expect(start.mock.calls).toEqual([
        ["fixture-agent", "fixture-trigger"],
        ["fixture-agent", "fixture-trigger"],
      ]);
      if (taken) {
        expect(run).not.toHaveBeenCalled();
        expect(finish).not.toHaveBeenCalled();
      } else {
        expect(run).toHaveBeenCalledExactlyOnceWith(
          "fixture-agent",
          "fixture-trigger",
          expect.any(AbortSignal),
        );
        expect(finish).toHaveBeenCalledExactlyOnceWith(
          "fixture-agent",
          "fixture-trigger",
          1,
          "done",
        );
      }
    },
  );

  it.each([
    ["SQLITE_LOCKED", 5],
    ["SQLITE_CORRUPT", 1],
  ] as const)("bounds or avoids claim retries for %s", async (code, attempts) => {
    vi.useFakeTimers();
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const start = vi.fn(() => {
      throw Object.assign(new Error("fixture SQLite failure"), { code });
    });
    const finish = vi.fn();
    const run = vi.fn(async () => {});
    const scheduler = new Scheduler(run, { start, finish });
    scheduler.enqueue("fixture-agent", "fixture-trigger");
    await vi.runAllTimersAsync();
    await scheduler.idle();
    expect(start).toHaveBeenCalledTimes(attempts);
    expect(run).not.toHaveBeenCalled();
    expect(finish).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledOnce();
  });

  it("stops claim retries immediately on close, before a later attempt can touch SQLite", async () => {
    vi.useFakeTimers();
    const start = vi.fn(() => {
      throw Object.assign(new Error("fixture lock contention"), { code: "SQLITE_BUSY" });
    });
    const finish = vi.fn();
    const run = vi.fn(async () => {});
    const scheduler = new Scheduler(run, { start, finish });
    scheduler.enqueue("fixture-agent", "fixture-trigger");
    await vi.advanceTimersByTimeAsync(0);
    expect(start).toHaveBeenCalledOnce();
    await scheduler.close();
    await vi.runAllTimersAsync();
    expect(start).toHaveBeenCalledOnce();
    expect(run).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    "logs rejected shutdown work and still stops after the move or deadline (times out=%s)",
    async (timesOut) => {
      vi.useFakeTimers();
      const log = vi.spyOn(console, "error").mockImplementation(() => {});
      let enter!: (signal: AbortSignal) => void;
      const entered = new Promise<AbortSignal>((resolve) => {
        enter = resolve;
      });
      let finish!: () => void;
      const move = new Promise<void>((resolve) => {
        finish = resolve;
      });
      const scheduler = new Scheduler(async (_agent, _trigger, signal) => {
        enter(signal);
        await move;
      });
      scheduler.enqueue("fixture-agent", "fixture-trigger");
      const signal = await entered;
      try {
        const closing = scheduler.close(Promise.reject(new Error("fixture cleanup failed")));
        await vi.advanceTimersByTimeAsync(MOVE_SHUTDOWN_MS - 1);
        expect(signal.aborted).toBe(false);
        expect(log).toHaveBeenCalledExactlyOnceWith(
          "agent move failed",
          expect.objectContaining({ error: "fixture cleanup failed" }),
        );
        if (timesOut) await vi.advanceTimersByTimeAsync(1);
        else {
          finish();
          await vi.advanceTimersByTimeAsync(0);
        }
        expect(signal.aborted).toBe(true);
        await closing;
        await scheduler.idle();
      } finally {
        finish();
        const closing = scheduler.close();
        await vi.advanceTimersByTimeAsync(MOVE_SHUTDOWN_MS + 1);
        await closing;
      }
    },
  );

  it("warns for a chain-limited wake only once its trigger commits, not for normal non-routing", async () => {
    const { engine, owner, project } = fixture(0);
    const log = vi.spyOn(console, "warn").mockImplementation(() => {
      expect(engine.database.sqlite.inTransaction).toBe(false);
    });
    const relay = (target: { kind: "coordinator" | "human"; id: string }) =>
      engine.messages.post({
        projectId: project.id,
        from: { kind: "system", id: engine.system.id },
        to: target,
        kind: "chat.message",
        trust: "relay",
        body: { text: "Relay fixture" },
      });
    const coordinator = { kind: "coordinator" as const, id: project.coordinatorId };
    const rollBack = engine.log.subscribeBeforeCommit(() => {
      expect(log).not.toHaveBeenCalled();
      throw new Error("fixture rollback");
    });
    expect(() => relay(coordinator)).toThrow("fixture rollback");
    rollBack();
    relay({ kind: "human", id: owner.id });
    expect(log).not.toHaveBeenCalled();
    const limited = relay(coordinator);
    expect(engine.log.get(limited.id)).toBeDefined();
    expect(log).toHaveBeenCalledExactlyOnceWith(
      `agent chain limit reached in ${project.id}; ${limited.id} wakes nobody`,
    );
    expect(rows(engine)).toEqual([]);
  });

  it("keeps a failed move terminal instead of replaying it", async () => {
    const { engine, clock, owner, project } = fixture();
    const trigger = engine.postChat(project.id, owner.id, "Fixture");
    // Claim synchronously before Engine's own scheduled microtask.
    const store = new WakeStore(engine.database.db, clock);
    const attempt = store.start(project.coordinatorId, trigger.id);
    if (!attempt) throw new Error("fixture attempt missing");
    store.finish(project.coordinatorId, trigger.id, attempt, "failed");
    const run = vi.fn(async () => {});
    const scheduler = new Scheduler(run, store);
    scheduler.enqueue(project.coordinatorId, trigger.id);
    await scheduler.idle();
    expect(run).not.toHaveBeenCalled();
    expect(rows(engine)).toMatchObject([{ state: "failed", attempts: 1 }]);
  });
});

it("retains the per-project agent chain limit across restarts and resets it for a person", async () => {
  const { engine, owner, project, quiet, start } = fixture(1);
  const coordinator = { kind: "coordinator" as const, id: project.coordinatorId };
  const relay = (e: Engine) =>
    e.messages.post({
      projectId: project.id,
      from: { kind: "system", id: e.system.id },
      to: coordinator,
      kind: "chat.message",
      trust: "relay",
      body: { text: "Relay fixture" },
    });
  relay(engine);
  await engine.idle();
  engine.close();
  const next = start();
  relay(next);
  await next.idle();
  expect(quiet.prompts).toHaveLength(1);
  next.postChat(project.id, owner.id, "Reset");
  relay(next);
  await next.idle();
  expect(quiet.prompts).toHaveLength(3);
});

it("still rolls back nested transactions from existing callers", () => {
  const { engine } = setup();
  cleanup.push(() => engine.close());
  expect(() =>
    engine.log.transaction(() => {
      engine.log.transaction(() => {
        engine.addPerson({ handle: "temp", displayName: "Temporary" });
      });
      throw new Error("outer rollback");
    }),
  ).toThrow("outer rollback");
  expect(engine.board.listActors("human").some(({ handle }) => handle === "temp")).toBe(false);
});

it.each([
  ["complete", "session.worker_completed", "worker_completed"],
  ["error", "session.worker_failed", "worker_failed"],
  ["awaitingInput", "session.worker_question", "worker_question"],
] as const)(
  "recovers a single %s outcome wake without passing narratives",
  async (state, type, reason) => {
    const { engine, project, quiet, start } = fixture();
    const { thread, orchestrator, notice } = unresponsiveScope(engine, project.id);
    const { sessionId, issueId } = notice.payload;
    const paused = vi.spyOn(engine.scheduler, "enqueue").mockImplementation(() => {});
    const event = engine.log.transaction(() => {
      engine.board.setSessionState(sessionId, state, notice);
      return engine.log.append({
        ...notice,
        type,
        payload: { sessionId, issueId, reason, narrative: "fixture-private-worker-output" },
      });
    });
    expect(rows(engine)).toMatchObject([
      { agentId: orchestrator.id, triggerId: event.id, state: "queued" },
    ]);
    expect(thread.id).toBe(event.thread);
    paused.mockRestore();
    await engine.close();
    const next = start();
    await next.idle();
    expect(quiet.prompts).toHaveLength(1);
    expect(quiet.prompts[0]).toContain(reason);
    expect(quiet.prompts[0]).not.toContain("fixture-private");
    await next.close();
    const again = start();
    await again.idle();
    expect(quiet.prompts).toHaveLength(1);
    expect(rows(again)).toMatchObject([{ triggerId: event.id, state: "done", attempts: 1 }]);
  },
);

it.each(
  (["session.stale", "session.run_limit"] as const).flatMap((type) =>
    [false, true].map((outcomeFirst) => ({ type, outcomeFirst })),
  ),
)(
  "preserves $type as a distinct queued reason (result first=$outcomeFirst)",
  async ({ type, outcomeFirst }) => {
    const { engine, project, quiet, start } = fixture();
    const { notice } = unresponsiveScope(engine, project.id);
    const { sessionId, issueId } = notice.payload;
    const paused = vi.spyOn(engine.scheduler, "enqueue").mockImplementation(() => {});
    const completion = {
      ...notice,
      type: "session.worker_completed",
      payload: { sessionId, issueId, reason: "worker_completed" },
    };
    const stale = {
      ...notice,
      type,
      payload: {
        sessionId,
        issueId,
        reason: type === "session.stale" ? "activity_stale" : "run_limit_exceeded",
      },
    };
    const records = engine.log.transaction(() => {
      engine.board.setSessionState(sessionId, "complete", notice);
      return (outcomeFirst ? [completion, stale] : [stale, completion]).map((record) =>
        engine.log.append(record),
      );
    });
    const expected = records.map(({ id }) => ({ triggerId: id }));
    expect(rows(engine)).toMatchObject(expected.map((wake) => ({ ...wake, state: "queued" })));
    paused.mockRestore();
    await engine.close();
    const next = start();
    await next.idle();
    expect(quiet.prompts).toHaveLength(2);
    expect(quiet.prompts[outcomeFirst ? 0 : 1]).toContain("worker_completed");
    expect(quiet.prompts[outcomeFirst ? 1 : 0]).toContain(stale.payload.reason);
    expect(rows(next)).toMatchObject(
      expected.map((wake) => ({ ...wake, state: "done", attempts: 1 })),
    );
  },
);

it.each(["session.stale", "session.worker_completed"] as const)(
  "records the shared chain-cap refusal for %s in authenticated issue sessions, without reviving it",
  async (type) => {
    const { engine, owner, project, quiet, start } = fixture(1);
    const { thread, notice } = unresponsiveScope(engine, project.id);
    const { sessionId, issueId } = notice.payload;
    engine.messages.post({
      projectId: project.id,
      from: { kind: "system", id: engine.system.id },
      to: { kind: "coordinator", id: project.coordinatorId },
      kind: "chat.message",
      trust: "relay",
      body: { text: "Spend the project relay budget." },
    });
    await engine.idle();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const blocked = engine.log.transaction(() => {
      if (type !== "session.stale") engine.board.setSessionState(sessionId, "complete", notice);
      return engine.log.append({
        ...notice,
        type,
        payload: {
          sessionId,
          issueId,
          reason: type === "session.stale" ? "activity_stale" : "worker_completed",
          hidden: "private payload",
        },
      });
    });
    await engine.idle();
    expect(quiet.prompts).toHaveLength(1);
    expect(warn).toHaveBeenCalled();
    expect(
      engine.log
        .list({ projectId: project.id, types: ["session.wake_blocked"] })
        .map(({ line }) => line),
    ).toMatchObject([
      {
        thread: thread.id,
        causedBy: blocked.id,
        payload: { issueId, sessionId, reason: "agent_chain_limit" },
      },
    ]);
    expect(rows(engine).map(({ triggerId }) => triggerId)).not.toContain(blocked.id);
    await engine.close();
    const next = start();
    const api = createApi(next, { tokens: [{ token: "fixture-owner-token", personId: owner.id }] });
    const res = await api.request(`/api/issues/${issueId}/sessions`, {
      headers: { Authorization: "Bearer fixture-owner-token" },
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      sessions: [{ id: sessionId, noticeBlocked: "agent_chain_limit" }],
    });
    await next.idle();
    expect(quiet.prompts).toHaveLength(1);
    expect(rows(next).map(({ triggerId }) => triggerId)).not.toContain(blocked.id);
  },
);

it.each([false, true])(
  "keeps an outcome journal-only for a human origin or decision-only Orchestrator (%s)",
  async (decisionOnly) => {
    const { engine, owner, project, quiet, start } = fixture();
    const { notice } = unresponsiveScope(
      engine,
      project.id,
      false,
      decisionOnly ? undefined : owner.id,
      decisionOnly,
    );
    const { sessionId, issueId } = notice.payload;
    const saved = engine.log.transaction(() => {
      engine.board.setSessionState(sessionId, "complete", notice);
      return engine.log.append({
        ...notice,
        type: "session.worker_completed",
        payload: { sessionId, issueId, reason: "worker_completed" },
      });
    });
    await engine.idle();
    expect(rows(engine)).toEqual([]);
    await engine.close();
    const next = start();
    await next.idle();
    expect(next.log.get(saved.id)).toBeDefined();
    expect(rows(next)).toEqual([]);
    expect(quiet.prompts).toEqual([]);
  },
);

it.each(
  (["stopped", "failed"] as const).flatMap((status) =>
    (["live", "restart-queued", "restart-running"] as const).map((mode) => ({ status, mode })),
  ),
)(
  "completes a result wake without a model turn if the thread becomes $status ($mode)",
  async ({ status, mode }) => {
    const { engine, project, quiet, start, clock } = fixture();
    const { thread, orchestrator, notice } = unresponsiveScope(engine, project.id);
    const { sessionId, issueId } = notice.payload;
    const enqueue = vi.spyOn(engine.scheduler, "enqueue").mockImplementation(() => {});
    const outcome = engine.log.transaction(() => {
      engine.board.setSessionState(sessionId, "complete", notice);
      return engine.log.append({
        ...notice,
        type: "session.worker_completed",
        payload: { sessionId, issueId, reason: "worker_completed" },
      });
    });
    expect(rows(engine)).toMatchObject([{ triggerId: outcome.id, state: "queued" }]);
    enqueue.mockRestore();
    if (mode === "restart-running") {
      const store = new WakeStore(engine.database.db, clock);
      expect(store.start(orchestrator.id, outcome.id)).toBe(1);
    }
    engine.board.setThreadStatus(thread.id, status);
    let observed = engine;
    if (mode === "live") {
      engine.scheduler.enqueue(orchestrator.id, outcome.id);
    } else {
      await engine.close();
      observed = start();
    }
    await observed.idle();
    const attempts = mode === "restart-running" ? 1 : 0;
    const assertRejected = (checked: Engine) => {
      expect(quiet.prompts).toEqual([]);
      expect(rows(checked)).toMatchObject([{ triggerId: outcome.id, state: "failed", attempts }]);
      expect(checked.log.list({ types: ["agent.wake_completed"] }).map(({ line }) => line)).toEqual(
        [
          expect.objectContaining({
            causedBy: outcome.id,
            payload: {
              agentId: orchestrator.id,
              attempts,
              state: "failed",
              reason: "worker_result_thread_ineligible",
            },
          }),
        ],
      );
    };
    assertRejected(observed);
    await observed.close();
    const again = start();
    await again.idle();
    assertRejected(again);
  },
);

it.each(
  (["session.stale", "session.run_limit"] as const).flatMap((type) =>
    [false, true].map((restart) => ({ type, restart })),
  ),
)(
  "retains $type during a running result and runs it once (restart=$restart)",
  async ({ type, restart }) => {
    const { engine: seed, project, start, quiet } = fixture();
    await seed.close();
    let enter!: () => void;
    const running = new Promise<void>((resolve) => {
      enter = resolve;
    });
    let release!: () => void;
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    const model = new MockLanguageModelV4({
      doGenerate: async (options) => {
        if (quiet.prompts.length === 0) {
          enter();
          await hold;
        }
        return quiet.model.doGenerate(options);
      },
    });
    const engine = start(model);
    const { notice } = unresponsiveScope(engine, project.id);
    const { sessionId, issueId } = notice.payload;
    const result = engine.log.transaction(() => {
      engine.board.setSessionState(sessionId, "complete", notice);
      return engine.log.append({
        ...notice,
        type: "session.worker_completed",
        payload: { sessionId, issueId, reason: "worker_completed" },
      });
    });
    await running;
    const reason = type === "session.stale" ? "activity_stale" : "run_limit_exceeded";
    const watchdog = engine.log.append({
      ...notice,
      type,
      payload: { sessionId, issueId, reason },
    });
    const repeat = engine.log.append({ ...notice, type, payload: { sessionId, issueId, reason } });
    try {
      expect(rows(engine)).toMatchObject([
        { triggerId: result.id, state: "running", attempts: 1 },
        { triggerId: watchdog.id, state: "queued", attempts: 0 },
      ]);
      expect(rows(engine).map(({ triggerId }) => triggerId)).not.toContain(repeat.id);
      expect(quiet.prompts).toEqual([]);
    } finally {
      if (restart) {
        const closing = engine.close();
        release();
        await closing;
      } else {
        release();
      }
    }
    const observed = restart ? start() : engine;
    await observed.idle();
    expect(quiet.prompts).toHaveLength(2);
    expect(quiet.prompts[0]).toContain("worker_completed");
    expect(quiet.prompts[1]).toContain(reason);
    expect(rows(observed)).toMatchObject([
      { triggerId: result.id, state: "done", attempts: 1 },
      { triggerId: watchdog.id, state: "done", attempts: 1 },
    ]);
    await observed.close();
    const again = start();
    await again.idle();
    expect(quiet.prompts).toHaveLength(2);
  },
);

it.each(["human", "decision-only", "stopped", "failed", "wrong-cause"] as const)(
  "does not route a recovered result for an ineligible case: %s",
  async (kind) => {
    const { engine, owner, project, quiet, start } = fixture();
    const { notice, thread } = unresponsiveScope(
      engine,
      project.id,
      false,
      kind === "human" ? owner.id : undefined,
      kind === "decision-only",
    );
    if (kind === "stopped" || kind === "failed") engine.board.setThreadStatus(thread.id, kind);
    const { sessionId, issueId } = notice.payload;
    engine.log.transaction(() => {
      engine.board.setSessionState(sessionId, "complete", notice);
      const actor = { kind: "system", id: engine.system.id } as const;
      const cause = engine.log.append({
        ...notice,
        actor,
        type: "activity.created",
        payload: {
          sessionId: kind === "wrong-cause" ? engine.ids.next("ses") : sessionId,
          authorId: actor.id,
          type: "response",
          body: { summary: "Recovered result." },
        },
      });
      engine.log.append({
        ...notice,
        threadId: null,
        actor,
        type: "session.worker_completed",
        causedBy: cause.id,
        payload: { sessionId, issueId, reason: "worker_completed" },
      });
    });
    await engine.idle();
    expect(rows(engine)).toEqual([]);
    await engine.close();
    const next = start();
    await next.idle();
    expect(rows(next)).toEqual([]);
    expect(quiet.prompts).toEqual([]);
  },
);

it("runs each actor's answer FIFO first without interrupting its move or starving normal FIFO", async () => {
  let release!: () => void;
  let entered!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const order: string[] = [];
  const running = new Set<string>();
  const scheduler = new Scheduler(async (agent, trigger) => {
    expect(running.has(agent)).toBe(false);
    running.add(agent);
    order.push(trigger);
    if (trigger === "first") {
      entered();
      await held;
    }
    if (trigger === "other") expect(running.has("actor")).toBe(true);
    running.delete(agent);
  });
  scheduler.enqueue("actor", "first");
  await started;
  try {
    scheduler.enqueue("actor", "normal-1");
    scheduler.enqueue("actor", "normal-2");
    scheduler.enqueue("actor", "answer-1", false, true);
    scheduler.enqueue("actor", "answer-2", false, true);
    scheduler.enqueue("actor", "answer-1", false, true);
    scheduler.enqueue("actor", "answer-3", false, true);
    scheduler.enqueue("actor", "answer-4", false, true);
    scheduler.enqueue("other-actor", "other");
    await vi.waitFor(() => expect(order).toEqual(["first", "other"]));
  } finally {
    release();
  }
  await scheduler.idle();
  expect(order).toEqual([
    "first",
    "other",
    "answer-1",
    "answer-2",
    "answer-3",
    "normal-1",
    "answer-4",
    "normal-2",
  ]);
});
