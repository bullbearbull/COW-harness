import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { devNull, tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { wrapLanguageModel } from "ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MergeNoEffectError } from "../../../packages/repo-host/src/errors.js";
import { createApi } from "../src/api/app.js";
import { ReadOwnership, ReadOwnershipLost } from "../src/db/read-ownership.js";
import { Engine, type EngineOptions } from "../src/engine.js";
import { credentialEnvError } from "../src/models/credentials.js";
import { unconnectedRepo, WorkerStartRejected } from "../src/ports.js";
import { configuredRepoHost } from "../src/repositories/configured-host.js";
import { effectKey } from "../src/repositories/tools.js";
import { ActorHandleConflict } from "../src/tools/errors.js";
import {
  configureRunner,
  configureWriteRunner,
  missingRunnerCredentialGateway,
  observeRunnerHealth,
  probeRunner,
  type RunnerHealth,
  RunnerReadOnlyWorkspace,
  requireReadOnlyWorker,
  resolveReadHead,
  validateBundledComposeRunner,
} from "../src/workers/runner-workspace.js";
import { FakeRepo, openThread, scriptedModel, setup, testRole } from "./helpers.js";

const HEAD = "a".repeat(40);
const RUNNER_TOKEN = "unit-test-placeholder-only";
const READ_TOKEN = "different-read-only-placeholder";
const GITHUB_TOKEN = "placeholder-for-test-only";
const runnerEnv = {
  COW_RUNNER_URL: "https://runner.example.invalid",
  COW_RUNNER_TOKEN: RUNNER_TOKEN,
  COW_RUNNER_READ_TOKEN: READ_TOKEN,
};
const githubEnv = {
  COW_REPO_HOST: "github",
  COW_REPO_OWNER: "Example",
  COW_REPO_NAME: "Fixture",
  COW_GITHUB_TOKEN: GITHUB_TOKEN,
};

function latch<T>() {
  let resolve: (value: T) => void = () => {};
  const promise = new Promise<T>((finish) => {
    resolve = finish;
  });
  return { promise, resolve };
}

const engines: Engine[] = [];
afterEach(() => {
  for (const engine of engines.splice(0)) engine.close();
  vi.useRealTimers();
});

describe("actor handle conflicts", () => {
  it("reports the existing kind when a person or Worker would reuse a handle", () => {
    const { engine } = setup();
    engines.push(engine);
    expect(() => engine.addPerson({ handle: "worker", displayName: "Person" })).toThrow(
      expect.objectContaining({
        error: {
          code: "conflict",
          message: 'Handle "worker" is already used by a Worker.',
          retryable: false,
        },
        existingKind: "worker",
      }),
    );
    const distinct = engine.addPerson({ handle: "Worker ", displayName: "Person" });
    expect(distinct.handle).toBe("Worker ");
    engine.addPerson({ handle: "search", displayName: "Person" });
    expect(() => engine.addWorker(testRole("search"))).toThrow(
      expect.objectContaining({
        error: {
          code: "conflict",
          message: 'Handle "search" is already used by a person.',
          retryable: false,
        },
        existingKind: "human",
      }),
    );
  });

  it("reports generated Coordinator collisions without leaving a partial project", () => {
    const { engine, ownerId } = setup();
    engines.push(engine);
    engine.addPerson({ handle: "coordinator-qa", displayName: "Person" });
    const create = () => engine.createProject({ key: "QA", name: "QA", ownerId });
    expect(create).toThrow(ActorHandleConflict);
    expect(create).toThrow('Handle "coordinator-qa" is already used by a person.');
    expect(engine.board.listProjects().map(({ key }) => key)).toEqual(["APP"]);
    expect(() => engine.addPerson({ handle: "coordinator-app", displayName: "Person" })).toThrow(
      'Handle "coordinator-app" is already used by a Coordinator.',
    );
  });

  it.each([
    {
      owner: "worker",
      key: "CLI",
      setting: "COW_OWNER_HANDLE",
      message: 'Handle "worker" is already used by a Worker.',
    },
    {
      owner: "jane",
      key: "CLI",
      setting: "COW_PROJECT_KEY",
      message: 'Handle "coordinator-cli" is already used by a person.',
    },
  ])(
    "reports a single actionable startup error for $setting",
    async ({ owner, key, setting, message }) => {
      const dir = await mkdtemp(join(tmpdir(), "cow-handles-"));
      try {
        const databasePath = join(dir, "board.sqlite");
        const { engine } = setup({ databasePath });
        try {
          engine.addPerson({ handle: "coordinator-cli", displayName: "Person" });
        } finally {
          await engine.close();
        }

        // Exercise the real startup module without a cold Node/tsx process racing the test clock.
        vi.resetModules();
        const previousEnv = process.env;
        const exited = new Error("Fixture process exit");
        const exit = vi.spyOn(process, "exit").mockImplementation(() => {
          throw exited;
        });
        const stderr = vi.spyOn(console, "error").mockImplementation(() => {});
        const stdout = vi.spyOn(console, "log").mockImplementation(() => {});
        const serve = vi.fn(() => {
          throw new Error("Unexpected startup listener");
        });
        vi.doMock("@hono/node-server", () => ({ serve }));
        try {
          process.env = {
            COW_DATABASE: databasePath,
            COW_MODELS: JSON.stringify({ fixture: { adapter: "anthropic", modelId: "fixture" } }),
            COW_COORDINATOR_MODEL: "fixture",
            COW_OWNER_HANDLE: owner,
            COW_OWNER_TOKEN: "fixture-placeholder-never-used",
            COW_PROJECT_KEY: key,
          };
          await expect(import("../src/main.js")).rejects.toBe(exited);
          expect(exit.mock.calls).toEqual([[1]]);
          expect(stderr.mock.calls).toEqual([
            [`${message} Set ${setting} to a value that does not collide.`],
          ]);
          expect(stdout.mock.calls.flat().join("\n")).not.toContain("engine listening");
          expect(serve).not.toHaveBeenCalled();
        } finally {
          process.env = previousEnv;
          exit.mockRestore();
          stderr.mockRestore();
          stdout.mockRestore();
          vi.doUnmock("@hono/node-server");
          vi.resetModules();
        }
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  );
});

describe("runner startup wiring", () => {
  it("allows the absent runner, rejects a partial or invalid pair, and opts into private HTTP explicitly", () => {
    expect(configureRunner({})).toEqual({ client: undefined, probe: undefined, writes: true });
    expect(configureRunner({ COW_WORKER_WRITES: "0" }).writes).toBe(false);
    expect(configureRunner({ COW_WORKER_WRITES: "" }).writes).toBe(false);
    const unreadable = Object.defineProperty({}, "COW_RUNNER_TOKEN", {
      get() {
        throw new Error("The API must not read the full credential.");
      },
    });
    expect(configureRunner(unreadable).client).toBeUndefined();
    expect(() => configureRunner({ ...runnerEnv, COW_RUNNER_READ_TOKEN: "too short" })).toThrow(
      "24",
    );
    expect(() =>
      configureRunner({
        ...runnerEnv,
        COW_RUNNER_URL: `https://user:${RUNNER_TOKEN}@runner.example.invalid`,
      }),
    ).toThrow(/^COW_RUNNER_URL must be a valid HTTP\(S\) runner address/u);
    expect(() => configureRunner({ ...runnerEnv, COW_RUNNER_URL: "http://runner:8788" })).toThrow(
      "COW_RUNNER_ALLOW_PRIVATE_NETWORK",
    );
    expect(() =>
      configureRunner({
        ...runnerEnv,
        COW_RUNNER_URL: "http://runner:8788",
        COW_RUNNER_ALLOW_PRIVATE_NETWORK: "1",
      }),
    ).toThrow("COW_RUNNER_ALLOW_PLAINTEXT_TRAFFIC");
    expect(
      configureRunner({
        ...runnerEnv,
        COW_RUNNER_URL: "http://runner:8788",
        COW_RUNNER_ALLOW_PLAINTEXT_TRAFFIC: "1",
        COW_RUNNER_ALLOW_PRIVATE_NETWORK: "1",
      }).client,
    ).toBeDefined();
    expect(() => configureRunner({ ...runnerEnv, COW_WORKER_WRITES: "yes" })).toThrow(
      "must be 0 or 1",
    );
  });

  it("starts without a read credential and reports a safe disabled reason", async () => {
    const env = Object.defineProperty(
      { COW_RUNNER_URL: runnerEnv.COW_RUNNER_URL, COW_WORKER_WRITES: "1" },
      "COW_RUNNER_TOKEN",
      {
        get() {
          throw new Error("The API must not read the full credential.");
        },
      },
    );
    const request = vi.fn<typeof globalThis.fetch>();
    const { client, probe } = configureRunner(env, request);
    expect(client).toBeUndefined();
    await expect(probe?.()).resolves.toEqual({
      status: "unavailable",
      reason: "missing_read_credential",
    });
    expect(request).not.toHaveBeenCalled();
  });

  it("keeps health checking while the probe is unresolved, then publishes the safe outcome", async () => {
    const probe = latch<RunnerHealth>();
    const health = observeRunnerHealth(() => probe.promise);
    const checking = health.check();
    expect(health.current()).toEqual({ status: "checking" });
    const ready = { status: "ready", readOnlyWorkspaces: true } as const;
    probe.resolve(ready);
    await expect(checking).resolves.toEqual(ready);
    expect(health.current()).toEqual(ready);
    const failed = observeRunnerHealth(async () => {
      throw new Error("sensitive fixture");
    });
    await expect(failed.check()).resolves.toEqual({
      status: "unavailable",
      reason: "probe_failed",
    });
  });

  it("rejects non-private plaintext startup even if the read token is absent", () => {
    const absent = {
      COW_RUNNER_URL: "http://public.example.invalid",
      COW_RUNNER_ALLOW_PLAINTEXT_TRAFFIC: "1",
      COW_RUNNER_ALLOW_PRIVATE_NETWORK: "1",
    };
    expect(() => configureRunner(absent)).toThrow(/Use HTTPS/u);
    expect(() => configureRunner({ ...absent, COW_RUNNER_READ_TOKEN: READ_TOKEN })).toThrow(
      /Use HTTPS/u,
    );
  });

  it("rejects write reservations for human and tool dispatch when the read credential is absent", async () => {
    const s = setup({
      workers: missingRunnerCredentialGateway(true),
      models: {
        coordinator: { model: scriptedModel([]).model },
        orchestrator: { model: scriptedModel([]).model },
        "test-model": { model: scriptedModel([]).model },
      },
    });
    engines.push(s.engine);
    const { call, thread } = await openThread(s);
    const meta = {
      actor: { kind: "human" as const, id: s.ownerId },
      trust: "principal" as const,
      threadId: thread.id,
    };
    const issue = s.engine.board.createIssue(
      { projectId: s.projectId, threadId: thread.id, title: "Fixture" },
      meta,
    );
    const api = createApi(s.engine, { tokens: [{ token: "api-fixture", personId: s.ownerId }] });
    const response = await api.request(`/api/issues/${issue.id}`, {
      method: "PATCH",
      headers: { authorization: "Bearer api-fixture", "content-type": "application/json" },
      body: JSON.stringify({ delegateId: s.workerId }),
    });
    expect(response.status).toBe(403);
    const tool = await s.engine.tools.run(
      call,
      "worker_call",
      {
        issueId: issue.id,
        role: "worker",
        directive: "Apply fixture edit.",
        reason: "Fixture Worker can carry out the changes.",
      },
      "missing_credential_tool",
    );
    expect(tool).toMatchObject({
      ok: false,
      error: { code: "forbidden", message: expect.stringContaining("does not support") },
    });
    expect(s.engine.board.listSessions(issue.id)).toEqual([]);
  });

  it.each([false, true])("selects only the read bearer (write opt-in: %s)", async (writes) => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () =>
      Response.json({ result: {}, detachedHead: HEAD }),
    );
    const { client } = configureRunner(
      { ...runnerEnv, COW_WORKER_WRITES: writes ? "1" : "0" },
      fetch,
    );
    await client?.call({
      issueId: "iss_fixture",
      sessionId: "ses_fixture",
      input: {},
      tool: "git_status",
      expectedDetachedHead: HEAD,
    });
    expect(fetch).toHaveBeenCalledExactlyOnceWith(
      `${runnerEnv.COW_RUNNER_URL}/v1/tools/git_status`,
      expect.objectContaining({
        headers: expect.objectContaining({
          authorization: `Bearer ${READ_TOKEN}`,
        }),
      }),
    );
  });

  it("probes without sending authentication to the health endpoint, including legacy capability and malformed response", async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json({ ok: true, readOnlyDetachedHead: true }))
      .mockResolvedValueOnce(Response.json({ ok: true }))
      .mockResolvedValueOnce(Response.json({ ok: false }));
    const { probe } = configureRunner(runnerEnv, fetch);
    await expect(probe?.()).resolves.toEqual({ status: "ready", readOnlyWorkspaces: true });
    await expect(probe?.()).resolves.toEqual({ status: "ready", readOnlyWorkspaces: false });
    await expect(probe?.()).resolves.toEqual({ status: "unavailable", reason: "probe_failed" });
    expect(
      fetch.mock.calls.every(
        ([url, options]) =>
          String(url) === `${runnerEnv.COW_RUNNER_URL}/v1/health` &&
          options?.headers === undefined &&
          options?.redirect === "error" &&
          options.signal instanceof AbortSignal,
      ),
    ).toBe(true);
  });

  it("bounds a stalled startup probe even with an uncooperative transport and serves health without sensitive text", async () => {
    vi.useFakeTimers();
    const stalled = probeRunner({ health: () => new Promise(() => {}) }, 25);
    await vi.advanceTimersByTimeAsync(25);
    expect(await stalled).toEqual({ status: "unavailable", reason: "timeout" });
    const { probe } = configureRunner(runnerEnv, async () => {
      throw new Error(`untrusted text ${RUNNER_TOKEN}`);
    });
    const runner = await probe?.();
    if (runner === undefined) throw new Error("Missing runner test configuration.");
    const { engine } = setup();
    engines.push(engine);
    const api = createApi(engine, {
      tokens: [],
      serviceHealth: () => ({ runner, web: { status: "ready" } }),
    });
    const response = await api.request("/api/health");
    expect(response.status).toBe(200);
    const body = await response.text();
    expect(body).not.toContain(RUNNER_TOKEN);
    expect(body).not.toContain(runnerEnv.COW_RUNNER_URL);
    expect(JSON.parse(body)).toEqual({
      ok: true,
      runner: { status: "unavailable", reason: "probe_failed" },
      web: { status: "ready" },
    });
  });
});

describe("scoped repository host wiring", () => {
  it("finds the matching open pull through the scoped configured GET only", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () =>
      Response.json([
        {
          number: 7,
          html_url: "https://github.com/Example/Fixture/pull/7",
          state: "open",
          title: "Fixture",
          body: "Checked.",
          head: { ref: "fixture", repo: { full_name: "Example/Fixture" }, sha: HEAD },
          base: { ref: "main", repo: { full_name: "Example/Fixture" } },
        },
      ]),
    );
    const { repo } = configuredRepoHost(githubEnv, fetch);
    const input = {
      repo: "outside/fixture",
      head: "fixture",
      base: "main",
      title: "Fixture",
      body: "Checked.",
    };
    await expect(repo.findOpenPullRequest?.(input)).rejects.toThrow(
      "outside the configured host scope",
    );
    expect(fetch).not.toHaveBeenCalled();
    await expect(
      repo.findOpenPullRequest?.({ ...input, repo: "example/fixture" }),
    ).resolves.toMatchObject({ number: 7, headSha: HEAD });
    expect(fetch.mock.calls[0]?.[0]).toBe(
      "https://api.github.com/repos/Example/Fixture/pulls?head=Example%3Afixture&base=main&state=open&per_page=100",
    );
  });

  it("forwards the lightweight pull identity only within the configured repository", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () =>
      Response.json({
        number: 7,
        html_url: "https://github.com/Example/Fixture/pull/7",
        state: "open",
        head: { ref: "fixture", repo: { full_name: "Example/Fixture" }, sha: HEAD },
        base: { ref: "main" },
      }),
    );
    const { repo } = configuredRepoHost(githubEnv, fetch);
    await expect(repo.pullRequestIdentity("outside/fixture", 7)).rejects.toThrow(
      "outside the configured host scope",
    );
    expect(fetch).not.toHaveBeenCalled();
    await expect(repo.pullRequestIdentity("example/fixture", 7)).resolves.toMatchObject({
      number: 7,
      headSha: HEAD,
      headRef: "fixture",
      baseRef: "main",
    });
    expect(fetch).toHaveBeenCalledExactlyOnceWith(
      "https://api.github.com/repos/Example/Fixture/pulls/7",
      expect.anything(),
    );
  });
  it("classifies out-of-scope PR mutations as no effect and releases the open claim", async () => {
    const request = vi.fn<typeof globalThis.fetch>();
    const { repo } = configuredRepoHost(githubEnv, request);
    const s = setup({ repo });
    engines.push(s.engine);
    const { call } = await openThread(s);
    const input = {
      repo: "acme/app",
      head: "cow/fix",
      base: "main",
      title: "Fix export",
      body: "Tested export.",
    };
    const key = effectKey("pull-open", s.projectId, input.repo, input.head, input.base);
    const result = await s.engine.tools.run(call, "pr_open", input, "call_outside_pr");
    expect(result).toMatchObject({ ok: false, error: { code: "forbidden" } });
    expect(s.engine.board.getExternal(key)).toBeUndefined();
    expect(() =>
      s.engine.board.setProjectRepository(s.projectId, {
        repo: "Example/Fixture",
        baseBranch: "main",
      }),
    ).not.toThrow();
    await expect(
      repo.mergePullRequest({ repo: input.repo, pr: 1, headSha: HEAD, method: "merge" }),
    ).rejects.toBeInstanceOf(MergeNoEffectError);
    expect(request).not.toHaveBeenCalled();
  });

  it.each([
    [undefined, undefined, "https://api.github.com/graphql"],
    [
      "https://enterprise.example.invalid:8443/git/api/v3/",
      "",
      "https://enterprise.example.invalid:8443/git/api/graphql",
    ],
    [
      "https://enterprise.example.invalid/rest",
      "https://enterprise.example.invalid/custom/graphql",
      "https://enterprise.example.invalid/custom/graphql",
    ],
  ])("uses only the verified GraphQL endpoint for %s", async (api, graphql, expected) => {
    const request = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json({ node_id: "fixture-repository" }))
      .mockResolvedValueOnce(Response.json({ data: { updateRefs: {} } }));
    const { repo } = configuredRepoHost(
      { ...githubEnv, COW_GITHUB_API_URL: api, COW_GITHUB_GRAPHQL_URL: graphql },
      request,
    );
    await expect(
      repo.deleteBranch({ repo: "Example/Fixture", branch: "cow/fixture", sha: HEAD }),
    ).resolves.toBeUndefined();
    expect(request).toHaveBeenNthCalledWith(
      2,
      expected,
      expect.objectContaining({ method: "POST", redirect: "error" }),
    );
  });

  it("gives a no-effect setup hint without dispatching to an unknown custom GraphQL endpoint", async () => {
    const request = vi.fn<typeof globalThis.fetch>();
    const { repo } = configuredRepoHost(
      { ...githubEnv, COW_GITHUB_API_URL: "https://enterprise.example.invalid/rest/api/v3/extra" },
      request,
    );
    await expect(
      repo.deleteBranch({ repo: "Example/Fixture", branch: "cow/fixture", sha: HEAD }),
    ).rejects.toMatchObject({
      name: "BranchDeleteNoEffectError",
      error: { code: "invalid_input", message: expect.stringContaining("COW_GITHUB_GRAPHQL_URL") },
    });
    expect(request).not.toHaveBeenCalled();
  });

  it.each([
    "http://enterprise.example.invalid/graphql",
    "https://user:fixture@enterprise.example.invalid/graphql",
    "https://enterprise.example.invalid:99999/graphql",
    "https://enterprise.example.invalid/graphql?fixture=test",
  ])("rejects nonconforming GraphQL endpoint without leaking its raw value", (graphql) => {
    expect(() => configuredRepoHost({ ...githubEnv, COW_GITHUB_GRAPHQL_URL: graphql })).toThrow(
      /^COW_GITHUB_GRAPHQL_URL must be an HTTPS URL without credentials, query or fragment\.$/u,
    );
  });

  it("refuses an out-of-scope branch deletion as a known no-effect result", async () => {
    const request = vi.fn<typeof globalThis.fetch>();
    const { repo } = configuredRepoHost(githubEnv, request);
    await expect(
      repo.deleteBranch({ repo: "outside/fixture", branch: "cow/fixture", sha: HEAD }),
    ).rejects.toMatchObject({
      name: "BranchDeleteNoEffectError",
      error: { code: "forbidden" },
    });
    expect(request).not.toHaveBeenCalled();
  });

  it("treats an empty GitHub API URL as the official default", () => {
    const { repo } = configuredRepoHost({ ...githubEnv, COW_GITHUB_API_URL: "" });
    expect(repo.repositoryIdentity?.("Example/Fixture")).toMatchObject({ host: "github.com" });
  });

  it("selects GitHub from env, verifies its identity and refuses another repository before any request", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () =>
      Response.json({ object: { sha: HEAD, type: "commit" } }),
    );
    const configured = configuredRepoHost(githubEnv, fetch);
    expect(configured.repository).toBe("Example/Fixture");
    expect(configured.repo.repositoryIdentity?.("example/fixture")).toEqual({
      host: "github.com",
      name: "Example/Fixture",
    });
    await expect(configured.repo.branchHead("example/fixture", "main")).resolves.toBe(HEAD);
    expect(fetch).toHaveBeenCalledWith(
      "https://api.github.com/repos/Example/Fixture/git/ref/heads/main",
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: `Bearer ${GITHUB_TOKEN}` }),
        redirect: "error",
      }),
    );
    await expect(configured.repo.branchHead("outside/fixture", "main")).rejects.toThrow(
      "outside the configured host scope",
    );
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(credentialEnvError("cow_github_token")).toBe(
      "apiKeyEnv must refer to a dedicated model key.",
    );
    const custom = configuredRepoHost(
      { ...githubEnv, COW_GITHUB_API_URL: "https://git.example.invalid/api/v3" },
      fetch,
    );
    expect(custom.repo.repositoryIdentity?.("Example/Fixture")).toMatchObject({
      host: "git.example.invalid",
    });
  });

  it("rejects malformed configuration without printing a credential", () => {
    expect(configuredRepoHost({}).repo).toBe(unconnectedRepo);
    expect(() => configuredRepoHost({ COW_REPO_HOST: "invalid" })).toThrow("github or local-git");
    expect(() => configuredRepoHost({ ...githubEnv, COW_REPO_NAME: "unsafe/path" })).toThrow(
      "COW_REPO_OWNER",
    );
    expect(() => configuredRepoHost({ ...githubEnv, COW_GITHUB_TOKEN: undefined })).toThrow(
      "server environment",
    );
    expect(() =>
      configuredRepoHost({
        ...githubEnv,
        COW_GITHUB_API_URL: `https://user:${GITHUB_TOKEN}@bad.invalid`,
      }),
    ).toThrow(
      /^COW_GITHUB_API_URL must be an HTTPS URL without credentials, query or fragment\.$/u,
    );
    expect(() =>
      configuredRepoHost({
        ...githubEnv,
        COW_REPO_HOST: "local-git",
        COW_LOCAL_GIT_DIR: "../unsafe",
      }),
    ).toThrow("absolute Git directory");
  });

  it("reads a configured local Git directory and refuses all publication without changing refs", async () => {
    const dir = await mkdtemp(join(tmpdir(), "cow-wire-repo-"));
    try {
      const work = join(dir, "source");
      await mkdir(work);
      const git = (...args: string[]) =>
        execFileSync("git", ["-C", work, ...args], {
          encoding: "utf8",
          env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: devNull },
        }).trim();
      git("init", "--quiet", "--initial-branch=main");
      git(
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@example.invalid",
        "commit",
        "--quiet",
        "--allow-empty",
        "-m",
        "Initial fixture",
      );
      const sha = git("rev-parse", "HEAD");
      const { repo } = configuredRepoHost({
        ...githubEnv,
        COW_GITHUB_TOKEN: undefined,
        COW_REPO_HOST: "local-git",
        COW_LOCAL_GIT_DIR: join(work, ".git"),
      });
      expect(repo.repositoryIdentity).toBeUndefined();
      const lookup = {
        repo: "Example/Fixture",
        head: "fixture",
        base: "main",
        title: "Fixture",
        body: "Checked.",
      };
      await expect(repo.findOpenPullRequest?.(lookup)).resolves.toBeNull();
      await expect(
        repo.findOpenPullRequest?.({ ...lookup, repo: "outside/fixture" }),
      ).rejects.toThrow("outside the configured host scope");
      await expect(repo.branchHead("Example/Fixture", "main")).resolves.toBe(sha);
      await expect(repo.branchHead("example/fixture", "main")).rejects.toThrow(
        "outside the configured host scope",
      );
      await expect(
        repo.openPullRequest({
          repo: "Example/Fixture",
          head: "sample",
          base: "main",
          title: "Title",
          body: "Test",
        }),
      ).rejects.toMatchObject({ name: "PullOpenNoEffectError" });
      await expect(
        repo.mergePullRequest({ repo: "Example/Fixture", pr: 1, headSha: sha, method: "squash" }),
      ).rejects.toMatchObject({ name: "MergeNoEffectError" });
      await expect(
        repo.deleteBranch({ repo: "Example/Fixture", branch: "main", sha }),
      ).rejects.toMatchObject({ name: "BranchDeleteNoEffectError" });
      expect(git("rev-parse", "HEAD")).toBe(sha);
      expect(git("for-each-ref", "--format=%(refname)")).toBe("refs/heads/main");
    } finally {
      await rm(dir, { force: true, recursive: true });
    }
  });
});

const prepareInput = {
  sessionId: "ses_fixture",
  issueId: "iss_fixture",
  branch: null,
  baseRef: "main",
};

function workspaceFixture(fetch: typeof globalThis.fetch) {
  const { client, probe } = configureRunner(runnerEnv, fetch);
  if (client === undefined || probe === undefined) throw new Error("Missing runner fixture.");
  return new RunnerReadOnlyWorkspace({ client, probe, readHead: async () => HEAD });
}

describe("runner-backed read-only Workspaces", () => {
  const ownedFixture = () => {
    const model = scriptedModel([
      { text: JSON.stringify({ status: "done", summary: "Read." }) },
    ]).model;
    const prepare = vi.fn(async () => ({ head: HEAD }));
    const engine = new Engine({
      databasePath: ":memory:",
      models: { quiet: { model: scriptedModel([]).model }, "test-model": { model } },
      defaults: { coordinator: "quiet", orchestrator: "quiet" },
      repo: new FakeRepo(),
      readOnlyWorkers: {
        workspace: () => ({
          prepare,
          call: async () => ({}),
          discardPreparation: async () => {},
          stopAll: async () => ({ stopped: 0 }),
        }),
        requireStart: (writes) => requireReadOnlyWorker(writes, false),
      },
    });
    const owner = engine.addPerson({ handle: "fixture", displayName: "Fixture" });
    const project = engine.createProject({ key: "APP", name: "Fixture", ownerId: owner.id });
    const worker = engine.addWorker(
      testRole("explore", {
        limits: { maxRunMinutes: 30, maxSteps: 20, maxConcurrent: 5 },
      }),
    );
    const meta = {
      actor: { kind: "human" as const, id: owner.id },
      trust: "principal" as const,
      threadId: null,
    };
    const issue = (title: string) =>
      engine.board.createIssue({ projectId: project.id, threadId: null, title }, meta);
    return { engine, prepare, project, worker, issue, meta, model };
  };

  it("classifies a rolled-back ownership claim as a confirmed refused start", async () => {
    const { engine, prepare, worker, issue, meta, model } = ownedFixture();
    try {
      const target = issue("Read reservation.");
      const claim = ReadOwnership.prototype.claim;
      vi.spyOn(ReadOwnership.prototype, "claim").mockImplementationOnce(function (
        this: ReadOwnership,
        key,
      ) {
        if (!claim.call(this, key)) throw new Error("Missing temporary claim.");
        throw new Error("Synthetic post-insert claim failure.");
      });
      await expect(engine.prepareIssueDelegate(target, worker.id, meta).run()).rejects.toThrow();
      const [row] = engine.board.listSessions(target.id);
      expect(row?.state).toBe("error");
      expect(
        engine.log.list({ types: ["session.start_unknown", "session.read_runtime_owned"] }),
      ).toEqual([]);
      expect(engine.database.sqlite.prepare("SELECT * FROM read_worker_owner").all()).toEqual([]);
      expect(prepare).not.toHaveBeenCalled();
      expect(model.doGenerateCalls).toHaveLength(0);
    } finally {
      await engine.close();
    }
  });

  it("cannot use approval to start or reclaim a still-pending read Worker", async () => {
    const { engine, prepare, project, worker, issue, meta, model } = ownedFixture();
    try {
      const target = issue("Restarted read reservation.");
      const row = engine.board.createSession(
        {
          issueId: target.id,
          workerId: worker.id,
          roleId: "explore",
          model: "test-model",
          effort: "medium",
          trigger: "delegate",
          directiveCommentId: null,
          writes: false,
          branch: null,
          state: "pending",
        },
        meta,
      );
      const sqlite = engine.database.sqlite;
      const scope = { projectId: project.id, roleId: row.roleId, sessionId: row.id };
      expect(new ReadOwnership(sqlite, "previous", Date.now).claim(scope)).toBeDefined();
      const now = Date.now();
      const current = new ReadOwnership(sqlite, "current", () => now);
      current.recover();
      const ticket = { ...scope, generation: 2, checkpoint: 0 };
      const expired = new ReadOwnership(sqlite, "current", () => now + 15 * 60_000);
      expect(expired.approve(ticket)).toBe(false);
      expect(current.approve({ ...ticket, projectId: "foreign" })).toBe(false);
      expect(current.approve({ ...ticket, roleId: "worker" })).toBe(false);
      expect(current.approve({ ...ticket, generation: 1 })).toBe(false);
      expect(current.approve({ ...ticket, checkpoint: 1 })).toBe(false);
      expect(current.approve(ticket)).toBe(true);
      expect(current.approve(ticket)).toBe(false);
      expect(engine.board.getSession(row.id)?.state).toBe("pending");
      expect(current.claim(scope)).toBeUndefined();
      await expect(
        engine.boardCalls.workers.start({
          sessionId: row.id,
          issueId: target.id,
          workerId: worker.id,
          role: "explore",
          model: "test-model",
          effort: "medium",
          directive: "Fixture read.",
          branch: null,
          baseRef: "main",
        }),
      ).rejects.toBeInstanceOf(WorkerStartRejected);
      await engine.idle();
      expect(prepare).not.toHaveBeenCalled();
      expect(model.doGenerateCalls).toHaveLength(0);

      const fresh = await engine
        .prepareIssueDelegate(issue("New read reservation."), worker.id, meta)
        .run();
      expect(fresh).toMatchObject({ kind: "open", queued: false });
      await vi.waitFor(() =>
        expect(engine.board.getSession(fresh.sessionId)?.state).toBe("complete"),
      );
      expect(prepare).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ sessionId: fresh.sessionId }),
        expect.any(AbortSignal),
      );
      expect(model.doGenerateCalls).toHaveLength(1);
    } finally {
      await engine.close();
    }
  });

  it.each(["ephemeral", "runner"] as const)(
    "refuses a second Engine and approves only after %s read recovery",
    async (mode) => {
      const dir = await mkdtemp(join(tmpdir(), "cow-wire-lease-recovery-"));
      const databasePath = join(dir, "engine.sqlite");
      const fixture = setup({ databasePath });
      let first: Engine | undefined = fixture.engine;
      let second: Engine | undefined;
      try {
        const meta = {
          actor: { kind: "human" as const, id: fixture.ownerId },
          trust: "principal" as const,
          threadId: null,
        };
        const issue = first.board.createIssue(
          { projectId: fixture.projectId, threadId: null, title: "Lease recovery fixture" },
          meta,
        );
        const reader = first.addWorker(testRole("explore"));
        const pending = first.board.createSession(
          {
            issueId: issue.id,
            workerId: reader.id,
            roleId: "explore",
            model: "test-model",
            effort: null,
            trigger: "delegate",
            directiveCommentId: null,
            writes: false,
            branch: null,
            state: "pending",
            runtime: "ephemeral_read",
          },
          meta,
        );
        first.log.append({
          projectId: fixture.projectId,
          threadId: null,
          actor: { kind: "worker", id: reader.id },
          trust: "relay",
          type: "session.read_runtime_owned",
          payload: { sessionId: pending.id, issueId: issue.id },
        });
        const key = { projectId: fixture.projectId, roleId: "explore", sessionId: pending.id };
        const boot = new ReadOwnership(first.database.sqlite, "fixture-first-boot", Date.now);
        const owner = boot.claim(key);
        if (!owner) throw new Error("Missing fixture ownership.");
        owner.checkpoint();
        const stopRecoveredRead = vi.fn(async () => {});
        const quiet = scriptedModel([]).model;
        const model = scriptedModel([]).model;
        const prepare = vi.fn(async () => ({ head: HEAD }));
        const reopen = () =>
          new Engine({
            databasePath,
            models: {
              coordinator: { model: quiet },
              orchestrator: { model: quiet },
              "test-model": { model },
            },
            defaults: { coordinator: "coordinator", orchestrator: "orchestrator" },
            repo: fixture.repo,
            recoverEphemeralReadRuntime: mode === "ephemeral",
            readOnlyWorkers: {
              workspace: () => ({
                prepare,
                call: async () => ({}),
                discardPreparation: async () => {},
                stopAll: async () => ({ stopped: 0 }),
              }),
              requireStart: (writes) => requireReadOnlyWorker(writes, false),
            },
            stopRecoveredRead,
          });
        const interrupted = { types: ["session.read_runtime_interrupted"] };
        expect(() => {
          second = reopen();
        }).toThrow("already open by another COW Engine");
        expect(first.board.getSession(pending.id)?.state).toBe("pending");
        expect(first.log.list(interrupted)).toEqual([]);
        expect(() => owner.assert()).not.toThrow();

        first.close();
        first = undefined;
        second = reopen();
        await second.idle();
        expect(second.board.getSession(pending.id)?.state).toBe("error");
        if (mode === "runner")
          expect(stopRecoveredRead).toHaveBeenCalledExactlyOnceWith(
            pending.id,
            issue.id,
            expect.any(AbortSignal),
          );
        else expect(stopRecoveredRead).not.toHaveBeenCalled();
        expect(() => owner.assert()).toThrow(ReadOwnershipLost);
        const approval = second.database.sqlite
          .prepare(
            "SELECT boot_id, generation, phase, checkpoint, expires_at FROM read_worker_owner",
          )
          .get() as {
          boot_id: string;
          generation: number;
          phase: string;
          checkpoint: number;
          expires_at: number;
        };
        expect(approval).toMatchObject({
          generation: 2,
          phase: "awaiting_approval",
          checkpoint: 1,
        });
        const ticket = { ...key, generation: approval.generation, checkpoint: approval.checkpoint };
        const store = new ReadOwnership(
          second.database.sqlite,
          approval.boot_id,
          () => approval.expires_at - 1,
        );
        const expired = new ReadOwnership(
          second.database.sqlite,
          approval.boot_id,
          () => approval.expires_at,
        );
        expect(expired.approve(ticket)).toBe(false);
        expect(store.approve({ ...ticket, projectId: "foreign" })).toBe(false);
        expect(store.approve({ ...ticket, roleId: "worker" })).toBe(false);
        expect(store.approve({ ...ticket, generation: 1 })).toBe(false);
        expect(store.approve({ ...ticket, checkpoint: 0 })).toBe(false);
        expect(store.approve(ticket)).toBe(true);
        expect(second.database.sqlite.prepare("SELECT phase FROM read_worker_owner").get()).toEqual(
          {
            phase: "approved",
          },
        );
        expect(store.approve(ticket)).toBe(false);
        expect(store.claim(key)).toBeUndefined();
        await second.idle();
        expect(quiet.doGenerateCalls).toHaveLength(0);
        expect(model.doGenerateCalls).toHaveLength(0);
        expect(prepare).not.toHaveBeenCalled();
        const runnerOutcomes = second.log.list({
          types: ["session.read_runtime_lost", "session.read_stop_pending"],
        });
        if (mode === "runner") {
          expect(second.log.list(interrupted)).toEqual([]);
          expect(runnerOutcomes).toMatchObject([
            { line: { type: "session.read_stop_pending", payload: { sessionId: pending.id } } },
            {
              line: {
                type: "session.read_runtime_lost",
                payload: {
                  sessionId: pending.id,
                  previousState: "pending",
                  confirmedBy: "runner_stop",
                },
              },
            },
          ]);
        } else {
          expect(runnerOutcomes).toEqual([]);
          expect(second.log.list(interrupted)).toMatchObject([
            { line: { payload: { sessionId: pending.id, previousState: "pending" } } },
          ]);
        }
      } finally {
        second?.close();
        first?.close();
        await rm(dir, { recursive: true, force: true });
      }
    },
  );

  it.each(["error", "complete", "canceled"] as const)(
    "rejects a read approval for an unrelated terminal state (%s)",
    async (state) => {
      const { engine, prepare, project, worker, issue, meta, model } = ownedFixture();
      try {
        const target = issue("Closed without restart interruption.");
        const row = engine.board.createSession(
          {
            issueId: target.id,
            workerId: worker.id,
            roleId: "explore",
            model: "test-model",
            effort: "medium",
            trigger: "delegate",
            directiveCommentId: null,
            writes: false,
            branch: null,
            state: "pending",
          },
          meta,
        );
        const sqlite = engine.database.sqlite;
        const scope = { projectId: project.id, roleId: row.roleId, sessionId: row.id };
        expect(new ReadOwnership(sqlite, "previous", Date.now).claim(scope)).toBeDefined();
        engine.board.setSessionState(row.id, state, { ...meta, projectId: project.id });
        const store = new ReadOwnership(sqlite, "current", Date.now);
        store.recover();
        expect(store.approve({ ...scope, generation: 2, checkpoint: 0 })).toBe(false);
        expect(sqlite.prepare("SELECT phase FROM read_worker_owner").get()).toEqual({
          phase: "awaiting_approval",
        });
        expect(model.doGenerateCalls).toHaveLength(0);
        expect(prepare).not.toHaveBeenCalled();
      } finally {
        await engine.close();
      }
    },
  );

  it.each(["pending", "active"] as const)(
    "releases the previous ephemeral %s reservation and starts a new read Worker",
    async (state) => {
      const dir = await mkdtemp(join(tmpdir(), "cow-wire-recovery-"));
      const opts: EngineOptions = {
        databasePath: join(dir, "engine.sqlite"),
        models: {
          coordinator: { model: scriptedModel([]).model },
          orchestrator: { model: scriptedModel([]).model },
          "test-model": {
            model: scriptedModel([{ text: JSON.stringify({ status: "done", summary: "Read." }) }])
              .model,
          },
        },
        defaults: { coordinator: "coordinator", orchestrator: "orchestrator" },
        repo: new FakeRepo(),
        recoverEphemeralReadRuntime: true,
        readOnlyWorkers: {
          workspace: () => ({
            prepare: async () => ({ head: HEAD }),
            discardPreparation: async () => {},
            call: async () => ({}),
            stopAll: async () => ({ stopped: 0 }),
          }),
          requireStart: (writes) => requireReadOnlyWorker(writes, false),
        },
      };
      let engine: Engine | undefined;
      try {
        engine = new Engine(opts);
        const owner = engine.addPerson({ handle: "fixture", displayName: "Fixture" });
        const project = engine.createProject({ key: "APP", name: "Fixture", ownerId: owner.id });
        const reader = engine.addWorker(
          testRole("explore", { limits: { maxRunMinutes: 30, maxSteps: 20, maxConcurrent: 1 } }),
        );
        const meta = {
          actor: { kind: "human" as const, id: owner.id },
          trust: "principal" as const,
          threadId: null,
        };
        const issue = engine.board.createIssue(
          {
            projectId: project.id,
            threadId: null,
            title: "Read fixture",
            description: "Read this fixture.",
          },
          meta,
        );
        // Reserve through the real dispatch gate, then simulate shutdown before a pending request can complete.
        engine.prepareIssueDelegate(issue, reader.id, meta);
        const previous = engine.board.listSessions(issue.id)[0];
        if (previous === undefined) throw new Error("Missing previous reservation.");
        if (state === "active")
          engine.board.setSessionState(previous.id, "active", { ...meta, projectId: project.id });
        const unrelated = engine.board.createIssue(
          { projectId: project.id, threadId: null, title: "Unverified runtime" },
          meta,
        );
        const otherWorker = engine.addWorker(testRole("worker"));
        const remote = engine.board.createSession(
          {
            issueId: unrelated.id,
            workerId: otherWorker.id,
            roleId: "worker",
            model: "test-model",
            effort: null,
            trigger: "delegate",
            directiveCommentId: null,
            writes: false,
            branch: null,
            state: "active",
          },
          meta,
        );
        engine.close();
        engine = new Engine(opts);
        expect(engine.board.getSession(previous.id)?.state).toBe("error");
        expect(engine.board.getSession(remote.id)?.state).toBe("active");
        expect(
          engine.log.list({ projectId: project.id, types: ["session.read_runtime_interrupted"] }),
        ).toMatchObject([{ line: { payload: { sessionId: previous.id, previousState: state } } }]);
        const refreshed = engine.board.getIssue(issue.id);
        if (refreshed === undefined) throw new Error("Missing persisted issue.");
        const retry = await engine.prepareIssueDelegate(refreshed, reader.id, meta).run();
        expect(retry).toMatchObject({ kind: "open", queued: false });
        expect(retry.sessionId).not.toBe(previous.id);
        const reopened = engine;
        await vi.waitFor(() =>
          expect(reopened.board.getSession(retry.sessionId)?.state).toBe("complete"),
        );
        expect(
          reopened.database.sqlite
            .prepare("SELECT session_id, phase, checkpoint FROM read_worker_owner")
            .all(),
        ).toEqual([{ session_id: retry.sessionId, phase: "finished", checkpoint: 1 }]);
      } finally {
        engine?.close();
        await rm(dir, { recursive: true, force: true });
      }
    },
  );

  it("translates only read tools with authenticated exact issue, session and SHA and refuses a late call after stop", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async (url) =>
      String(url).endsWith("/health")
        ? Response.json({ ok: true, readOnlyDetachedHead: true })
        : Response.json({ result: { answer: "read" }, detachedHead: HEAD }),
    );
    const workspace = workspaceFixture(fetch);
    await expect(workspace.prepare(prepareInput, new AbortController().signal)).resolves.toEqual({
      head: HEAD,
    });
    await expect(
      workspace.call(prepareInput.sessionId, "read_file", { path: "file.txt" }),
    ).resolves.toEqual({ answer: "read" });
    for (const tool of [
      "write_file",
      "edit_file",
      "delete_file",
      "git_commit",
      "run_command",
    ] as const) {
      await expect(workspace.call(prepareInput.sessionId, tool, {})).rejects.toThrow("read-only");
    }
    const [, status, read] = fetch.mock.calls;
    expect(status?.[0]).toBe(`${runnerEnv.COW_RUNNER_URL}/v1/tools/git_status`);
    expect(read?.[0]).toBe(`${runnerEnv.COW_RUNNER_URL}/v1/tools/read_file`);
    expect(read?.[1]?.headers).toMatchObject({ authorization: `Bearer ${READ_TOKEN}` });
    expect(JSON.parse(String(read?.[1]?.body))).toEqual({
      sessionId: prepareInput.sessionId,
      issueId: prepareInput.issueId,
      input: { path: "file.txt" },
      expectedDetachedHead: HEAD,
    });
    await expect(workspace.stopAll(prepareInput.sessionId)).resolves.toEqual({ stopped: 0 });
    await expect(workspace.stopAll(prepareInput.sessionId)).resolves.toEqual({ stopped: 0 });
    await expect(workspace.call(prepareInput.sessionId, "read_file", {})).rejects.toThrow(
      "no verified",
    );
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it("fails closed for Legacy, missing per-read proof, unsupported preparation and cancellation", async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json({ ok: true }))
      .mockResolvedValueOnce(Response.json({ ok: true, readOnlyDetachedHead: true }))
      .mockResolvedValueOnce(Response.json({ result: { ignored: "unverified" } }));
    const workspace = workspaceFixture(fetch);
    const signal = new AbortController().signal;
    await expect(workspace.prepare(prepareInput, signal)).rejects.toThrow("cannot verify detached");
    expect(fetch).toHaveBeenCalledTimes(1);
    await expect(workspace.prepare(prepareInput, signal)).rejects.toThrow(
      "did not confirm the read",
    );
    await expect(
      workspace.prepare({ ...prepareInput, branch: "cow/unsupported" }, signal),
    ).rejects.toThrow("writable workspace");
    await expect(workspace.prepare({ ...prepareInput, resumeFrom: HEAD }, signal)).rejects.toThrow(
      "writable workspace",
    );
    await expect(
      workspace.prepare({ ...prepareInput, issueId: "invalid" }, signal),
    ).rejects.toThrow("Invalid Worker issue ID");
    const canceled = new AbortController();
    canceled.abort();
    await expect(workspace.prepare(prepareInput, canceled.signal)).rejects.toMatchObject({
      name: "AbortError",
    });
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it("invalidates a discarded pending borrow without mutating the runner or reading late", async () => {
    const { promise, resolve } = latch<string>();
    const { promise: started, resolve: seen } = latch<void>();
    const fetch = vi.fn<typeof globalThis.fetch>(async () =>
      Response.json({ ok: true, readOnlyDetachedHead: true }),
    );
    const { client, probe } = configureRunner(runnerEnv, fetch);
    if (client === undefined || probe === undefined) throw new Error("Missing runner fixture.");
    const workspace = new RunnerReadOnlyWorkspace({
      client,
      probe,
      readHead: () => {
        seen();
        return promise;
      },
    });
    const preparing = workspace.prepare(prepareInput, new AbortController().signal);
    await started;
    await workspace.discardPreparation(prepareInput.sessionId);
    resolve(HEAD);
    await expect(preparing).rejects.toThrow("no longer reserved");
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])(
    "refuses write reservations before changing the Board (write switch: %s)",
    async (writeFlag) => {
      const readHead = vi.fn(async () => HEAD);
      const fetch = vi.fn<typeof globalThis.fetch>();
      const { client, probe, writes } = configureRunner(
        { ...runnerEnv, ...(writeFlag ? {} : { COW_WORKER_WRITES: "0" }) },
        fetch,
      );
      if (client === undefined || probe === undefined) throw new Error("Missing runner fixture.");
      const { engine, ownerId, projectId, workerId } = setup({
        workers: undefined,
        models: {
          coordinator: { model: scriptedModel([]).model },
          orchestrator: { model: scriptedModel([]).model },
          "test-model": { model: scriptedModel([]).model },
        },
        readOnlyWorkers: {
          workspace: () => new RunnerReadOnlyWorkspace({ client, probe, readHead }),
          requireStart: (requestedWrites) => requireReadOnlyWorker(requestedWrites, writes),
        },
      });
      engines.push(engine);
      const issue = engine.board.createIssue(
        { projectId, threadId: null, title: "Wiring test" },
        { actor: { kind: "human", id: ownerId }, trust: "principal", threadId: null },
      );
      const api = createApi(engine, { tokens: [{ token: "api-fixture", personId: ownerId }] });
      const response = await api.request(`/api/issues/${issue.id}`, {
        method: "PATCH",
        headers: { authorization: "Bearer api-fixture", "content-type": "application/json" },
        body: JSON.stringify({ delegateId: workerId }),
      });
      expect(response.status).toBe(403);
      const body = await response.text();
      expect(body).toContain(
        writeFlag
          ? "does not support cancelable session-owned preparation"
          : "COW_WORKER_WRITES is set to 0 or empty",
      );
      expect(engine.board.getIssue(issue.id)).toMatchObject({ branch: null, delegateId: null });
      expect(engine.board.listSessions(issue.id)).toEqual([]);
      expect(readHead).not.toHaveBeenCalled();
      expect(fetch).not.toHaveBeenCalled();
    },
  );

  it("runs a read-only Worker via the real engine/API and forwards only the configured paired branch", async () => {
    const model = scriptedModel([
      { calls: [{ name: "read_file", input: { path: "file.txt" } }] },
      { text: JSON.stringify({ status: "done", summary: "Read fixture." }) },
    ]);
    const fetch = vi.fn<typeof globalThis.fetch>(async (url) =>
      String(url).endsWith("/health")
        ? Response.json({ ok: true, readOnlyDetachedHead: true })
        : Response.json({ result: { content: "From the verified checkout" }, detachedHead: HEAD }),
    );
    const repo = new FakeRepo();
    repo.branches.set("acme/app:cow/paired", HEAD);
    const headFor = vi.spyOn(repo, "branchHead");
    const { client, probe } = configureRunner(runnerEnv, fetch);
    if (client === undefined || probe === undefined) throw new Error("Missing runner fixture.");
    const { engine, ownerId, projectId } = setup({
      repo,
      workers: undefined,
      models: {
        coordinator: { model: scriptedModel([]).model },
        orchestrator: { model: scriptedModel([]).model },
        "test-model": { model: model.model },
      },
      readOnlyWorkers: {
        workspace: (board) =>
          new RunnerReadOnlyWorkspace({
            client,
            probe,
            readHead: (input) => resolveReadHead(board, repo, input),
          }),
        requireStart: (writes) => requireReadOnlyWorker(writes, false),
      },
    });
    engines.push(engine);
    const { id: reader } = engine.addWorker(
      testRole("explore", { tools: ["read_file", "write_file"] }),
    );
    const meta = {
      actor: { kind: "human" as const, id: ownerId },
      trust: "principal" as const,
      threadId: null,
    };
    const issue = engine.board.createIssue(
      { projectId, threadId: null, title: "Read something" },
      meta,
    );
    engine.board.updateIssue(issue.id, { branch: "cow/paired" }, meta);
    const api = createApi(engine, { tokens: [{ token: "api-fixture", personId: ownerId }] });
    const response = await api.request(`/api/issues/${issue.id}`, {
      method: "PATCH",
      headers: { authorization: "Bearer api-fixture", "content-type": "application/json" },
      body: JSON.stringify({ delegateId: reader }),
    });
    expect(response.status).toBe(200);
    await vi.waitFor(() => expect(engine.board.listSessions(issue.id)[0]?.state).toBe("complete"));
    expect(headFor.mock.calls).toEqual([["acme/app", "cow/paired"]]);
    expect(fetch.mock.calls.map(([url]) => new URL(String(url)).pathname)).toEqual([
      "/v1/health",
      "/v1/tools/git_status",
      "/v1/tools/read_file",
    ]);
    expect(model.prompts.at(-1)).toContain("From the verified checkout");
    expect(engine.board.listSessions(issue.id)[0]).toMatchObject({
      writes: false,
      branch: null,
      headSha: null,
    });
  });

  it.each([40, 64] as const)(
    "runs a verified paired read checkout and records only 64-digit proof (%s)",
    async (digits) => {
      const head = "4".repeat(digits);
      const model = scriptedModel([
        { calls: [{ name: "read_file", input: { path: "file.txt" } }] },
        { text: JSON.stringify({ status: "done", summary: "Read fixture." }) },
      ]);
      const fetch = vi.fn<typeof globalThis.fetch>(async (url) =>
        String(url).endsWith("/health")
          ? Response.json({ ok: true, readOnlyDetachedHead: true })
          : Response.json({
              result: { content: "From the verified checkout" },
              detachedHead: head,
            }),
      );
      const repo = new FakeRepo();
      repo.branches.set("acme/app:cow/paired", head);
      const headFor = vi.spyOn(repo, "branchHead");
      const { client, probe } = configureRunner(runnerEnv, fetch);
      if (client === undefined || probe === undefined) throw new Error("Missing runner fixture.");
      const { engine, ownerId, projectId } = setup({
        repo,
        workers: undefined,
        journalReadWorkers: true,
        models: {
          coordinator: { model: scriptedModel([]).model },
          orchestrator: { model: scriptedModel([]).model },
          "test-model": {
            model: model.model,
            journalModel: (middleware) => wrapLanguageModel({ model: model.model, middleware }),
            resumeRouteFingerprint: "paired-engine-fixture",
          },
        },
        readOnlyWorkers: {
          workspace: (board) =>
            new RunnerReadOnlyWorkspace({
              client,
              probe,
              readHead: (input) => resolveReadHead(board, repo, input),
            }),
          requireStart: (writes) => requireReadOnlyWorker(writes, false),
        },
      });
      engines.push(engine);
      const { id: reader } = engine.addWorker(
        testRole("explore", { tools: ["read_file", "write_file"] }),
      );
      const meta = {
        actor: { kind: "human" as const, id: ownerId },
        trust: "principal" as const,
        threadId: null,
      };
      const issue = engine.board.createIssue(
        { projectId, threadId: null, title: "Read something" },
        meta,
      );
      engine.board.updateIssue(issue.id, { branch: "cow/paired" }, meta);
      const api = createApi(engine, { tokens: [{ token: "api-fixture", personId: ownerId }] });
      const response = await api.request(`/api/issues/${issue.id}`, {
        method: "PATCH",
        headers: { authorization: "Bearer api-fixture", "content-type": "application/json" },
        body: JSON.stringify({ delegateId: reader }),
      });
      expect(response.status).toBe(200);
      await vi.waitFor(() =>
        expect(engine.board.listSessions(issue.id)[0]?.state).toBe("complete"),
      );
      expect(headFor.mock.calls).toEqual([["acme/app", "cow/paired"]]);
      expect(fetch.mock.calls.map(([url]) => new URL(String(url)).pathname)).toEqual([
        "/v1/health",
        "/v1/tools/git_status",
        "/v1/tools/read_file",
      ]);
      expect(model.prompts.at(-1)).toContain("From the verified checkout");
      const proof = engine.database.sqlite
        .prepare(`SELECT input_json FROM resume_request_snapshot
      WHERE snapshot_id LIKE 'read-checkout-v1:%'`)
        .pluck()
        .all() as string[];
      expect(proof.length).toBe(digits === 64 ? 2 : 0);
      for (const json of proof) {
        expect(JSON.parse(json)[0]).toEqual({ repository: "acme/app", head });
        expect(json).not.toContain(READ_TOKEN);
        expect(json).not.toContain(runnerEnv.COW_RUNNER_URL);
      }
      expect(engine.board.listSessions(issue.id)[0]).toMatchObject({
        writes: false,
        branch: null,
        headSha: null,
      });
    },
  );
});

it("binds Runner preparation to the normalized endpoint and full credential", async () => {
  const { engine } = setup();
  try {
    const digest = (env: typeof runnerEnv) =>
      configureWriteRunner(env, true).preparationOwner(engine.log);
    const configured = digest(runnerEnv);
    expect(configured).toMatch(/^[0-9a-f]{64}$/u);
    expect(digest({ ...runnerEnv, COW_RUNNER_URL: `${runnerEnv.COW_RUNNER_URL}/` })).toBe(
      configured,
    );
    expect(digest({ ...runnerEnv, COW_RUNNER_URL: "https://separate-fixture.invalid" })).not.toBe(
      configured,
    );
    expect(digest({ ...runnerEnv, COW_RUNNER_TOKEN: "separate-full-fixture-token" })).not.toBe(
      configured,
    );
  } finally {
    await engine.close();
  }
});

it("rejects a custom credential marker without a custom address before any Runner request", async () => {
  vi.resetModules();
  const previous = process.env;
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  try {
    process.env = {
      COW_DATABASE: ":memory:",
      COW_COORDINATOR_MODEL: "fixture",
      COW_MODELS: JSON.stringify({ fixture: { adapter: "anthropic", modelId: "fixture" } }),
      COW_OWNER_TOKEN: "fixture-placeholder-never-used",
      COW_RUNNER_URL: "http://runner:8788",
      COW_RUNNER_TOKEN: RUNNER_TOKEN,
      COW_RUNNER_READ_TOKEN: READ_TOKEN,
      COW_COMPOSE_REQUESTED_RUNNER_URL: "",
      COW_COMPOSE_CUSTOM_TOKEN_WITHOUT_OVERRIDE: "1",
    };
    await expect(import("../src/main.js")).rejects.toThrow(
      /^A custom Runner credential requires its URL and the custom Runner Compose override\.$/u,
    );
    expect(fetch).not.toHaveBeenCalled();
  } finally {
    process.env = previous;
    vi.unstubAllGlobals();
    vi.resetModules();
  }
});

it("requires the custom Compose override without disclosing the requested runner", () => {
  const candidate = "https://custom-fixture.invalid";
  expect(() =>
    validateBundledComposeRunner({ COW_COMPOSE_REQUESTED_RUNNER_URL: candidate }),
  ).toThrow(
    /^Add deploy\/docker-compose.custom-runner.yml after the base Compose file for a custom runner\.$/u,
  );
  expect(() =>
    validateBundledComposeRunner({
      COW_COMPOSE_REQUESTED_RUNNER_URL: "http://runner:8788",
    }),
  ).not.toThrow();
  expect(() =>
    validateBundledComposeRunner({
      COW_COMPOSE_CUSTOM_RUNNER: "1",
      COW_RUNNER_URL: "http://Runner.:8788/",
    }),
  ).toThrow(/^The custom Compose runner requires a different valid runner address\.$/u);
  const custom = {
    COW_COMPOSE_CUSTOM_RUNNER: "1",
    COW_RUNNER_URL: candidate,
    COW_RUNNER_TOKEN: "",
    COW_RUNNER_TOKEN_IS_EXPLICIT: "",
  };
  expect(() => validateBundledComposeRunner(custom)).not.toThrow();
  expect(configureWriteRunner(custom, true).status()).toBe("missing_runner_credential");
  const bundled = configureWriteRunner(
    {
      COW_RUNNER_URL: "http://runner:8788",
      COW_RUNNER_TOKEN: RUNNER_TOKEN,
      COW_RUNNER_TOKEN_IS_EXPLICIT: "",
      COW_RUNNER_ALLOW_PRIVATE_NETWORK: "1",
      COW_RUNNER_ALLOW_PLAINTEXT_TRAFFIC: "1",
    },
    true,
  );
  expect(bundled.client).toBeDefined();
  expect(bundled.status()).toBe("checking");
});

it("warns about customized plaintext runner configuration without logging its contents", () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    const enabled = {
      ...runnerEnv,
      COW_RUNNER_ALLOW_PRIVATE_NETWORK: "1",
      COW_RUNNER_ALLOW_PLAINTEXT_TRAFFIC: "1",
    };
    configureRunner({ ...enabled, COW_RUNNER_URL: "http://runner:8788" });
    configureRunner({
      ...enabled,
      COW_RUNNER_ALLOW_PLAINTEXT_TRAFFIC: "0",
      COW_RUNNER_URL: "https://custom-fixture.invalid",
    });
    expect(warn).not.toHaveBeenCalled();
    configureRunner({ ...enabled, COW_RUNNER_URL: "http://custom-runner:8788" });
    expect(warn).toHaveBeenCalledOnce();
    expect(warn.mock.calls[0]?.[0]).toMatch(
      /Switch the runner URL to HTTPS before setting COW_RUNNER_ALLOW_PLAINTEXT_TRAFFIC=0/u,
    );
    expect(warn.mock.calls[0]?.[0]).not.toMatch(/custom-runner|fixture-token/u);
  } finally {
    warn.mockRestore();
  }
});
