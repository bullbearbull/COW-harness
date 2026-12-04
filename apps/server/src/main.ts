import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { Effort } from "@cow-harness/protocol";
import { serve } from "@hono/node-server";
import { z } from "zod";
import { createApi } from "./api/app.js";
import { Engine } from "./engine.js";
import { enabledPlanPresets, warnEnabledPlans } from "./models/plans.js";
import { ModelCatalogConfig, modelCatalog, providerCredentialStatus } from "./models/providers.js";
import { unconnectedRepo, unconnectedWorkers } from "./ports.js";
import { withWebUi } from "./web-static.js";

/**
 * Server entry. Settings come from the environment (07 §2). The model catalog
 * reads provider keys from the named environment variables at startup.
 */
const Env = z.object({
  COW_DATABASE: z.string().min(1).default("data/cow.db"),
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

const env = Env.parse(process.env);
if (env.COW_DATABASE !== ":memory:") mkdirSync(dirname(env.COW_DATABASE), { recursive: true });
const enabledPlans = enabledPlanPresets(process.env);
warnEnabledPlans(enabledPlans, (notice) => console.warn(notice));
const configs = parseModels(env.COW_MODELS);
const models = modelCatalog(configs);
const engine = new Engine({
  databasePath: env.COW_DATABASE,
  models,
  enabledPlans,
  defaults: {
    coordinator: env.COW_COORDINATOR_MODEL,
    orchestrator: env.COW_ORCHESTRATOR_MODEL ?? env.COW_COORDINATOR_MODEL,
    ...(env.COW_ORCHESTRATOR_EFFORT === undefined
      ? {}
      : { orchestratorEffort: env.COW_ORCHESTRATOR_EFFORT }),
  },
  workers: unconnectedWorkers,
  repo: unconnectedRepo,
});

const known = engine.board
  .listActors("human")
  .find((actor) => actor.handle === env.COW_OWNER_HANDLE);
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
  engine.createProject({ key: env.COW_PROJECT_KEY, name: env.COW_PROJECT_NAME, ownerId: owner.id });

await engine.recoverBoardDispatches();
const app = createApi(engine, {
  tokens: [{ token: env.COW_OWNER_TOKEN, personId: owner.id }],
  setup: { credentialStatus: () => providerCredentialStatus(configs) },
});
const web = await withWebUi(app.fetch, fileURLToPath(new URL("../../web/dist/", import.meta.url)));
serve(
  {
    fetch: (request, { incoming }) => web(request, incoming.url),
    port: env.COW_PORT,
    hostname: env.COW_HOST,
  },
  (info) => {
    console.log(
      `engine listening on ${info.address}:${info.port}, project ${project.key} (${project.id})`,
    );
  },
);
