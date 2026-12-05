import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { devNull, tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { expect, it, vi } from "vitest";
import { RunnerClient } from "../../runner/src/client.js";
import { ProcessTracker } from "../../runner/src/processes.js";
import { createRunnerHandler } from "../../runner/src/server.js";
import { Workspaces } from "../../runner/src/workspaces.js";
import { ManualClock } from "../src/clock.js";
import { Engine } from "../src/engine.js";
import { EngineGit } from "../src/workers/engine-git.js";
import { configureWriteRunner } from "../src/workers/runner-workspace.js";
import { RunnerWriteWorkspace } from "../src/workers/runner-write-workspace.js";
import { unconnectedWorkspace } from "../src/workers/workspace.js";
import { FakeRepo, FakeWorkers, ok, openThread, scriptedModel, testRole } from "./helpers.js";

const token = "fixture-runner-only-test-token";
const repoName = "acme/app";
const runnerEnv = { COW_RUNNER_URL: "http://127.0.0.1:8788", COW_RUNNER_TOKEN: token };

it("keeps writes off by default and requires authenticated, advertised runner features", async () => {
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
  const off = configureWriteRunner(runnerEnv, true, respond);
  expect(await off.check()).toBe("disabled");
  expect(() => off.requireStart(true)).toThrow(/disabled/);
  expect(calls).toEqual([]);
  const on = configureWriteRunner({ ...runnerEnv, COW_WORKER_WRITES: "1" }, true, respond);
  expect(await on.check()).toBe("runner_capabilities_missing");
  expect(() => on.requireStart(true)).toThrow(/does not advertise/);
  advertised = true;
  expect(await on.check()).toBe("runner_unavailable");
  expect(() => on.requireStart(true)).toThrow(/did not confirm/);
  authorized = true;
  expect(await on.check()).toBe("ready");
  expect(on.requireStart(true)).toBeUndefined();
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

it.runIf(process.platform === "linux")(
  "runs a fake-model write Worker through real runner HTTP and retains the verified commit without publishing",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "cow-write-adapter-"));
    const runnerRoot = join(root, "runner");
    const tracker = ProcessTracker.durable(runnerRoot);
    const workspaces = new Workspaces({ root: runnerRoot });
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
          projectId: project.id,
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
    } finally {
      await s.engine.close();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(root, { recursive: true, force: true, maxRetries: 5 });
    }
  },
  30_000,
);
