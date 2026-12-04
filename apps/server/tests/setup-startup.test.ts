import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:net";
import process from "node:process";
import { setTimeout as delay } from "node:timers/promises";
import { expect, it } from "vitest";

async function localPort(): Promise<number> {
  const listener = createServer().listen(0, "127.0.0.1");
  await once(listener, "listening");
  const address = listener.address();
  listener.close();
  await once(listener, "close");
  if (typeof address !== "object" || address === null) throw new Error("No local port");
  return address.port;
}

it("starts the real server with a missing named key, without creating a Worker role", async () => {
  const port = await localPort();
  const ownerToken = randomUUID();
  const child = spawn(process.execPath, ["--import", "tsx", "src/main.ts"], {
    cwd: new URL("../", import.meta.url),
    stdio: "ignore",
    env: {
      ...process.env,
      COW_DATABASE: ":memory:",
      COW_HOST: "127.0.0.1",
      COW_PORT: String(port),
      COW_OWNER_TOKEN: ownerToken,
      COW_MODELS: JSON.stringify({
        fixture: { adapter: "anthropic", modelId: "fixture", apiKeyEnv: "MISSING_FIXTURE_KEY" },
      }),
      MISSING_FIXTURE_KEY: "",
      COW_COORDINATOR_MODEL: "fixture",
      COW_ORCHESTRATOR_MODEL: "fixture",
    },
  });
  const ended = once(child, "close");
  try {
    const base = `http://127.0.0.1:${port}`;
    let health: Response | undefined;
    for (let attempt = 0; attempt < 80; attempt += 1) {
      health = await fetch(`${base}/api/health`).catch(() => undefined);
      if (health?.ok || child.exitCode !== null) break;
      await delay(100);
    }
    expect(health?.status).toBe(200);
    const authorization = { Authorization: `Bearer ${ownerToken}` };
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const status = await fetch(`${base}/api/setup/status`, { headers: authorization });
      expect(status.status).toBe(200);
      expect(await status.json()).toMatchObject({
        providers: [{ envName: "MISSING_FIXTURE_KEY", present: false }],
        steps: { owner: true, repository: false, providers: false, assignments: false },
        workerRoleConfigured: false,
      });
    }
  } finally {
    child.kill();
    await ended;
  }
}, 12_000);
