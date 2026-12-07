import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { expect, it } from "vitest";
import { createApi } from "../src/api/app.js";
import { ManualClock } from "../src/clock.js";
import { MIGRATIONS, migrate } from "../src/db/migrations.js";
import { Engine } from "../src/engine.js";
import { PROJECT_USAGE_ROW_LIMIT } from "../src/models/usage-limits.js";
import { ProjectBudget } from "../src/settings.js";
import { projectBudgetView } from "../src/workers/project-budget.js";
import {
  counterRandom,
  FakeRepo,
  ok,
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
) {
  return engine.log.appendModelTurn({
    projectId,
    threadId: null,
    actor: { kind, id: engine.system.id },
    trust: "relay",
    payload: fields,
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
    expect(db.pragma("user_version", { simple: true })).toBe(28);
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
      alertPercents: [],
    });
    for (const patch of [
      { maxPercent: 101 },
      { maxPercent: 90, alertPercents: [50, 90] },
      { maxPercent: 90, alertPercents: [92, 20] },
      { allowance: 0 },
      { resetCron: "0 0 31 feb *" },
      { unit: "credits" },
      { mode: "other" },
    ]) {
      expect(() => project(s, { ...budget, ...patch })).toThrow("Invalid project budget settings.");
    }
    expect(
      project(s, { ...budget, maxPercent: 100, alertPercents: [80, 99] }).settings.budget,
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

it("uses the lower bound with missing, invalid, or capped token and cost records separately", async () => {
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
      usage: { knownUsed: "97", unknownCalls: 1, truncated: true },
    });
    turn(engine, p.id, { inputTokens: null, outputTokens: 1 }, "orchestrator");
    expect(view(engine, p.id)).toMatchObject({
      status: "stop_requested",
      stop: { evidence: { knownUsed: "98", unknownCalls: 2, truncated: true } },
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
    for (const role of layers) turn(engine, p.id, { costUsd: 3.3 }, role);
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
      stop: { evidence: { knownUsed: "9.9" } },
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

it("records a stop request without changing Worker dispatch or emitting a public event", async () => {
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
    const { sessionId } = await ok(local, call, "worker_call", {
      issueId: issue.id,
      role: "explore",
      directive: "Inspect fixture.",
      reason: "Synthetic read only.",
    });
    expect(s.workers.started.map((entry) => entry.sessionId)).toContain(sessionId);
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
