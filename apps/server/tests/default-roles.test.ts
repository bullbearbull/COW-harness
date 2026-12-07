import { expect, it, vi } from "vitest";
import { createApi } from "../src/api/app.js";
import { Engine } from "../src/engine.js";
import { registerDefaultWorkerRoles } from "../src/workers/default-roles.js";
import { requireReadOnlyWorker } from "../src/workers/runner-workspace.js";
import { FakeRepo, scriptedModel, testRole } from "./helpers.js";

const HEAD = "a".repeat(40);

it("uses a saved Explore model assignment for a real @explore mention without starting a write session", async () => {
  const initial = scriptedModel([]);
  const assigned = scriptedModel([
    { calls: [{ name: "read_file", input: { path: "README.md" } }] },
    { text: JSON.stringify({ status: "done", summary: "Found README.md:1." }) },
  ]);
  const read = vi.fn(async () => ({ content: "Fixture read-only evidence." }));
  const engine = new Engine({
    databasePath: ":memory:",
    repo: new FakeRepo(),
    models: { initial: { model: initial.model }, chosen: { model: assigned.model } },
    defaults: { coordinator: "initial", orchestrator: "initial" },
    readOnlyWorkers: {
      workspace: () => ({
        prepare: async () => ({ head: HEAD }),
        discardPreparation: async () => {},
        call: read,
        stopAll: async () => ({ stopped: 0 }),
      }),
      requireStart: (writes) => requireReadOnlyWorker(writes, false),
    },
  });
  try {
    const warn = vi.fn();
    registerDefaultWorkerRoles(engine, undefined, warn);
    expect(engine.board.listActors("worker")).toEqual([]);
    expect(warn).toHaveBeenCalledOnce();

    const owner = engine.addPerson({ handle: "owner", displayName: "Fixture Owner" });
    const project = engine.createProject({ key: "APP", name: "Fixture", ownerId: owner.id });
    registerDefaultWorkerRoles(engine, "initial", warn);
    expect(engine.assignments.current(project.id, "explore")).toEqual({
      model: "initial",
      effort: "medium",
    });
    engine.assignments.change(project.id, owner.id, {
      scope: "one",
      target: "explore",
      model: "chosen",
    });
    const api = createApi(engine, { tokens: [{ token: "api-fixture", personId: owner.id }] });
    const headers = { authorization: "Bearer api-fixture", "content-type": "application/json" };
    const response = await api.request(`/api/projects/${project.id}/issues`, {
      method: "POST",
      headers,
      body: JSON.stringify({ title: "Read fixture", description: "@explore read the README." }),
    });
    expect(response.status).toBe(201);
    const row = engine.board.listIssues(project.id)[0];
    if (row === undefined) throw new Error("No fixture issue.");
    await expect.poll(() => engine.board.listSessions(row.id)[0]?.state).toBe("complete");
    expect(engine.board.listSessions(row.id)).toMatchObject([
      { roleId: "explore", model: "chosen", writes: false, branch: null },
    ]);
    expect(initial.prompts).toHaveLength(0);
    expect(read).toHaveBeenCalledOnce();
    expect(assigned.prompts.at(-1)).toContain("Fixture read-only evidence.");
  } finally {
    await engine.close();
  }
});

it("seeds the new model reply limits only for missing default roles", async () => {
  const model = scriptedModel([]).model;
  const boot = () =>
    new Engine({
      databasePath: ":memory:",
      repo: new FakeRepo(),
      models: { initial: { model } },
      defaults: { coordinator: "initial", orchestrator: "initial" },
    });
  const fresh = boot();
  const existing = boot();
  try {
    const warn = vi.fn();
    registerDefaultWorkerRoles(fresh, "initial", warn, true);
    expect(fresh.board.getWorkerByRole("worker")?.workerSpec?.limits).toEqual({
      maxRunMinutes: 30,
      maxSteps: 200,
      maxConcurrent: 2,
    });
    expect(fresh.board.getWorkerByRole("explore")?.workerSpec?.limits).toEqual({
      maxRunMinutes: 20,
      maxSteps: 100,
      maxConcurrent: 2,
    });
    const previous = testRole("worker", {
      limits: { maxRunMinutes: 30, maxSteps: 80, maxConcurrent: 2 },
    });
    const saved = existing.addWorker(previous);
    registerDefaultWorkerRoles(existing, "initial", warn, true);
    expect(existing.board.getWorkerByRole("worker")).toMatchObject({
      id: saved.id,
      workerSpec: previous,
    });
    expect(existing.board.getWorkerByRole("explore")).toMatchObject({
      workerSpec: { limits: { maxSteps: 100 } },
    });
    expect(warn).not.toHaveBeenCalled();
  } finally {
    await fresh.close();
    await existing.close();
  }
});
