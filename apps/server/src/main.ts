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
  /**
   * The address to listen on. The server speaks plain HTTP and the owner's
   * token travels in a header, so it listens on this machine only unless told
   * otherwise. Open it wider only behind a proxy that terminates TLS.
   */
  COW_HOST: z.string().min(1).default("127.0.0.1"),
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

const app = createApi(engine, { tokens: [{ token: env.COW_OWNER_TOKEN, personId: owner.id }] });
serve({ fetch: app.fetch, port: env.COW_PORT, hostname: env.COW_HOST }, (info) => {
  console.log(
    `engine listening on ${info.address}:${info.port}, project ${project.key} (${project.id})`,
  );
});
