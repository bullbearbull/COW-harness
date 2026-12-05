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

if (import.meta.main) {
  try {
    const config = loadRunnerConfig(process.env);
    const tracker = ProcessTracker.durable(config.root);
    if (process.argv.length > 2) {
      if (
        process.argv.length !== 3 ||
        process.argv[2] !== "--confirm-stopped-runtime-journal-recovery"
      )
        throw new Error("Unknown runner startup option.");
      await tracker.recoverProcessCoverage();
      process.stderr.write(
        "Runner process journal coverage restored; the old journal was preserved.\n",
      );
    }
    startRunner(config, tracker).once("error", () => {
      process.stderr.write("The runner could not listen.\n");
      process.exitCode = 1;
    });
  } catch (error) {
    process.stderr.write(
      `${error instanceof Error ? error.message : "The runner could not start."}\n`,
    );
    process.exitCode = 1;
  }
}
