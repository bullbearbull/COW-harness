import { randomUUID } from "node:crypto";
import process from "node:process";
import { createApi } from "./api/app.js";
import { Engine } from "./engine.js";
import { ModelConfig, modelCatalog } from "./models/providers.js";
import { unconnectedRepo, unconnectedWorkers } from "./ports.js";

/** Manual only: sends one synthetic, tool-limited smoke request to a configured model. */
async function run(): Promise<void> {
  if (process.env.COW_SMOKE_RUN !== "1") {
    console.error("Manual model smoke is disabled. Set COW_SMOKE_RUN=1 to opt in.");
    process.exitCode = 2;
    return;
  }
  const model = ModelConfig.parse(JSON.parse(process.env.COW_SMOKE_MODEL ?? ""));
  const boundedFetch: typeof fetch = (input, init) => {
    const signal = AbortSignal.timeout(15_000);
    return fetch(input, {
      ...init,
      redirect: "error",
      signal: init?.signal ? AbortSignal.any([signal, init.signal]) : signal,
    });
  };
  const models = modelCatalog({ smoke: model }, { fetch: boundedFetch });
  if (models.smoke?.unavailableReason !== undefined) throw new Error("Missing configuration.");
  const engine = new Engine({
    databasePath: ":memory:",
    models,
    defaults: { coordinator: "smoke", orchestrator: "smoke" },
    repo: unconnectedRepo,
    workers: unconnectedWorkers,
    maxSteps: 2,
    maxAgentChain: 1,
  });
  try {
    const owner = engine.addPerson({ handle: "smoke", displayName: "Smoke" });
    const project = engine.createProject({
      key: "SMOKE",
      name: "Synthetic test",
      ownerId: owner.id,
    });
    const token = randomUUID();
    const api = createApi(engine, { tokens: [{ token, personId: owner.id }] });
    const response = await api.request(`/api/projects/${project.id}/chat`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        text: "Use chat_reply to acknowledge this synthetic check. Do not open a thread or use any other tools.",
      }),
    });
    await engine.idle();
    const reply = engine.log.list({ projectId: project.id, types: ["message.chat.message"] });
    if (
      response.status !== 201 ||
      reply.filter(({ line }) => line.actor.kind === "coordinator").length !== 1
    )
      throw new Error("No smoke reply.");
    console.log("Model smoke passed.");
  } finally {
    engine.close();
  }
}

// Never print configuration, response text, or upstream errors containing provider data.
void run().catch(() => {
  console.error("Model smoke failed. Check the model configuration and credential environment.");
  process.exitCode = 1;
});
