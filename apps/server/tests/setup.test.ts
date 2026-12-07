import { afterEach, describe, expect, it, vi } from "vitest";
import { createApi } from "../src/api/app.js";
import type { SetupOptions } from "../src/api/setup.js";
import { Engine } from "../src/engine.js";
import {
  ModelCatalogConfig,
  modelCatalog,
  providerCredentialStatus,
} from "../src/models/providers.js";
import { effectKey } from "../src/repositories/tools.js";
import { FakeRepo, FakeWorkers, ok, openThread, scriptedModel, setup } from "./helpers.js";

const OWNER_TOKEN = "example-owner-token";
const OTHER_TOKEN = "example-other-token";
const engines: ReturnType<typeof setup>["engine"][] = [];

afterEach(() => {
  for (const engine of engines.splice(0)) engine.close();
});

function fixture(options: SetupOptions = {}, engineOptions?: Parameters<typeof setup>[0]) {
  const s = setup(engineOptions);
  engines.push(s.engine);
  const outsider = s.engine.addPerson({ handle: "outsider", displayName: "Another account" });
  const app = createApi(s.engine, {
    tokens: [
      { token: OWNER_TOKEN, personId: s.ownerId },
      { token: OTHER_TOKEN, personId: outsider.id },
    ],
    setup: options,
  });
  return {
    ...s,
    transport: s.repo,
    app,
    outsider,
    status: `/api/setup/status?projectId=${s.projectId}`,
    owner: `/api/projects/${s.projectId}/setup/owner`,
    repo: `/api/projects/${s.projectId}/setup/repository`,
  };
}

function request(token = OWNER_TOKEN, body?: object): RequestInit {
  const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
  return body === undefined ? { headers } : { headers, method: "PUT", body: JSON.stringify(body) };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((settled) => {
    resolve = settled;
  });
  return { promise, resolve };
}

describe("project discovery API", () => {
  it("returns only the authenticated owner's minimal summaries, without creating a project", async () => {
    const s = fixture();
    const stranger = s.engine.addPerson({ handle: "stranger", displayName: "Stranger" });
    const privateProject = s.engine.createProject({
      key: "PRIVATE",
      name: "Other title",
      ownerId: stranger.id,
    });
    const extra = s.engine.createProject({ key: "EXTRA", name: "Extra", ownerId: s.ownerId });
    const first = s.engine.board.getProject(s.projectId);
    const path = "/api/projects";
    expect((await s.app.request(path)).status).toBe(401);
    expect((await s.app.request(path, request("wrong-token"))).status).toBe(401);
    const res = await s.app.request(path, request());
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    const response = await res.json();
    expect(response).toEqual({
      projects: expect.arrayContaining([
        { id: s.projectId, key: first?.key, name: first?.name },
        { id: extra.id, key: extra.key, name: extra.name },
      ]),
    });
    expect(response.projects).toHaveLength(2);
    expect(JSON.stringify(response)).not.toContain(privateProject.id);
    expect(await (await s.app.request(path, request(OTHER_TOKEN))).json()).toEqual({
      projects: [],
    });
    expect((await s.app.request(path, { ...request(), method: "POST" })).status).toBe(404);
  });
});

describe("first-run API", () => {
  it("requires a token and checks ownership before either reading status or saving fields", async () => {
    const probe = vi.fn(async () => "a".repeat(40));
    const s = fixture({ branchHead: probe });
    expect((await s.app.request(s.status)).status).toBe(401);
    expect((await s.app.request(s.status, request(OTHER_TOKEN))).status).toBe(403);
    expect((await s.app.request("/api/setup/status", request(OTHER_TOKEN))).status).toBe(404);
    expect((await s.app.request("/api/setup/status", request())).status).toBe(200);
    expect(
      (await s.app.request(s.owner, request(OTHER_TOKEN, { displayName: "New name" }))).status,
    ).toBe(403);
    expect(
      (await s.app.request(s.repo, request(OTHER_TOKEN, { repo: "org/demo", baseBranch: "main" })))
        .status,
    ).toBe(403);
    expect(probe).not.toHaveBeenCalled();
  });

  it("counts approved repository decisions and uncertain PR operations without double counting", async () => {
    const s = fixture({ branchHead: async () => "a".repeat(40) });
    const { board } = s.engine;
    const fixtureTools = { ...s, repo: s.transport };
    const { call } = await openThread(fixtureTools);
    const configured = { repo: "acme/app", baseBranch: "main" };
    const target = { repo: "acme/another", baseBranch: "main" };
    const options = [
      { label: "Delete", consequence: "Removes the branch.", executes: true },
      { label: "Keep", consequence: "Keeps the branch." },
    ];
    const card = await ok(fixtureTools, call, "decision_request", {
      question: "Remove the obsolete branch?",
      options,
      recommended: 1,
      action: {
        type: "branch.delete",
        repo: configured.repo,
        branch: "work/old",
        sha: "a".repeat(40),
      },
    });
    const id = String(card.decisionId);
    s.engine.answerDecision(id, s.ownerId, 0);
    const scope = { projectId: s.projectId, ...configured };
    const decisionKey = effectKey("decision", id);
    const pullKey = effectKey("pull-open", s.projectId, configured.repo, "head", "main");
    board.claimExternal(decisionKey, "fixture", scope);
    board.claimExternal(pullKey, "fixture", scope);
    const before = board.getProject(s.projectId)?.settings;
    const rejected = await s.app.request(s.repo, request(OWNER_TOKEN, target));
    expect(board.getProject(s.projectId)?.settings).toEqual(before);
    expect(rejected.status).toBe(409);
    expect(await rejected.json()).toMatchObject({
      error: { code: "conflict", message: expect.stringContaining("verify its origin") },
      pendingRepositoryEffects: 2,
    });
    const baseRejected = await s.app.request(
      s.repo,
      request(OWNER_TOKEN, { ...configured, baseBranch: "develop" }),
    );
    expect(baseRejected.status).toBe(409);
    expect((await s.app.request(s.repo, request(OWNER_TOKEN, configured))).status).toBe(200);
    expect(board.getProject(s.projectId)?.settings).toMatchObject({
      ...configured,
      baseHead: "a".repeat(40),
    });
    board.releaseExternal(decisionKey);
    board.finishExternal(pullKey, { number: 1 });
    const approvalOnly = await s.app.request(s.repo, request(OWNER_TOKEN, target));
    expect(await approvalOnly.json()).toMatchObject({ pendingRepositoryEffects: 1 });
  });

  it("separates declined decisions from unresolved legacy PR claims", async () => {
    const s = fixture({ branchHead: async () => "a".repeat(40) });
    const { board } = s.engine;
    const tools = { ...s, repo: s.transport };
    const { call } = await openThread(tools);
    const verdict = await ok(tools, call, "decision_request", {
      question: "Remove the unused branch?",
      options: [
        { label: "Delete", consequence: "Removes the branch.", executes: true },
        { label: "Keep", consequence: "Keeps the branch." },
      ],
      recommended: 1,
      action: {
        type: "branch.delete",
        repo: "acme/app",
        branch: "work/old",
        sha: "a".repeat(40),
      },
    });
    s.engine.answerDecision(String(verdict.decisionId), s.ownerId, 1);
    const legacyKey = effectKey("pull-open", "unknown-project", "acme/old", "head", "main");
    board.claimExternal(legacyKey, "fixture");
    const target = { repo: "acme/new", baseBranch: "main" };
    const refused = await s.app.request(s.repo, request(OWNER_TOKEN, target));
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ pendingRepositoryEffects: 1 });
    board.finishExternal(legacyKey, { number: 1 });
    expect((await s.app.request(s.repo, request(OWNER_TOKEN, target))).status).toBe(200);
  });

  it("rejects a stale repository effect at claim time before storing or dispatching it", async () => {
    const s = fixture({ branchHead: async () => "a".repeat(40) });
    const { board } = s.engine;
    const old = { projectId: s.projectId, repo: "acme/app", baseBranch: "main" };
    const key = effectKey("pull-open", s.projectId, old.repo, "head", old.baseBranch);
    expect(
      (await s.app.request(s.repo, request(OWNER_TOKEN, { repo: "acme/new", baseBranch: "main" })))
        .status,
    ).toBe(200);
    expect(() => board.claimExternal(key, "fixture", old)).toThrowError(
      expect.objectContaining({
        error: expect.objectContaining({ code: "forbidden" }),
      }),
    );
    expect(board.getExternal(key)).toBeUndefined();
  });

  it.each(["pending", "active", "awaitingInput", "stale", "complete"] as const)(
    "conflicts on a repository or branch change while a writing session is %s but not finalized",
    async (state) => {
      const s = fixture({ branchHead: async () => "a".repeat(40) });
      const { board } = s.engine;
      const meta = {
        actor: { kind: "human", id: s.ownerId } as const,
        projectId: s.projectId,
        threadId: null,
        trust: "principal" as const,
      };
      const old = { repo: "acme/app", baseBranch: "main" };
      board.setProjectRepository(s.projectId, old);
      const issue = board.createIssue(
        { projectId: s.projectId, title: "Existing work", threadId: null },
        meta,
      );
      const session = board.createSession(
        {
          issueId: issue.id,
          workerId: s.workerId,
          roleId: "worker",
          model: "fixture",
          effort: null,
          trigger: "delegate",
          directiveCommentId: null,
          writes: true,
          branch: "work/existing",
          state,
        },
        meta,
      );
      const save = (settings: typeof old) => s.app.request(s.repo, request(OWNER_TOKEN, settings));
      for (const settings of [
        { ...old, repo: "acme/new" },
        { ...old, baseBranch: "next" },
      ]) {
        const conflict = await save(settings);
        expect(conflict.status).toBe(409);
        expect(await conflict.json()).toMatchObject({
          error: {
            code: "conflict",
            message: expect.stringContaining("write sessions or unpushed refs"),
          },
        });
      }
      expect(board.getProject(s.projectId)?.settings).toMatchObject(old);
      expect((await save(old)).status).toBe(200);

      board.setSessionState(session.id, "complete", meta);
      board.finalizeSession(session.id, meta);
      const ref = `refs/cow/unpushed/${session.id}`;
      board.recordUnpushed(issue.id, ref, "a".repeat(40));
      const next = { ...old, baseBranch: "next" };
      expect((await save(next)).status).toBe(409);
      expect(board.getProject(s.projectId)?.settings).toMatchObject(old);
      board.clearUnpushed(issue.id, [ref]);
      expect((await save(next)).status).toBe(200);
      expect(board.getProject(s.projectId)?.settings).toMatchObject(next);
    },
  );

  it("checks for new write work after asynchronous branch verification, scoped to the target project", async () => {
    const scope = deferred<void>();
    const verified = deferred<string>();
    const s = fixture({
      branchHead: () => {
        scope.resolve();
        return verified.promise;
      },
    });
    const { board } = s.engine;
    const meta = {
      actor: { kind: "human", id: s.ownerId } as const,
      projectId: s.projectId,
      threadId: null,
      trust: "principal" as const,
    };
    const old = { repo: "acme/app", baseBranch: "main" };
    board.setProjectRepository(s.projectId, old);
    const otherProject = s.engine.createProject({
      key: "OTHER",
      name: "Other project",
      ownerId: s.ownerId,
    });
    function session(projectId: string, writes: boolean) {
      const issue = board.createIssue({ projectId, title: "An issue", threadId: null }, meta);
      return board.createSession(
        {
          issueId: issue.id,
          workerId: s.workerId,
          roleId: "worker",
          model: "fixture",
          effort: null,
          trigger: "delegate",
          directiveCommentId: null,
          writes,
          branch: writes ? "work/fixture" : null,
          state: "pending",
        },
        meta,
      );
    }
    session(otherProject.id, true);
    session(s.projectId, false);
    const save = () => s.app.request(s.repo, request(OWNER_TOKEN, { ...old, baseBranch: "next" }));
    const pending = save();
    await scope.promise;
    const started = session(s.projectId, true);
    verified.resolve("a".repeat(40));
    expect((await pending).status).toBe(409);
    expect(board.getProject(s.projectId)?.settings).toMatchObject(old);
    board.setSessionState(started.id, "complete", meta);
    board.finalizeSession(started.id, meta);
    expect((await save()).status).toBe(200);
  });

  it("reports the first incomplete step, updates status, and preserves unrelated project settings", async () => {
    const probe = vi.fn(async () => "a".repeat(40));
    const model = scriptedModel([]).model;
    const s = fixture(
      {
        branchHead: probe,
        credentialStatus: () => [{ envName: "DEMO_KEY", present: true }],
      },
      { models: { coordinator: { model }, orchestrator: { model } } },
    );
    const project = s.engine.createProject({
      key: "DEMO",
      name: "Demo",
      ownerId: s.ownerId,
      settings: { branchTemplate: "work/<slug>" },
    });
    const status = `/api/setup/status?projectId=${project.id}`;
    expect(await (await s.app.request(status, request())).json()).toMatchObject({
      steps: { owner: true, repository: false, providers: true, assignments: true },
      repositoryDeferred: false,
      nextStep: "repository",
    });
    const saved = await s.app.request(
      `/api/projects/${project.id}/setup/repository`,
      request(OWNER_TOKEN, { repo: "org/demo", baseBranch: "release/next" }),
    );
    expect(saved.status).toBe(200);
    expect(probe).toHaveBeenCalledExactlyOnceWith("org/demo", "release/next");
    expect(s.engine.board.getProject(project.id)?.settings).toEqual({
      repo: "org/demo",
      baseBranch: "release/next",
      baseHead: "a".repeat(40),
      branchTemplate: "work/<slug>",
    });
    expect(await (await s.app.request(status, request())).json()).toMatchObject({
      repository: { repo: "org/demo", baseBranch: "release/next" },
      repositoryDeferred: false,
      workerAssignmentReady: false,
      nextStep: null,
    });
    const modelResponse = await s.app.request(`/api/projects/${project.id}/model-assignments`, {
      headers: { Authorization: `Bearer ${OWNER_TOKEN}`, "Content-Type": "application/json" },
      method: "POST",
      body: JSON.stringify({ change: { scope: "one", target: "worker", model: "coordinator" } }),
    });
    expect(modelResponse.status).toBe(200);
    expect(await (await s.app.request(status, request())).json()).toMatchObject({
      steps: { owner: true, repository: true, providers: true, assignments: true },
      workerAssignmentReady: true,
      nextStep: null,
    });
  });

  it("keeps assignments incomplete while a configured role points to a model with a missing key", async () => {
    const configs = ModelCatalogConfig.parse({
      missing: { adapter: "anthropic", modelId: "first", apiKeyEnv: "MISSING_KEY" },
      present: { adapter: "anthropic", modelId: "second", apiKeyEnv: "PRESENT_KEY" },
    });
    const env = { PRESENT_KEY: ["fixture", "key"].join("-") };
    const fakeFetch = vi.fn<typeof fetch>();
    const s = fixture(
      { credentialStatus: () => providerCredentialStatus(configs, env) },
      {
        models: modelCatalog(configs, { env, fetch: fakeFetch }),
        defaults: { coordinator: "missing", orchestrator: "present" },
      },
    );
    s.engine.board.setProjectRepository(s.projectId, { repo: "org/demo", baseBranch: "main" });
    s.engine.changeModelAssignments(s.projectId, s.ownerId, {
      scope: "one",
      target: "worker",
      model: "present",
    });
    expect(await (await s.app.request(s.status, request())).json()).toMatchObject({
      chatReady: { coordinator: false, orchestrator: true },
      nextStep: "assignments",
      steps: { assignments: false, providers: true },
      workerRoleConfigured: true,
    });
    const catalog = await s.app.request(`/api/projects/${s.projectId}/models`, request());
    expect(await catalog.json()).toMatchObject({
      models: [
        { name: "missing", available: false, unavailableReason: "missing_api_key" },
        { name: "present", available: true },
      ],
    });
    s.engine.changeModelAssignments(s.projectId, s.ownerId, {
      scope: "one",
      target: "coordinator",
      model: "present",
    });
    expect(await (await s.app.request(s.status, request())).json()).toMatchObject({
      nextStep: null,
    });
    expect(fakeFetch).not.toHaveBeenCalled();
  });

  it("publishes plan status for setup without exposing keys or attempting fetch", async () => {
    const configs = ModelCatalogConfig.parse({
      disabled: { adapter: "zai-coding-plan", modelId: "glm-5.3" },
      missing: { adapter: "minimax-m-plan", modelId: "MiniMax-M4" },
    });
    const fixtureKey = ["synthetic", "credential"].join("-");
    const env = {
      COW_PLAN_PRESETS_ENABLED: "minimax-m-plan",
      ZAI_CODING_PLAN_API_KEY: fixtureKey,
    };
    const fetch = vi.fn<typeof globalThis.fetch>();
    const s = fixture(
      { credentialStatus: () => providerCredentialStatus(configs, env) },
      {
        models: modelCatalog(configs, { env, fetch }),
        defaults: { coordinator: "disabled", orchestrator: "missing" },
      },
    );
    const status = await (await s.app.request(s.status, request())).text();
    expect(status).not.toContain(fixtureKey);
    expect(JSON.parse(status)).toMatchObject({
      steps: { providers: false },
      chatReady: { coordinator: false, orchestrator: false },
      providers: [
        {
          envName: "MINIMAX_M_PLAN_API_KEY",
          present: false,
          plan: { id: "minimax-m-plan", enabled: true },
        },
        {
          envName: "ZAI_CODING_PLAN_API_KEY",
          present: true,
          plan: {
            id: "zai-coding-plan",
            enabled: false,
            termsURL: "https://docs.z.ai/legal-agreement/subscription-terms",
          },
        },
      ],
    });
    const catalog = await s.app.request(`/api/projects/${s.projectId}/models`, request());
    expect(await catalog.json()).toMatchObject({
      models: [
        { name: "disabled", available: false, unavailableReason: "plan_preset_disabled" },
        { name: "missing", available: false, unavailableReason: "missing_api_key" },
      ],
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("allows updating only the owner's display name and never echoes unexpected fields", async () => {
    const s = fixture();
    s.engine.board.setPersonDisplayName(s.ownerId, "");
    expect(await (await s.app.request(s.status, request())).json()).toMatchObject({
      steps: { owner: false },
      nextStep: "owner",
    });
    const saved = await s.app.request(
      s.owner,
      request(OWNER_TOKEN, { displayName: "  Workspace owner  " }),
    );
    expect(saved.status).toBe(200);
    expect(await saved.json()).toEqual({ displayName: "Workspace owner" });
    expect(s.engine.board.getActor(s.ownerId)?.displayName).toBe("Workspace owner");
    const invalid = await s.app.request(
      s.owner,
      request(OWNER_TOKEN, { displayName: "A name", ["secret-" + "field"]: "secret-value" }),
    );
    expect(invalid.status).toBe(400);
    expect(await invalid.text()).not.toContain("secret");
    expect(s.engine.board.getActor(s.ownerId)?.displayName).toBe("Workspace owner");
  });

  it("exposes just credential env names and presence, with no values or extra metadata", async () => {
    const fakeValue = ["AKIA", "ABCDEFGHIJKLMNOP"].join("");
    const s = fixture({
      credentialStatus: () => [
        { envName: "DEMO_KEY", present: true, rawValue: fakeValue, length: fakeValue.length },
        { envName: "MISSING_KEY", present: false },
        { envName: "not a variable", present: true },
        { envName: "COW_OWNER_TOKEN", present: true },
      ],
    });
    const response = await s.app.request(s.status, request());
    expect(response.headers.get("cache-control")).toBe("no-store");
    const text = await response.text();
    expect(text).not.toContain(fakeValue);
    expect(JSON.parse(text)).toMatchObject({ steps: { providers: true } });
    expect(JSON.parse(text).providers).toEqual([
      { envName: "DEMO_KEY", present: true },
      { envName: "MISSING_KEY", present: false },
    ]);
  });

  it("derives only effective catalog apiKeyEnv names and presence without loading a provider", () => {
    const configs = ModelCatalogConfig.parse({
      first: { adapter: "anthropic", modelId: "first" },
      same: { adapter: "anthropic", modelId: "second" },
      custom: { adapter: "openai-compatible", modelId: "text", apiKeyEnv: "custom_Key" },
      blank: { adapter: "openai-compatible", modelId: "text", apiKeyEnv: "BLANK_KEY" },
      keyless: { adapter: "llamacpp", modelId: "local" },
    });
    const value = ["AKIA", "ABCDEFGHIJKLMNOP"].join("");
    expect(
      providerCredentialStatus(configs, { ANTHROPIC_API_KEY: value, BLANK_KEY: "  " }),
    ).toEqual([
      { envName: "ANTHROPIC_API_KEY", present: true },
      { envName: "BLANK_KEY", present: false },
      { envName: "custom_Key", present: false },
    ]);
  });

  it("reports the host is not connected and does not save when the reader has not been wired", async () => {
    const s = fixture();
    const before = s.engine.board.getProject(s.projectId)?.settings;
    const response = await s.app.request(
      s.repo,
      request(OWNER_TOKEN, { repo: "org/demo", baseBranch: "main" }),
    );
    expect(response.status).toBe(502);
    expect(await response.json()).toMatchObject({
      error: { message: expect.stringContaining("not connected yet") },
    });
    expect(s.engine.board.getProject(s.projectId)?.settings).toEqual(before);
  });

  it("opens setup with only a keyless model and defers but never saves an unverified repository", async () => {
    const configs = ModelCatalogConfig.parse({
      local: { adapter: "llamacpp", modelId: "local" },
    });
    const fakeFetch = vi.fn<typeof fetch>();
    const s = fixture(
      { credentialStatus: () => providerCredentialStatus(configs, {}) },
      {
        models: modelCatalog(configs, { env: {}, fetch: fakeFetch }),
        defaults: { coordinator: "local", orchestrator: "local" },
      },
    );
    const before = s.engine.board.getProject(s.projectId)?.settings;
    expect(await (await s.app.request(s.status, request())).json()).toMatchObject({
      nextStep: null,
      repositoryDeferred: true,
      steps: { owner: true, repository: true, providers: true, assignments: true },
      workerAssignmentReady: false,
      repository: null,
      providers: [],
    });
    s.engine.changeModelAssignments(s.projectId, s.ownerId, {
      scope: "one",
      target: "worker",
      model: "local",
    });
    expect(await (await s.app.request(s.status, request())).json()).toMatchObject({
      nextStep: null,
      repositoryDeferred: true,
      steps: { owner: true, repository: true, providers: true, assignments: true },
      workerAssignmentReady: true,
    });
    const rejected = await s.app.request(
      s.repo,
      request(OWNER_TOKEN, { repo: "org/demo", baseBranch: "main" }),
    );
    expect(rejected.status).toBe(502);
    expect(s.engine.board.getProject(s.projectId)?.settings).toEqual(before);
    expect(fakeFetch).not.toHaveBeenCalled();
  });

  it("allows Board reads without a Worker role but refuses delegation without mutations", async () => {
    const workers = new FakeWorkers();
    const engine = new Engine({
      databasePath: ":memory:",
      models: { ready: { model: scriptedModel([]).model } },
      defaults: { coordinator: "ready", orchestrator: "ready" },
      workers,
      repo: new FakeRepo(),
    });
    engines.push(engine);
    const owner = engine.addPerson({ handle: "fixture", displayName: "Workspace owner" });
    const project = engine.createProject({ key: "APP", name: "Project", ownerId: owner.id });
    const issue = engine.board.createIssue(
      { projectId: project.id, title: "Existing issue", threadId: null },
      { actor: { kind: "human", id: owner.id }, trust: "principal", threadId: null },
    );
    const app = createApi(engine, { tokens: [{ token: OWNER_TOKEN, personId: owner.id }] });
    const status = await app.request(`/api/setup/status?projectId=${project.id}`, request());
    expect(await status.json()).toMatchObject({
      nextStep: null,
      steps: { owner: true, repository: true, providers: true, assignments: true },
      workerRoleConfigured: false,
      workerAssignmentReady: false,
    });
    const board = await app.request(`/api/projects/${project.id}/issues`, request());
    expect(board.status).toBe(200);
    expect(await board.json()).toMatchObject({ issues: [{ id: issue.id }] });
    const before = engine.log.list({ projectId: project.id });
    const rejected = await app.request(`/api/issues/${issue.id}`, {
      ...request(OWNER_TOKEN, { delegateId: owner.id, description: "Do not save." }),
      method: "PATCH",
    });
    expect(rejected.status).toBe(404);
    expect(engine.board.getIssue(issue.id)).toEqual(issue);
    expect(engine.board.listSessions(issue.id)).toEqual([]);
    expect(engine.log.list({ projectId: project.id })).toEqual(before);
    expect(workers.started).toEqual([]);
  });

  it("does not treat credential metadata as an available model", async () => {
    const configs = ModelCatalogConfig.parse({
      missing: { adapter: "anthropic", modelId: "remote", apiKeyEnv: "REQUIRED_KEY" },
    });
    const fakeFetch = vi.fn<typeof fetch>();
    const s = fixture(
      { credentialStatus: () => [{ envName: "OTHER_KEY", present: true }] },
      {
        models: modelCatalog(configs, { env: {}, fetch: fakeFetch }),
        defaults: { coordinator: "missing", orchestrator: "missing" },
      },
    );
    expect(await (await s.app.request(s.status, request())).json()).toMatchObject({
      nextStep: "providers",
      repositoryDeferred: true,
      steps: { repository: true, providers: false },
      providers: [{ envName: "OTHER_KEY", present: true }],
    });
    expect(fakeFetch).not.toHaveBeenCalled();
  });

  it("does not change repository settings when the branch is missing or verification throws", async () => {
    const fakeValue = ["AKIA", "ABCDEFGHIJKLMNOP"].join("");
    const probe = vi
      .fn<NonNullable<SetupOptions["branchHead"]>>()
      .mockResolvedValueOnce("a".repeat(40))
      .mockResolvedValueOnce(null)
      .mockRejectedValueOnce(new Error(fakeValue))
      .mockResolvedValueOnce("not a commit");
    const s = fixture({ branchHead: probe });
    const save = (baseBranch: string) =>
      s.app.request(s.repo, request(OWNER_TOKEN, { repo: "org/demo", baseBranch }));
    expect((await save("main")).status).toBe(200);
    expect((await save("missing")).status).toBe(404);
    const error = await save("network");
    expect(error.status).toBe(502);
    expect(await error.text()).not.toContain(fakeValue);
    expect((await save("malformed")).status).toBe(502);
    expect(s.engine.board.getProject(s.projectId)?.settings).toEqual({
      repo: "org/demo",
      baseBranch: "main",
      baseHead: "a".repeat(40),
    });
  });

  it.each([false, true])(
    "does not let an older lookup overwrite newer repository settings (same repository and branch: %s)",
    async (same) => {
      const firstStarted = deferred<void>();
      const secondStarted = deferred<void>();
      const first = deferred<string>();
      const second = deferred<string>();
      const probe = vi
        .fn<NonNullable<SetupOptions["branchHead"]>>()
        .mockImplementationOnce(() => {
          firstStarted.resolve();
          return first.promise;
        })
        .mockImplementationOnce(() => {
          secondStarted.resolve();
          return second.promise;
        });
      const s = fixture({ branchHead: probe });
      const older = { repo: "org/demo", baseBranch: "main" };
      const newer = same ? older : { repo: "org/other", baseBranch: "release/new" };
      s.engine.board.setProjectRepository(s.projectId, { ...older, baseHead: "c".repeat(40) });
      const oldRequest = s.app.request(s.repo, request(OWNER_TOKEN, older));
      await firstStarted.promise;
      const newRequest = s.app.request(s.repo, request(OWNER_TOKEN, newer));
      await secondStarted.promise;

      const newHead = "b".repeat(40);
      second.resolve(newHead);
      const saved = await newRequest;
      expect(saved.status).toBe(200);
      expect(await saved.json()).toEqual(newer);
      first.resolve("a".repeat(40));
      const late = await oldRequest;
      expect(late.status).toBe(409);
      expect(await late.json()).toMatchObject({ error: { code: "conflict" } });
      expect(s.engine.board.getProject(s.projectId)?.settings).toEqual({
        ...newer,
        baseHead: newHead,
      });
    },
  );

  it("keeps normal sequential repository saves and their verified heads", async () => {
    const probe = vi
      .fn<NonNullable<SetupOptions["branchHead"]>>()
      .mockResolvedValueOnce("a".repeat(40))
      .mockResolvedValueOnce("b".repeat(64));
    const s = fixture({ branchHead: probe });
    const save = (baseBranch: string) =>
      s.app.request(s.repo, request(OWNER_TOKEN, { repo: "org/demo", baseBranch }));
    expect((await save("main")).status).toBe(200);
    expect(s.engine.board.getProject(s.projectId)?.settings).toEqual({
      repo: "org/demo",
      baseBranch: "main",
      baseHead: "a".repeat(40),
    });
    expect((await save("release/new")).status).toBe(200);
    expect(probe.mock.calls).toEqual([
      ["org/demo", "main"],
      ["org/demo", "release/new"],
    ]);
    expect(s.engine.board.getProject(s.projectId)?.settings).toEqual({
      repo: "org/demo",
      baseBranch: "release/new",
      baseHead: "b".repeat(64),
    });
  });

  it("rejects credentials, untrusted repository addresses, and invalid refs before the read", async () => {
    const probe = vi.fn(async () => "a".repeat(40));
    const s = fixture({ branchHead: probe });
    const before = s.engine.board.getProject(s.projectId)?.settings;
    for (const invalid of [
      { repo: "org/demo", baseBranch: "main", token: "not a valid field" },
      { repo: "https://example.test/org/demo", baseBranch: "main" },
      { repo: "org/..", baseBranch: "main" },
      { repo: "org/demo", baseBranch: "release/../main" },
      { repo: "org/demo", baseBranch: "refs/heads/main" },
      { repo: "org/demo", baseBranch: "wrong.lock" },
    ]) {
      expect((await s.app.request(s.repo, request(OWNER_TOKEN, invalid))).status).toBe(400);
    }
    expect(probe).not.toHaveBeenCalled();
    expect(s.engine.board.getProject(s.projectId)?.settings).toEqual(before);
  });
});

it("opens ready setup independently of a hung protection lookup and coalesces authorized reads", async () => {
  let finish: (
    result: Awaited<ReturnType<NonNullable<SetupOptions["defaultBranchProtection"]>>>,
  ) => void = () => {
    throw new Error("Missing fixture resolver.");
  };
  const lookup = new Promise<
    Awaited<ReturnType<NonNullable<SetupOptions["defaultBranchProtection"]>>>
  >((resolve) => {
    finish = resolve;
  });
  const probe = vi.fn<NonNullable<SetupOptions["defaultBranchProtection"]>>(() => lookup);
  const s = fixture({ branchHead: async () => "a".repeat(40), defaultBranchProtection: probe });
  expect(
    (
      await s.app.request(
        s.repo,
        request(OWNER_TOKEN, { repo: "acme/app", baseBranch: "integration" }),
      )
    ).status,
  ).toBe(200);
  const path = `/api/projects/${s.projectId}/setup/repository-protection`;
  expect((await s.app.request(path, request(OTHER_TOKEN))).status).toBe(404);
  expect(probe).not.toHaveBeenCalled();

  const member = vi.spyOn(s.engine.board, "getProject");
  try {
    const first = s.app.request(path, request());
    const second = s.app.request(path, request());
    await vi.waitFor(() => expect(member).toHaveBeenCalledTimes(2));
    const ready = await s.app.request(s.status, request());
    expect(ready.status).toBe(200);
    const status = await ready.json();
    expect(status).toMatchObject({
      nextStep: null,
      repositoryProtectionAvailable: true,
      repository: { repo: "acme/app", baseBranch: "integration" },
    });
    expect(status).not.toHaveProperty("repositoryProtection");
    expect(probe).toHaveBeenCalledExactlyOnceWith("acme/app");

    const protection = {
      status: "protected",
      branch: "release/current",
      pullRequestRequired: true,
      forcePushBlocked: null,
      bypassVisibility: "exceptions_visible",
    } as const;
    const upstream = {
      ...protection,
      rules: ["private actor"],
      privateDiagnostic: "private placeholder",
    };
    finish(upstream);
    for (const response of await Promise.all([first, second])) {
      expect(response.status).toBe(200);
      expect(response.headers.get("Cache-Control")).toBe("no-store");
      expect(await response.json()).toEqual({
        repo: "acme/app",
        protection,
        checkedAt: expect.any(String),
      });
    }
  } finally {
    finish({ status: "unknown", reason: "host_unavailable" });
    member.mockRestore();
  }
});

it("shares normalized repository protection across owners but isolates distinct repositories", async () => {
  const lookup =
    deferred<Awaited<ReturnType<NonNullable<SetupOptions["defaultBranchProtection"]>>>>();
  const protection = {
    status: "protected",
    branch: "actual/default",
    pullRequestRequired: true,
    forcePushBlocked: null,
    bypassVisibility: "unknown",
  } as const;
  const probe = vi
    .fn<NonNullable<SetupOptions["defaultBranchProtection"]>>()
    .mockImplementationOnce(() => lookup.promise)
    .mockResolvedValue(protection);
  const s = fixture({ branchHead: async () => "a".repeat(40), defaultBranchProtection: probe });
  const other = s.engine.createProject({
    key: "OTHER",
    name: "Other project",
    ownerId: s.outsider.id,
  });
  const different = s.engine.createProject({
    key: "DISTINCT",
    name: "Distinct repository",
    ownerId: s.ownerId,
  });
  const primaryEndpoint = `${s.repo}-protection`;
  const otherRepo = `/api/projects/${other.id}/setup/repository`;
  const otherEndpoint = `${otherRepo}-protection`;
  const differentRepo = `/api/projects/${different.id}/setup/repository`;
  const setRepo = (path: string, repo: string, token = OWNER_TOKEN) =>
    s.app.request(path, request(token, { repo, baseBranch: "project-base" }));
  expect((await setRepo(s.repo, "Acme/App")).status).toBe(200);
  expect((await setRepo(otherRepo, "acme/app", OTHER_TOKEN)).status).toBe(200);
  expect((await setRepo(differentRepo, "acme/other")).status).toBe(200);
  const time = vi.spyOn(Date, "now").mockReturnValue(1_700_000_000_000);
  try {
    const first = s.app.request(primaryEndpoint, request());
    await vi.waitFor(() => expect(probe).toHaveBeenCalledExactlyOnceWith("Acme/App"));
    expect((await setRepo(s.repo, "acme/app")).status).toBe(200);
    const sameProject = s.app.request(primaryEndpoint, request());
    const otherProject = s.app.request(otherEndpoint, request(OTHER_TOKEN));
    const separate = await s.app.request(`${differentRepo}-protection`, request());
    expect(await separate.json()).toMatchObject({ repo: "acme/other", protection });
    expect(probe.mock.calls).toEqual([["Acme/App"], ["acme/other"]]);

    const outsider = await s.app.request(primaryEndpoint, request(OTHER_TOKEN));
    const missing = await s.app.request(
      primaryEndpoint.replace(s.projectId, "missing"),
      request(OTHER_TOKEN),
    );
    expect(outsider.status).toBe(404);
    expect(missing.status).toBe(404);
    expect(await outsider.text()).toBe(await missing.text());

    lookup.resolve(protection);
    expect(await (await first).json()).toMatchObject({ repo: "Acme/App", protection });
    expect(await (await sameProject).json()).toMatchObject({ repo: "acme/app", protection });
    const shared = {
      repo: "acme/app",
      protection,
      checkedAt: "2023-11-14T22:13:20.000Z",
    };
    expect(await (await otherProject).json()).toEqual(shared);

    time.mockReturnValue(1_700_000_044_999);
    expect(await (await s.app.request(primaryEndpoint, request())).json()).toEqual(shared);
    expect(await (await s.app.request(otherEndpoint, request(OTHER_TOKEN))).json()).toEqual(shared);
    expect((await s.app.request(primaryEndpoint, request(OTHER_TOKEN))).status).toBe(404);
    expect(probe).toHaveBeenCalledTimes(2);

    time.mockReturnValue(1_700_000_045_000);
    const refreshed = await s.app.request(primaryEndpoint, request());
    expect(refreshed.status).toBe(200);
    expect((await refreshed.json()).checkedAt).toBe("2023-11-14T22:14:05.000Z");
    expect(probe).toHaveBeenCalledTimes(3);
  } finally {
    lookup.resolve(protection);
    time.mockRestore();
  }
});

it("normalizes unsupported or failed protection responses without exposing raw host diagnostics", async () => {
  const probe = vi.fn<NonNullable<SetupOptions["defaultBranchProtection"]>>();
  const s = fixture({ branchHead: async () => "a".repeat(40), defaultBranchProtection: probe });
  expect(
    (
      await s.app.request(
        s.repo,
        request(OWNER_TOKEN, { repo: "acme/app", baseBranch: "integration" }),
      )
    ).status,
  ).toBe(200);
  const path = `/api/projects/${s.projectId}/setup/repository-protection`;
  probe.mockResolvedValueOnce({ status: "unknown", reason: "access_unavailable" });
  probe.mockRejectedValueOnce(new Error("Private fixture failure."));
  probe.mockResolvedValueOnce({ status: "unknown", reason: "default_branch_changed" });
  probe.mockResolvedValueOnce({
    status: "protected",
    branch: "invalid branch",
    pullRequestRequired: null,
    forcePushBlocked: null,
    bypassVisibility: "unknown",
  });
  for (const reason of [
    "access_unavailable",
    "host_unavailable",
    "default_branch_changed",
    "incomplete",
  ]) {
    const result = await s.app.request(path, request());
    expect(result.status).toBe(200);
    expect(await result.json()).toEqual({
      repo: "acme/app",
      protection: { status: "unknown", reason },
      checkedAt: expect.any(String),
    });
  }
});

it.each(["release+stable", "릴리스/안정"])(
  "returns the exact host-valid default branch %s rather than the base configuration",
  async (branch) => {
    const protection = {
      status: "protected",
      branch,
      pullRequestRequired: true,
      forcePushBlocked: null,
      bypassVisibility: "unknown",
    } as const;
    const s = fixture({
      branchHead: async () => "a".repeat(40),
      defaultBranchProtection: async () => protection,
    });
    expect(
      (
        await s.app.request(
          s.repo,
          request(OWNER_TOKEN, {
            repo: "acme/app",
            baseBranch: "different-base",
          }),
        )
      ).status,
    ).toBe(200);
    const result = await s.app.request(
      `/api/projects/${s.projectId}/setup/repository-protection`,
      request(),
    );
    expect(result.status).toBe(200);
    expect(await result.json()).toEqual({
      repo: "acme/app",
      protection,
      checkedAt: expect.any(String),
    });
  },
);
