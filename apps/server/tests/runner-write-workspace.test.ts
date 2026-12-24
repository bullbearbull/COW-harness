import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { devNull, tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { expect, it, vi } from "vitest";
import { checkpointAlias } from "../../runner/src/bundles.js";
import { RunnerClient } from "../../runner/src/client.js";
import { RunnerError, RunnerRouteUnsupported } from "../../runner/src/errors.js";
import { createRunnerHandler } from "../../runner/src/server.js";
import { Workspaces } from "../../runner/src/workspaces.js";
import { fixtureRuntime } from "../../runner/tests/fixture-runtime.js";
import { ManualClock } from "../src/clock.js";
import { Engine } from "../src/engine.js";
import { projectSettings } from "../src/settings.js";
import { workerPrompt } from "../src/workers/context.js";
import { EngineGit } from "../src/workers/engine-git.js";
import { configureWriteRunner } from "../src/workers/runner-workspace.js";
import { RunnerWriteWorkspace } from "../src/workers/runner-write-workspace.js";
import { workerToolNames } from "../src/workers/tools.js";
import { unconnectedWorkspace } from "../src/workers/workspace.js";
import {
  FakeRepo,
  FakeWorkers,
  ok,
  openThread,
  scriptedModel,
  setup,
  testRole,
} from "./helpers.js";

const token = "fixture-runner-only-test-token";
const repoName = "acme/app";
const runnerEnv = { COW_RUNNER_URL: "http://127.0.0.1:8788", COW_RUNNER_TOKEN: token };

it("enables writes by default only with authenticated, advertised runner features", async () => {
  const calls: string[] = [];
  let advertised = false;
  let authorized = false;
  const respond: typeof fetch = async (input, init) => {
    const route = new URL(String(input)).pathname;
    calls.push(route);
    if (route === "/v1/health") {
      return Response.json({
        ok: true,
        workspaceGenerations: true,
        sessionOwnership: true,
        writeWorkspaces: advertised,
      });
    }
    expect(init?.headers).toMatchObject({ authorization: `Bearer ${token}` });
    return authorized ? Response.json({ ready: true }) : Response.json({}, { status: 403 });
  };
  const off = configureWriteRunner({ ...runnerEnv, COW_WORKER_WRITES: "0" }, true, respond);
  expect(await off.check()).toBe("disabled");
  expect(() => off.requireStart(true)).toThrow(/disabled/);
  expect(calls).toEqual([]);
  const missingAddress = configureWriteRunner({}, true, respond);
  expect(await missingAddress.check()).toBe("not_configured");
  expect(() => missingAddress.requireStart(true)).toThrow(/no runner address/);
  const missingCredential = configureWriteRunner(
    { COW_RUNNER_URL: runnerEnv.COW_RUNNER_URL },
    true,
    respond,
  );
  expect(await missingCredential.check()).toBe("missing_runner_credential");
  expect(() => missingCredential.requireStart(true)).toThrow(/full runner credential/);
  const missingSource = configureWriteRunner(runnerEnv, false, respond);
  expect(await missingSource.check()).toBe("missing_checkout_source");
  expect(() => missingSource.requireStart(true)).toThrow(/trusted checkout source/);
  expect(calls).toEqual([]);
  const on = configureWriteRunner(runnerEnv, true, respond);
  expect(on.status()).toBe("checking");
  expect(on.canStart()).toBe(false);
  expect(await on.check()).toBe("runner_capabilities_missing");
  expect(() => on.requireStart(true)).toThrow(/does not advertise/);
  advertised = true;
  expect(await on.check()).toBe("runner_unavailable");
  expect(() => on.requireStart(true)).toThrow(/did not confirm/);
  authorized = true;
  expect(await on.check()).toBe("ready");
  expect(on.requireStart(true)).toBeUndefined();
});

it("keeps default writes available for the exact bundled Compose runner", async () => {
  const request = vi.fn<typeof globalThis.fetch>(async (url, init) => {
    const path = new URL(String(url)).pathname;
    if (path === "/v1/health") {
      return Response.json({
        ok: true,
        workspaceGenerations: true,
        sessionOwnership: true,
        writeWorkspaces: true,
      });
    }
    expect(init?.headers).toMatchObject({ authorization: `Bearer ${token}` });
    return Response.json({ ready: true });
  });
  const bundled = configureWriteRunner(
    {
      ...runnerEnv,
      COW_RUNNER_URL: "http://runner:8788",
      COW_RUNNER_ALLOW_PRIVATE_NETWORK: "1",
      COW_RUNNER_ALLOW_PLAINTEXT_TRAFFIC: "1",
      COW_RUNNER_TOKEN_IS_EXPLICIT: "",
    },
    true,
    request,
  );
  expect(bundled.status()).toBe("checking");
  expect(await bundled.check()).toBe("ready");
  expect(bundled.canStart()).toBe(true);
  expect(request).toHaveBeenCalledTimes(2);
});

it.each(["0", ""])("keeps writes disabled without a full credential (%j)", async (writes) => {
  const request = vi.fn<typeof globalThis.fetch>();
  const disabled = configureWriteRunner(
    {
      ...runnerEnv,
      COW_RUNNER_URL: "http://runner:8788",
      COW_RUNNER_TOKEN: "",
      COW_RUNNER_TOKEN_IS_EXPLICIT: "1",
      COW_WORKER_WRITES: writes,
    },
    true,
    request,
  );
  expect(disabled.client).toBeUndefined();
  expect(await disabled.check()).toBe("disabled");
  expect(() => disabled.requireStart(true)).toThrow(/disabled/);
  expect(request).not.toHaveBeenCalled();
});

it.each(["https://custom-runner.example.test", "http://runner:8788/"])(
  "does not use the inherited Compose token for a non-exact runner URL (%s)",
  async (url) => {
    const request = vi.fn<typeof globalThis.fetch>();
    const gated = configureWriteRunner(
      {
        ...runnerEnv,
        COW_RUNNER_URL: url,
        COW_RUNNER_ALLOW_PRIVATE_NETWORK: "1",
        COW_RUNNER_ALLOW_PLAINTEXT_TRAFFIC: "1",
        COW_RUNNER_TOKEN_IS_EXPLICIT: "",
      },
      true,
      request,
    );
    expect(gated.client).toBeUndefined();
    expect(await gated.check()).toBe("missing_runner_credential");
    expect(() => gated.requireStart(true)).toThrow(/full runner credential/);
    expect(request).not.toHaveBeenCalled();
  },
);

it("uses an explicit full credential for a custom Compose runner", async () => {
  const endpoint = "https://custom-runner.example.test";
  const explicit = "explicit-server-only-test-token";
  const request = vi.fn<typeof globalThis.fetch>(async (url, init) => {
    const parsed = new URL(String(url));
    expect(parsed.origin).toBe(endpoint);
    if (parsed.pathname === "/v1/health") {
      return Response.json({
        ok: true,
        workspaceGenerations: true,
        sessionOwnership: true,
        writeWorkspaces: true,
      });
    }
    expect(init?.headers).toMatchObject({ authorization: `Bearer ${explicit}` });
    return Response.json({ ready: true });
  });
  const configured = configureWriteRunner(
    {
      COW_RUNNER_URL: endpoint,
      COW_RUNNER_TOKEN: explicit,
      COW_RUNNER_TOKEN_IS_EXPLICIT: "1",
    },
    true,
    request,
  );
  expect(await configured.check()).toBe("ready");
  expect(configured.canStart()).toBe(true);
  expect(request).toHaveBeenCalledTimes(2);
});

function git(directory: string, ...args: string[]) {
  return execFileSync("git", ["-c", `core.hooksPath=${devNull}`, ...args], {
    cwd: directory,
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: devNull,
    },
  }).trim();
}

it.runIf(process.platform === "linux").each(["success", "failed", "killed"] as const)(
  "settles a real runner HTTP write Worker after a %s destination import",
  async (mode) => {
    const root = await mkdtemp(join(tmpdir(), "cow-write-adapter-"));
    const runnerRoot = join(root, "runner");
    // Keep real Git, the HTTP runner and its journal; only the process
    // population belongs to this fixture, not to concurrent workspace tests.
    const tracker = fixtureRuntime()(runnerRoot);
    const wrapper = join(root, "git-seed-fixture");
    const pendingRecord = join(root, "observed-generation");
    await writeFile(
      wrapper,
      `#!/bin/sh
case "$PWD" in
  '${runnerRoot}'/issues/*/repo.git)
    case " $* " in
      *" bundle unbundle "*)
        for marker in '${runnerRoot}'/.runner-generations/*.json; do
          test -f "$marker" || continue
          cat "$marker" > '${pendingRecord}'
        done
        ${mode === "failed" ? "exit 9" : mode === "killed" ? "kill -KILL $$" : ":"}
        ;;
    esac
    ;;
esac
exec git "$@"
`,
      { mode: 0o700 },
    );
    const workspaces = new Workspaces({ root: runnerRoot, git: wrapper });
    await tracker.ready;
    expect(tracker.canConfirmRuntimeAbsence()).toBe(true);
    const server = createServer(createRunnerHandler({ workspaces, tracker, token }));
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("missing fixture address");
    const listenerUrl = `http://127.0.0.1:${address.port}`;
    const client = new RunnerClient({ baseUrl: listenerUrl, token, timeoutMs: 8_000 });
    const gate = configureWriteRunner(
      { ...runnerEnv, COW_RUNNER_URL: listenerUrl, COW_WORKER_WRITES: "1" },
      true,
    );
    expect(await gate.check()).toBe("ready");
    git(root, "init", "-q", "-b", "main");
    git(root, "config", "user.name", "Fixture");
    git(root, "config", "user.email", "fixture@example.test");
    await writeFile(join(root, "fixture.txt"), "original\n");
    git(root, "add", "fixture.txt");
    git(root, "commit", "-qm", "Initial fixture");
    const base = git(root, "rev-parse", "HEAD");
    const repo = new FakeRepo();
    repo.branches.set(`${repoName}:main`, base);
    const worker = scriptedModel([
      {
        calls: [
          { name: "write_file", input: { path: "generated.txt", content: "ordinary fixture\n" } },
        ],
      },
      { calls: [{ name: "git_commit", input: { message: "Create the sample document" } }] },
      { text: JSON.stringify({ status: "done", summary: "Created a sample document." }) },
    ]);
    const coord = scriptedModel([]).model;
    const storage = new EngineGit({ dataRoot: join(root, "engine-git") });
    const clock = new ManualClock("2026-12-04T06:00:00Z");
    const engine = new Engine({
      databasePath: ":memory:",
      clock,
      defaults: { coordinator: "coordinator", orchestrator: "orchestrator" },
      models: {
        coordinator: { model: coord },
        orchestrator: { model: coord },
        "test-model": { model: worker.model },
      },
      repo,
      finalization: {
        publicationEnabled: false,
        requireStart: gate.requireStart,
        git: storage,
        workspace: (board) =>
          new RunnerWriteWorkspace({
            board,
            client,
            git: storage,
            repo,
            read: unconnectedWorkspace,
            source: () => ({ source: join(root, ".git") }),
            admit: gate.canStart,
          }),
      },
    });
    const owner = engine.addPerson({ handle: "fixture-owner", displayName: "Fixture owner" });
    const project = engine.createProject({
      key: "DOC",
      name: "Documents",
      ownerId: owner.id,
      settings: { repo: repoName },
    });
    const role = engine.addWorker(testRole("worker", { tools: ["write_file", "git_commit"] }));
    const s = {
      engine,
      clock,
      workers: new FakeWorkers(),
      repo,
      ownerId: owner.id,
      projectId: project.id,
      workerId: role.id,
    };
    try {
      for (const method of ["openPullRequest", "mergePullRequest", "deleteBranch"] as const)
        vi.spyOn(repo, method).mockImplementation(async () => {
          throw new Error("No host mutations allowed.");
        });
      const { call } = await openThread(s);
      const issue = engine.board.createIssue(
        { projectId: project.id, title: "Write sample document", threadId: call.threadId },
        {
          threadId: call.threadId,
          actor: call.agent,
          trust: "principal",
        },
      );
      const issueId = issue.id;
      const { sessionId } = await ok(s, call, "worker_call", {
        issueId,
        role: "worker",
        model: "test-model",
        branchSlug: "sample",
        directive: "Create the sample document.",
        reason: "Fixture.",
      });
      await s.engine.idle();
      if (typeof issueId !== "string" || typeof sessionId !== "string")
        throw new Error("Fixture IDs missing.");
      if (mode !== "success") {
        await vi.waitFor(
          () => {
            const session = s.engine.board.getSession(sessionId);
            expect(session?.state).toBe("error");
            expect(session?.finalizedAt).not.toBeNull();
          },
          { timeout: 15_000 },
        );
        const record = JSON.parse(await readFile(pendingRecord, "utf8"));
        expect(record).toMatchObject({
          sessionId,
          prepareComplete: false,
          generation: expect.any(String),
        });
        expect(
          await client.preparationStatus({ sessionId, issueId, generation: record.generation }),
        ).toEqual({ state: "absent" });
        await expect(client.status(issueId)).rejects.toMatchObject({
          error: { code: "not_found" },
        });
        expect(worker.remaining()).toBe(3);
        return;
      }
      await vi.waitFor(
        () => {
          const session = s.engine.board.getSession(sessionId);
          expect(session).toMatchObject({ state: "complete", headSha: null });
          expect(session?.finalizedAt).not.toBeNull();
        },
        { timeout: 15_000 },
      );
      const [retained] = s.engine.board.listUnpushed(issueId);
      expect(retained).toMatchObject({ ref: `refs/cow/unpushed/${sessionId}` });
      expect(retained?.sha).not.toBe(base);
      if (!retained) throw new Error("Missing retained work.");
      expect(await storage.retained(s.projectId, retained.ref)).toBe(retained.sha);
      expect(await client.status(issueId)).toMatchObject({
        head: base,
        clean: true,
        branch: "cow/sample",
      });
      expect(repo.branches.size).toBe(1);
      expect(worker.remaining()).toBe(0);

      // Simulate an interrupted update with an ordinary fixture tree.
      // The ref remains at base even though staged checkout files changed.
      const worktree = workspaces.worktreePath(issueId);
      git(worktree, "read-tree", "-m", "-u", base, retained.sha);
      const seed = await storage.checkoutSeed({
        branch: "main",
        head: base,
        source: join(root, ".git"),
      });
      await expect(
        client.prepareBundle(
          {
            issueId,
            sessionId: "ses_replacement",
            branch: "cow/sample",
            head: base,
          },
          seed,
        ),
      ).rejects.toMatchObject({ error: { code: "conflict" } });
      expect(await client.status(issueId)).toMatchObject({ head: base, clean: false, sessionId });
      expect(await storage.retained(s.projectId, retained.ref)).toBe(retained.sha);
      git(worktree, "reset", "--hard", base);
      const next = await client.prepareBundle(
        { issueId, sessionId, branch: "cow/sample", head: base },
        seed,
      );
      const reference = checkpointAlias(sessionId, 0);
      const refSeed = await storage.seed(s.projectId, retained.ref, retained.sha, reference);
      const scope = {
        issueId,
        sessionId,
        generation: next.generation,
        head: retained.sha,
        reference,
      };
      await expect(client.importCheckpoint({ ...scope, slot: 1 }, refSeed)).rejects.toMatchObject({
        error: { code: "invalid_input" },
      });
      await expect(client.importCheckpoint({ ...scope, slot: 0 }, refSeed)).resolves.toEqual({});
      expect(git(workspaces.repoPath(issueId), "rev-parse", reference)).toBe(retained.sha);
      const retainedIssue = s.engine.board.getIssue(issueId);
      if (!retainedIssue) throw new Error("Missing issue");
      for (const phase of ["authorized", "authorized", "verified", "verified"] as const)
        s.engine.board.recordRunnerCheckpointAlias(
          retainedIssue,
          sessionId,
          retained.ref,
          reference,
          retained.sha,
          phase,
        );
      const audit = s.engine.log.list({ sessionId, types: ["session.checkpoint_alias"] });
      expect(audit.map(({ line }) => line.payload.state)).toEqual(["authorized", "verified"]);
      expect(await storage.retained(s.projectId, retained.ref)).toBe(retained.sha);
    } finally {
      await s.engine.close();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(root, { recursive: true, force: true, maxRetries: 5 });
    }
  },
  30_000,
);

function adapterFixture(overrideClient?: RunnerClient) {
  const base = "a".repeat(40);
  const sha = "b".repeat(40);
  const alternate = "c".repeat(40);
  const issue = { id: "iss_fixture", branch: "cow/sample", projectId: "prj_fixture" };
  const session = {
    id: "ses_fixture",
    issueId: issue.id,
    branch: issue.branch,
    writes: true,
    finalizedAt: null,
    publicationAnchor: { expected: null, base },
  };
  const project = { id: issue.projectId, settings: { repo: repoName } };
  const generation = "87654321-4321-4321-8765-876543218765";
  const ref = "refs/cow/unpushed/ses_previous";
  const other = "refs/cow/unpushed/ses_another";
  const board = {
    getSession: vi.fn(() => session),
    getIssue: vi.fn(() => issue),
    getProject: vi.fn(() => project),
    listWorkerCheckpoints: vi.fn(() => [
      { ref, sha },
      { ref: other, sha: alternate },
    ]),
    recordRunnerCheckpointAlias: vi.fn(),
    withWorkspacePreparation: async <T>(_issueId: string, work: () => Promise<T>) => work(),
    listVerifiedRunnerCheckpoints: vi.fn(() => [
      { source: ref, alias: checkpointAlias(session.id, 0), sha, slot: 0 },
    ]),
  };
  const git = {
    checkoutSeed: vi.fn(async () => new Uint8Array([1])),
    retained: vi.fn(async (_project: string, requested: string) =>
      requested === ref ? sha : alternate,
    ),
    seed: vi.fn(async () => new Uint8Array([2])),
  };
  const status = vi.fn(async () => ({
    sessionId: session.id,
    head: base,
    branch: issue.branch,
    generation,
    clean: true,
    changed: [],
    prepareComplete: true,
  }));
  const client = {
    status,
    prepareBundle: vi.fn(async () => ({ head: base, generation })),
    importCheckpoint: vi.fn(async () => ({})),
    inspectWorkspaceCheckpoint: vi.fn<RunnerClient["inspectWorkspaceCheckpoint"]>(async () => ({
      base,
      head: sha,
      summary: "one fixture change",
    })),
    applyWorkspaceCheckpoint: vi.fn<RunnerClient["applyWorkspaceCheckpoint"]>(async () => ({
      head: sha,
    })),
    preparationStatus: vi.fn(async () => ({ state: "present" })),
    stopAll: vi.fn(async () => ({ stopped: 0 })),
    cancelPreparation: vi.fn(async () => ({})),
    inspectInterruptedPreparation: vi.fn<RunnerClient["inspectInterruptedPreparation"]>(
      async () => ({ state: "complete" }),
    ),
    verifyPreparationSeal: vi.fn<RunnerClient["verifyPreparationSeal"]>(async () => ({
      state: "unknown",
    })),
    sealInterruptedPreparation: vi.fn<RunnerClient["sealInterruptedPreparation"]>(async () => ({
      state: "sealed",
    })),
    terminationStatus: vi.fn(async () => ({ state: "gone" })),
  };
  const repo = new FakeRepo();
  repo.branches.set(`${repoName}:main`, base);
  const adapter = new RunnerWriteWorkspace({
    board,
    client: overrideClient ?? client,
    git,
    repo,
    read: unconnectedWorkspace,
    source: () => ({}),
    admit: () => true,
  } as unknown as ConstructorParameters<typeof RunnerWriteWorkspace>[0]);
  const prepare = (unpushedRefs: string[] = []) =>
    adapter.prepare(
      {
        sessionId: session.id,
        issueId: issue.id,
        branch: issue.branch,
        baseRef: "main",
        unpushedRefs,
      },
      new AbortController().signal,
    );
  return {
    board,
    client,
    git,
    adapter,
    session,
    issue,
    prepare,
    ref,
    other,
    sha,
    alternate,
    generation,
  };
}

it("sends scoped stop after decoding a large workspace status", async () => {
  const generation = "87654321-4321-4321-8765-876543218765";
  const stop = vi.fn<(scope: unknown) => void>();
  const encode = (text: string) => new TextEncoder().encode(text);
  // A streamed synthetic status response with valid JSON per-path records.
  const entry = JSON.stringify({ path: `fixture/${"x".repeat(4050)}`, kind: "untracked" });
  const batch = encode(`${entry},`.repeat(260));
  expect(batch.byteLength * 33).toBeGreaterThan(32 * 1024 * 1024);
  const client = new RunnerClient({
    baseUrl: "http://127.0.0.1:8765",
    token,
    fetch: async (input, init) => {
      const route = new URL(String(input)).pathname;
      if (route === "/v1/sessions/stop") {
        stop(JSON.parse(String(init?.body)));
        return Response.json({ stopped: 1 });
      }
      expect(route).toBe("/v1/workspaces/status");
      const status = JSON.stringify({
        sessionId: "ses_fixture",
        generation,
        head: "a".repeat(40),
        branch: "cow/sample",
        clean: false,
      });
      const chunks = [
        encode(`${status.slice(0, -1)},"changed":[`),
        ...Array<Uint8Array>(33).fill(batch),
        encode(`${entry}]}`),
      ];
      let i = 0;
      return new Response(
        new ReadableStream({
          pull(controller) {
            const chunk = chunks[i++];
            if (chunk === undefined) controller.close();
            else controller.enqueue(chunk);
          },
        }),
      );
    },
  });
  const f = adapterFixture(client);
  await expect(f.adapter.stopAll(f.session.id)).resolves.toEqual({ stopped: 1 });
  expect(stop).toHaveBeenCalledExactlyOnceWith({
    issueId: f.issue.id,
    sessionId: f.session.id,
    generation,
  });
});

it("aliases each same-issue checked SHA in its exact slot and audits the verified import", async () => {
  const f = adapterFixture();
  await f.prepare([f.ref, f.other]);
  expect(f.client.importCheckpoint.mock.calls).toHaveLength(2);
  expect(f.client.importCheckpoint).toHaveBeenNthCalledWith(
    1,
    expect.objectContaining({
      reference: checkpointAlias(f.session.id, 0),
      slot: 0,
      head: f.sha,
    }),
    new Uint8Array([2]),
  );
  expect(f.client.importCheckpoint).toHaveBeenNthCalledWith(
    2,
    expect.objectContaining({
      reference: checkpointAlias(f.session.id, 1),
      slot: 1,
      head: f.alternate,
    }),
    new Uint8Array([2]),
  );
  expect(f.board.recordRunnerCheckpointAlias).toHaveBeenNthCalledWith(
    4,
    f.issue,
    f.session.id,
    f.other,
    checkpointAlias(f.session.id, 1),
    f.alternate,
    "verified",
  );
});

it("exposes only current approved and verified retained checkpoint aliases as prompt references", async () => {
  const s = setup();
  try {
    const { call } = await openThread(s);
    const { board } = s.engine;
    const meta = {
      actor: call.agent,
      trust: "principal" as const,
      projectId: s.projectId,
      threadId: call.threadId,
    };
    const created = board.createIssue(
      { projectId: s.projectId, title: "Resume fixture", threadId: call.threadId },
      meta,
    );
    const branch = "cow/sample";
    const issue = board.updateIssue(created.id, { branch }, meta);
    const session = board.createSession(
      {
        issueId: issue.id,
        workerId: s.workerId,
        roleId: "worker",
        model: "test-model",
        effort: null,
        trigger: "worker_call",
        directiveCommentId: null,
        writes: true,
        branch,
        state: "active",
      },
      meta,
    );
    const alias = checkpointAlias(session.id, 0);
    const otherAlias = checkpointAlias(session.id, 1);
    const source = 'refs/cow/unpushed/fixture<&"';
    const other = "refs/cow/unpushed/authorized-only";
    const sha = "b".repeat(40);
    const base = "a".repeat(40);
    board.recordUnpushed(issue.id, source, sha);
    board.recordUnpushed(issue.id, other, sha);
    board.pinSessionPublication(session.id, { expected: null, base });
    board.recordRunnerCheckpointAlias(issue, session.id, source, alias, sha, "authorized");
    board.recordRunnerCheckpointAlias(issue, session.id, other, otherAlias, sha, "authorized");
    expect(board.listVerifiedRunnerCheckpoints(session.id)).toEqual([]);

    board.recordRunnerCheckpointAlias(issue, session.id, source, alias, sha, "verified");
    const checkpoints = board.listVerifiedRunnerCheckpoints(session.id);
    expect(checkpoints).toEqual([{ source, alias, sha, slot: 0 }]);
    const project = board.getProject(s.projectId);
    if (!project) throw new Error("Missing fixture project.");
    const spec = testRole("worker", { tools: ["git_diff", "git_commit"] });
    const prompt = workerPrompt(
      board,
      session,
      issue,
      spec,
      projectSettings(project),
      {
        sessionId: session.id,
        issueId: issue.id,
        workerId: session.workerId,
        role: "worker",
        model: "test-model",
        effort: "medium",
        directive: "Resume safely.",
        branch,
        baseRef: "main",
      },
      checkpoints,
    );
    expect(prompt).toContain(
      `<verified-checkpoint source="refs/cow/unpushed/fixture&lt;&amp;&quot;" alias="${alias}" sha="${sha}"/>`,
    );
    expect(prompt).not.toContain(otherAlias);
    board.clearUnpushed(issue.id, [source]);
    expect(board.listVerifiedRunnerCheckpoints(session.id)).toEqual([]);
  } finally {
    await s.engine.close();
  }
});

it("only offers checkpoint tools to an authorized write role with corresponding permission", () => {
  expect([
    ...workerToolNames(testRole("worker", { tools: ["git_diff", "git_commit"] }), true),
  ]).toEqual(["git_diff", "git_commit"]);
  expect([...workerToolNames(testRole("worker", { tools: ["inspect_checkpoint"] }), true)]).toEqual(
    ["inspect_checkpoint"],
  );
  expect([...workerToolNames(testRole("worker", { tools: ["apply_checkpoint"] }), true)]).toEqual([
    "apply_checkpoint",
  ]);
  expect([
    ...workerToolNames(
      testRole("worker", { tools: ["inspect_checkpoint", "apply_checkpoint"] }),
      true,
    ),
  ]).toEqual(["inspect_checkpoint", "apply_checkpoint"]);
  expect([
    ...workerToolNames(testRole("worker", { tools: ["inspect_checkpoint", "apply_checkpoint"] })),
  ]).toEqual([]);
  expect([
    ...workerToolNames(
      testRole("explore", { tools: ["git_diff", "inspect_checkpoint", "apply_checkpoint"] }),
      true,
    ),
  ]).toEqual(["git_diff"]);
});

it("uses trusted scope and does not apply the checkpoint during preparation or inspection", async () => {
  const f = adapterFixture();
  const alias = checkpointAlias(f.session.id, 0);
  await expect(f.prepare([f.ref])).resolves.toEqual({
    head: f.session.publicationAnchor.base,
    runnerGeneration: f.generation,
  });
  expect(f.client.applyWorkspaceCheckpoint).not.toHaveBeenCalled();
  await expect(
    f.adapter.call(f.session.id, "inspect_checkpoint", { alias }),
  ).resolves.toMatchObject({
    base: f.session.publicationAnchor.base,
    head: f.sha,
  });
  expect(f.client.applyWorkspaceCheckpoint).not.toHaveBeenCalled();
  await expect(f.adapter.call(f.session.id, "apply_checkpoint", { alias })).resolves.toEqual({
    head: f.sha,
  });
  const expected = {
    issueId: f.issue.id,
    sessionId: f.session.id,
    generation: f.generation,
    branch: f.issue.branch,
    base: f.session.publicationAnchor.base,
    head: f.sha,
    reference: alias,
    slot: 0,
  };
  expect(f.client.inspectWorkspaceCheckpoint).toHaveBeenCalledWith(expected);
  expect(f.client.applyWorkspaceCheckpoint).toHaveBeenCalledExactlyOnceWith(expected);
});

it("rejects forged, foreign, stale and revoked checkpoint selections before runner calls", async () => {
  const f = adapterFixture();
  const alias = checkpointAlias(f.session.id, 0);
  await expect(
    f.adapter.call(f.session.id, "inspect_checkpoint", { alias, head: f.alternate }),
  ).rejects.toMatchObject({ error: { code: "invalid_input" } });
  await expect(
    f.adapter.call(f.session.id, "apply_checkpoint", { alias: checkpointAlias("ses_foreign", 0) }),
  ).rejects.toMatchObject({ error: { code: "forbidden" } });
  f.git.retained.mockResolvedValueOnce(f.alternate);
  await expect(f.adapter.call(f.session.id, "apply_checkpoint", { alias })).rejects.toMatchObject({
    error: { code: "conflict" },
  });
  f.board.listVerifiedRunnerCheckpoints
    .mockImplementationOnce(() => [{ source: f.ref, alias, sha: f.sha, slot: 0 }])
    .mockReturnValueOnce([]);
  await expect(f.adapter.call(f.session.id, "apply_checkpoint", { alias })).rejects.toMatchObject({
    error: { code: "conflict" },
  });
  expect(f.client.inspectWorkspaceCheckpoint).not.toHaveBeenCalled();
  expect(f.client.applyWorkspaceCheckpoint).not.toHaveBeenCalled();
});

it("does not import a foreign ref, an unverified SHA, or a list beyond its slot budget", async () => {
  const f = adapterFixture();
  await expect(f.prepare(["refs/cow/unpushed/ses_foreign"])).rejects.toMatchObject({
    error: { code: "conflict" },
  });
  f.git.retained.mockResolvedValueOnce(f.alternate);
  await expect(f.prepare([f.ref])).rejects.toMatchObject({ error: { code: "conflict" } });
  await expect(f.prepare(Array(33).fill(f.ref))).rejects.toMatchObject({
    error: { code: "limit" },
  });
  expect(f.client.prepareBundle).not.toHaveBeenCalled();
  expect(f.client.importCheckpoint).not.toHaveBeenCalled();
  expect(f.board.recordRunnerCheckpointAlias).not.toHaveBeenCalled();
});

it.each([
  ["absence_unverified", "conflict", false],
  ["cleanup_failed", "upstream", true],
] as const)(
  "maps runner-only %s without widening the public error protocol",
  async (code, mapped, retryable) => {
    const f = adapterFixture();
    f.client.prepareBundle.mockRejectedValueOnce(
      new RunnerError(code, "Private fixture detail.", retryable),
    );
    await expect(f.prepare()).rejects.toMatchObject({
      error: {
        code: mapped,
        message: "The runner could not confirm the scoped workspace operation.",
        retryable,
      },
    });
  },
);

it("reconciles confirmed absence after the runner explicitly requires bundle initialization", async () => {
  const f = adapterFixture();
  f.client.prepareBundle.mockRejectedValueOnce(
    new RunnerError("bundle_init_required", "Private initialization detail."),
  );
  await expect(f.prepare()).rejects.toMatchObject({
    error: {
      code: "forbidden",
      message: "The runner could not confirm the scoped workspace operation.",
    },
  });

  f.client.status.mockRejectedValue(new RunnerError("not_found", "Fixture status missing."));
  await expect(f.adapter.inspect(f.session.id)).resolves.toBeNull();
  await expect(f.adapter.discardPreparation(f.session.id)).rejects.toMatchObject({
    error: { code: "conflict" },
  });
  expect(f.client.terminationStatus).not.toHaveBeenCalled();

  f.client.preparationStatus.mockResolvedValueOnce({ state: "absent" });
  await expect(f.adapter.discardPreparation(f.session.id)).resolves.toBeUndefined();
  expect(f.client.preparationStatus).toHaveBeenLastCalledWith({
    issueId: f.issue.id,
    sessionId: f.session.id,
  });
  expect(f.client.terminationStatus).toHaveBeenCalledOnce();
  expect(f.client.cancelPreparation).not.toHaveBeenCalled();
});

it("reports an unknown live preparation when a sent request lost its response", async () => {
  const f = adapterFixture();
  f.client.prepareBundle.mockRejectedValueOnce(
    new RunnerError("upstream", "Fixture response lost."),
  );
  await expect(f.prepare()).rejects.toMatchObject({ error: { code: "upstream" } });
  f.client.status.mockRejectedValueOnce(new RunnerError("not_found", "Fixture status missing."));
  await expect(f.adapter.inspect(f.session.id)).rejects.toMatchObject({
    error: { code: "conflict" },
  });
  f.client.status.mockResolvedValueOnce({ ...(await f.client.status()), sessionId: "ses_other" });
  await expect(f.adapter.inspect(f.session.id)).rejects.toMatchObject({
    error: { code: "conflict" },
  });
});

it("requires affirmative runner absence before calling a missing preparation discarded", async () => {
  const f = adapterFixture();
  const missing = new RunnerError("not_found", "Fixture worktree is missing.");
  f.client.status.mockRejectedValue(missing);
  await expect(f.adapter.discardPreparation(f.session.id)).rejects.toMatchObject({
    error: { code: "conflict" },
  });
  expect(f.client.terminationStatus).not.toHaveBeenCalled();
  f.client.preparationStatus.mockResolvedValueOnce({ state: "absent" });
  await expect(f.adapter.discardPreparation(f.session.id)).resolves.toBeUndefined();
  expect(f.client.terminationStatus).toHaveBeenCalledOnce();
});

it("leaves a completed preparation with a missing worktree locked", async () => {
  const f = adapterFixture();
  f.client.status.mockResolvedValue({
    ...(await f.client.status()),
    worktreeMissing: true,
    incomplete: true,
  } as Awaited<ReturnType<typeof f.client.status>>);
  await expect(f.adapter.inspect(f.session.id)).rejects.toMatchObject({
    error: { code: "conflict" },
  });
  await expect(
    f.adapter.recoverInterruptedPreparation(f.session.id, { recordGeneration: vi.fn() }),
  ).resolves.toBe(false);
  expect(f.client.sealInterruptedPreparation).not.toHaveBeenCalled();
  await expect(f.adapter.preparationAbsent(f.session.id)).resolves.toBe(false);
  expect(f.client.cancelPreparation).not.toHaveBeenCalled();
});

it("seals only the exact journaled generation across a failed pending recovery", async () => {
  const f = adapterFixture();
  const generation = (await f.client.status()).generation;
  f.client.inspectInterruptedPreparation.mockResolvedValueOnce({ state: "pending", generation });
  f.client.sealInterruptedPreparation.mockRejectedValueOnce(
    new RunnerError("upstream", "Seal response lost."),
  );
  const recordGeneration = vi.fn();
  await expect(
    f.adapter.recoverInterruptedPreparation(f.session.id, { recordGeneration }),
  ).rejects.toMatchObject({ error: { code: "upstream" } });
  expect(recordGeneration).toHaveBeenCalledExactlyOnceWith(generation);
  expect(recordGeneration.mock.invocationCallOrder[0]).toBeLessThan(
    f.client.sealInterruptedPreparation.mock.invocationCallOrder[0] ?? 0,
  );

  // No fresh inspection may switch to another generation, even on a retry.
  await expect(
    f.adapter.recoverInterruptedPreparation(f.session.id, { recordGeneration, generation }),
  ).resolves.toBe(true);
  expect(f.client.inspectInterruptedPreparation).toHaveBeenCalledExactlyOnceWith({
    issueId: f.issue.id,
    sessionId: f.session.id,
  });
  expect(f.client.sealInterruptedPreparation.mock.calls).toEqual(
    [1, 2].map(() => [{ issueId: f.issue.id, sessionId: f.session.id, generation }]),
  );
  expect(f.client.cancelPreparation).not.toHaveBeenCalled();
  expect(f.client.stopAll).not.toHaveBeenCalled();
});

it("seals an absent session and can bind a pending generation discovered after a failed seal", async () => {
  const f = adapterFixture();
  const generation = (await f.client.status()).generation;
  f.client.inspectInterruptedPreparation
    .mockResolvedValueOnce({ state: "absent" })
    .mockResolvedValueOnce({ state: "pending", generation });
  f.client.sealInterruptedPreparation.mockRejectedValueOnce(
    new RunnerError("conflict", "The preparation arrived before the seal."),
  );
  const recordGeneration = vi.fn();
  await expect(
    f.adapter.recoverInterruptedPreparation(f.session.id, { recordGeneration }),
  ).rejects.toMatchObject({ error: { code: "conflict" } });
  expect(recordGeneration).not.toHaveBeenCalled();
  expect(f.client.sealInterruptedPreparation).toHaveBeenNthCalledWith(1, {
    issueId: f.issue.id,
    sessionId: f.session.id,
  });
  await expect(
    f.adapter.recoverInterruptedPreparation(f.session.id, { recordGeneration }),
  ).resolves.toBe(true);
  expect(recordGeneration).toHaveBeenCalledExactlyOnceWith(generation);
  expect(f.client.sealInterruptedPreparation).toHaveBeenNthCalledWith(2, {
    issueId: f.issue.id,
    sessionId: f.session.id,
    generation,
  });
});

it("requires positive generation evidence to reconcile a legacy unbound preparation", async () => {
  const f = adapterFixture();
  const recordGeneration = vi.fn();
  const recovery = { requirePositiveEvidence: true, recordGeneration };
  f.client.inspectInterruptedPreparation.mockResolvedValueOnce({ state: "absent" });
  await expect(f.adapter.recoverInterruptedPreparation(f.session.id, recovery)).resolves.toBe(
    false,
  );
  expect(f.client.sealInterruptedPreparation).not.toHaveBeenCalled();

  const generation = (await f.client.status()).generation;
  f.client.inspectInterruptedPreparation.mockResolvedValueOnce({ state: "pending", generation });
  await expect(f.adapter.recoverInterruptedPreparation(f.session.id, recovery)).resolves.toBe(true);
  expect(recordGeneration).toHaveBeenCalledExactlyOnceWith(generation);
  expect(f.client.sealInterruptedPreparation).toHaveBeenCalledExactlyOnceWith({
    issueId: f.issue.id,
    sessionId: f.session.id,
    generation,
  });
});

it.each(["existing generation", "existing null", "unsupported Runner", "bare absence"] as const)(
  "uses only saved seal evidence for absent legacy preparation (%s)",
  async (kind) => {
    const f = adapterFixture();
    const generation = (await f.client.status()).generation;
    f.client.inspectInterruptedPreparation.mockResolvedValue({ state: "absent" });
    const found = kind === "existing generation" || kind === "existing null";
    if (kind === "unsupported Runner") {
      f.client.verifyPreparationSeal.mockRejectedValue(
        new RunnerError("not_found", "Unknown route."),
      );
    } else {
      f.client.verifyPreparationSeal.mockResolvedValue({ state: found ? "sealed" : "unknown" });
    }
    const recordGeneration = vi.fn();
    const scope = kind === "existing generation" ? { generation } : {};
    for (let n = 0; n < 2; n++) {
      await expect(
        f.adapter.recoverInterruptedPreparation(f.session.id, {
          recordGeneration,
          requirePositiveEvidence: true,
          ...scope,
        }),
      ).resolves.toBe(found);
    }
    expect(f.client.verifyPreparationSeal).toHaveBeenCalledTimes(2);
    expect(f.client.verifyPreparationSeal).toHaveBeenLastCalledWith({
      issueId: f.issue.id,
      sessionId: f.session.id,
      ...scope,
    });
    expect(f.client.sealInterruptedPreparation).not.toHaveBeenCalled();
    expect(recordGeneration).not.toHaveBeenCalled();
  },
);

it.each(["sealed", "missing seal", "unknown", "auth failure"] as const)(
  "uses the old exact-generation retry only for an unsupported seal route (%s)",
  async (kind) => {
    const f = adapterFixture();
    const generation = (await f.client.status()).generation;
    f.client.inspectInterruptedPreparation.mockResolvedValue({ state: "absent" });
    if (kind === "unknown") f.client.verifyPreparationSeal.mockResolvedValue({ state: "unknown" });
    else
      f.client.verifyPreparationSeal.mockRejectedValue(
        kind === "auth failure"
          ? new RunnerError("forbidden", "Fixture refusal.")
          : new RunnerRouteUnsupported(),
      );
    if (kind === "missing seal")
      f.client.sealInterruptedPreparation.mockRejectedValue(
        new RunnerError("conflict", "Fixture seal missing."),
      );
    const recordGeneration = vi.fn();
    const recovery = { generation, requirePositiveEvidence: true, recordGeneration };
    if (kind === "missing seal")
      await expect(
        f.adapter.recoverInterruptedPreparation(f.session.id, recovery),
      ).rejects.toMatchObject({ error: { code: "conflict" } });
    else
      await expect(f.adapter.recoverInterruptedPreparation(f.session.id, recovery)).resolves.toBe(
        kind === "sealed",
      );
    if (kind === "sealed" || kind === "missing seal")
      expect(f.client.sealInterruptedPreparation).toHaveBeenCalledExactlyOnceWith({
        issueId: f.issue.id,
        sessionId: f.session.id,
        generation,
      });
    else expect(f.client.sealInterruptedPreparation).not.toHaveBeenCalled();
    expect(recordGeneration).not.toHaveBeenCalled();
    f.client.sealInterruptedPreparation.mockClear();
    const strictProof = expect(f.adapter.verifyHandoffSeal(f.session.id, generation));
    if (kind === "unknown") await strictProof.resolves.toBe(false);
    else await strictProof.rejects.toThrow();
    expect(f.client.sealInterruptedPreparation).not.toHaveBeenCalled();
  },
);

it.each(["complete", "unknown"] as const)(
  "does not seal when the authenticated recovery probe is %s",
  async (state) => {
    const f = adapterFixture();
    f.client.inspectInterruptedPreparation.mockResolvedValueOnce({ state });
    const recordGeneration = vi.fn();
    await expect(
      f.adapter.recoverInterruptedPreparation(f.session.id, { recordGeneration }),
    ).resolves.toBe(false);
    expect(recordGeneration).not.toHaveBeenCalled();
    expect(f.client.sealInterruptedPreparation).not.toHaveBeenCalled();
  },
);

it("uses a non-attesting guarded status for initial reporting, not ownership checks", async () => {
  const f = adapterFixture();
  await f.adapter.inspect(f.session.id, false);
  expect(f.client.status).toHaveBeenLastCalledWith(f.issue.id, true, false);
  await f.adapter.inspect(f.session.id);
  expect(f.client.status).toHaveBeenLastCalledWith(f.issue.id, true, true);
  await f.prepare();
  expect(f.client.status).toHaveBeenLastCalledWith(f.issue.id, false);
});

it("audits an authorized checkpoint upload even when the runner acknowledgment is lost", async () => {
  const f = adapterFixture();
  f.client.importCheckpoint.mockRejectedValueOnce(
    new RunnerError("upstream", "Fixture response lost."),
  );
  await expect(f.prepare([f.ref])).rejects.toMatchObject({ error: { code: "upstream" } });
  expect(f.board.recordRunnerCheckpointAlias).toHaveBeenCalledExactlyOnceWith(
    f.issue,
    f.session.id,
    f.ref,
    checkpointAlias(f.session.id, 0),
    f.sha,
    "authorized",
  );
  expect(f.board.recordRunnerCheckpointAlias.mock.invocationCallOrder[0]).toBeLessThan(
    f.client.importCheckpoint.mock.invocationCallOrder[0] ?? 0,
  );
});

it("accepts only authenticated absence after an acknowledged preparation", async () => {
  const f = adapterFixture();
  await f.prepare();
  f.client.status.mockRejectedValue(new RunnerError("not_found", "Fixture status is missing."));
  await expect(f.adapter.inspect(f.session.id)).rejects.toMatchObject({
    error: { code: "conflict" },
  });
  f.client.preparationStatus.mockResolvedValue({ state: "absent" });
  f.client.terminationStatus.mockResolvedValueOnce({ state: "unknown" });
  await expect(f.adapter.inspect(f.session.id)).rejects.toMatchObject({
    error: { code: "conflict" },
  });
  await expect(f.adapter.inspect(f.session.id)).resolves.toBeNull();
  await expect(f.adapter.discardPreparation(f.session.id)).resolves.toBeUndefined();
});

it("never turns a lost preparation response into absence", async () => {
  const f = adapterFixture();
  f.client.prepareBundle.mockRejectedValueOnce(new RunnerError("upstream", "Fixture reply lost."));
  await expect(f.prepare()).rejects.toMatchObject({ error: { code: "upstream" } });
  f.client.status.mockRejectedValue(new RunnerError("not_found", "Fixture status is missing."));
  f.client.preparationStatus.mockResolvedValue({ state: "absent" });
  await expect(f.adapter.inspect(f.session.id)).rejects.toMatchObject({
    error: { code: "conflict" },
  });
  expect(f.client.preparationStatus).not.toHaveBeenCalled();
});

it.each(["process wait", "ownership wait", "stop", "discard"] as const)(
  "checks a restore fence before each Runner change: %s",
  async (boundary) => {
    const f = adapterFixture();
    const head = f.session.publicationAnchor.base;
    const input = {
      sessionId: f.session.id,
      issueId: f.issue.id,
      branch: f.issue.branch,
      head,
      recreate: true,
      seed: new Uint8Array([7]),
    };
    let held = false;
    let removed = false;
    const budgetStopped = new Error("Fixture budget stopped");
    const fence = () => {
      if (held) throw budgetStopped;
    };
    const status = await f.client.status();
    let statusCalls = 0;
    f.client.status.mockImplementation(async () => {
      if (++statusCalls === 3 && boundary === "ownership wait") held = true;
      if (removed) throw new RunnerError("not_found", "Fixture absent");
      return status;
    });
    f.client.terminationStatus.mockImplementationOnce(async () => {
      if (boundary === "process wait") held = true;
      return { state: "gone" };
    });
    f.client.stopAll.mockImplementationOnce(async () => {
      if (boundary === "stop") held = true;
      return { stopped: 0 };
    });
    f.client.cancelPreparation.mockImplementation(async () => {
      removed = true;
      if (boundary === "discard") held = true;
      return {};
    });
    f.client.preparationStatus.mockImplementation(async () => ({
      state: removed ? "absent" : "present",
    }));
    f.client.prepareBundle.mockImplementation(async () => {
      removed = false;
      return { head, generation: f.generation };
    });

    await expect(f.adapter.restore(input, fence)).rejects.toBe(budgetStopped);
    expect(f.client.stopAll).toHaveBeenCalledTimes(
      boundary === "stop" || boundary === "discard" ? 1 : 0,
    );
    expect(f.client.cancelPreparation).toHaveBeenCalledTimes(boundary === "discard" ? 1 : 0);
    expect(f.client.prepareBundle).not.toHaveBeenCalled();
    if (boundary === "discard") {
      expect(removed).toBe(true);
      held = false;
      await f.adapter.restore(input, fence);
      expect(f.client.cancelPreparation).toHaveBeenCalledOnce();
      expect(f.client.prepareBundle).toHaveBeenCalledExactlyOnceWith(input, input.seed);
      expect(removed).toBe(false);
    }
  },
);
