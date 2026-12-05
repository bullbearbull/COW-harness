import { createServer } from "node:http";
import { loadRunnerConfig, type RunnerConfig, requireSafeRunnerHost } from "./config.js";
import { ProcessTracker } from "./processes.js";
import { createRunnerHandler } from "./server.js";
import { Workspaces } from "./workspaces.js";

export function startRunner(config: RunnerConfig, tracker = ProcessTracker.durable(config.root)) {
  requireSafeRunnerHost(config.host, config.allowPrivateNetwork);
  const server = createServer(
    createRunnerHandler({
      workspaces: new Workspaces({ root: config.root }),
      tracker,
      token: config.token,
      readToken: config.readToken,
      commandPath: config.commandPath,
    }),
  );

  const close = () => {
    server.close();
  };
  server.once("listening", () => process.once("SIGTERM", close));
  server.once("close", () => process.off("SIGTERM", close));
  server.listen(config.port, config.host);
  return server;
}

// The injected ports let tests exercise the exact CLI dispatch without requiring
// a privileged PID namespace or opening an accidental listener in recovery mode.
export async function runRunner(
  config: RunnerConfig,
  args: readonly string[],
  {
    trackerFor = ProcessTracker.durable,
    listen = startRunner,
    report = (message: string) => process.stderr.write(message),
  } = {},
) {
  if (
    args.length > 0 &&
    (args.length !== 1 || args[0] !== "--confirm-stopped-runtime-journal-recovery")
  )
    throw new Error("Unknown runner startup option.");
  const recovering = args.length === 1;
  const tracker = trackerFor(config.root, !recovering);
  if (recovering) {
    await tracker.recoverProcessCoverage();
    report("Runner recovery handoff prepared; the old journal was preserved.\n");
    return;
  }
  await tracker.ready;
  listen(config, tracker).once("error", () => {
    process.stderr.write("The runner could not listen.\n");
    process.exitCode = 1;
  });
}

if (import.meta.main) {
  try {
    const config = loadRunnerConfig(process.env);
    await runRunner(config, process.argv.slice(2));
  } catch (error) {
    process.stderr.write(
      `${error instanceof Error ? error.message : "The runner could not start."}\n`,
    );
    process.exitCode = 1;
  }
}
