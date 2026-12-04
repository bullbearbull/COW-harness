import { AliasTable } from "@cow-harness/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { coordinatorInput, orchestratorInput } from "../src/agents/context.js";
import { Scheduler } from "../src/agents/scheduler.js";
import { openThread, setup } from "./helpers.js";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("move input", () => {
  it("shows the Coordinator only the chat before the triggering message", async () => {
    const s = setup();
    const first = s.engine.postChat(s.projectId, s.ownerId, "Please fix the export button.");
    const later = s.engine.postChat(s.projectId, s.ownerId, "Correction: the import button.");
    await s.engine.idle();
    const trigger = s.engine.log.get(first.id);
    if (trigger === undefined) throw new Error("no trigger");

    const input = coordinatorInput(
      { log: s.engine.log, board: s.engine.board, assignments: s.engine.assignments },
      s.projectId,
      trigger,
      new AliasTable(),
    );
    expect(input.prompt).not.toContain("Correction");
    expect(input.prompt.split("New event:")[1]).toContain("Please fix the export button.");
    expect(input.refs.events).not.toContain(later.id);
  });

  it("shows the Orchestrator only the thread messages before the trigger", async () => {
    const s = setup();
    const { thread } = await openThread(s);
    const first = s.engine.postThreadMessage(thread.id, s.ownerId, "Use the new dialog.");
    const later = s.engine.postThreadMessage(thread.id, s.ownerId, "Correction: keep the old one.");
    await s.engine.idle();
    const trigger = s.engine.log.get(first.id);
    if (trigger === undefined) throw new Error("no trigger");

    const input = orchestratorInput(
      { log: s.engine.log, board: s.engine.board, assignments: s.engine.assignments },
      thread,
      thread.orchestratorId,
      trigger,
      new AliasTable(),
    );
    expect(input.prompt).not.toContain("Correction");
    expect(input.prompt.split("New event:")[1]).toContain("Use the new dialog.");
    expect(input.refs.events).not.toContain(later.id);
  });
});

describe("Scheduler", () => {
  it("logs a failed move without the secret its error carried", async () => {
    const key = `sk-ant-${"a1B2c3D4".repeat(4)}`;
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const scheduler = new Scheduler(async () => {
      throw new Error(`invalid x-api-key ${key}`);
    });
    scheduler.enqueue("agent", "trigger");
    await scheduler.idle();

    expect(logged).toHaveBeenCalledTimes(1);
    const written = JSON.stringify(logged.mock.calls);
    expect(written).not.toContain(key);
    expect(written).toContain("<SECRET>");
  });
});
