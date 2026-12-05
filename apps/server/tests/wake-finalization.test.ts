import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  Engine,
  type EngineOptions,
  type FinalizationGit,
  type FinalizationWorkspace,
} from "../src/engine.js";
import {
  counterRandom,
  FakeRepo,
  FakeWorkers,
  ok,
  openThread,
  scriptedModel,
  setup,
} from "./helpers.js";

const scratch: string[] = [];
const databases: Engine[] = [];

afterEach(async () => {
  for (const engine of databases.splice(0).reverse()) await engine.close();
  for (const path of scratch.splice(0)) await rm(path, { recursive: true, force: true });
});

function fakeWorkspace() {
  const unavailable = async (): Promise<never> => {
    throw new Error("Unexpected fixture workspace operation.");
  };
  return {
    prepare: vi.fn(unavailable),
    discardPreparation: vi.fn(unavailable),
    call: vi.fn(unavailable),
    stopAll: vi.fn(async () => ({ stopped: 0 })),
    inspect: vi.fn<FinalizationWorkspace["inspect"]>(async () => null),
    running: vi.fn(async () => 0),
    discard: vi.fn(unavailable),
    bundle: vi.fn(unavailable),
    restore: vi.fn(unavailable),
  } satisfies FinalizationWorkspace;
}

function fakeGit(): FinalizationGit {
  const unavailable = async (): Promise<never> => {
    throw new Error("Unexpected fixture Git operation.");
  };
  return {
    inspect: unavailable,
    retained: unavailable,
    seed: unavailable,
    drop: unavailable,
    isAncestor: unavailable,
    retainCheckpoint: unavailable,
  };
}

async function fixture(phase: "preparing" | "prepared") {
  const dir = await mkdtemp(join(tmpdir(), "cow-wake-finalization-"));
  scratch.push(dir);
  const model = scriptedModel([]).model;
  const options: EngineOptions = {
    databasePath: join(dir, "cow.sqlite"),
    models: { coordinator: { model }, orchestrator: { model }, "test-model": { model } },
    defaults: { coordinator: "coordinator", orchestrator: "orchestrator" },
    random: counterRandom(),
    workers: new FakeWorkers(),
    repo: new FakeRepo(),
  };
  const seed = setup(options);
  databases.push(seed.engine);
  const { call } = await openThread(seed);
  const issue = await ok(seed, call, "issue_save", { title: "Recovery fixture" });
  const input = {
    issueId: issue.id,
    role: "worker",
    branchSlug: "wake-fixture",
    directive: "Read the recovery fixture.",
    reason: "Requested.",
  };
  const result = await ok(seed, call, "worker_call", input);
  const sessionId = String(result.sessionId);
  const events = {
    projectId: seed.projectId,
    threadId: call.threadId,
    actor: { kind: "worker" as const, id: seed.workerId },
    trust: "relay" as const,
  };
  seed.engine.log.append({
    ...events,
    type: "session.started",
    payload: { sessionId, phase: "before_prepare", unpushedRefs: [] },
  });
  seed.engine.log.append({ ...events, type: "session.preparing", payload: { sessionId } });
  if (phase === "prepared") {
    seed.engine.log.append({ ...events, type: "session.prepared", payload: { sessionId } });
  }
  await seed.engine.close();

  const start = (workspace?: FinalizationWorkspace) => {
    const workers = new FakeWorkers();
    const engine = new Engine({
      ...options,
      workers,
      ...(workspace === undefined ? {} : { finalization: { workspace, git: fakeGit() } }),
    });
    databases.push(engine);
    return { ...seed, engine, workers };
  };
  return { start, input, call, sessionId };
}

describe("Worker workspace recovery at the Engine lease boundary", () => {
  it.each(["absent", "present", "process", "unknown"] as const)(
    "releases preparing sessions only from authenticated runner evidence: %s",
    async (status) => {
      const { start, input, call, sessionId } = await fixture("preparing");
      const workspace = fakeWorkspace();
      if (status === "present")
        workspace.inspect.mockResolvedValue({
          branch: "cow/wake-fixture",
          head: "a".repeat(40),
          dirtyPaths: [],
        });
      if (status === "process") workspace.running.mockResolvedValue(1);
      if (status === "unknown")
        workspace.inspect.mockRejectedValue(new Error("Fixture runner unavailable."));
      const next = start(workspace);
      await next.engine.idle();
      const { engine } = next;
      expect(workspace.inspect).toHaveBeenCalledExactlyOnceWith(sessionId);
      expect(workspace.discardPreparation).not.toHaveBeenCalled();
      if (status === "absent") {
        expect(workspace.running).toHaveBeenCalledExactlyOnceWith(sessionId);
        expect(engine.board.getSession(sessionId)).toMatchObject({
          finalizedAt: expect.any(String),
          state: "error",
        });
        expect(
          engine.log.list({ types: ["session.prepare_discarded"] })[0]?.line.payload,
        ).toMatchObject({ sessionId, recovered: true });
        const nextCall = await ok(next, call, "worker_call", input);
        expect(nextCall.sessionId).not.toBe(sessionId);
      } else {
        expect(engine.board.getSession(sessionId)?.finalizedAt).toBeNull();
        expect(engine.log.list({ types: ["session.prepare_discarded"] })).toHaveLength(0);
        expect(
          engine.log.list({ types: ["session.finalize_failed"] })[0]?.line.payload,
        ).toMatchObject({
          sessionId,
          error: expect.stringContaining("remains locked after restart"),
        });
      }
    },
  );

  it("fences new workspace calls after lease release even when a sent operation returns late", async () => {
    const { start, sessionId } = await fixture("prepared");
    const workspace = fakeWorkspace();
    let entered!: () => void;
    const ready = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let release!: () => void;
    const waiting = new Promise<void>((resolve) => {
      release = resolve;
    });
    workspace.stopAll.mockImplementation(async () => {
      entered();
      await waiting;
      return { stopped: 0 };
    });
    const old = start(workspace);
    await ready;
    try {
      expect(workspace.stopAll).toHaveBeenCalledExactlyOnceWith(sessionId);
      await old.engine.close();
      const replacement = start();
      expect(replacement.engine.database.sqlite.open).toBe(true);
      release();
      await old.engine.idle();
      expect(workspace.running).not.toHaveBeenCalled();
      expect(workspace.inspect).not.toHaveBeenCalled();
      expect(workspace.stopAll).toHaveBeenCalledOnce();
    } finally {
      release();
    }
  });
});
