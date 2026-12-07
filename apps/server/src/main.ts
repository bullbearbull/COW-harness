import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { ActorKind, Effort } from "@cow-harness/protocol";
import { serve } from "@hono/node-server";
import { z } from "zod";
import { createApi, sameApiToken, scopedMcpBearer, validateMcpReadToken } from "./api/app.js";
import { Engine } from "./engine.js";
import { enabledPlanPresets, warnEnabledPlans } from "./models/plans.js";
import { ModelCatalogConfig, modelCatalog, providerCredentialStatus } from "./models/providers.js";
import { unconnectedWorkers } from "./ports.js";
import { configuredRepoHost } from "./repositories/configured-host.js";
import { ActorHandleConflict } from "./tools/errors.js";
import { type WebUiHealth, withWebUi } from "./web-static.js";
import { registerDefaultWorkerRoles } from "./workers/default-roles.js";
import { EngineGit } from "./workers/engine-git.js";
import {
  configureRunner,
  configureWriteRunner,
  missingRunnerCredentialGateway,
  observeRunnerHealth,
  RunnerReadOnlyWorkspace,
  requireReadOnlyWorker,
  resolveReadHead,
  validateBundledComposeRunner,
  warnInterruptedCustomRunnerPreparation,
  writeRunnerReason,
} from "./workers/runner-workspace.js";
import { RunnerWriteWorkspace } from "./workers/runner-write-workspace.js";
import { unconnectedWorkspace } from "./workers/workspace.js";

/**
 * Server entry. Settings come from the environment (07 §2). The model catalog
 * reads provider keys from the named environment variables at startup.
 */
const Env = z.object({
  COW_DATABASE: z.string().min(1).default("data/cow.db"),
  COW_PAUSE_WORKER_DISPATCH: z.enum(["0", "1"]).default("0"),
  COW_MCP: z.string().optional(),
  COW_MCP_READ_TOKEN: z.preprocess(
    (value) => (value === "" ? undefined : value),
    z.string().optional(),
  ),
  COW_PORT: z.coerce.number().int().positive().default(8787),
  /**
   * The address to listen on. The server speaks plain HTTP and the owner's
   * token travels in a header, so it listens on this machine only unless told
   * otherwise. Open it wider only behind a proxy that terminates TLS.
   */
  COW_HOST: z.string().min(1).default("127.0.0.1"),
  COW_MODELS: z.string().min(1),
  COW_COORDINATOR_MODEL: z.string().min(1),
  COW_ORCHESTRATOR_MODEL: z.string().min(1).optional(),
  COW_ORCHESTRATOR_EFFORT: Effort.optional(),
  /** First run only: the owner, their token and the first project. */
  COW_OWNER_HANDLE: z.string().min(1).default("owner"),
  COW_OWNER_NAME: z.string().min(1).default("Owner"),
  COW_OWNER_TOKEN: z.string().min(24),
  COW_PROJECT_KEY: z.string().min(1).default("APP"),
  COW_PROJECT_NAME: z.string().min(1).default("Project"),
});

function parseModels(json: string) {
  const invalid = "COW_MODELS must be a valid JSON object mapping names to model configurations.";
  let input: unknown;
  try {
    input = JSON.parse(json);
  } catch {
    // Do not surface raw JSON excerpts from the configuration.
    throw new Error(invalid);
  }
  if (
    input !== null &&
    typeof input === "object" &&
    !Array.isArray(input) &&
    Object.values(input).some(
      (config: unknown) =>
        config !== null && typeof config === "object" && Object.hasOwn(config, "apiKey"),
    )
  ) {
    throw new Error("COW_MODELS cannot contain an inline apiKey. Set apiKeyEnv instead.");
  }
  const parsed = ModelCatalogConfig.safeParse(input);
  if (!parsed.success) throw new Error(invalid);
  return parsed.data;
}

if (!process.env.COW_COORDINATOR_MODEL?.trim()) {
  console.error("COW_COORDINATOR_MODEL is required and must not be blank");
  process.exit(1);
}
const rawTurnMaxSteps = process.env.COW_AGENT_TURN_MAX_STEPS;
const turnMaxSteps = rawTurnMaxSteps === undefined ? undefined : Number(rawTurnMaxSteps);
if (
  turnMaxSteps !== undefined &&
  (!Number.isInteger(turnMaxSteps) ||
    turnMaxSteps < 1 ||
    turnMaxSteps > 1000 ||
    String(turnMaxSteps) !== rawTurnMaxSteps)
) {
  console.error("COW_AGENT_TURN_MAX_STEPS must be a decimal integer from 1 to 1000.");
  process.exit(1);
}
const env = Env.parse(process.env);
if (env.COW_MCP_READ_TOKEN !== undefined) {
  try {
    validateMcpReadToken(env.COW_MCP_READ_TOKEN);
  } catch (error) {
    // Only the fixed validation message is printed, never the token.
    console.error(error instanceof Error ? error.message : "COW_MCP_READ_TOKEN is invalid.");
    process.exit(1);
  }
}
if (
  env.COW_MCP_READ_TOKEN !== undefined &&
  sameApiToken(env.COW_OWNER_TOKEN, env.COW_MCP_READ_TOKEN)
) {
  console.error("COW_MCP_READ_TOKEN must differ from the owner token.");
  process.exit(1);
}
validateBundledComposeRunner(process.env);
const { repo, repository, checkoutSource } = configuredRepoHost(process.env);
const { client, probe, writes } = configureRunner(process.env);
const writeRunner = configureWriteRunner(
  process.env,
  checkoutSource !== undefined && env.COW_DATABASE !== ":memory:",
);
const writeClient = writeRunner.client;
const writeGit =
  writeClient && new EngineGit({ dataRoot: resolve(dirname(env.COW_DATABASE), "worker-git") });
if (env.COW_DATABASE !== ":memory:") mkdirSync(dirname(env.COW_DATABASE), { recursive: true });
const enabledPlans = enabledPlanPresets(process.env);
warnEnabledPlans(enabledPlans, (notice) => console.warn(notice));
const configs = parseModels(env.COW_MODELS);
const models = modelCatalog(configs);
const engine = new Engine({
  databasePath: env.COW_DATABASE,
  models,
  enabledPlans,
  journalReadWorkers: process.env.COW_JOURNAL_READ_WORKERS === "1",
  maxSteps: turnMaxSteps,
  defaults: {
    coordinator: env.COW_COORDINATOR_MODEL,
    orchestrator: env.COW_ORCHESTRATOR_MODEL ?? env.COW_COORDINATOR_MODEL,
    ...(env.COW_ORCHESTRATOR_EFFORT === undefined
      ? {}
      : { orchestratorEffort: env.COW_ORCHESTRATOR_EFFORT }),
  },
  repo,
  recoverEphemeralReadRuntime: true,
  pauseWorkerDispatch: env.COW_PAUSE_WORKER_DISPATCH === "1",
  ...(writeClient !== undefined && writeGit !== undefined && checkoutSource !== undefined
    ? {
        finalization: {
          git: writeGit,
          publicationEnabled: false,
          requireStart: (requestedWrites: boolean) => {
            writeRunner.requireStart(requestedWrites);
            if (!requestedWrites && client === undefined)
              missingRunnerCredentialGateway(false).requireStart?.(false);
          },
          workspace: (board, log) =>
            new RunnerWriteWorkspace({
              preparationOwner: () => writeRunner.preparationOwner(log),
              board,
              repo,
              client: writeClient,
              git: writeGit,
              source: checkoutSource,
              admit: writeRunner.canStart,
              read:
                client === undefined || probe === undefined
                  ? unconnectedWorkspace
                  : new RunnerReadOnlyWorkspace({
                      client,
                      probe,
                      readHead: (input) => resolveReadHead(board, repo, input),
                    }),
            }),
        },
      }
    : client === undefined || probe === undefined
      ? probe === undefined
        ? { workers: { ...unconnectedWorkers, requireStart: writeRunner.requireStart } }
        : {
            workers: {
              ...missingRunnerCredentialGateway(writes),
              requireStart: (requestedWrites: boolean) => {
                writeRunner.requireStart(requestedWrites);
                missingRunnerCredentialGateway(writes).requireStart?.(requestedWrites);
              },
            },
          }
      : {
          readOnlyWorkers: {
            workspace: (board) =>
              new RunnerReadOnlyWorkspace({
                client,
                probe,
                readHead: (input) => resolveReadHead(board, repo, input),
              }),
            requireStart: (requestedWrites) => {
              writeRunner.requireStart(requestedWrites);
              requireReadOnlyWorker(requestedWrites, writes);
            },
          },
        }),
});

if (writeClient === undefined) {
  warnInterruptedCustomRunnerPreparation(process.env, engine.board, engine.log, console.warn);
}

function initializeProject() {
  const known = engine.board.getActorByHandle(env.COW_OWNER_HANDLE);
  if (known !== undefined && known.kind !== "human") {
    throw new ActorHandleConflict(env.COW_OWNER_HANDLE, ActorKind.parse(known.kind), "human");
  }
  const existing = engine.board.listProjects().find((row) => row.key === env.COW_PROJECT_KEY);
  // Never hand an existing project to someone else by changing a setting.
  if (existing !== undefined && existing.ownerId !== known?.id) {
    throw new Error(
      `Project ${existing.key} belongs to another person than COW_OWNER_HANDLE "${env.COW_OWNER_HANDLE}". Set COW_OWNER_HANDLE to the project's owner.`,
    );
  }
  const owner =
    known ?? engine.addPerson({ handle: env.COW_OWNER_HANDLE, displayName: env.COW_OWNER_NAME });
  const project =
    existing ??
    engine.createProject({
      key: env.COW_PROJECT_KEY,
      name: env.COW_PROJECT_NAME,
      ownerId: owner.id,
      ...(repository === undefined ? {} : { settings: { repo: repository } }),
    });
  registerDefaultWorkerRoles(
    engine,
    env.COW_COORDINATOR_MODEL,
    console.warn,
    writes && writeClient !== undefined,
  );
  return { owner, project };
}

const { owner, project } = (() => {
  try {
    return engine.log.transaction(initializeProject);
  } catch (error) {
    engine.close();
    if (!(error instanceof ActorHandleConflict)) throw error;
    const setting = error.attemptedKind === "coordinator" ? "COW_PROJECT_KEY" : "COW_OWNER_HANDLE";
    console.error(`${error.message} Set ${setting} to a value that does not collide.`);
    process.exit(1);
  }
})();

const runnerHealth = observeRunnerHealth(probe);
let webHealth: WebUiHealth = { status: "api_only", reason: "missing_build" };
const app = createApi(engine, {
  ...(env.COW_MCP === "1" ? { mcp: { listenerPort: env.COW_PORT } } : {}),
  tokens: [{ token: env.COW_OWNER_TOKEN, personId: owner.id }],
  ...(env.COW_MCP_READ_TOKEN === undefined
    ? {}
    : { mcpReadToken: { token: env.COW_MCP_READ_TOKEN, personId: owner.id } }),
  setup: {
    credentialStatus: () => providerCredentialStatus(configs),
    workerWriteStatus: () => ({
      state: writeRunner.status(),
      detail: writeRunnerReason[writeRunner.status()],
    }),
    ...(repository === undefined
      ? {}
      : { branchHead: repo.branchHead, defaultBranchProtection: repo.defaultBranchProtection }),
  },
  serviceHealth: () => ({
    runner: runnerHealth.current(),
    web: webHealth,
    workerDispatch: engine.workerDispatchState,
  }),
});
const web = await withWebUi(app.fetch, fileURLToPath(new URL("../../web/dist/", import.meta.url)), {
  onStatus(health) {
    webHealth = health;
    if (health.status === "api_only") {
      console.warn(`The web UI is unavailable (${health.reason}); serving the API only.`);
    }
  },
});
const isScopedBearer = scopedMcpBearer(env.COW_MCP_READ_TOKEN, env.COW_MCP === "1");
const server = serve(
  {
    fetch: (request, { incoming }) =>
      isScopedBearer(request) ? app.fetch(request) : web(request, incoming.url),
    port: env.COW_PORT,
    hostname: env.COW_HOST,
  },
  (info) => {
    console.log(
      `engine listening on ${info.address}:${info.port}, project ${project.key} (${project.id})`,
    );
    if (env.COW_PAUSE_WORKER_DISPATCH === "1")
      console.warn("Worker dispatch is paused for operator recovery.");
    // Recovery owns the dispatch admission fence and retry/backoff; neither
    // recovery nor the health probe should block the API from listening.
    void engine.recoverBoardDispatches().catch(() => {
      console.error("The engine could not resume Worker dispatch recovery.");
    });
    void writeRunner.check().then((state) => {
      if (state === "disabled" || state === "ready") console.log(writeRunnerReason[state]);
      else console.warn(writeRunnerReason[state]);
    });
    void runnerHealth.check().then((runner) => {
      if (runner.status === "unavailable") {
        console.warn(`Runner startup probe failed (${runner.reason}); the API remains available.`);
      } else if (runner.status === "ready" && !runner.readOnlyWorkspaces) {
        console.warn("The runner does not advertise verified detached read-only checkouts.");
      }
    });
  },
);

const writeProbeTimer =
  writes && writeClient !== undefined
    ? setInterval(() => {
        void writeRunner.check();
      }, 5_000).unref()
    : undefined;

function shutdown(): void {
  clearInterval(writeProbeTimer);
  server.close();
  const closeConnections = () => {
    if ("closeAllConnections" in server) server.closeAllConnections();
  };
  void engine.close().then(closeConnections, () => {
    console.error("Could not close the engine cleanly.");
    closeConnections();
    process.exitCode = 1;
  });
}
process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);
