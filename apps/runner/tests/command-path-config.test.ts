import path from "node:path";
import { expect, it, vi } from "vitest";
import { loadRunnerConfig } from "../src/config.js";
import { ProcessTracker, runCommand } from "../src/index.js";
import { temp } from "./fixture.js";

const env = { COW_RUNNER_TOKEN: "synthetic-local-fixture-value" };

it("uses the runner process PATH when no command PATH is configured", async () => {
  const inherited = [path.dirname(process.execPath), "/fixture/runner-search"].join(path.delimiter);
  vi.stubEnv("PATH", inherited);
  try {
    const config = loadRunnerConfig(env);
    const { work, home } = await temp();
    expect(config.commandPath).toBeUndefined();
    const result = await runCommand(
      { worktree: work, home, sessionId: "ses_path", tracker: new ProcessTracker() },
      { allow: [{ program: "node", argsPrefix: ["-e"] }], path: config.commandPath },
      { argv: ["node", "-e", "process.stdout.write(process.env.PATH ?? 'missing')"] },
    );
    expect(result).toMatchObject({ exitCode: 0, stdout: inherited });
  } finally {
    vi.unstubAllEnvs();
  }
});

it("rejects an explicitly empty command PATH before startup", () => {
  expect(() => loadRunnerConfig({ ...env, COW_RUNNER_COMMAND_PATH: "" })).toThrow(
    "Invalid or missing COW_RUNNER_COMMAND_PATH.",
  );
});
