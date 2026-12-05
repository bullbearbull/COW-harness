import { createServer } from "node:http";
import { loadRunnerConfig, type RunnerConfig, requireSafeRunnerHost } from "./config.js";
import { ProcessTracker } from "./processes.js";
import { createRunnerHandler } from "./server.js";
import { Workspaces } from "./workspaces.js";

export function startRunner(config: RunnerConfig) {
  requireSafeRunnerHost(config.host, config.allowPrivateNetwork);
  const server = createServer(
    createRunnerHandler({
      workspaces: new Workspaces({ root: config.root }),
      tracker: ProcessTracker.durable(config.root),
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
    startRunner(loadRunnerConfig(process.env)).once("error", () => {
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
