import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { createApi } from "../src/api/app.js";
import type { ChangeMeta } from "../src/board.js";
import {
  Engine,
  EngineGit,
  type FinalizationGit,
  type FinalizationWorkspace,
  WorkerFinalizer,
} from "../src/engine.js";
import { ToolFailure } from "../src/tools/errors.js";
import { ok, openThread, scriptedModel, setup } from "./helpers.js";

const COMMIT = "a".repeat(40);
const MOVED = "b".repeat(40);
const BRANCH = "cow/preserved";
const engines: Engine[] = [];
const directories: string[] = [];

afterEach(async () => {
  for (const engine of engines.splice(0)) engine.close();
  for (const dir of directories.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function fixture() {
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
  const git: FinalizationGit = {
    inspect: async () => {
      throw new Error("not used");
    },
    seed: async () => new Uint8Array(),
    retained: async (_project, ref) => refs.get(ref) ?? null,
    drop,
    dropExpected,
    isAncestor: async () => false,
    retainCheckpoint: noOperation,
  };
  const discardPreparation = vi.fn(async () => {
    present = false;
  });
  const workspace: FinalizationWorkspace = {
    prepare: async () => ({ head: COMMIT }),
    discardPreparation,
    call: async () => ({}),
    stopAll: async () => ({ stopped: 0 }),
    inspect: async () => (present ? { branch: BRANCH, head: COMMIT, dirtyPaths: [] } : null),
    running: async () => 0,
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
      threadId: call.threadId,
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

  function restart() {
    s.engine.close();
    engines.splice(engines.indexOf(s.engine), 1);
    const quiet = scriptedModel([]).model;
    const engine = new Engine({
      databasePath,
      finalization: { workspace, git },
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
    meta,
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
    discardPreparation,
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

it("reconciles an interruption after the local ref was deleted without removing anything again", async () => {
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
  expect(await (await f.request(`${card}/execute`, {})).json()).toEqual({ discarded: true });
  expect(f.dropExpected).toHaveBeenCalledTimes(1);
  expect(f.discardPreparation).toHaveBeenCalledTimes(1);
  expect(restarted.board.listUnpushed(f.issue.id)).toHaveLength(0);
});

it.each(["worker cleanup", "missing listing"] as const)(
  "keeps a claimed owner discard for retry after %s",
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
    expect(await (await f.request(`${card}/execute`, {})).json()).toEqual({ discarded: true });
    expect(board.getDecision(id)).toMatchObject({ status: "answered", execution: { ok: true } });
    expect(f.drop).not.toHaveBeenCalled();
    expect(f.dropExpected).toHaveBeenCalledTimes(1);
    expect(
      f.engine.log.list({ projectId: f.projectId, types: ["decision.no_effect"] }),
    ).toHaveLength(0);
    expect(
      f.engine.log.list({ projectId: f.projectId, types: ["decision.executed"] }),
    ).toHaveLength(1);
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
  await git.dropExpected(project, ref, actual);
  expect(await git.retained(project, ref)).toBeNull();
  expect(await git.retained(project, unrelated)).toBe(actual);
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
