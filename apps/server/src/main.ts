import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import process from "node:process";
import { serve } from "@hono/node-server";
import { z } from "zod";
import { createApi } from "./api/app.js";
import { Engine } from "./engine.js";
import { ModelConfig, modelEntry } from "./models/providers.js";
import { unconnectedRepo, unconnectedWorkers } from "./ports.js";

/**
 * Server entry. Settings come from the environment (07 §2). Model keys are
 * read by the providers from their usual variables (for example
 * `ANTHROPIC_API_KEY`) and never written anywhere by the engine.
 */
const Env = z.object({
  COW_DATABASE: z.string().min(1).default("data/cow.db"),
  COW_PORT: z.coerce.number().int().positive().default(8787),
  COW_COORDINATOR_MODEL: z.string().min(1),
  COW_ORCHESTRATOR_MODEL: z.string().min(1).optional(),
  /** First run only: the owner, their token and the first project. */
  COW_OWNER_HANDLE: z.string().min(1).default("owner"),
  COW_OWNER_NAME: z.string().min(1).default("Owner"),
  COW_OWNER_TOKEN: z.string().min(24),
  COW_PROJECT_KEY: z.string().min(1).default("APP"),
  COW_PROJECT_NAME: z.string().min(1).default("Project"),
});

function modelFrom(json: string) {
  return modelEntry(ModelConfig.parse(JSON.parse(json)));
}

const env = Env.parse(process.env);
if (env.COW_DATABASE !== ":memory:") mkdirSync(dirname(env.COW_DATABASE), { recursive: true });
const coordinator = modelFrom(env.COW_COORDINATOR_MODEL);
const engine = new Engine({
  databasePath: env.COW_DATABASE,
  models: {
    coordinator,
    orchestrator:
      env.COW_ORCHESTRATOR_MODEL === undefined
        ? coordinator
        : modelFrom(env.COW_ORCHESTRATOR_MODEL),
  },
  workers: unconnectedWorkers,
  repo: unconnectedRepo,
});

const owner =
  engine.board.listActors("human").find((actor) => actor.handle === env.COW_OWNER_HANDLE) ??
  engine.addPerson({ handle: env.COW_OWNER_HANDLE, displayName: env.COW_OWNER_NAME });
const project =
  engine.board.listProjects().find((row) => row.key === env.COW_PROJECT_KEY) ??
  engine.createProject({ key: env.COW_PROJECT_KEY, name: env.COW_PROJECT_NAME, ownerId: owner.id });

const app = createApi(engine, { tokens: [{ token: env.COW_OWNER_TOKEN, personId: owner.id }] });
serve({ fetch: app.fetch, port: env.COW_PORT }, (info) => {
  console.log(`engine listening on port ${info.port}, project ${project.key} (${project.id})`);
});
