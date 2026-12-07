import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { createApi } from "../src/api/app.js";
import type { ChangeMeta } from "../src/board.js";
import { ReadOwnership } from "../src/db/read-ownership.js";
import {
  Engine,
  EngineGit,
  type EngineOptions,
  type FinalizationGit,
  type FinalizationWorkspace,
  WorkerFinalizer,
} from "../src/engine.js";
import { effectKey } from "../src/repositories/tools.js";
import { ToolFailure } from "../src/tools/errors.js";
import { assertPreservedDiscardRollbackReady } from "../src/workers/discard-rollback.js";
import { ok, openThread, scriptedModel, setup, testRole } from "./helpers.js";

const COMMIT = "a".repeat(40);
const MOVED = "b".repeat(40);
const BRANCH = "cow/preserved";
const engines: Engine[] = [];
const directories: string[] = [];

afterEach(async () => {
  for (const engine of engines.splice(0)) engine.close();
  for (const dir of directories.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function fixture({
  threadless = false,
  hasProof = true,
  recoverableGit = false,
}: {
  threadless?: boolean;
  hasProof?: boolean;
  recoverableGit?: boolean;
} = {}) {
  const refs = new Map<string, string>();
  let present = true;
  const noOperation = async () => {};
  const dropExpected = vi.fn(async (_project: string, ref: string, sha: string) => {
    if (refs.get(ref) !== sha) throw new ToolFailure("conflict", "The Git ref moved.");
    refs.delete(ref);
  });
  const drop = vi.fn(async (_project: string, ref: string) => {
    refs.delete(ref);
  });
  const retained = vi.fn<FinalizationGit["retained"]>(
    async (_project, ref) => refs.get(ref) ?? null,
  );
  const receipts = new Map<string, string>();
  const dropExpectedWithReceipt = vi.fn<NonNullable<FinalizationGit["dropExpectedWithReceipt"]>>(
    async (_project, ref, sha, receipt, verifyOnly) => {
      if (verifyOnly) {
        if (refs.has(ref) || receipts.get(receipt) !== sha)
          throw new ToolFailure("conflict", "No exact deletion proof.");
      } else {
        if (refs.get(ref) !== sha) throw new ToolFailure("conflict", "The Git ref moved.");
        refs.delete(ref);
        receipts.set(receipt, sha);
      }
    },
  );
  const git: FinalizationGit = {
    inspect: async () => {
      throw new Error("not used");
    },
    seed: async () => new Uint8Array(),
    retained,
    drop,
    dropExpected,
    ...(recoverableGit
      ? {
          dropExpectedWithReceipt,
          clearDeletionReceipt: async (_project: string, key: string) => {
            receipts.delete(key);
          },
        }
      : {}),
    isAncestor: async () => false,
    retainCheckpoint: noOperation,
  };
  const discardPreparation = vi.fn(async () => {
    present = false;
  });
  const running = vi.fn(async () => 0);
  const preparationAbsent = vi.fn(async () => !present);
  const workspace: FinalizationWorkspace = {
    prepare: async () => ({ head: COMMIT }),
    discardPreparation,
    call: async () => ({}),
    stopAll: async () => ({ stopped: 0 }),
    inspect: async () => (present ? { branch: BRANCH, head: COMMIT, dirtyPaths: [] } : null),
    running,
    ...(hasProof ? { preparationAbsent } : {}),
    discard: async () => [],
    bundle: async () => new Uint8Array(),
    restore: noOperation,
  };
  const dir = await mkdtemp(path.join(tmpdir(), "cow-preserved-"));
  directories.push(dir);
  const databasePath = path.join(dir, "engine.db");
  const s = setup({ databasePath, finalization: { workspace, git } });
  engines.push(s.engine);
  const { call } = await openThread(s);
  const meta: ChangeMeta & { projectId: string } = {
    actor: { id: s.ownerId, kind: "human" },
    trust: "principal",
    threadId: call.threadId,
    projectId: s.projectId,
  };
  const board = s.engine.board;
  const issue = board.createIssue(
    {
      projectId: s.projectId,
      title: "Preserved",
      threadId: threadless ? null : call.threadId,
    },
    meta,
  );
  const session = board.createSession(
    {
      issueId: issue.id,
      workerId: s.workerId,
      roleId: "worker",
      model: "worker",
      effort: null,
      trigger: "worker_call",
      directiveCommentId: null,
      branch: BRANCH,
      state: "complete",
      writes: true,
    },
    meta,
  );
  const ref = `refs/cow/unpushed/${session.id}`;
  refs.set(ref, COMMIT);
  board.recordUnpushed(issue.id, ref, COMMIT);
  board.finalizeSession(session.id, meta);
  s.engine.log.append({
    ...meta,
    type: "session.push_deferred",
    payload: { issueId: issue.id, sessionId: session.id, ref, reason: "push_not_confirmed" },
  });
  const ownerToken = randomUUID();
  const apiFor = (engine: Engine) =>
    createApi(engine, { tokens: [{ token: ownerToken, personId: s.ownerId }] });
  let app = apiFor(s.engine);
  const base = `/api/issues/${issue.id}/preserved-refs`;
  const request = (suffix = "", data?: object) =>
    app.request(base + suffix, {
      method: data === undefined ? "GET" : "POST",
      headers: { Authorization: `Bearer ${ownerToken}`, "Content-Type": "application/json" },
      ...(data === undefined ? {} : { body: JSON.stringify(data) }),
    });

  async function open() {
    const response = await request("/decisions", { ref, sha: COMMIT });
    expect(response.status).toBe(201);
    const { decisionId } = (await response.json()) as { decisionId: string };
    return `/decisions/${decisionId}`;
  }

  function restart({
    connect = true,
    recoverEphemeralReadRuntime,
    stopRecoveredRead,
  }: { connect?: boolean } & Pick<
    EngineOptions,
    "recoverEphemeralReadRuntime" | "stopRecoveredRead"
  > = {}) {
    s.engine.close();
    engines.splice(engines.indexOf(s.engine), 1);
    const quiet = scriptedModel([]).model;
    const engine = new Engine({
      databasePath,
      recoverEphemeralReadRuntime,
      stopRecoveredRead,
      ...(connect ? { finalization: { workspace, git } } : {}),
      repo: s.repo,
      workers: s.workers,
      clock: s.clock,
      models: { coordinator: { model: quiet }, orchestrator: { model: quiet } },
      defaults: { coordinator: "coordinator", orchestrator: "orchestrator" },
    });
    engines.push(engine);
    app = apiFor(engine);
    return engine;
  }

  const finalizer = new WorkerFinalizer({
    board,
    log: s.engine.log,
    ids: s.engine.ids,
    workspace,
    git,
    repo: s.repo,
    systemActorId: s.engine.system.id,
  });
  return {
    ...s,
    call,
    apiFor,
    ownerToken,
    meta,
    databasePath,
    retained,
    running,
    removeFixtureWorkspace: () => {
      present = false;
    },
    finalizer,
    issue,
    session,
    ref,
    refs,
    request,
    open,
    restart,
    drop,
    dropExpected,
    dropExpectedWithReceipt,
    receipts,
    discardPreparation,
    preparationAbsent,
  };
}

it("lists issue, branch, SHA and reason; requires owner selection before a compare-delete", async () => {
  const f = await fixture();
  const response = await f.request();
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({
    refs: [
      {
        issueId: f.issue.id,
        ref: f.ref,
        sha: COMMIT,
        branch: BRANCH,
        reason: "push_not_confirmed",
        canDiscard: true,
        decision: null,
      },
    ],
  });
  const card = await f.open();
  expect(await f.open()).toBe(card);
  expect((await f.request(`${card}/execute`, {})).status).toBe(403);
  expect((await f.request(`${card}/answer`, { chosen: 1 })).status).toBe(200);
  expect(await (await f.request(`${card}/execute`, {})).json()).toEqual({ discarded: true });
  expect(await (await f.request(`${card}/execute`, {})).json()).toEqual({ discarded: true });
  expect(f.dropExpected).toHaveBeenCalledExactlyOnceWith(f.projectId, f.ref, COMMIT);
  expect(f.discardPreparation).toHaveBeenCalledExactlyOnceWith(f.session.id);
  expect(f.drop).not.toHaveBeenCalled();
  expect(await (await f.request()).json()).toEqual({ refs: [] });
  const audit = f.engine.log.list({ projectId: f.projectId, types: ["decision.executed"] });
  expect(audit).toHaveLength(1);
  expect(audit[0]?.line).toMatchObject({
    trust: "principal",
    actor: { kind: "human", id: f.ownerId },
    payload: { ref: f.ref, sha: COMMIT, issueId: f.issue.id },
  });
});

it("refuses direct execution and leaves a moved ref and its workspace intact", async () => {
  const f = await fixture();
  expect((await f.request("/decisions/unknown/execute", {})).status).toBe(404);
  const card = await f.open();
  expect((await f.request(`${card}/answer`, { chosen: 1 })).status).toBe(200);
  f.refs.set(f.ref, MOVED);
  expect((await f.request(`${card}/execute`, {})).status).toBe(409);
  expect(f.refs.get(f.ref)).toBe(MOVED);
  expect(f.dropExpected).not.toHaveBeenCalled();
  expect(f.discardPreparation).not.toHaveBeenCalled();
  expect(f.engine.board.listUnpushed(f.issue.id)).toHaveLength(1);
});

it("does not delete the workspace when a restart cannot prove the exact ref deletion", async () => {
  const f = await fixture();
  const card = await f.open();
  expect((await f.request(`${card}/answer`, { chosen: 1 })).status).toBe(200);
  f.dropExpected.mockImplementationOnce(async () => {
    f.refs.delete(f.ref);
    throw new ToolFailure("upstream", "The local result was not delivered in the fixture.");
  });
  expect((await f.request(`${card}/execute`, {})).status).toBe(502);
  expect(f.engine.board.listUnpushed(f.issue.id)).toHaveLength(1);
  const restarted = f.restart();
  await restarted.idle();
  expect((await f.request(`${card}/execute`, {})).status).toBe(409);
  expect(f.dropExpected).toHaveBeenCalledTimes(1);
  expect(f.discardPreparation).not.toHaveBeenCalled();
  expect(restarted.board.listUnpushed(f.issue.id)).toHaveLength(1);
});

it.each(["worker cleanup", "missing listing"] as const)(
  "keeps an unconfirmed owner discard unresolved after %s",
  async (caseName) => {
    const f = await fixture();
    const card = await f.open();
    const id = card.split("/").at(-1) ?? "";
    expect((await f.request(`${card}/answer`, { chosen: 1 })).status).toBe(200);
    f.dropExpected.mockImplementationOnce(async () => {
      f.refs.delete(f.ref);
      throw new ToolFailure("upstream", "The local result was not delivered in the fixture.");
    });
    expect((await f.request(`${card}/execute`, {})).status).toBe(502);
    const board = f.engine.board;
    if (f.issue.teamId === null) throw new Error("fixture team missing");
    const done = board
      .listStatuses(f.projectId, f.issue.teamId)
      .find((status) => status.type === "completed");
    if (done === undefined) throw new Error("fixture completion status missing");
    board.updateIssue(f.issue.id, { statusId: done.id }, f.meta);
    await f.finalizer.cleanupClosed(f.issue.id);
    expect(board.getDecision(id)).toMatchObject({ status: "answered", execution: null });
    const listed = await (await f.request()).json();
    expect(listed).toMatchObject({ refs: [{ ref: f.ref, decision: { id, status: "answered" } }] });
    expect(() =>
      board.setProjectRepository(f.projectId, { repo: "acme/app", baseBranch: "new-base" }),
    ).toThrow(/repository decisions or effect claims/);
    if (caseName === "missing listing") board.clearUnpushed(f.issue.id, [f.ref]);
    expect((await f.request(`${card}/execute`, {})).status).toBe(409);
    expect(board.getDecision(id)).toMatchObject({ status: "answered", execution: null });
    expect(f.discardPreparation).not.toHaveBeenCalled();
    expect(f.drop).not.toHaveBeenCalled();
    expect(f.dropExpected).toHaveBeenCalledTimes(1);
    expect(
      f.engine.log.list({ projectId: f.projectId, types: ["decision.no_effect"] }),
    ).toHaveLength(0);
    expect(
      f.engine.log.list({ projectId: f.projectId, types: ["decision.executed"] }),
    ).toHaveLength(0);
  },
);

it("refuses to discard when a card was answered Keep", async () => {
  const f = await fixture();
  const card = await f.open();
  expect((await f.request(`${card}/answer`, { chosen: 0 })).status).toBe(200);
  expect((await f.request(`${card}/answer`, { chosen: 1 })).status).toBe(409);
  expect((await f.request(`${card}/execute`, {})).status).toBe(403);
  expect(f.refs.get(f.ref)).toBe(COMMIT);
  expect(f.discardPreparation).not.toHaveBeenCalled();
});

it("uses Git's atomic old SHA check on the exact local ref", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "cow-preserved-git-"));
  directories.push(dir);
  const project = "prj_00000000000000000000000001";
  const vault = path.join(dir, "vault", project);
  const ref = "refs/cow/unpushed/ses_00000000000000000000000001";
  const unrelated = "refs/cow/unpushed/ses_00000000000000000000000002";
  await mkdir(vault, { recursive: true });
  const run = (args: string[], input?: string) =>
    execFileSync(
      "git",
      [
        "--git-dir",
        vault,
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@example.test",
        "-c",
        "commit.gpgSign=false",
        ...args,
      ],
      { ...(input === undefined ? {} : { input }), encoding: "utf8" },
    ).trim();
  run(["init", "--bare", "--template=", "--object-format=sha1"]);
  const tree = run(["mktree"], "");
  const actual = run(["commit-tree", tree], "Generated fixture\n");
  run(["update-ref", ref, actual]);
  run(["update-ref", unrelated, actual]);
  const git = new EngineGit({ dataRoot: dir });
  await expect(git.dropExpected(project, ref, MOVED)).rejects.toMatchObject({
    error: { code: "conflict" },
  });
  expect(await git.retained(project, ref)).toBe(actual);
  const receipt = "fixture-approval";
  await expect(
    git.dropExpectedWithReceipt(project, ref, actual, receipt, true),
  ).rejects.toMatchObject({ error: { code: "conflict" } });
  await git.dropExpectedWithReceipt(project, ref, actual, receipt, false);
  expect(await git.retained(project, ref)).toBeNull();
  expect(await git.retained(project, unrelated)).toBe(actual);
  await git.dropExpectedWithReceipt(project, ref, actual, receipt, true);
  await expect(
    git.dropExpectedWithReceipt(project, ref, actual, "different", true),
  ).rejects.toMatchObject({ error: { code: "conflict" } });
  await git.clearDeletionReceipt(project, receipt, actual);
  await expect(
    git.dropExpectedWithReceipt(project, ref, actual, receipt, true),
  ).rejects.toMatchObject({ error: { code: "conflict" } });
});

it("unblocks a thread when its last card is answered without creating an agent turn", async () => {
  const f = await fixture();
  const { decisionId } = await ok(f, f.call, "decision_request", {
    question: "Which approach?",
    options: [
      { label: "A", consequence: "First" },
      { label: "B", consequence: "Second" },
    ],
    recommended: 0,
  });
  const card = await f.open();
  const thread = f.call.threadId;
  if (thread === null) throw new Error("fixture thread missing");
  expect(f.engine.board.getThread(thread)?.status).toBe("blocked");
  f.engine.answerDecision(String(decisionId), f.ownerId, 0);
  await f.engine.idle();
  expect(f.engine.board.getThread(thread)?.status).toBe("blocked");
  const agentAnswers = f.engine.log.list({ threadId: thread, types: ["message.decision.answer"] });
  expect((await f.request(`${card}/answer`, { chosen: 0 })).status).toBe(200);
  await f.engine.idle();
  expect(f.engine.board.getThread(thread)?.status).toBe("working");
  expect(f.engine.log.list({ threadId: thread, types: ["message.decision.answer"] })).toEqual(
    agentAnswers,
  );
});

it.each(["worker cleanup", "absent row"] as const)(
  "closes an approved but unexecuted discard after %s and releases repository changes",
  async (source) => {
    const f = await fixture();
    const card = await f.open();
    const id = card.split("/").at(-1) ?? "";
    expect((await f.request(`${card}/answer`, { chosen: 1 })).status).toBe(200);
    const board = f.engine.board;
    const change = () =>
      board.setProjectRepository(f.projectId, { repo: "acme/app", baseBranch: "new-base" });
    expect(change).toThrow(/repository decisions or effect claims/);
    if (source === "worker cleanup") {
      if (f.issue.teamId === null) throw new Error("fixture team missing");
      const done = board
        .listStatuses(f.projectId, f.issue.teamId)
        .find((status) => status.type === "completed");
      if (done === undefined) throw new Error("fixture completion status missing");
      board.updateIssue(f.issue.id, { statusId: done.id }, f.meta);
      await f.finalizer.cleanupClosed(f.issue.id);
      expect(board.getDecision(id)?.status).toBe("withdrawn");
      expect(f.drop).toHaveBeenCalledExactlyOnceWith(f.projectId, f.ref);
    } else {
      board.clearUnpushed(f.issue.id, [f.ref]);
      f.refs.delete(f.ref);
      expect(board.getDecision(id)?.status).toBe("answered");
      expect(change).toThrow(/repository decisions or effect claims/);
    }
    expect(await (await f.request(`${card}/execute`, {})).json()).toEqual({
      discarded: false,
      alreadyCleared: true,
    });
    expect(await (await f.request(`${card}/execute`, {})).json()).toEqual({
      discarded: false,
      alreadyCleared: true,
    });
    expect(board.getDecision(id)).toMatchObject({
      status: "withdrawn",
      executedAt: null,
      execution: {
        ok: false,
        outcome: "no_effect",
        detail: { reason: "preserved_ref_already_cleared" },
      },
    });
    expect(change).not.toThrow();
    expect(f.dropExpected).not.toHaveBeenCalled();
    expect(f.discardPreparation).not.toHaveBeenCalled();
    expect(
      f.engine.log.list({ projectId: f.projectId, types: ["decision.no_effect"] }),
    ).toHaveLength(1);
    expect(
      f.engine.log.list({ projectId: f.projectId, types: ["decision.executed"] }),
    ).toHaveLength(0);
  },
);

it("creates a durable decision thread on demand for a threadless issue without waking an agent", async () => {
  const f = await fixture({ threadless: true });
  expect(f.issue.threadId).toBeNull();
  expect((await (await f.request()).json()).refs).toMatchObject([{ canDiscard: true }]);
  expect((await f.request("/decisions", { ref: f.ref, sha: MOVED })).status).toBe(409);
  expect(f.engine.board.getIssue(f.issue.id)?.threadId).toBeNull();
  const card = await f.open();
  const linked = f.engine.board.getIssue(f.issue.id)?.threadId;
  expect(linked).toBeDefined();
  expect(linked).not.toBe(f.call.threadId);
  expect(await f.open()).toBe(card);
  expect((await f.request(`${card}/answer`, { chosen: 1 })).status).toBe(200);
  expect(await (await f.request(`${card}/execute`, {})).json()).toEqual({ discarded: true });
  expect(f.engine.log.list({ types: ["message.thread.open"] })).toHaveLength(1);
});

function seedInterruptedRead(
  f: Awaited<ReturnType<typeof fixture>>,
  evidence:
    | "session.started"
    | "session.preparing"
    | "session.prepared"
    | "active"
    | null = "session.preparing",
  fenced = true,
) {
  const { engine, projectId, issue, clock } = f;
  const worker = engine.addWorker(testRole("explore"));
  const read = engine.board.createSession(
    {
      issueId: issue.id,
      workerId: worker.id,
      roleId: "explore",
      model: "test-model",
      effort: null,
      state: evidence === "active" ? "active" : "pending",
      trigger: "delegate",
      directiveCommentId: null,
      branch: null,
      writes: false,
      runtime: "ephemeral_read",
    },
    { ...f.meta, threadId: null },
  );
  const original = new ReadOwnership(engine.database.sqlite, "original-fixture", () => clock.now());
  expect(original.claim({ projectId, roleId: read.roleId, sessionId: read.id })).toBeDefined();
  const payload = { issueId: issue.id, sessionId: read.id };
  const meta = {
    projectId,
    threadId: null,
    actor: { kind: "worker" as const, id: worker.id },
    trust: "relay" as const,
  };
  const owned = engine.log.append({
    ...meta,
    type: "session.read_runtime_owned",
    payload: { ...payload, workspaceEntryFenced: fenced },
  });
  if (evidence !== null && evidence !== "active")
    engine.log.append({ ...meta, type: evidence, payload, causedBy: owned.id });
  return { payload, key: { sessionId: read.id, generation: 2, checkpoint: 0 }, worker };
}

function readRecoveryRequest(f: Awaited<ReturnType<typeof fixture>>, engine: Engine) {
  const app = f.apiFor(engine);
  const url = `/api/projects/${f.projectId}/read-recovery`;
  const headers = { Authorization: `Bearer ${f.ownerToken}`, "Content-Type": "application/json" };
  return {
    get: () => app.request(url, { headers }),
    choose: (key: ReturnType<typeof seedInterruptedRead>["key"]) =>
      app.request(`${url}/choice`, {
        method: "POST",
        headers,
        body: JSON.stringify({ ...key, choice: "continue" }),
      }),
  };
}

it.each([null, "session.read_stop_pending", "session.cleanup_failed"] as const)(
  "retains a historical stop after opening the discard thread, unless superseded by %s",
  async (blocker) => {
    const f = await fixture({ threadless: true });
    const { key, payload, worker } = seedInterruptedRead(f);
    const stop = vi.fn(async () => {});
    const engine = f.restart({ stopRecoveredRead: stop });
    await engine.idle();
    expect(stop).toHaveBeenCalledExactlyOnceWith(
      key.sessionId,
      f.issue.id,
      expect.any(AbortSignal),
    );
    const request = readRecoveryRequest(f, engine);
    expect(await (await request.get()).json()).toMatchObject({
      batches: [{ tickets: [{ ...key, threadId: null, stopConfirmed: true }] }],
    });
    await f.open();
    const threadId = engine.board.getIssue(f.issue.id)?.threadId;
    expect(typeof threadId).toBe("string");
    expect(await (await request.get()).json()).toMatchObject({
      batches: [{ tickets: [{ ...key, threadId, stopConfirmed: true }] }],
    });
    if (blocker !== null) {
      engine.log.append({
        projectId: f.projectId,
        threadId: null,
        actor:
          blocker === "session.cleanup_failed"
            ? { kind: "worker", id: worker.id }
            : { kind: "system", id: engine.system.id },
        trust: "relay",
        type: blocker,
        payload,
      });
      expect(await (await request.get()).json()).toMatchObject({
        batches: [{ tickets: [{ ...key, stopConfirmed: false }] }],
      });
    }
    expect((await request.choose(key)).status).toBe(blocker === null ? 200 : 409);
    expect(f.dropExpected).not.toHaveBeenCalled();
    expect(f.workers.started).toEqual([]);
  },
);

it("stages Runner recovery before closing ephemeral reads and only accepts continue after stop", async () => {
  const f = await fixture({ threadless: true });
  const { key } = seedInterruptedRead(f);
  let confirm = () => {};
  const gate = new Promise<void>((resolve) => {
    confirm = resolve;
  });
  const stop = vi.fn(() => gate);
  const engine = f.restart({ recoverEphemeralReadRuntime: true, stopRecoveredRead: stop });
  const request = readRecoveryRequest(f, engine);
  try {
    expect(engine.board.getSession(key.sessionId)?.state).toBe("pending");
    expect((await request.choose(key)).status).toBe(409);
    expect(stop).toHaveBeenCalledExactlyOnceWith(
      key.sessionId,
      f.issue.id,
      expect.any(AbortSignal),
    );
  } finally {
    confirm();
  }
  await engine.idle();
  expect(engine.board.getSession(key.sessionId)?.state).toBe("error");
  expect(await (await request.get()).json()).toMatchObject({
    batches: [{ tickets: [{ ...key, stopConfirmed: true }] }],
  });
  expect((await request.choose(key)).status).toBe(200);
  expect(f.workers.started).toEqual([]);
});

it.each([
  [null, true, true],
  [null, false, false],
  ["session.started", true, false],
  ["session.preparing", true, false],
  ["session.prepared", true, false],
  ["active", true, false],
] as const)(
  "without an authenticated handler, evidence %s and fence %s confirm non-entry: %s",
  async (evidence, fenced, confirmed) => {
    const f = await fixture({ threadless: true });
    const { key, worker } = seedInterruptedRead(f, evidence, fenced);
    const open = ["pending", "active", "awaitingInput"] as const;
    expect(f.engine.board.countSessions(worker.id, [...open])).toBe(1);
    const engine = f.restart({ connect: false, recoverEphemeralReadRuntime: true });
    await engine.idle();
    expect(engine.board.getSession(key.sessionId)?.state).toBe("error");
    expect(engine.board.countSessions(worker.id, [...open])).toBe(0);
    const events = engine.log.list({
      projectId: f.projectId,
      sessionId: key.sessionId,
      types: [
        "session.read_runtime_lost",
        "session.read_runtime_interrupted",
        "session.read_stop_blocked_no_stop_handler",
      ],
    });
    expect(events).toHaveLength(1);
    expect(events[0]?.line).toMatchObject(
      confirmed
        ? { type: "session.read_runtime_lost", payload: { confirmedBy: "workspace_not_entered" } }
        : { type: "session.read_runtime_interrupted" },
    );
    const request = readRecoveryRequest(f, engine);
    expect(await (await request.get()).json()).toMatchObject({
      batches: [{ tickets: [{ ...key, status: "awaiting_approval", stopConfirmed: confirmed }] }],
    });
    expect((await request.choose(key)).status).toBe(confirmed ? 200 : 409);
    expect(f.workers.started).toEqual([]);
  },
);

it("omits pending and completed discard receipts from new write-session checkpoints, not the retry list", async () => {
  const f = await fixture();
  const board = f.engine.board;
  const pending = f.ref;
  const removed = "refs/cow/unpushed/ses_00000000000000000000000001";
  const healthy = "refs/cow/unpushed/ses_00000000000000000000000002";
  const card = await f.open();
  expect((await f.request(`${card}/answer`, { chosen: 1 })).status).toBe(200);
  f.dropExpected.mockImplementationOnce(async () => {
    f.refs.delete(pending);
    throw new ToolFailure("upstream", "lost compare-delete response");
  });
  expect((await f.request(`${card}/execute`, {})).status).toBe(502);
  for (const ref of [removed, healthy]) board.recordUnpushed(f.issue.id, ref, COMMIT);
  f.refs.set(healthy, COMMIT);
  const completed = effectKey("preserved-ref-discard", f.projectId, f.issue.id, removed, COMMIT);
  board.claimExternal(completed, "fixture");
  board.finishExternal(completed, { discarded: true });

  expect((await (await f.request()).json()).refs).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        ref: pending,
        decision: { id: card.split("/").at(-1), status: "answered" },
      }),
    ]),
  );
  await ok(f, f.call, "worker_call", {
    issueId: f.issue.id,
    role: "worker",
    model: "test-model",
    branchSlug: "checkpoint",
    directive: "Check the fixture.",
    reason: "Requested.",
  });
  expect(f.workers.started.at(-1)?.unpushedRefs).toEqual([healthy]);
  expect(board.listWorkerCheckpoints(f.issue)).toEqual([
    { issueId: f.issue.id, ref: healthy, sha: COMMIT },
  ]);
});

it("permits only DB-only retries during a write session, even across a lost cleanup acknowledgement", async () => {
  const f = await fixture();
  const card = await f.open();
  expect((await f.request(`${card}/answer`, { chosen: 1 })).status).toBe(200);
  f.discardPreparation.mockRejectedValueOnce(new ToolFailure("upstream", "workspace not cleaned"));
  expect((await f.request(`${card}/execute`, {})).status).toBe(502);
  expect(f.refs.has(f.ref)).toBe(false);
  expect(() => assertPreservedDiscardRollbackReady(f.databasePath)).toThrow(/unresolved/);
  expect(f.dropExpected.mock.invocationCallOrder[0]).toBeLessThan(
    f.discardPreparation.mock.invocationCallOrder[0] ?? 0,
  );
  const restarted = f.restart();
  await restarted.idle();
  restarted.board.createSession(
    {
      issueId: f.issue.id,
      workerId: f.workerId,
      roleId: "worker",
      model: "worker",
      effort: null,
      trigger: "worker_call",
      directiveCommentId: null,
      branch: "cow/new",
      state: "active",
      writes: true,
    },
    f.meta,
  );
  expect((await f.request(`${card}/execute`, {})).status).toBe(409);
  expect(f.discardPreparation).toHaveBeenCalledTimes(1);
  f.removeFixtureWorkspace();
  f.running.mockResolvedValueOnce(1);
  expect((await f.request(`${card}/execute`, {})).status).toBe(409);
  expect(() => assertPreservedDiscardRollbackReady(f.databasePath)).toThrow(/unresolved/);
  expect(await (await f.request(`${card}/execute`, {})).json()).toEqual({ discarded: true });
  expect(f.dropExpected).toHaveBeenCalledTimes(1);
  expect(f.discardPreparation).toHaveBeenCalledTimes(1);
});

it("does not record workspace_removed on a missing worktree without runner generation proof", async () => {
  const f = await fixture();
  const card = await f.open();
  expect((await f.request(`${card}/answer`, { chosen: 1 })).status).toBe(200);
  f.removeFixtureWorkspace();
  f.preparationAbsent.mockResolvedValueOnce(false);
  expect((await f.request(`${card}/execute`, {})).status).toBe(409);
  expect(() => assertPreservedDiscardRollbackReady(f.databasePath)).toThrow(/unresolved/);
  expect(f.discardPreparation).not.toHaveBeenCalled();
  expect(f.preparationAbsent).toHaveBeenCalledExactlyOnceWith(f.session.id);
  expect(await (await f.request(`${card}/execute`, {})).json()).toEqual({ discarded: true });
  expect(f.dropExpected).toHaveBeenCalledOnce();
  expect(f.discardPreparation).not.toHaveBeenCalled();
});

it("preserves the workspace when an absent Git ref has only a pending claim", async () => {
  const f = await fixture();
  const card = await f.open();
  expect((await f.request(`${card}/answer`, { chosen: 1 })).status).toBe(200);
  f.dropExpected.mockRejectedValueOnce(
    new ToolFailure("upstream", "Fixture operation did not settle."),
  );
  expect((await f.request(`${card}/execute`, {})).status).toBe(502);
  f.refs.delete(f.ref);
  expect((await f.request(`${card}/execute`, {})).status).toBe(409);
  expect(f.discardPreparation).not.toHaveBeenCalled();
  expect(f.dropExpected).toHaveBeenCalledOnce();
});

it("makes no workspace mutation when the ref moves at the Git CAS", async () => {
  const f = await fixture();
  const card = await f.open();
  expect((await f.request(`${card}/answer`, { chosen: 1 })).status).toBe(200);
  f.dropExpected.mockImplementationOnce(async () => {
    f.refs.set(f.ref, MOVED);
    throw new ToolFailure("conflict", "The ref moved at CAS.");
  });
  expect((await f.request(`${card}/execute`, {})).status).toBe(409);
  expect(f.refs.get(f.ref)).toBe(MOVED);
  expect(f.discardPreparation).not.toHaveBeenCalled();
});

it("keeps a closed issue's exact ref while its decision-only thread is opened and after Keep", async () => {
  const f = await fixture({ threadless: true });
  const board = f.engine.board;
  if (f.issue.teamId === null) throw new Error("fixture team missing");
  const done = board
    .listStatuses(f.projectId, f.issue.teamId)
    .find((status) => status.type === "completed");
  if (done === undefined) throw new Error("fixture completion status missing");

  // Close without a listing, then model a local checkpoint discovered afterwards.
  board.clearUnpushed(f.issue.id, [f.ref]);
  board.updateIssue(f.issue.id, { statusId: done.id }, f.meta);
  await f.engine.idle();
  await f.finalizer.cleanupClosed(f.issue.id);
  board.recordUnpushed(f.issue.id, f.ref, COMMIT);

  const card = await f.open();
  expect(board.getIssue(f.issue.id)?.threadId).not.toBeNull();
  await f.engine.idle();
  await f.finalizer.cleanupClosed(f.issue.id);
  expect(f.drop).not.toHaveBeenCalled();
  expect(f.refs.get(f.ref)).toBe(COMMIT);
  expect((await f.request(`${card}/answer`, { chosen: 0 })).status).toBe(200);

  const other = "refs/cow/unpushed/ses_00000000000000000000000003";
  f.refs.set(other, MOVED);
  board.recordUnpushed(f.issue.id, other, MOVED);
  await f.finalizer.cleanupClosed(f.issue.id);
  expect(f.drop).toHaveBeenCalledExactlyOnceWith(f.projectId, other);
  expect(f.refs.get(f.ref)).toBe(COMMIT);
  expect(board.listUnpushed(f.issue.id)).toMatchObject([{ ref: f.ref, sha: COMMIT }]);
});

it.each(["disabled ports", "moved after interrupted discard"] as const)(
  "lets only the owner retire an approved discard with %s, opening rollback and only its repository gate",
  async (mode) => {
    const f = await fixture();
    const card = await f.open();
    expect((await f.request(`${card}/answer`, { chosen: 1 })).status).toBe(200);
    if (mode === "moved after interrupted discard") {
      f.dropExpected.mockRejectedValueOnce(new ToolFailure("upstream", "unknown CAS result"));
      expect((await f.request(`${card}/execute`, {})).status).toBe(502);
      f.refs.set(f.ref, MOVED);
      expect((await f.request(`${card}/execute`, {})).status).toBe(409);
    }
    const engine = f.restart({ connect: mode !== "disabled ports" });
    const board = engine.board;
    expect(() => assertPreservedDiscardRollbackReady(f.databasePath)).toThrow(/unresolved/);
    expect(() =>
      board.setProjectRepository(f.projectId, { repo: "acme/app", baseBranch: "new-base" }),
    ).toThrow();
    const current = board.getIssue(f.issue.id);
    if (!current) throw new Error("issue was lost");
    await expect(
      engine.preservedRefs.retire(current, f.workerId, card.split("/").at(-1) ?? ""),
    ).rejects.toMatchObject({ error: { code: "forbidden" } });
    expect(await (await f.request(`${card}/retire`, {})).json()).toEqual({ retired: true });
    expect(await (await f.request(`${card}/retire`, {})).json()).toEqual({ retired: true });
    expect((await f.request(`${card}/execute`, {})).status).toBe(403);
    expect(f.discardPreparation).not.toHaveBeenCalled();
    expect(f.drop).not.toHaveBeenCalled();
    expect(f.refs.get(f.ref)).toBe(mode === "disabled ports" ? COMMIT : MOVED);
    expect((await (await f.request()).json()).refs).toMatchObject([
      {
        ref: f.ref,
        canDiscard: false,
        retired: true,
        retirement: {
          lastConfirmedStage: mode === "disabled ports" ? "not_started" : "git_claimed",
          remainingCleanup: ["verify_git_ref", "verify_workspace", "reconcile_listing"],
        },
      },
    ]);
    expect(board.listWorkerCheckpoints(f.issue)).toEqual([]);
    const event = mode === "disabled ports" ? "decision.no_effect" : "decision.result_unknown";
    expect(engine.log.list({ types: [event] })).toMatchObject([
      {
        line: {
          actor: { kind: "human", id: f.ownerId },
          payload: { reason: "preserved_discard_retired", ref: f.ref, sha: COMMIT },
        },
      },
    ]);
    expect(() => assertPreservedDiscardRollbackReady(f.databasePath)).not.toThrow();
    const healthy = "refs/cow/unpushed/ses_00000000000000000000000003";
    board.recordUnpushed(f.issue.id, healthy, COMMIT);
    expect(() =>
      board.setProjectRepository(f.projectId, { repo: "acme/app", baseBranch: "new-base" }),
    ).toThrow(/unpushed refs/);
    board.clearUnpushed(f.issue.id, [healthy]);
    expect(() =>
      board.setProjectRepository(f.projectId, { repo: "acme/app", baseBranch: "new-base" }),
    ).not.toThrow();
  },
);

it.each([
  [false, "git_deleted", ["verify_workspace", "reconcile_listing"]],
  [true, "workspace_removed", ["reconcile_listing"]],
] as const)(
  "records known partial discard on retirement after workspace cleared=%s",
  async (cleared, lastConfirmedStage, remainingCleanup) => {
    const f = await fixture();
    const card = await f.open();
    const id = card.split("/").at(-1) ?? "";
    expect((await f.request(`${card}/answer`, { chosen: 1 })).status).toBe(200);
    if (cleared) {
      vi.spyOn(f.engine.board, "clearUnpushed").mockImplementationOnce(() => {
        throw new ToolFailure("upstream", "Fixture SQL write failed.");
      });
    } else {
      f.discardPreparation.mockRejectedValueOnce(
        new ToolFailure("upstream", "Fixture workspace cleanup failed."),
      );
    }
    expect((await f.request(`${card}/execute`, {})).status).toBe(502);
    expect(f.refs.has(f.ref)).toBe(false);
    const engine = f.restart({ connect: false });
    expect(() => assertPreservedDiscardRollbackReady(f.databasePath)).toThrow(/unresolved/);
    expect(await (await f.request(`${card}/retire`, {})).json()).toEqual({ retired: true });
    expect((await (await f.request()).json()).refs).toMatchObject([
      {
        ref: f.ref,
        retired: true,
        canDiscard: false,
        retirement: { lastConfirmedStage, remainingCleanup },
      },
    ]);
    expect(engine.board.getDecision(id)?.execution).toEqual({
      ok: false,
      detail: {
        reason: "preserved_discard_retired",
        issueId: f.issue.id,
        ref: f.ref,
        sha: COMMIT,
        lastConfirmedStage,
        remainingCleanup,
      },
    });
    expect(engine.log.list({ types: ["decision.no_effect"] })).toHaveLength(0);
    expect(engine.log.list({ types: ["decision.refused"] })).toMatchObject([
      { line: { payload: { lastConfirmedStage, remainingCleanup } } },
    ]);
    expect(() => assertPreservedDiscardRollbackReady(f.databasePath)).not.toThrow();
  },
);

it("refuses to reconcile a missing Git vault as a successful discard", async () => {
  const f = await fixture();
  const card = await f.open();
  expect((await f.request(`${card}/answer`, { chosen: 1 })).status).toBe(200);
  f.dropExpected.mockRejectedValueOnce(new ToolFailure("upstream", "uncertain Git result"));
  expect((await f.request(`${card}/execute`, {})).status).toBe(502);
  const git = new EngineGit({ dataRoot: path.join(path.dirname(f.databasePath), "no-vault") });
  f.retained.mockImplementationOnce(git.retained.bind(git));
  expect((await f.request(`${card}/execute`, {})).status).toBe(502);
  expect(f.retained).toHaveBeenLastCalledWith(f.projectId, f.ref, { requireVault: true });
  expect(f.discardPreparation).not.toHaveBeenCalled();
  expect(f.engine.log.list({ types: ["decision.executed"] })).toHaveLength(0);
  expect(f.engine.board.listUnpushed(f.issue.id)).toHaveLength(1);
});

it.each(["done", "hidden"] as const)(
  "does not create a discard card on a %s thread",
  async (status) => {
    const f = await fixture();
    const { board } = f.engine;
    const thread = board.getThread(f.issue.threadId ?? "");
    expect(thread).toBeDefined();
    if (thread === undefined) return;
    expect(board.changeThreadLifecycle(thread.id, "complete", f.meta).accepted).toBe(true);
    if (status === "hidden")
      expect(board.changeThreadLifecycle(thread.id, "hide", f.meta).accepted).toBe(true);
    const denied = await f.request("/decisions", { ref: f.ref, sha: COMMIT });
    expect(denied.status).toBe(409);
    expect(await denied.json()).toMatchObject({
      error: {
        code: "conflict",
        message: "Reopen this thread before requesting a preserved work discard.",
      },
    });
    expect(board.listDecisions(thread.id)).toHaveLength(0);
    expect(await (await f.request()).json()).toMatchObject({
      refs: [{ ref: f.ref, canDiscard: false, decision: null }],
    });
    expect(f.dropExpected).not.toHaveBeenCalled();
    expect(board.changeThreadLifecycle(thread.id, "reopen", f.meta).accepted).toBe(true);
    await f.open();
    expect(board.listDecisions(thread.id)).toHaveLength(1);
  },
);

it("does not offer discard without authenticated preparation proof support", async () => {
  const f = await fixture({ hasProof: false });
  expect((await (await f.request()).json()).refs).toMatchObject([{ canDiscard: false }]);
  expect((await f.request("/decisions", { ref: f.ref, sha: COMMIT })).status).toBe(502);
  expect(f.dropExpected).not.toHaveBeenCalled();
  expect(f.refs.get(f.ref)).toBe(COMMIT);
});

it("resumes a deletion only with the matching Git receipt after an interrupted response", async () => {
  const f = await fixture({ recoverableGit: true });
  const card = await f.open();
  expect((await f.request(`${card}/answer`, { chosen: 1 })).status).toBe(200);
  const receive = f.dropExpectedWithReceipt.getMockImplementation();
  f.dropExpectedWithReceipt.mockImplementationOnce(async (...args) => {
    await receive?.(...args);
    throw new ToolFailure("upstream", "Lost Git response after the exact deletion.");
  });
  expect((await f.request(`${card}/execute`, {})).status).toBe(502);
  expect(f.refs.has(f.ref)).toBe(false);
  expect(f.receipts.size).toBe(1);
  expect(f.discardPreparation).not.toHaveBeenCalled();
  f.restart();
  expect(await (await f.request(`${card}/execute`, {})).json()).toEqual({ discarded: true });
  expect(f.dropExpectedWithReceipt.mock.calls.map((args) => args[4])).toEqual([false, true]);
  expect(f.receipts.size).toBe(0);
});
