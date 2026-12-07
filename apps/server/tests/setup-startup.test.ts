import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { setTimeout as delay } from "node:timers/promises";
import { expect, it, vi } from "vitest";
import { Engine } from "../src/engine.js";
import { FakeRepo, scriptedModel, testRole } from "./helpers.js";

async function localPort(): Promise<number> {
  const listener = createServer().listen(0, "127.0.0.1");
  await once(listener, "listening");
  const address = listener.address();
  listener.close();
  await once(listener, "close");
  if (typeof address !== "object" || address === null) throw new Error("No local port");
  return address.port;
}

const PAYGO_FIXTURES = [
  ["zai", "ZAI_API_KEY", "glm-5.3"],
  ["minimax", "MINIMAX_API_KEY", "MiniMax-M4"],
  ["stepfun", "STEPFUN_API_KEY", "step-5"],
  ["qwencloud", "QWENCLOUD_API_KEY", "qwen4-max"],
] as const;

it("starts the real server with missing generic and PAYGO keys, without enabling the write Worker", async () => {
  const port = await localPort();
  const ownerToken = randomUUID();
  const paygo = Object.fromEntries(
    PAYGO_FIXTURES.flatMap(([adapter, apiKeyEnv, modelId]) => [
      [adapter, { adapter, modelId }],
      [`${adapter}-anthropic`, { adapter: `${adapter}-anthropic`, modelId, apiKeyEnv }],
    ]),
  );
  const missingEnv = Object.fromEntries(PAYGO_FIXTURES.map(([, key]) => [key, ""]));
  const child = spawn(process.execPath, ["--import", "tsx", "src/main.ts"], {
    cwd: new URL("../", import.meta.url),
    stdio: "ignore",
    env: {
      ...process.env,
      ...missingEnv,
      COW_DATABASE: ":memory:",
      COW_HOST: "127.0.0.1",
      COW_PORT: String(port),
      COW_OWNER_TOKEN: ownerToken,
      COW_MODELS: JSON.stringify({
        ...paygo,
        fixture: { adapter: "anthropic", modelId: "fixture", apiKeyEnv: "MISSING_FIXTURE_KEY" },
      }),
      MISSING_FIXTURE_KEY: "",
      COW_COORDINATOR_MODEL: "zai",
      COW_ORCHESTRATOR_MODEL: "minimax-anthropic",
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
      const data = await status.json();
      expect(data).toMatchObject({
        steps: { owner: true, repository: true, providers: false, assignments: false },
        repositoryDeferred: true,
        nextStep: "providers",
        workerRoleConfigured: false,
        exploreRoleConfigured: true,
        exploreAssignmentReady: false,
      });
      expect(data.providers).toEqual(
        ["MISSING_FIXTURE_KEY", ...Object.keys(missingEnv)].sort().map((envName) => ({
          envName,
          present: false,
        })),
      );
    }
  } finally {
    child.kill();
    await ended;
  }
}, 12_000);

it("seeds explore across real native restarts without replacing existing role settings", async () => {
  const directory = await mkdtemp(join(tmpdir(), "cow-native-roles-"));
  const databasePath = join(directory, "cow.db");
  const ownerToken = randomUUID();
  const model = scriptedModel([]).model;
  const boot = async (initialModel: string) => {
    const port = await localPort();
    const child = spawn(process.execPath, ["--import", "tsx", "src/main.ts"], {
      cwd: new URL("../", import.meta.url),
      stdio: "ignore",
      env: {
        ...process.env,
        COW_DATABASE: databasePath,
        COW_HOST: "127.0.0.1",
        COW_PORT: String(port),
        COW_OWNER_TOKEN: ownerToken,
        COW_OWNER_HANDLE: "owner",
        COW_PROJECT_KEY: "APP",
        COW_MODELS: JSON.stringify({
          initial: { adapter: "anthropic", modelId: "fixture", apiKeyEnv: "MISSING_FIXTURE_KEY" },
          changed: { adapter: "anthropic", modelId: "fixture", apiKeyEnv: "MISSING_FIXTURE_KEY" },
        }),
        MISSING_FIXTURE_KEY: "",
        COW_COORDINATOR_MODEL: initialModel,
      },
    });
    const ended = once(child, "close");
    try {
      await expect
        .poll(
          async () => {
            const response = await fetch(`http://127.0.0.1:${port}/api/setup/status`, {
              headers: { Authorization: `Bearer ${ownerToken}` },
            }).catch(() => undefined);
            return response?.status;
          },
          { timeout: 8_000, interval: 50 },
        )
        .toBe(200);
    } finally {
      child.kill();
      await ended;
    }
  };
  const inspect = async (check: (engine: Engine) => void) => {
    const engine = new Engine({
      databasePath,
      repo: new FakeRepo(),
      models: { initial: { model }, changed: { model } },
      defaults: { coordinator: "initial", orchestrator: "initial" },
    });
    try {
      check(engine);
    } finally {
      await engine.close();
    }
  };
  try {
    await boot("initial");
    let roleId: string | undefined;
    await inspect((engine) => {
      const actors = engine.board.listActors("worker");
      expect(actors).toHaveLength(1);
      const explore = actors[0];
      roleId = explore?.id;
      expect(explore).toMatchObject({
        handle: "explore",
        workerSpec: {
          defaultModel: "initial",
          fallbackModels: [],
          writesBranch: false,
          tools: ["read_file", "list_dir", "search_code", "git_status", "git_diff", "git_log"],
          limits: { maxRunMinutes: 20, maxSteps: 100, maxConcurrent: 2 },
          effort: { default: "medium", allowed: ["low", "medium", "high"] },
        },
      });
    });
    await boot("changed");
    await inspect((engine) => {
      expect(engine.board.listActors("worker")).toMatchObject([
        { id: roleId, handle: "explore", workerSpec: { defaultModel: "initial" } },
      ]);
    });
    // A separate DB with an existing custom role must keep its whole spec.
    await rm(databasePath);
    const custom = testRole("explore", {
      defaultModel: "changed",
      displayName: "Custom reader",
      limits: { maxRunMinutes: 20, maxSteps: 40, maxConcurrent: 2 },
      tools: ["git_log"],
      rules: "Report the current branch history.",
    });
    await inspect((engine) => engine.addWorker(custom));
    await boot("initial");
    await inspect((engine) => {
      const actors = engine.board.listActors("worker");
      expect(actors).toHaveLength(1);
      expect(actors[0]?.workerSpec).toEqual(custom);
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}, 30_000);

it.each(["", "   "])(
  "reports the required Coordinator model for a blank setting %j",
  async (value) => {
    // This guard runs during entrypoint evaluation, before starting the server.
    // Check it in the already-running test worker rather than cold-starting tsx.
    const exited = new Error("Fixture process exit");
    const stderr = vi.spyOn(console, "error").mockImplementation(() => {});
    const exit = vi.spyOn(process, "exit").mockImplementation(() => {
      throw exited;
    });
    vi.stubEnv("COW_COORDINATOR_MODEL", value);
    // Keep this test offline even if a regression bypasses the early guard.
    vi.stubEnv("COW_MODELS", "");
    vi.stubEnv("COW_DATABASE", ":memory:");
    try {
      // Re-evaluate only the entrypoint for each case, not the whole module graph.
      const entry =
        value === "" ? "../src/main.ts?blank-coordinator" : "../src/main.ts?whitespace-coordinator";
      await expect(vi.importActual(entry)).rejects.toBe(exited);
      expect(exit.mock.calls).toEqual([[1]]);
      expect(stderr.mock.calls).toEqual([
        ["COW_COORDINATOR_MODEL is required and must not be blank"],
      ]);
    } finally {
      exit.mockRestore();
      stderr.mockRestore();
      vi.unstubAllEnvs();
    }
  },
);

it.each([1, 1000])("passes the validated per-turn limit %i to the engine", async (limit) => {
  const intercepted = new Error("Fixture engine construction");
  const engine = vi.fn(function FixtureEngine() {
    throw intercepted;
  });
  vi.doMock("../src/engine.js", () => ({ Engine: engine }));
  vi.stubEnv("COW_COORDINATOR_MODEL", "fixture");
  vi.stubEnv("COW_OWNER_TOKEN", "fixture-owner-token-not-a-secret");
  vi.stubEnv("COW_DATABASE", ":memory:");
  vi.stubEnv("COW_MODELS", "{}");
  vi.stubEnv("COW_MCP_READ_TOKEN", undefined);
  vi.stubEnv("COW_REPO_HOST", undefined);
  vi.stubEnv("COW_RUNNER_URL", undefined);
  vi.stubEnv("COW_PLAN_PRESETS_ENABLED", undefined);
  vi.stubEnv("COW_AGENT_TURN_MAX_STEPS", String(limit));
  try {
    await expect(vi.importActual(`../src/main.ts?turn-limit-current-${limit}`)).rejects.toBe(
      intercepted,
    );
    expect(engine).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ maxSteps: limit }));
  } finally {
    vi.doUnmock("../src/engine.js");
    vi.unstubAllEnvs();
  }
});

it.each(["", "0", "-1", "1001", "0x20", "1.5", "2e1", "001", "25\n", "not-a-number-fixture"])(
  "rejects an invalid per-turn limit before startup (%#)",
  async (value) => {
    const exited = new Error("Fixture process exit");
    const stderr = vi.spyOn(console, "error").mockImplementation(() => {});
    const exit = vi.spyOn(process, "exit").mockImplementation(() => {
      throw exited;
    });
    vi.stubEnv("COW_COORDINATOR_MODEL", "fixture");
    vi.stubEnv("COW_MODELS", "");
    vi.stubEnv("COW_AGENT_TURN_MAX_STEPS", value);
    try {
      await expect(
        vi.importActual(`../src/main.ts?turn-limit-invalid-${Buffer.from(value).toString("hex")}`),
      ).rejects.toBe(exited);
      expect(exit.mock.calls).toEqual([[1]]);
      expect(stderr.mock.calls).toEqual([
        ["COW_AGENT_TURN_MAX_STEPS must be a decimal integer from 1 to 1000."],
      ]);
    } finally {
      exit.mockRestore();
      stderr.mockRestore();
      vi.unstubAllEnvs();
    }
  },
);

it("rejects an MCP token identical to the owner token before serving", async () => {
  const fake = "fake_owner_and_mcp_token_same_value";
  const child = spawn(process.execPath, ["--import", "tsx", "src/main.ts"], {
    cwd: new URL("../", import.meta.url),
    stdio: ["ignore", "ignore", "pipe"],
    env: {
      ...process.env,
      COW_DATABASE: ":memory:",
      COW_MCP: "0",
      COW_MCP_READ_TOKEN: fake,
      COW_OWNER_TOKEN: fake,
      COW_MODELS: "{}",
      COW_COORDINATOR_MODEL: "fixture",
    },
  });
  let stderr = "";
  child.stderr.on("data", (buf: Buffer) => {
    stderr += buf.toString();
  });
  try {
    const [code] = await once(child, "close");
    expect(code).toBe(1);
    expect(stderr).toContain("COW_MCP_READ_TOKEN must differ from the owner token.");
    expect(stderr).not.toContain(fake);
  } finally {
    if (child.exitCode === null) child.kill();
  }
}, 12_000);

it.each([
  "short-test-token",
  "fixture_read_token_with space",
  "fixture_read/token_with_slash",
  "fixture_read_token_with_newline\n",
  "x".repeat(4097),
])(
  "rejects an unsendable MCP read token before startup (%#)",
  async (fake) => {
    const child = spawn(process.execPath, ["--import", "tsx", "src/main.ts"], {
      cwd: new URL("../", import.meta.url),
      stdio: ["ignore", "ignore", "pipe"],
      env: {
        ...process.env,
        COW_DATABASE: ":memory:",
        COW_MCP: "0",
        COW_MCP_READ_TOKEN: fake,
        COW_OWNER_TOKEN: "fixture_owner_token_not_the_read_token",
        COW_MODELS: "{}",
        COW_COORDINATOR_MODEL: "fixture",
      },
    });
    let stderr = "";
    child.stderr.on("data", (buf: Buffer) => {
      stderr += buf.toString();
    });
    try {
      const [code] = await once(child, "close");
      expect(code).toBe(1);
      expect(stderr.trim()).toBe(
        "COW_MCP_READ_TOKEN must be 24–4096 URL-safe characters (letters, digits, '.', '_', '~', '-').",
      );
      expect(stderr).not.toContain(fake);
    } finally {
      if (child.exitCode === null) child.kill();
    }
  },
  12_000,
);
