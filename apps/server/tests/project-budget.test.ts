import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { expect, it, vi } from "vitest";
import { createApi } from "../src/api/app.js";
import { ManualClock } from "../src/clock.js";
import { MIGRATIONS, migrate } from "../src/db/migrations.js";
import { ResumeStore } from "../src/db/resume-store.js";
import { Engine } from "../src/engine.js";
import { activeReadAttempts, readAttemptIdentity } from "../src/models/send-journal.js";
import { PROJECT_USAGE_ROW_LIMIT } from "../src/models/usage-limits.js";
import { exactCredentialMask } from "../src/redaction.js";
import { ProjectBudget } from "../src/settings.js";
import * as budgetCron from "../src/workers/budget-cron.js";
import { listRoleBudgets } from "../src/workers/budgets.js";
import { projectBudgetView } from "../src/workers/project-budget.js";
import {
  counterRandom,
  FakeRepo,
  fails,
  openThread,
  scriptedModel,
  setup,
  testRole,
} from "./helpers.js";

const budget = { unit: "usd", allowance: 10, resetCron: "0 0 * * *" } as const;
const layers = ["coordinator", "orchestrator", "worker"] as const;
type Layer = (typeof layers)[number];

function project(s: ReturnType<typeof setup>, settings: unknown = budget, key = "PAID") {
  return s.engine.createProject({
    ownerId: s.ownerId,
    key,
    name: key,
    settings: { budget: settings },
  });
}

function turn(
  engine: Engine,
  projectId: string,
  fields: Record<string, unknown>,
  kind: Layer = "worker",
  ts?: string,
) {
  return engine.log.appendModelTurn({
    projectId,
    threadId: null,
    actor: { kind, id: engine.system.id },
    trust: "relay",
    payload: fields,
    ...(ts === undefined ? {} : { ts }),
  });
}

function view(engine: Engine, projectId: string) {
  const p = engine.board.getProject(projectId);
  if (!p) throw new Error("Missing fixture project");
  return projectBudgetView(engine.database, p, engine.clock.now());
}

it("upgrades v27 without backfill or modifying the existing ledger, and can rerun", () => {
  const db = new Database(":memory:");
  try {
    db.pragma("foreign_keys = ON");
    for (const entry of MIGRATIONS.slice(0, 27)) db.exec(entry);
    db.pragma("user_version = 27");
    const now = "2026-12-06T00:00:00.000Z";
    db.prepare(
      "INSERT INTO actor (id, kind, handle, display_name, created_at) VALUES ('h','human','h','Fixture',?)",
    ).run(now);
    const insertProject =
      db.prepare(`INSERT INTO project (id,key,name,settings,owner_id,coordinator_id,created_at)
      VALUES (?,?,'Fixture',?,'h','h',?)`);
    insertProject.run("a", "A", JSON.stringify({ budget }), now);
    insertProject.run("b", "B", "{}", now);
    db.prepare(`INSERT INTO event (id,project_id,type,actor_kind,actor_id,trust,schema_version,ts,payload)
      VALUES ('event-a','a','model.turn','worker','h','relay',5,?,'{"costUsd":10}')`).run(now);
    const before = db.prepare("SELECT * FROM event").all();
    migrate(db);
    migrate(db);
    db.exec(MIGRATIONS[27] ?? "");
    expect(db.pragma("user_version", { simple: true })).toBe(30);
    expect(db.prepare("SELECT * FROM project_budget_stop").all()).toEqual([]);
    expect(db.prepare("SELECT * FROM event").all()).toEqual(before);
    const record = db.prepare(
      `INSERT INTO project_budget_stop VALUES (?,1,'hard',?,NULL,'{}','{}')`,
    );
    expect(() => record.run("b", now)).toThrow("invalid project budget stop evidence");
    record.run("a", now);
    migrate(db);
    expect(db.prepare("SELECT project_id FROM project_budget_stop").all()).toEqual([
      { project_id: "a" },
    ]);
    expect(db.pragma("foreign_key_check")).toEqual([]);
  } finally {
    db.close();
  }
});

it("validates project settings and keeps all omitted policy defaults temporary", async () => {
  const s = setup();
  try {
    expect(ProjectBudget.parse(budget)).toMatchObject({
      mode: "soft",
      maxPercent: 98,
      graceMinutes: 5,
      alertPercents: [],
    });
    for (const patch of [
      { maxPercent: 101 },
      { maxPercent: 100 },
      { graceMinutes: -1 },
      { graceMinutes: 0.5 },
      { maxPercent: 90, alertPercents: [50, 90] },
      { maxPercent: 90, alertPercents: [92, 20] },
      { allowance: 0 },
      { resetCron: "0 0 31 feb *" },
      { resetCron: "0 0 29 feb sat,sun" },
      { resetCron: "0 0 */2 * mon" },
      { unit: "credits" },
      { mode: "other" },
    ]) {
      expect(() => project(s, { ...budget, ...patch })).toThrow("Invalid project budget settings.");
    }
    expect(
      project(s, { ...budget, mode: "hard", maxPercent: 50, alertPercents: [80, 99] }).settings
        .budget,
    ).toBeDefined();
  } finally {
    await s.engine.close();
  }
});

it.each([
  ["soft", 98, 9.79999999, "9.8"],
  ["hard", 100, 9.99999999, "10"],
] as const)(
  "uses exact decimals immediately below, at, and above the %s threshold",
  async (mode, thresholdPercent, below, exact) => {
    const s = setup();
    const { engine, clock } = s;
    try {
      const p = project(s, { ...budget, mode });
      turn(engine, p.id, { costUsd: below }, "coordinator");
      expect(view(engine, p.id)).toMatchObject({
        status: "tracking",
        usage: { knownUsed: String(below), thresholdReached: false },
        stop: null,
      });
      turn(engine, p.id, { costUsd: 1e-8 }, "orchestrator");
      const first = view(engine, p.id).stop;
      expect(first).toMatchObject({
        mode,
        requestedAt: clock.iso(),
        graceUntil: mode === "soft" ? new Date(clock.now() + 300_000).toISOString() : null,
        evidence: { knownUsed: exact, thresholdPercent, thresholdReached: true },
      });
      clock.advance(1_000);
      turn(engine, p.id, { costUsd: 3 }, "worker");
      expect(view(engine, p.id).stop).toEqual(first);
      const over = project(s, { ...budget, mode }, "ABOVE");
      turn(engine, over.id, { costUsd: 10.000001 });
      expect(view(engine, over.id).stop).toMatchObject({
        evidence: { knownUsed: "10.000001", thresholdReached: true },
      });
    } finally {
      await engine.close();
    }
  },
);

it("uses the lower bound with missing or invalid token and cost records separately", async () => {
  const s = setup();
  const { engine, clock } = s;
  try {
    const p = project(s, { ...budget, unit: "tokens", allowance: 100 });
    const db = engine.database.sqlite;
    const insert =
      db.prepare(`INSERT INTO event (id,project_id,type,actor_kind,actor_id,trust,schema_version,ts,payload)
      VALUES (?,?,'model.turn','worker',?,'relay',5,?,'{"inputTokens":0,"outputTokens":0}')`);
    db.transaction(() => {
      for (let i = 0; i <= PROJECT_USAGE_ROW_LIMIT; i++)
        insert.run(`filler-${i}`, p.id, engine.system.id, clock.iso());
    })();
    turn(engine, p.id, { inputTokens: 97, outputTokens: true }, "coordinator");
    expect(view(engine, p.id)).toMatchObject({
      status: "tracking",
      usage: { knownUsed: "97", unknownCalls: 1, truncated: false },
    });
    turn(engine, p.id, { inputTokens: null, outputTokens: 1 }, "orchestrator");
    expect(view(engine, p.id)).toMatchObject({
      status: "stop_requested",
      stop: { evidence: { knownUsed: "98", unknownCalls: 2, truncated: false } },
    });
    const costs = project(s, budget, "COSTS");
    turn(engine, costs.id, { costUsd: null });
    turn(engine, costs.id, { costUsd: "500" });
    turn(engine, costs.id, { costUsd: 9.8 });
    expect(view(engine, costs.id).stop).toMatchObject({
      evidence: { knownUsed: "9.8", unknownCalls: 2 },
    });
  } finally {
    await engine.close();
  }
});

it("deduplicates the event ledger and records a transition at the same commit that crosses the threshold", async () => {
  const s = setup();
  const { engine } = s;
  try {
    const p = project(s);
    const event = {
      id: engine.ids.next("evt"),
      projectId: p.id,
      threadId: null,
      type: "model.turn",
      actor: { kind: "worker" as const, id: s.workerId },
      trust: "relay" as const,
      payload: { costUsd: 6 },
    };
    engine.log.append(event);
    expect(() => engine.log.append(event)).toThrow();
    expect(view(engine, p.id)).toMatchObject({ usage: { knownUsed: "6" }, stop: null });
    expect(() =>
      engine.log.transaction(() => {
        turn(engine, p.id, { costUsd: 4 });
        throw new Error("rolled back");
      }),
    ).toThrow("rolled back");
    expect(view(engine, p.id)).toMatchObject({ usage: { knownUsed: "6" }, stop: null });
    const committed = engine.log.transaction(() => {
      const first = turn(engine, p.id, { costUsd: 1 });
      const crossed = turn(engine, p.id, { costUsd: 3 });
      return { first, crossed };
    });
    const evidence = engine.database.sqlite
      .prepare(`SELECT e.id FROM project_budget_stop b JOIN event e ON e.seq=b.cause_seq
      WHERE b.project_id=?`)
      .get(p.id);
    expect(evidence).toEqual({ id: committed.crossed.id });
  } finally {
    await engine.close();
  }
});

it("limits the no-store read to the owner and isolates projects", async () => {
  const s = setup();
  const { engine } = s;
  try {
    const p = project(s);
    const outside = engine.addPerson({ handle: "outside-budget", displayName: "Another owner" });
    const q = engine.createProject({
      ownerId: outside.id,
      key: "OTHER",
      name: "Other",
      settings: { budget },
    });
    const crossing = layers.map((role) => turn(engine, p.id, { costUsd: 3.3 }, role)).at(-1);
    if (!crossing) throw new Error("Missing fixture crossing.");
    turn(engine, q.id, { costUsd: 0.1 });
    const app = createApi(engine, {
      tokens: [
        { token: "owner-budget", personId: s.ownerId },
        { token: "foreign-budget", personId: outside.id },
      ],
    });
    const get = (projectId: string, token: string) =>
      app.request(`/api/projects/${projectId}/budget`, {
        headers: { Authorization: `Bearer ${token}` },
      });
    const authorized = await get(p.id, "owner-budget");
    expect(authorized.headers.get("Cache-Control")).toBe("no-store");
    expect(await authorized.json()).toMatchObject({
      status: "stop_requested",
      stop: { causeSeq: engine.log.get(crossing.id)?.seq, evidence: { knownUsed: "9.9" } },
    });
    expect((await get(p.id, "foreign-budget")).status).toBe(403);
    expect((await get(q.id, "owner-budget")).status).toBe(403);
    expect((await get("nonexistent", "foreign-budget")).status).toBe(403);
    expect(await (await get(q.id, "foreign-budget")).json()).toMatchObject({
      status: "tracking",
      stop: null,
      usage: { knownUsed: "0.1" },
    });
    expect(await (await get(s.projectId, "owner-budget")).json()).toEqual({
      status: "unconfigured",
      heldSessions: [],
      heldSessionsTruncated: false,
      config: null,
      usage: null,
      stop: null,
    });
  } finally {
    await engine.close();
  }
});

it("does not erase a requested stop after a new cycle, a larger allowance, or an engine restart", async () => {
  const root = mkdtempSync(join(tmpdir(), "cow-project-budget-"));
  const databasePath = join(root, "fixture.sqlite");
  const clock = new ManualClock("2026-12-04T06:00:00Z");
  const model = scriptedModel([]).model;
  const s = setup({ databasePath, clock });
  let engine = s.engine;
  try {
    const p = project(s);
    turn(engine, p.id, { costUsd: 10 });
    const stopped = view(engine, p.id).stop;
    clock.advance(24 * 60 * 60_000);
    engine.database.sqlite
      .prepare("UPDATE project SET settings = ? WHERE id = ?")
      .run(JSON.stringify({ budget: { ...budget, allowance: 100 } }), p.id);
    expect(view(engine, p.id)).toMatchObject({
      status: "stop_requested",
      stop: stopped,
      usage: { knownUsed: "0", thresholdReached: false },
    });
    await engine.close();
    engine = new Engine({
      databasePath,
      clock,
      repo: new FakeRepo(),
      random: counterRandom(),
      models: { coordinator: { model }, orchestrator: { model }, "test-model": { model } },
      defaults: { coordinator: "coordinator", orchestrator: "orchestrator" },
    });
    clock.advance(1);
    turn(engine, p.id, { costUsd: 20 });
    expect(view(engine, p.id)).toMatchObject({
      status: "stop_requested",
      stop: stopped,
      usage: { knownUsed: "20" },
    });
  } finally {
    await engine.close();
    rmSync(root, { recursive: true, force: true });
  }
});

it("records a stop request without a public event and denies new Worker dispatch", async () => {
  const s = setup();
  const { engine } = s;
  try {
    const p = project(s, { ...budget, mode: "hard" });
    const local = { ...s, projectId: p.id };
    const { thread, call } = await openThread(local);
    engine.addWorker(testRole("explore"));
    const issue = engine.board.createIssue(
      { projectId: p.id, threadId: thread.id, title: "Fixture" },
      { actor: call.agent, trust: "relay", threadId: thread.id },
    );
    const baseline = engine.log.list({ projectId: p.id }).length;
    turn(engine, p.id, { costUsd: 10 }, "orchestrator");
    expect(
      engine.log
        .list({ projectId: p.id })
        .slice(baseline)
        .map((stored) => stored.line.type),
    ).toEqual(["model.turn"]);
    expect(view(engine, p.id).status).toBe("stop_requested");
    const denial = await fails(local, call, "worker_call", {
      issueId: issue.id,
      role: "explore",
      directive: "Inspect fixture.",
      reason: "Synthetic read only.",
    });
    expect(denial).toMatchObject({ code: "conflict", message: "budget_stop_requested" });
    expect(s.workers.started).toEqual([]);
  } finally {
    await engine.close();
  }
});

it("does not roll back a legacy model turn if the observation cannot be saved", async () => {
  const s = setup();
  const { engine } = s;
  try {
    const p = project(s);
    const db = engine.database.sqlite;
    db.exec(`CREATE TEMP TRIGGER fixture_no_budget_stop BEFORE INSERT ON project_budget_stop
      BEGIN SELECT RAISE(ABORT, 'fixture read/write failure'); END;`);
    expect(turn(engine, p.id, { costUsd: 9.8 }).type).toBe("model.turn");
    expect(view(engine, p.id)).toMatchObject({
      status: "threshold_reached_unrecorded",
      usage: { knownUsed: "9.8", thresholdReached: true },
      stop: null,
    });
    db.exec("DROP TRIGGER fixture_no_budget_stop");
    turn(engine, p.id, { costUsd: 0 });
    expect(view(engine, p.id).stop).toMatchObject({ evidence: { knownUsed: "9.8" } });
  } finally {
    await engine.close();
  }
});

it("records a stop when older small turns outside the former row cap prove a crossing", async () => {
  const s = setup();
  const { engine, clock } = s;
  try {
    const p = project(s, { ...budget, mode: "hard", allowance: 20.51 });
    const db = engine.database.sqlite;
    const insert =
      db.prepare(`INSERT INTO event (id,project_id,type,actor_kind,actor_id,trust,schema_version,ts,payload)
      VALUES (?,?,'model.turn','worker',?,'relay',5,?,'{"costUsd":0.01}')`);
    db.transaction(() => {
      for (let i = 0; i < PROJECT_USAGE_ROW_LIMIT + 2; i++)
        insert.run(`small-${i}`, p.id, engine.system.id, clock.iso());
    })();
    expect(view(engine, p.id)).toMatchObject({ status: "tracking", usage: { knownUsed: "20.5" } });
    turn(engine, p.id, { costUsd: 0.01 });
    expect(view(engine, p.id)).toMatchObject({
      status: "stop_requested",
      stop: { evidence: { knownUsed: "20.51", thresholdReached: true } },
    });
  } finally {
    await engine.close();
  }
});

it("monitors a real Coordinator move committing while scheduler shutdown drains", async () => {
  const model = scriptedModel([]).model;
  let markStarted!: () => void;
  let release!: () => void;
  const started = new Promise<void>((resolve) => {
    markStarted = resolve;
  });
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  const doGenerate = model.doGenerate.bind(model);
  const modelCall = vi.spyOn(model, "doGenerate").mockImplementation(async (options) => {
    markStarted();
    await released;
    return doGenerate(options);
  });
  const s = setup({ models: { coordinator: { model }, orchestrator: { model } } });
  const { engine } = s;
  try {
    const p = project(s, { ...budget, unit: "tokens", allowance: 15, mode: "hard" });
    engine.postChat(p.id, s.ownerId, "Start the test move.");
    await started;
    const observed = vi.fn();
    const closeDatabase = engine.database.close.bind(engine.database);
    vi.spyOn(engine.database, "close").mockImplementation(() => {
      observed(view(engine, p.id));
      closeDatabase();
    });
    const closing = engine.close();
    expect(engine.database.sqlite.open).toBe(true);
    release();
    await closing;
    expect(observed).toHaveBeenCalledWith(
      expect.objectContaining({
        status: "stop_requested",
        stop: expect.objectContaining({ evidence: expect.objectContaining({ knownUsed: "15" }) }),
      }),
    );
    expect(modelCall).toHaveBeenCalledTimes(1);
  } finally {
    release();
    await engine.close();
  }
});

it("uses the turn's cycle across reset but timestamps the stop and grace at recording time", async () => {
  const clock = new ManualClock("2026-12-04T23:59:59.000Z");
  const s = setup({ clock });
  const { engine } = s;
  try {
    const p = project(s);
    turn(engine, p.id, { costUsd: 9.79 });
    clock.advance(999);
    const priorCycleTurnAt = clock.iso();
    clock.advance(2);
    turn(engine, p.id, { costUsd: 0.01 }, "coordinator", priorCycleTurnAt);
    expect(view(engine, p.id)).toMatchObject({
      usage: { cycleStart: "2026-12-05T00:00:00.000Z", knownUsed: "0" },
      stop: {
        requestedAt: clock.iso(),
        graceUntil: new Date(clock.now() + 300_000).toISOString(),
        evidence: { cycleStart: "2026-12-04T00:00:00.000Z", knownUsed: "9.8" },
      },
    });
  } finally {
    await engine.close();
  }
});

it("only recovers unrecorded evidence for the current cycle on startup", async () => {
  const root = mkdtempSync(join(tmpdir(), "cow-project-budget-r2-"));
  const databasePath = join(root, "fixture.sqlite");
  const clock = new ManualClock("2026-12-04T23:59:59.000Z");
  const s = setup({ databasePath, clock });
  let engine = s.engine;
  try {
    const old = project(s, budget, "OLD");
    const current = project(s, budget, "CURRENT");
    engine.database.sqlite.exec(`CREATE TEMP TRIGGER fixture_no_budget_stop
      BEFORE INSERT ON project_budget_stop BEGIN SELECT RAISE(ABORT, 'fixture write failure'); END;`);
    turn(engine, old.id, { costUsd: 10 });
    clock.advance(1_000);
    const crossing = turn(engine, current.id, { costUsd: 9.8 });
    clock.advance(1);
    turn(engine, current.id, { costUsd: 0 });
    expect(view(engine, current.id).status).toBe("threshold_reached_unrecorded");
    await engine.close();
    const model = scriptedModel([]).model;
    const legacyV28 = new Database(databasePath);
    try {
      legacyV28.exec(`DROP TABLE IF EXISTS project_budget_resume_audit;
      DROP TABLE IF EXISTS project_budget_session_hold;
        DROP TABLE IF EXISTS project_budget_stop_phase;
        DROP TABLE project_budget_usage; DROP INDEX event_model_budget_seq;
        PRAGMA user_version = 28`);
      expect(legacyV28.pragma("user_version", { simple: true })).toBe(28);
    } finally {
      legacyV28.close();
    }
    engine = new Engine({
      databasePath,
      clock,
      repo: new FakeRepo(),
      random: counterRandom(),
      models: { coordinator: { model }, orchestrator: { model }, "test-model": { model } },
      defaults: { coordinator: "coordinator", orchestrator: "orchestrator" },
    });
    expect(view(engine, old.id)).toMatchObject({ status: "tracking", stop: null });
    expect(
      engine.database.sqlite
        .prepare(`SELECT e.id FROM project_budget_stop s
      JOIN event e ON s.cause_seq=e.seq WHERE s.project_id=?`)
        .get(current.id),
    ).toEqual({
      id: crossing.id,
    });
    expect(view(engine, current.id)).toMatchObject({
      status: "stop_requested",
      stop: { evidence: { knownUsed: "9.8", cycleStart: "2026-12-05T00:00:00.000Z" } },
    });
  } finally {
    await engine.close();
    rmSync(root, { recursive: true, force: true });
  }
});

it("persists exact dual-unit rollups; steady turns and owner reads never refold prior history", async () => {
  const s = setup();
  const { engine } = s;
  const db = engine.database.sqlite;
  try {
    const p = project(s, { ...budget, allowance: 100 });
    turn(engine, p.id, { costUsd: 0.1, inputTokens: 7, outputTokens: 2 }, "coordinator");
    const prepare = vi.spyOn(db, "prepare");
    const repeated = {
      id: engine.ids.next("evt"),
      projectId: p.id,
      threadId: null,
      actor: { kind: "orchestrator" as const, id: engine.system.id },
      type: "model.turn" as const,
      trust: "relay" as const,
      payload: { costUsd: 0.2, outputTokens: 3 },
    };
    engine.log.append(repeated);
    expect(() => engine.log.append(repeated)).toThrow();
    turn(engine, p.id, { costUsd: null, inputTokens: 1, outputTokens: true });
    const rolledUp = view(engine, p.id);
    expect(rolledUp.usage).toMatchObject({ knownUsed: "0.3", unknownCalls: 1 });
    const stmt = prepare.mock.calls
      .map(([sql]) => sql)
      .filter((sql) => sql.includes("SELECT seq, ts, payload"));
    expect(stmt.length).toBeGreaterThan(0);
    expect(
      stmt.every((sql) => sql.includes("event_model_budget_seq") && sql.includes("seq > ?")),
    ).toBe(true);
    const before = db.prepare(
      "SELECT state, latest_seq FROM project_budget_usage WHERE project_id=?",
    );
    const saved = before.get(p.id) as { state: string; latest_seq: number };
    expect(JSON.parse(saved.state)).toMatchObject({
      usd: "0.3",
      tokens: "13",
      unknownUsd: 1,
      unknownTokens: 2,
    });
    const detach = engine.log.subscribeBeforeCommit(({ line }) => {
      if (line.type === "model.turn") throw new Error("abort after derived update");
    });
    try {
      expect(() => turn(engine, p.id, { costUsd: 0.9, inputTokens: 500 })).toThrow(
        "abort after derived update",
      );
    } finally {
      detach();
    }
    expect(before.get(p.id)).toEqual(saved);
    db.prepare("DELETE FROM project_budget_usage WHERE project_id=?").run(p.id);
    expect(view(engine, p.id)).toEqual(rolledUp);
    expect(before.get(p.id)).toBeUndefined(); // GET projection does not write.
  } finally {
    await engine.close();
  }
});

it("keeps a normal rollup across restart and refreshes unit and settings independently", async () => {
  const root = mkdtempSync(join(tmpdir(), "cow-project-budget-rollup-"));
  const databasePath = join(root, "fixture.sqlite");
  const s = setup({ databasePath });
  const { clock } = s;
  let engine = s.engine;
  try {
    const p = project(s, { ...budget, allowance: 100 });
    turn(engine, p.id, { costUsd: 0.1, inputTokens: 3, outputTokens: 1 });
    const model = scriptedModel([]).model;
    await engine.close();
    engine = new Engine({
      databasePath,
      clock,
      repo: new FakeRepo(),
      random: counterRandom(),
      models: { coordinator: { model }, orchestrator: { model }, "test-model": { model } },
      defaults: { coordinator: "coordinator", orchestrator: "orchestrator" },
    });
    const db = engine.database.sqlite;
    const prepare = vi.spyOn(db, "prepare");
    turn(engine, p.id, { costUsd: 0.2, inputTokens: 4 });
    expect(view(engine, p.id).usage).toMatchObject({ knownUsed: "0.3", unknownCalls: 0 });
    expect(
      prepare.mock.calls.some(([sql]) =>
        sql.includes("SELECT seq, ts, payload FROM event INDEXED BY event_model_usage_history"),
      ),
    ).toBe(false);
    db.prepare("UPDATE project SET settings=? WHERE id=?").run(
      JSON.stringify({ budget: { ...budget, unit: "tokens", allowance: 9 } }),
      p.id,
    );
    expect(view(engine, p.id).usage).toMatchObject({ knownUsed: "8", unknownCalls: 1 });
    turn(engine, p.id, { costUsd: null, inputTokens: 1, outputTokens: 0 });
    expect(view(engine, p.id)).toMatchObject({
      status: "stop_requested",
      stop: { evidence: { knownUsed: "9", unknownCalls: 1 } },
    });
  } finally {
    await engine.close();
    rmSync(root, { recursive: true, force: true });
  }
});

it("advances the watermark before the marked future turn and folds it once at its time", async () => {
  const s = setup();
  const { engine, clock } = s;
  try {
    const p = project(s);
    const db = engine.database.sqlite;
    db.prepare(`INSERT INTO event (id,project_id,type,actor_kind,actor_id,trust,schema_version,ts,payload)
      VALUES ('future-low-seq',?,'model.turn','worker',?,'relay',5,?,'{"costUsd":5.8}')`).run(
      p.id,
      engine.system.id,
      new Date(clock.now() + 1_000).toISOString(),
    );
    const futureAt = clock.now() + 1_000;
    const query = db.prepare(
      "SELECT latest_seq,state FROM project_budget_usage WHERE project_id=?",
    );
    const prepare = vi.spyOn(db, "prepare");
    try {
      for (const [added, total] of [
        [2, "2"],
        [1, "3"],
        [1, "4"],
      ] as const) {
        const entry = turn(engine, p.id, { costUsd: added });
        expect(query.get(p.id)).toMatchObject({
          latest_seq: engine.log.get(entry.id)?.seq,
        });
        expect(JSON.parse((query.get(p.id) as { state: string }).state)).toMatchObject({
          usd: total,
          futureAt,
        });
        expect(view(engine, p.id).usage).toMatchObject({ knownUsed: total });
        clock.advance(1);
      }
      expect(
        prepare.mock.calls.filter(([sql]) =>
          sql.includes("SELECT seq, ts, payload FROM event INDEXED BY event_model_usage_history"),
        ),
      ).toHaveLength(1);
    } finally {
      prepare.mockRestore();
    }
    clock.advance(futureAt - clock.now());
    expect(view(engine, p.id)).toMatchObject({
      status: "threshold_reached_unrecorded",
      usage: { knownUsed: "9.8" },
    });
    turn(engine, p.id, { costUsd: 0 });
    expect(
      db
        .prepare(`SELECT e.id FROM project_budget_stop s JOIN event e ON s.cause_seq=e.seq
      WHERE s.project_id=?`)
        .get(p.id),
    ).toEqual({ id: "future-low-seq" });
    expect(JSON.parse((query.get(p.id) as { state: string }).state)).not.toHaveProperty("futureAt");
    turn(engine, p.id, { costUsd: 0.2 });
    expect(view(engine, p.id).usage).toMatchObject({ knownUsed: "10" });
  } finally {
    await engine.close();
  }
});

it("closes the suffix iterator before refolding and records the chronological crossing", async () => {
  const s = setup();
  const { engine, clock } = s;
  const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    const p = project(s);
    const db = engine.database.sqlite;
    const older = clock.iso();
    clock.advance(1_000);
    const crossing = turn(engine, p.id, { costUsd: 6 });
    db.prepare(`INSERT INTO event (id,project_id,type,actor_kind,actor_id,trust,schema_version,ts,payload)
      VALUES ('older-high-seq',?,'model.turn','worker',?,'relay',5,?,'{"costUsd":4}')`).run(
      p.id,
      engine.system.id,
      older,
    );
    clock.advance(1);
    const observed = turn(engine, p.id, { costUsd: 0 });
    const rollup = db
      .prepare("SELECT latest_seq,state FROM project_budget_usage WHERE project_id=?")
      .get(p.id);
    expect(rollup).toMatchObject({ latest_seq: engine.log.get(observed.id)?.seq });
    expect(view(engine, p.id)).toMatchObject({
      status: "stop_requested",
      stop: { causeSeq: engine.log.get(crossing.id)?.seq, evidence: { knownUsed: "10" } },
    });
    expect(warning).not.toHaveBeenCalled();
  } finally {
    warning.mockRestore();
    await engine.close();
  }
});

it("does not carry a same-sequence future marker into another cycle", async () => {
  const s = setup();
  const { engine } = s;
  try {
    const p = project(s);
    const db = engine.database.sqlite;
    db.prepare(`INSERT INTO event (id,project_id,type,actor_kind,actor_id,trust,schema_version,ts,payload)
      VALUES ('next-cycle',?,'model.turn','worker',?,'relay',5,'2026-12-05T00:00:00.000Z','{"costUsd":5}')`).run(
      p.id,
      engine.system.id,
    );
    const entry = turn(engine, p.id, { costUsd: 1 });
    const rollup = db
      .prepare("SELECT latest_seq,state FROM project_budget_usage WHERE project_id=?")
      .get(p.id) as { latest_seq: number; state: string };
    expect(rollup.latest_seq).toBe(engine.log.get(entry.id)?.seq);
    expect(JSON.parse(rollup.state)).not.toHaveProperty("futureAt");
  } finally {
    await engine.close();
  }
});

it("returns an owner-only no-store 200 for an unresolved runtime cycle and warns once per project", async () => {
  const s = setup();
  const { engine } = s;
  const actualCycle = budgetCron.budgetCycle;
  const schedule = vi
    .spyOn(budgetCron, "budgetCycle")
    .mockImplementation((cron, at, project) =>
      project && at !== Date.UTC(2026, 0, 1) ? null : actualCycle(cron, at, project),
    );
  const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    const p = project(s);
    const q = project(s, budget, "OTHER");
    for (const target of [p, p, q, q]) turn(engine, target.id, { costUsd: 10 });
    expect(warning.mock.calls).toEqual([
      ["The engine could not resolve a project budget cycle.", p.id],
      ["The engine could not resolve a project budget cycle.", q.id],
    ]);
    const app = createApi(engine, { tokens: [{ token: "owner-budget", personId: s.ownerId }] });
    const response = await app.request(`/api/projects/${p.id}/budget`, {
      headers: { Authorization: "Bearer owner-budget" },
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(await response.json()).toMatchObject({
      status: "invalid_settings",
      usage: null,
      stop: null,
    });
  } finally {
    warning.mockRestore();
    schedule.mockRestore();
    await engine.close();
  }
});

it("counts unlinked attempts across roles without storing them or changing known budget stops", async () => {
  const s = setup();
  const { engine, clock } = s;
  const db = engine.database.sqlite;
  const active = activeReadAttempts(db);
  try {
    const p = project(s, { ...budget, mode: "hard" });
    const store = new ResumeStore(db, exactCredentialMask(""));
    const meta = {
      projectId: p.id,
      threadId: null,
      actor: { kind: "human" as const, id: s.ownerId },
      trust: "principal" as const,
    };
    const issue = engine.board.createIssue(
      { projectId: p.id, threadId: null, title: "Budget fixture" },
      meta,
    );
    const addRole = (role: "explore" | "search") => {
      const spec = testRole(role);
      const worker = engine.addWorker({ ...spec, limits: { ...spec.limits, budget } });
      return { id: worker.id, role };
    };
    const explorer = addRole("explore");
    const searcher = addRole("search");
    function seed(worker: ReturnType<typeof addRole>, requestKey: string, at = clock.iso()) {
      const row = engine.board.createSession(
        {
          state: "pending",
          issueId: issue.id,
          workerId: worker.id,
          roleId: worker.role,
          model: "test-model",
          effort: null,
          trigger: "delegate",
          directiveCommentId: null,
          writes: false,
          branch: null,
          runtime: "ephemeral_read",
        },
        meta,
      );
      const key = { projectId: p.id, sessionId: row.id, generation: 1, requestKey, attempt: 1 };
      store.createGeneration(key, at);
      store.recordIntent(key, {}, [], at);
      expect(store.startAttempt(key, 1, at)).toBe(true);
      return key;
    }
    const previous = new Date(clock.now() - 86_400_000).toISOString();
    const explorerUnknown = seed(explorer, "explorer-unknown");
    const searchUnknown = seed(searcher, "search-unknown");
    for (const key of [explorerUnknown, searchUnknown])
      expect(store.finishAttempt(key, 1, "unknown", null, clock.iso())).toBe(true);
    const stale = seed(explorer, "stale", previous);
    expect(store.finishAttempt(stale, 1, "unknown", null, previous)).toBe(true);
    const unsent = seed(searcher, "unsent");
    expect(
      store.finishAttempt(unsent, 1, "failed", null, clock.iso(), {
        disposition: "not_sent_budget_stop",
      }),
    ).toBe(true);
    const inFlight = seed(explorer, "in-flight", previous);
    turn(engine, p.id, { costUsd: 8 }, "coordinator");
    const readRollup = () =>
      db.prepare("SELECT state FROM project_budget_usage WHERE project_id = ?").get(p.id);
    const rollup = readRollup();
    expect(rollup).toMatchObject({ state: expect.stringContaining('"unknownUsd":0') });
    expect(view(engine, p.id)).toMatchObject({
      status: "tracking",
      stop: null,
      usage: { knownUsed: "8", unknownCalls: 2, thresholdReached: false },
    });
    expect(listRoleBudgets(engine.database.db, engine.board, clock, p.id)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ role: "explore", unknownCalls: 1 }),
        expect.objectContaining({ role: "search", unknownCalls: 1 }),
      ]),
    );
    expect(readRollup()).toEqual(rollup);
    active.add(readAttemptIdentity(inFlight));
    expect(view(engine, p.id).usage?.unknownCalls).toBe(3);
    active.delete(readAttemptIdentity(inFlight));
    engine.log.appendModelTurn(
      {
        projectId: p.id,
        threadId: null,
        actor: { kind: "worker", id: explorer.id },
        trust: "relay",
        payload: {
          role: "explore",
          refs: { sessionId: explorerUnknown.sessionId, issueId: issue.id },
          costUsd: 2,
        },
      },
      undefined,
      false,
      explorerUnknown,
    );
    expect(view(engine, p.id)).toMatchObject({
      status: "stop_requested",
      stop: { evidence: { knownUsed: "10", unknownCalls: 0 } },
      usage: { knownUsed: "10", unknownCalls: 1, thresholdReached: true },
    });
    expect(readRollup()).toMatchObject({ state: expect.stringContaining('"unknownUsd":0') });
  } finally {
    active.clear();
    await engine.close();
  }
});

function phase(engine: Engine, projectId: string) {
  return engine.database.sqlite
    .prepare("SELECT phase, reason FROM project_budget_stop_phase WHERE project_id=?")
    .get(projectId);
}

it("v29 is additive to an actual v28 budget stop and does not claim runtime stopped", async () => {
  const root = mkdtempSync(join(tmpdir(), "cow-p3a-legacy-"));
  const databasePath = join(root, "fixture.sqlite");
  const clock = new ManualClock("2026-12-04T06:00:00Z");
  const f = setup({ databasePath, clock });
  let { engine } = f;
  try {
    const p = project(f);
    turn(engine, p.id, { costUsd: 9.8 });
    const v28 = view(engine, p.id).stop;
    await engine.close();
    const old = new Database(databasePath);
    old.exec(`DROP TABLE IF EXISTS project_budget_resume_audit;
      DROP TABLE IF EXISTS project_budget_session_hold;
      DROP TABLE IF EXISTS project_budget_stop_phase; PRAGMA user_version=28`);
    old.close();
    const model = scriptedModel([]).model;
    const open = () =>
      new Engine({
        databasePath,
        clock,
        repo: new FakeRepo(),
        random: counterRandom(),
        models: { coordinator: { model }, orchestrator: { model } },
        defaults: { coordinator: "coordinator", orchestrator: "orchestrator" },
      });
    engine = open();
    expect(engine.database.sqlite.pragma("user_version", { simple: true })).toBe(30);
    expect(view(engine, p.id).stop).toEqual(v28);
    expect(engine.board.workerBudgetBlock(p.id)).toBe("budget_stop_requested");
    expect(phase(engine, p.id)).toEqual({ phase: "soft_requested", reason: "soft_threshold" });
    expect(
      engine.database.sqlite.prepare("SELECT * FROM project_budget_session_hold").all(),
    ).toEqual([]);
    expect(engine.database.sqlite.pragma("foreign_key_check")).toEqual([]);
    await engine.close();
    clock.advance(300_001);
    engine = open();
    expect(phase(engine, p.id)).toEqual({ phase: "cancel_requested", reason: "grace_expired" });
    expect(view(engine, p.id).stop).toEqual(v28);
  } finally {
    await engine.close();
    rmSync(root, { recursive: true, force: true });
  }
});

it("keeps historical v28 soft-100 settings readable without accepting new soft-100 settings", async () => {
  const f = setup();
  const { engine } = f;
  try {
    const p = project(f);
    engine.database.sqlite
      .prepare("UPDATE project SET settings=? WHERE id=?")
      .run(JSON.stringify({ budget: { ...budget, maxPercent: 100 } }), p.id);
    turn(engine, p.id, { costUsd: 9.99 });
    expect(view(engine, p.id)).toMatchObject({ status: "tracking", stop: null });
    turn(engine, p.id, { costUsd: 0.01 });
    expect(phase(engine, p.id)).toEqual({ phase: "cancel_requested", reason: "hard_threshold" });
  } finally {
    await engine.close();
  }
});

it("promotes the known subtotal to hard without altering the first soft stop", async () => {
  const f = setup();
  const { engine } = f;
  try {
    const p = project(f);
    turn(engine, p.id, { costUsd: 9 }, "coordinator");
    turn(engine, p.id, { costUsd: 0.8 }, "orchestrator");
    const first = view(engine, p.id).stop;
    expect(engine.board.workerBudgetBlock(p.id)).toBe("budget_stop_requested");
    expect(phase(engine, p.id)).toEqual({ phase: "soft_requested", reason: "soft_threshold" });
    turn(engine, p.id, {});
    expect(phase(engine, p.id)).toEqual({ phase: "soft_requested", reason: "soft_threshold" });
    turn(engine, p.id, { costUsd: 0.2 });
    expect(view(engine, p.id)).toMatchObject({ stop: first, usage: { unknownCalls: 1 } });
    expect(phase(engine, p.id)).toEqual({ phase: "cancel_requested", reason: "hard_threshold" });
    const hard = project(f, { ...budget, mode: "hard", maxPercent: 50, graceMinutes: 0 }, "HARD");
    turn(engine, hard.id, { costUsd: 9.8 });
    expect(phase(engine, hard.id)).toBeUndefined();
    turn(engine, hard.id, { costUsd: 0.2 });
    expect(phase(engine, hard.id)).toEqual({ phase: "cancel_requested", reason: "hard_threshold" });
    const zero = project(f, { ...budget, maxPercent: 80, graceMinutes: 0 }, "ZERO");
    turn(engine, zero.id, { costUsd: 8 });
    expect(phase(engine, zero.id)).toEqual({ phase: "cancel_requested", reason: "grace_expired" });
  } finally {
    await engine.close();
  }
});

it("expires grace on elapsed time despite wall-clock rollback and retains that reason", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "performance"] });
  const f = setup();
  const { engine, clock } = f;
  try {
    const p = project(f, { ...budget, graceMinutes: 1 });
    turn(engine, p.id, { costUsd: 9.8 });
    const first = view(engine, p.id).stop;
    expect(first?.graceUntil).toBe(new Date(clock.now() + 60_000).toISOString());
    clock.advance(24 * 60 * 60_000);
    vi.advanceTimersByTime(5_000);
    expect(phase(engine, p.id)).toEqual({ phase: "soft_requested", reason: "soft_threshold" });
    clock.advance(-24 * 60 * 60_000 - 90_000);
    vi.advanceTimersByTime(50_000);
    expect(phase(engine, p.id)).toEqual({ phase: "soft_requested", reason: "soft_threshold" });
    vi.advanceTimersByTime(5_000);
    expect(phase(engine, p.id)).toEqual({ phase: "cancel_requested", reason: "grace_expired" });
    clock.advance(24 * 60 * 60_000);
    turn(engine, p.id, { costUsd: 10 });
    expect(phase(engine, p.id)).toEqual({ phase: "cancel_requested", reason: "grace_expired" });
    expect(view(engine, p.id).stop).toEqual(first);
  } finally {
    await engine.close();
    vi.useRealTimers();
  }
});

it("rechecks an event hidden by a clock step at its UTC cycle without a new model turn", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "performance"] });
  const clock = new ManualClock("2026-12-04T23:59:58.000Z");
  const { engine, ...f } = setup({ clock });
  try {
    const p = project({ engine, ...f });
    turn(engine, p.id, { costUsd: 9.7 });
    clock.advance(3_000);
    const future = clock.iso();
    clock.advance(-2_000);
    const eventId = "future-ledger-at-start";
    engine.database.sqlite
      .prepare(`INSERT INTO event
      (id,project_id,type,actor_kind,actor_id,trust,schema_version,ts,payload)
      VALUES (?,?,'model.turn','orchestrator',?,'relay',5,?,'{"costUsd":9.8}')`)
      .run(eventId, p.id, engine.system.id, future);
    vi.advanceTimersByTime(5_000);
    expect(view(engine, p.id)).toMatchObject({ status: "tracking", stop: null });
    clock.advance(2_000);
    vi.advanceTimersByTime(5_000);
    expect(phase(engine, p.id)).toEqual({ phase: "soft_requested", reason: "soft_threshold" });
    expect(view(engine, p.id).stop).toMatchObject({
      causeSeq: engine.log.get(eventId)?.seq,
      evidence: { cycleStart: "2026-12-05T00:00:00.000Z", knownUsed: "9.8" },
    });
  } finally {
    await engine.close();
    vi.useRealTimers();
  }
});

it("rolls phase and first stop back together without notifications or pending cancellation", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "performance"] });
  const f = setup();
  const { engine, clock } = f;
  const p = project(f, { ...budget, graceMinutes: 0 });
  const announced = vi.fn();
  const unsubscribe = engine.log.subscribe(announced);
  const detach = engine.log.subscribeBeforeCommit(() => {
    throw new Error("abort crossing");
  });
  try {
    expect(() => turn(engine, p.id, { costUsd: 10 })).toThrow("abort crossing");
    vi.advanceTimersByTime(5_000);
    expect(phase(engine, p.id)).toBeUndefined();
    expect(view(engine, p.id).stop).toBeNull();
    expect(announced).not.toHaveBeenCalled();
    clock.advance(60_000);
    vi.advanceTimersByTime(5_000);
    expect(engine.board.workerBudgetBlock(p.id)).toBeUndefined();
  } finally {
    detach();
    unsubscribe();
    await engine.close();
    vi.useRealTimers();
  }
});

it("retains the v28 dispatch fence through a transient v29 phase write failure", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "performance"] });
  const f = setup();
  const { engine } = f;
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    const p = project(f);
    const db = engine.database.sqlite;
    db.exec(`CREATE TEMP TRIGGER fixture_reject_phase BEFORE INSERT ON project_budget_stop_phase
      BEGIN SELECT RAISE(ABORT, 'fixture phase write failure'); END`);
    turn(engine, p.id, { costUsd: 9.8 });
    const first = view(engine, p.id).stop;
    expect(engine.board.workerBudgetBlock(p.id)).toBe("budget_stop_requested");
    expect(phase(engine, p.id)).toBeUndefined();
    db.exec("DROP TRIGGER fixture_reject_phase");
    vi.advanceTimersByTime(5_000);
    expect(phase(engine, p.id)).toEqual({ phase: "soft_requested", reason: "soft_threshold" });
    expect(view(engine, p.id).stop).toEqual(first);
  } finally {
    warn.mockRestore();
    await engine.close();
    vi.useRealTimers();
  }
});

it.each(["legacy", "first_phase_write", "promotion_write"] as const)(
  "keeps a proven hard crossing after a UTC reset (%s)",
  async (variant) => {
    const root = mkdtempSync(join(tmpdir(), "cow-p3a-hard-cycle-"));
    const databasePath = join(root, "fixture.sqlite");
    const clock = new ManualClock("2026-12-04T23:59:59.999Z");
    const f = setup({ databasePath, clock });
    let { engine } = f;
    try {
      const p = project(f);
      if (variant === "promotion_write") turn(engine, p.id, { costUsd: 9.8 });
      if (variant !== "legacy")
        engine.database.sqlite.exec(`CREATE TEMP TRIGGER fixture_fail_phase BEFORE INSERT
          ON project_budget_stop_phase BEGIN SELECT RAISE(ABORT, 'fixture phase failure'); END`);
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        turn(engine, p.id, { costUsd: variant === "promotion_write" ? 0.2 : 10 });
      } finally {
        warn.mockRestore();
      }
      const first = view(engine, p.id).stop;
      expect(first?.evidence.knownUsed).toBe(variant === "promotion_write" ? "9.8" : "10");
      expect(phase(engine, p.id)).toEqual(
        variant === "first_phase_write"
          ? undefined
          : variant === "legacy"
            ? { phase: "cancel_requested", reason: "hard_threshold" }
            : { phase: "soft_requested", reason: "soft_threshold" },
      );
      await engine.close();
      if (variant === "legacy") {
        const v28 = new Database(databasePath);
        v28.exec(`DROP TABLE project_budget_resume_audit; DROP TABLE project_budget_session_hold;
          DROP TABLE project_budget_stop_phase; DROP TABLE project_budget_usage;
          DROP INDEX event_model_budget_seq; PRAGMA user_version=28`);
        v28
          .prepare("UPDATE project SET settings=? WHERE id=?")
          .run(JSON.stringify({ budget: { ...budget, allowance: 100 } }), p.id);
        v28.close();
      }
      clock.advance(variant === "promotion_write" ? 300_001 : 1);
      const model = scriptedModel([]).model;
      engine = new Engine({
        databasePath,
        clock,
        repo: new FakeRepo(),
        random: counterRandom(),
        models: { coordinator: { model }, orchestrator: { model } },
        defaults: { coordinator: "coordinator", orchestrator: "orchestrator" },
      });
      expect(view(engine, p.id)).toMatchObject({ stop: first, usage: { knownUsed: "0" } });
      expect(engine.board.workerBudgetBlock(p.id)).toBe("budget_stop_requested");
      expect(phase(engine, p.id)).toEqual({ phase: "cancel_requested", reason: "hard_threshold" });
    } finally {
      await engine.close();
      rmSync(root, { recursive: true, force: true });
    }
  },
);

it("records a late-cycle future turn even when the first timer check is after reset", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "performance"] });
  const clock = new ManualClock("2026-12-04T23:59:57.000Z");
  const f = setup({ clock });
  const { engine } = f;
  try {
    const p = project(f);
    turn(engine, p.id, { costUsd: 9.7 });
    clock.advance(2_999);
    const recordedAt = clock.iso();
    clock.advance(-4_000);
    const crossing = turn(engine, p.id, { costUsd: 0.1 }, "orchestrator", recordedAt);
    // The clock catches up and the turn's UTC cycle ends before the timer first runs.
    clock.advance(4_002);
    vi.advanceTimersByTime(5_000);
    expect(view(engine, p.id)).toMatchObject({
      status: "stop_requested",
      usage: { cycleStart: "2026-12-05T00:00:00.000Z", knownUsed: "0" },
      stop: {
        causeSeq: engine.log.get(crossing.id)?.seq,
        evidence: { cycleStart: "2026-12-04T00:00:00.000Z", knownUsed: "9.8" },
      },
    });
    expect(engine.board.workerBudgetBlock(p.id)).toBe("budget_stop_requested");
    expect(phase(engine, p.id)).toEqual({ phase: "soft_requested", reason: "soft_threshold" });
  } finally {
    await engine.close();
    vi.useRealTimers();
  }
});

it("retains a proven hard crossing after promotion fails and rewind refolds its rollup", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "performance"] });
  const root = mkdtempSync(join(tmpdir(), "cow-p3a-rewind-"));
  const databasePath = join(root, "fixture.sqlite");
  const clock = new ManualClock("2026-12-04T23:59:57.000Z");
  const f = setup({ databasePath, clock });
  let { engine } = f;
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    const p = project(f);
    turn(engine, p.id, { costUsd: 9.8 });
    clock.advance(1_000);
    engine.database.sqlite.exec(`CREATE TEMP TRIGGER fixture_fail_promotion BEFORE INSERT
      ON project_budget_stop_phase BEGIN SELECT RAISE(ABORT, 'fixture phase failure'); END`);
    turn(engine, p.id, { costUsd: 0.2 });
    expect(phase(engine, p.id)).toEqual({ phase: "soft_requested", reason: "soft_threshold" });
    clock.advance(-1_000);
    vi.advanceTimersByTime(5_000);
    expect(
      engine.database.sqlite
        .prepare(`SELECT json_extract(state, '$.usd') AS usd
      FROM project_budget_usage WHERE project_id=?`)
        .get(p.id),
    ).toEqual({ usd: "9.8" });
    const first = view(engine, p.id).stop;
    await engine.close();
    clock.advance(300_001);
    const model = scriptedModel([]).model;
    engine = new Engine({
      databasePath,
      clock,
      repo: new FakeRepo(),
      random: counterRandom(),
      models: { coordinator: { model }, orchestrator: { model } },
      defaults: { coordinator: "coordinator", orchestrator: "orchestrator" },
    });
    expect(view(engine, p.id)).toMatchObject({ stop: first, usage: { knownUsed: "0" } });
    expect(phase(engine, p.id)).toEqual({ phase: "cancel_requested", reason: "hard_threshold" });
  } finally {
    warn.mockRestore();
    await engine.close();
    rmSync(root, { recursive: true, force: true });
    vi.useRealTimers();
  }
});

it("keeps the v28 rollup repair durable at the v29 commit boundary", async () => {
  const root = mkdtempSync(join(tmpdir(), "cow-p3a-rollup-commit-"));
  const databasePath = join(root, "fixture.sqlite");
  const clock = new ManualClock("2026-12-04T10:00:00.000Z");
  const f = setup({ databasePath, clock });
  let engine: Engine | undefined = f.engine;
  try {
    const p = project(f);
    await engine.close();
    engine = undefined;
    const v28 = new Database(databasePath);
    try {
      v28.exec(`DROP TABLE project_budget_resume_audit; DROP TABLE project_budget_session_hold;
        DROP TABLE project_budget_stop_phase; DROP TABLE project_budget_usage;
        DROP INDEX event_model_budget_seq; PRAGMA user_version=28`);
      const transaction = v28.transaction.bind(v28);
      const crash = vi.spyOn(v28, "transaction").mockImplementation(
        (fn) =>
          new Proxy(transaction(fn), {
            apply(target, receiver, args) {
              const result = Reflect.apply(target, receiver, args);
              if (v28.pragma("user_version", { simple: true }) === 29)
                throw new Error("fixture exit after v29 commit");
              return result;
            },
          }),
      );
      try {
        expect(() => migrate(v28)).toThrow("fixture exit after v29 commit");
      } finally {
        crash.mockRestore();
      }
    } finally {
      v28.close();
    }
    const model = scriptedModel([]).model;
    engine = new Engine({
      databasePath,
      clock,
      repo: new FakeRepo(),
      random: counterRandom(),
      models: { coordinator: { model }, orchestrator: { model } },
      defaults: { coordinator: "coordinator", orchestrator: "orchestrator" },
    });
    const db = engine.database.sqlite;
    expect(db.pragma("user_version", { simple: true })).toBe(30);
    expect(db.prepare("SELECT * FROM project_budget_usage").all()).toBeDefined();
    const crossing = turn(engine, p.id, { costUsd: 9.8 });
    expect(view(engine, p.id).stop).toMatchObject({
      causeSeq: engine.log.get(crossing.id)?.seq,
      evidence: { cycleStart: "2026-12-04T00:00:00.000Z", knownUsed: "9.8" },
    });
    expect(engine.board.workerBudgetBlock(p.id)).toBe("budget_stop_requested");
  } finally {
    await engine?.close();
    rmSync(root, { recursive: true, force: true });
  }
});

it("records a raw late-cycle turn on the timer once its timestamp is visible", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "performance"] });
  const clock = new ManualClock("2026-12-04T23:59:50.000Z");
  const f = setup({ clock });
  const { engine } = f;
  try {
    const p = project(f);
    turn(engine, p.id, { costUsd: 9.7 });
    clock.advance(2_000);
    const recordedAt = clock.iso();
    clock.advance(-1_000);
    const db = engine.database.sqlite;
    const inserted = db
      .prepare(`INSERT INTO event
      (id,project_id,type,actor_kind,actor_id,trust,schema_version,ts,payload)
      VALUES (?,?,'model.turn','orchestrator',?,'relay',5,?,'{"costUsd":0.1}')`)
      .run("timer-late-cycle", p.id, engine.system.id, recordedAt);
    expect(view(engine, p.id).stop).toBeNull();
    vi.advanceTimersByTime(5_000);
    expect(view(engine, p.id).stop).toBeNull();
    clock.advance(2_000);
    vi.advanceTimersByTime(5_000);
    const first = view(engine, p.id).stop;
    expect(first).toMatchObject({
      causeSeq: Number(inserted.lastInsertRowid),
      evidence: { cycleStart: "2026-12-04T00:00:00.000Z", knownUsed: "9.8" },
    });
    clock.advance(8_000);
    vi.advanceTimersByTime(5_000);
    expect(view(engine, p.id)).toMatchObject({
      status: "stop_requested",
      usage: { cycleStart: "2026-12-05T00:00:00.000Z", knownUsed: "0" },
      stop: first,
    });
    expect(engine.board.workerBudgetBlock(p.id)).toBe("budget_stop_requested");
  } finally {
    await engine.close();
    vi.useRealTimers();
  }
});

it.each(["with legacy hold", "without legacy hold", "with a valid existing audit"] as const)(
  "migrates v29 %s to independent, idempotent v30 evidence",
  (fixture) => {
    const db = new Database(":memory:");
    try {
      db.pragma("foreign_keys=ON");
      for (const entry of MIGRATIONS.slice(0, 29)) db.exec(entry);
      db.pragma("user_version=29");
      const now = "2026-12-06T00:00:00.000Z";
      db.exec(`INSERT INTO actor (id,kind,handle,display_name,created_at)
          VALUES ('h','human','h','Fixture','${now}');
        INSERT INTO project (id,key,name,settings,owner_id,coordinator_id,created_at)
          VALUES ('a','A','Fixture','{}','h','h','${now}'), ('b','B','Other','{}','h','h','${now}');
        INSERT INTO status (project_id,id,name,type,position) VALUES ('a','start','Started','started',0);
        INSERT INTO issue (id,project_id,number,title,status_id,created_by,created_at,updated_at)
          VALUES ('i','a',1,'Fixture','start','h','${now}','${now}');
        INSERT INTO agent_session (id,issue_id,worker_id,trigger,state,writes,created_at,updated_at)
          VALUES ('s','i','h','fixture','active',0,'${now}','${now}');
        INSERT INTO event (seq,id,project_id,type,actor_kind,actor_id,trust,schema_version,ts,payload)
          VALUES (19,'e','a','model.turn','worker','h','relay',5,'${now}','{}'),
                 (20,'other-event','b','model.turn','worker','h','relay',5,'${now}','{}');
        INSERT INTO project_budget_stop VALUES ('a',19,'hard','${now}',NULL,'{}','{}');
        INSERT INTO project_budget_stop_phase VALUES ('a','cancel_requested','hard_threshold',0,'${now}');`);
      if (fixture === "with legacy hold")
        db.exec("INSERT INTO project_budget_session_hold VALUES ('a','s',7,'preserved')");

      const rows = () => db.prepare("SELECT * FROM project_budget_session_hold").all();
      const before = rows();
      db.exec("CREATE TABLE project_budget_resume_audit (unexpected TEXT)");
      expect(() => migrate(db)).toThrow("Incompatible project budget resume audit schema.");
      expect(db.pragma("user_version", { simple: true })).toBe(29);
      expect(rows()).toEqual(before);
      db.exec("DROP TABLE project_budget_resume_audit");
      const audit = () => db.prepare("SELECT * FROM project_budget_resume_audit").all();
      if (fixture === "with a valid existing audit") {
        const reference = new Database(":memory:");
        try {
          migrate(reference);
          const ddl = reference
            .prepare("SELECT sql FROM sqlite_schema WHERE name='project_budget_resume_audit'")
            .pluck()
            .get();
          if (typeof ddl !== "string") throw new Error("Missing audit fixture schema");
          db.exec(ddl);
        } finally {
          reference.close();
        }
        db.prepare(`INSERT INTO project_budget_resume_audit
          VALUES ('a',19,?,'h',?,?,'usd','10','9',1,2)`).run(now, now, now);
      }
      const recorded = fixture === "with a valid existing audit" ? audit() : [];
      migrate(db);
      const expected =
        fixture === "with legacy hold"
          ? [
              {
                project_id: "a",
                session_id: "s",
                generation: 7,
                state: "preserved",
                cause_seq: 19,
                requested_at: now,
              },
            ]
          : [];
      expect(db.pragma("user_version", { simple: true })).toBe(30);
      expect(rows()).toEqual(expected);
      migrate(db);
      expect(rows()).toEqual(expected);
      expect(db.pragma("foreign_key_check")).toEqual([]);
      expect(audit()).toEqual(recorded);
      db.prepare("INSERT INTO project_budget_stop VALUES ('b',20,'hard',?,NULL,'{}','{}')").run(
        now,
      );
      const copy = db.prepare(`INSERT INTO project_budget_session_hold
        (project_id,session_id,generation,state,cause_seq,requested_at)
        VALUES ('b','s',NULL,'requested',20,?)`);
      expect(() => copy.run(now)).toThrow("invalid project budget session scope");
      db.exec("DELETE FROM project_budget_stop WHERE project_id='a'");
      expect(db.prepare("SELECT * FROM project_budget_stop_phase").all()).toEqual([]);
      expect(rows()).toEqual(expected);
    } finally {
      db.close();
    }
  },
);

function resumeFixture() {
  const s = setup();
  const { engine } = s;
  const p = project(s);
  const foreign = engine.addPerson({ handle: "foreign-resume", displayName: "Foreign" });
  const app = createApi(engine, {
    tokens: [
      { token: "owner", personId: s.ownerId },
      { token: "foreign", personId: foreign.id },
    ],
  });
  const path = `/api/projects/${p.id}/budget`;
  const request = (method: string, body?: unknown, token = "owner", suffix = "") =>
    app.request(path + suffix, {
      method,
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  turn(engine, p.id, { costUsd: 9.8 });
  const stop = view(engine, p.id).stop;
  if (!stop) throw new Error("Missing fixture stop.");
  const body = {
    causeSeq: stop.causeSeq,
    requestedAt: stop.requestedAt,
    confirmedUnknownCalls: 0,
    confirmedUnconfirmedSessions: 0,
  };
  const resume = (patch: Partial<typeof body> = {}, token = "owner") =>
    request("POST", { ...body, ...patch }, token, "/resume");
  const raise = async () => {
    const previous = view(engine, p.id).config;
    expect((await request("PUT", { config: { ...budget, allowance: 20 }, previous })).status).toBe(
      200,
    );
  };
  const db = engine.database.sqlite;
  const rows = (
    table: "project_budget_stop" | "project_budget_session_hold" | "project_budget_resume_audit",
  ) => db.prepare(`SELECT * FROM ${table} WHERE project_id=?`).all(p.id);
  const worker = engine.addWorker(testRole("explore"));
  const meta = {
    projectId: p.id,
    threadId: null,
    actor: { kind: "human" as const, id: s.ownerId },
    trust: "principal" as const,
  };
  const entry = (type: "session.preparing" | "session.started") => {
    const issue = engine.board.createIssue(
      { projectId: p.id, threadId: null, title: "Resume fixture" },
      meta,
    );
    const row = engine.board.createSession(
      {
        state: "pending",
        issueId: issue.id,
        workerId: worker.id,
        roleId: "explore",
        model: "test-model",
        effort: null,
        trigger: "delegate",
        directiveCommentId: null,
        writes: false,
        branch: null,
        runtime: "ephemeral_read",
      },
      meta,
    );
    engine.log.append({
      ...meta,
      actor: { kind: "system", id: engine.system.id },
      trust: "relay",
      type,
      payload: { sessionId: row.id, issueId: issue.id },
    });
    return row;
  };
  return { ...s, p, request, body, resume, raise, db, rows, entry };
}

it("resumes a matching stop only once, checking current usage and owner", async () => {
  const f = resumeFixture();
  try {
    expect((await f.resume({}, "foreign")).status).toBe(403);
    const blocked = await f.resume();
    expect(blocked.status).toBe(409);
    expect(await blocked.json()).toMatchObject({
      reason: "threshold_reached",
      threshold: "9.8",
      usage: { knownUsed: "9.8" },
    });
    await f.raise();
    expect((await f.request("POST", { ...f.body, extra: true }, "owner", "/resume")).status).toBe(
      400,
    );
    expect((await f.resume({ causeSeq: f.body.causeSeq + 1 })).status).toBe(409);
    expect(f.rows("project_budget_resume_audit")).toEqual([]);
    expect(f.rows("project_budget_stop")).toHaveLength(1);
    const results = await Promise.all([f.resume(), f.resume()]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    const success = results.find((r) => r.status === 200);
    if (!success) throw new Error("Missing successful resume.");
    expect(success.headers.get("cache-control")).toBe("no-store");
    expect(await success.json()).toMatchObject({
      status: "tracking",
      stop: null,
      usage: { knownUsed: "9.8" },
    });
    expect(f.rows("project_budget_stop")).toEqual([]);
    expect(f.rows("project_budget_resume_audit")).toEqual([
      expect.objectContaining({ cause_seq: f.body.causeSeq, known_used: "9.8", threshold: "19.6" }),
    ]);
    turn(f.engine, f.p.id, { costUsd: 9.8 });
    expect(view(f.engine, f.p.id).stop?.causeSeq).not.toBe(f.body.causeSeq);
    expect((await f.resume()).status).toBe(409);
  } finally {
    await f.engine.close();
  }
});

it("confirms latest unknown usage and unconfirmed runtime evidence before removing the stop", async () => {
  const f = resumeFixture();
  try {
    const first = f.entry("session.preparing");
    f.entry("session.started");
    turn(f.engine, f.p.id, {});
    await f.raise();
    const read = await f.request("GET");
    expect(await read.json()).toMatchObject({
      stop: { preservedSessions: 0, unconfirmedSessions: 2, finishing: false },
    });
    for (const patch of [{ confirmedUnknownCalls: 1 }, { confirmedUnconfirmedSessions: 2 }]) {
      expect((await f.resume(patch)).status).toBe(409);
      expect(f.rows("project_budget_session_hold")).toEqual([]);
      expect(f.rows("project_budget_resume_audit")).toEqual([]);
    }
    expect(
      (await f.resume({ confirmedUnknownCalls: 1, confirmedUnconfirmedSessions: 2 })).status,
    ).toBe(200);
    expect(f.rows("project_budget_session_hold")).toHaveLength(2);
    expect(f.rows("project_budget_session_hold")).toContainEqual(
      expect.objectContaining({ session_id: first.id, state: "requested", generation: null }),
    );
    expect(f.rows("project_budget_resume_audit")).toContainEqual(
      expect.objectContaining({ unknown_calls: 1, unconfirmed_sessions: 2 }),
    );
  } finally {
    await f.engine.close();
  }
});

it.each([
  "INSERT ON project_budget_session_hold",
  "INSERT ON project_budget_resume_audit",
  "DELETE ON project_budget_stop",
])("rolls back a failed %s", async (operation) => {
  const f = resumeFixture();
  try {
    f.entry("session.preparing");
    await f.raise();
    f.db.exec(`CREATE TRIGGER fail_resume BEFORE ${operation} BEGIN SELECT RAISE(IGNORE); END`);
    expect((await f.resume({ confirmedUnconfirmedSessions: 1 })).status).toBe(409);
    expect(f.rows("project_budget_session_hold")).toEqual([]);
    expect(f.rows("project_budget_resume_audit")).toEqual([]);
    expect(f.rows("project_budget_stop")).toHaveLength(1);
  } finally {
    await f.engine.close();
  }
});

it.each(["finishing", "expired", "cancel requested"])(
  "only waits for finishing until cancellation is requested (%s)",
  async (mode) => {
    const f = resumeFixture();
    try {
      vi.spyOn(f.engine, "hasProjectBudgetFinishing").mockReturnValue(true);
      const previous = view(f.engine, f.p.id).config;
      const raised = await f.request("PUT", { config: { ...budget, allowance: 20 }, previous });
      expect(raised.status).toBe(200);
      expect(await raised.json()).toMatchObject({
        stop: { preservedSessions: 0, unconfirmedSessions: 0, finishing: true },
      });
      if (mode === "expired") f.clock.advance(300_001);
      if (mode === "cancel requested")
        f.db
          .prepare(
            "UPDATE project_budget_stop_phase SET phase='cancel_requested', reason='hard_threshold' WHERE project_id=?",
          )
          .run(f.p.id);
      const response = await f.resume();
      expect(response.status).toBe(mode === "cancel requested" ? 200 : 409);
      if (mode !== "cancel requested") {
        expect(await response.json()).toMatchObject({
          reason: "grace_finishing",
          stop: { graceUntil: expect.any(String) },
        });
        expect(f.rows("project_budget_resume_audit")).toEqual([]);
      }
    } finally {
      await f.engine.close();
    }
  },
);

it("resumes in the next cycle and does not stop again at the periodic recheck", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "performance"] });
  const f = resumeFixture();
  try {
    f.clock.advance(86_400_000);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(f.rows("project_budget_stop")).toHaveLength(1);
    expect((await f.resume()).status).toBe(200);
    f.clock.advance(5_000);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(f.rows("project_budget_stop")).toEqual([]);
    turn(f.engine, f.p.id, { costUsd: 9.8 });
    const next = view(f.engine, f.p.id).stop;
    if (!next) throw new Error("Second stop missing.");
    expect(next.causeSeq).not.toBe(f.body.causeSeq);
    await f.raise();
    expect(
      (await f.resume({ causeSeq: next.causeSeq, requestedAt: next.requestedAt })).status,
    ).toBe(200);
    expect(f.rows("project_budget_resume_audit")).toHaveLength(2);
  } finally {
    await f.engine.close();
    vi.useRealTimers();
  }
});

it("logs only a fixed diagnostic for unexpected resume storage failure", async () => {
  const f = resumeFixture();
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    await f.raise();
    expect((await f.resume({ causeSeq: f.body.causeSeq + 1 })).status).toBe(409);
    expect(warn).not.toHaveBeenCalled();
    f.db.exec(
      "CREATE TRIGGER fail_resume_audit BEFORE INSERT ON project_budget_resume_audit BEGIN SELECT RAISE(ABORT, 'untrusted synthetic error'); END",
    );
    const response = await f.resume();
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ reason: "storage_unconfirmed" });
    expect(warn).toHaveBeenCalledExactlyOnceWith("The engine could not resume a project budget.");
    expect(f.rows("project_budget_stop")).toHaveLength(1);
    expect(f.rows("project_budget_resume_audit")).toEqual([]);
  } finally {
    warn.mockRestore();
    await f.engine.close();
  }
});
