import { expect, it } from "vitest";
import { createApi } from "../src/api/app.js";
import { FakeWorkers, setup } from "./helpers.js";

class ReadinessGateway extends FakeWorkers {
  ready = false;

  isReady() {
    return this.ready;
  }
}

it("keeps anonymous health at 200 both before and after Worker dispatch becomes ready", async () => {
  const gateway = new ReadinessGateway();
  const { engine } = setup({ workers: gateway });
  try {
    const existingHealth = {
      runner: { status: "not_configured" },
      web: { status: "api_only", reason: "missing_build" },
    } as const;
    const app = createApi(engine, {
      tokens: [],
      serviceHealth: () => ({ ...existingHealth, workerDispatch: engine.workerDispatchState }),
    });

    const waiting = await app.request("/api/health");
    expect(waiting.status).toBe(200);
    expect(await waiting.json()).toEqual({
      ok: true,
      ...existingHealth,
      workerDispatch: "waiting_runner",
    });

    gateway.ready = true;
    await engine.recoverBoardDispatches();
    const ready = await app.request("/api/health");
    expect(ready.status).toBe(200);
    expect(await ready.json()).toEqual({
      ok: true,
      ...existingHealth,
      workerDispatch: "ready",
    });
    expect(gateway.started).toEqual([]);
  } finally {
    await engine.close();
  }
});
