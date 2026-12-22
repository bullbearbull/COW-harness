import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { createApi } from "../src/api/app.js";
import { Engine } from "../src/engine.js";
import { FakeRepo, scriptedModel, setup } from "./helpers.js";

const daily = { unit: "usd", allowance: 100, resetCron: "0 0 * * *" };
const policy = { ...daily, maxPercent: 98, mode: "soft", graceMinutes: 5, alertPercents: [] };

function requestBudget(engine: Engine, projectId: string, owner: string, other: string) {
  const api = createApi(engine, {
    tokens: [
      { token: "fixture-owner", personId: owner },
      { token: "fixture-other", personId: other },
    ],
  });
  return (previous: unknown, config: unknown, token = "fixture-owner") =>
    api.request(`/api/projects/${projectId}/budget`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ previous, config }),
    });
}

function modelTurn(engine: Engine, projectId: string, costUsd: number) {
  engine.log.appendModelTurn({
    projectId,
    threadId: null,
    actor: { kind: "coordinator", id: engine.system.id },
    trust: "relay",
    payload: { costUsd },
  });
}

it("sets and raises a budget as owner only; rejects stale writes and preserves other settings", async () => {
  const s = setup();
  try {
    const other = s.engine.addPerson({ handle: "other-budget", displayName: "Other" });
    const { id } = s.engine.createProject({
      ownerId: s.ownerId,
      key: "NEW",
      name: "New",
      settings: { repo: "example/repository", extra: { keep: true } },
    });
    const put = requestBudget(s.engine, id, s.ownerId, other.id);
    expect((await put(null, daily, "absent-token")).status).toBe(401);
    expect((await put(null, daily, "fixture-other")).status).toBe(403);
    expect(s.engine.board.getProject(id)?.settings.budget).toBeUndefined();
    const first = await put(null, daily);
    expect(first.status).toBe(200);
    expect(first.headers.get("cache-control")).toBe("no-store");
    expect(await first.json()).toMatchObject({ config: policy, status: "tracking" });
    const raised = { ...policy, allowance: 200 };
    const stale = await put(null, raised);
    expect(stale.status).toBe(409);
    expect(stale.headers.get("cache-control")).toBe("no-store");
    expect(s.engine.board.getProject(id)?.settings.budget).toEqual(policy);
    expect((await put(policy, raised)).status).toBe(200);
    expect((await put(policy, { ...raised, allowance: 300 })).status).toBe(409);
    expect(s.engine.board.getProject(id)?.settings).toEqual({
      repo: "example/repository",
      extra: { keep: true },
      budget: raised,
    });
    modelTurn(s.engine, id, 99);
    expect(s.engine.board.workerBudgetBlock(id)).toBeUndefined();
    modelTurn(s.engine, id, 97);
    expect(s.engine.board.workerBudgetBlock(id)).toBe("budget_stop_requested");
  } finally {
    await s.engine.close();
  }
});

it.each([{ resetCron: "not cron" }, { allowance: -1 }, { maxPercent: 100 }, { allowance: 0 }])(
  "rejects invalid config %j",
  async (patch) => {
    const s = setup();
    try {
      const put = requestBudget(s.engine, s.projectId, s.ownerId, "not-owner");
      const response = await put(null, { ...daily, ...patch });
      expect(response.status).toBe(400);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(s.engine.board.getProject(s.projectId)?.settings.budget).toBeUndefined();
    } finally {
      await s.engine.close();
    }
  },
);

it("rejects equality/above threshold without writing and accepts strictly below it", async () => {
  const s = setup();
  try {
    const put = requestBudget(s.engine, s.projectId, s.ownerId, "not-owner");
    modelTurn(s.engine, s.projectId, 97.99);
    modelTurn(s.engine, s.projectId, 0.01);
    for (const allowance of [100, 99]) {
      const response = await put(null, { ...daily, allowance });
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({
        usage: { knownUsed: "98", thresholdPercent: 98, thresholdReached: true },
      });
      expect(s.engine.board.getProject(s.projectId)?.settings.budget).toBeUndefined();
      expect(s.engine.board.workerBudgetBlock(s.projectId)).toBeUndefined();
    }
    expect((await put(null, { ...daily, allowance: 100.01 })).status).toBe(200);
  } finally {
    await s.engine.close();
  }
});

it("raises the allowance without touching either stop row, remains blocked after restart", async () => {
  const root = mkdtempSync(join(tmpdir(), "project-budget-write-"));
  const databasePath = join(root, "engine.db");
  const s = setup({ databasePath });
  let engine = s.engine;
  try {
    const put = requestBudget(engine, s.projectId, s.ownerId, "not-owner");
    expect((await put(null, daily)).status).toBe(200);
    modelTurn(engine, s.projectId, 98);
    const stop = () => engine.database.sqlite.prepare("SELECT * FROM project_budget_stop").all();
    const phase = () =>
      engine.database.sqlite.prepare("SELECT * FROM project_budget_stop_phase").all();
    const saved = [stop(), phase()];
    expect(saved.every((rows) => rows.length === 1)).toBe(true);
    const raised = { ...policy, allowance: 200 };
    const result = await put(policy, raised);
    expect(result.status).toBe(200);
    expect(await result.json()).toMatchObject({ status: "stop_requested", config: raised });
    expect([stop(), phase()]).toEqual(saved);
    expect(engine.board.workerBudgetBlock(s.projectId)).toBe("budget_stop_requested");
    await engine.close();
    const quiet = scriptedModel([]).model;
    engine = new Engine({
      databasePath,
      clock: s.clock,
      repo: new FakeRepo(),
      models: { coordinator: { model: quiet }, orchestrator: { model: quiet } },
      defaults: { coordinator: "coordinator", orchestrator: "orchestrator" },
    });
    expect(engine.board.getProject(s.projectId)?.settings.budget).toEqual(raised);
    expect([stop(), phase()]).toEqual(saved);
    expect(engine.board.workerBudgetBlock(s.projectId)).toBe("budget_stop_requested");
  } finally {
    await engine.close();
    rmSync(root, { recursive: true, force: true });
  }
});
