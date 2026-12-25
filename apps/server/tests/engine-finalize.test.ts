import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { devNull, tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GitHubRepoHost, PullOpenNoEffectError } from "../../../packages/repo-host/src/index.js";
import { RunnerClient } from "../../runner/src/client.js";
import {
  INSPECT_INTERRUPTED_PREPARATION,
  VERIFY_PREPARATION_SEAL,
} from "../../runner/src/generation.js";
import { ProcessTracker } from "../../runner/src/processes.js";
import { createRunnerHandler } from "../../runner/src/server.js";
import { TrackedProcessJournal } from "../../runner/src/tracked-processes.js";
import { Workspaces } from "../../runner/src/workspaces.js";
import { MOVE_SHUTDOWN_MS } from "../src/agents/scheduler.js";
import { WORKER_COMPLETED, WORKER_FAILED } from "../src/agents/wakes.js";
import { createApi } from "../src/api/app.js";
import { ManualClock } from "../src/clock.js";
import { migrateAuditReceipts } from "../src/db/audit.js";
import { agentWake } from "../src/db/schema.js";
import {
  BuiltinWorkers,
  Engine,
  EngineGit,
  type FinalizationGit,
  type FinalizationWorkspace,
  WorkerFinalizer,
} from "../src/engine.js";
import type { ModelRun } from "../src/models/connector.js";
import { openPublicationPull } from "../src/repositories/publication.js";
import { effectKey } from "../src/repositories/tools.js";
import { ToolFailure } from "../src/tools/errors.js";
import { checkOutbound } from "../src/tools/outbound.js";
import { canonicalJson } from "../src/tools/runner.js";
import { dispatchIssueDelegate, prepareWorkerCall } from "../src/tools/worker-dispatch.js";
import {
  recordBudgetHold,
  requestRuntimeHold,
  WorkerBudgetHeld,
} from "../src/workers/budget-hold.js";
import { trustedRemote } from "../src/workers/engine-git.js";
import {
  type CommitScan,
  type FinishControl,
  PreservationLimit,
  RepairCleanupFailure,
  RepositoryIdentityMismatch,
} from "../src/workers/finalization-ports.js";
import { PreservedRefs } from "../src/workers/preserved-refs.js";
import {
  PRESERVATION_BLOCKED_NOTICE,
  REDACTED_HOLD_STORAGE_NOTICE,
  REDACTED_RESULT_NOTICE,
  UNKNOWN_RESULT_HOLD_NOTICE,
} from "../src/workers/result-protection.js";
import { warnInterruptedCustomRunnerPreparation } from "../src/workers/runner-workspace.js";
import { RunnerWriteWorkspace } from "../src/workers/runner-write-workspace.js";
import { unconnectedWorkspace, type WorkspacePrepare } from "../src/workers/workspace.js";
import { fenceFinalizationWorkspace } from "../src/workers/workspace-fence.js";
import {
  FakeRepo,
  FakeWorkers,
  fails,
  fakePullStatus,
  ok,
  openThread,
  scriptedModel,
  setup,
  stopProjectBudget,
  testRole,
} from "./helpers.js";

const REPO = "acme/app";
const BRANCH = "cow/ship";
const BASE = "b".repeat(40);
const CLEAN = "c".repeat(40);
const OTHER = "d".repeat(40);
const LEAK = ["ghp", "_", "a1B2".repeat(9)].join("");

const TEST_REPOSITORY = { host: "git.example.test", name: REPO };

function shellArgument(value: string): string {
  return `'${value.replaceAll("'", "'\"'\"'")}'`;
}

function testGit(cwd: string, ...args: string[]): string {
  return testGitBytes(cwd, args).toString("utf8").trim();
}

function testGitBytes(cwd: string, args: string[], input?: Buffer): Buffer {
  return execFileSync(
    "git",
    [
      "-c",
      `core.hooksPath=${devNull}`,
      "-c",
      "commit.gpgSign=false",
      "-c",
      "tag.gpgSign=false",
      ...args,
    ],
    {
      cwd,
      ...(input === undefined ? {} : { input }),
      env: {
        PATH: process.env.PATH ?? "",
        LANG: "C",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: devNull,
        GIT_CONFIG_SYSTEM: devNull,
        GIT_TERMINAL_PROMPT: "0",
      },
    },
  );
}

class TestWorkspace implements FinalizationWorkspace {
  branch: string | null = BRANCH;
  head = CLEAN;
  active = 0;
  dirty: string[] = [];
  missing = false;
  interruptRestore = false;
  readonly operations: string[] = [];
  readonly restores: Parameters<FinalizationWorkspace["restore"]>[0][] = [];
  readonly prepared: WorkspacePrepare[] = [];

  async prepare(request: WorkspacePrepare) {
    this.prepared.push(request);
    return { head: this.head };
  }

  async discardPreparation() {
    this.operations.push("discard-preparation");
  }
  async call() {
    return { ok: true };
  }
  async stopAll() {
    this.operations.push("stop");
    return { stopped: 0 };
  }
  async running() {
    this.operations.push("running");
    return this.active;
  }
  async inspect(_sessionId?: string, _attestIndex?: boolean) {
    this.operations.push("inspect");
    return this.missing
      ? null
      : { branch: this.branch, head: this.head, dirtyPaths: [...this.dirty] };
  }
  async discard() {
    this.operations.push("discard");
    return this.dirty.splice(0);
  }
  async bundle() {
    this.operations.push("bundle");
    return new Uint8Array([1]);
  }
  async restore(input: Parameters<FinalizationWorkspace["restore"]>[0]) {
    this.operations.push("restore");
    this.restores.push(input);
    if (this.interruptRestore) {
      this.missing = true;
      throw new ToolFailure("upstream", "Fixture restore was interrupted.");
    }
    this.missing = false;
    this.head = input.head;
  }
}

function safeCommit(value: string, contents = "ordinary fixture"): CommitScan {
  return {
    sha: value,
    message: "Implement requested change.",
    raw: "Implement requested change.",
    descendsFromBase: true,
    files: [{ path: "src/file.ts", contents: [contents] }],
  };
}

class TestGit implements FinalizationGit {
  readonly refs = new Map<string, string>();
  readonly scans: string[] = [];
  readonly pushes: string[] = [];
  readonly pushLeases: (string | null)[] = [];
  readonly provenAncestry = new Set<string>();
  inspectError?: Error;
  validateError?: Error;
  commits = [safeCommit(CLEAN)];
  failPush = false;

  constructor(
    readonly repo: FakeRepo,
    readonly ops: string[],
  ) {}

  async inspect(input: Parameters<FinalizationGit["inspect"]>[0]) {
    this.ops.push("git-inspect");
    const commits = this.commits.filter(
      ({ sha }) => sha !== input.from && (sha !== OTHER || input.head === OTHER),
    );
    return {
      commits: async () => commits.map(({ sha }) => sha),
      scan: async (sha: string) => {
        this.scans.push(sha);
        if (this.inspectError !== undefined) throw this.inspectError;
        const result = commits.find((commit) => commit.sha === sha);
        if (!result) throw new Error("test commit missing");
        return result;
      },
      files: async () => ["src/file.ts"],
      validatePush: () => {
        if (this.validateError !== undefined) throw this.validateError;
      },
      push: async (_project: unknown, branch: string, sha: string, expected: string | null) => {
        this.pushes.push(sha);
        this.pushLeases.push(expected);
        this.ops.push("push");
        if (this.failPush) throw new Error("Fixture push failed.");
        this.repo.branches.set(`${REPO}:${branch}`, sha);
      },
      keep: async (ref: string, sha: string) => {
        this.refs.set(ref, sha);
      },
      close: async () => {
        this.ops.push("close-quarantine");
      },
    };
  }

  async retained(_project: string, ref: string) {
    return this.refs.get(ref) ?? null;
  }
  async seed(_project: string, ref: string, sha: string) {
    if (this.refs.get(ref) !== sha) throw new Error("test reference missing");
    return new Uint8Array([1]);
  }
  async isAncestor(_project: string, ancestor: string, descendant: string) {
    return ancestor === descendant || this.provenAncestry.has(`${ancestor}:${descendant}`);
  }
  async retainCheckpoint(_project: string, source: string, target: string, sha: string) {
    if (this.refs.get(source) !== sha) throw new Error("test checkpoint missing");
    this.refs.set(target, sha);
  }
  async drop(_project: string, ref: string) {
    this.refs.delete(ref);
  }
  async purge() {
    this.ops.push("purge");
  }
}

const databases: Engine[] = [];
const scratch: string[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const db of databases.splice(0)) db.close();
  for (const dir of scratch.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function fixture(
  recoveryMs?: number,
  workerText?: string | readonly string[],
  databasePath?: string,
) {
  const quiet = scriptedModel([]).model;
  const workerSteps = typeof workerText === "string" ? [workerText] : (workerText ?? []);
  const s = setup({
    ...(databasePath === undefined ? {} : { databasePath }),
    ...(workerText === undefined
      ? {}
      : {
          models: {
            coordinator: { model: quiet },
            orchestrator: { model: quiet },
            "test-model": { model: scriptedModel(workerSteps.map((text) => ({ text }))).model },
          },
        }),
  });
  databases.push(s.engine);
  const { call } = await openThread(s);
  const issue = await ok(s, call, "issue_save", {
    title: "Make requested change",
    spec: { allowedPaths: ["src/**"] },
  });
  const started = await ok(s, call, "worker_call", {
    issueId: issue.id,
    role: "worker",
    branchSlug: "ship",
    directive: "Implement the issue.",
    reason: "A focused change.",
  });
  const session = String(started.sessionId);
  const issueId = String(issue.id);
  const workspace = new TestWorkspace();
  const git = new TestGit(s.repo, workspace.operations);
  s.repo.branches.set(`${REPO}:main`, BASE);
  const finalizer = new WorkerFinalizer({
    board: s.engine.board,
    log: s.engine.log,
    ids: s.engine.ids,
    systemActorId: s.engine.system.id,
    repo: s.repo,
    workspace,
    git,
    attempts: 2,
    retryDelayMs: 0,
    ...(recoveryMs === undefined ? {} : { recoveryMs }),
  });
  return { ...s, call, session, issueId, workspace, git, finalizer };
}

function deferred<T>() {
  let complete: (value: T) => void = () => {
    throw new Error("The test promise was not initialized.");
  };
  const promise = new Promise<T>((resolve) => {
    complete = resolve;
  });
  return { promise, resolve: complete };
}

function boardMeta(f: Awaited<ReturnType<typeof fixture>>) {
  return {
    actor: { kind: "human" as const, id: f.ownerId },
    trust: "principal" as const,
    threadId: f.call.threadId,
  };
}

it.each(["ordinary", "same Runner recovery", "different Runner recovery"] as const)(
  "keeps Runner ownership evidence private and gates stopped DB rollback (%s)",
  async (mode) => {
    const dir = await mkdtemp(path.join(tmpdir(), "cow-runner-rollback-proof-"));
    scratch.push(dir);
    const dbPath = path.join(dir, "stop.sqlite");
    const f = await fixture(
      undefined,
      JSON.stringify({ status: "done", summary: "Fixture finished." }),
      dbPath,
    );
    const original = "original-runner-owner-fixture";
    Object.assign(f.workspace, {
      preparationOwner: () =>
        mode === "different Runner recovery" ? "changed-runner-fixture" : original,
    });
    const { board, log, database } = f.engine;
    const row = board.getSession(f.session);
    if (row === undefined) throw new Error("Fixture session missing.");
    const workerMeta = {
      projectId: f.projectId,
      threadId: f.call.threadId,
      actor: { kind: "worker" as const, id: row.workerId },
      trust: "relay" as const,
    };
    if (mode === "ordinary") {
      const request = f.workers.started[0];
      if (request === undefined) throw new Error("Fixture start missing.");
      const worker = new BuiltinWorkers({
        board,
        log,
        ids: f.engine.ids,
        clock: f.engine.clock,
        connector: f.engine.connector,
        workspace: f.workspace,
        finalizer: f.finalizer,
      });
      await worker.start(request);
      await vi.waitFor(() => expect(board.getSession(f.session)?.state).toBe("complete"));
    } else {
      const payload = { sessionId: f.session, issueId: f.issueId };
      log.append({
        ...workerMeta,
        type: "session.preparing",
        payload: { ...payload, runnerOwnerFingerprint: original },
      });
      log.append({ ...workerMeta, type: "session.prepared", payload });
      board.beginFinish(f.session, "error", [], true);
      board.updateFinish(f.session, {
        plan: {
          headSha: null,
          filesChanged: [],
          resetHead: null,
          unpushedSha: null,
          consume: false,
        },
      });
      await f.finalizer.recover();
      expect(f.workspace.restores).toEqual([]);
    }
    expect(board.getSession(f.session)?.finalizedAt).not.toBeNull();
    const preparingSeq = log
      .list({
        projectId: f.projectId,
        sessionId: f.session,
        types: ["session.preparing"],
        latest: 1,
      })
      .at(-1)?.seq;
    expect(preparingSeq).toEqual(expect.any(Number));
    const proof = board.getExternal(`worker-runner-quiet:${f.session}:${preparingSeq}`);
    if (mode === "different Runner recovery") expect(proof).toBeUndefined();
    else {
      expect(proof?.result).toEqual({
        disposition: "runner_owner_matched",
        sessionId: f.session,
        issueId: f.issueId,
        preparingSeq,
      });
      expect(JSON.stringify(proof)).not.toContain(original);
    }
    const terminal = log.list({
      projectId: f.projectId,
      sessionId: f.session,
      types: ["session.finalized"],
    });
    expect(terminal).toHaveLength(1);
    expect(JSON.stringify(terminal)).not.toMatch(
      /runner_owner_matched|verifiedRunnerPreparingSeq|original-runner-owner-fixture/,
    );
    const copy = path.join(dir, "stopped-copy.sqlite");
    await database.sqlite.backup(copy);
    const command = new URL(
      "../../../scripts/check-server-redaction-rollback.mjs",
      import.meta.url,
    );
    const result = spawnSync(process.execPath, [decodeURIComponent(command.pathname), copy], {
      encoding: "utf8",
    });
    expect(result.status).toBe(mode === "different Runner recovery" ? 1 : 0);
    if (mode === "different Runner recovery")
      expect(result.stderr).toContain("write preparation is unresolved");
  },
);

it.each([false, true])(
  "records one scoped legacy discard from an existing seal and passes rollback (selected: %s)",
  async (selected) => {
    const dir = await mkdtemp(path.join(tmpdir(), "cow-legacy-seal-finalize-"));
    scratch.push(dir);
    const dbPath = path.join(dir, "fixture.sqlite");
    const f = await fixture(undefined, undefined, dbPath);
    const { board, log, database } = f.engine;
    const row = board.getSession(f.session);
    if (row === undefined) throw new Error("Fixture session missing.");
    const generation = "10000000-0000-4000-8000-000000000000";
    const scope = { sessionId: f.session, issueId: f.issueId };
    const fullToken = "synthetic original Runner credential";
    const paths: string[] = [];
    const client = new RunnerClient({
      baseUrl: "http://127.0.0.1:11234",
      token: fullToken,
      fetch: async (input, init) => {
        const request = new Request(input, init);
        const route = new URL(request.url).pathname;
        paths.push(route);
        expect(request.headers.get("authorization")).toBe(`Bearer ${fullToken}`);
        if (route === INSPECT_INTERRUPTED_PREPARATION) {
          expect(await request.json()).toEqual(scope);
          return Response.json({ state: "absent" });
        }
        expect(route).toBe(VERIFY_PREPARATION_SEAL);
        expect(await request.json()).toEqual(selected ? { ...scope, generation } : scope);
        return Response.json({ state: "sealed" });
      },
    });
    const workspace = new RunnerWriteWorkspace({
      board,
      client,
      repo: f.repo,
      read: unconnectedWorkspace,
      git: {
        checkoutSeed: vi.fn(),
        retained: f.git.retained.bind(f.git),
        seed: f.git.seed.bind(f.git),
      },
      source: () => ({ source: path.join(dir, "unused-source") }),
      admit: () => true,
      preparationOwner: () => "fixture-runner-owner",
    });
    const finalizer = new WorkerFinalizer({
      board,
      log,
      repo: f.repo,
      workspace,
      git: f.git,
      ids: f.engine.ids,
      systemActorId: f.engine.system.id,
    });
    const meta = { projectId: f.projectId, threadId: f.call.threadId, trust: "relay" as const };
    log.append({
      ...meta,
      actor: { kind: "worker", id: row.workerId },
      type: "session.preparing",
      payload: scope,
    });
    if (selected)
      log.append({
        ...meta,
        actor: { kind: "system", id: f.engine.system.id },
        type: "session.prepare_retirement_selected",
        payload: { ...scope, generation },
      });
    board.beginFinish(f.session, "error", [], true);
    const query = {
      projectId: f.projectId,
      sessionId: f.session,
      types: ["session.prepare_discarded"],
    };
    expect(log.list(query)).toEqual([]);
    await finalizer.recover();
    await finalizer.recover();
    expect(paths).toEqual([INSPECT_INTERRUPTED_PREPARATION, VERIFY_PREPARATION_SEAL]);
    expect(board.getSession(f.session)).toMatchObject({
      finalizedAt: expect.any(String),
      state: "error",
    });
    const discards = log.list(query);
    expect(discards).toHaveLength(1);
    expect(discards[0]?.line.payload).toEqual({ ...scope, outcome: "error", recovered: true });
    const copy = path.join(dir, "stopped.sqlite");
    await database.sqlite.backup(copy);
    const script = new URL("../../../scripts/check-server-redaction-rollback.mjs", import.meta.url);
    const check = spawnSync(process.execPath, [decodeURIComponent(script.pathname), copy], {
      encoding: "utf8",
    });
    expect(check.status).toBe(0);
    expect(check.stdout).toContain("No unresolved Worker write preparations");
    expect(JSON.stringify(discards) + check.stdout + check.stderr).not.toMatch(
      /fixture-runner-owner|synthetic original Runner credential|stopped\.sqlite/,
    );
  },
);

describe("Worker finalization", () => {
  it.each([
    ["done", "complete", "session.worker_completed"],
    ["error", "error", "session.worker_failed"],
  ] as const)(
    "persists one %s finalization wake for the origin and runs it once after restart",
    async (outcome, state, type) => {
      const dir = await mkdtemp(path.join(tmpdir(), "cow-finalize-wake-"));
      scratch.push(dir);
      const databasePath = path.join(dir, "wake.sqlite");
      const f = await fixture(undefined, undefined, databasePath);
      const paused = vi.spyOn(f.engine.scheduler, "enqueue").mockImplementation(() => {});
      f.engine.board.beginFinish(f.session, outcome);
      try {
        await f.finalizer.recover();
        await f.finalizer.recover();
        expect(f.engine.board.getSession(f.session)?.state).toBe(state);
        const notices = f.engine.log.list({
          projectId: f.projectId,
          sessionId: f.session,
          types: [type],
        });
        expect(notices).toHaveLength(1);
        const wake = notices[0]?.line;
        if (wake === undefined || wake.causedBy === undefined)
          throw new Error("Missing recovery wake evidence.");
        expect(wake).toMatchObject({
          actor: { kind: "system", id: f.engine.system.id },
          trust: "relay",
          payload: { sessionId: f.session, issueId: f.issueId },
        });
        expect(f.engine.log.get(wake.causedBy)?.line).toMatchObject({
          type: "activity.created",
          payload: {
            sessionId: f.session,
            authorId: f.engine.system.id,
            type: outcome === "done" ? "response" : "error",
          },
        });
        const rows = (engine: Engine) =>
          engine.database.db
            .select()
            .from(agentWake)
            .all()
            .filter(({ triggerId }) => triggerId === wake.id);
        expect(rows(f.engine)).toMatchObject([
          { state: "queued", agentId: f.call.agent.id, attempts: 0 },
        ]);
        const quiet = scriptedModel([]);
        const start = () =>
          new Engine({
            databasePath,
            clock: f.clock,
            repo: f.repo,
            workers: new FakeWorkers(),
            models: { coordinator: { model: quiet.model }, orchestrator: { model: quiet.model } },
            defaults: { coordinator: "coordinator", orchestrator: "orchestrator" },
          });
        paused.mockRestore();
        await f.engine.close();
        const reopened = start();
        try {
          await reopened.idle();
          expect(quiet.prompts).toHaveLength(1);
          expect(rows(reopened)).toMatchObject([
            { state: "done", agentId: f.call.agent.id, attempts: 1 },
          ]);
          expect(
            reopened.log.list({ types: ["agent.wake_completed"], causedBy: wake.id }),
          ).toHaveLength(1);
        } finally {
          await reopened.close();
        }
        const again = start();
        try {
          await again.idle();
          expect(quiet.prompts).toHaveLength(1);
          expect(rows(again)).toMatchObject([{ state: "done", attempts: 1 }]);
        } finally {
          await again.close();
        }
      } finally {
        paused.mockRestore();
        await f.engine.close();
      }
    },
  );

  it.each(["bundle", "commits"] as const)(
    "releases a verification-limited %s only after confirmed discard",
    async (source) => {
      const f = await fixture();
      const failure = new ToolFailure("limit", "Fixture verification limit.");
      if (source === "bundle") vi.spyOn(f.workspace, "bundle").mockRejectedValue(failure);
      else {
        const inspect = f.git.inspect.bind(f.git);
        vi.spyOn(f.git, "inspect").mockImplementation(async (input) => {
          const quarantine = await inspect(input);
          return {
            ...quarantine,
            commits: async () => {
              throw failure;
            },
          };
        });
      }
      vi.spyOn(f.workspace, "discardPreparation").mockRejectedValueOnce(
        new ToolFailure("upstream", "Fixture cleanup was interrupted."),
      );
      await expect(f.finalizer.finalize(f.session, "done")).rejects.toMatchObject({
        error: { code: "upstream" },
      });
      expect(f.engine.board.getSession(f.session)?.finalizedAt).toBeNull();
      expect(f.engine.board.getFinish(f.session)?.plan).toMatchObject({
        verificationRejected: "limit",
      });
      const final = await f.finalizer.finalize(f.session, "done");
      expect(final).toMatchObject({ verificationRejected: true, headSha: null });
      expect(f.git.pushes).toEqual([]);
      expect(f.workspace.operations).toContain("discard-preparation");
      expect(f.engine.board.getSession(f.session)?.finalizedAt).not.toBeNull();
      expect(f.engine.log.list({ types: ["session.verification_rejected"] })).toHaveLength(1);
    },
  );

  it("retains checked recovered work and notifies the owner without reporting publication", async () => {
    const f = await fixture();
    const row = f.engine.board.getSession(f.session);
    if (row === undefined) throw new Error("missing session");
    f.engine.log.append({
      projectId: f.projectId,
      threadId: f.call.threadId,
      actor: { kind: "worker", id: row.workerId },
      trust: "relay",
      type: "session.started",
      payload: { sessionId: f.session },
    });
    const finalizer = new WorkerFinalizer({
      board: f.engine.board,
      log: f.engine.log,
      ids: f.engine.ids,
      systemActorId: f.engine.system.id,
      repo: f.repo,
      messages: f.engine.messages,
      workspace: f.workspace,
      git: f.git,
    });
    await finalizer.recover();
    await f.engine.idle();
    expect(f.git.pushes).toEqual([]);
    expect(f.engine.board.listUnpushed(f.issueId)).toMatchObject([{ sha: CLEAN }]);
    const notices = f.engine.log
      .list({ types: ["message.session.event"] })
      .map(({ line }) => line.payload);
    expect(notices).toContainEqual(
      expect.objectContaining({
        to: { kind: "human", id: f.ownerId },
        body: expect.objectContaining({
          activity: expect.objectContaining({
            action: "recovery_retained",
            result: expect.stringContaining("without publication"),
          }),
        }),
      }),
    );
  });

  it("processes unfinished sessions before retained checkpoint cleanup", async () => {
    const f = await fixture();
    const first = f.engine.board.getSession(f.session);
    if (first === undefined) throw new Error("missing session");
    await f.finalizer.finalize(f.session, "done", { deferRelease: true });
    f.engine.board.finalizeSession(f.session, { ...boardMeta(f), projectId: f.projectId });
    const second = f.engine.board.createSession(
      {
        issueId: f.issueId,
        workerId: first.workerId,
        roleId: "worker",
        model: "test-model",
        effort: "medium",
        trigger: "worker_call",
        directiveCommentId: null,
        writes: true,
        state: "pending",
        branch: BRANCH,
      },
      boardMeta(f),
    );
    f.engine.log.append({
      projectId: f.projectId,
      threadId: f.call.threadId,
      actor: { kind: "worker", id: first.workerId },
      trust: "relay",
      type: "session.started",
      payload: { sessionId: second.id, phase: "before_prepare" },
    });
    const oldCleanup = vi
      .spyOn(f.finalizer, "cleanupReleasedSession")
      .mockImplementation(async (sessionId) => {
        if (sessionId === first.id) {
          expect(f.engine.board.getSession(second.id)).toMatchObject({
            state: "error",
            finalizedAt: expect.any(String),
          });
        }
      });
    await f.finalizer.recover();
    expect(oldCleanup).toHaveBeenCalledWith(first.id, expect.any(AbortSignal));
  });

  it("marks a failed correction and does not publish a previously accepted turn", async () => {
    const f = await fixture();
    f.git.commits = [
      { ...safeCommit(CLEAN), files: [{ path: "outside/fixture.ts", contents: ["fixture"] }] },
    ];
    const correction = vi.fn(async () => {
      throw new ToolFailure("upstream", "Fixture correction failed.");
    });
    const result = await f.finalizer.finalize(f.session, "done", { repair: correction });
    expect(correction).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ correctionFailed: true, headSha: null });
    expect(f.git.pushes).toHaveLength(0);
    expect(f.engine.log.list({ types: ["session.correction_failed"] })).toHaveLength(1);
  });

  it("bubbles a budget denial from repair and does not recover its held write finalization", async () => {
    const f = await fixture();
    f.engine.board.setSessionState(f.session, "active", {
      ...boardMeta(f),
      projectId: f.projectId,
    });
    f.git.commits = [
      { ...safeCommit(CLEAN), files: [{ path: "outside/fixture.ts", contents: ["fixture"] }] },
    ];
    const error = new WorkerBudgetHeld("budget_stop_requested");
    let atHold: string[] = [];
    const correction = vi.fn(async () => {
      atHold = [...f.workspace.operations];
      const row = f.engine.board.getSession(f.session);
      if (!row) throw new Error("Missing write fixture.");
      recordBudgetHold(
        f.engine.log,
        { ...boardMeta(f), projectId: f.projectId },
        row.id,
        row.issueId,
        error.reason,
      );
      throw error;
    });
    await expect(f.finalizer.finalize(f.session, "done", { repair: correction })).rejects.toBe(
      error,
    );
    expect(correction).toHaveBeenCalledTimes(1);
    expect(f.workspace.operations).toEqual(atHold);
    expect(f.git.pushes).toEqual([]);
    await f.finalizer.recover();
    expect(f.workspace.operations).toEqual(atHold);
    expect(f.engine.board.getSession(f.session)).toMatchObject({
      state: "active",
      finalizedAt: null,
    });
  });

  it.each(["live cancellation", "interrupted cleanup"] as const)(
    "persists a correction-held write cancellation before cleanup (%s)",
    async (mode) => {
      const dir = await mkdtemp(path.join(tmpdir(), "cow-held-write-cancel-"));
      scratch.push(dir);
      const databasePath = path.join(dir, "held.sqlite");
      const f = await fixture(
        undefined,
        JSON.stringify({ status: "done", summary: "Fixture change is ready." }),
        databasePath,
      );
      const request = f.workers.started[0];
      if (!request) throw new Error("Fixture start missing.");
      f.workspace.dirty = ["src/fixture.ts"];
      const inspect = f.workspace.inspect.bind(f.workspace);
      vi.spyOn(f.workspace, "inspect").mockImplementation((id, attest) => {
        if (attest === false) {
          // Exercise the legacy correction-only marker, not a committed project stop.
          vi.spyOn(f.engine.board, "workerBudgetBlock").mockReturnValue("budget_stop_unconfirmed");
        }
        return inspect(id, attest);
      });
      const worker = new BuiltinWorkers({
        board: f.engine.board,
        log: f.engine.log,
        ids: f.engine.ids,
        clock: f.engine.clock,
        connector: f.engine.connector,
        workspace: f.workspace,
        finalizer: f.finalizer,
      });
      await worker.start(request);
      await vi.waitFor(() =>
        expect(
          f.engine.log.list({ sessionId: f.session, types: ["session.budget_send_held"] }),
        ).toHaveLength(1),
      );
      expect(f.engine.board.getFinish(f.session)).toMatchObject({
        outcome: "done",
        retainOnly: true,
        plan: null,
        proposal: null,
      });
      const cut = new AbortController();
      const update = f.engine.board.updateFinish.bind(f.engine.board);
      const planned: string[] = [];
      vi.spyOn(f.engine.board, "updateFinish").mockImplementation((id, patch) => {
        update(id, patch);
        if (id === f.session && patch.plan) {
          planned.push(f.engine.board.getFinish(id)?.outcome ?? "missing");
          if (mode === "interrupted cleanup") cut.abort(new Error("Fixture process cut."));
        }
      });
      if (mode === "live cancellation") {
        await worker.cancel(f.session, "Explicit fixture cancellation.");
        expect(f.engine.board.getSession(f.session)).toMatchObject({
          state: "canceled",
          headSha: null,
          finalizedAt: expect.any(String),
        });
      } else {
        await expect(
          f.finalizer.finalize(f.session, "canceled", { signal: cut.signal }),
        ).rejects.toThrow("Fixture process cut.");
        expect(f.engine.board.getSession(f.session)?.finalizedAt).toBeNull();
        expect(f.engine.board.getFinish(f.session)?.plan).not.toBeNull();
        await worker.shutdown();
        await f.engine.close();
        // Leave the first boot recovery unable to verify quiescence so the
        // repeat owner cancellation must resume the same durable plan.
        f.workspace.active = 1;
        const quiet = scriptedModel([]).model;
        const engine = new Engine({
          databasePath,
          models: { quiet: { model: quiet } },
          defaults: { coordinator: "quiet", orchestrator: "quiet" },
          repo: f.repo,
          finalization: { workspace: f.workspace, git: f.git },
        });
        databases.push(engine);
        await engine.recoverBoardDispatches();
        expect(engine.board.getSession(f.session)?.finalizedAt).toBeNull();
        expect(engine.board.getFinish(f.session)).toMatchObject({
          outcome: "canceled",
          retainOnly: true,
        });
        f.workspace.active = 0;
        expect(
          await ok({ ...f, engine }, f.call, "worker_cancel", {
            sessionId: f.session,
            reason: "Repeat fixture cancellation.",
          }),
        ).toMatchObject({ state: "canceled" });
        expect(engine.board.getSession(f.session)?.finalizedAt).not.toBeNull();
        expect(quiet.doGenerateCalls).toEqual([]);
      }
      expect(planned).toEqual(["canceled"]);
      expect(f.git.pushes).toEqual([]);
    },
  );

  it("does not replace a prior uncertain publication with a held cancellation", async () => {
    const f = await fixture();
    const { board, log } = f.engine;
    const meta = { ...boardMeta(f), projectId: f.projectId };
    board.setSessionState(f.session, "active", meta);
    board.beginFinish(f.session, "done", [], true);
    board.updateFinish(f.session, {
      publicationRefusal: "push_outcome_unknown",
      proposal: { candidate: CLEAN, base: BASE, expected: null, checkedFiles: ["src/file.ts"] },
    });
    const prior = board.getFinish(f.session);
    recordBudgetHold(log, meta, f.session, f.issueId, "budget_stop_requested");
    await expect(f.finalizer.finalize(f.session, "canceled")).rejects.toThrow(
      "Prior Worker finalization requires reconciliation.",
    );
    expect(board.getFinish(f.session)).toEqual(prior);
    expect(board.getSession(f.session)?.finalizedAt).toBeNull();
    expect(f.workspace.operations).toEqual([]);
    expect(f.git.pushes).toEqual([]);
  });

  it("holds the branch lease until process quiescence is verified", async () => {
    const f = await fixture();
    f.workspace.active = 1;
    await expect(f.finalizer.finalize(f.session, "error")).rejects.toMatchObject({
      error: { code: "conflict" },
    });
    expect(f.workspace.operations).toEqual(["stop", "running"]);
    const row = f.engine.board.getSession(f.session);
    expect(row?.finalizedAt).toBeNull();
    expect(f.git.pushes).toEqual([]);
  });

  it("keeps a coordinated concrete finalizer's lease until the terminal transaction releases it", async () => {
    const f = await fixture();
    const result = await f.finalizer.finalize(f.session, "done", { deferRelease: true });
    expect(f.engine.board.getSession(f.session)?.finalizedAt).toBeNull();
    expect(f.engine.log.list({ types: ["session.finalized"] })).toHaveLength(0);
    expect(
      f.engine.board.unfinished().find(({ session }) => session.id === f.session)?.finish,
    ).toMatchObject({
      plan: expect.objectContaining({ headSha: result.headSha }),
    });
    f.engine.board.finalizeSession(
      f.session,
      {
        actor: { kind: "system", id: f.engine.system.id },
        trust: "relay",
        threadId: f.call.threadId,
        projectId: f.projectId,
      },
      { headSha: result.headSha, filesChanged: result.filesChanged },
    );
    expect(f.engine.board.getSession(f.session)?.finalizedAt).not.toBeNull();
    expect(f.engine.log.list({ types: ["session.finalized"] })).toHaveLength(1);
    await f.finalizer.cleanupReleasedSession(f.session);
  });

  it("does not publish or release after a timed-out finalizer's suspended inspection returns", async () => {
    const f = await fixture();
    const controller = new AbortController();
    const started = deferred<void>();
    const settled = deferred<Awaited<ReturnType<TestWorkspace["inspect"]>>>();
    f.workspace.inspect = async () => {
      started.resolve();
      return settled.promise;
    };
    const first = f.finalizer.finalize(f.session, "done", {
      deferRelease: true,
      signal: controller.signal,
    });
    await started.promise;
    const timeout = new Error("Finalizer deadline expired.");
    controller.abort(timeout);
    expect(f.finalizer.finalize(f.session, "error")).toBe(first);
    const rejection = expect(first).rejects.toBe(timeout);
    settled.resolve({ branch: "cow/ship", head: BASE, dirtyPaths: [] });
    await rejection;
    expect(f.git.pushes).toEqual([]);
    expect(f.engine.board.getSession(f.session)?.finalizedAt).toBeNull();
    expect(f.engine.log.list({ types: ["session.finalized"] })).toHaveLength(0);
  });

  it("releases a discarded preparation without inspecting a worktree", async () => {
    const f = await fixture();
    f.workspace.missing = true;
    const completed = await f.finalizer.finalize(f.session, "canceled", {
      preparationDiscarded: true,
    });
    expect(completed.headSha).toBeNull();
    expect(f.workspace.operations).toEqual([]);
    expect(f.engine.board.getSession(f.session)?.finalizedAt).not.toBeNull();
  });

  it.each([
    { blocked: true, storageFailure: "none", terminalFailure: false },
    { blocked: false, storageFailure: "none", terminalFailure: false },
    { blocked: true, storageFailure: "transient", terminalFailure: false },
    { blocked: true, storageFailure: "persistent", terminalFailure: false },
    { blocked: true, storageFailure: "persistent", terminalFailure: true },
    { blocked: true, storageFailure: "none", terminalFailure: true },
  ])(
    "recovers interrupted Worker cancellation (blocked: $blocked, storage: $storageFailure, terminal write failed: $terminalFailure)",
    async ({ blocked, storageFailure, terminalFailure }) => {
      const dir = await mkdtemp(path.join(tmpdir(), "cow-finalize-cancel-"));
      scratch.push(dir);
      const databasePath = path.join(dir, "cancel.sqlite");
      const summary = "Ordinary result policy fixture.";
      const f = await fixture(undefined, JSON.stringify({ status: "done", summary }), databasePath);
      const request = f.workers.started[0];
      if (!request) throw new Error("Fixture start missing.");
      if (blocked) {
        vi.spyOn(f.engine.connector, "redactOutputText").mockImplementation((_name, text) =>
          text.replace(summary, "[withheld]"),
        );
      }
      const durable = vi.spyOn(f.engine.board, "beginFinish");
      const storageUnavailable = () => {
        throw new Error("Fixture storage is unavailable.");
      };
      if (storageFailure === "transient") durable.mockImplementationOnce(storageUnavailable);
      if (storageFailure === "persistent") durable.mockImplementation(storageUnavailable);
      const e = console.error;
      const backgroundError = vi.spyOn(console, "error").mockImplementation((...args) => {
        if (args[0] !== "Could not finish a Worker session.") e(...args);
      });
      if (terminalFailure) {
        const setState = f.engine.board.setSessionState.bind(f.engine.board);
        vi.spyOn(f.engine.board, "setSessionState").mockImplementation((...args) => {
          if (args[1] === "canceled" || args[1] === "error") storageUnavailable();
          return setState(...args);
        });
      }
      let beforeCleanup: ReturnType<Engine["board"]["getFinish"]>;
      const stop = vi.spyOn(f.workspace, "stopAll").mockImplementationOnce(async () => {
        beforeCleanup = f.engine.board.getFinish(f.session);
        if (storageFailure !== "persistent") throw new Error("Fixture cleanup is unavailable.");
        return { stopped: 1 };
      });
      const discard = vi.spyOn(f.workspace, "discardPreparation");
      const finalize = vi.spyOn(f.finalizer, "finalize");
      const worker = new BuiltinWorkers({
        board: f.engine.board,
        log: f.engine.log,
        ids: f.engine.ids,
        clock: f.engine.clock,
        connector: f.engine.connector,
        workspace: f.workspace,
        finalizer: f.finalizer,
      });
      let cancel: Promise<unknown> | undefined;
      const unlisten = f.engine.log.subscribe(({ line }) => {
        if (line.type === "model.turn" && line.actor.kind === "worker") {
          cancel ??= worker.cancel(f.session, "Fixture cancellation.").catch((error) => error);
        }
      });
      try {
        await worker.start(request);
        await vi.waitFor(() => expect(cancel).toBeDefined());
        const failure = await cancel;
        expect(stop).toHaveBeenCalledOnce();
        expect(discard).not.toHaveBeenCalled();
        expect(finalize).not.toHaveBeenCalled();
        if (storageFailure === "transient") expect(durable).toHaveBeenCalledTimes(2);
        if (storageFailure === "persistent") {
          expect(durable).toHaveBeenCalledTimes(3);
          expect(beforeCleanup).toBeUndefined();
        } else if (blocked) {
          expect(beforeCleanup).toMatchObject({
            outcome: "canceled",
            retainOnly: true,
            proposal: { holdReason: "result_redacted" },
          });
        } else expect(beforeCleanup).toBeUndefined();
        if (terminalFailure)
          expect(failure).toMatchObject({ message: "Fixture storage is unavailable." });
        else if (storageFailure === "persistent") expect(failure).toBeUndefined();
        else expect(failure).toBeInstanceOf(ToolFailure);
        const state = terminalFailure
          ? "pending"
          : storageFailure === "persistent"
            ? "error"
            : "canceled";
        expect(f.engine.board.getSession(f.session)?.state).toBe(state);
        if (storageFailure === "persistent" && !terminalFailure) {
          expect(
            f.engine.log.list({ sessionId: f.session, types: ["activity.created"] }),
          ).toContainEqual(
            expect.objectContaining({
              line: expect.objectContaining({
                payload: expect.objectContaining({
                  type: "error",
                  body: expect.stringContaining(REDACTED_HOLD_STORAGE_NOTICE),
                }),
              }),
            }),
          );
        }
        expect(f.git.pushes).toEqual([]);
        expect(f.engine.board.getSession(f.session)?.finalizedAt).toBeNull();
      } finally {
        unlisten();
        backgroundError.mockRestore();
        await f.engine.close();
      }
      const quiet = scriptedModel([]).model;
      const reopened = new Engine({
        databasePath,
        clock: f.clock,
        repo: f.repo,
        workers: new FakeWorkers(),
        models: { coordinator: { model: quiet }, orchestrator: { model: quiet } },
        defaults: { coordinator: "coordinator", orchestrator: "orchestrator" },
      });
      try {
        const recovery = new WorkerFinalizer({
          board: reopened.board,
          log: reopened.log,
          ids: reopened.ids,
          systemActorId: reopened.system.id,
          repo: f.repo,
          workspace: f.workspace,
          git: f.git,
          attempts: 2,
          retryDelayMs: 0,
        });
        await recovery.recover();
        expect(f.git.pushes).toEqual(blocked ? [] : [CLEAN]);
        expect(reopened.board.getSession(f.session)).toMatchObject({
          state: storageFailure === "persistent" ? "error" : "canceled",
          finalizedAt: expect.any(String),
        });
        expect(reopened.board.getFinish(f.session)?.retainOnly).toBe(blocked);
        if (storageFailure === "persistent" && terminalFailure) {
          const read = () =>
            reopened.board
              .pageActivities(f.session, { includeEphemeral: false, limit: 100 })
              .rows.filter((activity) => activity.type === "error");
          expect(read()).toEqual([expect.objectContaining({ body: UNKNOWN_RESULT_HOLD_NOTICE })]);
          await recovery.recover();
          expect(read()).toEqual([expect.objectContaining({ body: UNKNOWN_RESULT_HOLD_NOTICE })]);
        }
        if (blocked && storageFailure !== "persistent") {
          const notices = () =>
            reopened.log
              .list({ sessionId: f.session, types: ["activity.created"] })
              .filter(
                ({ line }) =>
                  line.payload.type === "error" && line.payload.body === REDACTED_RESULT_NOTICE,
              );
          expect(notices()).toHaveLength(1);
          const activities = reopened.board.pageActivities(f.session, {
            includeEphemeral: false,
            limit: 100,
          }).rows;
          expect(activities.filter(({ id }) => id === notices()[0]?.line.payload.id)).toEqual([
            expect.objectContaining({ type: "error", body: REDACTED_RESULT_NOTICE }),
          ]);
          await recovery.recover();
          expect(notices()).toHaveLength(1);
        }
      } finally {
        await reopened.close();
      }
    },
  );

  it("reports a preserved interruption with no durable reason without claiming redaction", async () => {
    const f = await fixture();
    const session = f.engine.board.getSession(f.session);
    if (session === undefined) throw new Error("Missing test session.");
    f.engine.board.setSessionState(f.session, "active", {
      ...boardMeta(f),
      projectId: f.projectId,
    });
    for (const type of ["session.started", "session.prepared"] as const) {
      f.engine.log.append({
        actor: { kind: "worker", id: session.workerId },
        trust: "relay",
        projectId: f.projectId,
        threadId: f.call.threadId,
        type,
        payload: { sessionId: f.session, issueId: f.issueId },
      });
    }
    expect(f.engine.board.getFinish(f.session)).toBeUndefined();
    await f.finalizer.recover();
    await f.finalizer.recover();
    expect(f.git.pushes).toEqual([]);
    expect(f.engine.board.getFinish(f.session)?.retainOnly).toBe(true);
    const errors = f.engine.board
      .pageActivities(f.session, {
        includeEphemeral: false,
        limit: 100,
      })
      .rows.filter((activity) => activity.type === "error");
    expect(errors).toEqual([expect.objectContaining({ body: UNKNOWN_RESULT_HOLD_NOTICE })]);
  });

  it("retries an unknown interruption notice after cleanup failed and the server restarted", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "cow-finalize-unknown-"));
    scratch.push(dir);
    const databasePath = path.join(dir, "notice.sqlite");
    const f = await fixture(undefined, undefined, databasePath);
    const session = f.engine.board.getSession(f.session);
    if (session === undefined) throw new Error("Missing test session.");
    f.engine.board.setSessionState(f.session, "active", {
      ...boardMeta(f),
      projectId: f.projectId,
    });
    for (const type of ["session.started", "session.prepared"] as const) {
      f.engine.log.append({
        actor: { kind: "worker", id: session.workerId },
        trust: "relay",
        projectId: f.projectId,
        threadId: f.call.threadId,
        type,
        payload: { sessionId: f.session, issueId: f.issueId },
      });
    }
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(f.engine.board, "addActivity").mockImplementationOnce(() => {
      throw new Error("Fixture notice write failure.");
    });
    vi.spyOn(f.workspace, "stopAll").mockRejectedValueOnce(new Error("Fixture stop failure."));
    try {
      await f.finalizer.recover();
      expect(f.engine.board.getFinish(f.session)).toMatchObject({
        outcome: "error",
        retainOnly: true,
        proposal: { holdReason: "interrupted_result_unknown" },
      });
      expect(f.engine.board.getSession(f.session)).toMatchObject({
        state: "active",
        finalizedAt: null,
      });
      expect(
        f.engine.board.pageActivities(f.session, { includeEphemeral: false, limit: 100 }).rows,
      ).not.toContainEqual(expect.objectContaining({ body: UNKNOWN_RESULT_HOLD_NOTICE }));
    } finally {
      await f.engine.close();
    }
    const quiet = scriptedModel([]).model;
    const reopened = new Engine({
      databasePath,
      clock: f.clock,
      repo: f.repo,
      workers: new FakeWorkers(),
      models: { coordinator: { model: quiet }, orchestrator: { model: quiet } },
      defaults: { coordinator: "coordinator", orchestrator: "orchestrator" },
    });
    try {
      const recovery = new WorkerFinalizer({
        board: reopened.board,
        log: reopened.log,
        ids: reopened.ids,
        systemActorId: reopened.system.id,
        repo: f.repo,
        workspace: f.workspace,
        git: f.git,
      });
      await recovery.recover();
      await recovery.recover();
      const notices = reopened.log
        .list({ sessionId: f.session, types: ["activity.created"] })
        .filter(({ line }) => line.payload.type === "error");
      expect(notices.map(({ line }) => line.payload.body)).toEqual([UNKNOWN_RESULT_HOLD_NOTICE]);
      expect(
        reopened.log.list({ sessionId: f.session, types: ["session.worker_failed"] }),
      ).toMatchObject([{ line: { causedBy: notices[0]?.line.id } }]);
      expect(reopened.board.getSession(f.session)).toMatchObject({
        state: "error",
        finalizedAt: expect.any(String),
      });
      expect(f.git.pushes).toEqual([]);
    } finally {
      await reopened.close();
    }
  });

  it.each(["canceled", "error", "active"] as const)(
    "persists exactly one redaction notice for state %s when recovery cleanup fails",
    async (state) => {
      const dir = await mkdtemp(path.join(tmpdir(), "cow-finalize-notice-"));
      scratch.push(dir);
      const databasePath = path.join(dir, "notice.sqlite");
      const f = await fixture(undefined, undefined, databasePath);
      f.engine.board.beginFinish(f.session, state === "active" ? "error" : state, [], true);
      f.engine.board.updateFinish(f.session, { proposal: { holdReason: "result_redacted" } });
      f.engine.board.setSessionState(f.session, state, { ...boardMeta(f), projectId: f.projectId });
      await f.engine.close();

      const quiet = scriptedModel([]).model;
      const open = () =>
        new Engine({
          databasePath,
          clock: f.clock,
          repo: f.repo,
          workers: new FakeWorkers(),
          models: { coordinator: { model: quiet }, orchestrator: { model: quiet } },
          defaults: { coordinator: "coordinator", orchestrator: "orchestrator" },
        });
      const reopened = open();
      const stop = vi
        .spyOn(f.workspace, "stopAll")
        .mockRejectedValue(new Error("Fixture stop failure."));
      try {
        const recovery = new WorkerFinalizer({
          board: reopened.board,
          log: reopened.log,
          ids: reopened.ids,
          systemActorId: reopened.system.id,
          repo: f.repo,
          workspace: f.workspace,
          git: f.git,
        });
        await recovery.recover();
        await recovery.recover();
        expect(stop).toHaveBeenCalledTimes(2);
        expect(reopened.board.getSession(f.session)).toMatchObject({
          state,
          finalizedAt: null,
        });
        expect(f.git.pushes).toEqual([]);
      } finally {
        await reopened.close();
      }
      const again = open();
      try {
        const notices = again.log
          .list({ sessionId: f.session, types: ["activity.created"] })
          .filter(
            ({ line }) =>
              line.payload.type === "error" && line.payload.body === REDACTED_RESULT_NOTICE,
          );
        expect(notices).toHaveLength(1);
        expect(
          again.board
            .pageActivities(f.session, { includeEphemeral: false, limit: 100 })
            .rows.filter((activity) => activity.type === "error"),
        ).toEqual([
          expect.objectContaining({
            id: notices[0]?.line.payload.id,
            type: "error",
            body: REDACTED_RESULT_NOTICE,
          }),
        ]);
      } finally {
        await again.close();
      }
    },
  );

  it("shows a typed publication refusal instead of reporting a completed push after an unknown outcome", async () => {
    const f = await fixture(
      undefined,
      JSON.stringify({
        status: "done",
        summary: "Fixture change is ready.",
        branch: "claimed/by-model",
        headSha: OTHER,
        filesChanged: ["claimed.txt"],
      }),
    );
    f.git.failPush = true;
    const request = f.workers.started[0];
    if (request === undefined) throw new Error("Fixture start missing.");
    const worker = new BuiltinWorkers({
      board: f.engine.board,
      log: f.engine.log,
      ids: f.engine.ids,
      clock: f.engine.clock,
      connector: f.engine.connector,
      workspace: f.workspace,
      finalizer: f.finalizer,
    });
    await worker.start(request);
    await vi.waitFor(() => expect(f.engine.board.getSession(f.session)?.state).toBe("error"));
    const reported = f.engine.log
      .list({ types: ["activity.created"] })
      .find(({ line }) => line.payload.sessionId === f.session && line.payload.type === "error")
      ?.line.payload.body;
    expect(reported).toContain("Publication was not confirmed");
    expect(reported).not.toContain("claimed/by-model");
    expect(f.git.pushes).toEqual([CLEAN]);
    expect(f.engine.board.getSession(f.session)?.headSha).toBeNull();
    expect(f.engine.board.listUnpushed(f.issueId)).toMatchObject([{ sha: CLEAN }]);
  });

  it("omits model Git fields and reports the held lease if finalization cannot be verified", async () => {
    const f = await fixture(
      undefined,
      JSON.stringify({
        status: "done",
        summary: "Fixture response.",
        branch: "model/guess",
        headSha: OTHER,
        filesChanged: ["guessed.txt"],
      }),
    );
    const request = f.workers.started[0];
    if (!request) throw new Error("Fixture start missing.");
    vi.spyOn(f.finalizer, "finalize").mockRejectedValueOnce(
      new Error("Fixture verification failed."),
    );
    const worker = new BuiltinWorkers({
      board: f.engine.board,
      log: f.engine.log,
      ids: f.engine.ids,
      clock: f.engine.clock,
      connector: f.engine.connector,
      workspace: f.workspace,
      finalizer: f.finalizer,
    });
    await worker.start(request);
    await vi.waitFor(() => expect(f.engine.board.getSession(f.session)?.state).toBe("complete"));
    const response = f.engine.log
      .list({ types: ["activity.created"] })
      .find(({ line }) => line.payload.sessionId === f.session && line.payload.type === "response")
      ?.line.payload.body;
    expect(response).toMatchObject({
      summary: "Fixture response.",
      risks: ["Branch finalization is unverified; the branch remains locked."],
    });
    for (const field of ["branch", "headSha", "filesChanged"])
      expect(response).not.toHaveProperty(field);
    expect(f.engine.board.getSession(f.session)?.finalizedAt).toBeNull();
  });

  it("retains the checked work if a correction model reports failure", async () => {
    const f = await fixture(undefined, [
      JSON.stringify({ status: "done", summary: "Initial fixture." }),
      JSON.stringify({ status: "failed", summary: "Correction did not finish." }),
    ]);
    const request = f.workers.started[0];
    if (!request) throw new Error("Fixture start missing.");
    f.workspace.dirty = ["src/uncommitted"];
    const run = f.engine.connector.run.bind(f.engine.connector);
    let turns = 0;
    vi.spyOn(f.engine.connector, "run").mockImplementation((input) => {
      if (input.role === "worker" && ++turns === 2) f.workspace.dirty = [];
      return run(input);
    });
    const worker = new BuiltinWorkers({
      board: f.engine.board,
      log: f.engine.log,
      ids: f.engine.ids,
      clock: f.engine.clock,
      connector: f.engine.connector,
      workspace: f.workspace,
      finalizer: f.finalizer,
    });
    await worker.start(request);
    await vi.waitFor(() =>
      expect(f.engine.board.getSession(f.session)?.finalizedAt).not.toBeNull(),
    );
    expect(turns).toBe(2);
    expect(f.git.scans).toEqual([CLEAN]);
    expect(f.git.pushes).toEqual([]);
    expect(f.engine.board.getFinish(f.session)?.retainOnly).toBe(true);
    expect(f.engine.board.listUnpushed(f.issueId)).toMatchObject([{ sha: CLEAN }]);
    expect(f.engine.log.list({ types: ["session.correction_failed"] })).toHaveLength(1);
  });

  it("aborts an in-progress repair and waits for tool cleanup before closing the engine", async () => {
    const workspace = new TestWorkspace();
    workspace.dirty = ["src/uncommitted"];
    const repo = new FakeRepo();
    repo.branches.set(`${REPO}:main`, BASE);
    const git = new TestGit(repo, workspace.operations);
    const quiet = scriptedModel([]).model;
    const model = scriptedModel([
      { text: JSON.stringify({ status: "done", summary: "Fixture." }) },
    ]).model;
    const clock = new ManualClock("2026-12-04T06:00:00Z");
    const engine = new Engine({
      databasePath: ":memory:",
      clock,
      models: {
        coordinator: { model: quiet },
        orchestrator: { model: quiet },
        "test-model": { model },
      },
      defaults: { coordinator: "coordinator", orchestrator: "orchestrator" },
      finalization: { git, workspace },
      repo,
    });
    databases.push(engine);
    const owner = engine.addPerson({ handle: "fixture-owner", displayName: "Fixture Owner" });
    const project = engine.createProject({
      key: "APP",
      name: "Fixture",
      ownerId: owner.id,
      settings: { repo: REPO },
    });
    const worker = engine.addWorker(testRole("worker", { tools: ["git_status"] }));
    const f = {
      engine,
      repo,
      workers: new FakeWorkers(),
      clock,
      ownerId: owner.id,
      projectId: project.id,
      workerId: worker.id,
    };
    const inRepair = deferred<ModelRun>();
    const repairToolEntered = deferred<void>();
    const toolResult = deferred<{ ok: boolean }>();
    const modelDone = deferred<void>();
    const workspaceCall = vi.spyOn(workspace, "call").mockImplementation(() => {
      repairToolEntered.resolve(undefined);
      return toolResult.promise;
    });
    const run = engine.connector.run.bind(engine.connector);
    let correction: FinishControl["repair"];
    const originalFinalize = WorkerFinalizer.prototype.finalize;
    vi.spyOn(WorkerFinalizer.prototype, "finalize").mockImplementation(function (
      this: WorkerFinalizer,
      ...args
    ) {
      correction = args[2]?.repair;
      return originalFinalize.apply(this, args);
    });
    let workerTurns = 0;
    vi.spyOn(engine.connector, "run").mockImplementation((request) => {
      if (request.role !== "worker" || ++workerTurns === 1) return run(request);
      inRepair.resolve(request);
      return modelDone.promise; // Deliberately ignore cancellation like a late provider.
    });
    const { call } = await openThread(f);
    const issue = await ok(f, call, "issue_save", {
      title: "Repair fixture",
      spec: { allowedPaths: ["src/**"] },
    });
    const started = await ok(f, call, "worker_call", {
      issueId: issue.id,
      role: "worker",
      branchSlug: "ship",
      directive: "Check the fixture.",
      reason: "Requested.",
    });
    const repairRun = await inRepair.promise;
    // The connector erases tool input types; this fixture selected git_status with an empty input.
    const execute = repairRun.tools.git_status?.execute as
      | ((input: Record<string, never>, options: { toolCallId: string; messages: [] }) => unknown)
      | undefined;
    if (execute === undefined) throw new Error("Fixture expected a repair tool.");
    const before = execute({}, { toolCallId: "before-close", messages: [] });
    await repairToolEntered.promise;
    const append = vi.spyOn(engine.log, "append");
    const updateFinish = vi.spyOn(engine.board, "updateFinish");
    vi.useFakeTimers();
    try {
      const closing = engine.close();
      expect(repairRun.signal?.aborted).toBe(true);
      await vi.advanceTimersByTimeAsync(0);
      expect(engine.database.sqlite.open).toBe(true);
      expect(correction).toBeDefined();
      await expect(correction?.("Late fixture repair")).rejects.toBeInstanceOf(
        RepairCleanupFailure,
      );
      const during = execute({}, { toolCallId: "during-close", messages: [] });
      toolResult.resolve({ ok: true });
      await before;
      await during;
      await vi.advanceTimersByTimeAsync(0);
      expect(engine.database.sqlite.open).toBe(false);
      await closing;
      const writes = { events: append.mock.calls.length, finish: updateFinish.mock.calls.length };
      repairRun.record({
        provider: "fixture",
        model: "fixture",
        modelName: "fixture",
        effort: null,
        error: "Late fixture result",
        errorKind: "other",
      });
      await execute({}, { toolCallId: "after-close", messages: [] });
      modelDone.resolve(undefined);
      await vi.advanceTimersByTimeAsync(0);
      expect(append).toHaveBeenCalledTimes(writes.events);
      expect(updateFinish).toHaveBeenCalledTimes(writes.finish);
      expect(workspaceCall).toHaveBeenCalledOnce();
      expect(workerTurns).toBe(2);
      expect(git.pushes).toEqual([]);
      expect(started.sessionId).toBeDefined();
    } finally {
      toolResult.resolve({ ok: true });
      modelDone.resolve(undefined);
      const closing = engine.close();
      await vi.advanceTimersByTimeAsync(MOVE_SHUTDOWN_MS + 1);
      await closing;
      vi.useRealTimers();
    }
  });

  it("releases a verified never-started workspace after a first-turn validation error", async () => {
    const f = await fixture();
    const request = f.workers.started[0];
    if (!request) throw new Error("Fixture start missing.");
    const stop = vi.spyOn(f.workspace, "stopAll").mockRejectedValue(new Error("No workspace."));
    const prepare = vi.spyOn(f.workspace, "prepare");
    const finalize = vi.spyOn(f.finalizer, "finalize");
    const worker = new BuiltinWorkers({
      board: f.engine.board,
      log: f.engine.log,
      ids: f.engine.ids,
      clock: f.engine.clock,
      connector: f.engine.connector,
      workspace: f.workspace,
      finalizer: f.finalizer,
    });
    await worker.start({ ...request, model: "unmatched-model" });
    await vi.waitFor(() => expect(f.engine.board.getSession(f.session)?.state).toBe("error"));
    expect(prepare).not.toHaveBeenCalled();
    expect(stop).not.toHaveBeenCalled();
    expect(finalize).toHaveBeenCalledWith(
      f.session,
      "error",
      expect.objectContaining({ preparationNotStarted: true }),
    );
    expect(f.engine.board.getSession(f.session)?.finalizedAt).not.toBeNull();
    expect(f.engine.board.countSessions(f.workerId, ["pending", "active"])).toBe(0);
  });

  it("releases a first-turn cancellation before workspace preparation in the same engine", async () => {
    const f = await fixture();
    const request = f.workers.started[0];
    if (request === undefined) throw new Error("Fixture start missing.");
    const prepare = vi.spyOn(f.workspace, "prepare");
    const stop = vi
      .spyOn(f.workspace, "stopAll")
      .mockRejectedValue(
        new ToolFailure("upstream", "Fixture stop would fail for a missing workspace."),
      );
    const finalize = vi.spyOn(f.finalizer, "finalize");
    const worker = new BuiltinWorkers({
      board: f.engine.board,
      log: f.engine.log,
      ids: f.engine.ids,
      clock: f.engine.clock,
      connector: f.engine.connector,
      workspace: f.workspace,
      finalizer: f.finalizer,
    });
    const started = worker.start(request);
    await Promise.all([started, worker.cancel(f.session, "Cancel before prepare.")]);
    expect(prepare).not.toHaveBeenCalled();
    expect(stop).not.toHaveBeenCalled();
    expect(finalize).toHaveBeenCalledWith(
      f.session,
      "canceled",
      expect.objectContaining({
        preparationNotStarted: true,
      }),
    );
    expect(f.engine.log.list({ types: ["session.preparing"] })).toHaveLength(0);
    expect(f.engine.board.getSession(f.session)).toMatchObject({
      state: "canceled",
      finalizedAt: expect.any(String),
      headSha: null,
    });
  });

  it("releases the lease through the merged Worker loop only after real cancellation confirms discard", async () => {
    const f = await fixture();
    const request = f.workers.started[0];
    if (request === undefined) throw new Error("fixture start missing");
    let ready = () => {};
    const preparation = new Promise<void>((resolve) => {
      ready = resolve;
    });
    vi.spyOn(f.workspace as FinalizationWorkspace, "prepare").mockImplementation(
      async (_input, signal) => {
        ready();
        return await new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
      },
    );
    const worker = new BuiltinWorkers({
      board: f.engine.board,
      log: f.engine.log,
      ids: f.engine.ids,
      clock: f.engine.clock,
      connector: f.engine.connector,
      workspace: f.workspace,
      finalizer: f.finalizer,
    });
    await worker.start(request);
    await preparation;
    await worker.cancel(f.session, "Stop the fixture.");
    expect(f.workspace.operations).toEqual(["discard-preparation"]);
    expect(f.engine.board.getSession(f.session)).toMatchObject({
      state: "canceled",
      finalizedAt: expect.any(String),
      headSha: null,
    });
    expect(f.engine.log.list({ types: ["session.prepare_discarded"] })).toHaveLength(1);
  });

  it("preserves the lease for unconfirmed preparation after restart", async () => {
    const f = await fixture();
    const row = f.engine.board.getSession(f.session);
    if (row === undefined) throw new Error("fixture session missing");
    f.engine.board.beginFinish(f.session, "canceled");
    f.engine.log.append({
      type: "session.preparing",
      projectId: f.projectId,
      threadId: f.call.threadId,
      actor: { kind: "worker", id: row.workerId },
      trust: "relay",
      payload: { sessionId: row.id },
    });
    await f.finalizer.recover();
    expect(f.workspace.operations).toEqual(["inspect"]);
    expect(f.engine.board.getSession(f.session)?.finalizedAt).toBeNull();
  });

  it("keeps a missing workspace locked until supported preparation proof succeeds", async () => {
    const f = await fixture();
    const row = f.engine.board.getSession(f.session);
    if (row === undefined) throw new Error("Missing fixture session.");
    f.workspace.missing = true;
    const proof = vi
      .fn<NonNullable<FinalizationWorkspace["preparationAbsent"]>>()
      .mockRejectedValueOnce(new Error("The runner proof was unavailable."))
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true);
    Object.assign(f.workspace, { preparationAbsent: proof });
    f.engine.board.beginFinish(f.session, "canceled");
    f.engine.log.append({
      type: "session.preparing",
      projectId: f.projectId,
      threadId: f.call.threadId,
      actor: { kind: "worker", id: row.workerId },
      trust: "relay",
      payload: { sessionId: row.id },
    });
    for (const _attempt of [0, 1]) {
      await f.finalizer.recover();
      expect(f.engine.board.getSession(f.session)?.finalizedAt).toBeNull();
    }
    await f.finalizer.recover();
    expect(f.engine.board.getSession(f.session)?.finalizedAt).toEqual(expect.any(String));
    expect(proof).toHaveBeenCalledTimes(3);
  });

  it("warns only about retained custom-runner preparation without a full credential", async () => {
    const f = await fixture();
    const row = f.engine.board.getSession(f.session);
    if (row === undefined) throw new Error("Missing fixture session.");
    const { board, log } = f.engine;
    const env = { COW_RUNNER_URL: "https://custom-fixture.invalid" };
    const warn = vi.fn();
    warnInterruptedCustomRunnerPreparation(env, board, log, warn);
    expect(warn).not.toHaveBeenCalled();
    board.beginFinish(f.session, "canceled");
    const preparing = {
      type: "session.preparing",
      projectId: f.projectId,
      threadId: f.call.threadId,
      actor: { kind: "worker" as const, id: row.workerId },
      trust: "relay" as const,
      payload: { sessionId: row.id },
    };
    log.append(preparing);
    warnInterruptedCustomRunnerPreparation(
      { COW_RUNNER_URL: "http://runner:8788" },
      board,
      log,
      warn,
    );
    warnInterruptedCustomRunnerPreparation(
      { ...env, COW_RUNNER_TOKEN: "fixture-full-token-for-test" },
      board,
      log,
      warn,
    );
    expect(warn).not.toHaveBeenCalled();
    const before = board.getSession(f.session);
    const events = log.list({ projectId: f.projectId, sessionId: row.id });
    warnInterruptedCustomRunnerPreparation(env, board, log, warn);
    expect(warn.mock.calls).toEqual([
      [
        "Interrupted Worker preparation is retained. Configure the same custom runner's full credential before restarting to recover it.",
      ],
    ]);
    expect(board.getSession(f.session)).toEqual(before);
    expect(log.list({ projectId: f.projectId, sessionId: row.id })).toEqual(events);
    log.append({ ...preparing, type: "session.prepare_discarded" });
    warnInterruptedCustomRunnerPreparation(env, board, log, warn);
    expect(warn).toHaveBeenCalledOnce();
  });

  it.each([false, true])(
    "requires the original Runner configuration before reconciling bare absence (same=%s)",
    async (same) => {
      const f = await fixture();
      const row = f.engine.board.getSession(f.session);
      if (row === undefined) throw new Error("Missing fixture session.");
      f.engine.board.beginFinish(f.session, "canceled");
      const owner = "a".repeat(64);
      f.engine.log.append({
        type: "session.preparing",
        projectId: f.projectId,
        threadId: f.call.threadId,
        actor: { kind: "worker", id: row.workerId },
        trust: "relay",
        payload: { sessionId: row.id, issueId: row.issueId, runnerOwnerFingerprint: owner },
      });
      const recover = vi.fn(async () => true);
      Object.assign(f.workspace, {
        preparationOwner: () => (same ? owner : "b".repeat(64)),
        recoverInterruptedPreparation: recover,
      });
      await f.finalizer.recover();
      const events = f.engine.log.list({ sessionId: row.id }).map(({ line }) => line);
      if (same) {
        expect(recover).toHaveBeenCalledExactlyOnceWith(f.session, {
          recordGeneration: expect.any(Function),
        });
        expect(f.engine.board.getSession(f.session)?.finalizedAt).not.toBeNull();
        expect(events.filter((e) => e.type === "session.prepare_discarded")).toHaveLength(1);
      } else {
        expect(recover).not.toHaveBeenCalled();
        expect(f.engine.board.getSession(f.session)?.finalizedAt).toBeNull();
        expect(events.some((e) => e.type === "session.prepare_discarded")).toBe(false);
        expect(events.find((e) => e.type === "session.finalize_failed")?.payload.error).toBe(
          "Worker preparation remains locked. Use the original safe Runner configuration or a verified handoff. Never restore a compromised credential.",
        );
      }
    },
  );

  it("gates a one-use Runner handoff on owner, same-volume attestation, and the persisted exact seal", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "cow-handoff-fixture-"));
    scratch.push(dir);
    const databasePath = path.join(dir, "cow.db");
    const f = await fixture(undefined, undefined, databasePath);
    const { board, log } = f.engine;
    const row = board.getSession(f.session);
    if (row === undefined) throw new Error("Missing fixture session.");
    const generation = "1f99852b-7e36-44e3-9fbd-b2a73c556591";
    const otherGeneration = "1f99852b-7e36-44e3-9fbd-b2a73c556592";
    const originalOwner = "a".repeat(64);
    const newOwner = "b".repeat(64);
    const rawToken = "new-credential-fixture-for-test-only";
    const rawPath = "fixture-runner-volume-path";
    let configuredOwner = newOwner;
    let seal = false;
    const proof = vi.fn(async (session: string, gen: string) => {
      if (!seal) throw new Error(`${rawToken} ${rawPath}`);
      return session === row.id && gen === generation;
    });
    const oldCleanup = vi.fn(async () => true);
    Object.assign(f.workspace, {
      preparationOwner: () => configuredOwner,
      verifyHandoffSeal: proof,
      recoverInterruptedPreparation: oldCleanup,
    });
    f.workspace.missing = true;
    board.beginFinish(f.session, "canceled");
    const meta = {
      projectId: f.projectId,
      threadId: f.call.threadId,
      trust: "relay" as const,
    };
    const preparing = log.append({
      ...meta,
      actor: { kind: "worker", id: row.workerId },
      type: "session.preparing",
      payload: { sessionId: row.id, issueId: row.issueId, runnerOwnerFingerprint: originalOwner },
    });
    const preparingSeq = log.list({ sessionId: row.id, types: ["session.preparing"] }).at(-1)?.seq;
    log.append({
      ...meta,
      actor: { kind: "system", id: f.engine.system.id },
      type: "session.prepare_retirement_selected",
      payload: { sessionId: row.id, issueId: row.issueId, generation },
    });
    expect(preparing.id).toBeDefined();
    const scopeKey = `runner-token-handoff:${f.projectId}:${row.issueId}:${row.id}:${preparingSeq}`;
    const key = `${scopeKey}:${log.workerMonitorDigest([scopeKey, generation, newOwner])}`;
    await f.finalizer.recover();
    expect(board.getSession(row.id)?.finalizedAt).toBeNull();
    expect(proof).not.toHaveBeenCalled();

    const outsider = f.engine.addPerson({ handle: "outsider", displayName: "Not the owner" });
    Object.defineProperty(f.engine, "approveRunnerHandoff", {
      value: f.finalizer.approveRunnerHandoff.bind(f.finalizer),
    });
    const api = createApi(f.engine, {
      tokens: [
        { token: "owner-api-fixture", personId: f.ownerId },
        { token: "outsider-api-fixture", personId: outsider.id },
      ],
    });
    const request = (overrides: Record<string, unknown> = {}, token = "owner-api-fixture") =>
      api.request(`/api/projects/${f.projectId}/runner-handoffs`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({
          issueId: row.issueId,
          sessionId: row.id,
          generation,
          sameVolumeConfirmed: true,
          ...overrides,
        }),
      });
    expect((await request({}, "outsider-api-fixture")).status).toBe(403);
    const extraField = await request({ [rawToken]: rawPath });
    expect(extraField.status).toBe(400);
    expect(await extraField.text()).not.toMatch(/new-credential|volume-path/);
    const wrongProject = await api.request(`/api/projects/${rawToken}/runner-handoffs`, {
      method: "POST",
      headers: { authorization: "Bearer owner-api-fixture" },
    });
    expect(wrongProject.status).toBe(403);
    expect(await wrongProject.text()).not.toContain(rawToken);
    expect((await request({ sameVolumeConfirmed: false })).status).toBe(400);
    expect((await request({ sessionId: "ses_other" })).status).toBe(409);
    expect((await request({ issueId: "iss_other" })).status).toBe(409);
    expect((await request({ generation: otherGeneration })).status).toBe(409);
    expect(proof).not.toHaveBeenCalled();
    const wrongVolume = await request();
    expect(wrongVolume.status).toBe(409);
    const wrongVolumeOutput = await wrongVolume.text();
    for (const sensitive of [rawToken, rawPath, newOwner])
      expect(wrongVolumeOutput).not.toContain(sensitive);
    expect(board.getExternal(key)).toBeUndefined();

    seal = true;
    const approved = await request();
    expect(approved.status).toBe(201);
    expect(await approved.json()).toEqual({ state: "approved" });
    const receipt = board.getExternal(key);
    expect(receipt?.result).toEqual({ phase: "approved" });
    expect(receipt?.inputHash).toMatch(/^[0-9a-f]{64}$/);
    for (const sensitive of [rawToken, rawPath, newOwner, originalOwner])
      expect(JSON.stringify(receipt)).not.toContain(sensitive);
    expect((await request()).status).toBe(409);
    const beforeRestart = log.list().at(-1)?.seq;
    await f.engine.close();

    const quiet = scriptedModel([]).model;
    const reopened = new Engine({
      databasePath,
      clock: f.clock,
      repo: f.repo,
      workers: new FakeWorkers(),
      models: { coordinator: { model: quiet }, orchestrator: { model: quiet } },
      defaults: { coordinator: "coordinator", orchestrator: "orchestrator" },
    });
    try {
      const recovery = new WorkerFinalizer({
        board: reopened.board,
        log: reopened.log,
        ids: reopened.ids,
        systemActorId: reopened.system.id,
        repo: f.repo,
        workspace: f.workspace,
        git: f.git,
      });
      configuredOwner = "c".repeat(64);
      await recovery.recover();
      expect(reopened.board.getSession(row.id)?.finalizedAt).toBeNull();
      configuredOwner = newOwner;
      seal = false;
      await recovery.recover();
      expect(reopened.board.getSession(row.id)?.finalizedAt).toBeNull();
      expect(reopened.board.getExternal(key)?.result).toEqual({ phase: "approved" });

      seal = true;
      const append = reopened.log.append.bind(reopened.log);
      const write = vi.spyOn(reopened.log, "append").mockImplementation((event) => {
        if (event.type === "session.prepare_discarded")
          throw new Error("Synthetic transaction failure.");
        return append(event);
      });
      await recovery.recover();
      expect(reopened.board.getExternal(key)?.result).toEqual({ phase: "approved" });
      expect(reopened.board.getSession(row.id)?.finalizedAt).toBeNull();
      write.mockRestore();

      await recovery.recover();
      await recovery.recover();
      expect(reopened.board.getSession(row.id)?.finalizedAt).toEqual(expect.any(String));
      expect(reopened.board.getExternal(key)?.result).toEqual({ phase: "consumed" });
      expect(
        reopened.log.list({ sessionId: row.id, types: ["session.prepare_discarded"] }),
      ).toHaveLength(1);
      const eventOutput = JSON.stringify(reopened.log.list({ afterSeq: beforeRestart }));
      for (const sensitive of ["runner-token-handoff", rawToken, rawPath, newOwner, originalOwner])
        expect(eventOutput).not.toContain(sensitive);
      await expect(
        recovery.approveRunnerHandoff(f.projectId, row.issueId, row.id, generation),
      ).rejects.toMatchObject({
        error: { code: "conflict" },
      });
      expect(oldCleanup).not.toHaveBeenCalled();
      expect(proof).toHaveBeenCalledTimes(5);
      expect(proof).toHaveBeenLastCalledWith(row.id, generation);
      expect(f.git.pushes).toEqual([]);
    } finally {
      await reopened.close();
    }
  });

  it("uses the actual Engine handoff API and consumes only the latest credential approval on startup", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "cow-handoff-rotation-"));
    scratch.push(dir);
    const databasePath = path.join(dir, "cow.db");
    const f = await fixture(undefined, undefined, databasePath);
    const row = f.engine.board.getSession(f.session);
    if (!row) throw new Error("Missing fixture session.");
    const generation = "1f99852b-7e36-44e3-9fbd-b2a73c556591";
    const original = "a".repeat(64);
    const firstOwner = "b".repeat(64);
    const secondOwner = "c".repeat(64);
    const meta = {
      projectId: f.projectId,
      threadId: f.call.threadId,
      trust: "relay" as const,
    };
    f.engine.board.beginFinish(row.id, "canceled");
    f.engine.log.append({
      ...meta,
      actor: { kind: "worker", id: row.workerId },
      type: "session.preparing",
      payload: { sessionId: row.id, issueId: row.issueId, runnerOwnerFingerprint: original },
    });
    f.engine.log.append({
      ...meta,
      actor: { kind: "system", id: f.engine.system.id },
      type: "session.prepare_retirement_selected",
      payload: { sessionId: row.id, issueId: row.issueId, generation },
    });
    const preparingSeq = f.engine.log
      .list({ sessionId: row.id, types: ["session.preparing"] })
      .at(-1)?.seq;
    const scope = `runner-token-handoff:${f.projectId}:${row.issueId}:${row.id}:${preparingSeq}`;
    const firstKey = `${scope}:${f.engine.log.workerMonitorDigest([scope, generation, firstOwner])}`;
    const secondKey = `${scope}:${f.engine.log.workerMonitorDigest([scope, generation, secondOwner])}`;
    expect(firstKey).not.toBe(secondKey);
    await f.engine.close();

    const proof = vi.fn(
      async (_owner: string, sessionId: string, exactGeneration: string) =>
        sessionId === row.id && exactGeneration === generation,
    );
    const oldCleanup = vi.fn(async () => true);
    const quiet = scriptedModel([]).model;
    const open = (owner: string) => {
      const workspace = Object.assign(new TestWorkspace(), {
        missing: true,
        preparationOwner: () => owner,
        verifyHandoffSeal: (sessionId: string, exactGeneration: string) =>
          proof(owner, sessionId, exactGeneration),
        recoverInterruptedPreparation: oldCleanup,
      });
      const engine = new Engine({
        databasePath,
        clock: f.clock,
        repo: f.repo,
        workers: new FakeWorkers(),
        models: { coordinator: { model: quiet }, orchestrator: { model: quiet } },
        defaults: { coordinator: "coordinator", orchestrator: "orchestrator" },
        pauseWorkerDispatch: true,
        finalization: { workspace, git: f.git, publicationEnabled: false },
      });
      databases.push(engine);
      return engine;
    };
    const approve = (engine: Engine) => {
      const api = createApi(engine, {
        tokens: [{ token: "owner-api-fixture", personId: f.ownerId }],
      });
      return api.request(`/api/projects/${f.projectId}/runner-handoffs`, {
        method: "POST",
        headers: { authorization: "Bearer owner-api-fixture", "content-type": "application/json" },
        body: JSON.stringify({
          issueId: row.issueId,
          sessionId: row.id,
          generation,
          sameVolumeConfirmed: true,
        }),
      });
    };

    const first = open(firstOwner);
    await first.idle();
    expect(first.board.getSession(row.id)?.finalizedAt).toBeNull();
    expect((await approve(first)).status).toBe(201);
    expect(first.board.getExternal(firstKey)?.result).toEqual({ phase: "approved" });
    await first.close();

    const rotated = open(secondOwner);
    await rotated.idle();
    expect(rotated.board.getSession(row.id)?.finalizedAt).toBeNull();
    expect(rotated.board.getExternal(firstKey)?.result).toEqual({ phase: "approved" });
    expect(proof.mock.calls).toEqual([[firstOwner, row.id, generation]]);
    expect((await approve(rotated)).status).toBe(201);
    expect((await approve(rotated)).status).toBe(409);
    const receipt = rotated.board.getExternal(secondKey);
    expect(receipt?.result).toEqual({ phase: "approved" });
    for (const sensitive of [original, firstOwner, secondOwner, "owner-api-fixture"])
      expect(JSON.stringify(receipt)).not.toContain(sensitive);
    await rotated.close();

    const recovered = open(secondOwner);
    await recovered.idle();
    expect(recovered.board.getSession(row.id)?.finalizedAt).toEqual(expect.any(String));
    expect(recovered.board.getExternal(firstKey)?.result).toEqual({ phase: "approved" });
    expect(recovered.board.getExternal(secondKey)?.result).toEqual({ phase: "consumed" });
    expect(
      recovered.log.list({ sessionId: row.id, types: ["session.prepare_discarded"] }),
    ).toHaveLength(1);
    expect((await approve(recovered)).status).toBe(409);
    expect(proof.mock.calls).toEqual([
      [firstOwner, row.id, generation],
      [secondOwner, row.id, generation],
      [secondOwner, row.id, generation],
    ]);
    expect(oldCleanup).not.toHaveBeenCalled();
    expect(f.git.pushes).toEqual([]);
    await recovered.close();
  });

  it("ignores a late handoff seal response after the Engine relinquishes its workspace", async () => {
    const controller = new AbortController();
    const pending = deferred<boolean>();
    const verifyHandoffSeal = vi.fn(() => pending.promise);
    const base = new TestWorkspace();
    expect(fenceFinalizationWorkspace(base, controller.signal).verifyHandoffSeal).toBeUndefined();
    const fenced = fenceFinalizationWorkspace(
      Object.assign(base, { verifyHandoffSeal }),
      controller.signal,
    );
    const check = fenced.verifyHandoffSeal?.("ses_fixture", "generation-fixture");
    expect(verifyHandoffSeal).toHaveBeenCalledExactlyOnceWith("ses_fixture", "generation-fixture");
    const stopped = new Error("Fixture Engine stopped");
    controller.abort(stopped);
    pending.resolve(true);
    await expect(check).rejects.toBe(stopped);
    await expect(fenced.verifyHandoffSeal?.("ses_fixture", "generation-fixture")).rejects.toBe(
      stopped,
    );
    expect(verifyHandoffSeal).toHaveBeenCalledOnce();
  });

  it("recovers an interrupted Worker preparation with the same stable Runner identifier", async () => {
    const f = await fixture();
    const request = f.workers.started[0];
    if (request === undefined) throw new Error("Fixture start missing.");
    const id = "runner-A";
    let entered = () => {};
    const preparation = new Promise<void>((resolve) => {
      entered = resolve;
    });
    Object.assign(f.workspace, { preparationOwner: () => id });
    vi.spyOn(f.workspace as FinalizationWorkspace, "prepare").mockImplementation(
      async (_input, signal) => {
        entered();
        return await new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
      },
    );
    vi.spyOn(f.workspace, "discardPreparation").mockRejectedValue(
      new ToolFailure("upstream", "Fixture cleanup cannot confirm preparation absence."),
    );
    const worker = new BuiltinWorkers({
      board: f.engine.board,
      log: f.engine.log,
      ids: f.engine.ids,
      clock: f.engine.clock,
      connector: f.engine.connector,
      workspace: f.workspace,
      finalizer: f.finalizer,
    });
    await worker.start(request);
    await preparation;
    await expect(worker.cancel(f.session, "Stop the fixture.")).rejects.toThrow(
      "The engine could not verify that Worker preparation stopped.",
    );
    expect(f.engine.board.getSession(f.session)?.finalizedAt).toBeNull();
    expect(f.engine.log.list({ types: ["session.preparing"] })[0]?.line.payload).toMatchObject({
      runnerOwnerFingerprint: id,
      sessionId: f.session,
      issueId: f.issueId,
    });

    const recover = vi.fn(async () => true);
    const restarted = new WorkerFinalizer({
      board: f.engine.board,
      log: f.engine.log,
      ids: f.engine.ids,
      systemActorId: f.engine.system.id,
      repo: f.repo,
      workspace: Object.assign(new TestWorkspace(), {
        preparationOwner: () => id,
        recoverInterruptedPreparation: recover,
      }),
      git: f.git,
      attempts: 2,
      retryDelayMs: 0,
    });
    await restarted.recover();
    expect(recover).toHaveBeenCalledExactlyOnceWith(f.session, {
      recordGeneration: expect.any(Function),
    });
    expect(f.engine.board.getSession(f.session)?.finalizedAt).not.toBeNull();
    expect(f.engine.log.list({ types: ["session.prepare_discarded"] })).toHaveLength(1);
  });

  it("journals a selected retirement generation before release, without falling back on missing status", async () => {
    const f = await fixture();
    const row = f.engine.board.getSession(f.session);
    if (row === undefined) throw new Error("Missing fixture session.");
    f.workspace.missing = true;
    const generation = "g".repeat(32);
    const selections = { types: ["session.prepare_retirement_selected"] };
    const proof = vi.fn(async () => true);
    const recover = vi
      .fn<NonNullable<FinalizationWorkspace["recoverInterruptedPreparation"]>>()
      .mockResolvedValueOnce(false)
      .mockImplementationOnce(async (_sessionId, { recordGeneration }) => {
        recordGeneration(generation);
        expect(f.engine.log.list(selections)).toMatchObject([
          { line: { payload: { sessionId: f.session, issueId: f.issueId, generation } } },
        ]);
        throw new Error("Seal response lost.");
      })
      .mockImplementationOnce(async (_sessionId, recovery) => recovery.generation === generation);
    Object.assign(f.workspace, {
      preparationAbsent: proof,
      recoverInterruptedPreparation: recover,
    });
    f.engine.board.beginFinish(f.session, "canceled");
    f.engine.log.append({
      type: "session.preparing",
      projectId: f.projectId,
      threadId: f.call.threadId,
      actor: { kind: "worker", id: row.workerId },
      trust: "relay",
      payload: { sessionId: row.id },
    });
    await f.finalizer.recover();
    expect(f.engine.board.getSession(f.session)?.finalizedAt).toBeNull();
    await f.finalizer.recover();
    expect(f.engine.board.getSession(f.session)?.finalizedAt).toBeNull();

    const restarted = new WorkerFinalizer({
      board: f.engine.board,
      log: f.engine.log,
      ids: f.engine.ids,
      systemActorId: f.engine.system.id,
      repo: f.repo,
      workspace: f.workspace,
      git: f.git,
      attempts: 2,
      retryDelayMs: 0,
    });
    await restarted.recover();
    expect(f.engine.board.getSession(f.session)?.finalizedAt).toEqual(expect.any(String));
    expect(recover).toHaveBeenNthCalledWith(3, f.session, expect.objectContaining({ generation }));
    expect(f.engine.log.list(selections)).toHaveLength(1);
    expect(proof).not.toHaveBeenCalled();
    expect(f.workspace.operations).not.toContain("inspect");
  });

  it("recovers the branch lease from a persisted late discard without another inspection", async () => {
    const f = await fixture();
    const row = f.engine.board.getSession(f.session);
    if (row === undefined) throw new Error("Fixture session missing.");
    const emit = (type: string, payload: Record<string, unknown>) =>
      f.engine.log.append({
        projectId: f.projectId,
        threadId: f.call.threadId,
        type,
        actor: { kind: "worker", id: row.workerId },
        trust: "relay",
        payload: { sessionId: row.id, ...payload },
      });
    emit("session.started", {});
    emit("session.preparing", {});
    await f.finalizer.recover();
    expect(f.engine.board.getSession(f.session)?.finalizedAt).toBeNull();
    emit("session.prepare_discarded", { outcome: "canceled", late: true });
    await f.finalizer.recover();
    expect(f.workspace.operations).toEqual(["inspect"]);
    expect(f.engine.board.getSession(f.session)).toMatchObject({
      state: "canceled",
      finalizedAt: expect.any(String),
    });
  });

  it("rejects a synthetic match in commit metadata and never emits the raw commit", async () => {
    const f = await fixture();
    f.git.commits = [
      {
        ...safeCommit(CLEAN),
        raw: `author ${LEAK} <fixture@example.test>
`,
      },
    ];
    await f.finalizer.finalize(f.session, "error");
    expect(f.git.pushes).toEqual([]);
    const events = f.engine.log.list({ types: ["session.commit_rejected"] });
    expect(events[0]?.line.payload).toMatchObject({ rule: "secret", paths: [] });
    expect(JSON.stringify(f.engine.log.list())).not.toContain(LEAK);
  });

  it("keeps checked work from a failed model without pushing or giving a repair turn", async () => {
    const f = await fixture();
    f.workspace.dirty = ["src/pending.ts"];
    const repair = vi.fn(async () => {});
    const result = await f.finalizer.finalize(f.session, "error", { retainOnly: true, repair });
    const ref = `refs/cow/unpushed/${f.session}`;
    expect(result).toMatchObject({ headSha: null, unpushedRef: ref });
    expect(f.git.pushes).toEqual([]);
    expect(repair).not.toHaveBeenCalled();
    expect(f.git.refs.get(ref)).toBe(CLEAN);
    expect(f.engine.board.getFinish(f.session)?.retainOnly).toBe(true);
    expect(f.engine.log.list({ types: ["session.push_deferred"] })[0]?.line.payload).toMatchObject({
      reason: "model_failed",
    });
  });

  it("records a blob-limit refusal as a rejected commit but leaves transient scans retryable", async () => {
    const f = await fixture();
    const transient = new ToolFailure("upstream", "Fixture scan unavailable.", true);
    f.git.inspectError = transient;
    await expect(f.finalizer.finalize(f.session, "error")).rejects.toBe(transient);
    expect(f.engine.log.list({ types: ["session.commit_rejected"] })).toHaveLength(0);
    expect(f.engine.board.getSession(f.session)?.finalizedAt).toBeNull();

    f.git.inspectError = undefined;
    f.git.commits = [{ ...safeCommit(CLEAN), oversizedPath: "src/large.bin" }];
    await f.finalizer.finalize(f.session, "error");
    expect(
      f.engine.log.list({ types: ["session.commit_rejected"] })[0]?.line.payload,
    ).toMatchObject({
      rule: "blob_limit",
      paths: ["src/large.bin"],
    });
    expect(f.git.pushes).toEqual([]);
    expect(f.engine.board.getSession(f.session)?.finalizedAt).not.toBeNull();
  });

  it("releases only an explicitly known before-prepare session without a workspace", async () => {
    for (const explicit of [true, false]) {
      const f = await fixture();
      const row = f.engine.board.getSession(f.session);
      if (row === undefined) throw new Error("Fixture session missing.");
      f.workspace.missing = true;
      f.engine.log.append({
        projectId: f.projectId,
        threadId: f.call.threadId,
        type: "session.started",
        actor: { kind: "worker", id: row.workerId },
        trust: "relay",
        payload: { sessionId: row.id, ...(explicit ? { phase: "before_prepare" } : {}) },
      });
      await f.finalizer.recover();
      if (explicit) {
        expect(f.workspace.operations).toEqual([]);
        expect(f.engine.board.getSession(f.session)).toMatchObject({
          state: "error",
          finalizedAt: expect.any(String),
        });
      } else {
        expect(f.workspace.operations).toContain("inspect");
        expect(f.engine.board.getSession(f.session)?.finalizedAt).toBeNull();
      }
    }
  });

  it("waits only for the selected issue and bounds recovery if its host never replies", async () => {
    vi.useFakeTimers();
    const f = await fixture(50);
    f.engine.board.beginFinish(f.session, "done");
    const independentIssue = await ok(f, f.call, "issue_save", { title: "Independent recovery" });
    const independent = await ok(f, f.call, "worker_call", {
      issueId: independentIssue.id,
      role: "worker",
      branchSlug: "independent",
      directive: "Complete the independent task.",
      reason: "Separate issue.",
    });
    const independentRow = f.engine.board.getSession(String(independent.sessionId));
    if (!independentRow) throw new Error("Independent fixture session missing.");
    f.engine.log.append({
      projectId: f.projectId,
      threadId: f.call.threadId,
      type: "session.started",
      actor: { kind: "worker", id: independentRow.workerId },
      trust: "relay",
      payload: { sessionId: independentRow.id, phase: "before_prepare" },
    });
    const blocked = deferred<string | null>();
    const read = vi
      .spyOn(f.repo, "branchHead")
      .mockImplementation(async (_repo, branch) => (branch === BRANCH ? blocked.promise : BASE));
    const recover = f.finalizer.recover();
    const waitBlocked = vi.fn();
    const own = f.finalizer.issueReady(f.issueId).then(waitBlocked);
    await f.finalizer.issueReady(String(independentIssue.id));
    expect(f.engine.board.getSession(independentRow.id)?.finalizedAt).not.toBeNull();
    await vi.advanceTimersByTimeAsync(0);
    expect(read).toHaveBeenCalledWith(REPO, BRANCH);
    expect(waitBlocked).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(50);
    await Promise.all([recover, own]);
    expect(waitBlocked).toHaveBeenCalledOnce();
    expect(f.engine.board.getSession(f.session)?.finalizedAt).toBeNull();
    expect(
      f.engine.log.list({ types: ["issue.recovery_cleanup_failed"] })[0]?.line.payload,
    ).toMatchObject({
      issueId: f.issueId,
      code: "timeout",
    });
    blocked.resolve(BASE);
    await vi.advanceTimersByTimeAsync(0);
    expect(f.git.pushes).toEqual([]);
  });

  it.each(["clean", "dirty", "unverified", "moved"] as const)(
    "attests the exact clean index before releasing a no-change workspace (%s)",
    async (result) => {
      const f = await fixture();
      f.workspace.head = BASE;
      f.repo.branches.set(`${REPO}:${BRANCH}`, BASE);
      f.engine.board.pinSessionPublication(f.session, { expected: BASE, base: BASE });
      const plain = f.workspace.inspect.bind(f.workspace);
      const inspect = vi.spyOn(f.workspace, "inspect").mockImplementation(async (id, strict) => {
        if (strict === true) {
          if (result === "unverified") throw new ToolFailure("conflict", "Fixture index failure.");
          if (result === "dirty") return { branch: BRANCH, head: BASE, dirtyPaths: ["new-file"] };
          if (result === "moved") return { branch: BRANCH, head: OTHER, dirtyPaths: [] };
        }
        return plain(id, strict);
      });
      if (result === "clean") {
        await expect(f.finalizer.finalize(f.session, "done")).resolves.toMatchObject({
          headSha: BASE,
        });
        expect(f.engine.board.getSession(f.session)?.finalizedAt).not.toBeNull();
      } else {
        await expect(f.finalizer.finalize(f.session, "done")).rejects.toMatchObject({
          error: { code: "conflict" },
        });
        expect(f.engine.board.getSession(f.session)?.finalizedAt).toBeNull();
        expect(f.engine.board.getFinish(f.session)?.plan).toBeNull();
      }
      expect(inspect.mock.calls).toEqual([
        [f.session, false],
        [f.session, true],
      ]);
      expect(f.workspace.operations).not.toContain("bundle");
      expect(f.git.pushes).toEqual([]);
    },
  );

  it("keeps a checked candidate and never records the stale expected head after divergence", async () => {
    const f = await fixture();
    f.repo.branches.set(`${REPO}:${BRANCH}`, BASE);
    f.engine.board.pinSessionPublication(f.session, { expected: BASE, base: BASE });
    f.repo.branches.set(`${REPO}:${BRANCH}`, OTHER);
    const result = await f.finalizer.finalize(f.session, "done");
    expect(result).toMatchObject({
      headSha: null,
      remoteConflict: true,
      unpushedRef: `refs/cow/unpushed/${f.session}`,
    });
    expect(f.git.pushes).toEqual([]);
    expect(f.engine.board.getSession(f.session)).toMatchObject({
      finalizedAt: expect.any(String),
      headSha: null,
    });
    expect(f.engine.board.listUnpushed(f.issueId)).toMatchObject([{ sha: CLEAN }]);
  });

  it.each([true, false])(
    "does not publish an unknown push as success or resend it (read-back available=%s)",
    async (confirmed) => {
      const f = await fixture();
      f.repo.branches.set(`${REPO}:${BRANCH}`, BASE);
      f.engine.board.pinSessionPublication(f.session, { expected: BASE, base: BASE });
      f.git.failPush = true;
      const read = f.repo.branchHead.bind(f.repo);
      let observations = 0;
      vi.spyOn(f.repo, "branchHead").mockImplementation(async (repo, branch) => {
        if (branch === BRANCH && ++observations > 1 && !confirmed) {
          throw new ToolFailure("timeout", "Fixture branch receipt unavailable.");
        }
        return read(repo, branch);
      });
      const result = await f.finalizer.finalize(f.session, "done");
      expect(result).toMatchObject({ headSha: null, publicationRefused: "push_outcome_unknown" });
      expect(f.git.pushes).toEqual([CLEAN]);
      expect(f.engine.board.listUnpushed(f.issueId)).toMatchObject([{ sha: CLEAN }]);
    },
  );

  it("records a destination refusal, retains checked work, and releases the clean branch", async () => {
    const f = await fixture();
    f.git.validateError = new RepositoryIdentityMismatch();
    const result = await f.finalizer.finalize(f.session, "done");
    expect(result).toMatchObject({
      publicationRefused: "repository_mismatch",
      headSha: null,
      unpushedRef: `refs/cow/unpushed/${f.session}`,
    });
    expect(f.git.pushes).toEqual([]);
    expect(f.engine.board.listUnpushed(f.issueId)).toMatchObject([{ sha: CLEAN }]);
    expect(f.engine.log.list({ types: ["session.finalized"] })[0]?.line.payload).toMatchObject({
      publicationRefused: "repository_mismatch",
    });
    expect(f.engine.board.getSession(f.session)?.finalizedAt).not.toBeNull();
  });

  it.each(["http://git.example.test/api", "not a URL"])(
    "retains audited work when GitHub rejects API identity %s",
    async (apiUrl) => {
      const f = await fixture();
      const host = new GitHubRepoHost({ token: "fixture", apiUrl });
      Object.assign(f.repo, {
        repositoryIdentity: (repo: string) => host.repositoryIdentity(repo),
      });
      const result = await f.finalizer.finalize(f.session, "done");
      expect(result).toMatchObject({ publicationRefused: "repository_mismatch", headSha: null });
      expect(f.git.scans).toEqual([CLEAN]);
      expect(f.git.pushes).toEqual([]);
      expect(f.engine.board.listUnpushed(f.issueId)).toMatchObject([{ sha: CLEAN }]);
      expect(f.engine.board.getSession(f.session)?.finalizedAt).not.toBeNull();
    },
  );

  it("uses the ordinary checked-prefix refusal when a path encoding is invalid", async () => {
    const f = await fixture();
    f.workspace.head = OTHER;
    f.git.commits = [
      safeCommit(CLEAN),
      { ...safeCommit(OTHER), invalidPathEncoding: true, files: [] },
    ];
    const result = await f.finalizer.finalize(f.session, "error");
    expect(result).toMatchObject({ headSha: CLEAN, rejected: true });
    expect(f.git.pushes).toEqual([CLEAN]);
    expect(
      f.engine.log.list({ types: ["session.commit_rejected"] })[0]?.line.payload,
    ).toMatchObject({
      rule: "path_encoding",
      paths: [],
    });
  });

  it("publishes checked commits and records a final remote SHA after a second process check", async () => {
    const f = await fixture();
    const result = await f.finalizer.finalize(f.session, "done");
    expect(result).toEqual({ branch: BRANCH, headSha: CLEAN, filesChanged: ["src/file.ts"] });
    expect(f.workspace.operations).toEqual([
      "stop",
      "running",
      "inspect",
      "bundle",
      "git-inspect",
      "push",
      "close-quarantine",
      "stop",
      "running",
      "purge",
    ]);
    expect(f.engine.board.getSession(f.session)).toMatchObject({
      headSha: CLEAN,
      finalizedAt: expect.any(String),
    });
    expect(f.engine.log.list({ types: ["session.finalized"] })).toHaveLength(1);
    expect(await f.finalizer.finalize(f.session, "done")).toEqual(result);
    expect(f.git.pushes).toEqual([CLEAN]);
  });

  it("repairs a crash between the durable finalization record and the terminal session state", async () => {
    const f = await fixture();
    await f.finalizer.finalize(f.session, "done");
    expect(f.engine.board.getSession(f.session)?.state).toBe("pending");
    await f.finalizer.recover();
    expect(f.engine.board.getSession(f.session)?.state).toBe("complete");
    expect(f.git.pushes).toEqual([CLEAN]);
    expect(f.engine.log.list({ types: ["session.finalized"] })).toHaveLength(1);
  });

  it("requests corrections on a live turn and discards dirty paths after a bounded number of requests", async () => {
    const f = await fixture();
    f.workspace.dirty = ["src/pending.ts"];
    const inspect = vi.spyOn(f.workspace, "inspect");
    const repair = vi.fn(async () => {
      f.workspace.operations.push("ask");
    });
    await f.finalizer.finalize(f.session, "done", { repair });
    expect(repair).toHaveBeenCalledTimes(2);
    expect(inspect.mock.calls.slice(0, 4)).toEqual([
      [f.session, false],
      [f.session, false],
      [f.session, false],
      [f.session],
    ]);
    expect(f.workspace.operations.slice(0, 12)).toEqual([
      "stop",
      "running",
      "inspect",
      "ask",
      "stop",
      "running",
      "inspect",
      "ask",
      "stop",
      "running",
      "inspect",
      "discard",
    ]);
    expect(
      f.engine.log
        .list({ types: ["activity.created"] })
        .some(
          ({ line }) =>
            line.payload.action === "discard_uncommitted" &&
            line.payload.result === "src/pending.ts",
        ),
    ).toBe(true);
  });

  it("records a large scoped discard and strictly checks the workspace afterward", async () => {
    const f = await fixture();
    const generation = "87654321-4321-4321-8765-876543218765";
    const reportedPath = "src/fixture-uncommitted.ts";
    const encode = (text: string) => new TextEncoder().encode(text);
    // Escaped characters expand on the wire without buffering the entire fixture body here.
    const segment = String.fromCharCode(1).repeat(250);
    const fixturePath = Array(15).fill(segment).join("/");
    const pathItem = JSON.stringify(fixturePath);
    const middle = encode(`,${pathItem}`.repeat(100));
    expect(15 * middle.byteLength).toBeGreaterThan(32 * 1024 * 1024);
    expect(15 * middle.byteLength).toBeLessThan(128 * 1024 * 1024);
    let dirty = true;
    let discardCalls = 0;
    let strictAfterDiscard = 0;
    const client = new RunnerClient({
      baseUrl: "http://127.0.0.1:8765",
      token: "fixture-only",
      fetch: async (input, init) => {
        const route = new URL(String(input)).pathname;
        const body = JSON.parse(String(init?.body));
        expect(body.issueId).toBe(f.issueId);
        switch (route) {
          case "/v1/workspaces/status":
            if (!dirty && body.includeIgnored === true && body.attestIndex !== false) {
              strictAfterDiscard++;
              expect(
                f.engine.log
                  .list({ types: ["activity.created"] })
                  .some(
                    ({ line }) =>
                      line.payload.action === "discard_uncommitted" &&
                      String(line.payload.result).startsWith(reportedPath),
                  ),
              ).toBe(true);
            }
            return Response.json({
              branch: BRANCH,
              head: BASE,
              generation,
              sessionId: f.session,
              prepareComplete: true,
              clean: !dirty,
              changed: dirty ? [{ path: reportedPath, kind: "untracked" }] : [],
            });
          case "/v1/sessions/stop":
            expect(body).toMatchObject({ sessionId: f.session, generation });
            return Response.json({ stopped: 1 });
          case "/v1/sessions/termination-status":
            expect(body).toMatchObject({ sessionId: f.session, generation });
            return Response.json({ state: "gone" });
          case "/v1/workspaces/discard": {
            expect(body).toMatchObject({ sessionId: f.session, generation });
            discardCalls++;
            dirty = false;
            const chunks = [
              encode(`{"paths":[${JSON.stringify(reportedPath)}`),
              ...Array<Uint8Array>(15).fill(middle),
              encode("]}"),
            ];
            let index = 0;
            return new Response(
              new ReadableStream<Uint8Array>({
                pull(controller) {
                  const chunk = chunks[index++];
                  if (chunk === undefined) controller.close();
                  else controller.enqueue(chunk);
                },
              }),
            );
          }
          default:
            throw new Error(`Unexpected fixture route: ${route}`);
        }
      },
    });
    const workspace = new RunnerWriteWorkspace({
      board: f.engine.board,
      client,
      read: unconnectedWorkspace,
      repo: f.repo,
      git: { checkoutSeed: vi.fn(), retained: vi.fn(), seed: vi.fn() },
      source: () => ({ source: "/fixture/unused" }),
      admit: () => true,
    });
    const finalizer = new WorkerFinalizer({
      board: f.engine.board,
      log: f.engine.log,
      ids: f.engine.ids,
      systemActorId: f.engine.system.id,
      repo: f.repo,
      workspace,
      git: f.git,
      attempts: 1,
      retryDelayMs: 0,
    });
    await finalizer.finalize(f.session, "done");
    expect(discardCalls).toBe(1);
    expect(strictAfterDiscard).toBeGreaterThan(0);
    expect(f.engine.board.getSession(f.session)?.finalizedAt).toEqual(expect.any(String));
  });

  it("holds the branch without reinspecting when correction cleanup cannot be verified", async () => {
    const f = await fixture();
    f.workspace.dirty = ["src/pending.ts"];
    const repair = vi.fn(async () => {
      throw new RepairCleanupFailure();
    });
    await expect(f.finalizer.finalize(f.session, "done", { repair })).rejects.toBeInstanceOf(
      RepairCleanupFailure,
    );
    expect(repair).toHaveBeenCalledTimes(1);
    expect(f.workspace.operations).toEqual(["stop", "running", "inspect"]);
    expect(f.engine.board.getSession(f.session)?.finalizedAt).toBeNull();
    expect(f.git.pushes).toEqual([]);
  });

  it("does not request corrections for a canceled session and rejects a different checkout branch", async () => {
    const f = await fixture();
    f.workspace.branch = "cow/other";
    const repair = vi.fn(async () => {});
    await expect(f.finalizer.finalize(f.session, "canceled", { repair })).rejects.toMatchObject({
      error: { code: "forbidden" },
    });
    expect(f.git.pushes).toEqual([]);
    expect(repair).not.toHaveBeenCalled();
  });

  it("records a redacted rejection, pushes only the checked prefix, and rebuilds", async () => {
    const f = await fixture();
    f.workspace.head = OTHER;
    f.git.commits = [safeCommit(CLEAN), safeCommit(OTHER, LEAK)];
    await f.finalizer.finalize(f.session, "error");
    expect(f.git.pushes).toEqual([CLEAN]);
    expect(f.workspace.restores[0]).toMatchObject({ branch: BRANCH, head: CLEAN, recreate: true });
    const events = f.engine.log.list({
      types: ["session.commit_rejected", "activity.created", "session.finalized"],
    });
    expect(JSON.stringify(events)).not.toContain(LEAK);
    expect(
      events.find(({ line }) => line.type === "session.commit_rejected")?.line.payload,
    ).toMatchObject({
      sha: OTHER,
      paths: ["src/file.ts"],
      rule: "secret",
    });
  });

  it("reimports the rewritten history, keeps the raw value out of correction messages, and rebuilds anyway", async () => {
    const f = await fixture();
    f.workspace.head = OTHER;
    f.git.commits = [safeCommit(CLEAN), safeCommit(OTHER, LEAK)];
    const repair = vi.fn(async () => {
      f.workspace.head = CLEAN;
      f.git.commits = [safeCommit(CLEAN)];
    });
    await f.finalizer.finalize(f.session, "done", { repair });
    expect(repair.mock.calls).toHaveLength(1);
    expect(JSON.stringify(repair.mock.calls)).not.toContain(LEAK);
    expect(f.git.scans).toEqual([CLEAN, OTHER, CLEAN]);
    expect(f.workspace.restores[0]).toMatchObject({ head: CLEAN, recreate: true });
  });

  it("confirms our exact candidate by reading the remote after the only attempted push", async () => {
    const f = await fixture();
    const original = f.git.inspect.bind(f.git);
    vi.spyOn(f.git, "inspect").mockImplementation(async (input) => {
      const quarantine = await original(input);
      return {
        ...quarantine,
        push: async (...args) => {
          await quarantine.push(...args);
          throw new Error("Fixture lost the applied result.");
        },
      };
    });
    const result = await f.finalizer.finalize(f.session, "done");
    expect(result).toMatchObject({ headSha: CLEAN });
    expect(f.git.pushes).toEqual([CLEAN]);
    expect(result.publicationRefused).toBeUndefined();
  });

  it("retains safe work without publishing from a deleted checkpoint", async () => {
    const f = await fixture();
    const missing = `refs/cow/unpushed/ses_${"R".repeat(26)}`;
    f.engine.board.recordUnpushed(f.issueId, missing, OTHER);
    const result = await f.finalizer.finalize(f.session, "done", { unpushedRefs: [missing] });
    expect(result).toMatchObject({ publicationRefused: "checkpoint_missing", headSha: null });
    expect(f.git.pushes).toEqual([]);
    const refusal = f.engine.log.list({ types: ["session.publication_refused"] })[0]?.line.payload;
    expect(refusal).toMatchObject({ reason: "checkpoint_missing", refs: [missing] });
  });

  it("durably records publication refusal before retention", async () => {
    const f = await fixture();
    f.git.validateError = new RepositoryIdentityMismatch();
    const original = f.git.inspect.bind(f.git);
    vi.spyOn(f.git, "inspect").mockImplementation(async (input) => {
      const quarantine = await original(input);
      return {
        ...quarantine,
        keep: async (ref, sha) => {
          expect(f.engine.board.getFinish(f.session)?.publicationRefusal).toBe(
            "repository_mismatch",
          );
          expect(f.engine.log.list({ types: ["session.publication_refused"] })).toHaveLength(1);
          await quarantine.keep(ref, sha);
        },
      };
    });
    const result = await f.finalizer.finalize(f.session, "done");
    expect(result.publicationRefused).toBe("repository_mismatch");
    expect(f.git.pushes).toEqual([]);
  });

  it("holds recoverable checked work by a stable ref when pushes fail", async () => {
    const f = await fixture();
    f.git.failPush = true;
    const result = await f.finalizer.finalize(f.session, "done");
    const ref = `refs/cow/unpushed/${f.session}`;
    expect(f.git.pushes).toEqual([CLEAN]);
    expect(result.publicationRefused).toBe("push_outcome_unknown");
    expect(result.headSha).toBeNull();
    expect(f.git.refs.get(ref)).toBe(CLEAN);
    expect(f.engine.board.listUnpushed(f.issueId)).toMatchObject([{ ref, sha: CLEAN }]);
    expect(f.workspace.restores[0]).toMatchObject({ head: BASE, recreate: false });
  });

  it("automatically removes only the retained refs consumed by a confirmed push", async () => {
    const f = await fixture();
    const consumed = `refs/cow/unpushed/ses_${"C".repeat(26)}`;
    const remaining = `refs/cow/unpushed/ses_${"D".repeat(26)}`;
    for (const ref of [consumed, remaining]) {
      f.engine.board.recordUnpushed(f.issueId, ref, OTHER);
      f.git.refs.set(ref, OTHER);
    }
    f.git.provenAncestry.add(`${OTHER}:${CLEAN}`);
    await f.finalizer.finalize(f.session, "done", { unpushedRefs: [consumed] });
    expect(f.git.refs.has(consumed)).toBe(false);
    expect(f.git.refs.has(remaining)).toBe(true);
    expect(f.engine.board.listUnpushed(f.issueId)).toMatchObject([{ ref: remaining }]);
    f.engine.board.updateIssue(
      f.issueId,
      { statusId: "done" },
      {
        actor: { kind: "human", id: f.ownerId },
        trust: "principal",
        threadId: f.call.threadId,
      },
    );
    await f.finalizer.cleanupClosed(f.issueId);
    expect(f.engine.board.listUnpushed(f.issueId)).toHaveLength(0);
    expect(f.git.refs.has(remaining)).toBe(false);
  });

  it("preserves previously assigned refs that are not ancestors of the confirmed head", async () => {
    const f = await fixture();
    const ref = `refs/cow/unpushed/ses_${"E".repeat(26)}`;
    f.engine.board.recordUnpushed(f.issueId, ref, OTHER);
    f.git.refs.set(ref, OTHER);
    const result = await f.finalizer.finalize(f.session, "done", { unpushedRefs: [ref] });
    expect(result.headSha).toBe(CLEAN);
    expect(f.git.refs.get(ref)).toBe(OTHER);
    expect(f.engine.board.listUnpushed(f.issueId)).toMatchObject([{ ref, sha: OTHER }]);
  });

  it("serializes closed-issue ref deletion with reopen and preparation", async () => {
    const f = await fixture();
    const another = await ok(f, f.call, "issue_save", { title: "Keep the issue state consistent" });
    const id = String(another.id);
    const ref = `refs/cow/unpushed/ses_${"E".repeat(26)}`;
    f.engine.board.recordUnpushed(id, ref, CLEAN);
    f.git.refs.set(ref, CLEAN);
    f.engine.board.updateIssue(id, { statusId: "done" }, boardMeta(f));
    const started = deferred<void>();
    const release = deferred<void>();
    const drop = f.git.drop.bind(f.git);
    vi.spyOn(f.git, "drop").mockImplementation(async (project, target) => {
      started.resolve();
      await release.promise;
      await drop(project, target);
    });

    const cleaning = f.finalizer.cleanupClosed(id);
    await started.promise;
    expect(() => f.engine.board.updateIssue(id, { statusId: "todo" }, boardMeta(f))).toThrow(
      /cleanup is running/,
    );
    const prepare = vi.fn(async () => true);
    await expect(f.engine.board.withWorkspacePreparation(id, prepare)).rejects.toMatchObject({
      error: { code: "conflict", retryable: true },
    });
    expect(prepare).not.toHaveBeenCalled();
    release.resolve();
    await cleaning;
    f.engine.board.updateIssue(id, { statusId: "todo" }, boardMeta(f));
    const newRef = `refs/cow/unpushed/ses_${"F".repeat(26)}`;
    f.engine.board.recordUnpushed(id, newRef, OTHER);
    f.git.refs.set(newRef, OTHER);
    await f.finalizer.cleanupClosed(id);
    expect(f.git.refs.get(newRef)).toBe(OTHER);
    expect(f.engine.board.listUnpushed(id)).toMatchObject([{ ref: newRef, sha: OTHER }]);
  });

  it("clears the Board row for a confirmed deletion even after the recovery deadline", async () => {
    vi.useFakeTimers();
    const f = await fixture(40);
    const issue = await ok(f, f.call, "issue_save", { title: "Closed cleanup fixture" });
    const id = String(issue.id);
    const ref = `refs/cow/unpushed/ses_${"K".repeat(26)}`;
    f.engine.board.recordUnpushed(id, ref, CLEAN);
    f.engine.board.updateIssue(id, { statusId: "done" }, boardMeta(f));
    f.git.refs.set(ref, CLEAN);
    const deleting = deferred<void>();
    const done = deferred<void>();
    const original = f.git.drop.bind(f.git);
    vi.spyOn(f.git, "drop").mockImplementation(async (project, requested) => {
      deleting.resolve();
      await done.promise;
      await original(project, requested);
    });
    const recovering = f.finalizer.recover();
    await deleting.promise;
    await vi.advanceTimersByTimeAsync(40);
    await recovering;
    expect(f.engine.board.listUnpushed(id)).toMatchObject([{ ref }]);
    done.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.git.refs.has(ref)).toBe(false);
    expect(f.engine.board.listUnpushed(id)).toEqual([]);
  });

  it("records a startup cleanup failure and continues to the other closed issues", async () => {
    const f = await fixture();
    const refs = [
      `refs/cow/unpushed/ses_${"C".repeat(26)}`,
      `refs/cow/unpushed/ses_${"D".repeat(26)}`,
    ];
    const ids: string[] = [];
    for (const ref of refs) {
      const issue = await ok(f, f.call, "issue_save", { title: "Close with a recovery ref" });
      const id = String(issue.id);
      ids.push(id);
      f.engine.board.recordUnpushed(id, ref, CLEAN);
      f.git.refs.set(ref, CLEAN);
      f.engine.board.updateIssue(id, { statusId: "done" }, boardMeta(f));
    }
    const drop = f.git.drop.bind(f.git);
    vi.spyOn(f.git, "drop").mockImplementation(async (project, target) => {
      if (target === refs[0]) throw new Error("Fixture vault temporarily unavailable.");
      await drop(project, target);
    });
    await f.finalizer.recover();
    expect(
      f.engine.log.list({ types: ["issue.recovery_cleanup_failed"] })[0]?.line.payload,
    ).toEqual({
      issueId: ids[0],
    });
    expect(f.git.refs.has(refs[0] ?? "")).toBe(true);
    expect(f.git.refs.has(refs[1] ?? "")).toBe(false);
  });

  it("retries reset checkpoint collection separately, only after terminal commit", async () => {
    const f = await fixture();
    f.workspace.head = OTHER;
    f.git.commits = [safeCommit(CLEAN), safeCommit(OTHER, LEAK)];
    const final = await f.finalizer.finalize(f.session, "error", { deferRelease: true });
    const reset = `refs/cow/reset/${f.session}`;
    const candidate = `refs/cow/candidate/${f.session}`;
    await f.finalizer.cleanupReleasedSession(f.session);
    expect(f.git.refs.get(reset)).toBe(BASE);
    expect(f.git.refs.get(candidate)).toBe(CLEAN);

    f.engine.board.finalizeSession(f.session, { ...boardMeta(f), projectId: f.projectId }, final);
    const drop = f.git.drop.bind(f.git);
    vi.spyOn(f.git, "drop").mockRejectedValueOnce(new Error("Fixture checkpoint cleanup delayed."));
    await f.finalizer.cleanupReleasedSession(f.session);
    expect(f.engine.board.pendingCheckpointCleanups()).toContain(f.session);
    expect(f.git.refs.has(reset)).toBe(true);
    expect(f.engine.log.list({ types: ["session.cleanup_pending"] })).toHaveLength(1);

    vi.mocked(f.git.drop).mockImplementation(drop);
    await f.finalizer.recover();
    expect(f.engine.board.pendingCheckpointCleanups()).not.toContain(f.session);
    expect(f.git.refs.has(reset)).toBe(false);
    expect(f.git.refs.has(candidate)).toBe(false);
  });

  it.each([true, false])(
    "uses durable candidate evidence across a missing workspace (confirmed=%s)",
    async (confirmed) => {
      const f = await fixture();
      const update = f.engine.board.updateFinish.bind(f.engine.board);
      const interrupted = new Error("Fixture stopped after the remote response.");
      let fail = true;
      vi.spyOn(f.engine.board, "updateFinish").mockImplementation((id, patch) => {
        if (fail && patch.plan !== undefined) throw interrupted;
        update(id, patch);
      });
      await expect(f.finalizer.finalize(f.session, "done")).rejects.toBe(interrupted);
      expect(f.git.pushes).toEqual([CLEAN]);
      expect(f.git.refs.get(`refs/cow/candidate/${f.session}`)).toBe(CLEAN);
      expect(f.git.refs.get(`refs/cow/reset/${f.session}`)).toBe(BASE);
      expect(f.engine.board.getSession(f.session)?.finalizedAt).toBeNull();

      fail = false;
      f.workspace.missing = true;
      f.workspace.operations.length = 0;
      if (!confirmed) f.repo.branches.set(`${REPO}:${BRANCH}`, OTHER);
      await f.finalizer.recover();
      expect(f.git.pushes).toEqual([CLEAN]);
      if (confirmed) expect(f.workspace.operations).not.toContain("inspect");
      else
        expect(f.workspace.operations.indexOf("inspect")).toBeGreaterThan(
          f.workspace.operations.indexOf("restore"),
        );
      expect(f.workspace.operations).not.toContain("bundle");
      expect(f.engine.board.getSession(f.session)).toMatchObject({
        finalizedAt: expect.any(String),
        headSha: confirmed ? CLEAN : null,
      });
      if (!confirmed)
        expect(f.engine.board.listUnpushed(f.issueId)).toMatchObject([{ sha: CLEAN }]);
    },
  );

  it("retries publication after a failed first remote read without dispatching twice", async () => {
    const f = await fixture();
    const readHead = f.repo.branchHead.bind(f.repo);
    let fail = true;
    vi.spyOn(f.repo, "branchHead").mockImplementation(async (repo, branch) => {
      if (branch === BRANCH && fail) {
        fail = false;
        throw new Error("Fixture first preflight failed.");
      }
      return readHead(repo, branch);
    });
    await expect(f.finalizer.finalize(f.session, "done")).rejects.toMatchObject({
      error: { code: "upstream" },
    });
    expect(f.engine.board.getFinish(f.session)?.proposal).toBeNull();
    expect(f.git.pushes).toEqual([]);

    await f.finalizer.recover();
    await f.finalizer.recover();
    expect(f.git.pushes).toEqual([CLEAN]);
    expect(f.engine.board.getSession(f.session)).toMatchObject({
      state: "complete",
      headSha: CLEAN,
      finalizedAt: expect.any(String),
    });
  });

  it.each([true, false])(
    "keeps a successful plan separate from a failed restore (returns=%s)",
    async (returns) => {
      const f = await fixture();
      const plan = {
        headSha: CLEAN,
        filesChanged: ["src/file.ts"],
        resetHead: CLEAN,
        resetSource: "candidate",
        unpushedSha: null,
        consume: true,
      };
      f.engine.board.beginFinish(f.session, "done");
      f.engine.board.updateFinish(f.session, { plan });
      f.repo.branches.set(`${REPO}:${BRANCH}`, CLEAN);
      const candidate = `refs/cow/candidate/${f.session}`;
      await f.finalizer.recover();
      expect(f.engine.board.getFinish(f.session)).toMatchObject({
        plan,
        publicationRefusal: "checkpoint_missing",
      });
      expect(f.engine.board.getSession(f.session)?.finalizedAt).toBeNull();

      f.git.refs.set(candidate, returns ? CLEAN : OTHER);
      await f.finalizer.recover();
      expect(f.git.pushes).toEqual([]);
      if (returns) {
        expect(f.engine.board.getFinish(f.session)).toMatchObject({
          plan,
          publicationRefusal: null,
        });
        expect(f.engine.board.getSession(f.session)).toMatchObject({
          headSha: CLEAN,
          state: "complete",
          finalizedAt: expect.any(String),
        });
      } else {
        expect(f.engine.board.getFinish(f.session)).toMatchObject({
          plan,
          publicationRefusal: "checkpoint_missing",
        });
        expect(f.engine.board.getSession(f.session)?.finalizedAt).toBeNull();
      }
    },
  );

  it("checks the restored workspace head and keeps a different publication disposition", async () => {
    const f = await fixture();
    const reset = `refs/cow/reset/${f.session}`;
    f.engine.board.beginFinish(f.session, "done");
    f.engine.board.updateFinish(f.session, { publicationRefusal: "repository_mismatch" });
    f.engine.board.pinSessionPublication(f.session, { base: BASE, expected: BASE });
    const retained = `refs/cow/unpushed/${f.session}`;
    f.git.refs.set(retained, CLEAN);
    f.git.refs.set(reset, OTHER);
    await f.finalizer.recover();
    expect(f.workspace.restores).toEqual([]);
    expect(f.engine.board.getFinish(f.session)?.publicationRefusal).toBe("repository_mismatch");
    expect(f.engine.board.getSession(f.session)?.finalizedAt).toBeNull();

    f.git.refs.set(reset, BASE);
    const restore = f.workspace.restore.bind(f.workspace);
    vi.spyOn(f.workspace, "restore").mockImplementationOnce(async (input) => {
      await restore(input);
      f.workspace.head = OTHER;
    });
    await f.finalizer.recover();
    expect(f.engine.board.getSession(f.session)?.finalizedAt).toBeNull();
    await f.finalizer.recover();
    expect(f.engine.board.getSession(f.session)).toMatchObject({
      headSha: null,
      state: "error",
      finalizedAt: expect.any(String),
    });
    expect(f.engine.board.getFinish(f.session)?.publicationRefusal).toBe("repository_mismatch");
    expect(f.engine.board.listUnpushed(f.issueId)).toEqual([
      expect.objectContaining({ ref: retained, sha: CLEAN }),
    ]);
    expect(f.git.pushes).toEqual([]);
  });

  it("does not adopt a coincidentally matching remote from a refused destination", async () => {
    const f = await fixture();
    f.engine.board.beginFinish(f.session, "done");
    f.engine.board.updateFinish(f.session, {
      publicationRefusal: "repository_mismatch",
      proposal: { base: BASE, expected: null, candidate: CLEAN, checkedFiles: ["src/file.ts"] },
    });
    const reset = `refs/cow/reset/${f.session}`;
    f.git.refs.set(`refs/cow/candidate/${f.session}`, CLEAN);
    f.repo.branches.set(`${REPO}:${BRANCH}`, CLEAN);
    await f.finalizer.recover();
    expect(f.engine.board.getSession(f.session)?.finalizedAt).toBeNull();
    f.git.refs.set(reset, BASE);
    const read = vi.spyOn(f.repo, "branchHead");
    await f.finalizer.recover();
    expect(read).not.toHaveBeenCalled();
    expect(f.engine.board.getSession(f.session)).toMatchObject({
      headSha: null,
      state: "error",
      finalizedAt: expect.any(String),
    });
    expect(f.engine.board.getFinish(f.session)?.publicationRefusal).toBe("repository_mismatch");
    expect(f.engine.board.listUnpushed(f.issueId)).toMatchObject([{ sha: CLEAN }]);
    expect(f.git.pushes).toEqual([]);
  });

  it("remembers a preflight veto across the plan-write crash without adopting a different remote", async () => {
    const f = await fixture();
    f.repo.branches.set(`${REPO}:${BRANCH}`, OTHER);
    const update = f.engine.board.updateFinish.bind(f.engine.board);
    const failure = new Error("Fixture plan write failed.");
    const stub = vi.spyOn(f.engine.board, "updateFinish").mockImplementation((id, progress) => {
      if (progress.plan !== undefined) throw failure;
      return update(id, progress);
    });
    await expect(f.finalizer.finalize(f.session, "done")).rejects.toBe(failure);
    expect(f.engine.board.getFinish(f.session)?.proposal).toMatchObject({
      preflightConflict: true,
      candidate: CLEAN,
    });
    stub.mockRestore();
    f.repo.branches.set(`${REPO}:${BRANCH}`, CLEAN);
    await f.finalizer.recover();
    expect(f.git.pushes).toEqual([]);
    expect(f.engine.board.getSession(f.session)).toMatchObject({
      headSha: null,
      finalizedAt: expect.any(String),
    });
    expect(f.engine.board.listUnpushed(f.issueId)).toEqual([
      expect.objectContaining({ sha: CLEAN }),
    ]);
  });

  it("records a remote conflict once and finalizes with the verified head, not the new remote one", async () => {
    const f = await fixture();
    f.engine.board.beginFinish(f.session, "done");
    f.engine.board.updateFinish(f.session, {
      plan: {
        headSha: CLEAN,
        filesChanged: ["src/file.ts"],
        resetHead: null,
        unpushedSha: null,
        consume: true,
      },
    });
    f.repo.branches.set(`${REPO}:${BRANCH}`, OTHER);
    await f.finalizer.recover();
    await f.finalizer.recover();
    expect(
      f.engine.log.list({ types: ["session.remote_conflict"] }).map(({ line }) => line.payload),
    ).toEqual([expect.objectContaining({ verifiedHead: CLEAN })]);
    expect(
      f.engine.log.list({ types: ["session.finalized"] }).map(({ line }) => line.payload),
    ).toEqual([expect.objectContaining({ headSha: CLEAN, remoteConflict: true })]);
    expect(f.engine.board.getSession(f.session)?.headSha).toBe(CLEAN);
    expect(f.git.pushes).toEqual([]);
  });

  it("recovers a missing workspace from a checked checkpoint without pushing the same head again", async () => {
    const f = await fixture();
    f.workspace.head = OTHER;
    f.git.commits = [safeCommit(CLEAN), safeCommit(OTHER, LEAK)];
    f.workspace.interruptRestore = true;
    await expect(f.finalizer.finalize(f.session, "error")).rejects.toThrow(
      "Fixture restore was interrupted.",
    );
    expect(f.engine.board.getSession(f.session)?.finalizedAt).toBeNull();
    expect(f.workspace.missing).toBe(true);
    f.workspace.interruptRestore = false;
    await f.finalizer.recover();
    expect(f.git.pushes).toEqual([CLEAN]);
    expect(f.workspace.missing).toBe(false);
    expect(f.engine.board.getSession(f.session)).toMatchObject({
      headSha: CLEAN,
      finalizedAt: expect.any(String),
    });
  });

  it("does not replay a legacy proposal with a still-unconfirmed remote result", async () => {
    const f = await fixture();
    f.engine.board.beginFinish(f.session, "done");
    f.engine.board.updateFinish(f.session, {
      proposal: { base: BASE, expected: null, candidate: CLEAN },
    });
    await f.finalizer.recover();
    expect(f.git.pushes).toEqual([]);
    expect(f.engine.board.getFinish(f.session)?.publicationRefusal).toBe("push_outcome_unknown");
    expect(f.engine.board.getSession(f.session)).toMatchObject({ headSha: null, state: "error" });
    expect(f.engine.board.listUnpushed(f.issueId)).toMatchObject([{ sha: CLEAN }]);
  });

  it("reports no published head when the checked proposal remains unconfirmed", async () => {
    const f = await fixture();
    f.engine.board.beginFinish(f.session, "done");
    f.engine.board.updateFinish(f.session, {
      proposal: { base: BASE, expected: BASE, candidate: CLEAN, checkedFiles: ["src/file.ts"] },
    });
    f.repo.branches.set(`${REPO}:${BRANCH}`, BASE);
    f.git.refs.set(`refs/cow/candidate/${f.session}`, CLEAN);
    f.git.refs.set(`refs/cow/reset/${f.session}`, BASE);
    await f.finalizer.recover();
    expect(f.git.pushes).toEqual([]);
    expect(f.engine.board.getSession(f.session)?.headSha).toBeNull();
    expect(f.engine.board.getFinish(f.session)?.publicationRefusal).toBe("push_outcome_unknown");
  });

  it("does not copy the old remote head onto a refused retained-work recovery", async () => {
    const f = await fixture();
    f.engine.board.beginFinish(f.session, "done");
    f.engine.board.updateFinish(f.session, {
      proposal: { base: BASE, expected: BASE, candidate: CLEAN },
      publicationRefusal: "push_outcome_unknown",
    });
    f.git.refs.set(`refs/cow/unpushed/${f.session}`, CLEAN);
    f.git.refs.set(`refs/cow/reset/${f.session}`, BASE);
    expect(f.engine.board.listUnpushed(f.issueId)).toEqual([]);
    await f.finalizer.recover();
    expect(f.git.pushes).toEqual([]);
    expect(f.engine.board.getSession(f.session)?.headSha).toBeNull();
    expect(f.engine.board.getFinish(f.session)?.publicationRefusal).toBe("push_outcome_unknown");
    expect(f.engine.board.listUnpushed(f.issueId)).toMatchObject([
      { ref: `refs/cow/unpushed/${f.session}`, sha: CLEAN },
    ]);
  });

  it("records a missing trusted candidate and keeps the lease without any push after restart", async () => {
    const f = await fixture();
    f.engine.board.beginFinish(f.session, "done");
    f.engine.board.updateFinish(f.session, {
      proposal: { base: BASE, expected: null, candidate: CLEAN, checkedFiles: ["src/file.ts"] },
    });
    f.git.refs.set(`refs/cow/reset/${f.session}`, BASE);
    await f.finalizer.recover();
    expect(f.git.pushes).toEqual([]);
    expect(f.engine.board.getFinish(f.session)?.publicationRefusal).toBe("checkpoint_missing");
    expect(f.engine.board.getSession(f.session)?.finalizedAt).toBeNull();
  });

  it("reconciles a known remote update across the push-to-record gap", async () => {
    const f = await fixture();
    f.engine.board.beginFinish(f.session, "done");
    f.engine.board.updateFinish(f.session, {
      proposal: { base: BASE, expected: null, candidate: CLEAN },
    });
    f.repo.branches.set(`${REPO}:${BRANCH}`, CLEAN);
    await f.finalizer.recover();
    expect(f.git.pushes).toEqual([]);
    expect(f.engine.log.list({ types: ["session.finalized"] })[0]?.line.payload).toMatchObject({
      headSha: CLEAN,
      filesChanged: ["src/file.ts"],
    });
  });
});

describe("repository tools", () => {
  async function publicationFixture() {
    const f = await fixture();
    f.repo.branches.set(`${REPO}:${BRANCH}`, CLEAN);
    return f;
  }
  async function pairedPublicationFixture() {
    const f = setup();
    databases.push(f.engine);
    const { call } = await openThread(f);
    const meta = { actor: call.agent, trust: "relay" as const, threadId: call.threadId };
    const row = f.engine.board.createIssue(
      { projectId: f.projectId, threadId: call.threadId, title: "Publication fixture" },
      meta,
    );
    f.engine.board.updateIssue(row.id, { branch: BRANCH }, meta);
    f.repo.branches.set(`${REPO}:${BRANCH}`, CLEAN);
    return { ...f, call, issueId: row.id };
  }
  it("denies a head not currently paired to an issue in the calling thread", async () => {
    const f = await publicationFixture();
    const other = await openThread(f, "Prepare another issue.");
    const foreign = await ok(f, other.call, "issue_save", { title: "Other issue" });
    f.engine.board.updateIssue(
      String(foreign.id),
      { branch: "cow/other-issue" },
      {
        actor: other.call.agent,
        trust: "relay",
        threadId: other.call.threadId,
      },
    );
    const read = vi.spyOn(f.repo, "branchHead");
    const find = f.engine.board.issueOfBranch.bind(f.engine.board);
    const old = f.engine.board.getIssue(f.issueId);
    const historical = vi
      .spyOn(f.engine.board, "issueOfBranch")
      .mockImplementation((branch) => (branch === "cow/historical" ? old : find(branch)));
    try {
      for (const head of ["cow/other-issue", "cow/unpaired", "cow/historical"]) {
        expect(
          await fails(f, f.call, "pr_open", {
            repo: REPO,
            head,
            base: "main",
            title: "Publish",
            body: "Fixture.",
          }),
        ).toMatchObject({ code: "forbidden" });
      }
      expect(f.repo.opened).toEqual([]);
      expect(read).not.toHaveBeenCalled();
    } finally {
      read.mockRestore();
      historical.mockRestore();
    }
  });

  it("replays or rejects an actor-scoped legacy receipt after digest migration, without another create", async () => {
    const f = await publicationFixture();
    const payload = { repo: REPO, head: BRANCH, base: "main", title: "Publish", body: "Fixture." };
    const original = await ok(f, f.call, "pr_open", payload);
    expect(original).toMatchObject({ draft: true });
    const oldReceipt = { number: original.number, url: original.url, headSha: original.headSha };
    const status = await f.repo.pullRequestIdentity(REPO, Number(original.number));
    const read = vi
      .spyOn(f.repo, "pullRequestIdentity")
      .mockResolvedValue({ ...status, state: "closed" });
    const db = f.engine.database.sqlite;
    const legacy = db.prepare(
      "INSERT INTO idempotency(actor_id, tool, key, input_hash, result, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    );
    const hash = createHash("sha256").update(canonicalJson(payload)).digest("hex");
    legacy.run(
      f.call.agent.id,
      "pr_open",
      "fixture-legacy",
      hash,
      JSON.stringify({ data: oldReceipt }),
      "2000-01-01T00:00:00Z",
    );
    legacy.run(f.call.agent.id, "pr_open", "fixture-ambiguous", hash, "{}", "2000-01-01T00:00:00Z");
    db.transaction(() => migrateAuditReceipts(db))();
    expect(
      db.prepare("SELECT count(*) FROM idempotency WHERE key = 'fixture-legacy'").pluck().get(),
    ).toBe(0);
    expect(
      await ok(f, f.call, "pr_open", { ...payload, idempotencyKey: "fixture-legacy" }),
    ).toEqual(oldReceipt);
    expect(
      await fails(f, f.call, "pr_open", { ...payload, idempotencyKey: "fixture-ambiguous" }),
    ).toMatchObject({ code: "conflict" });
    expect(read).not.toHaveBeenCalled();
    expect(f.repo.opened).toHaveLength(1);
  });

  it("keeps a concurrently reconciled PR receipt when the original gets a no-effect reply", async () => {
    const f = await publicationFixture();
    const input = {
      repo: REPO,
      head: BRANCH,
      base: "main",
      title: "Publish",
      body: "Fixture.",
      idempotencyKey: "fixture-concurrent",
    };
    const openedSignal = deferred<void>();
    const unblock = deferred<void>();
    const open = f.repo.openPullRequest.bind(f.repo);
    let found: Awaited<ReturnType<typeof open>> | null = null;
    const create = vi.spyOn(f.repo, "openPullRequest").mockImplementationOnce(async (request) => {
      found = await open(request);
      openedSignal.resolve();
      await unblock.promise;
      throw new PullOpenNoEffectError("upstream", "Fixture no-effect reply.", true);
    });
    Object.assign(f.repo, { findOpenPullRequest: async () => found });
    const invoke = () =>
      openPublicationPull({
        board: f.engine.board,
        log: f.engine.log,
        host: f.repo,
        input,
        projectId: f.projectId,
        issueId: f.issueId,
        call: { ...f.call, callEventId: f.engine.ids.next("evt") },
      });
    const original = invoke();
    const rejected = expect(original).rejects.toMatchObject({ error: { code: "upstream" } });
    await openedSignal.promise;
    const replay = await invoke();
    unblock.resolve();
    await rejected;
    expect(await invoke()).toEqual(replay);
    expect(create).toHaveBeenCalledTimes(1);
  });

  it("refuses other repos and never retries an uncertain PR creation by changing the retry key", async () => {
    const f = await publicationFixture();
    const input = {
      repo: REPO,
      head: BRANCH,
      base: "main",
      title: "Ship the fix",
      body: "Ready.",
      idempotencyKey: "first",
    };
    const create = vi
      .spyOn(f.repo, "openPullRequest")
      .mockRejectedValue(new Error("lost response"));
    expect(
      await fails(f, f.call, "pr_open", { ...input, repo: "elsewhere/project" }),
    ).toMatchObject({ code: "forbidden" });
    expect(await fails(f, f.call, "pr_open", input)).toMatchObject({ code: "upstream" });
    expect(await fails(f, f.call, "pr_open", { ...input, idempotencyKey: "other" })).toMatchObject({
      code: "conflict",
    });
    expect(create).toHaveBeenCalledTimes(1);
  });

  it("replays the stored pull across retry keys, rolls only closed pulls, and keeps merged pulls", async () => {
    const f = await publicationFixture();
    const input = {
      repo: REPO,
      head: BRANCH,
      base: "main",
      title: "Publish",
      body: "Fixture.",
      idempotencyKey: "same",
    };
    const first = await ok(f, f.call, "pr_open", input);
    expect(await ok(f, f.call, "pr_open", { ...input, idempotencyKey: "other" })).toEqual(first);
    expect(await fails(f, f.call, "pr_open", { ...input, body: "Different." })).toMatchObject({
      code: "conflict",
    });
    const status = await f.repo.pullRequestIdentity(REPO, Number(first.number));
    const stub = vi
      .spyOn(f.repo, "pullRequestIdentity")
      .mockResolvedValueOnce({ ...status, state: "closed" });
    expect(await ok(f, f.call, "pr_open", input)).toEqual(first);
    expect(stub).not.toHaveBeenCalled();
    const nextInput = { ...input, idempotencyKey: "new-generation" };
    const next = await ok(f, f.call, "pr_open", nextInput);
    expect(next).toMatchObject({ number: 2 });
    expect(f.engine.log.list({ types: ["issue.pull_closed"] })[0]?.line.payload).toMatchObject({
      issueId: f.issueId,
      number: 1,
    });
    stub.mockResolvedValueOnce({ ...status, number: 2, state: "merged" });
    expect(await ok(f, f.call, "pr_open", nextInput)).toEqual(next);
    expect(await ok(f, f.call, "pr_open", input)).toEqual(first);
    expect(await ok(f, f.call, "pr_open", { ...input, idempotencyKey: "other" })).toEqual(first);
    expect(f.repo.opened).toHaveLength(2);
  });

  it("allows a new key to replace closed metadata but preserves open and old-key fences", async () => {
    const f = await publicationFixture();
    const input = {
      repo: REPO,
      head: BRANCH,
      base: "main",
      title: "First",
      body: "Initial.",
      idempotencyKey: "first",
    };
    const first = await ok(f, f.call, "pr_open", input);
    const revision = { ...input, title: "Second", body: "Updated.", idempotencyKey: "second" };
    const identity = await f.repo.pullRequestIdentity(REPO, Number(first.number));
    const fullStatus = vi
      .spyOn(f.repo, "pullRequestStatus")
      .mockRejectedValue(new Error("Checks unavailable"));
    const lookup = vi.spyOn(f.repo, "pullRequestIdentity");
    expect(await fails(f, f.call, "pr_open", revision)).toMatchObject({ code: "conflict" });
    expect(
      await fails(f, f.call, "pr_open", { ...revision, idempotencyKey: "first" }),
    ).toMatchObject({ code: "conflict" });
    lookup.mockResolvedValueOnce({ ...identity, state: "closed" });
    const second = await ok(f, f.call, "pr_open", revision);
    expect(second).toMatchObject({ number: 2 });
    expect(await ok(f, f.call, "pr_open", revision)).toEqual(second);
    expect(await fails(f, f.call, "pr_open", { ...revision, body: "Different." })).toMatchObject({
      code: "conflict",
    });
    expect(await ok(f, f.call, "pr_open", input)).toEqual(first);
    expect(fullStatus).not.toHaveBeenCalled();
    expect(f.repo.opened).toHaveLength(2);
  });

  it.each([
    { repo: "acme/replacement", baseBranch: "main" },
    { repo: REPO, baseBranch: "replacement" },
  ])("rejects a PR reservation if the project changes during the head read", async (next) => {
    const f = await pairedPublicationFixture();
    const { call } = f;
    const started = deferred<void>();
    const complete = deferred<string>();
    const read = vi.spyOn(f.repo, "branchHead").mockImplementationOnce(() => {
      started.resolve();
      return complete.promise;
    });
    const input = {
      repo: REPO,
      head: BRANCH,
      base: "main",
      title: "Publish",
      body: "Fixture.",
      idempotencyKey: "retry",
    };
    const request = fails(f, call, "pr_open", input);
    await started.promise;
    f.engine.board.setProjectRepository(f.projectId, next);
    complete.resolve(CLEAN);
    expect(await request).toMatchObject({ code: "forbidden" });
    expect(f.repo.opened).toEqual([]);

    f.engine.board.setProjectRepository(f.projectId, { repo: REPO, baseBranch: "main" });
    read.mockResolvedValue(CLEAN);
    expect(await ok(f, call, "pr_open", { ...input, body: "Corrected." })).toMatchObject({
      number: 1,
    });
  });

  it("rechecks issue and thread ownership before reserving a publication", async () => {
    const f = await publicationFixture();
    const issue = f.engine.board.getIssue(f.issueId);
    if (!issue) throw new Error("Fixture issue missing.");
    vi.spyOn(f.repo, "branchHead").mockImplementationOnce(async () => {
      vi.spyOn(f.engine.board, "issueOfBranch").mockReturnValue({
        ...issue,
        id: f.engine.ids.next("iss"),
        threadId: null,
      });
      return CLEAN;
    });
    expect(
      await fails(f, f.call, "pr_open", {
        repo: REPO,
        head: BRANCH,
        base: "main",
        title: "Publish",
        body: "Fixture.",
      }),
    ).toMatchObject({ code: "forbidden" });
    expect(f.repo.opened).toEqual([]);
  });

  it("settles a directly created PR at a moved head without preventing later replacements", async () => {
    const f = await pairedPublicationFixture();
    const { call } = f;
    const input = {
      repo: REPO,
      head: BRANCH,
      base: "main",
      title: "Publish",
      body: "Fixture.",
      idempotencyKey: "first",
    };
    const open = f.repo.openPullRequest.bind(f.repo);
    vi.spyOn(f.repo, "openPullRequest").mockImplementationOnce(async (payload) => {
      f.repo.branches.set(`${REPO}:${BRANCH}`, OTHER);
      return open(payload);
    });
    const first = await ok(f, call, "pr_open", input);
    expect(first).toMatchObject({ number: 1, headSha: OTHER });
    expect(await ok(f, call, "pr_open", input)).toEqual(first);
    expect(f.engine.log.list({ types: ["issue.pull_open_unknown"] })).toEqual([]);
    expect(
      f.engine.log
        .list({ types: ["issue.pull_open_head_changed"] })
        .map(({ line }) => line.payload),
    ).toEqual([expect.objectContaining({ number: 1, expectedHead: CLEAN, actualHead: OTHER })]);
    // Safely settled external effects must not fence future connection edits.
    f.engine.board.setProjectRepository(f.projectId, { repo: REPO, baseBranch: "alternate" });
    f.engine.board.setProjectRepository(f.projectId, { repo: REPO, baseBranch: "main" });

    const status = await f.repo.pullRequestIdentity(REPO, 1);
    vi.spyOn(f.repo, "pullRequestIdentity").mockResolvedValueOnce({ ...status, state: "closed" });
    f.repo.branches.set(`${REPO}:${BRANCH}`, CLEAN);
    expect(
      await ok(f, call, "pr_open", { ...input, body: "Updated.", idempotencyKey: "second" }),
    ).toMatchObject({ number: 2, headSha: CLEAN });
    expect(f.repo.opened).toHaveLength(2);
    expect(f.repo.merged).toEqual([]);
  });

  it("does not adopt the same PR metadata at a different SHA after a lost response", async () => {
    const f = await publicationFixture();
    const input = { repo: REPO, head: BRANCH, base: "main", title: "Publish", body: "Fixture." };
    const open = f.repo.openPullRequest.bind(f.repo);
    const create = vi.spyOn(f.repo, "openPullRequest").mockImplementationOnce(async (payload) => {
      f.repo.branches.set(`${REPO}:${BRANCH}`, OTHER);
      const other = await open(payload);
      Object.assign(f.repo, { findOpenPullRequest: vi.fn(async () => other) });
      throw new Error("Fixture response lost.");
    });
    expect(await fails(f, f.call, "pr_open", input)).toMatchObject({ code: "upstream" });
    expect(await fails(f, f.call, "pr_open", input)).toMatchObject({ code: "conflict" });
    expect(create).toHaveBeenCalledOnce();
    expect(f.engine.log.list({ types: ["issue.pull_open_reconciled"] })).toHaveLength(0);
  });

  it("adopts precisely a matching open pull after its create response is lost", async () => {
    const f = await publicationFixture();
    const input = {
      repo: REPO,
      head: BRANCH,
      base: "main",
      title: "Publish",
      body: "Fixture.",
      idempotencyKey: "same",
    };
    const original = f.repo.openPullRequest.bind(f.repo);
    let opened: Awaited<ReturnType<FakeRepo["openPullRequest"]>> | undefined;
    vi.spyOn(f.repo, "openPullRequest").mockImplementationOnce(async (payload) => {
      opened = await original(payload);
      throw new Error("Fixture response lost.");
    });
    const find = vi.fn(async () => opened ?? null);
    Object.assign(f.repo, { findOpenPullRequest: find });
    const result = await ok(f, f.call, "pr_open", input);
    expect(result).toMatchObject({
      number: 1,
      draft: true,
      note: "Opened as a draft. Verified-head promotion is not available.",
    });
    expect(find).toHaveBeenCalledWith({
      repo: REPO,
      head: BRANCH,
      base: "main",
      title: "Publish",
      body: "Fixture.",
      draft: true,
    });
    expect(await ok(f, f.call, "pr_open", input)).toEqual(result);
    expect(f.repo.opened).toHaveLength(1);
    expect(f.engine.log.list({ types: ["issue.pull_open_reconciled"] })).toHaveLength(1);
  });

  it("declines a host that does not support drafts before requesting repository effects", async () => {
    const f = await publicationFixture();
    Object.defineProperty(f.repo, "supportsDraftPullRequests", { value: undefined });
    const create = vi.spyOn(f.repo, "openPullRequest");
    const read = vi.spyOn(f.repo, "branchHead");
    const input = { repo: REPO, head: BRANCH, base: "main", title: "Publish", body: "Fixture." };
    expect(await fails(f, f.call, "pr_open", input)).toMatchObject({
      code: "forbidden",
      message: "This repository host cannot open draft pull requests.",
    });
    expect(read).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
  });

  it("settles a pending pre-upgrade ordinary PR and shows its origin on replay and the card", async () => {
    const f = await pairedPublicationFixture();
    const input = { repo: REPO, head: BRANCH, base: "main", title: "Publish", body: "Fixture." };
    const ordinary = { ...(await f.repo.openPullRequest(input)), draft: false };
    const create = vi.spyOn(f.repo, "openPullRequest");
    const find = vi.fn(async () => ordinary);
    Object.assign(f.repo, { findOpenPullRequest: find });
    const key = effectKey("pull-open", f.projectId, REPO, BRANCH, "main");
    const inputHash = createHash("sha256")
      .update(canonicalJson({ title: input.title, body: input.body }))
      .digest("hex");
    f.engine.board.claimExternal(key, inputHash, {
      projectId: f.projectId,
      repo: REPO,
      baseBranch: "main",
      attempt: f.engine.ids.next("evt"),
      expectedHead: CLEAN,
    });

    const keyed = { ...input, idempotencyKey: "legacy-open" };
    const result = await ok(f, f.call, "pr_open", keyed);
    const publicResult = {
      ...ordinary,
      legacyNonDraft: true,
      note: "Non-draft PR (pre-upgrade request).",
    };
    expect(result).toEqual(publicResult);
    expect(f.engine.board.getExternal(key)?.result).toEqual({ ...ordinary, legacyNonDraft: true });
    expect(await ok(f, f.call, "pr_open", keyed)).toEqual(publicResult);
    expect(find).toHaveBeenCalledExactlyOnceWith(input);
    expect(create).not.toHaveBeenCalled();

    const api = createApi(f.engine, { tokens: [{ token: "api-fixture", personId: f.ownerId }] });
    await ok(f, f.call, "pr_link_issue", {
      repo: REPO,
      pr: ordinary.number,
      relation: "closes",
      issueId: f.issueId,
    });
    const response = await api.request(`/api/issues/${f.issueId}/links`, {
      headers: { authorization: "Bearer api-fixture" },
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      links: [{ url: ordinary.url, legacyNonDraft: true }],
    });
  });

  it("does not accept an ordinary pull as a new draft claim or attempt creation again", async () => {
    const f = await publicationFixture();
    const input = { repo: REPO, head: BRANCH, base: "main", title: "Publish", body: "Fixture." };
    const existing = { ...(await f.repo.openPullRequest(input)), draft: false };
    const create = vi.spyOn(f.repo, "openPullRequest").mockResolvedValue(existing);
    Object.assign(f.repo, { findOpenPullRequest: vi.fn(async () => existing) });
    expect(await fails(f, f.call, "pr_open", input)).toMatchObject({ code: "conflict" });
    expect(await fails(f, f.call, "pr_open", input)).toMatchObject({ code: "conflict" });
    expect(create).toHaveBeenCalledExactlyOnceWith({ ...input, draft: true });
    const key = effectKey("pull-open", f.projectId, REPO, BRANCH, "main");
    expect(f.engine.board.getExternal(key)?.result).toBeNull();
    expect(f.engine.log.list({ types: ["issue.pull_open_reconciled"] })).toHaveLength(0);
  });

  it("keeps an uncertain promoted PR fenced until its owner restores the original draft", async () => {
    const f = await pairedPublicationFixture();
    const input = {
      repo: REPO,
      head: BRANCH,
      base: "main",
      title: "Publish",
      body: "Fixture.",
      idempotencyKey: "draft-recovery",
    };
    const open = f.repo.openPullRequest.bind(f.repo);
    let saved: Awaited<ReturnType<typeof open>> | undefined;
    let lookupState: "hidden" | "ready" | "draft" = "hidden";
    const create = vi.spyOn(f.repo, "openPullRequest").mockImplementationOnce(async (request) => {
      saved = await open(request);
      throw new Error("Fixture response lost.");
    });
    const find = vi.fn(async () => {
      if (saved === undefined || lookupState === "hidden") return null;
      const { draft: _draft, ...ordinary } = saved;
      return lookupState === "ready" ? ordinary : saved;
    });
    Object.assign(f.repo, { findOpenPullRequest: find });
    expect(await fails(f, f.call, "pr_open", input)).toMatchObject({ code: "upstream" });

    // The rollback runbook's read-only query must find this pending draft claim.
    const pending = () =>
      f.engine.database.sqlite
        .prepare(
          "SELECT project_id, attempt, expected_head FROM external_effect WHERE key LIKE 'pull-open:%' AND result IS NULL;",
        )
        .all();
    expect(pending()).toEqual([
      expect.objectContaining({ project_id: f.projectId, expected_head: saved?.headSha }),
    ]);
    lookupState = "ready";
    expect(await fails(f, f.call, "pr_open", input)).toMatchObject({
      code: "conflict",
      message: expect.stringContaining("restore it to Draft"),
    });
    expect(() =>
      f.engine.board.setProjectRepository(f.projectId, { repo: REPO, baseBranch: "alternate" }),
    ).toThrow(/Recover an unconfirmed PR opening/u);

    // The owner verified the original PR on the host and restored it to Draft.
    lookupState = "draft";
    expect(await ok(f, f.call, "pr_open", input)).toMatchObject({
      number: saved?.number,
      draft: true,
    });
    expect(create).toHaveBeenCalledTimes(1);
    expect(pending()).toEqual([]);
    expect(f.engine.log.list({ types: ["issue.pull_open_reconciled"] })).toHaveLength(1);
    expect(() =>
      f.engine.board.setProjectRepository(f.projectId, { repo: REPO, baseBranch: "alternate" }),
    ).not.toThrow();
  });

  it("does not adopt a lookup whose scoped status disagrees or resend the mutation", async () => {
    const f = await publicationFixture();
    const input = { repo: REPO, head: BRANCH, base: "main", title: "Publish", body: "Fixture." };
    const create = vi.spyOn(f.repo, "openPullRequest").mockRejectedValue(new Error("lost"));
    Object.assign(f.repo, {
      findOpenPullRequest: vi.fn(async () => ({
        number: 9,
        url: "https://example.test/other/project/pull/9",
        headSha: CLEAN,
      })),
    });
    vi.spyOn(f.repo, "pullRequestIdentity").mockResolvedValue({
      ...fakePullStatus("other/project", 9, {}),
      headRef: BRANCH,
      headSha: CLEAN,
    });
    expect(await fails(f, f.call, "pr_open", input)).toMatchObject({ code: "upstream" });
    expect(await fails(f, f.call, "pr_open", input)).toMatchObject({ code: "conflict" });
    expect(create).toHaveBeenCalledOnce();
    expect(f.engine.log.list({ types: ["issue.pull_open_reconciled"] })).toHaveLength(0);
  });

  it("records one content-free boundary audit for a remote verification", async () => {
    const f = await publicationFixture();
    const prior = f.engine.log.list({ types: ["policy.boundary_checked"] }).length;
    const read = vi.spyOn(f.repo, "compareBranches");
    const result = await ok(f, f.call, "repo_branch_verify", {
      repo: REPO,
      branch: BRANCH,
      base: "main",
      allowedPaths: ["**"],
    });
    expect(result).toMatchObject({ verified: true });
    expect(read).toHaveBeenCalledOnce();
    const { log } = f.engine;
    const events = log.list({ types: ["policy.boundary_checked"] }).slice(prior);
    expect(events).toHaveLength(1);
    const line = events[0]?.line;
    expect(line).toMatchObject({
      project: f.projectId,
      thread: f.call.threadId,
      causedBy: log.list({ types: ["tool.call"] }).at(-1)?.line.id,
    });
    expect(line?.payload).toEqual({ kind: "branch_name", ok: true, nameCoverage: "list" });
    expect(JSON.stringify(line)).not.toContain(REPO);
    expect(JSON.stringify(line)).not.toContain(BRANCH);
  });

  it("retains the host failure and records one boundary audit without the host response", async () => {
    const f = await publicationFixture();
    const prior = f.engine.log.list({ types: ["policy.boundary_checked"] }).length;
    const hostError = { code: "upstream", message: "Synthetic host failure.", retryable: true };
    const read = vi.spyOn(f.repo, "compareBranches").mockRejectedValue({
      error: hostError,
      rawResponse: LEAK,
    });
    expect(
      await fails(f, f.call, "repo_branch_verify", {
        repo: REPO,
        branch: BRANCH,
        base: "main",
        allowedPaths: ["**"],
      }),
    ).toEqual(hostError);
    expect(read).toHaveBeenCalledOnce();
    const events = f.engine.log.list({ types: ["policy.boundary_checked"] }).slice(prior);
    expect(events.map(({ line }) => line.payload)).toEqual([
      { kind: "branch_name", ok: false, nameCoverage: "list" },
    ]);
    expect(JSON.stringify(events)).not.toContain(LEAK);
    expect(JSON.stringify(events)).not.toContain(hostError.message);
  });

  it("preserves the host error when recording a failed verification audit also fails", async () => {
    const f = await publicationFixture();
    const { log } = f.engine;
    const prior = log.list({ types: ["policy.boundary_checked"] }).length;
    const hostError = { code: "upstream", message: "Synthetic host failure.", retryable: true };
    const compare = vi.spyOn(f.repo, "compareBranches").mockRejectedValue({
      error: hostError,
      rawResponse: LEAK,
    });
    const append = log.append.bind(log);
    const write = vi.spyOn(log, "append").mockImplementation((entry) => {
      if (entry.type === "policy.boundary_checked") throw new Error(LEAK);
      return append(entry);
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(
        await fails(f, f.call, "repo_branch_verify", {
          repo: REPO,
          branch: BRANCH,
          base: "main",
          allowedPaths: ["**"],
        }),
      ).toEqual(hostError);
      expect(compare).toHaveBeenCalledOnce();
      expect(
        write.mock.calls.filter(([entry]) => entry.type === "policy.boundary_checked"),
      ).toHaveLength(1);
      expect(log.list({ types: ["policy.boundary_checked"] })).toHaveLength(prior);
      expect(warn).toHaveBeenCalledExactlyOnceWith(
        "Could not record the boundary audit after repository branch verification failed.",
      );
    } finally {
      warn.mockRestore();
      write.mockRestore();
    }
  });

  it("does not audit remote verification inputs rejected before the host read", async () => {
    const f = await publicationFixture();
    const prior = f.engine.log.list({ types: ["policy.boundary_checked"] }).length;
    const read = vi.spyOn(f.repo, "compareBranches");
    for (const change of [
      { repo: "other/repo" },
      { branch: "cow/unpaired" },
      { base: "wrong-base" },
    ]) {
      expect(
        await fails(f, f.call, "repo_branch_verify", {
          repo: REPO,
          branch: BRANCH,
          base: "main",
          allowedPaths: ["**"],
          ...change,
        }),
      ).toMatchObject({ code: "forbidden" });
    }
    expect(read).not.toHaveBeenCalled();
    expect(f.engine.log.list({ types: ["policy.boundary_checked"] })).toHaveLength(prior);
  });

  it("checks both sides of a rename and uses board scope rather than only model-requested scope", async () => {
    const f = await publicationFixture();
    vi.spyOn(f.repo, "compareBranches").mockResolvedValue({
      baseSha: BASE,
      headSha: CLEAN,
      mergeBaseSha: BASE,
      aheadBy: 1,
      behindBy: 0,
      files: [{ status: "renamed", path: "src/file.ts", previousPath: "private/file.ts" }],
      commits: [{ sha: CLEAN, message: "Implement requested change." }],
      commitsTruncated: false,
      filesTruncated: false,
    });
    const result = await ok(f, f.call, "repo_branch_verify", {
      repo: REPO,
      branch: BRANCH,
      base: "main",
      allowedPaths: ["**"],
    });
    expect(result).toMatchObject({
      verified: false,
      outsidePaths: ["private/file.ts"],
      headSha: CLEAN,
    });
  });

  it("reports branch and commit name coverage consistent with the outbound policy audit", async () => {
    const f = await publicationFixture();
    const entries = [
      { kind: "branch_name", text: BRANCH },
      { kind: "commit_message", text: "Implement requested change." },
      { kind: "commit_message", text: "Implement for Jane Roe." },
    ] as const;
    vi.spyOn(f.repo, "compareBranches").mockResolvedValue({
      baseSha: BASE,
      headSha: CLEAN,
      mergeBaseSha: BASE,
      aheadBy: 2,
      behindBy: 0,
      files: [{ status: "modified", path: "src/file.ts" }],
      commits: [
        { sha: OTHER, message: entries[1].text },
        { sha: CLEAN, message: entries[2].text },
      ],
      commitsTruncated: false,
      filesTruncated: false,
    });
    const result = await ok(f, f.call, "repo_branch_verify", {
      repo: REPO,
      branch: BRANCH,
      base: "main",
      allowedPaths: ["src/**"],
    });
    expect(result).toMatchObject({
      verified: false,
      outsidePaths: [],
      boundary: {
        ok: false,
        checks: [
          { nameCoverage: "list", ok: true, nameCheck: "listed", findings: [] },
          { nameCoverage: "list", ok: true, nameCheck: "listed", findings: [] },
          {
            nameCoverage: "list",
            ok: false,
            nameCheck: "listed",
            findings: [{ category: "person_name", line: 1 }],
          },
        ],
      },
    });

    const { board, log } = f.engine;
    const project = board.getProject(f.projectId);
    if (project === undefined) throw new Error("Missing fixture project.");
    const prior = log.list({ types: ["policy.boundary_checked"] }).length;
    for (const [index, { kind, text }] of entries.entries()) {
      const outbound = () => checkOutbound(board, log, project, text, kind, boardMeta(f));
      if (index === 2) expect(outbound).toThrow(ToolFailure);
      else expect(outbound).not.toThrow();
    }
    expect(
      log
        .list({ types: ["policy.boundary_checked"] })
        .slice(prior)
        .map(({ line }) => line.payload),
    ).toEqual([
      { kind: "branch_name", ok: true, nameCoverage: "list" },
      { kind: "commit_message", ok: true, nameCoverage: "list" },
      { kind: "commit_message", ok: false, nameCoverage: "list" },
    ]);
  });

  it("links a PR inside the board and handles a later merge", async () => {
    const f = await publicationFixture();
    const result = await ok(f, f.call, "pr_open", {
      repo: REPO,
      head: BRANCH,
      base: "main",
      title: "Ready to review",
      body: "Checked.",
    });
    const link = await ok(f, f.call, "pr_link_issue", {
      repo: REPO,
      pr: result.number,
      relation: "closes",
      issueId: f.issueId,
    });
    expect(link).toMatchObject({ state: "open", issueId: f.issueId });
    expect(f.engine.board.getIssue(f.issueId)?.statusId).toBe("in_review");
    const original = await f.repo.pullRequestStatus(REPO, Number(result.number));
    vi.spyOn(f.repo, "pullRequestStatus").mockResolvedValue({ ...original, state: "merged" });
    expect(f.engine.board.listLinks(f.issueId)).toEqual([
      expect.objectContaining({
        kind: "pull_request",
        relation: "closes",
        externalState: expect.objectContaining({ repo: REPO, pr: result.number }),
      }),
    ]);
    expect(await ok(f, f.call, "pr_status", { repo: REPO, pr: result.number })).toMatchObject({
      state: "merged",
      botFindings: [],
    });
    expect(f.engine.board.getIssue(f.issueId)?.statusId).toBe("done");
  });

  it("accepts a corrected PR request after a typed refusal with no open effect", async () => {
    const f = await publicationFixture();
    const open = vi
      .spyOn(f.repo, "openPullRequest")
      .mockRejectedValueOnce(
        new PullOpenNoEffectError("not_found", "Fixture head branch is absent.", true),
      );
    const input = {
      repo: REPO,
      head: BRANCH,
      base: "main",
      title: "Fixture",
      body: "First attempt.",
    };
    expect(await fails(f, f.call, "pr_open", input)).toMatchObject({
      code: "not_found",
      retryable: true,
    });
    expect(
      await ok(f, f.call, "pr_open", { ...input, body: "Now the fixture branch exists." }),
    ).toMatchObject({ number: 1 });
    expect(open).toHaveBeenCalledTimes(2);
    expect(f.repo.opened).toHaveLength(1);
  });

  it("moves PR-linked issues through their own team's Review and Done statuses", async () => {
    const f = await publicationFixture();
    const team = f.engine.board.createTeam({
      projectId: f.projectId,
      key: "QA",
      name: "Fixture QA",
    });
    f.engine.board.updateIssue(f.issueId, { teamId: team.id }, boardMeta(f));
    const review = f.engine.board.statusOfType(f.projectId, "review", team.id);
    const completed = f.engine.board.statusOfType(f.projectId, "completed", team.id);
    expect(review?.id).not.toBe(f.engine.board.statusOfType(f.projectId, "review")?.id);
    const opened = await ok(f, f.call, "pr_open", {
      repo: REPO,
      head: BRANCH,
      base: "main",
      title: "Fixture",
      body: "Fixture",
    });
    const input = { repo: REPO, pr: opened.number, issueId: f.issueId, relation: "closes" };
    await ok(f, f.call, "pr_link_issue", input);
    expect(f.engine.board.getIssue(f.issueId)?.statusId).toBe(review?.id);
    const original = await f.repo.pullRequestStatus(REPO, Number(opened.number));
    vi.spyOn(f.repo, "pullRequestStatus").mockResolvedValueOnce({ ...original, state: "merged" });
    await ok(f, f.call, "pr_status", { repo: REPO, pr: opened.number });
    expect(f.engine.board.getIssue(f.issueId)?.statusId).toBe(completed?.id);
  });

  it("preserves a human's nonterminal status change while an open PR is being verified", async () => {
    const f = await publicationFixture();
    const opened = await ok(f, f.call, "pr_open", {
      repo: REPO,
      head: BRANCH,
      base: "main",
      title: "Fixture",
      body: "Fixture",
    });
    const pr = Number(opened.number);
    const original = await f.repo.pullRequestStatus(REPO, pr);
    const { board } = f.engine;
    board.updateIssue(f.issueId, { statusId: "in_progress" }, boardMeta(f));
    const status = vi.spyOn(f.repo, "pullRequestStatus").mockImplementationOnce(async () => {
      board.updateIssue(f.issueId, { statusId: "todo" }, boardMeta(f));
      return original;
    });
    const input = { repo: REPO, pr, issueId: f.issueId, relation: "closes" };
    await ok(f, f.call, "pr_link_issue", input);
    expect(board.getIssue(f.issueId)?.statusId).toBe("todo");
    await ok(f, f.call, "pr_link_issue", input);
    await ok(f, f.call, "pr_status", { repo: REPO, pr });
    expect(board.getIssue(f.issueId)?.statusId).toBe("todo");
    status.mockResolvedValueOnce({ ...original, state: "merged" });
    await ok(f, f.call, "pr_status", { repo: REPO, pr });
    expect(board.pullLink(f.issueId, REPO, pr)?.state).toBe("merged");
    expect(board.getIssue(f.issueId)?.statusId).toBe("todo");
  });

  it("does not confuse a restored manual Review status with the original automatic revision", async () => {
    const f = await publicationFixture();
    const opened = await ok(f, f.call, "pr_open", {
      repo: REPO,
      head: BRANCH,
      base: "main",
      title: "Fixture",
      body: "Fixture",
    });
    const pr = Number(opened.number);
    const { board } = f.engine;
    const input = { repo: REPO, pr, issueId: f.issueId, relation: "closes" };
    await ok(f, f.call, "pr_link_issue", input);
    expect(board.getIssue(f.issueId)?.statusId).toBe("in_review");
    board.updateIssue(f.issueId, { statusId: "todo" }, boardMeta(f));
    board.updateIssue(f.issueId, { statusId: "in_review" }, boardMeta(f));
    const original = await f.repo.pullRequestStatus(REPO, pr);
    vi.spyOn(f.repo, "pullRequestStatus").mockResolvedValue({ ...original, state: "merged" });
    await ok(f, f.call, "pr_status", { repo: REPO, pr });
    await ok(f, f.call, "pr_status", { repo: REPO, pr });
    expect(board.pullLink(f.issueId, REPO, pr)?.state).toBe("merged");
    expect(board.getIssue(f.issueId)?.statusId).toBe("in_review");
  });

  it("does not move the status for an older linked PR without an automation status basis", async () => {
    const f = await publicationFixture();
    const opened = await ok(f, f.call, "pr_open", {
      repo: REPO,
      head: BRANCH,
      base: "main",
      title: "Fixture",
      body: "Fixture",
    });
    const pr = Number(opened.number);
    const original = await f.repo.pullRequestStatus(REPO, pr);
    const { board } = f.engine;
    board.linkPull(
      {
        issueId: f.issueId,
        repo: REPO,
        pr,
        url: original.url,
        relation: "closes",
        state: "open",
        headSha: original.headSha,
      },
      { ...boardMeta(f), projectId: f.projectId },
    );
    board.updateIssue(f.issueId, { statusId: "in_review" }, boardMeta(f));
    vi.spyOn(f.repo, "pullRequestStatus").mockResolvedValueOnce({ ...original, state: "merged" });
    await ok(f, f.call, "pr_status", { repo: REPO, pr });
    expect(board.pullLink(f.issueId, REPO, pr)).toMatchObject({
      state: "merged",
      statusBasis: null,
    });
    expect(board.getIssue(f.issueId)?.statusId).toBe("in_review");
  });

  it("treats GitHub repository name case independently of exact branch pairing", async () => {
    const f = await publicationFixture();
    const host = new GitHubRepoHost({ token: "fixture" });
    Object.assign(f.repo, {
      sameRepositoryName: (a: string, b: string) => host.sameRepositoryName(a, b),
    });
    const opened = await ok(f, f.call, "pr_open", {
      repo: REPO,
      head: BRANCH,
      base: "main",
      title: "Fixture",
      body: "Fixture",
    });
    const original = await f.repo.pullRequestStatus(REPO, Number(opened.number));
    const status = vi.spyOn(f.repo, "pullRequestStatus");
    const input = { repo: REPO, pr: opened.number, issueId: f.issueId, relation: "closes" };
    status.mockResolvedValueOnce({ ...original, headRepo: "ACME/App", headRef: "COW/ship" });
    expect(await fails(f, f.call, "pr_link_issue", input)).toMatchObject({ code: "forbidden" });
    status.mockResolvedValueOnce({ ...original, headRepo: "fork/App" });
    expect(await fails(f, f.call, "pr_link_issue", input)).toMatchObject({ code: "forbidden" });
    status.mockResolvedValueOnce({ ...original, headRepo: "ACME/App" });
    expect(await ok(f, f.call, "pr_link_issue", input)).toMatchObject({ relation: "closes" });
  });

  it("only permits a fork with the same branch label to contribute", async () => {
    const f = await publicationFixture();
    const result = await ok(f, f.call, "pr_open", {
      repo: REPO,
      head: BRANCH,
      base: "main",
      title: "Fixture",
      body: "Fixture",
    });
    const provider = await f.repo.pullRequestStatus(REPO, Number(result.number));
    vi.spyOn(f.repo, "pullRequestStatus").mockResolvedValue({
      ...provider,
      headRepo: "fork/app",
      state: "merged",
    });
    const input = { repo: REPO, pr: result.number, issueId: f.issueId };
    expect(await fails(f, f.call, "pr_link_issue", { ...input, relation: "closes" })).toMatchObject(
      {
        code: "forbidden",
      },
    );
    expect(
      await ok(f, f.call, "pr_link_issue", { ...input, relation: "contributes" }),
    ).toMatchObject({
      relation: "contributes",
    });
    expect(f.engine.board.getIssue(f.issueId)?.statusId).not.toBe("done");
  });

  it("reads current issue status after an asynchronous pull request status lookup", async () => {
    const f = await publicationFixture();
    const recorded = await f.repo.openPullRequest({
      repo: REPO,
      head: BRANCH,
      base: "main",
      title: "Fixture",
      body: "Fixture",
    });
    const original = await f.repo.pullRequestStatus(REPO, recorded.number);
    vi.spyOn(f.repo, "pullRequestStatus").mockImplementation(async () => {
      f.engine.board.updateIssue(f.issueId, { statusId: "done" }, boardMeta(f));
      return original;
    });
    expect(
      await ok(f, f.call, "pr_link_issue", {
        repo: REPO,
        pr: recorded.number,
        relation: "closes",
        issueId: f.issueId,
      }),
    ).toMatchObject({ issueId: f.issueId, state: "open" });
    expect(f.engine.board.getIssue(f.issueId)?.statusId).toBe("done");
  });

  it("dispatches an approved message once even after an ambiguous adapter response", async () => {
    const sent = vi.fn(async () => {
      throw new Error("lost message receipt");
    });
    const f = setup({ external: { send: sent } });
    databases.push(f.engine);
    const { call } = await openThread(f);
    const card = await ok(f, call, "decision_request", {
      question: "Send the note?",
      recommended: 0,
      options: [
        { label: "Send", consequence: "Sends the note.", executes: true },
        { label: "Wait", consequence: "Keeps the draft." },
      ],
      action: {
        type: "message.external",
        channel: "mail",
        to: ["team@example.test"],
        body: "The check is complete.",
      },
    });
    const decisionId = String(card.decisionId);
    f.engine.answerDecision(decisionId, f.ownerId, 0);
    await f.engine.idle();
    expect(await fails(f, call, "decision_execute", { decisionId })).toMatchObject({
      code: "upstream",
    });
    expect(await fails(f, call, "decision_execute", { decisionId })).toMatchObject({
      code: "conflict",
    });
    expect(sent).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ actionId: decisionId }));
  });
});

it("closes a pending Worker reservation if the resume lookup does not return", async () => {
  vi.useFakeTimers();
  const s = setup();
  databases.push(s.engine);
  const thread = await openThread(s);
  const result = await ok(s, thread.call, "issue_save", { title: "Resume fixture" });
  const project = s.engine.board.getProject(s.projectId);
  const issue = s.engine.board.getIssue(String(result.id));
  if (!issue || !project) throw new Error("Fixture issue missing.");
  const lookup = deferred<{ resumeFrom: string }>();
  const dispatch = prepareWorkerCall(
    {
      board: s.engine.board,
      log: s.engine.log,
      assignments: s.engine.assignments,
      modelAvailable: () => true,
      ids: s.engine.ids,
      workers: s.workers,
      resumeWorker: () => lookup.promise,
    },
    project,
    issue,
    { role: "worker", directive: "Review fixture." },
    { actor: { kind: "human", id: s.ownerId }, threadId: thread.call.threadId, trust: "principal" },
    "delegate",
    s.workerId,
  );
  const pending = s.engine.board.listSessions(issue.id)[0];
  expect(pending?.state).toBe("pending");
  const outcome = dispatchIssueDelegate(dispatch);
  await vi.advanceTimersByTimeAsync(10_000);
  expect(await outcome).toMatchObject({ status: "failed", error: { code: "timeout" } });
  expect(s.engine.board.getSession(pending?.id ?? "")).toMatchObject({
    state: "error",
    finalizedAt: expect.any(String),
  });
  expect(s.engine.log.list({ types: ["session.start_rejected"] })).toHaveLength(1);
  lookup.resolve({ resumeFrom: BASE });
  await vi.advanceTimersByTimeAsync(0);
  expect(s.workers.started).toHaveLength(0);
});

describe("engine-owned Git", () => {
  // This integration test scans and seeds a real Git bundle using multiple child processes.
  it("scans a real temporary Git bundle and retains only the chosen checked ref", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "cow-finish-test-"));
    scratch.push(directory);
    const repo = path.join(directory, "working");
    const ambient = path.join(directory, "ambient-git-config");
    await writeFile(ambient, "[fixture]\n  outside = ambient\n[commit]\n  gpgSign = true\n");
    vi.stubEnv("GIT_CONFIG_GLOBAL", ambient);
    vi.stubEnv("GIT_CONFIG_SYSTEM", ambient);
    const run = (...args: string[]) => testGit(directory, ...args);
    expect(run("config", "--list")).not.toContain("fixture.outside");
    const inRepo = (...args: string[]) =>
      run("-C", repo, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", ...args);
    run("init", "--quiet", "--template=", "--initial-branch=main", repo);
    await writeFile(path.join(repo, "item"), "base\n");
    inRepo("add", "item");
    inRepo("commit", "-m", "Initial fixture");
    const from = inRepo("rev-parse", "HEAD");
    inRepo("switch", "-c", BRANCH);
    await writeFile(path.join(repo, "item"), "checked fixture\n");
    inRepo("commit", "-am", "Change fixture");
    const checked = inRepo("rev-parse", "HEAD");
    await writeFile(path.join(repo, "large.bin"), Buffer.alloc(4 * 1024 * 1024 + 1, 90));
    inRepo("add", "large.bin");
    inRepo("commit", "-m", "Add large verification fixture");
    const oversized = inRepo("rev-parse", "HEAD");
    const blob = testGitBytes(repo, ["hash-object", "-w", "--stdin"], Buffer.from("fixture"))
      .toString("utf8")
      .trim();
    const currentTree = testGitBytes(repo, ["ls-tree", "-z", "HEAD"]);
    const malformedTreeEntry = Buffer.concat([
      Buffer.from(`100644 blob ${blob}\tname-`),
      Buffer.from([255, 0]),
    ]);
    const tree = testGitBytes(
      repo,
      ["mktree", "-z"],
      Buffer.concat([currentTree, malformedTreeEntry]),
    )
      .toString("utf8")
      .trim();
    const head = inRepo(
      "commit-tree",
      tree,
      "-p",
      oversized,
      "-m",
      "Add filename encoding fixture",
    );
    inRepo("update-ref", `refs/heads/${BRANCH}`, head, oversized);
    const bundle = path.join(directory, "snapshot.bundle");
    inRepo("bundle", "create", bundle, BRANCH);
    const argvFile = path.join(directory, "push-arguments");
    const launcher = path.join(directory, "fixture-git");
    const nodeLauncher = path.join(directory, "fixture node");
    const fixtureScript = path.join(directory, "fixture script.cjs");
    const moveBundleRef = path.join(directory, "move-bundle-ref");
    await symlink(process.execPath, nodeLauncher);
    await writeFile(
      fixtureScript,
      [
        'const { spawnSync } = require("node:child_process");',
        'const { appendFileSync, existsSync } = require("node:fs");',
        "const args = process.argv.slice(2);",
        `if (args[3] === "bundle" && args[4] === "create" && existsSync(${JSON.stringify(moveBundleRef)})) { const move = spawnSync("git", [...args.slice(0,3), "update-ref", args[6], ${JSON.stringify(from)}]); if (move.status !== 0) process.exit(1); }`,
        `if (args[3] === "push") { appendFileSync(${JSON.stringify(argvFile)}, JSON.stringify(args) + String.fromCharCode(10)); }`,
        'else { const result = spawnSync("git", args, { stdio: "inherit" }); process.exit(result.status ?? 1); }',
        "",
      ].join(String.fromCharCode(10)),
    );
    await writeFile(
      launcher,
      [
        "#!/bin/sh",
        `exec ${shellArgument(nodeLauncher)} ${shellArgument(fixtureScript)} "$@"`,
        "",
      ].join(String.fromCharCode(10)),
      { mode: 0o700 },
    );
    const git = new EngineGit({ dataRoot: path.join(directory, "engine"), git: launcher });
    const projectId = `prj_${"A".repeat(26)}`;
    const sessionId = `ses_${"B".repeat(26)}`;
    const ref = `refs/cow/unpushed/${sessionId}`;
    const inspected = await git.inspect({
      projectId,
      sessionId,
      branch: BRANCH,
      from,
      head,
      bundle: await readFile(bundle),
    });
    try {
      expect(await inspected.commits()).toEqual([checked, oversized, head]);
      expect(await inspected.scan(checked)).toMatchObject({
        raw: expect.stringContaining("author Fixture <fixture@example.test>"),
        files: [{ path: "item", contents: ["checked fixture\n"] }],
      });
      expect(await inspected.scan(oversized)).toMatchObject({ oversizedPath: "large.bin" });
      expect(await inspected.scan(head)).toMatchObject({
        invalidPathEncoding: true,
        files: [],
      });
      expect(await git.retained(projectId, ref)).toBeNull();
      await inspected.keep(ref, checked);
      expect(await git.retained(projectId, ref)).toBe(checked);
      await expect(inspected.keep(ref, head, true)).rejects.toBeDefined();
      expect(await git.retained(projectId, ref)).toBe(checked);
      expect(await git.isAncestor(projectId, from, checked)).toBe(true);
      const f = await fixture();
      const row = f.engine.board.getProject(f.projectId);
      if (row === undefined) throw new Error("Fixture project missing.");
      const project = {
        ...row,
        id: projectId,
        settings: { repo: REPO, repoUrl: "https://git.example.test/acme/app.git" },
      };
      await expect(
        inspected.push(project, BRANCH, checked, from, {
          ...TEST_REPOSITORY,
          host: "another.example.test",
        }),
      ).rejects.toMatchObject({ error: { code: "forbidden" } });
      await expect(
        inspected.push(project, BRANCH, from, checked, TEST_REPOSITORY),
      ).rejects.toMatchObject({ error: { code: "conflict" } });
      await expect(readFile(argvFile)).rejects.toMatchObject({ code: "ENOENT" });
      await inspected.push(project, BRANCH, checked, from, TEST_REPOSITORY);
      await inspected.push(project, BRANCH, checked, null, TEST_REPOSITORY);
      const calls = (await readFile(argvFile, "utf8"))
        .trim()
        .split(String.fromCharCode(10))
        .map((line) => JSON.parse(line));
      expect(calls).toEqual([
        expect.arrayContaining([
          `--force-with-lease=refs/heads/${BRANCH}:${from}`,
          `${checked}:refs/heads/${BRANCH}`,
        ]),
        expect.arrayContaining([
          `--force-with-lease=refs/heads/${BRANCH}:`,
          `${checked}:refs/heads/${BRANCH}`,
        ]),
      ]);
    } finally {
      await inspected.close();
    }
    expect((await git.seed(projectId, ref, checked)).byteLength).toBeGreaterThan(0);
    await writeFile(moveBundleRef, "");
    await expect(git.seed(projectId, ref, checked)).rejects.toMatchObject({
      error: { code: "conflict" },
    });
    expect(await git.retained(projectId, ref)).toBe(from);
    await git.drop(projectId, ref);
    expect(await git.retained(projectId, ref)).toBeNull();
  }, 15_000);

  it("uses only the project's configured HTTPS or SSH repository address", async () => {
    const f = await fixture();
    const row = f.engine.board.getProject(f.projectId);
    if (!row) throw new Error("fixture project missing");
    for (const repoUrl of [
      "http://git.example.test/acme/app",
      "https://user@git.example.test/acme/app",
      "https://git.example.test/acme/other",
    ]) {
      expect(() =>
        trustedRemote({ ...row, settings: { repo: REPO, repoUrl } }, TEST_REPOSITORY),
      ).toThrow();
    }
    expect(
      trustedRemote(
        {
          ...row,
          settings: { repo: REPO, repoUrl: "ssh://git@git.example.test/acme/app.git" },
        },
        TEST_REPOSITORY,
      ).hostname,
    ).toBe("git.example.test");
  });
});

it.each([false, true])(
  "blocks release and does not retry a durable full-seed preservation limit (redacted: %s)",
  async (redacted) => {
    const f = await fixture();
    const bundle = vi.spyOn(f.workspace, "bundle").mockRejectedValue(new PreservationLimit());
    await expect(f.finalizer.finalize(f.session, "done")).rejects.toBeInstanceOf(PreservationLimit);
    expect(f.engine.board.getFinish(f.session)?.plan).toMatchObject({
      preservationBlockedHead: CLEAN,
    });
    expect(f.engine.board.getSession(f.session)?.finalizedAt).toBeNull();
    expect(f.workspace.head).toBe(CLEAN);
    expect(f.git.pushes).toEqual([]);
    if (redacted) {
      f.engine.board.updateFinish(f.session, {
        retainOnly: true,
        proposal: { holdReason: "result_redacted" },
      });
    }
    await f.finalizer.recover();
    await f.finalizer.recover();
    const body = redacted ? REDACTED_RESULT_NOTICE : PRESERVATION_BLOCKED_NOTICE;
    const activities = f.engine.board.pageActivities(f.session, {
      includeEphemeral: false,
      limit: 100,
    }).rows;
    expect(
      activities.filter((activity) => activity.type === "error" && activity.body === body),
    ).toHaveLength(1);
    await expect(f.finalizer.finalize(f.session, "done")).rejects.toBeInstanceOf(PreservationLimit);
    expect(bundle).toHaveBeenCalledOnce();
    expect(f.workspace.operations).not.toContain("discard-preparation");
    expect(f.engine.log.list({ types: ["session.preservation_blocked"] })).toHaveLength(1);
  },
);

it("records both notices when recovery opens a durable redacted preservation plan", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "cow-finalize-plan-"));
  scratch.push(dir);
  const databasePath = path.join(dir, "plan.sqlite");
  const f = await fixture(undefined, undefined, databasePath);
  const bundle = vi.spyOn(f.workspace, "bundle").mockRejectedValue(new PreservationLimit());
  try {
    f.engine.board.beginFinish(f.session, "error", [], true);
    f.engine.board.updateFinish(f.session, { proposal: { holdReason: "result_redacted" } });
    await expect(f.finalizer.finalize(f.session, "error")).rejects.toBeInstanceOf(
      PreservationLimit,
    );
    expect(f.engine.board.getFinish(f.session)?.plan).toMatchObject({
      preservationBlockedHead: CLEAN,
    });
  } finally {
    await f.engine.close();
  }
  const quiet = scriptedModel([]).model;
  const reopened = new Engine({
    databasePath,
    clock: f.clock,
    repo: f.repo,
    workers: new FakeWorkers(),
    models: { coordinator: { model: quiet }, orchestrator: { model: quiet } },
    defaults: { coordinator: "coordinator", orchestrator: "orchestrator" },
  });
  try {
    const recovery = new WorkerFinalizer({
      board: reopened.board,
      log: reopened.log,
      ids: reopened.ids,
      systemActorId: reopened.system.id,
      repo: f.repo,
      workspace: f.workspace,
      git: f.git,
    });
    await recovery.recover();
    await recovery.recover();
    expect(
      reopened.board
        .pageActivities(f.session, { includeEphemeral: false, limit: 100 })
        .rows.flatMap((row) => (row.type === "error" ? [row.body] : []))
        .sort(),
    ).toEqual([REDACTED_RESULT_NOTICE, PRESERVATION_BLOCKED_NOTICE].sort());
    expect(reopened.board.getSession(f.session)?.finalizedAt).toBeNull();
    expect(bundle).toHaveBeenCalledOnce();
    expect(f.git.pushes).toEqual([]);
  } finally {
    await reopened.close();
  }
});

it.each([false, true])(
  "records a newly discovered recovery preservation limit immediately (redacted: %s)",
  async (redacted) => {
    const f = await fixture();
    f.engine.board.beginFinish(f.session, "error", [], true);
    if (redacted) {
      f.engine.board.updateFinish(f.session, { proposal: { holdReason: "result_redacted" } });
    }
    const bundle = vi.spyOn(f.workspace, "bundle").mockRejectedValue(new PreservationLimit());
    const notices = () =>
      f.engine.board
        .pageActivities(f.session, { includeEphemeral: false, limit: 100 })
        .rows.flatMap((row) => (row.type === "error" ? [row.body] : []));
    await f.finalizer.recover();
    expect(f.engine.board.getFinish(f.session)?.plan).toMatchObject({
      preservationBlockedHead: CLEAN,
    });
    const expected = redacted
      ? [REDACTED_RESULT_NOTICE, PRESERVATION_BLOCKED_NOTICE]
      : [PRESERVATION_BLOCKED_NOTICE];
    expect(notices().sort()).toEqual(expected.sort());
    await f.finalizer.recover();
    expect(notices().sort()).toEqual(expected.sort());
    expect(bundle).toHaveBeenCalledOnce();
    expect(f.engine.board.getSession(f.session)?.finalizedAt).toBeNull();
    expect(f.git.pushes).toEqual([]);
  },
);

it("continues same-issue recovery after an advisory write fails and retries on the next pass", async () => {
  const f = await fixture();
  const first = f.engine.board.getSession(f.session);
  if (first === undefined) throw new Error("Missing test session.");
  f.engine.board.beginFinish(first.id, "error", [], true);
  f.engine.board.updateFinish(first.id, { proposal: { holdReason: "result_redacted" } });
  const second = f.engine.board.createSession(
    {
      issueId: first.issueId,
      workerId: first.workerId,
      roleId: "worker",
      model: "test-model",
      effort: "medium",
      trigger: "worker_call",
      directiveCommentId: null,
      writes: true,
      state: "pending",
      branch: BRANCH,
    },
    boardMeta(f),
  );
  f.engine.log.append({
    ...boardMeta(f),
    projectId: f.projectId,
    type: "session.started",
    payload: { sessionId: second.id, phase: "before_prepare" },
  });
  vi.spyOn(f.workspace, "stopAll").mockRejectedValueOnce(new Error("Fixture stop failure."));
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const add = f.engine.board.addActivity.bind(f.engine.board);
  const write = vi.spyOn(f.engine.board, "addActivity").mockImplementation((...args) => {
    if (args[0].sessionId === first.id && args[0].type === "error")
      throw new Error("Fixture notice write failure.");
    return add(...args);
  });
  expect(first.id < second.id).toBe(true);
  await f.finalizer.recover();
  expect(write.mock.calls[0]?.[0]).toMatchObject({
    sessionId: first.id,
    body: REDACTED_RESULT_NOTICE,
  });
  expect(warn).toHaveBeenCalledOnce();
  expect(f.engine.board.getSession(first.id)?.finalizedAt).toBeNull();
  expect(f.engine.board.getSession(second.id)).toMatchObject({
    finalizedAt: expect.any(String),
    state: "error",
  });
  await f.finalizer.recover();
  expect(warn.mock.calls.length).toBeGreaterThan(1);
  expect(f.engine.board.getSession(first.id)?.state).not.toBe("error");
  write.mockRestore();
  await f.finalizer.recover();
  await f.finalizer.recover();
  expect(
    f.engine.board
      .pageActivities(first.id, { includeEphemeral: false, limit: 100 })
      .rows.filter(({ type }) => type === "error"),
  ).toEqual([expect.objectContaining({ body: REDACTED_RESULT_NOTICE })]);
  expect(f.git.pushes).toEqual([]);
});

it("retries the advisory notice before closing out a recovered Worker failure", async () => {
  const f = await fixture();
  f.engine.board.beginFinish(f.session, "error", [], true);
  f.engine.board.updateFinish(f.session, { proposal: { holdReason: "result_redacted" } });
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(f.engine.board, "addActivity").mockImplementationOnce(() => {
    throw new Error("Fixture notice write failure.");
  });
  await f.finalizer.recover();
  await f.finalizer.recover();
  const notices = f.engine.log
    .list({ sessionId: f.session, types: ["activity.created"] })
    .filter(({ line }) => line.payload.type === "error");
  expect(notices.map(({ line }) => line.payload.body)).toEqual([REDACTED_RESULT_NOTICE]);
  const wakes = f.engine.log.list({ sessionId: f.session, types: ["session.worker_failed"] });
  expect(wakes).toEqual([
    expect.objectContaining({
      line: expect.objectContaining({ causedBy: notices[0]?.line.id }),
    }),
  ]);
  expect(f.engine.board.getSession(f.session)).toMatchObject({
    finalizedAt: expect.any(String),
    state: "error",
  });
  expect(f.git.pushes).toEqual([]);
});

it("records preservation notice when the bundle rejects after a recovery timeout", async () => {
  const f = await fixture(50);
  f.engine.board.beginFinish(f.session, "error", [], true);
  const entered = deferred<void>();
  const release = deferred<void>();
  vi.spyOn(f.workspace, "bundle").mockImplementation(async () => {
    entered.resolve();
    await release.promise;
    throw new PreservationLimit();
  });
  vi.useFakeTimers();
  const recovery = f.finalizer.recover();
  await vi.advanceTimersByTimeAsync(0);
  await entered.promise;
  await vi.advanceTimersByTimeAsync(50);
  await recovery;
  release.resolve();
  await vi.advanceTimersByTimeAsync(0);
  expect(f.engine.board.getFinish(f.session)?.plan).toMatchObject({
    preservationBlockedHead: CLEAN,
  });
  const notices = () =>
    f.engine.board
      .pageActivities(f.session, { includeEphemeral: false, limit: 100 })
      .rows.filter((row) => row.type === "error" && row.body === PRESERVATION_BLOCKED_NOTICE);
  expect(notices()).toHaveLength(1);
  await f.finalizer.recover();
  expect(notices()).toHaveLength(1);
  expect(f.engine.board.getSession(f.session)?.finalizedAt).toBeNull();
  expect(f.git.pushes).toEqual([]);
});

it("finalizes a legacy retain-only error despite failure to look up unknown notices", async () => {
  const f = await fixture();
  f.engine.board.beginFinish(f.session, "error", [], true);
  const list = f.engine.log.list.bind(f.engine.log);
  vi.spyOn(f.engine.log, "list").mockImplementation((query) => {
    if (
      query?.sessionId === f.session &&
      query.types?.includes("activity.created") &&
      query.limit === 100
    )
      throw new Error("Fixture advisory lookup failed.");
    return list(query);
  });
  vi.spyOn(console, "warn").mockImplementation(() => {});
  await f.finalizer.recover();
  expect(f.engine.board.getSession(f.session)).toMatchObject({
    state: "error",
    finalizedAt: expect.any(String),
  });
  const activity = f.engine.log
    .list({ sessionId: f.session, types: ["activity.created"] })
    .find(({ line }) => line.payload.type === "error")?.line;
  expect(activity?.payload.body).toBe(
    "Worker finalization recovered after an interrupted engine run.",
  );
  expect(
    f.engine.log.list({ sessionId: f.session, types: ["session.worker_failed"] }),
  ).toMatchObject([{ line: { causedBy: activity?.id } }]);
});

it("reconciles an outstanding recovery notice on demand without redoing Worker cleanup", async () => {
  const f = await fixture();
  f.engine.board.beginFinish(f.session, "error", [], true);
  f.engine.board.updateFinish(f.session, { proposal: { holdReason: "result_redacted" } });
  const stop = vi.spyOn(f.workspace, "stopAll");
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const write = vi
    .spyOn(f.engine.board, "addActivity")
    .mockImplementationOnce(() => {
      throw new Error("Fixture notice write failed.");
    })
    .mockImplementationOnce(() => {
      throw new Error("Fixture notice retry failed.");
    });
  await f.finalizer.recover();
  expect(write).toHaveBeenCalledTimes(2);
  expect(f.engine.board.getSession(f.session)).toMatchObject({
    state: "pending",
    finalizedAt: expect.any(String),
  });
  expect(
    f.engine.log.list({ sessionId: f.session, types: ["session.worker_failed"] }),
  ).toHaveLength(0);
  const stops = stop.mock.calls.length;
  await Promise.all([f.finalizer.issueReady(f.issueId), f.finalizer.issueReady(f.issueId)]);
  await f.finalizer.issueReady(f.issueId);
  expect(stop).toHaveBeenCalledTimes(stops);
  expect(f.engine.board.getSession(f.session)?.state).toBe("error");
  const notices = f.engine.log
    .list({ sessionId: f.session, types: ["activity.created"] })
    .filter(({ line }) => line.payload.type === "error");
  expect(notices.map(({ line }) => line.payload.body)).toEqual([REDACTED_RESULT_NOTICE]);
  expect(
    f.engine.log.list({ sessionId: f.session, types: ["session.worker_failed"] }),
  ).toMatchObject([{ line: { causedBy: notices[0]?.line.id } }]);
  expect(f.git.pushes).toEqual([]);
});

it.each([
  ["canceled", "startup"],
  ["error", "startup"],
  ["canceled", "Worker action"],
  ["error", "Worker action"],
] as const)("restores an omitted notice for a finalized %s session at %s", async (state, via) => {
  const f = await fixture();
  const { board, log } = f.engine;
  board.beginFinish(f.session, state, [], true);
  board.updateFinish(f.session, { proposal: { holdReason: "result_redacted" } });
  board.setSessionState(f.session, state, { ...boardMeta(f), projectId: f.projectId });
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const write = vi
    .spyOn(board, "addActivity")
    .mockImplementationOnce(() => {
      throw new Error("Fixture notice write failed.");
    })
    .mockImplementationOnce(() => {
      throw new Error("Fixture notice retry failed.");
    });
  const stop = vi.spyOn(f.workspace, "stopAll");
  await f.finalizer.recover();
  const finalized = board.getSession(f.session)?.finalizedAt;
  expect(finalized).toEqual(expect.any(String));
  expect(board.getSession(f.session)?.state).toBe(state);
  expect(write).toHaveBeenCalledTimes(2);
  const notices = () =>
    log
      .list({ sessionId: f.session, types: ["activity.created"] })
      .filter(
        ({ line }) => line.payload.type === "error" && line.payload.body === REDACTED_RESULT_NOTICE,
      );
  expect(notices()).toHaveLength(0);
  const operations = [...f.workspace.operations];
  const knownStops = stop.mock.calls.length;
  const newFinalizer = new WorkerFinalizer({
    board,
    log,
    ids: f.engine.ids,
    systemActorId: f.engine.system.id,
    repo: f.repo,
    workspace: f.workspace,
    git: f.git,
  });
  const retry = () =>
    via === "startup" ? newFinalizer.recover() : f.finalizer.issueReady(f.issueId);
  await retry();
  expect(notices()).toHaveLength(1);
  await retry();
  await f.finalizer.recover();
  await f.finalizer.issueReady(f.issueId);
  expect(notices()).toHaveLength(1);
  expect(write).toHaveBeenCalledTimes(3);
  expect(f.workspace.operations).toEqual(operations);
  expect(stop).toHaveBeenCalledTimes(knownStops);
  expect(board.getSession(f.session)).toMatchObject({ state, finalizedAt: finalized });
  expect(log.list({ sessionId: f.session, types: ["session.worker_failed"] })).toHaveLength(0);
  expect(f.git.pushes).toEqual([]);
});

it("does not add an advisory for a finalized legacy retain-only error", async () => {
  const f = await fixture();
  const { board } = f.engine;
  board.beginFinish(f.session, "error", [], true);
  board.setSessionState(f.session, "error", { ...boardMeta(f), projectId: f.projectId });
  await f.finalizer.recover();
  expect(board.getSession(f.session)?.finalizedAt).toEqual(expect.any(String));
  const write = vi.spyOn(board, "addActivity");
  const operations = [...f.workspace.operations];
  await f.finalizer.recover();
  await f.finalizer.issueReady(f.issueId);
  expect(write).not.toHaveBeenCalled();
  expect(f.workspace.operations).toEqual(operations);
});

it("does not read activity history for completed hold notices on Worker entry", async () => {
  const f = await fixture();
  const { board, log } = f.engine;
  const first = board.getSession(f.session);
  if (!first) throw new Error("Missing fixture session");
  const meta = { ...boardMeta(f), projectId: f.projectId };
  const siblings = [first.id];
  for (let i = 0; i < 2; i++) {
    siblings.push(
      board.createSession(
        {
          issueId: first.issueId,
          workerId: first.workerId,
          roleId: "worker",
          model: "test-model",
          effort: "medium",
          trigger: "worker_call",
          directiveCommentId: null,
          writes: true,
          state: "pending",
          branch: BRANCH,
        },
        meta,
      ).id,
    );
  }
  for (const id of siblings) {
    board.beginFinish(id, "canceled", [], true);
    board.updateFinish(id, { proposal: { holdReason: "result_redacted" } });
    board.setSessionState(id, "canceled", meta);
    board.finalizeSession(id, meta, { headSha: null, filesChanged: [] });
  }
  await f.finalizer.recover();
  const list = vi.spyOn(log, "list");
  const write = vi.spyOn(board, "addActivity");
  await f.finalizer.issueReady(f.issueId);
  expect(
    list.mock.calls.filter(([query]) => query?.types?.includes("activity.created")),
  ).toHaveLength(0);
  expect(write).not.toHaveBeenCalled();
});

it("retries a missing preservation notice on Worker entry without touching the branch", async () => {
  const f = await fixture();
  const { board, log } = f.engine;
  const bundle = vi.spyOn(f.workspace, "bundle").mockRejectedValue(new PreservationLimit());
  await expect(f.finalizer.finalize(f.session, "error")).rejects.toBeInstanceOf(PreservationLimit);
  const durable = board.getFinish(f.session);
  expect(durable?.plan).toMatchObject({ preservationBlockedHead: CLEAN });
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const write = vi.spyOn(board, "addActivity").mockImplementationOnce(() => {
    throw new Error("Fixture advisory write failed.");
  });
  await f.finalizer.recover();
  expect(write).toHaveBeenCalledTimes(1);
  const operations = [...f.workspace.operations];
  const before = board.getSession(f.session);
  expect(before?.finalizedAt).toBeNull();
  await f.finalizer.issueReady(f.issueId);
  await f.finalizer.issueReady(f.issueId);
  const notices = log
    .list({ sessionId: f.session, types: ["activity.created"] })
    .filter(
      ({ line }) =>
        line.payload.type === "error" && line.payload.body === PRESERVATION_BLOCKED_NOTICE,
    );
  expect(notices).toHaveLength(1);
  expect(write).toHaveBeenCalledTimes(2);
  expect(f.workspace.operations).toEqual(operations);
  expect(board.getFinish(f.session)).toEqual(durable);
  expect(board.getSession(f.session)).toEqual(before);
  expect(bundle).toHaveBeenCalledOnce();
  expect(log.list({ sessionId: f.session, types: ["session.worker_failed"] })).toHaveLength(0);
  expect(f.git.pushes).toEqual([]);
});

it.each([
  "write",
  "write-correction",
  "write-verification-limit",
  "owned-read",
  "owned-read-late-stop",
  "ephemeral-read",
  "ephemeral-read-unowned",
] as const)(
  "explicitly cancels a restarted budget-held %s without sending to a model",
  async (kind) => {
    const dir = await mkdtemp(path.join(tmpdir(), "cow-explicit-budget-cancel-"));
    scratch.push(dir);
    const databasePath = path.join(dir, "held.sqlite");
    const f = await fixture(undefined, undefined, databasePath);
    const { board, log } = f.engine;
    const writes = kind.startsWith("write");
    const role = writes ? "worker" : "explore";
    const worker = writes ? board.getWorkerByRole("worker") : f.engine.addWorker(testRole(role));
    if (!worker) throw new Error("Missing fixture Worker");
    const meta = {
      ...boardMeta(f),
      projectId: f.projectId,
      actor: { kind: "worker" as const, id: worker.id },
      trust: "relay" as const,
    };
    const id = writes
      ? f.session
      : board.createSession(
          {
            issueId: f.issueId,
            workerId: worker.id,
            roleId: role,
            model: "test-model",
            effort: null,
            trigger: "worker_call",
            directiveCommentId: null,
            writes,
            branch: null,
            state: "active",
            runtime: "ephemeral_read",
          },
          meta,
        ).id;
    const payload = { sessionId: id, issueId: f.issueId };
    log.append({
      ...meta,
      type: "session.started",
      payload: { ...payload, phase: "before_prepare" },
    });
    if (kind !== "ephemeral-read-unowned")
      log.append({ ...meta, type: "session.prepared", payload });
    if (kind.startsWith("owned-read") || kind === "ephemeral-read")
      log.append({
        ...meta,
        type: "session.read_runtime_owned",
        payload: { ...payload, workspaceEntryFenced: true },
      });
    board.setSessionState(id, "active", meta);
    if (kind === "write-correction" || kind === "write-verification-limit")
      board.beginFinish(id, "done", [], true);
    if (kind === "write-verification-limit")
      vi.spyOn(f.workspace, "bundle").mockRejectedValue(new ToolFailure("limit", "Fixture limit."));
    recordBudgetHold(log, meta, id, f.issueId, "budget_stop_requested");
    await f.engine.close();
    const model = scriptedModel([]).model;
    const stop = vi.fn(async () => {});
    const engine = new Engine({
      databasePath,
      models: { quiet: { model } },
      defaults: { coordinator: "quiet", orchestrator: "quiet" },
      repo: f.repo,
      finalization: { workspace: f.workspace, git: f.git },
      ...(kind === "ephemeral-read-unowned"
        ? {
            workers: {
              start: async () => {
                throw new Error("No start expected");
              },
              prompt: async () => {},
            },
          }
        : {}),
      recoverEphemeralReadRuntime: true,
      ...(kind === "owned-read" ? { stopRecoveredRead: stop } : {}),
    });
    databases.push(engine);
    await engine.recoverBoardDispatches();
    if (kind === "owned-read-late-stop") engine.registerRecoveredReadStop(stop);
    expect(engine.board.getSession(id)?.state).toBe("active");
    expect(
      await ok({ ...f, engine }, f.call, "worker_cancel", {
        sessionId: id,
        reason: "Owner canceled hold",
      }),
    ).toMatchObject({ state: "canceled" });
    expect(
      engine.board.countSessions(worker.id, ["active", "pending", "awaitingInput", "stale"]),
    ).toBe(0);
    expect(model.doGenerateCalls).toEqual([]);
    expect(stop).toHaveBeenCalledTimes(kind.startsWith("owned-read") ? 1 : 0);
    if (writes) {
      expect(engine.board.getSession(id)?.finalizedAt).not.toBeNull();
      expect(f.workspace.operations).toContain("stop");
      expect(f.workspace.operations).toContain("running");
      expect(engine.board.getFinish(id)?.outcome).toBe("canceled");
      expect(f.workspace.operations).not.toContain("push");
      if (kind === "write-verification-limit") {
        expect(f.workspace.operations).toContain("discard-preparation");
        expect(
          engine.log.list({ sessionId: id, types: ["session.verification_rejected"] }),
        ).toHaveLength(1);
        expect(engine.log.list({ sessionId: id, types: ["session.worker_failed"] })).toEqual([]);
      }
    }
  },
);

it("keeps recovered budget-held work unpublished when the stop commits during scanning", async () => {
  const f = await fixture();
  const { board, log } = f.engine;
  const row = board.getSession(f.session);
  if (!row) throw new Error("Missing write fixture.");
  const meta = {
    ...boardMeta(f),
    actor: { kind: "worker" as const, id: row.workerId },
    trust: "relay" as const,
    projectId: f.projectId,
  };
  board.setSessionState(f.session, "active", meta);
  log.append({
    ...meta,
    type: "session.started",
    payload: { sessionId: f.session, issueId: f.issueId },
  });
  board.beginFinish(f.session, "done");
  const scanStarted = deferred<void>();
  const scanRelease = deferred<void>();
  const inspect = f.git.inspect.bind(f.git);
  vi.spyOn(f.git, "inspect").mockImplementation(async (input) => {
    const quarantine = await inspect(input);
    return {
      ...quarantine,
      scan: async (sha) => {
        scanStarted.resolve();
        await scanRelease.promise;
        return quarantine.scan(sha);
      },
    };
  });
  const recovery = f.finalizer.recover();
  try {
    await scanStarted.promise;
    stopProjectBudget(f.engine, f.projectId);
  } finally {
    scanRelease.resolve();
    await recovery;
  }
  expect(f.git.pushes).toEqual([]);
  expect(f.workspace.operations).not.toContain("purge");
  expect(board.getSession(f.session)).toMatchObject({ state: "active", finalizedAt: null });
  expect(board.getFinish(f.session)?.proposal).toBeNull();
});

it("preserves uncommitted files when a stop commits during cancellation inspection", async () => {
  const f = await fixture();
  const { board, log } = f.engine;
  const row = board.getSession(f.session);
  if (!row) throw new Error("Missing write fixture.");
  const meta = {
    ...boardMeta(f),
    actor: { kind: "worker" as const, id: row.workerId },
    trust: "relay" as const,
    projectId: f.projectId,
  };
  board.setSessionState(f.session, "active", meta);
  log.append({
    ...meta,
    type: "session.started",
    payload: { sessionId: f.session, issueId: f.issueId },
  });
  f.workspace.dirty = ["src/pending.ts"];
  const inspect = f.workspace.inspect.bind(f.workspace);
  vi.spyOn(f.workspace, "inspect").mockImplementationOnce(async (...input) => {
    const result = await inspect(...input);
    stopProjectBudget(f.engine, f.projectId);
    return result;
  });
  await expect(f.finalizer.finalize(f.session, "canceled")).rejects.toMatchObject({
    error: { code: "conflict", message: "budget_stop_requested" },
  });
  expect(f.workspace.dirty).toEqual(["src/pending.ts"]);
  expect(f.workspace.operations).not.toContain("discard");
  expect(board.getSession(f.session)).toMatchObject({ state: "active", finalizedAt: null });
});

it("refuses worker_cancel after reboot without touching a budget-held write workspace", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "cow-budget-write-cancel-"));
  scratch.push(dir);
  const databasePath = path.join(dir, "held.sqlite");
  const f = await fixture(undefined, undefined, databasePath);
  const row = f.engine.board.getSession(f.session);
  if (!row) throw new Error("Missing write fixture.");
  const meta = {
    ...boardMeta(f),
    actor: { kind: "worker" as const, id: row.workerId },
    trust: "relay" as const,
    projectId: f.projectId,
  };
  f.engine.board.setSessionState(f.session, "active", meta);
  f.engine.log.append({
    ...meta,
    type: "session.started",
    payload: { sessionId: f.session, issueId: f.issueId },
  });
  f.workspace.dirty = ["src/pending.ts"];
  stopProjectBudget(f.engine, f.projectId);
  await f.engine.close();
  const quiet = scriptedModel([]).model;
  const engine = new Engine({
    databasePath,
    models: { quiet: { model: quiet } },
    defaults: { coordinator: "quiet", orchestrator: "quiet" },
    repo: f.repo,
    finalization: { workspace: f.workspace, git: f.git },
  });
  databases.push(engine);
  await engine.recoverBoardDispatches();
  const before = engine.board.getSession(f.session);
  expect(before).toMatchObject({ state: "active", finalizedAt: null });
  expect(
    await fails({ ...f, engine }, f.call, "worker_cancel", {
      sessionId: f.session,
      reason: "Fixture cancellation.",
    }),
  ).toMatchObject({ code: "conflict", message: "budget_stop_requested" });
  expect(f.workspace.operations).toEqual([]);
  expect(f.workspace.dirty).toEqual(["src/pending.ts"]);
  expect(engine.board.getSession(f.session)).toEqual(before);
});

async function pendingWriteRestore() {
  const f = await fixture();
  const { board, log } = f.engine;
  const row = board.getSession(f.session);
  if (!row) throw new Error("Missing write fixture.");
  const meta = {
    ...boardMeta(f),
    actor: { kind: "worker" as const, id: row.workerId },
    trust: "relay" as const,
    projectId: f.projectId,
  };
  board.setSessionState(f.session, "active", meta);
  log.append({
    ...meta,
    type: "session.started",
    payload: { sessionId: f.session, issueId: f.issueId },
  });
  board.beginFinish(f.session, "error", [], true);
  board.updateFinish(f.session, {
    plan: { headSha: null, filesChanged: [], resetHead: BASE, unpushedSha: null, consume: false },
  });
  f.git.refs.set(`refs/cow/reset/${f.session}`, BASE);
  return f;
}

it("does not restore a held write when the budget stops while recovery waits for its seed", async () => {
  const f = await pendingWriteRestore();
  const { board } = f.engine;
  const seedStarted = deferred<void>();
  const seedReady = deferred<void>();
  const seed = f.git.seed.bind(f.git);
  vi.spyOn(f.git, "seed").mockImplementation(async (...input) => {
    seedStarted.resolve();
    await seedReady.promise;
    return seed(...input);
  });
  const recovery = f.finalizer.recover();
  try {
    await seedStarted.promise;
    stopProjectBudget(f.engine, f.projectId);
  } finally {
    seedReady.resolve();
    await recovery;
  }
  expect(f.workspace.restores).toEqual([]);
  expect(f.workspace.head).toBe(CLEAN);
  expect(f.workspace.operations).not.toContain("purge");
  expect(board.getSession(f.session)).toMatchObject({ state: "active", finalizedAt: null });
});

it.each(["restore", "initial quiescence", "final quiescence"] as const)(
  "does not continue recovered finalization when the project stops during %s",
  async (boundary) => {
    const f = await pendingWriteRestore();
    const { board, log } = f.engine;
    const entered = deferred<void>();
    const release = deferred<void>();
    const finalize = vi.spyOn(board, "finalizeSession");
    const pause = async () => {
      entered.resolve();
      await release.promise;
    };
    if (boundary === "restore") {
      const restore = f.workspace.restore.bind(f.workspace);
      vi.spyOn(f.workspace, "restore").mockImplementationOnce(async (input) => {
        await restore(input);
        await pause();
      });
    } else {
      const stop = f.workspace.stopAll.bind(f.workspace);
      const stopCall = boundary === "initial quiescence" ? 1 : 2;
      let calls = 0;
      vi.spyOn(f.workspace, "stopAll").mockImplementation(async () => {
        const result = await stop();
        if (++calls === stopCall) await pause();
        return result;
      });
    }
    const recovering = f.finalizer.recover();
    await entered.promise;
    const operations = [...f.workspace.operations];
    try {
      stopProjectBudget(f.engine, f.projectId);
      f.finalizer.requestBudgetStop(f.projectId);
    } finally {
      release.resolve();
      await recovering;
    }
    expect(finalize).not.toHaveBeenCalled();
    expect(board.getSession(f.session)).toMatchObject({ state: "active", finalizedAt: null });
    expect(
      log.list({
        sessionId: f.session,
        types: ["session.finalized", WORKER_COMPLETED, WORKER_FAILED],
      }),
    ).toHaveLength(0);
    expect(f.workspace.operations).toEqual(operations);
  },
);

it.each(["durable hold", "API resume"])(
  "keeps an open write locked in finalizer recovery after the project stop is removed (%s)",
  async (mode) => {
    const f = await pendingWriteRestore();
    const { board, log } = f.engine;
    const { sqlite } = f.engine.database;
    stopProjectBudget(f.engine, f.projectId);
    if (mode === "API resume") {
      sqlite
        .prepare("UPDATE project SET settings=json_set(settings,'$.budget',json(?)) WHERE id=?")
        .run(JSON.stringify({ unit: "usd", allowance: 20, resetCron: "0 0 * * *" }), f.projectId);
      const app = createApi(f.engine, { tokens: [{ token: "fixture", personId: f.ownerId }] });
      const url = `/api/projects/${f.projectId}/budget`;
      const headers = { Authorization: "Bearer fixture", "Content-Type": "application/json" };
      const view = await (await app.request(url, { headers })).json();
      const response = await app.request(url + "/resume", {
        method: "POST",
        headers,
        body: JSON.stringify({
          causeSeq: view.stop.causeSeq,
          requestedAt: view.stop.requestedAt,
          confirmedUnknownCalls: view.usage.unknownCalls,
          confirmedUnconfirmedSessions: 1,
        }),
      });
      expect(response.status).toBe(200);
      expect(
        sqlite
          .prepare("SELECT generation,state FROM project_budget_session_hold WHERE session_id=?")
          .get(f.session),
      ).toEqual({ generation: 1, state: "requested" });
    } else {
      sqlite
        .prepare(
          "INSERT INTO project_budget_stop_phase VALUES (?, 'cancel_requested', 'hard_threshold', 0, ?)",
        )
        .run(f.projectId, f.engine.clock.iso());
      expect(requestRuntimeHold(log, f.projectId, f.session, true)).toBeTypeOf("function");
      sqlite.prepare("DELETE FROM project_budget_stop WHERE project_id=?").run(f.projectId);
    }

    const before = [...f.workspace.operations];
    const finalize = vi.spyOn(board, "finalizeSession");
    await f.finalizer.recover();
    expect(f.workspace.operations).toEqual(before);
    await expect(f.finalizer.finalize(f.session, "done")).rejects.toBeInstanceOf(WorkerBudgetHeld);
    expect(finalize).not.toHaveBeenCalled();
    expect(board.getSession(f.session)).toMatchObject({ state: "active", finalizedAt: null });
    // The existing explicit finalizer can request quiescence, but must not clean up or publish.
    expect(f.workspace.operations).toEqual([...before, "stop", "running"]);
    expect(f.git.pushes).toEqual([]);
  },
);

it("does not release recovered finalization when the durable stop signal was missed", async () => {
  const f = await pendingWriteRestore();
  const { board, log } = f.engine;
  const finalize = vi.spyOn(board, "finalizeSession");
  const purge = f.git.purge.bind(f.git);
  vi.spyOn(f.git, "purge").mockImplementationOnce(async () => {
    await purge();
    stopProjectBudget(f.engine, f.projectId);
  });
  await f.finalizer.recover();
  expect(finalize).not.toHaveBeenCalled();
  expect(board.getSession(f.session)).toMatchObject({ state: "active", finalizedAt: null });
  expect(
    log.list({
      sessionId: f.session,
      types: ["session.finalized", WORKER_COMPLETED, WORKER_FAILED],
    }),
  ).toHaveLength(0);
});

it("does not record a recovered terminal state when a stop arrives after release", async () => {
  const f = await pendingWriteRestore();
  const { board, log } = f.engine;
  const terminal = vi.spyOn(board, "setSessionState");
  vi.spyOn(f.finalizer, "cleanupReleasedSession").mockImplementationOnce(async () => {
    stopProjectBudget(f.engine, f.projectId);
  });
  await f.finalizer.recover();
  expect(board.getSession(f.session)?.finalizedAt).not.toBeNull();
  expect(board.getSession(f.session)?.state).toBe("active");
  expect(terminal).not.toHaveBeenCalled();
  expect(log.list({ types: [WORKER_COMPLETED, WORKER_FAILED] })).toHaveLength(0);
});

it("preserves the restore plan when a project stop reaches the in-flight adapter", async () => {
  const f = await pendingWriteRestore();
  const reset = `refs/cow/reset/${f.session}`;
  let runnerChanges = 0;
  vi.spyOn(f.workspace as FinalizationWorkspace, "restore").mockImplementationOnce(
    async (_input, fence) => {
      stopProjectBudget(f.engine, f.projectId);
      fence?.();
      runnerChanges++;
    },
  );
  await f.finalizer.recover();
  expect(runnerChanges).toBe(0);
  expect(f.engine.board.getFinish(f.session)?.plan).toMatchObject({ resetHead: BASE });
  expect(f.git.refs.get(reset)).toBe(BASE);
  expect(f.engine.board.getSession(f.session)).toMatchObject({ finalizedAt: null });
});

it.each([
  "ok",
  "dirty",
  "rejected",
  "limit",
  "previous",
  "missing",
  "owner",
  "unknown",
  "head",
  "late-head",
  "stop",
  "cancel",
])("checks held write without changing DB or finalization artifacts (%s)", async (mode) => {
  const f = await fixture();
  const { board, log, database } = f.engine;
  const { sqlite } = database;
  const generation = "10000000-0000-4000-8000-000000000000";
  const owner = "fixture-runner-owner";
  board.pinSessionPublication(f.session, { expected: null, base: BASE });
  if (mode !== "missing")
    board.recordRunnerPreparation(f.projectId, f.session, f.issueId, owner, generation);
  stopProjectBudget(f.engine, f.projectId);
  sqlite
    .prepare(
      "INSERT INTO project_budget_stop_phase VALUES (?, 'cancel_requested', 'hard_threshold', 0, ?)",
    )
    .run(f.projectId, f.engine.clock.iso());
  requestRuntimeHold(log, f.projectId, f.session, true)?.();
  sqlite.prepare("DELETE FROM project_budget_stop WHERE project_id=?").run(f.projectId);
  if (mode === "previous") {
    board.beginFinish(f.session, "done");
    board.updateFinish(f.session, { proposal: { base: BASE, expected: null, candidate: CLEAN } });
  }
  const hold = sqlite
    .prepare(
      "SELECT cause_seq AS causeSeq, requested_at AS requestedAt,state FROM project_budget_session_hold WHERE session_id=?",
    )
    .get(f.session) as { causeSeq: number; requestedAt: string; state: "preserved" };
  const controller = new AbortController();
  let checked = 0;
  const workspace = Object.assign(f.workspace, {
    preparationOwner: () => (mode === "owner" ? "another-owner" : owner),
    budgetCancelCheck: async (_id: string, exact: string) => {
      expect(exact).toBe(generation);
      checked++;
      if (mode === "unknown") throw new ToolFailure("conflict", "Fixture unknown.");
      return {
        head:
          (mode === "head" && checked > 1) || (mode === "late-head" && checked > 2) ? OTHER : CLEAN,
        dirty: mode === "dirty",
      };
    },
    budgetCancelBundle: async () => {
      if (mode === "cancel") controller.abort();
      if (mode === "stop") stopProjectBudget(f.engine, f.projectId);
      return new Uint8Array([1]);
    },
  });
  if (mode === "rejected")
    f.git.commits = [
      { ...safeCommit(CLEAN), files: [{ path: "outside.txt", contents: ["fixture"] }] },
    ];
  if (mode === "limit") f.git.inspectError = new ToolFailure("limit", "Fixture limit");
  const git = Object.assign(f.git, { inspectTemporary: f.git.inspect.bind(f.git) });
  const snapshot = () =>
    (
      sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all() as {
        name: string;
      }[]
    ).map(({ name }) => [name, sqlite.prepare(`SELECT * FROM "${name}"`).all()]);
  const before = snapshot();
  const finalizer = new WorkerFinalizer({
    board,
    log,
    workspace,
    git,
    repo: f.repo,
    ids: f.engine.ids,
    systemActorId: f.engine.system.id,
  });
  const result = await finalizer.preflightBudgetCancel(
    f.session,
    hold,
    async () => {},
    controller.signal,
  );
  expect(result.ok).toBe(mode === "ok");
  if (!result.ok)
    expect(result.reason).toBe(
      {
        dirty: "uncommitted_files",
        rejected: "rejected_tail",
        limit: "verification_limit",
        previous: "previous_publication",
        missing: "preparation_missing",
        owner: "preparation_missing",
        unknown: "stop_unconfirmed",
        head: "workspace_changed",
        "late-head": "workspace_changed",
        stop: "stop_unconfirmed",
        cancel: "stop_unconfirmed",
      }[mode],
    );
  if (mode !== "stop") expect(snapshot()).toEqual(before);
  expect(f.git.refs.size).toBe(0);
  expect(f.git.pushes).toEqual([]);
  expect(
    f.workspace.operations.every((op) => ["git-inspect", "close-quarantine"].includes(op)),
  ).toBe(true);
  if (mode === "missing" || mode === "owner" || mode === "previous") expect(checked).toBe(0);
  if (mode === "ok") {
    expect(checked).toBe(3);
    expect(f.workspace.operations).toEqual(["git-inspect", "close-quarantine"]);
  }
});

it
  .runIf(process.platform === "linux")
  .each(["committed", "running", "base", "base-head", "base-dirty", "discard"])(
  "checks actual Runner and temporary Git quarantine without altering held artifacts (%s)",
  async (mode) => {
    const gone = mode !== "running";
    const committed = mode === "committed" || mode === "running" || mode === "discard";
    const f = await fixture();
    const { board, log, database } = f.engine;
    const { sqlite } = database;
    const root = await mkdtemp(path.join(tmpdir(), "cow-budget-preflight-"));
    scratch.push(root);
    const runnerRoot = path.join(root, "runner");
    const journal = new TrackedProcessJournal(runnerRoot);
    const tracker = new ProcessTracker(
      {
        table: async () => new Map(),
        readIdentity: async () => undefined,
        readEnvironment: async () => "",
        readCwd: async () => {
          throw new Error("Unexpected process");
        },
        readUid: async () => 0,
      },
      {
        readIdentity: () => undefined,
        signal: () => {
          throw new Error("Unexpected signal");
        },
        groupExists: () => !gone,
      },
      journal,
    );
    const workspaces = new Workspaces({ root: runnerRoot });
    await tracker.ready;
    const token = "fixture-local-runner";
    const server = createServer(createRunnerHandler({ workspaces, tracker, token }));
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Missing listener");
      const client = new RunnerClient({ baseUrl: `http://127.0.0.1:${address.port}`, token });
      const source = path.join(root, "source");
      await mkdir(source);
      testGit(source, "init", "-q", "-b", "main");
      testGit(source, "config", "user.name", "Fixture");
      testGit(source, "config", "user.email", "fixture@example.test");
      await mkdir(path.join(source, "src"));
      await writeFile(path.join(source, "src/file.ts"), "base\n");
      testGit(source, "add", ".");
      testGit(source, "commit", "-qm", "Base fixture");
      const base = testGit(source, "rev-parse", "HEAD");
      const dataRoot = path.join(root, "engine");
      const git = new EngineGit({ dataRoot });
      const seed = await git.checkoutSeed({
        branch: "main",
        head: base,
        source: path.join(source, ".git"),
      });
      const prepared = await client.prepareBundle(
        { issueId: f.issueId, sessionId: f.session, branch: BRANCH, head: base },
        seed,
      );
      const generation = prepared.generation;
      if (!generation) throw new Error("Missing generation");
      const work = workspaces.worktreePath(f.issueId);
      testGit(work, "config", "user.name", "Fixture");
      testGit(work, "config", "user.email", "fixture@example.test");
      if (committed) {
        await writeFile(path.join(work, "src/file.ts"), "changed\n");
        testGit(work, "add", ".");
        testGit(work, "commit", "-qm", "Checked fixture");
      }
      const head = testGit(work, "rev-parse", "HEAD");
      board.pinSessionPublication(f.session, { expected: null, base });
      board.recordRunnerPreparation(f.projectId, f.session, f.issueId, "fixture-owner", generation);
      stopProjectBudget(f.engine, f.projectId);
      sqlite
        .prepare(
          "INSERT INTO project_budget_stop_phase VALUES (?, 'cancel_requested', 'hard_threshold', 0, ?)",
        )
        .run(f.projectId, f.engine.clock.iso());
      requestRuntimeHold(log, f.projectId, f.session, true)?.();
      sqlite.prepare("DELETE FROM project_budget_stop WHERE project_id=?").run(f.projectId);
      const hold = sqlite
        .prepare(
          "SELECT cause_seq AS causeSeq, requested_at AS requestedAt,state FROM project_budget_session_hold WHERE session_id=?",
        )
        .get(f.session) as { causeSeq: number; requestedAt: string; state: "preserved" };
      const workspace = new RunnerWriteWorkspace({
        board,
        client,
        repo: f.repo,
        read: unconnectedWorkspace,
        git,
        source: () => ({ source: path.join(source, ".git") }),
        admit: () => true,
        preparationOwner: () => "fixture-owner",
      });
      const finalizer = new WorkerFinalizer({
        board,
        log,
        ids: f.engine.ids,
        systemActorId: f.engine.system.id,
        repo: f.repo,
        workspace,
        git,
      });
      const permanent = path.join(dataRoot, "quarantine", f.session);
      await mkdir(permanent, { recursive: true });
      await writeFile(path.join(permanent, "marker"), "retain me");
      const temp = path.join(root, "failed-bundle");
      await writeFile(temp, "temporary");
      const intent = await tracker.beginCommand(f.session, work, generation);
      tracker.fenceUnverifiedBundleGroup(work, f.session, 1297023, intent, () => rm(temp));
      const journalPath = path.join(runnerRoot, ".runner-processes", "tracked.json");
      const snapshot = () =>
        (
          sqlite
            .prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
            .all() as { name: string }[]
        ).map(({ name }) => [name, sqlite.prepare(`SELECT * FROM "${name}"`).all()]);
      let refsExpected = testGit(work, "for-each-ref");
      let headExpected = head;
      let contentsExpected = committed ? "changed\n" : "base\n";
      const before = snapshot();
      const termination = vi.spyOn(client, "terminationStatus");
      const exported = vi.spyOn(client, "exportBundle");
      const inspected = vi.spyOn(git, "inspectTemporary");
      let settlements = 0;
      const result = await finalizer.preflightBudgetCancel(
        f.session,
        hold,
        async () => {
          if (++settlements === 2 && (mode === "base-head" || mode === "base-dirty")) {
            contentsExpected = "independent edit\n";
            await writeFile(path.join(work, "src/file.ts"), contentsExpected);
            if (mode === "base-head") {
              testGit(work, "add", ".");
              testGit(work, "commit", "-qm", "Independent fixture commit");
            }
            refsExpected = testGit(work, "for-each-ref");
            headExpected = testGit(work, "rev-parse", "HEAD");
          }
        },
        new AbortController().signal,
      );
      expect(result).toEqual(
        mode === "committed" || mode === "discard" || mode === "base"
          ? { ok: true, head, generation }
          : { ok: false, reason: mode === "running" ? "stop_unconfirmed" : "workspace_changed" },
      );
      expect(settlements).toBe(mode === "committed" || mode === "discard" ? 3 : gone ? 2 : 1);
      expect(termination).toHaveBeenCalledTimes(
        mode === "committed" || mode === "discard"
          ? 3
          : mode === "base" || mode === "base-head"
            ? 2
            : 1,
      );
      for (const args of termination.mock.calls)
        expect(args[0]).toEqual({ issueId: f.issueId, sessionId: f.session, generation });
      expect(exported).toHaveBeenCalledTimes(mode === "committed" || mode === "discard" ? 1 : 0);
      expect(inspected).toHaveBeenCalledTimes(mode === "committed" || mode === "discard" ? 1 : 0);
      if (mode === "committed" || mode === "discard")
        expect(exported).toHaveBeenCalledWith({
          issueId: f.issueId,
          sessionId: f.session,
          generation,
          branch: BRANCH,
          base,
          head,
          selfContained: true,
        });
      expect(snapshot()).toEqual(before);
      expect(testGit(work, "for-each-ref")).toBe(refsExpected);
      expect(testGit(work, "rev-parse", "HEAD")).toBe(headExpected);
      expect(await readFile(path.join(work, "src/file.ts"), "utf8")).toBe(contentsExpected);
      expect(await readFile(path.join(permanent, "marker"), "utf8")).toBe("retain me");
      expect((await readdir(dataRoot)).filter((name) => name.startsWith("quarantine-"))).toEqual(
        [],
      );
      const records = JSON.parse(await readFile(journalPath, "utf8"));
      if (gone) {
        await expect(readFile(temp)).rejects.toMatchObject({ code: "ENOENT" });
        expect(records.intents ?? []).toEqual([]);
      } else {
        expect(await readFile(temp, "utf8")).toBe("temporary");
        expect(records.intents).toEqual([expect.objectContaining({ id: intent })]);
      }
      if (mode === "committed" || mode === "discard" || mode === "base") {
        const ref = `refs/cow/unpushed/${f.session}`;
        expect(
          await finalizer.cancelBudgetWrite(
            { id: f.projectId, sessionId: f.session, owner: f.ownerId, input: hold },
            async () => {},
          ),
        ).toEqual({ ok: true, head, generation });
        expect(board.getSession(f.session)).toMatchObject({ state: "canceled", headSha: null });
        expect(await git.retained(f.projectId, ref)).toBe(committed ? head : null);
        expect(testGit(work, "for-each-ref")).toBe(refsExpected);
        expect(testGit(work, "rev-parse", "HEAD")).toBe(head);
        expect(await readFile(path.join(work, "src/file.ts"), "utf8")).toBe(contentsExpected);
        expect((await client.status(f.issueId)).generation).toBe(generation);
        if (mode === "discard") {
          const issue = board.getIssue(f.issueId);
          if (!issue) throw new Error("Fixture issue missing.");
          const refs = new PreservedRefs(
            board,
            log,
            f.engine.ids,
            f.engine.messages,
            f.engine.system.id,
            { workspace, git },
          );
          const decision = refs.request(issue, f.ownerId, ref, head);
          refs.choose(board.getIssue(f.issueId) ?? issue, f.ownerId, decision, 1);
          expect(
            await refs.execute(board.getIssue(f.issueId) ?? issue, f.ownerId, decision),
          ).toEqual({ discarded: true });
          expect(await git.retained(f.projectId, ref)).toBeNull();
          expect(board.listUnpushed(f.issueId)).toEqual([]);
          return;
        }
        const next = await ok(f, f.call, "worker_call", {
          issueId: f.issueId,
          role: "worker",
          directive: "Continue the fixture.",
          reason: "Test next worker.",
        });
        const nextId = String(next.sessionId);
        expect(nextId).not.toBe(f.session);
        f.repo.branches.set(`${REPO}:main`, base);
        board.pinSessionPublication(nextId, { expected: null, base });
        const request = {
          issueId: f.issueId,
          sessionId: nextId,
          branch: BRANCH,
          baseRef: "main",
          unpushedRefs: committed ? [ref] : [],
        };
        const dirty = path.join(work, "new.tmp");
        await writeFile(dirty, "do not overwrite");
        await expect(
          workspace.prepare(request, new AbortController().signal),
        ).rejects.toBeDefined();
        expect(await readFile(dirty, "utf8")).toBe("do not overwrite");
        expect(await git.retained(f.projectId, ref)).toBe(committed ? head : null);
        await rm(dirty);
        const result = await workspace.prepare(request, new AbortController().signal);
        expect(result.head).toBe(base);
        expect(result.runnerGeneration).not.toBe(generation);
        expect(testGit(work, "rev-parse", "HEAD")).toBe(base);
        expect(await readFile(path.join(work, "src/file.ts"), "utf8")).toBe("base\n");
        if (committed) {
          expect(board.listVerifiedRunnerCheckpoints(nextId)).toEqual([
            expect.objectContaining({ source: ref, sha: head, slot: 0 }),
          ]);
        }
      }
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  },
);

it.each([
  "committed",
  "base",
  "conflicting-ref",
  "changed-after-retain",
  "retry",
  "db-failure",
  "ref-readback",
  "budget-stop",
  "old-reset",
  "old-candidate",
  "owner-changed",
  "generation-changed",
  "timeout",
] as const)(
  "cancels only an exact stopped held write, retaining its checked ref without touching the worktree (%s)",
  async (mode) => {
    const f = await fixture();
    const { board, log, database } = f.engine;
    const generation = "10000000-0000-4000-8000-000000000000";
    const runnerOwner = "fixture-runner-owner";
    const head = mode === "base" ? BASE : CLEAN;
    board.pinSessionPublication(f.session, { expected: null, base: BASE });
    board.recordRunnerPreparation(f.projectId, f.session, f.issueId, runnerOwner, generation);
    stopProjectBudget(f.engine, f.projectId);
    database.sqlite
      .prepare(
        "INSERT INTO project_budget_stop_phase VALUES (?, 'cancel_requested', 'hard_threshold', 0, ?)",
      )
      .run(f.projectId, f.engine.clock.iso());
    requestRuntimeHold(log, f.projectId, f.session, true)?.();
    database.sqlite.prepare("DELETE FROM project_budget_stop WHERE project_id=?").run(f.projectId);
    const hold = database.sqlite
      .prepare(
        "SELECT cause_seq AS causeSeq, requested_at AS requestedAt,state FROM project_budget_session_hold WHERE session_id=?",
      )
      .get(f.session) as { causeSeq: number; requestedAt: string; state: "preserved" };
    const ref = `refs/cow/unpushed/${f.session}`;
    if (mode === "conflicting-ref") f.git.refs.set(ref, OTHER);
    if (mode === "retry") f.git.refs.set(ref, CLEAN);
    if (mode === "old-reset" || mode === "old-candidate") {
      f.git.refs.set(`refs/cow/${mode === "old-reset" ? "reset" : "candidate"}/${f.session}`, BASE);
      f.git.refs.set(ref, CLEAN);
    }
    const otherOwner = f.engine.addPerson({ handle: "other-owner", displayName: "Other Owner" });
    const deadline = new AbortController();
    if (mode === "timeout") vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(deadline.signal);
    const workspace = Object.assign(f.workspace, {
      preparationOwner: () => runnerOwner,
      budgetCancelCheck: async (_id: string, exact: string) => {
        expect(exact).toBe(generation);
        if (mode === "generation-changed" && f.git.refs.has(ref))
          throw new ToolFailure("conflict", "Generation changed.");
        return {
          head: mode === "changed-after-retain" && f.git.refs.has(ref) ? OTHER : head,
          dirty: false,
        };
      },
      budgetCancelBundle: async () => new Uint8Array([1]),
    });
    const git = Object.assign(f.git, { inspectTemporary: f.git.inspect.bind(f.git) });
    const retained = git.retained.bind(git);
    if (mode === "ref-readback") {
      vi.spyOn(git, "retained").mockImplementation(async (project, name) => {
        const value = await retained(project, name);
        return value === CLEAN ? OTHER : value;
      });
    }
    const finalize =
      mode === "db-failure"
        ? vi.spyOn(board, "finalizeSession").mockImplementationOnce(() => {
            throw Error("fixture transaction failure");
          })
        : undefined;
    if (["budget-stop", "owner-changed", "timeout"].includes(mode)) {
      vi.spyOn(git, "retained").mockImplementation(async (project, name) => {
        const value = await retained(project, name);
        if (value === CLEAN && name === ref) {
          if (mode === "budget-stop") stopProjectBudget(f.engine, f.projectId);
          if (mode === "owner-changed")
            database.sqlite
              .prepare("UPDATE project SET owner_id=? WHERE id=?")
              .run(otherOwner.id, f.projectId);
          if (mode === "timeout") deadline.abort();
        }
        return value;
      });
    }
    const finalizer = new WorkerFinalizer({
      board,
      log,
      workspace,
      git,
      repo: f.repo,
      ids: f.engine.ids,
      systemActorId: f.engine.system.id,
    });
    const result = await finalizer.cancelBudgetWrite(
      { id: f.projectId, sessionId: f.session, owner: f.ownerId, input: hold },
      async () => {},
    );
    const accepted = mode === "committed" || mode === "base" || mode === "retry";
    expect(result.ok).toBe(accepted);
    const row = board.getSession(f.session);
    expect(row?.state === "canceled").toBe(accepted);
    expect(row?.finalizedAt !== null).toBe(accepted);
    expect(f.git.refs.get(ref)).toBe(
      mode === "base" ? undefined : mode === "conflicting-ref" ? OTHER : CLEAN,
    );
    if (mode === "old-reset" || mode === "old-candidate") {
      expect(result).toEqual({ ok: false, reason: "previous_publication" });
      expect(
        f.git.refs.get(`refs/cow/${mode === "old-reset" ? "reset" : "candidate"}/${f.session}`),
      ).toBe(BASE);
    }
    if (accepted && mode !== "base") {
      expect(board.listUnpushed(f.issueId)).toEqual([{ issueId: f.issueId, ref, sha: CLEAN }]);
      const issue = board.getIssue(f.issueId);
      if (!issue) throw new Error("Fixture issue missing.");
      expect(board.protectsPreservedRefFromClosedCleanup(issue, ref, CLEAN)).toBe(true);
      expect(board.protectsPreservedRefFromClosedCleanup(issue, ref, OTHER)).toBe(false);
      board.updateIssue(f.issueId, { statusId: "done" }, boardMeta(f));
      await finalizer.cleanupClosed(f.issueId);
      expect(f.git.refs.get(ref)).toBe(CLEAN);
    } else expect(board.listUnpushed(f.issueId)).toEqual([]);
    expect(f.git.pushes).toEqual([]);
    expect(
      f.workspace.operations.every((op) => ["git-inspect", "close-quarantine"].includes(op)),
    ).toBe(true);
    if (mode === "db-failure" || mode === "ref-readback") {
      finalize?.mockRestore();
      vi.restoreAllMocks();
      const dir = await mkdtemp(path.join(tmpdir(), "cow-release-crash-"));
      scratch.push(dir);
      const databasePath = path.join(dir, "reopened.sqlite");
      await database.sqlite.backup(databasePath);
      await f.engine.close();
      const quiet = scriptedModel([]).model;
      const reopened = new Engine({
        databasePath,
        clock: f.clock,
        repo: f.repo,
        workers: new FakeWorkers(),
        models: { coordinator: { model: quiet }, orchestrator: { model: quiet } },
        defaults: { coordinator: "coordinator", orchestrator: "orchestrator" },
      });
      databases.push(reopened);
      const recovered = new WorkerFinalizer({
        board: reopened.board,
        log: reopened.log,
        workspace,
        git,
        repo: f.repo,
        ids: reopened.ids,
        systemActorId: reopened.system.id,
      });
      await recovered.recover();
      expect(reopened.board.getSession(f.session)?.finalizedAt).toBeNull();
      expect(
        await recovered.cancelBudgetWrite(
          { id: f.projectId, sessionId: f.session, owner: f.ownerId, input: hold },
          async () => {},
        ),
      ).toMatchObject({ ok: true });
      expect(reopened.board.getSession(f.session)?.state).toBe("canceled");
    }
  },
);

it("routes owner-only held write cancellation through the API exactly once", async () => {
  const workspace = new TestWorkspace();
  const git = new TestGit(new FakeRepo(), workspace.operations);
  const generation = "10000000-0000-4000-8000-000000000000";
  const runnerOwner = "fixture-runner-owner";
  const entered = deferred<void>();
  const proceed = deferred<void>();
  let checks = 0;
  Object.assign(workspace, {
    preparationOwner: () => runnerOwner,
    budgetCancelCheck: async () => {
      if (++checks === 1) {
        entered.resolve();
        await proceed.promise;
      }
      return { head: CLEAN, dirty: false };
    },
    budgetCancelBundle: async () => new Uint8Array([1]),
  });
  Object.assign(git, { inspectTemporary: git.inspect.bind(git) });
  const f = setup({ finalization: { workspace, git } });
  databases.push(f.engine);
  const { board, log, database } = f.engine;
  const { call } = await openThread(f);
  const issue = await ok(f, call, "issue_save", {
    title: "Held fixture",
    spec: { allowedPaths: ["src/**"] },
  });
  const started = await ok(f, call, "worker_call", {
    issueId: issue.id,
    role: "worker",
    branchSlug: "ship",
    directive: "Implement.",
    reason: "Test.",
  });
  const sessionId = String(started.sessionId);
  board.pinSessionPublication(sessionId, { expected: null, base: BASE });
  board.recordRunnerPreparation(f.projectId, sessionId, String(issue.id), runnerOwner, generation);
  stopProjectBudget(f.engine, f.projectId);
  database.sqlite
    .prepare(
      "INSERT INTO project_budget_stop_phase VALUES (?, 'cancel_requested', 'hard_threshold', 0, ?)",
    )
    .run(f.projectId, f.engine.clock.iso());
  requestRuntimeHold(log, f.projectId, sessionId, true)?.();
  database.sqlite.prepare("DELETE FROM project_budget_stop WHERE project_id=?").run(f.projectId);
  const hold = database.sqlite
    .prepare(
      "SELECT cause_seq AS causeSeq, requested_at AS requestedAt,state FROM project_budget_session_hold WHERE session_id=?",
    )
    .get(sessionId);
  const outsider = f.engine.addPerson({ handle: "outsider", displayName: "Outsider" });
  const api = createApi(f.engine, {
    tokens: [
      { token: "owner", personId: f.ownerId },
      { token: "outsider", personId: outsider.id },
    ],
  });
  const send = (token: string, project = f.projectId) =>
    api.request(`/api/projects/${project}/budget/held/${sessionId}/cancel`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify(hold),
    });
  expect((await send("outsider")).status).toBe(403);
  const other = f.engine.createProject({ key: "OTHER", name: "Other", ownerId: f.ownerId });
  expect((await send("owner", other.id)).status).toBe(409);
  const one = send("owner");
  try {
    await entered.promise;
    const two = await send("owner");
    expect(two.status).toBe(409);
    expect(await two.json()).toMatchObject({ reason: "cancel_in_progress" });
  } finally {
    proceed.resolve();
  }
  const response = await one;
  expect(response.status).toBe(200);
  expect((await response.json()).heldSessions).toEqual([]);
  expect((await send("owner")).status).toBe(409);
  expect(board.getSession(sessionId)).toMatchObject({ state: "canceled", headSha: null });
  expect(board.listUnpushed(String(issue.id))).toMatchObject([{ sha: CLEAN }]);
  expect(git.pushes).toEqual([]);
});
