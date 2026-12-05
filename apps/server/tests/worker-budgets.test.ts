import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RoleBudget } from "@cow-harness/protocol";
import { expect, it, vi } from "vitest";
import { createApi } from "../src/api/app.js";
import { ManualClock } from "../src/clock.js";
import { MIGRATIONS, migrate } from "../src/db/migrations.js";
import { agentWake, auditInstallation } from "../src/db/schema.js";
import { Engine } from "../src/engine.js";
import { PROJECT_USAGE_ROW_LIMIT } from "../src/models/usage-limits.js";
import { prepareWorkerCall, sendBoardWorkerCall } from "../src/tools/worker-dispatch.js";
import { budgetCycle } from "../src/workers/budget-cron.js";
import { listRoleBudgets } from "../src/workers/budgets.js";
import {
  callFingerprint,
  REPEATED_WORKER_FAILURE_MESSAGE,
  workerToolObservation,
} from "../src/workers/repeated-failures.js";
import {
  counterRandom,
  FakeRepo,
  ok,
  openThread,
  scriptedModel,
  setup,
  testRole,
} from "./helpers.js";

function budgetRole(role: "search" | "explore" | "demo-tester", budget: RoleBudget) {
  const spec = testRole(role);
  return { ...spec, limits: { ...spec.limits, budget } };
}

function turn(
  engine: Engine,
  projectId: string,
  workerId: string,
  fields: Record<string, unknown>,
  threadId: string | null = null,
) {
  return engine.log.appendModelTurn({
    projectId,
    threadId,
    actor: { kind: "worker", id: workerId },
    trust: "relay",
    payload: fields,
  });
}

it("evaluates UTC cron boundaries including steps, named weekdays and leap days", () => {
  expect(budgetCycle("5/20 06 * * mon-fri", Date.parse("2026-12-07T06:44:59Z"))).toBe(
    "2026-12-07T06:25:00.000Z",
  );
  expect(budgetCycle("0 6 * * 1", Date.parse("2026-12-07T06:00:00Z"))).toBe(
    "2026-12-07T06:00:00.000Z",
  );
  expect(budgetCycle("0 6 * * 1", Date.parse("2026-12-07T05:59:59Z"))).toBe(
    "2026-11-30T06:00:00.000Z",
  );
  expect(budgetCycle("0 0 29 feb *", Date.parse("2027-02-28T06:00:00Z"))).toBe(
    "2024-02-29T00:00:00.000Z",
  );
  expect(() => budgetCycle("*/0 12 * * *", Date.now())).toThrow();
});

it("calculates project role budgets, exposes unknown USD and reads legacy allowance-less settings", async () => {
  const s = setup();
  const { engine, projectId, clock } = s;
  try {
    const explorer = engine.addWorker(
      budgetRole("explore", { unit: "usd", allowance: 3, resetCron: "0 6 * * *", alertBelow: 1 }),
    );
    const search = engine.addWorker(
      budgetRole("search", { unit: "tokens", allowance: 1000, alertBelow: 100 }),
    );
    const demo = engine.addWorker(budgetRole("demo-tester", { unit: "usd", alertBelow: 10 }));
    const otherOwner = engine.addPerson({ handle: "outside", displayName: "Other owner" });
    const outside = engine.createProject({ ownerId: otherOwner.id, key: "OUT", name: "Outside" });
    turn(engine, projectId, explorer.id, { role: "explore", costUsd: 1.25 });
    turn(engine, projectId, explorer.id, { role: "explore", costUsd: null });
    turn(engine, outside.id, explorer.id, { role: "explore", costUsd: 100 });
    turn(engine, projectId, search.id, { role: "search", inputTokens: 14, outputTokens: 3 });
    turn(engine, projectId, demo.id, { role: "demo-tester", costUsd: 2 });
    expect(listRoleBudgets(engine.database.db, engine.board, clock, projectId)).toMatchObject([
      { role: "explore", used: 1.25, unknownCalls: 1, remaining: null, status: "unknown" },
      { role: "search", used: 17, unknownCalls: 0, remaining: 983, status: "ok" },
      { role: "demo-tester", used: 2, remaining: null, status: "unknown" },
    ]);
    expect(engine.log.list({ projectId, types: ["session.budget_alert"] })).toEqual([]);
    const app = createApi(engine, {
      tokens: [
        { token: "owner-fixture", personId: s.ownerId },
        { token: "outside-fixture", personId: otherOwner.id },
      ],
    });
    const get = (token: string) =>
      app.request(`/api/projects/${projectId}/role-budgets`, {
        headers: { authorization: `Bearer ${token}` },
      });
    expect((await get("owner-fixture")).status).toBe(200);
    expect((await get("outside-fixture")).status).toBe(403);
    clock.advance(24 * 60 * 60_000);
    expect(listRoleBudgets(engine.database.db, engine.board, clock, projectId)[0]).toMatchObject({
      used: 0,
      remaining: 3,
      unknownCalls: 0,
      cycleStart: "2026-12-05T06:00:00.000Z",
    });
  } finally {
    await engine.close();
  }
});

it("keeps 300 ten-cent turns at the exact USD threshold and alerts on the 301st", async () => {
  const s = setup();
  const { engine, projectId } = s;
  try {
    const worker = engine.addWorker(
      budgetRole("explore", { unit: "usd", allowance: 32, alertBelow: 2 }),
    );
    const ledger = () => engine.log.list({ projectId, types: ["session.budget_alert"] });
    const app = createApi(engine, { tokens: [{ token: "owner-fixture", personId: s.ownerId }] });
    const read = async () => {
      const response = await app.request(`/api/projects/${projectId}/role-budgets`, {
        headers: { authorization: "Bearer owner-fixture" },
      });
      expect(response.status).toBe(200);
      return response.json();
    };
    const charge = () => turn(engine, projectId, worker.id, { role: "explore", costUsd: 0.1 });
    for (let index = 0; index < 300; index++) charge();
    expect(ledger()).toHaveLength(0);
    expect(await read()).toMatchObject({
      budgets: [{ unit: "usd", used: 30, remaining: 2, status: "ok" }],
    });
    charge();
    expect(ledger()).toHaveLength(1);
    expect(await read()).toMatchObject({
      budgets: [{ unit: "usd", used: 30.1, remaining: 1.9, status: "below" }],
    });
  } finally {
    await engine.close();
  }
});

it("retains configured USD fractions finer than a microdollar", async () => {
  const { engine, projectId, clock } = setup();
  try {
    const worker = engine.addWorker(
      budgetRole("explore", {
        unit: "usd",
        allowance: 1.00000001,
        alertBelow: 0.00000002,
      }),
    );
    turn(engine, projectId, worker.id, { role: "explore", costUsd: 1 });
    expect(listRoleBudgets(engine.database.db, engine.board, clock, projectId)).toMatchObject([
      { unit: "usd", used: 1, remaining: 0.00000001, status: "below" },
    ]);
  } finally {
    await engine.close();
  }
});

it("alerts the Owner and relevant Orchestrator exactly once per cycle across engine restart without blocking", async () => {
  const root = mkdtempSync(join(tmpdir(), "cow-worker-budget-"));
  const databasePath = join(root, "cow.sqlite");
  const clock = new ManualClock("2026-12-04T06:00:00Z");
  const model = scriptedModel([]).model;
  const first = setup({ databasePath, clock });
  let engine = first.engine;
  try {
    const { thread } = await openThread(first);
    const worker = engine.addWorker(
      budgetRole("explore", { unit: "usd", allowance: 10, alertBelow: 2, resetCron: "0 6 * * *" }),
    );
    const alerts = () =>
      engine.log.list({ projectId: first.projectId, types: ["session.budget_alert"] });
    turn(engine, first.projectId, worker.id, { role: "explore", costUsd: 8 }, thread.id);
    expect(alerts()).toHaveLength(0);
    expect(
      turn(engine, first.projectId, worker.id, { role: "explore", costUsd: 0.01 }, thread.id).type,
    ).toBe("model.turn");
    expect(alerts()).toHaveLength(1);
    const recipients = engine.log
      .list({ projectId: first.projectId, types: ["message.chat.message", "message.thread.note"] })
      .filter(({ line }) => line.causedBy === alerts()[0]?.line.id)
      .map(({ line }) => line.payload.to);
    expect(recipients).toEqual([
      { kind: "human", id: first.ownerId },
      { kind: "orchestrator", id: thread.orchestratorId },
    ]);
    await engine.close();
    clock.advance(1);
    engine = new Engine({
      databasePath,
      clock,
      random: counterRandom(),
      repo: new FakeRepo(),
      models: { coordinator: { model }, orchestrator: { model }, "test-model": { model } },
      defaults: { coordinator: "coordinator", orchestrator: "orchestrator" },
    });
    turn(engine, first.projectId, worker.id, { role: "explore", costUsd: 1 }, thread.id);
    expect(alerts()).toHaveLength(1);
    clock.advance(24 * 60 * 60_000);
    turn(engine, first.projectId, worker.id, { role: "explore", costUsd: 9 }, thread.id);
    expect(alerts()).toHaveLength(2);
  } finally {
    await engine.close();
    rmSync(root, { recursive: true, force: true });
  }
});

it("marks a capped current-cycle rollup as partial and suppresses its budget alert", async () => {
  const s = setup();
  const { engine, projectId, clock } = s;
  try {
    const filler = engine.addWorker(testRole("search"));
    const billed = engine.addWorker(
      budgetRole("explore", { unit: "usd", allowance: 10, alertBelow: 2 }),
    );
    engine.log.transaction(() => {
      for (let index = 0; index < PROJECT_USAGE_ROW_LIMIT - 1; index++) {
        turn(engine, projectId, filler.id, { role: "search", costUsd: 1 });
      }
    });
    turn(engine, projectId, billed.id, { role: "explore", costUsd: 8 });
    const budget = () => listRoleBudgets(engine.database.db, engine.board, clock, projectId)[0];
    expect(budget()).toMatchObject({ used: 8, remaining: 2, status: "ok", truncated: false });
    turn(engine, projectId, billed.id, { role: "explore", costUsd: 1 });
    expect(budget()).toMatchObject({
      used: 9,
      remaining: null,
      status: "unknown",
      truncated: true,
    });
    expect(engine.log.list({ projectId, types: ["session.budget_alert"] })).toEqual([]);
  } finally {
    await engine.close();
  }
});

it.each(["done", "hidden"] as const)(
  "notifies the Owner but audits and skips the Orchestrator wake on a %s thread",
  async (status) => {
    const s = setup();
    const { engine, projectId } = s;
    try {
      const { thread } = await openThread(s);
      const meta = {
        actor: { kind: "human" as const, id: s.ownerId },
        threadId: thread.id,
        trust: "principal" as const,
      };
      expect(engine.board.changeThreadLifecycle(thread.id, "complete", meta).accepted).toBe(true);
      if (status === "hidden") {
        expect(engine.board.changeThreadLifecycle(thread.id, "hide", meta).accepted).toBe(true);
      }
      const wakes = () => engine.database.db.select().from(agentWake).all();
      const before = wakes();
      const worker = engine.addWorker(
        budgetRole("explore", { unit: "usd", allowance: 10, alertBelow: 2 }),
      );
      turn(engine, projectId, worker.id, { role: "explore", costUsd: 9 }, thread.id);
      const [alert] = engine.log.list({ projectId, types: ["session.budget_alert"] });
      expect(alert).toBeDefined();
      const causedByAlert = (types: string[]) =>
        engine.log
          .list({ projectId, types })
          .filter(({ line }) => line.causedBy === alert?.line.id);
      expect(
        causedByAlert(["message.chat.message", "message.thread.note"]).map(
          ({ line }) => line.payload.to,
        ),
      ).toEqual([{ kind: "human", id: s.ownerId }]);
      expect(causedByAlert(["thread.work_rejected"]).map(({ line }) => line.payload)).toEqual([
        { operation: "wake", reason: "thread_closed", status },
      ]);
      expect(wakes()).toEqual(before);
    } finally {
      await engine.close();
    }
  },
);

it("retains failure samples, retries an unsaved notice, then deduplicates the successful notice", async () => {
  const s = setup();
  const { engine, projectId } = s;
  try {
    const { thread, call } = await openThread(s);
    const worker = engine.addWorker(testRole("explore"));
    const issue = engine.board.createIssue(
      { projectId, threadId: thread.id, title: "Notice write fixture" },
      { actor: call.agent, trust: "relay", threadId: thread.id },
    );
    const started = await ok(s, call, "worker_call", {
      issueId: issue.id,
      role: "explore",
      directive: "Inspect fixture",
      reason: "Fixture",
    });
    const sessionId = String(started.sessionId);
    const failure = () =>
      turn(
        engine,
        projectId,
        worker.id,
        {
          role: "explore",
          refs: { issueId: issue.id, sessionId },
          error: "private fixture detail",
          errorKind: "provider",
        },
        thread.id,
      );
    const entries = (type: string) => engine.log.list({ projectId, types: [type] });
    const notices = () =>
      entries("message.thread.note").filter(({ line }) =>
        JSON.stringify(line.payload.body).includes("repeatedly failed"),
      );
    const post = engine.messages.post.bind(engine.messages);
    vi.spyOn(engine.messages, "post").mockImplementationOnce((input) => {
      post(input);
      throw new Error("Synthetic notice save failure");
    });
    failure();
    failure();
    failure();
    expect(entries("session.failure_sample")).toHaveLength(3);
    expect(notices()).toHaveLength(0);
    expect(entries("session.failure_notice")).toHaveLength(0);
    failure();
    failure();
    expect(entries("session.failure_sample")).toHaveLength(5);
    const [notice] = notices();
    expect(notices()).toHaveLength(1);
    expect(entries("session.failure_notice")).toMatchObject([
      { line: { causedBy: notice?.line.id } },
    ]);
    expect(JSON.stringify(notice)).not.toContain("private fixture detail");
  } finally {
    await engine.close();
  }
});

it("keeps one legacy failure notice when its first delivery receipt write fails", async () => {
  const s = setup();
  const { engine, projectId } = s;
  try {
    const { thread, call } = await openThread(s);
    const worker = engine.addWorker(testRole("explore"));
    const issue = engine.board.createIssue(
      { projectId, threadId: thread.id, title: "Legacy failure notice" },
      { actor: call.agent, trust: "relay", threadId: thread.id },
    );
    const started = await ok(s, call, "worker_call", {
      issueId: issue.id,
      role: "explore",
      directive: "Inspect fixture",
      reason: "Fixture",
    });
    const sessionId = String(started.sessionId);
    const fingerprint = "4".repeat(64);
    const from = { kind: "system" as const, id: engine.system.id };
    const meta = { projectId, threadId: thread.id, actor: from, trust: "relay" as const };
    let cause: string | undefined;
    for (let index = 0; index < 3; index++) {
      cause = engine.log.append({ ...meta, type: "session.legacy_failure", payload: {} }).id;
      engine.log.append({
        ...meta,
        type: "session.failure_sample",
        causedBy: cause,
        payload: { sessionId, issueId: issue.id, fingerprint, key: "model:provider" },
      });
    }
    const original = engine.messages.post({
      projectId,
      threadId: thread.id,
      from,
      to: { kind: "orchestrator", id: thread.orchestratorId },
      kind: "thread.note",
      trust: "relay",
      causedBy: cause,
      body: { text: REPEATED_WORKER_FAILURE_MESSAGE },
    });

    const log = engine.log.append.bind(engine.log);
    let receipts = 0;
    vi.spyOn(engine.log, "append").mockImplementation((input) => {
      if (input.type === "session.failure_notice" && ++receipts === 1)
        throw new Error("synthetic receipt write failure");
      return log(input);
    });
    const failure = () =>
      turn(
        engine,
        projectId,
        worker.id,
        {
          role: "explore",
          refs: { issueId: issue.id, sessionId },
          callFingerprint: fingerprint,
          error: "fixture",
          errorKind: "provider",
        },
        thread.id,
      );
    const entries = (type: string) =>
      engine.log.list({ projectId, threadId: thread.id, types: [type] });
    failure();
    expect(entries("session.failure_notice")).toEqual([]);
    expect(entries("session.failure_sample").at(-1)?.line.payload.legacyNoticeId).toBe(original.id);
    failure();
    failure();
    expect(receipts).toBe(2);
    expect(entries("session.failure_notice")).toMatchObject([{ line: { causedBy: original.id } }]);
    expect(
      entries("message.thread.note")
        .filter(({ line }) =>
          JSON.stringify(line.payload.body).includes(REPEATED_WORKER_FAILURE_MESSAGE),
        )
        .map(({ line }) => line.id),
    ).toEqual([original.id]);
  } finally {
    await engine.close();
  }
});

it("does not resend identical recurring model failures, but preserves configured fallback and project isolation", async () => {
  const s = setup();
  const { engine, projectId } = s;
  try {
    const { thread, call } = await openThread(s);
    const worker = engine.addWorker(testRole("explore"));
    const issue = engine.board.createIssue(
      { projectId, threadId: thread.id, title: "Fixture issue" },
      { actor: call.agent, trust: "relay", threadId: thread.id },
    );
    const input = {
      issueId: issue.id,
      role: "explore",
      directive: "Inspect the fixture.",
      reason: "Read-only review.",
    };
    for (let index = 0; index < 3; index++) {
      const result = await ok(s, call, "worker_call", input);
      const sessionId = String(result.sessionId);
      turn(
        engine,
        projectId,
        worker.id,
        {
          role: "explore",
          modelName: "test-model",
          refs: { sessionId, issueId: issue.id },
          errorKind: "timeout",
          error: "upstream fixture text",
        },
        thread.id,
      );
      engine.board.setSessionState(sessionId, "error", {
        projectId,
        threadId: thread.id,
        actor: { kind: "worker", id: worker.id },
        trust: "relay",
      });
    }
    const blocked = await engine.tools.run(call, "worker_call", input, "no fourth start");
    expect(blocked).toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(s.workers.started).toHaveLength(3);
    const notes = engine.log
      .list({ projectId, types: ["message.thread.note"] })
      .filter(({ line }) => JSON.stringify(line.payload.body).includes("repeatedly failed"));
    expect(notes).toHaveLength(1);
    expect(notes[0]?.line.payload.to).toEqual({ kind: "orchestrator", id: thread.orchestratorId });
    expect(JSON.stringify(notes)).not.toContain("upstream fixture text");

    const another = engine.createProject({
      ownerId: s.ownerId,
      key: "ALT",
      name: "Separate project",
    });
    const other = { ...s, projectId: another.id };
    const otherThread = await openThread(other);
    const otherIssue = engine.board.createIssue(
      { projectId: another.id, threadId: otherThread.thread.id, title: "Fixture issue" },
      {
        actor: otherThread.call.agent,
        trust: "relay",
        threadId: otherThread.thread.id,
      },
    );
    await ok(other, otherThread.call, "worker_call", { ...input, issueId: otherIssue.id });
    await ok(s, call, "worker_call", { ...input, model: "test-model-small" });
    expect(s.workers.started.map(({ model }) => model)).toEqual([
      "test-model",
      "test-model",
      "test-model",
      "test-model",
      "test-model-small",
    ]);
  } finally {
    await engine.close();
  }
});

it("detects consecutive same checked command failures rather than combining different failures", async () => {
  const s = setup();
  const { engine, projectId } = s;
  try {
    const { call, thread } = await openThread(s);
    const worker = engine.addWorker(testRole("explore"));
    const issue = engine.board.createIssue(
      { projectId, threadId: thread.id, title: "Fixture issue" },
      { actor: call.agent, trust: "relay", threadId: thread.id },
    );
    const input = {
      issueId: issue.id,
      role: "explore",
      directive: "Inspect a fixture.",
      reason: "Read-only review.",
    };
    const { sessionId } = await ok(s, call, "worker_call", input);
    const meta = {
      projectId,
      threadId: thread.id,
      actor: { kind: "worker" as const, id: worker.id },
      trust: "relay" as const,
    };
    const observe = (program: string) =>
      workerToolObservation(
        engine.log,
        meta,
        issue.id,
        String(sessionId),
        "run_command",
        { argv: [program] },
        { exitCode: 1 },
      );
    const notices = () => engine.log.list({ projectId, types: ["message.thread.note"] });
    for (const program of ["test", "lint", "test", "test"]) observe(program);
    expect(notices()).toHaveLength(0);
    observe("test");
    observe("test");
    expect(notices()).toHaveLength(1);
    expect(await engine.tools.run(call, "worker_call", input, "do not re-prompt")).toMatchObject({
      ok: false,
      error: { code: "conflict" },
    });
    expect(s.workers.prompted).toHaveLength(0);
    await ok(s, call, "worker_call", { ...input, directive: "Inspect a separate fixture." });
    expect(s.workers.prompted).toHaveLength(1);
  } finally {
    await engine.close();
  }
});

it("upgrades v21 idempotently and uses both partial indexes for the actual monitoring queries", async () => {
  const s = setup();
  const { engine, projectId } = s;
  try {
    const sqlite = engine.database.sqlite;
    sqlite.exec(
      "DROP INDEX event_role_budget_alert_seen; DROP INDEX event_worker_failure_history;",
    );
    sqlite.pragma("user_version = 21");
    migrate(sqlite);
    expect(sqlite.pragma("user_version", { simple: true })).toBe(MIGRATIONS.length);
    sqlite.exec(MIGRATIONS[21] ?? "");
    migrate(sqlite);
    const prepare = vi.spyOn(sqlite, "prepare");
    const worker = engine.addWorker(
      budgetRole("explore", { unit: "usd", allowance: 1, alertBelow: 1 }),
    );
    turn(engine, projectId, worker.id, { role: "explore", costUsd: 1 });
    engine.log.list({
      projectId,
      issueId: "issue",
      sessionId: "session",
      types: ["session.call_identity"],
      latest: 1,
    });
    engine.log.list({
      projectId,
      issueId: "issue",
      types: ["session.failure_sample", "session.failure_clear"],
      latest: 3,
    });
    const plans = [
      ["'session.budget_alert'", "event_role_budget_alert_seen", [projectId, "explore", null, 1]],
      [
        "'session.call_identity'",
        "event_worker_failure_history",
        [projectId, "session.call_identity", "session", "issue", 1],
      ],
      [
        "'session.failure_sample'",
        "event_worker_failure_history",
        [projectId, "session.failure_sample", "session.failure_clear", "issue", 3],
      ],
    ] as const;
    const captured = prepare.mock.calls.map(([query]) => query);
    prepare.mockRestore();
    for (const [literal, index, values] of plans) {
      const query = captured.find(
        (text) =>
          text.includes(literal) &&
          (text.match(/\?/gu) ?? []).length === values.length &&
          (index === "event_role_budget_alert_seen"
            ? text.includes("'$.cycle'")
            : text.includes("'$.issueId'")),
      );
      expect(query).toBeDefined();
      if (query === undefined)
        throw new Error("The indexed production statement was not prepared.");
      const plan = sqlite.prepare(`EXPLAIN QUERY PLAN ${query}`).all(...values);
      expect(JSON.stringify(plan)).toContain(index);
    }
  } finally {
    await engine.close();
  }
});

it("keeps failed check runs consecutive and keeps threshold evidence when the notice fails", async () => {
  const s = setup();
  const { engine, projectId } = s;
  try {
    const { call, thread } = await openThread(s);
    const worker = engine.addWorker(testRole("explore"));
    const issue = engine.board.createIssue(
      { projectId, threadId: thread.id, title: "Fixture issues" },
      { actor: call.agent, trust: "relay", threadId: thread.id },
    );
    const directive = "Inspect the fixture.";
    const callInput = { issueId: issue.id, role: "explore" as const, directive, reason: "Review." };
    const sessionId = String((await ok(s, call, "worker_call", callInput)).sessionId);
    const scope = {
      projectId,
      threadId: thread.id,
      actor: { kind: "worker" as const, id: worker.id },
      trust: "relay" as const,
    };
    const observe = (exitCode: number) =>
      workerToolObservation(
        engine.log,
        scope,
        issue.id,
        sessionId,
        "run_command",
        { argv: ["test"] },
        { exitCode },
      );
    for (const exit of [1, 0, 1, 0, 1]) observe(exit);
    await ok(s, call, "worker_call", callInput);
    const project = engine.board.getProject(projectId);
    if (project === undefined) throw new Error("The fixture project is missing.");
    const immediate = prepareWorkerCall(
      engine.boardCalls,
      project,
      issue,
      callInput,
      { ...scope, actor: call.agent },
      "delegate",
    );
    const post = vi.spyOn(engine.messages, "post").mockImplementationOnce(() => {
      throw new Error("Fixture notice storage failure.");
    });
    observe(1);
    observe(1);
    expect(post).toHaveBeenCalled();
    post.mockRestore();
    expect(
      engine.log.list({
        projectId,
        issueId: issue.id,
        types: ["session.failure_sample"],
        latest: 3,
      }),
    ).toHaveLength(3);
    expect(await engine.tools.run(call, "worker_call", callInput, "blocked")).toMatchObject({
      ok: false,
      error: { code: "conflict" },
    });

    await expect(immediate.run()).rejects.toMatchObject({
      outcome: { status: "failed", error: { code: "conflict" } },
    });
    expect(engine.board.canRetryIssueDelegate(issue, worker.id)).toBe(true);

    // A reserved board prompt that fails the second guard was never delivered.
    const sourceMeta = { ...scope, actor: call.agent };
    const attempt = engine.log.append({
      ...sourceMeta,
      type: "session.prompt_attempted",
      payload: { issueId: issue.id, sessionId },
    });
    const result = await sendBoardWorkerCall(
      engine.boardCalls,
      sessionId,
      issue.id,
      { kind: "prompt", attemptId: attempt.id, queued: true },
      directive,
      sourceMeta,
      "delegate",
    );
    expect(result).toMatchObject({ status: "failed", error: { code: "conflict" } });
    expect(
      engine.log.list({ projectId, types: ["session.prompt_rejected"] }).at(-1)?.line.causedBy,
    ).toBe(attempt.id);
    expect(engine.board.canRetryIssueDelegate(issue, worker.id)).toBe(true);
  } finally {
    await engine.close();
  }
});

it("without an audit installation key, dispatches Workers and leaves budget monitoring active", async () => {
  const s = setup();
  const { engine, projectId } = s;
  const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    const { call, thread } = await openThread(s);
    const worker = engine.addWorker(
      budgetRole("explore", { unit: "usd", allowance: 1, alertBelow: 1 }),
    );
    engine.database.db.delete(auditInstallation).run();
    const issue = engine.board.createIssue(
      { projectId, threadId: thread.id, title: "Fixture issue" },
      { actor: call.agent, trust: "relay", threadId: thread.id },
    );
    const directive = "Inspect the fixture.";
    const sessionId = String(
      (
        await ok(s, call, "worker_call", {
          issueId: issue.id,
          role: "explore",
          directive,
          reason: "Review.",
        })
      ).sessionId,
    );
    expect(
      callFingerprint(engine.log, projectId, issue.id, "explore", "test-model", null, directive),
    ).toBeUndefined();
    turn(
      engine,
      projectId,
      worker.id,
      {
        role: "explore",
        costUsd: 1,
        refs: { sessionId, issueId: issue.id },
        error: "fixture failure",
        errorKind: "timeout",
      },
      thread.id,
    );
    expect(engine.log.list({ projectId, types: ["model.turn"] })).not.toHaveLength(0);
    expect(engine.log.list({ projectId, types: ["session.budget_alert"] })).toHaveLength(1);
    expect(engine.log.list({ projectId, types: ["session.failure_sample"] })).toHaveLength(0);
    expect(
      warning.mock.calls.filter(([message]) => String(message).includes("installation key")),
    ).toHaveLength(1);
  } finally {
    warning.mockRestore();
    await engine.close();
  }
});
