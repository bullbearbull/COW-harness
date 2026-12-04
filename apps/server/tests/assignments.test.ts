import { describe, expect, it } from "vitest";
import { ok, openThread, scriptedModel, setup, testRole } from "./helpers.js";

function assigned() {
  const a = scriptedModel([], "provider-first");
  const b = scriptedModel([], "provider-second");
  const s = setup({
    models: {
      a: { model: a.model },
      b: { model: b.model, effort: true },
      "test-model": { model: a.model },
    },
    defaults: { coordinator: "a", orchestrator: "a" },
  });
  return { ...s, a, b };
}

describe("model assignments", () => {
  it("uses defaults and records only a real change with its requesting person", () => {
    const { engine, projectId, ownerId } = assigned();
    expect(engine.assignments.list(projectId)).toEqual([
      {
        target: "coordinator",
        model: "a",
        effort: null,
        registered: true,
        effortSupported: false,
        changedBy: null,
        changedAt: null,
      },
      {
        target: "orchestrator",
        model: "a",
        effort: null,
        registered: true,
        effortSupported: false,
        changedBy: null,
        changedAt: null,
      },
      {
        target: "worker",
        model: "test-model",
        effort: "medium",
        registered: true,
        effortSupported: false,
        changedBy: null,
        changedAt: null,
      },
    ]);
    const change = { scope: "one", target: "coordinator", model: "b" } as const;
    const changes = [
      {
        target: "coordinator",
        from: { model: "a", effort: null },
        to: { model: "b", effort: null },
      },
    ];
    expect(engine.changeModelAssignments(projectId, ownerId, change)).toEqual({
      applied: true,
      changes,
    });
    expect(engine.assignments.current(projectId, "coordinator")).toEqual({
      model: "b",
      effort: null,
    });
    expect(engine.changeModelAssignments(projectId, ownerId, change)).toEqual({
      applied: true,
      changes: [],
    });
    const events = engine.log.list({ types: ["model.assignment"] });
    expect(events).toHaveLength(1);
    expect(events[0]?.line).toMatchObject({
      thread: null,
      actor: { kind: "human", id: ownerId },
      trust: "principal",
      payload: { change, changes },
    });
    engine.close();
  });

  it("removes Coordinator effort from group and whole-project changes and validates atomically", () => {
    const { engine, projectId, ownerId } = assigned();
    engine.addWorker(testRole("explore"));
    const middle = engine.createModelGroup(projectId, ownerId, {
      name: "Build",
      targets: ["coordinator", "worker"],
    });
    expect(
      engine.changeModelAssignments(projectId, ownerId, {
        scope: "group",
        groupId: middle.id,
        model: "b",
        effort: "high",
      }).changes,
    ).toHaveLength(2);
    expect(engine.assignments.current(projectId, "coordinator")).toEqual({
      model: "b",
      effort: null,
    });
    engine.changeModelAssignments(projectId, ownerId, { scope: "all", model: "b", effort: "low" });
    expect(engine.assignments.current(projectId, "coordinator")?.effort).toBeNull();
    expect(engine.assignments.current(projectId, "orchestrator")?.effort).toBe("low");
    const before = engine.assignments.list(projectId);
    expect(() =>
      engine.changeModelAssignments(projectId, ownerId, {
        scope: "all",
        model: "a",
        effort: "max",
      }),
    ).toThrow(
      expect.objectContaining({
        error: {
          code: "invalid_input",
          message: "Role worker does not allow effort max. Role explore does not allow effort max.",
          retryable: false,
        },
      }),
    );
    expect(() =>
      engine.changeModelAssignments(projectId, ownerId, {
        scope: "one",
        target: "coordinator",
        model: "missing",
      }),
    ).toThrow(
      expect.objectContaining({ error: expect.objectContaining({ code: "invalid_input" }) }),
    );
    expect(engine.assignments.list(projectId)).toEqual(before);
    expect(engine.log.list({ types: ["model.assignment"] })).toHaveLength(2);
    engine.close();
  });

  it("previews and confirms the exact set of targets without mutating on a mismatch", () => {
    const { engine, projectId, ownerId } = assigned();
    const change = { scope: "model", from: "a", to: "b" } as const;
    const preview = engine.changeModelAssignments(projectId, ownerId, change);
    expect(preview.applied).toBe(false);
    expect(preview.changes.map(({ target }) => target)).toEqual(["coordinator", "orchestrator"]);
    expect(engine.assignments.list(projectId).every(({ changedAt }) => changedAt === null)).toBe(
      true,
    );
    expect(engine.log.list({ types: ["model.assignment"] })).toEqual([]);
    expect(() =>
      engine.changeModelAssignments(projectId, ownerId, change, ["coordinator"]),
    ).toThrow(expect.objectContaining({ error: expect.objectContaining({ code: "conflict" }) }));
    expect(engine.assignments.list(projectId).every(({ changedAt }) => changedAt === null)).toBe(
      true,
    );
    expect(
      engine.changeModelAssignments(projectId, ownerId, change, ["orchestrator", "coordinator"]),
    ).toEqual({ applied: true, changes: preview.changes });
    engine.close();
  });

  it("keeps the built-in group and lets a member manage only their own groups", () => {
    const { engine, projectId, ownerId } = assigned();
    expect(engine.assignments.groups(projectId)).toEqual([
      { id: "workers", name: "All Workers", targets: ["worker"], builtIn: true },
    ]);
    const saved = engine.createModelGroup(projectId, ownerId, {
      name: "Later",
      targets: ["worker", "worker", "search"],
    });
    expect(saved).toMatchObject({ builtIn: false, targets: ["worker", "search"] });
    const other = engine.createProject({ ownerId, key: "OTHER", name: "Other" });
    expect(() =>
      engine.updateModelGroup(other.id, ownerId, saved.id, { name: "Wrong", targets: ["worker"] }),
    ).toThrow(expect.objectContaining({ error: expect.objectContaining({ code: "not_found" }) }));
    expect(
      engine.updateModelGroup(projectId, ownerId, saved.id, {
        name: "Search",
        targets: ["search"],
      }),
    ).toMatchObject({ name: "Search", targets: ["search"] });
    expect(() =>
      engine.updateModelGroup(projectId, ownerId, "workers", {
        name: "Wrong",
        targets: ["worker"],
      }),
    ).toThrow(expect.objectContaining({ error: expect.objectContaining({ code: "forbidden" }) }));
    engine.deleteModelGroup(projectId, ownerId, saved.id);
    expect(engine.assignments.groups(projectId)).toHaveLength(1);
    engine.close();
  });
});

describe("assignment timing", () => {
  it("uses the new Coordinator model starting with its next turn", async () => {
    const { engine, projectId, ownerId } = assigned();
    engine.postChat(projectId, ownerId, "First.");
    await engine.idle();
    engine.changeModelAssignments(projectId, ownerId, {
      scope: "one",
      target: "coordinator",
      model: "b",
    });
    engine.postChat(projectId, ownerId, "Second.");
    await engine.idle();
    expect(
      engine.log.list({ types: ["model.turn"] }).map(({ line }) => line.payload.modelName),
    ).toEqual(["a", "b"]);
    engine.close();
  });

  it("passes the Orchestrator's new effort to the new model at the next turn", async () => {
    const s = assigned();
    const { thread } = await openThread(s);
    const { engine, projectId, ownerId, b } = s;
    engine.changeModelAssignments(projectId, ownerId, {
      scope: "one",
      target: "orchestrator",
      model: "b",
      effort: "high",
    });
    engine.postThreadMessage(thread.id, ownerId, "Use the new assignment.");
    await engine.idle();
    expect(b.model.doGenerateCalls[0]?.reasoning).toBe("high");
    engine.close();
  });

  it("keeps the model and effort of an open Worker session and applies assignment to a new session", async () => {
    const s = assigned();
    const { engine, projectId, ownerId, workers } = s;
    const { call } = await openThread(s);
    const first = await ok(s, call, "issue_save", { title: "First issue" });
    const second = await ok(s, call, "issue_save", { title: "Second issue" });
    const firstCall = await ok(s, call, "worker_call", {
      issueId: first.id,
      role: "worker",
      directive: "Fix this.",
      reason: "Code change.",
    });
    engine.changeModelAssignments(projectId, ownerId, {
      scope: "one",
      target: "worker",
      model: "b",
      effort: "high",
    });
    const prompt = await ok(s, call, "worker_call", {
      issueId: first.id,
      role: "worker",
      directive: "Add a test.",
      reason: "Continue.",
    });
    expect(prompt).toEqual({ kind: "prompt", sessionId: firstCall.sessionId });
    expect(workers.prompted).toEqual([{ sessionId: firstCall.sessionId, text: "Add a test." }]);
    expect(engine.board.getSession(firstCall.sessionId as string)).toMatchObject({
      model: "test-model",
      effort: "medium",
    });
    const nextCall = await ok(s, call, "worker_call", {
      issueId: second.id,
      role: "worker",
      directive: "Start the other issue.",
      reason: "Code change.",
    });
    expect(engine.board.getSession(nextCall.sessionId as string)).toMatchObject({
      model: "b",
      effort: "high",
    });
    expect(engine.log.list({ types: ["session.created"] }).map(({ line }) => line.payload)).toEqual(
      [
        expect.objectContaining({
          sessionId: firstCall.sessionId,
          model: "test-model",
          effort: "medium",
        }),
        expect.objectContaining({ sessionId: nextCall.sessionId, model: "b", effort: "high" }),
      ],
    );
    await engine.idle();
    engine.close();
  });
});
