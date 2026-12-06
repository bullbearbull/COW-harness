import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:net";
import process from "node:process";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, expect, it, vi } from "vitest";
import { Board } from "../src/board.js";
import type { Engine } from "../src/engine.js";
import { FakeWorkers, setup } from "./helpers.js";

const engines: Engine[] = [];
afterEach(async () => {
  try {
    for (const engine of engines.splice(0)) await engine.close();
  } finally {
    vi.restoreAllMocks();
    vi.useRealTimers();
  }
});

class ReadinessGateway extends FakeWorkers {
  constructor(public ready: boolean) {
    super();
  }

  isReady() {
    return this.ready;
  }
}

function bootWithPendingScan(workers: ReadinessGateway) {
  // Only the startup presence check sees an inherited row. Recovery itself
  // runs normally against the isolated board, including any injected failure.
  const boot = vi.spyOn(Board.prototype, "boardDispatchesToRecover").mockReturnValueOnce([
    {
      id: "fixture-dispatch",
      postId: "fixture-post",
      postEventId: "fixture-event",
      sessionId: "fixture-session",
      roleId: "worker",
      mentionId: null,
      source: "mention",
      recipe: { kind: "prompt", attemptId: "fixture-attempt" },
      phase: "reserved",
      sendingBootId: null,
      outcome: null,
    },
  ]);
  try {
    return setup({ workers }).engine;
  } finally {
    boot.mockRestore();
  }
}

it("reports paused before runner readiness, and closed after shutting down", async () => {
  const workers = new ReadinessGateway(false);
  const { engine } = setup({ workers, pauseWorkerDispatch: true });
  engines.push(engine);
  await engine.recoverBoardDispatches();
  expect(engine.workerDispatchState).toBe("paused");
  const closing = engine.close();
  expect(engine.workerDispatchState).toBe("closed");
  await closing;
  expect(engine.workerDispatchState).toBe("closed");
});

it("waits for the runner before reporting recovery, then becomes ready when scanning finishes", async () => {
  const workers = new ReadinessGateway(false);
  const engine = bootWithPendingScan(workers);
  engines.push(engine);
  expect(engine.workerDispatchState).toBe("waiting_runner");
  await engine.recoverBoardDispatches();
  expect(engine.workerDispatchState).toBe("waiting_runner");
  workers.ready = true;
  const recovery = engine.recoverBoardDispatches();
  expect(engine.workerDispatchState).toBe("recovering");
  await recovery;
  expect(engine.workerDispatchState).toBe("ready");
  expect(workers.started).toEqual([]);
});

it("reports recovering during retry backoff and ready after the original timer retries", async () => {
  vi.useFakeTimers();
  const workers = new ReadinessGateway(true);
  const engine = bootWithPendingScan(workers);
  engines.push(engine);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  const scan = vi.spyOn(engine.board, "boardDispatchesToRecover").mockImplementationOnce(() => {
    throw new Error("Synthetic scan failure with private details.");
  });
  await engine.recoverBoardDispatches();
  expect(scan).toHaveBeenCalledTimes(1);
  expect(engine.workerDispatchState).toBe("recovering");

  await vi.advanceTimersByTimeAsync(99);
  expect(scan).toHaveBeenCalledTimes(1);
  expect(engine.workerDispatchState).toBe("recovering");

  await vi.advanceTimersByTimeAsync(1);
  expect(scan.mock.calls.length).toBeGreaterThan(1);
  expect(engine.workerDispatchState).toBe("ready");
  expect(workers.started).toEqual([]);
});

async function availablePort() {
  const listener = createServer().listen(0, "127.0.0.1");
  await once(listener, "listening");
  const address = listener.address();
  listener.close();
  await once(listener, "close");
  if (!address || typeof address === "string") throw new Error("Missing fixture port.");
  return address.port;
}

it("serves only the dispatch enum beside the existing anonymous health fields on startup", async () => {
  const port = await availablePort();
  const child = spawn(process.execPath, ["--import", "tsx", "src/main.ts"], {
    cwd: new URL("../", import.meta.url),
    stdio: "ignore",
    env: {
      PATH: process.env.PATH ?? "",
      COW_DATABASE: ":memory:",
      COW_HOST: "127.0.0.1",
      COW_PORT: String(port),
      COW_OWNER_TOKEN: "synthetic-health-fixture-owner-token",
      COW_MODELS: JSON.stringify({
        fixture: { adapter: "anthropic", modelId: "fixture", apiKeyEnv: "UNSET_FIXTURE_KEY" },
      }),
      COW_COORDINATOR_MODEL: "fixture",
    },
  });
  const ended = once(child, "close");
  try {
    let response: Response | undefined;
    for (let attempt = 0; attempt < 80; attempt++) {
      response = await fetch(`http://127.0.0.1:${port}/api/health`).catch(() => undefined);
      if (response || child.exitCode !== null) break;
      await delay(75);
    }
    expect(response?.status).toBe(200);
    const payload = await response?.json();
    expect(payload).toEqual({
      ok: true,
      runner: { status: "not_configured" },
      web: expect.objectContaining({ status: expect.stringMatching(/^(ready|api_only)$/u) }),
      workerDispatch: "waiting_runner",
    });
  } finally {
    child.kill();
    await ended;
  }
}, 12000);
