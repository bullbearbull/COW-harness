import { afterEach, describe, expect, it, vi } from "vitest";
import { createApi } from "../src/api/app.js";
import type { ModelCatalog, ModelEntry } from "../src/models/connector.js";
import { ModelCatalogConfig, modelCatalog } from "../src/models/providers.js";
import { type Setup, setup } from "./helpers.js";

const engines: Setup["engine"][] = [];
const TOKEN = "example-owner";
const headers = { Authorization: `Bearer ${TOKEN}` };

afterEach(() => {
  for (const engine of engines.splice(0)) engine.close();
});

function fixture(models: ModelCatalog, orchestrator = "local") {
  const s = setup({ models, defaults: { coordinator: "remote", orchestrator } });
  engines.push(s.engine);
  const other = s.engine.addPerson({ handle: "outside", displayName: "Different account" });
  const api = createApi(s.engine, {
    tokens: [
      { token: TOKEN, personId: s.ownerId },
      { token: "not-the-owner", personId: other.id },
    ],
  });
  const projectPath = `/api/projects/${s.projectId}`;
  return { ...s, api, projectPath };
}

const FIXTURE_PROVIDER_SECRET = ["example", "fixture", "model", "secret"].join("-");
const FIXTURE_REMOTE_SECRET = ["another", "fixture", "model", "secret"].join("-");
const FIXTURE_PATH = ["internal", "route", "fixture"].join("-");
const env = {
  LOCAL_MODEL_ENV: FIXTURE_PROVIDER_SECRET,
  REMOTE_MODEL_ENV: FIXTURE_REMOTE_SECRET,
  COW_PROVIDER_KEY_ORIGINS: JSON.stringify({
    LOCAL_MODEL_ENV: ["http://127.0.0.1:9931", `https://${FIXTURE_PROVIDER_SECRET}.example.test`],
    REMOTE_MODEL_ENV: ["https://remote.example.test"],
  }),
  UNRELATED_ENV: "irrelevant",
};
const fetch = vi.fn<typeof globalThis.fetch>();

function catalog() {
  fetch.mockClear();
  return modelCatalog(
    ModelCatalogConfig.parse({
      local: {
        adapter: "llamacpp",
        modelId: "example",
        baseURL: `http://127.0.0.1:9931/${FIXTURE_PATH}`,
        apiKeyEnv: "LOCAL_MODEL_ENV",
      },
      remote: {
        adapter: "openai-compatible",
        modelId: "example",
        baseURL: "https://remote.example.test/v1",
        apiKeyEnv: "REMOTE_MODEL_ENV",
      },
      unavailable: {
        adapter: "ollama",
        modelId: "example",
        apiKeyEnv: "MISSING_MODEL_ENV",
      },
      secretBearingOrigin: {
        adapter: "llamacpp",
        modelId: "example",
        baseURL: `https://${FIXTURE_PROVIDER_SECRET}.example.test/v1`,
        apiKeyEnv: "LOCAL_MODEL_ENV",
      },
    }),
    { env, fetch },
  );
}

describe("Coordinator mode", () => {
  it("derives mode only from the Coordinator catalog flag and saves no mode field", async () => {
    const s = fixture(catalog());
    s.engine.changeModelAssignments(s.projectId, s.ownerId, {
      scope: "one",
      target: "worker",
      model: "local",
      effort: "low",
    });
    const path = `${s.projectPath}/model-assignments`;
    const setupStatus = `/api/setup/status?projectId=${s.projectId}`;
    const projectSettings = s.engine.board.getProject(s.projectId)?.settings;
    const before = s.engine.assignments
      .list(s.projectId)
      .filter(({ target }) => target !== "coordinator");
    expect(await (await s.api.request(path, { headers })).json()).toMatchObject({
      mode: "pure_harness",
    });

    for (const [model, mode] of [
      ["local", "small_coordinator"],
      // Classification is deliberately independent of availability.
      ["unavailable", "small_coordinator"],
      ["remote", "pure_harness"],
    ] as const) {
      const result = await s.api.request(path, {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({ change: { scope: "one", target: "coordinator", model } }),
      });
      expect(result.status).toBe(200);
      expect(await result.json()).toMatchObject({
        applied: true,
        changes: [{ target: "coordinator" }],
      });
      const saved = await (await s.api.request(path, { headers })).json();
      expect(saved.mode).toBe(mode);
      const ready = model !== "unavailable";
      const setup = await s.api.request(setupStatus, { headers });
      expect(setup.status).toBe(200);
      expect(await setup.json()).toMatchObject({
        steps: { assignments: ready },
        nextStep: ready ? null : "assignments",
        chatReady: { coordinator: ready, orchestrator: true },
      });
      expect(saved.assignments).toContainEqual(
        expect.objectContaining({ target: "coordinator", model }),
      );
      expect(
        s.engine.assignments.list(s.projectId).filter(({ target }) => target !== "coordinator"),
      ).toEqual(before);
    }
    expect(s.engine.board.getProject(s.projectId)?.settings).toEqual(projectSettings);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("combines unavailable PAYGO models with the existing local mode without provider requests", async () => {
    const paygo = [
      ["zai", "ZAI_API_KEY", "glm-5.3"],
      ["minimax", "MINIMAX_API_KEY", "MiniMax-M4"],
      ["stepfun", "STEPFUN_API_KEY", "step-5"],
      ["qwencloud", "QWENCLOUD_API_KEY", "qwen4-max"],
    ] as const;
    const remotes = paygo.flatMap(([provider, envName, modelId]) => [
      { adapter: provider, envName, modelId, protocol: "openai-compatible" },
      { adapter: `${provider}-anthropic`, envName, modelId, protocol: "anthropic" },
    ]);
    const remotesConfig = Object.fromEntries(
      remotes.map(({ adapter, modelId }) => [adapter, { adapter, modelId }]),
    );
    const s = fixture({
      ...catalog(),
      ...modelCatalog(ModelCatalogConfig.parse(remotesConfig), { env: {}, fetch }),
    });
    const catalogResponse = await s.api.request(`${s.projectPath}/models`, { headers });
    expect(catalogResponse.status).toBe(200);
    const { models, providerAdapters } = await catalogResponse.json();
    for (const { adapter, envName, modelId, protocol } of remotes) {
      expect(models).toContainEqual(
        expect.objectContaining({
          name: adapter,
          adapter,
          modelId,
          local: false,
          available: false,
          unavailableReason: "missing_api_key",
        }),
      );
      expect(providerAdapters).toContainEqual({
        id: adapter,
        protocol,
        kind: "pay_as_you_go",
        localOrigins: [],
        credentialEnvNames: [envName],
      });
    }

    const path = `${s.projectPath}/model-assignments`;
    const before = s.engine.assignments
      .list(s.projectId)
      .filter(({ target }) => target !== "coordinator");
    for (const [model, mode] of [
      ["local", "small_coordinator"],
      // A previously saved unavailable PAYGO assignment still classifies as non-local.
      ["qwencloud-anthropic", "pure_harness"],
    ] as const) {
      const result = await s.api.request(path, {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({ change: { scope: "one", target: "coordinator", model } }),
      });
      expect(result.status).toBe(200);
      expect(await result.json()).toMatchObject({
        applied: true,
        changes: [{ target: "coordinator" }],
      });
      expect(await (await s.api.request(path, { headers })).json()).toMatchObject({ mode });
      expect(
        s.engine.assignments.list(s.projectId).filter(({ target }) => target !== "coordinator"),
      ).toEqual(before);
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it("returns only read-only adapter metadata, safe local origins and relevant variable names", async () => {
    const models = catalog();
    const sample = models.local;
    if (sample === undefined) throw new Error("missing fixture entry");
    const invalid: ModelEntry = {
      ...sample,
      localOrigin: "http://demo-user:demo-password@127.0.0.1:9931/path?token=private#fragment",
      credentialEnvName: "COW_OWNER_TOKEN",
    };
    const s = fixture({ ...models, invalid });
    const path = `${s.projectPath}/models`;
    expect((await s.api.request(path)).status).toBe(401);
    expect(
      (await s.api.request(path, { headers: { Authorization: "Bearer not-the-owner" } })).status,
    ).toBe(403);
    const response = await s.api.request(path, { headers });
    expect(response.status).toBe(200);
    const raw = await response.text();
    expect(JSON.parse(raw)).toMatchObject({
      providerAdapters: expect.arrayContaining([
        {
          id: "llamacpp",
          protocol: "openai-compatible",
          kind: "local",
          localOrigins: ["http://127.0.0.1:9931"],
          defaultLocalOrigin: "http://localhost:9931",
          credentialEnvNames: ["LOCAL_MODEL_ENV"],
        },
        {
          id: "openai-compatible",
          protocol: "openai-compatible",
          kind: "pay_as_you_go",
          localOrigins: [],
          credentialEnvNames: ["REMOTE_MODEL_ENV"],
        },
      ]),
    });
    for (const confidential of [
      FIXTURE_PROVIDER_SECRET,
      FIXTURE_REMOTE_SECRET,
      FIXTURE_PATH,
      "demo-user",
      "demo-password",
      "token=private",
      "fragment",
      "UNRELATED_ENV",
      "COW_OWNER_TOKEN",
      "remote.example.test",
    ])
      expect(raw).not.toContain(confidential);
    expect(fetch).not.toHaveBeenCalled();
  });
});
