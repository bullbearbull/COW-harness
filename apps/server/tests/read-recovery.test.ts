import { afterEach, describe, expect, it, vi } from "vitest";
import { createApi } from "../src/api/app.js";
import { migrate } from "../src/db/migrations.js";
import { ReadOwnership } from "../src/db/read-ownership.js";
import type { Engine } from "../src/engine.js";
import { recoverEphemeralReads } from "../src/workers/read-runtime-recovery.js";
import { recoverLostReadRuntimes } from "../src/workers/unstarted.js";
import { scriptedModel, setup, testRole } from "./helpers.js";

const owner = "test-owner-token";
const other = "test-other-token";
const engines: Engine[] = [];
afterEach(async () => {
  for (const engine of engines.splice(0)) await engine.close();
});

function fixture() {
  const model = scriptedModel([]).model;
  const { engine, projectId, ownerId, clock, workers } = setup({
    models: { coordinator: { model }, orchestrator: { model }, "test-model": { model } },
  });
  engines.push(engine);
  const person = engine.addPerson({ handle: "fixture-other", displayName: "Other" });
  const foreign = engine.createProject({ key: "OTHER", name: "Other", ownerId: person.id });
  const worker = engine.addWorker(testRole("explore"));
  const app = createApi(engine, {
    tokens: [
      { token: owner, personId: ownerId },
      { token: other, personId: person.id },
    ],
  });
  const db = engine.database.sqlite;
  const boot = (id: string) => new ReadOwnership(db, id, () => clock.now());
  const first = boot("original");
  function read(project = projectId, fenced = false) {
    const meta = {
      projectId: project,
      threadId: null,
      actor: { kind: "human" as const, id: project === projectId ? ownerId : person.id },
      trust: "principal" as const,
    };
    const issue = engine.board.createIssue(
      { projectId: project, threadId: null, title: "Read fixture" },
      meta,
    );
    const row = engine.board.createSession(
      {
        state: "pending",
        issueId: issue.id,
        workerId: worker.id,
        roleId: "explore",
        model: "test-model",
        effort: null,
        trigger: "delegate",
        directiveCommentId: null,
        writes: false,
        branch: null,
        runtime: "ephemeral_read",
      },
      meta,
    );
    const key = { sessionId: row.id, generation: 2, checkpoint: 0 };
    const claim = first.claim({ projectId: project, roleId: row.roleId, sessionId: row.id });
    if (claim === undefined) throw new Error("No fixture claim");
    engine.log.append({
      ...meta,
      actor: { kind: "worker", id: row.workerId },
      trust: "relay",
      type: "session.read_runtime_owned",
      payload: {
        sessionId: row.id,
        issueId: issue.id,
        ...(fenced ? { workspaceEntryFenced: true } : {}),
      },
    });
    return { row, issue, key, claim };
  }
  const path = (project: string) => `/api/projects/${project}/read-recovery`;
  const get = (project = projectId, token = owner) =>
    app.request(path(project), {
      headers: { Authorization: `Bearer ${token}` },
    });
  const choose = (
    key: { sessionId: string; generation: number; checkpoint: number },
    choice: "continue" | "do_not_send",
    project = projectId,
    token = owner,
  ) =>
    app.request(`${path(project)}/choice`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ ...key, choice }),
    });
  const noDispatch = async () => {
    await engine.idle();
    expect(workers.started).toEqual([]);
    expect(model.doGenerateCalls).toEqual([]);
  };
  return {
    app,
    engine,
    db,
    get,
    choose,
    read,
    projectId,
    foreign: foreign.id,
    boot,
    clock,
    noDispatch,
  };
}

describe("project read recovery", () => {
  it("coalesces takeover by project and boot and supersedes old tickets only on a new boot", async () => {
    const f = fixture();
    const { key } = f.read();
    const second = f.read();
    const outside = f.read(f.foreign);
    expect(await (await f.get()).json()).toEqual({ batches: [] });
    const current = f.boot("restart");
    current.recover();
    const response = await f.get();
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    const saved = await response.json();
    expect(saved).toMatchObject({
      batches: [
        {
          id: expect.any(String),
          tickets: [
            { ...key, status: "awaiting_approval", choice: null, stopConfirmed: false },
            { ...second.key, status: "awaiting_approval", choice: null },
          ],
        },
      ],
    });
    current.recover();
    expect(await (await f.get()).json()).toEqual(saved);
    expect(await (await f.get(f.foreign, other)).json()).toMatchObject({
      batches: [
        {
          tickets: [{ ...outside.key, status: "awaiting_approval" }],
        },
      ],
    });
    f.clock.advance(1);
    f.boot("next-restart").recover();
    expect(await (await f.get()).json()).toMatchObject({
      batches: [
        {
          tickets: [
            { ...key, generation: 3, status: "awaiting_approval" },
            { ...second.key, generation: 3 },
          ],
        },
        {
          tickets: [
            { ...key, status: "superseded" },
            { ...second.key, status: "superseded" },
          ],
        },
      ],
    });
    expect((await f.choose(key, "do_not_send")).status).toBe(409);
    await f.noDispatch();
  });

  it("rolls back ownership and the batch if storing a ticket fails", async () => {
    const f = fixture();
    const { claim } = f.read();
    f.db.exec(`CREATE TEMP TRIGGER reject_ticket BEFORE INSERT ON read_recovery_ticket
      BEGIN SELECT RAISE(ABORT, 'fixture storage error'); END;`);
    expect(() => f.boot("restart").recover()).toThrow("fixture storage error");
    expect(() => claim.assert()).not.toThrow();
    expect(await (await f.get()).json()).toEqual({ batches: [] });
    await f.noDispatch();
  });

  it("does not expose an outside ticket, refuses stale checkpoints, and expires unanswered tickets", async () => {
    const f = fixture();
    const { key } = f.read();
    const outside = f.read(f.foreign);
    f.boot("restart").recover();
    expect((await f.get(f.projectId, other)).status).toBe(403);
    expect(await (await f.get(f.projectId, other)).json()).toEqual(
      await (await f.get("absent", other)).json(),
    );
    expect((await f.choose(key, "do_not_send", f.projectId, other)).status).toBe(403);
    const bad = await f.choose(outside.key, "do_not_send");
    expect(bad.status).toBe(404);
    expect(await bad.json()).toEqual(
      await (await f.choose({ ...key, sessionId: "absent" }, "do_not_send")).json(),
    );
    expect((await f.choose({ ...key, generation: 1 }, "do_not_send")).status).toBe(404);
    expect((await f.choose({ ...key, checkpoint: 9 }, "do_not_send")).status).toBe(404);
    const checkpoint = f.db.prepare(
      "UPDATE read_worker_owner SET checkpoint = ? WHERE session_id = ?",
    );
    checkpoint.run(1, key.sessionId);
    expect((await f.choose(key, "do_not_send")).status).toBe(409);
    checkpoint.run(0, key.sessionId);
    f.clock.advance(15 * 60_000);
    expect(await (await f.get()).json()).toMatchObject({
      batches: [{ tickets: [{ ...key, status: "expired", choice: null }] }],
    });
    expect((await f.choose(key, "do_not_send")).status).toBe(409);
    await f.noDispatch();
  });

  it("blocks continue without stop proof and records an idempotent decline without releasing a slot", async () => {
    const f = fixture();
    const { key, row } = f.read();
    f.boot("restart").recover();
    expect((await f.choose(key, "continue")).status).toBe(409);
    const response = await f.choose(key, "do_not_send");
    expect(response.status).toBe(200);
    const receipt = await response.json();
    expect(receipt).toMatchObject({ ...key, choice: "do_not_send", chosenAt: f.clock.now() });
    f.clock.advance(1);
    expect(await (await f.choose(key, "do_not_send")).json()).toEqual(receipt);
    expect((await f.choose(key, "continue")).status).toBe(409);
    expect(f.engine.board.getSession(row.id)?.state).toBe("pending");
    expect(f.engine.board.countSessions(row.workerId, ["pending", "active", "awaitingInput"])).toBe(
      1,
    );
    f.boot("later").recover();
    expect(await (await f.get()).json()).toMatchObject({
      batches: [{ tickets: [{ ...key, status: "declined", choice: "do_not_send" }] }],
    });
    expect(f.db.prepare("SELECT count(*) AS n FROM read_recovery_ticket").get()).toEqual({ n: 1 });
    await f.noDispatch();
  });

  it.each(["continue", "do_not_send"] as const)(
    "accepts %s with causally verified Runner stop and never dispatches",
    async (choice) => {
      const f = fixture();
      const { key, issue, row } = f.read();
      f.boot("restart").recover();
      const stop = vi.fn(async () => {});
      const recovery = recoverLostReadRuntimes(
        f.engine.board,
        f.engine.log,
        f.engine.system.id,
        stop,
      );
      try {
        await recovery.firstPass;
        expect(stop).toHaveBeenCalledExactlyOnceWith(row.id, issue.id, expect.any(AbortSignal));
        expect(await (await f.get()).json()).toMatchObject({
          batches: [{ tickets: [{ ...key, stopConfirmed: true, status: "awaiting_approval" }] }],
        });
        const post = await f.choose(key, choice);
        expect(post.status).toBe(200);
        expect(await post.json()).toMatchObject({ ...key, choice });
        expect(await (await f.get()).json()).toMatchObject({
          batches: [
            {
              tickets: [
                {
                  ...key,
                  stopConfirmed: true,
                  status: choice === "continue" ? "approved_waiting" : "declined",
                },
              ],
            },
          ],
        });
        expect(f.engine.board.getSession(row.id)?.state).toBe("error");
        await f.noDispatch();
      } finally {
        recovery.close();
      }
    },
  );

  it("accepts proven workspace non-entry and rejects a once-confirmed session with newer cleanup pending", async () => {
    const f = fixture();
    const { key, row, issue } = f.read(f.projectId, true);
    f.boot("restart").recover();
    const stop = vi.fn(async () => {});
    const recovery = recoverLostReadRuntimes(
      f.engine.board,
      f.engine.log,
      f.engine.system.id,
      stop,
    );
    try {
      await recovery.firstPass;
      expect(stop).not.toHaveBeenCalled();
      expect(await (await f.get()).json()).toMatchObject({
        batches: [{ tickets: [{ ...key, stopConfirmed: true }] }],
      });
      f.engine.log.append({
        projectId: f.projectId,
        threadId: null,
        actor: { kind: "system", id: f.engine.system.id },
        trust: "relay",
        type: "session.read_stop_pending",
        payload: { sessionId: row.id, issueId: issue.id, previousState: "error" },
      });
      expect(await (await f.get()).json()).toMatchObject({
        batches: [{ tickets: [{ ...key, stopConfirmed: false }] }],
      });
      expect((await f.choose(key, "continue")).status).toBe(409);
      await f.noDispatch();
    } finally {
      recovery.close();
    }
  });

  it("does not mistake a restart error or a private approval for Runner stop", async () => {
    const f = fixture();
    const { key, row } = f.read();
    const current = f.boot("restart");
    current.recover();
    recoverEphemeralReads(f.engine.board, f.engine.log, f.engine.system.id);
    expect(f.engine.board.getSession(row.id)?.state).toBe("error");
    expect((await f.choose(key, "continue")).status).toBe(409);
    expect(current.approve({ ...key, projectId: f.projectId, roleId: row.roleId })).toBe(true);
    expect(await (await f.get()).json()).toMatchObject({
      batches: [{ tickets: [{ ...key, stopConfirmed: false, choice: null }] }],
    });
    expect((await f.choose(key, "continue")).status).toBe(409);
    await f.noDispatch();
  });

  it("migrates v25 ownership and receipt data without a historical notice backfill", async () => {
    const f = fixture();
    const { row } = f.read();
    f.db.exec(
      "DROP TABLE read_recovery_ticket; DROP TABLE read_recovery_batch; PRAGMA user_version = 25;",
    );
    f.db
      .prepare(`INSERT INTO read_worker_receipt
      VALUES (?, ?, ?, 1, 'request', 1, 0, ?, 'started', NULL)`)
      .run(f.projectId, row.roleId, row.id, "a".repeat(64));
    const before = ["read_worker_owner", "read_worker_receipt"].map((table) =>
      f.db.prepare(`SELECT * FROM ${table}`).all(),
    );
    migrate(f.db);
    expect(f.db.pragma("user_version", { simple: true })).toBe(26);
    expect(
      ["read_worker_owner", "read_worker_receipt"].map((table) =>
        f.db.prepare(`SELECT * FROM ${table}`).all(),
      ),
    ).toEqual(before);
    expect(await (await f.get()).json()).toEqual({ batches: [] });
    expect(await (await f.app.request("/api/health")).json()).toEqual({ ok: true });
    await f.noDispatch();
  });
});
