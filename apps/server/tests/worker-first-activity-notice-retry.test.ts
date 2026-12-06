import { MockLanguageModelV4 } from "ai/test";
import { afterEach, expect, it, vi } from "vitest";
import { BuiltinWorkers } from "../src/engine.js";
import { recordWorkerWatchdog } from "../src/workers/watchdog.js";
import { scriptedModel, setup, testRole } from "./helpers.js";

const noticeType = "session.unresponsive";
const firstActivityMs = 10_000;
const retryMs = 1_000;
const cleanup: (() => Promise<void>)[] = [];

afterEach(async () => {
  try {
    for (const close of cleanup.splice(0)) await close();
  } finally {
    vi.useRealTimers();
    vi.restoreAllMocks();
  }
});

async function fixture(failures: number, ask = false) {
  vi.useFakeTimers();
  let release = () => {};
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  const answer = scriptedModel([
    {
      text: JSON.stringify(
        ask
          ? { status: "needs_input", summary: "Fixture question.", questions: ["Continue?"] }
          : { status: "done", summary: "Checked the fixture." },
      ),
    },
  ]).model;
  const generate = vi.fn(async (options: Parameters<typeof answer.doGenerate>[0]) => {
    await blocked;
    return answer.doGenerate(options);
  });
  const model = new MockLanguageModelV4({ doGenerate: generate });
  const { engine, clock, ownerId, projectId } = setup({
    models: {
      coordinator: { model: answer },
      orchestrator: { model: answer },
      "test-model": { model },
    },
  });
  const { board, log } = engine;
  const worker = engine.addWorker(testRole("explore"));
  const meta = {
    projectId,
    actor: { kind: "human", id: ownerId } as const,
    threadId: null,
    trust: "principal" as const,
  };
  const issue = board.createIssue(
    {
      projectId,
      threadId: null,
      title: "Inspect fixture",
      description: "",
      statusId: "in_progress",
    },
    meta,
  );
  const row = board.createSession(
    {
      issueId: issue.id,
      workerId: worker.id,
      roleId: "explore",
      model: "test-model",
      effort: "medium",
      trigger: "worker_call",
      directiveCommentId: null,
      writes: false,
      branch: null,
      state: "pending",
    },
    meta,
  );
  const workers = new BuiltinWorkers({
    board,
    log,
    ids: engine.ids,
    clock,
    connector: engine.connector,
    workspace: {
      prepare: async () => ({ head: "a".repeat(40) }),
      discardPreparation: async () => {},
      call: vi.fn(),
      stopAll: async () => ({ stopped: 0 }),
    },
    limits: { firstActivityMs },
  });
  cleanup.push(async () => {
    release();
    await workers.shutdown();
    await engine.close();
  });

  let attempts = 0;
  const append = log.append.bind(log);
  vi.spyOn(log, "append").mockImplementation((event) => {
    if (event.type === noticeType && ++attempts <= failures)
      throw new Error("Private fixture persistence error.");
    return append(event);
  });
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  const schedule = vi.spyOn(globalThis, "setTimeout");
  const clear = vi.spyOn(globalThis, "clearTimeout");
  const retryHandle = () => {
    const at = schedule.mock.calls.findLastIndex(([, ms]) => ms === retryMs);
    expect(at).toBeGreaterThanOrEqual(0);
    return schedule.mock.results[at]?.value;
  };
  const advance = async (ms: number) => {
    clock.advance(ms);
    await vi.advanceTimersByTimeAsync(ms);
  };
  await workers.start({
    sessionId: row.id,
    issueId: issue.id,
    workerId: worker.id,
    role: "explore",
    model: "test-model",
    effort: "medium",
    directive: "Inspect the fixture.",
    branch: null,
    baseRef: "main",
  });
  await advance(0);
  expect(generate).toHaveBeenCalledTimes(1);
  return {
    advance,
    attempts: () => attempts,
    notices: () => log.list({ projectId, types: [noticeType] }).map(({ line }) => line.payload),
    state: () => board.getSession(row.id)?.state,
    cancel: () => workers.cancel(row.id, "Synthetic cancellation."),
    writeNotice: () => recordWorkerWatchdog(log, row, issue, noticeType),
    release,
    generate,
    errors,
    clear,
    retryHandle,
    row,
    issue,
  };
}

it("retries one failed insert, producing one unchanged notice without rerunning the model", async () => {
  const f = await fixture(1);
  await f.advance(firstActivityMs);
  expect(f.attempts()).toBe(1);
  expect(f.notices()).toEqual([]);
  await f.advance(retryMs - 1);
  expect(f.attempts()).toBe(1);
  await f.advance(1);
  expect(f.attempts()).toBe(2);
  expect(f.notices()).toEqual([
    { sessionId: f.row.id, issueId: f.issue.id, reason: "first_activity_timeout" },
  ]);
  await f.advance(retryMs * 4);
  expect(f.attempts()).toBe(2);
  expect(f.generate).toHaveBeenCalledTimes(1);
  expect(f.state()).toBe("pending");
});

it("clears a pending retry on first activity even if the session remains open", async () => {
  const f = await fixture(1, true);
  await f.advance(firstActivityMs);
  const timer = f.retryHandle();
  f.release();
  await f.advance(0);
  expect(f.clear).toHaveBeenCalledWith(timer);
  expect(f.state()).toBe("awaitingInput");
  await f.advance(retryMs);
  expect(f.attempts()).toBe(1);
  expect(f.notices()).toEqual([]);
  expect(f.generate).toHaveBeenCalledTimes(1);
});

it("clears a pending retry on cancellation before the model settles", async () => {
  const f = await fixture(1);
  await f.advance(firstActivityMs);
  const timer = f.retryHandle();
  const closed = f.cancel();
  expect(f.clear).toHaveBeenCalledWith(timer);
  await closed;
  expect(f.state()).toBe("canceled");
  await f.advance(retryMs);
  expect(f.attempts()).toBe(1);
  expect(f.notices()).toEqual([]);
  expect(f.generate).toHaveBeenCalledTimes(1);
});

it("clears a pending retry when the same notice commits elsewhere", async () => {
  const f = await fixture(1);
  await f.advance(firstActivityMs);
  const timer = f.retryHandle();
  f.writeNotice();
  expect(f.clear).toHaveBeenCalledWith(timer);
  await f.advance(retryMs * 4);
  expect(f.attempts()).toBe(2);
  expect(f.notices()).toHaveLength(1);
  expect(f.generate).toHaveBeenCalledTimes(1);
});

it("stops after three failed retries and logs a fixed message without the underlying error", async () => {
  const f = await fixture(Infinity);
  await f.advance(firstActivityMs);
  await f.advance(retryMs * 3);
  expect(f.attempts()).toBe(4);
  expect(f.errors.mock.calls).toEqual([
    ["Could not record that a Worker is unresponsive."],
    ["Could not record that a Worker is unresponsive after retrying."],
  ]);
  await f.advance(retryMs * 20);
  expect(f.attempts()).toBe(4);
  expect(f.notices()).toEqual([]);
  expect(f.generate).toHaveBeenCalledTimes(1);
  expect(f.state()).toBe("pending");
});
