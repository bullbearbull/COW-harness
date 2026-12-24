import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RoleSpec } from "@cow-harness/protocol";
import { wrapLanguageModel } from "ai";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApi } from "../src/api/app.js";
import { MIGRATIONS, migrate } from "../src/db/migrations.js";
import { ReadOwnership, ReadOwnershipLost } from "../src/db/read-ownership.js";
import { RESUME_MAX_BYTES, ResumeStore } from "../src/db/resume-store.js";
import { Engine } from "../src/engine.js";
import {
  readJournalSettingsFingerprint,
  readWorkerSendJournal,
} from "../src/models/send-journal.js";
import { exactCredentialMask } from "../src/redaction.js";
import { roleSpec } from "../src/settings.js";
import { isBudgetHeld, requestRuntimeHold } from "../src/workers/budget-hold.js";
import { workerSystem } from "../src/workers/context.js";
import { BuiltinWorkers } from "../src/workers/loop.js";
import { preflightReadReentry } from "../src/workers/read-reentry-preflight.js";
import { recoverEphemeralReads } from "../src/workers/read-runtime-recovery.js";
import { RunnerReadOnlyWorkspace, runnerReadCheckout } from "../src/workers/runner-workspace.js";
import { recoverLostReadRuntimes } from "../src/workers/unstarted.js";
import { FakeRepo, scriptedModel, setup, stopProjectBudget, testRole } from "./helpers.js";

const owner = "test-owner-token";
const other = "test-other-token";
const engines: Engine[] = [];
afterEach(async () => {
  for (const engine of engines.splice(0)) await engine.close();
});

const route = "fixture-route";
function fixture(
  options: {
    replay?: boolean;
    paused?: boolean;
    budget?: RoleSpec["limits"]["budget"];
    steps?: Parameters<typeof scriptedModel>[0];
    databasePath?: string;
  } = {},
) {
  const model = scriptedModel(options.steps ?? []).model;
  const { engine, projectId, ownerId, clock, workers } = setup({
    ...(options.databasePath === undefined ? {} : { databasePath: options.databasePath }),
    models: {
      coordinator: { model },
      orchestrator: { model },
      "test-model": { model, replayModel: model, resumeRouteFingerprint: route },
    },
    journalReadWorkers: options.replay,
    pauseWorkerDispatch: options.paused,
  });
  engines.push(engine);
  const person = engine.addPerson({ handle: "fixture-other", displayName: "Other" });
  const foreign = engine.createProject({ key: "OTHER", name: "Other", ownerId: person.id });
  const spec = testRole("explore");
  const worker = engine.addWorker({
    ...spec,
    tools: ["read_file"],
    limits: { ...spec.limits, ...(options.budget ? { budget: options.budget } : {}) },
  });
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
    return { row, issue, key, claim, meta };
  }
  const path = (project: string) => `/api/projects/${project}/read-recovery`;
  const get = (project = projectId, token = owner) =>
    app.request(path(project), {
      headers: { Authorization: `Bearer ${token}` },
    });
  const roleBalances = () =>
    app.request(`/api/projects/${projectId}/role-budgets`, {
      headers: { Authorization: `Bearer ${owner}` },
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
    roleBalances,
    choose,
    read,
    projectId,
    foreign: foreign.id,
    boot,
    clock,
    noDispatch,
    model,
    workers,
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
    f.db.exec(`DROP TABLE resume_attempt_usage; DROP TABLE read_recovery_send;
      DROP TABLE resume_model_boundary; DROP TABLE read_recovery_ticket;
      DROP TABLE read_recovery_batch; PRAGMA user_version = 25;`);
    f.db
      .prepare(`INSERT INTO read_worker_receipt
      VALUES (?, ?, ?, 1, 'request', 1, 0, ?, 'started', NULL)`)
      .run(f.projectId, row.roleId, row.id, "a".repeat(64));
    const before = ["read_worker_owner", "read_worker_receipt"].map((table) =>
      f.db.prepare(`SELECT * FROM ${table}`).all(),
    );
    migrate(f.db);
    expect(f.db.pragma("user_version", { simple: true })).toBe(MIGRATIONS.length);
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

function journal(f: ReturnType<typeof fixture>, session = f.read()) {
  const store = new ResumeStore(f.db, exactCredentialMask(""));
  const key = {
    projectId: f.projectId,
    sessionId: session.row.id,
    generation: 1,
    requestKey: "retained",
  };
  const config = {
    provider: "test.messages",
    model: "safe-fixture",
    settingsFingerprint: "b".repeat(64),
  };
  const input = {
    provider: config.provider,
    model: config.model,
    prompt: [{ role: "system", content: "original issue title" }],
    tools: [{ type: "function", name: "read_file", inputSchema: { type: "object" } }],
    temperature: 0.5,
  };
  const binding = { roleId: session.row.roleId, settingsFingerprint: config.settingsFingerprint };
  return { session, store, key, config, input, binding };
}

describe("v27 replay foundation, no dispatch", () => {
  it("preserves populated v26 records with no inferred boundary or charge", async () => {
    const f = fixture();
    const j = journal(f);
    f.db.exec(`DROP TABLE resume_attempt_usage; DROP TABLE read_recovery_send;
      DROP TABLE resume_model_boundary; PRAGMA user_version = 26;`);
    j.store.createGeneration(j.key, f.clock.iso());
    j.store.recordIntent(j.key, j.input, [], f.clock.iso(), "sdk-input");
    j.store.startAttempt(j.key, 1, f.clock.iso());
    j.store.finishAttempt(j.key, 1, "unknown", null, f.clock.iso());
    f.boot("restart").recover();
    const before = j.store.readIntent(j.key);
    const owner = f.db.prepare("SELECT * FROM read_worker_owner").all();
    const tickets = f.db.prepare("SELECT * FROM read_recovery_ticket").all();
    migrate(f.db);
    expect(f.db.pragma("user_version", { simple: true })).toBe(MIGRATIONS.length);
    expect(j.store.readIntent(j.key)).toEqual(before);
    expect(j.store.readAttempt(j.key, 1)).toMatchObject({ outcome: "unknown", usage: null });
    expect(f.db.prepare("SELECT * FROM read_worker_owner").all()).toEqual(owner);
    expect(f.db.prepare("SELECT * FROM read_recovery_ticket").all()).toEqual(tickets);
    expect(j.store.verifyReplay(j.key, 1, j.config)).toEqual({ kind: "missing" });
    for (const table of ["resume_model_boundary", "read_recovery_send", "resume_attempt_usage"])
      expect(f.db.prepare(`SELECT * FROM ${table}`).all()).toEqual([]);
    expect(f.db.pragma("foreign_key_check")).toEqual([]);
    await f.noDispatch();
  });

  it("verifies saved input after the title changes and rejects another proposed input", () => {
    const f = fixture();
    const j = journal(f);
    j.store.startJournalAttempt(j.key, j.binding, j.input, 1, f.clock.iso());
    f.db
      .prepare("UPDATE issue SET title = 'a different title' WHERE id = ?")
      .run(j.session.issue.id);
    expect(j.store.verifyReplay(j.key, 1, j.config)).toEqual({ kind: "verified", input: j.input });
    expect(j.store.verifyReplay(j.key, 1, { ...j.config, input: j.input }).kind).toBe("verified");
    for (const changed of [
      { prompt: [{ role: "system", content: "a different title" }] },
      { tools: [{ type: "function", name: "read_file", inputSchema: { type: "string" } }] },
      { temperature: 0.7 },
    ]) {
      expect(
        j.store.verifyReplay(j.key, 1, { ...j.config, input: { ...j.input, ...changed } }),
      ).toEqual({ kind: "input" });
    }
  });

  it.each(["missing", "size", "format", "unsafe", "integrity", "model", "settings"] as const)(
    "returns a fixed non-sensitive replay refusal (%s)",
    (kind) => {
      const f = fixture();
      const j = journal(f);
      j.store.startJournalAttempt(j.key, j.binding, j.input, 1, f.clock.iso());
      let { store, key, config } = j;
      if (kind === "missing") key = { ...key, requestKey: "absent" };
      if (kind === "unsafe")
        store = new ResumeStore(f.db, exactCredentialMask("original issue title"));
      if (kind === "model") config = { ...config, model: "a different model" };
      if (kind === "settings") config = { ...config, settingsFingerprint: "c".repeat(64) };
      if (kind === "size" || kind === "format" || kind === "integrity") {
        f.db.exec("DROP TRIGGER resume_snapshot_immutable; PRAGMA ignore_check_constraints = ON;");
        if (kind === "size")
          f.db
            .prepare("UPDATE resume_request_snapshot SET verified_bytes = ?")
            .run(RESUME_MAX_BYTES + 1);
        if (kind === "format") f.db.exec("UPDATE resume_request_snapshot SET format_version = 2;");
        if (kind === "integrity")
          f.db.exec(
            "UPDATE resume_request_snapshot SET input_json = replace(input_json, 'original', 'tampered');",
          );
      }
      expect(store.verifyReplay(key, 1, config)).toEqual({ kind });
    },
  );

  it.each(["foreign project", "changed bytes", "changed length"] as const)(
    "rechecks immutable reference scope, length and bytes (%s)",
    (change) => {
      const f = fixture();
      const j = journal(f);
      const meta = {
        projectId: f.projectId,
        threadId: null,
        actor: { kind: "system" as const, id: f.engine.system.id },
        trust: "relay" as const,
      };
      const ref = f.engine.log.append({
        ...meta,
        type: "session.fixture_resume_reference",
        payload: { text: "here" },
      });
      const seq = f.db.prepare("SELECT seq FROM event WHERE id = ?").pluck().get(ref.id) as number;
      j.store.createGeneration(j.key, f.clock.iso());
      j.store.recordIntent(j.key, j.input, [seq], f.clock.iso(), "sdk-input");
      j.store.startAttempt(j.key, 1, f.clock.iso());
      f.db
        .prepare("INSERT INTO resume_model_boundary VALUES (?, ?, ?, 1, 0, 1, ?, 1, ?)")
        .run(
          f.projectId,
          j.binding.roleId,
          j.key.sessionId,
          j.key.requestKey,
          j.config.settingsFingerprint,
        );
      expect(j.store.verifyReplay(j.key, 1, j.config).kind).toBe("verified");
      // Simulate corruption behind the append-only contract in this in-memory fixture.
      f.db.exec("DROP TRIGGER event_no_update;");
      if (change === "foreign project")
        f.db.prepare("UPDATE event SET project_id = ? WHERE seq = ?").run(f.foreign, seq);
      else
        f.db
          .prepare("UPDATE event SET payload = ? WHERE seq = ?")
          .run(JSON.stringify({ text: change === "changed bytes" ? "else" : "longer" }), seq);
      expect(j.store.verifyReplay(j.key, 1, j.config)).toEqual({ kind: "reference" });
    },
  );

  it.each(["generation", "checkpoint"])(
    "does not reserve a ticket behind the current %s",
    async (kind) => {
      const f = fixture();
      const j = journal(f);
      j.store.startJournalAttempt(j.key, j.binding, j.input, 1, f.clock.iso());
      f.boot("restart").recover();
      const approve = f.db.prepare(
        "UPDATE read_recovery_ticket SET choice = 'continue', chosen_by = ?, chosen_at = ?",
      );
      const actor = f.engine.board.getProject(f.projectId)?.ownerId;
      approve.run(actor, f.clock.now());
      if (kind === "generation") f.boot("new-restart").recover();
      else
        f.db
          .prepare("UPDATE read_worker_owner SET checkpoint = 1 WHERE session_id = ?")
          .run(j.key.sessionId);
      const reserve = f.db.prepare(
        "INSERT INTO read_recovery_send VALUES (?, ?, ?, ?, ?, ?, ?, NULL)",
      );
      expect(() => reserve.run(f.projectId, j.key.sessionId, 2, 0, 1, j.key.requestKey, 1)).toThrow(
        /wrong recovery boundary/,
      );
      expect(f.db.prepare("SELECT * FROM read_recovery_send").all()).toEqual([]);
      if (kind === "generation") {
        approve.run(actor, f.clock.now());
        expect(
          reserve.run(f.projectId, j.key.sessionId, 3, 0, 1, j.key.requestKey, 1).changes,
        ).toBe(1);
      }
      await f.noDispatch();
    },
  );

  it("rejects an unknown origin attempt if a sibling attempt already completed", async () => {
    const f = fixture();
    const j = journal(f);
    j.store.startJournalAttempt(j.key, j.binding, j.input, 1, f.clock.iso());
    j.store.finishAttempt(j.key, 1, "unknown", null, f.clock.iso());
    j.store.startJournalAttempt(j.key, j.binding, j.input, 2, f.clock.iso());
    j.store.finishAttempt(j.key, 2, "completed", null, f.clock.iso(), { fixture: true });
    f.boot("restart").recover();
    f.db
      .prepare("UPDATE read_recovery_ticket SET choice = 'continue', chosen_by = ?, chosen_at = ?")
      .run(f.engine.board.getProject(f.projectId)?.ownerId, f.clock.now());
    expect(() =>
      f.db
        .prepare("INSERT INTO read_recovery_send VALUES (?, ?, ?, ?, ?, ?, ?, NULL)")
        .run(f.projectId, j.key.sessionId, 2, 0, 1, j.key.requestKey, 1),
    ).toThrow(/wrong recovery boundary/);
    expect(f.db.prepare("SELECT * FROM read_recovery_send").all()).toEqual([]);
    await f.noDispatch();
  });

  it.each([
    ["system with non-string content", [{ role: "system", content: [] }]],
    ["null message", [null]],
    ["unknown role", [{ role: "fake", content: [] }]],
    ["non-array content", [{ role: "user", content: "fixture" }]],
    ["null part", [{ role: "assistant", content: [null] }]],
    ["bad text", [{ role: "assistant", content: [{ type: "text", text: 123 }] }]],
    ["unsupported part", [{ role: "user", content: [{ type: "file" }] }]],
    [
      "bad call",
      [{ role: "assistant", content: [{ type: "tool-call", toolName: "read_file", input: {} }] }],
    ],
    [
      "bad result",
      [
        {
          role: "tool",
          content: [
            {
              type: "tool-result",
              toolCallId: "call",
              toolName: "read_file",
              output: { type: "content", value: [] },
            },
          ],
        },
      ],
    ],
  ] as const)("rejects hash-valid but malformed replay input (%s)", (_description, prompt) => {
    const f = fixture();
    const j = journal(f);
    j.store.startJournalAttempt(j.key, j.binding, { ...j.input, prompt }, 1, f.clock.iso());
    expect(j.store.verifyReplay(j.key, 1, j.config)).toEqual({ kind: "format" });
  });

  it("continues to accept a standard tool result in a normalized saved prompt", () => {
    const f = fixture();
    const j = journal(f);
    const input = {
      ...j.input,
      prompt: [
        ...j.input.prompt,
        {
          role: "assistant",
          content: [
            {
              type: "tool-call",
              toolCallId: "call",
              toolName: "read_file",
              input: { path: "fixture" },
            },
          ],
        },
        {
          role: "tool",
          content: [
            {
              type: "tool-result",
              toolCallId: "call",
              toolName: "read_file",
              output: { type: "json", value: { text: "fixture" } },
            },
          ],
        },
      ],
    };
    j.store.startJournalAttempt(j.key, j.binding, input, 1, f.clock.iso());
    expect(j.store.verifyReplay(j.key, 1, j.config)).toEqual({ kind: "verified", input });
  });

  it.each([
    ["unknown", "unknown", 13_000],
    ["failed", "not_sent", 13_000],
    [null, null, 23_000],
  ] as const)(
    "charges only the recorded runtime of a %s B1 resend",
    async (result, receipt, millis) => {
      const f = fixture();
      const j = journal(f);
      const key = { ...j.key, attempt: 1 };
      j.store.startJournalAttempt(key, j.binding, j.input, 1, f.clock.iso(), {
        steps: 4,
        millis: 30_000,
      });
      f.clock.advance(7_000);
      expect(j.store.finishAttempt(key, 1, "unknown", null, f.clock.iso())).toBe(true);
      f.clock.advance(60_000); // Gap between runtimes, not chargeable.
      f.boot("restart").recover();
      f.db
        .prepare(
          "UPDATE read_recovery_ticket SET choice = 'continue', chosen_by = ?, chosen_at = ?",
        )
        .run(f.engine.board.getProject(f.projectId)?.ownerId, f.clock.now());
      f.db
        .prepare("INSERT INTO read_recovery_send VALUES (?, ?, ?, ?, ?, ?, ?, NULL)")
        .run(key.projectId, key.sessionId, 2, 0, key.generation, key.requestKey, key.attempt);
      expect(j.store.startAttempt(key, 2, f.clock.iso())).toBe(true);
      f.clock.advance(10_000);
      if (result !== null) {
        f.db.transaction(() => {
          const disposition = result === "failed" ? "recovery_not_sent" : "recovery_uncertain";
          expect(j.store.finishAttempt(key, 2, result, null, f.clock.iso(), { disposition })).toBe(
            true,
          );
          expect(
            f.db.prepare("UPDATE read_recovery_send SET outcome = ?").run(receipt).changes,
          ).toBe(1);
        })();
      }
      f.clock.advance(60_000); // Observation time is not an attempt endpoint.
      expect(j.store.readReentryEvidence(key)).toMatchObject({
        kind: "found",
        limits: { steps: 4, millis },
        outcome: "unknown",
        calls: null,
      });
      await f.noDispatch();
    },
  );

  it("fences reservations and atomically rejects duplicate or foreign model turns", async () => {
    const f = fixture();
    const j = journal(f);
    j.store.startJournalAttempt(j.key, j.binding, j.input, 1, f.clock.iso());
    f.boot("restart").recover();
    const reserve = f.db.prepare(
      "INSERT INTO read_recovery_send VALUES (?, ?, ?, ?, ?, ?, ?, NULL)",
    );
    const params = [f.projectId, j.key.sessionId, 2, 0, 1, j.key.requestKey, 1] as const;
    expect(() => reserve.run(...params)).toThrow(/wrong recovery boundary/);
    f.db
      .prepare("UPDATE read_recovery_ticket SET choice = 'continue', chosen_by = ?, chosen_at = ?")
      .run(f.engine.board.getProject(f.projectId)?.ownerId, f.clock.now());
    expect(reserve.run(...params).changes).toBe(1);
    expect(() => reserve.run(...params)).toThrow(/UNIQUE/);
    f.db.prepare("UPDATE read_recovery_send SET outcome = 'unknown'").run();
    expect(() => f.db.prepare("UPDATE read_recovery_send SET outcome = 'completed'").run()).toThrow(
      /invalid recovery send transition/,
    );

    const { row } = j.session;
    const attempt = { ...j.key, attempt: 1 };
    const turn = {
      projectId: f.projectId,
      threadId: null,
      trust: "relay" as const,
      actor: { kind: "worker" as const, id: row.workerId },
      payload: { role: row.roleId, refs: { sessionId: row.id, issueId: row.issueId } },
    };
    const log = f.engine.log;
    expect(() =>
      log.appendModelTurn({ ...turn, projectId: f.foreign }, undefined, false, attempt),
    ).toThrow(/invalid resume usage event/);
    const published = log.appendModelTurn(turn, undefined, false, attempt);
    expect(() =>
      f.db.prepare("UPDATE resume_attempt_usage SET event_seq = event_seq").run(),
    ).toThrow(/immutable resume attempt usage/);
    expect(
      f.db
        .prepare(`SELECT e.id FROM resume_attempt_usage u JOIN event e ON e.seq = u.event_seq`)
        .pluck()
        .all(),
    ).toEqual([published.id]);

    log.transaction(() => {
      expect(() => log.appendModelTurn(turn, undefined, false, attempt)).toThrow(/UNIQUE/);
    });
    expect(f.db.prepare("SELECT id FROM event WHERE type = 'model.turn'").pluck().all()).toEqual([
      published.id,
    ]);
    expect(f.db.prepare("SELECT outcome FROM read_recovery_send").pluck().all()).toEqual([
      "unknown",
    ]);
    await f.noDispatch();
  });
});

const roleBudget = { unit: "tokens", resetCron: "0 0 * * *", allowance: 100 } as const;
function replaySeed(
  f: ReturnType<typeof fixture>,
  kind: "unknown" | "unsent" | "completed" | "unsettled" = "unknown",
  unsentDisposition = "not_sent_deadline_or_abort",
  reentry = false,
  options?: {
    tool?: string;
    limits?: { steps: number; millis: number };
    startedAgoMs?: number;
    checkout?: { repository: string; head: string };
    firstCheckpoint?: boolean;
    fullHistory?: boolean;
  },
) {
  const j = journal(f);
  if (options?.firstCheckpoint) {
    j.session.claim.checkpoint();
    j.session.key.checkpoint = 1;
  }
  j.key.requestKey = `retained-${j.key.sessionId}`;
  const { model } = f;
  const hash = createHash("sha256")
    .update(
      JSON.stringify([
        route,
        "test-model",
        model.specificationVersion,
        model.provider,
        model.modelId,
        null,
      ]),
    )
    .digest("hex");
  const { version } = createRequire(import.meta.url)("ai/package.json") as { version: string };
  const settingsFingerprint = readJournalSettingsFingerprint(hash, {
    "user-agent": `ai/${version}`,
  });
  const actor = f.engine.board.getActor(j.session.row.workerId);
  const spec = actor && roleSpec(actor);
  if (!spec) throw new Error("Missing fixture role.");
  const input = {
    ...j.input,
    ...(options?.fullHistory
      ? {
          prompt: [
            {
              role: "system",
              content: workerSystem(spec),
            },
            { role: "user", content: [{ type: "text", text: "Fixture read." }] },
          ],
        }
      : {}),
    provider: model.provider,
    model: model.modelId,
    ...(options?.tool === undefined
      ? {}
      : {
          tools: [{ type: "function", name: options.tool, inputSchema: { type: "object" } }],
        }),
  };
  j.store.startJournalAttempt(
    j.key,
    { roleId: "explore", settingsFingerprint },
    input,
    1,
    new Date(f.clock.now() - (options?.startedAgoMs ?? 0)).toISOString(),
    reentry ? (options?.limits ?? { steps: 4, millis: 30_000 }) : undefined,
    options?.checkout,
  );
  if (kind !== "unsettled")
    j.store.finishAttempt(
      j.key,
      1,
      kind === "unsent" ? "failed" : kind,
      null,
      f.clock.iso(),
      kind === "unsent" ? { disposition: unsentDisposition } : undefined,
    );
  return { ...j, input };
}

async function stopBeforeReplay(f: ReturnType<typeof fixture>) {
  f.boot("restart").recover();
  const stop = recoverLostReadRuntimes(
    f.engine.board,
    f.engine.log,
    f.engine.system.id,
    vi.fn(async () => {}),
  );
  await stop.firstPass;
  stop.close();
}

describe("COW-263 approved read recovery", () => {
  it("sends exact stored input once, saves a tool-bearing result without executing it, and links usage once", async () => {
    const f = fixture({
      replay: true,
      steps: [{ calls: [{ name: "read_file", input: { path: "README.md" } }] }],
    });
    const j = replaySeed(f);
    f.engine.board.updateIssue(j.session.issue.id, { title: "new title" }, j.session.meta);
    await stopBeforeReplay(f);
    const responses = await Promise.all([
      f.choose(j.session.key, "continue"),
      f.choose(j.session.key, "continue"),
    ]);
    expect(responses.map((r) => r.status)).toEqual([200, 200]);
    await vi.waitFor(() =>
      expect(f.db.prepare("SELECT outcome FROM read_recovery_send").get()).toEqual({
        outcome: "completed",
      }),
    );
    const saved = j.store.readIntent(j.key)?.input as typeof j.input;
    const { provider: _provider, model: _model, ...expected } = saved;
    const [call] = f.model.doGenerateCalls;
    const { headers: _headers, abortSignal: _signal, ...sent } = call ?? {};
    expect(JSON.stringify(sent)).toBe(JSON.stringify(expected));
    expect(f.model.doGenerateCalls).toHaveLength(1);
    expect(j.store.readAttempt(j.key, 1)).toMatchObject({ outcome: "unknown", usage: null });
    expect(j.store.readAttempt(j.key, 2)).toMatchObject({
      outcome: "completed",
      usage: { inputTokens: 10, outputTokens: 5 },
      result: { content: [{ type: "tool-call", toolName: "read_file", slot: 0 }] },
    });
    expect(f.db.prepare("SELECT attempt FROM resume_attempt_usage").all()).toEqual([
      { attempt: 2 },
    ]);
    expect(f.db.prepare("SELECT type FROM event WHERE type = 'model.turn'").all()).toHaveLength(1);
    expect(f.db.prepare("SELECT * FROM read_worker_receipt").all()).toEqual([]);
    expect(f.workers.started).toEqual([]);
    expect(f.engine.board.getSession(j.session.row.id)?.state).toBe("error");
    f.boot("next").recover();
    expect(await (await f.get()).json()).toMatchObject({
      batches: expect.arrayContaining([
        expect.objectContaining({
          tickets: [expect.objectContaining({ recovery: { state: "recovered" } })],
        }),
      ]),
    });
    await f.choose(j.session.key, "continue");
    await f.choose({ ...j.session.key, generation: 3 }, "continue");
    expect(f.model.doGenerateCalls).toHaveLength(1);
  });

  it.each([
    "stop_unconfirmed",
    "tool_unknown",
    "boundary_missing",
    "boundary_mismatch",
    "already_completed",
    "stale_ticket",
    "dispatch_stopped",
    "replay_settings",
    "budget_unproven",
    "budget_unlinked",
    "budget_invalid",
    "budget_below",
  ] as const)("never sends with %s", async (reason) => {
    const f = fixture({
      replay: true,
      paused: reason === "dispatch_stopped",
      ...(reason.startsWith("budget")
        ? {
            budget:
              reason === "budget_invalid"
                ? { ...roleBudget, resetCron: "invalid" }
                : reason === "budget_below"
                  ? { ...roleBudget, alertBelow: 200 }
                  : roleBudget,
          }
        : {}),
    });
    if (reason === "budget_unlinked") replaySeed(f, "completed");
    const j =
      reason === "boundary_missing"
        ? journal(f)
        : replaySeed(
            f,
            reason === "already_completed"
              ? "completed"
              : reason.startsWith("budget") && reason !== "budget_unproven"
                ? "unsent"
                : "unknown",
          );
    if (reason === "boundary_mismatch")
      f.db
        .prepare("UPDATE read_worker_owner SET checkpoint = 1 WHERE session_id = ?")
        .run(j.session.row.id);
    if (reason === "tool_unknown")
      j.store.startToolReceipt(
        { ...j.key, roleId: "explore", attempt: 1, slot: 0 },
        "e".repeat(64),
      );
    if (reason === "replay_settings")
      vi.spyOn(f.engine.connector, "prepareReadReplay").mockReturnValue({ kind: "settings" });
    if (reason === "stop_unconfirmed") f.boot("restart").recover();
    else await stopBeforeReplay(f);
    if (reason === "stale_ticket")
      f.db
        .prepare("UPDATE read_worker_owner SET generation = 3 WHERE session_id = ?")
        .run(j.session.row.id);
    const key = { ...j.session.key, checkpoint: reason === "boundary_mismatch" ? 1 : 0 };
    const refused = reason === "stop_unconfirmed" || reason === "stale_ticket";
    expect((await f.choose(key, "continue")).status).toBe(refused ? 409 : 200);
    if (!refused)
      expect(await (await f.get()).json()).toMatchObject({
        batches: [
          {
            tickets: expect.arrayContaining([
              expect.objectContaining({
                ...key,
                recovery: {
                  state: "held",
                  reason: reason.startsWith("boundary")
                    ? "boundary_unverified"
                    : reason.startsWith("budget")
                      ? "budget_unproven"
                      : reason,
                },
              }),
            ]),
          },
        ],
      });
    expect(f.db.prepare("SELECT * FROM read_recovery_send").all()).toEqual([]);
    await f.noDispatch();
  });

  it("allows a budgeted retry only when previously unsent and the role balance is proven", async () => {
    const f = fixture({ replay: true, budget: roleBudget });
    const j = replaySeed(f, "unsent", "not_sent_budget_stop");
    expect(await (await f.roleBalances()).json()).toMatchObject({
      budgets: [{ role: "explore", status: "ok", unknownCalls: 0 }],
    });
    await stopBeforeReplay(f);
    expect((await f.choose(j.session.key, "continue")).status).toBe(200);
    await vi.waitFor(() =>
      expect(f.db.prepare("SELECT outcome FROM read_recovery_send").get()).toEqual({
        outcome: "completed",
      }),
    );
    expect(f.model.doGenerateCalls).toHaveLength(1);
  });

  it.each([
    "pending",
    "unknown",
    "not_sent",
    "previous_cycle",
    "old_unknown",
    "crossed_unknown",
    "completed",
  ] as const)("shares the role budget with another recovery ticket (%s)", async (state) => {
    const f = fixture({ replay: true, budget: roleBudget });
    const first = replaySeed(f, "unsent");
    const second = replaySeed(f, "unsent");
    if (state === "previous_cycle" || state === "old_unknown" || state === "crossed_unknown") {
      f.clock.advance(86_400_000 - (f.clock.now() % 86_400_000) - 1_000);
    }
    await stopBeforeReplay(f);
    let release = () => {};
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    const invoke = vi.spyOn(f.model, "doGenerate");
    if (state === "not_sent") {
      f.db.exec(`CREATE TEMP TRIGGER change_first_owner AFTER INSERT ON read_recovery_send
          WHEN NEW.session_id = '${first.key.sessionId}' BEGIN
            UPDATE read_worker_owner SET generation=generation+1 WHERE session_id=NEW.session_id;
          END;`);
    } else if (state !== "completed") {
      invoke.mockImplementationOnce(async () => {
        await pending;
        throw new Error("Synthetic unknown.");
      });
    }
    try {
      expect((await f.choose(first.session.key, "continue")).status).toBe(200);
      const outcome = () =>
        f.db
          .prepare("SELECT outcome FROM read_recovery_send WHERE session_id=?")
          .get(first.key.sessionId);
      if (state === "crossed_unknown") f.clock.advance(2_000);
      if (state === "unknown" || state === "old_unknown" || state === "crossed_unknown") release();
      const settled =
        state === "pending" || state === "previous_cycle"
          ? null
          : state === "old_unknown" || state === "crossed_unknown"
            ? "unknown"
            : state;
      await vi.waitFor(() => expect(outcome()).toEqual({ outcome: settled }));
      if (state === "previous_cycle" || state === "old_unknown") f.clock.advance(2_000);
      const blocked =
        state === "unknown" ||
        state === "pending" ||
        state === "previous_cycle" ||
        state === "crossed_unknown";
      expect(await (await f.roleBalances()).json()).toMatchObject({
        budgets: [
          { role: "explore", status: blocked ? "unknown" : "ok", unknownCalls: blocked ? 1 : 0 },
        ],
      });
      const calls = invoke.mock.calls.length;
      expect((await f.choose(second.session.key, "continue")).status).toBe(200);
      if (blocked) {
        expect(await (await f.get()).json()).toMatchObject({
          batches: [
            {
              tickets: expect.arrayContaining([
                expect.objectContaining({
                  sessionId: second.key.sessionId,
                  recovery: { state: "held", reason: "budget_unproven" },
                }),
              ]),
            },
          ],
        });
        expect(invoke).toHaveBeenCalledTimes(calls);
      } else {
        await vi.waitFor(() => expect(invoke).toHaveBeenCalledTimes(calls + 1));
        await vi.waitFor(() =>
          expect(
            f.db
              .prepare("SELECT outcome FROM read_recovery_send WHERE session_id=?")
              .get(second.key.sessionId),
          ).toEqual({ outcome: "completed" }),
        );
      }
    } finally {
      release();
    }
  });

  it.each(["unsettled", "unknown"] as const)(
    "holds another ticket against a distinct original attempt with no reservation (%s)",
    async (state) => {
      const f = fixture({ replay: true, budget: roleBudget });
      const original = replaySeed(f, state);
      const second = replaySeed(f, "unsent");
      await stopBeforeReplay(f);
      expect((await f.choose(second.session.key, "continue")).status).toBe(200);
      expect(await (await f.get()).json()).toMatchObject({
        batches: [
          {
            tickets: expect.arrayContaining([
              expect.objectContaining({
                sessionId: second.key.sessionId,
                recovery: { state: "held", reason: "budget_unproven" },
              }),
            ]),
          },
        ],
      });
      expect(f.db.prepare("SELECT * FROM read_recovery_send").all()).toEqual([]);
      expect(original.store.readAttempt(original.key, 1)?.outcome).toBe(
        state === "unsettled" ? null : "unknown",
      );
      await f.noDispatch();
    },
  );

  it("counts every current-cycle unlinked attempt and still holds B1 Continue", async () => {
    const f = fixture({ replay: true, budget: roleBudget });
    replaySeed(f, "unknown");
    replaySeed(f, "unknown");
    const candidate = replaySeed(f, "unsent", "not_sent_budget_stop");
    await stopBeforeReplay(f);
    expect((await f.choose(candidate.session.key, "continue")).status).toBe(200);
    expect(await (await f.get()).json()).toMatchObject({
      batches: [
        {
          tickets: expect.arrayContaining([
            expect.objectContaining({
              sessionId: candidate.key.sessionId,
              recovery: { state: "held", reason: "budget_unproven" },
            }),
          ]),
        },
      ],
    });
    expect(f.db.prepare("SELECT * FROM read_recovery_send").all()).toEqual([]);
    expect(await (await f.roleBalances()).json()).toMatchObject({
      budgets: [{ role: "explore", status: "unknown", remaining: null, unknownCalls: 2 }],
    });
    await f.noDispatch();
  });

  it("allows the selected original that ended unknown in the previous budget cycle", async () => {
    const f = fixture({ replay: true, budget: roleBudget });
    const original = replaySeed(f, "unknown");
    f.clock.advance(86_400_000);
    await stopBeforeReplay(f);
    expect((await f.choose(original.session.key, "continue")).status).toBe(200);
    await vi.waitFor(() =>
      expect(
        f.db
          .prepare("SELECT outcome FROM read_recovery_send WHERE session_id=?")
          .get(original.key.sessionId),
      ).toEqual({ outcome: "completed" }),
    );
    expect(f.model.doGenerateCalls).toHaveLength(1);
  });

  it("does not carry a prior process's unsettled origin into a new budget cycle", async () => {
    const f = fixture({ replay: true, budget: roleBudget });
    replaySeed(f, "unsettled");
    const second = replaySeed(f, "unsent");
    f.clock.advance(86_400_000);
    await stopBeforeReplay(f);
    expect((await f.choose(second.session.key, "continue")).status).toBe(200);
    await vi.waitFor(() =>
      expect(
        f.db
          .prepare("SELECT outcome FROM read_recovery_send WHERE session_id=?")
          .get(second.key.sessionId),
      ).toEqual({ outcome: "completed" }),
    );
    expect(f.model.doGenerateCalls).toHaveLength(1);
  });

  it("rechecks an unreserved approval, returning one receipt without resending a reservation", async () => {
    const f = fixture({ replay: true });
    const j = replaySeed(f);
    await stopBeforeReplay(f);
    const gate = vi.spyOn(f.engine, "workerDispatchState", "get").mockReturnValue("recovering");
    const blocked = await f.choose(j.session.key, "continue");
    expect(blocked.status).toBe(200);
    const receipt = await blocked.json();
    expect(await (await f.get()).json()).toMatchObject({
      batches: [{ tickets: [{ recovery: { state: "held", reason: "dispatch_stopped" } }] }],
    });
    await f.noDispatch();
    f.clock.advance(1000);
    gate.mockReturnValue("ready");
    expect((await f.choose(j.session.key, "do_not_send")).status).toBe(409);
    let release = () => {};
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    const invoke = vi.spyOn(f.model, "doGenerate").mockImplementation(async () => {
      await pending;
      throw new Error("unknown mock result");
    });
    try {
      expect(await (await f.choose(j.session.key, "continue")).json()).toEqual(receipt);
      expect(invoke).toHaveBeenCalledTimes(1);
      expect(await (await f.choose(j.session.key, "continue")).json()).toEqual(receipt);
      expect(invoke).toHaveBeenCalledTimes(1);
      release();
      await vi.waitFor(() =>
        expect(f.db.prepare("SELECT outcome FROM read_recovery_send").get()).toEqual({
          outcome: "unknown",
        }),
      );
      expect(await (await f.choose(j.session.key, "continue")).json()).toEqual(receipt);
      expect(invoke).toHaveBeenCalledTimes(1);
    } finally {
      release();
    }
  });

  it("shows only active reservations as sending when neither settlement write worked", async () => {
    const f = fixture({ replay: true });
    const j = replaySeed(f);
    await stopBeforeReplay(f);
    let release = () => {};
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    const original = f.model.doGenerate.bind(f.model);
    const invoke = vi.spyOn(f.model, "doGenerate").mockImplementation(async (params) => {
      await pending;
      return original(params);
    });
    f.db.exec(`CREATE TEMP TRIGGER reject_settlement BEFORE UPDATE ON read_recovery_send
      BEGIN SELECT RAISE(ABORT, 'fixture settlement error'); END;`);
    try {
      await f.choose(j.session.key, "continue");
      const expectState = async (state: string) =>
        expect(await (await f.get()).json()).toMatchObject({
          batches: [{ tickets: [{ recovery: { state } }] }],
        });
      await expectState("dispatching");
      release();
      await vi.waitFor(() => expectState("unknown"));
      expect(f.db.prepare("SELECT outcome FROM read_recovery_send").get()).toEqual({
        outcome: null,
      });
      await f.choose(j.session.key, "continue");
      expect(invoke).toHaveBeenCalledTimes(1);
    } finally {
      release();
    }
  });

  it("recovers neither a reserved-only ticket nor an in-flight ticket by sending again", async () => {
    for (const entered of [false, true]) {
      const f = fixture({ replay: true });
      const j = replaySeed(f);
      await stopBeforeReplay(f);
      // Represent the last durable state at process death. Never run a real provider.
      f.db
        .prepare(
          "UPDATE read_recovery_ticket SET choice='continue', chosen_by=?, chosen_at=? WHERE session_id=?",
        )
        .run(j.session.meta.actor.id, f.clock.now(), j.key.sessionId);
      f.db
        .prepare("INSERT INTO read_recovery_send VALUES (?, ?, 2, 0, 1, ?, 1, NULL)")
        .run(f.projectId, j.key.sessionId, j.key.requestKey);
      if (entered) expect(j.store.startAttempt(j.key, 2, f.clock.iso())).toBe(true);
      f.boot("next").recover();
      expect(await (await f.get()).json()).toMatchObject({
        batches: expect.arrayContaining([
          expect.objectContaining({
            tickets: [expect.objectContaining({ recovery: { state: "unknown" } })],
          }),
        ]),
      });
      await f.choose(j.session.key, "continue");
      await f.choose({ ...j.session.key, generation: 3 }, "continue");
      await f.noDispatch();
    }
  });

  it("leaves an ambiguous fake adapter result held and never retries it", async () => {
    const f = fixture({
      replay: true,
      steps: [
        () => {
          throw new Error("synthetic ambiguous failure");
        },
      ],
    });
    const j = replaySeed(f);
    await stopBeforeReplay(f);
    await f.choose(j.session.key, "continue");
    await vi.waitFor(() =>
      expect(f.db.prepare("SELECT outcome FROM read_recovery_send").get()).toEqual({
        outcome: "unknown",
      }),
    );
    await f.choose(j.session.key, "continue");
    expect(f.model.doGenerateCalls).toHaveLength(1);
    expect(f.db.prepare("SELECT * FROM resume_attempt_usage").all()).toEqual([]);
  });

  it("rolls back response and charge together when linking usage fails", async () => {
    const f = fixture({ replay: true });
    const j = replaySeed(f);
    await stopBeforeReplay(f);
    f.db.exec(`CREATE TEMP TRIGGER reject_usage BEFORE INSERT ON resume_attempt_usage
      BEGIN SELECT RAISE(ABORT, 'fixture link error'); END;`);
    await f.choose(j.session.key, "continue");
    await vi.waitFor(() =>
      expect(f.db.prepare("SELECT outcome FROM read_recovery_send").get()).toEqual({
        outcome: "unknown",
      }),
    );
    expect(j.store.readAttempt(j.key, 2)).toMatchObject({ outcome: "unknown", usage: null });
    expect(f.db.prepare("SELECT * FROM event WHERE type='model.turn'").all()).toEqual([]);
    expect(f.model.doGenerateCalls).toHaveLength(1);
  });
});

it.each([
  "missing",
  "size",
  "reference",
  "format",
  "unsafe",
  "integrity",
  "model",
  "settings",
  "input",
] as const)(
  "projects verifier failure %s without reserving or calling the adapter",
  async (kind) => {
    const f = fixture({ replay: true });
    const j = replaySeed(f);
    await stopBeforeReplay(f);
    vi.spyOn(f.engine.connector, "prepareReadReplay").mockReturnValue({ kind });
    await f.choose(j.session.key, "continue");
    expect(await (await f.get()).json()).toMatchObject({
      batches: [
        {
          tickets: [
            {
              recovery: { state: "held", reason: `replay_${kind}` },
            },
          ],
        },
      ],
    });
    expect(f.db.prepare("SELECT * FROM read_recovery_send").all()).toEqual([]);
    await f.noDispatch();
  },
);

it("fences a change of ownership after the reservation and before adapter entry", async () => {
  const f = fixture({ replay: true });
  const j = replaySeed(f);
  await stopBeforeReplay(f);
  f.db.exec(`CREATE TEMP TRIGGER change_owner AFTER INSERT ON read_recovery_send BEGIN
    UPDATE read_worker_owner SET generation=generation+1 WHERE session_id=NEW.session_id;
  END;`);
  await f.choose(j.session.key, "continue");
  expect(f.db.prepare("SELECT outcome FROM read_recovery_send").get()).toEqual({
    outcome: "not_sent",
  });
  expect(j.store.readAttempt(j.key, 2)).toMatchObject({ outcome: "failed", usage: null });
  expect(await (await f.get()).json()).toMatchObject({
    batches: [{ tickets: [{ recovery: { state: "held", reason: "preflight_changed" } }] }],
  });
  await f.noDispatch();
});

it("withholds a late response across takeover without a second adapter invocation", async () => {
  const f = fixture({ replay: true });
  const j = replaySeed(f);
  await stopBeforeReplay(f);
  let release = () => {};
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  const original = f.model.doGenerate.bind(f.model);
  const invoke = vi.spyOn(f.model, "doGenerate").mockImplementation(async (options) => {
    await pending;
    return original(options);
  });
  await f.choose(j.session.key, "continue");
  expect(invoke).toHaveBeenCalledTimes(1);
  f.boot("next").recover();
  await f.choose({ ...j.session.key, generation: 3 }, "continue");
  release();
  await vi.waitFor(() =>
    expect(f.db.prepare("SELECT outcome FROM read_recovery_send").get()).toEqual({
      outcome: "unknown",
    }),
  );
  expect(invoke).toHaveBeenCalledTimes(1);
  expect(f.db.prepare("SELECT attempt FROM resume_attempt_usage").all()).toEqual([]);
});

it("reports policy rejection without persisting rejected data or replaying again", async () => {
  const f = fixture({ replay: true });
  const j = replaySeed(f);
  await stopBeforeReplay(f);
  const original = f.model.doGenerate.bind(f.model);
  const invoke = vi.spyOn(f.model, "doGenerate").mockImplementation(async (options) => ({
    ...(await original(options)),
    content: [{ type: "text", text: "fixture", providerMetadata: { fixture: { refused: true } } }],
  }));
  await f.choose(j.session.key, "continue");
  await vi.waitFor(async () =>
    expect(await (await f.get()).json()).toMatchObject({
      batches: [
        {
          tickets: [
            {
              recovery: { state: "held", reason: "result_rejected" },
            },
          ],
        },
      ],
    }),
  );
  await f.choose(j.session.key, "continue");
  expect(invoke).toHaveBeenCalledTimes(1);
  expect(j.store.readAttempt(j.key, 2)).toMatchObject({
    outcome: "unknown",
    usage: null,
    result: { disposition: "recovery_result_rejected" },
  });
  expect(f.db.prepare("SELECT attempt FROM resume_attempt_usage").all()).toEqual([]);
});

function retainBudgetSession(engine: Engine, projectId: string, sessionId: string) {
  const db = engine.database.sqlite;
  db.prepare(`INSERT INTO project_budget_session_hold
    SELECT project_id,?,NULL,'requested',cause_seq,requested_at FROM project_budget_stop WHERE project_id=?`).run(
    sessionId,
    projectId,
  );
  db.prepare("DELETE FROM project_budget_stop WHERE project_id=?").run(projectId);
}

it.each(["active stop", "released stop"])(
  "holds B1 Continue under a %s without consuming its reservation",
  async (mode) => {
    const f = fixture({ replay: true });
    const j = replaySeed(f);
    await stopBeforeReplay(f);
    stopProjectBudget(f.engine, f.projectId);
    if (mode === "released stop") retainBudgetSession(f.engine, f.projectId, j.key.sessionId);
    for (let i = 0; i < 2; i++)
      expect((await f.choose(j.session.key, "continue")).status).toBe(200);
    expect(await (await f.get()).json()).toMatchObject({
      batches: [{ tickets: [{ recovery: { state: "held", reason: "budget_stop_requested" } }] }],
    });
    expect(f.db.prepare("SELECT * FROM read_recovery_send").all()).toEqual([]);
    expect(j.store.readAttempt(j.key, 2)).toBeUndefined();
    await f.noDispatch();
  },
);

it.each(["stop", "lookup_failure"] as const)(
  "audits a %s after replay preparation without consuming the next attempt",
  async (kind) => {
    const f = fixture({ replay: true });
    const j = replaySeed(f);
    await stopBeforeReplay(f);
    const prep = f.engine.connector.prepareReadReplay.bind(f.engine.connector);
    const realPrepare = f.db.prepare.bind(f.db);
    let faultArmed = false;
    let failures = 0;
    const lookup = vi.spyOn(f.db, "prepare").mockImplementation((sql) => {
      if (faultArmed && sql.includes('from "project_budget_stop"')) {
        failures++;
        throw new Error("fixture lookup failure");
      }
      return realPrepare(sql);
    });
    vi.spyOn(f.engine.connector, "prepareReadReplay").mockImplementationOnce((...params) => {
      const ready = prep(...params);
      expect(f.db.inTransaction).toBe(true);
      if (kind === "stop") stopProjectBudget(f.engine, f.projectId);
      else faultArmed = true;
      return ready;
    });
    expect((await f.choose(j.session.key, "continue")).status).toBe(200);
    lookup.mockRestore();
    expect(failures).toBe(kind === "lookup_failure" ? 1 : 0);
    await f.noDispatch();
    const expectHeld = async () =>
      expect(await (await f.get()).json()).toMatchObject({
        batches: [{ tickets: [{ recovery: { state: "held", reason: "budget_stop_requested" } }] }],
      });
    await expectHeld();
    expect(f.db.prepare("SELECT * FROM read_recovery_send").all()).toEqual([]);
    expect(j.store.readAttempt(j.key, 2)).toBeUndefined();
    expect(f.db.prepare("SELECT * FROM resume_attempt_usage").all()).toEqual([]);
    expect(f.db.prepare("SELECT actor_kind FROM event WHERE type = 'model.turn'").all()).toEqual(
      kind === "stop" ? [{ actor_kind: "coordinator" }] : [],
    );
    expect(f.engine.log.list({ types: ["session.budget_send_held"] })).toMatchObject([
      {
        line: {
          payload: {
            recoverySessionId: j.key.sessionId,
            generation: j.session.key.generation,
            checkpoint: j.session.key.checkpoint,
            disposition: "not_sent_budget_stop",
            reason: kind === "stop" ? "budget_stop_requested" : "budget_stop_unconfirmed",
          },
        },
      },
    ]);
    expect(isBudgetHeld(f.engine.log, f.projectId, j.key.sessionId, j.session.issue.id)).toBe(
      false,
    );
    f.db.prepare("DELETE FROM project_budget_stop WHERE project_id = ?").run(f.projectId);
    await expectHeld();
    expect((await f.choose(j.session.key, "continue")).status).toBe(200);
    await vi.waitFor(() => expect(j.store.readAttempt(j.key, 2)?.outcome).toBe("completed"));
    expect(j.store.readAttempt(j.key, 3)).toBeUndefined();
    expect(f.model.doGenerateCalls).toHaveLength(1);
    expect(f.db.prepare("SELECT attempt FROM resume_attempt_usage").all()).toEqual([
      { attempt: 2 },
    ]);
  },
);

it("locks out another writer between the last budget check and the reservation", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cow-b1-budget-"));
  const databasePath = join(dir, "board.sqlite");
  const f = fixture({ replay: true, databasePath });
  const rival = new Database(databasePath, { timeout: 0 });
  try {
    const j = replaySeed(f);
    await stopBeforeReplay(f);
    const gate = f.engine.board.workerBudgetBlock.bind(f.engine.board);
    const prepare = f.engine.connector.prepareReadReplay.bind(f.engine.connector);
    const model = f.model.doGenerate.bind(f.model);
    let checked = false;
    let attemptedReservation = false;
    let entered = false;
    let prepared = false;
    vi.spyOn(f.engine.board, "workerBudgetBlock").mockImplementation((project) => {
      const result = gate(project);
      if (prepared) {
        expect(f.db.inTransaction).toBe(true);
        expect(rival.prepare("SELECT COUNT(*) AS n FROM read_recovery_send").get()).toEqual({
          n: 0,
        });
        expect(() => rival.exec("BEGIN IMMEDIATE")).toThrow(/database is locked/);
        checked = true;
      }
      return result;
    });
    vi.spyOn(f.engine.connector, "prepareReadReplay").mockImplementationOnce((...args) => {
      const replay = prepare(...args);
      if (replay.kind !== "ready") return replay;
      prepared = true;
      const start = replay.store.startAttempt.bind(replay.store);
      vi.spyOn(replay.store, "startAttempt").mockImplementation((...input) => {
        expect(checked).toBe(true);
        expect(f.db.inTransaction).toBe(true);
        expect(() => rival.exec("BEGIN IMMEDIATE")).toThrow(/database is locked/);
        attemptedReservation = true;
        return start(...input);
      });
      return replay;
    });
    vi.spyOn(f.model, "doGenerate").mockImplementationOnce(async (input) => {
      expect(attemptedReservation).toBe(true);
      expect(f.db.inTransaction).toBe(false);
      expect(rival.prepare("SELECT origin_attempt FROM read_recovery_send").get()).toEqual({
        origin_attempt: 1,
      });
      stopProjectBudget(f.engine, f.projectId);
      entered = true;
      return model(input);
    });
    expect((await f.choose(j.session.key, "continue")).status).toBe(200);
    await vi.waitFor(() => expect(j.store.readAttempt(j.key, 2)?.outcome).toBe("completed"));
    expect(entered).toBe(true);
    expect(gate(f.projectId)).toBe("budget_stop_requested");
  } finally {
    rival.close();
    await f.engine.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

async function reentryFixture(
  dir: string,
  failure?: string,
  options?: {
    receipt?:
      | "confirmed"
      | "missing"
      | "started"
      | "unknown"
      | "other_attempt"
      | "other_confirmed"
      | "write";
    steps?: number;
    millis?: number;
    toolTiming?: "linked" | "wrong_call" | "backwards";
    startedAgoMs?: number;
    noCheckout?: boolean;
    firstCheckpoint?: boolean;
    priorRecovery?: boolean;
    twoMissing?: boolean;
    fullHistory?: boolean;
  },
) {
  const databasePath = join(dir, "board.sqlite");
  const f = fixture({ replay: true, budget: roleBudget, databasePath });
  const j = replaySeed(
    f,
    options?.receipt ? "unsettled" : failure === "role_budget" ? "unknown" : "unsent",
    "not_sent_deadline_or_abort",
    failure !== "evidence",
    {
      ...(options?.receipt === "write" ? { tool: "write_file" } : {}),
      ...(options?.firstCheckpoint ? { firstCheckpoint: true } : {}),
      ...(options?.fullHistory ? { fullHistory: true } : {}),
      limits: { steps: options?.steps ?? 4, millis: options?.millis ?? 30_000 },
      ...(options?.startedAgoMs === undefined ? {} : { startedAgoMs: options.startedAgoMs }),
      ...(options?.noCheckout
        ? {}
        : { checkout: { repository: "acme/app", head: "a".repeat(64) } }),
    },
  );
  if (options?.receipt) {
    const toolName = options.receipt === "write" ? "write_file" : "read_file";
    const input = { path: "fixture.txt" };
    const key = { ...j.key, roleId: j.binding.roleId, attempt: 1, slot: 0 };
    const hash = j.store.toolInputDigest(toolName, input);
    if (options.toolTiming) f.clock.advance(2_000);
    j.store.finishAttempt(j.key, 1, "completed", null, f.clock.iso(), {
      content: [
        { type: "tool-call", slot: 0, toolName, input, toolCallId: "provider-call" },
        ...(options.twoMissing
          ? [
              {
                type: "tool-call",
                slot: 1,
                toolName,
                input: { path: "second.txt" },
                toolCallId: "provider-second",
              },
            ]
          : []),
      ],
    });
    if (
      options.receipt === "started" ||
      options.receipt === "unknown" ||
      options.receipt === "confirmed"
    )
      expect(j.store.startToolReceipt(key, hash)).toBe(true);
    if (options.receipt === "unknown") expect(j.store.finishToolReceipt(key, hash)).toBe(true);
    if (options.receipt === "other_attempt" || options.receipt === "other_confirmed") {
      const prior = { ...key, attempt: 2 };
      expect(j.store.startToolReceipt(prior, hash)).toBe(true);
      if (options.receipt === "other_confirmed")
        expect(
          j.store.finishToolReceipt(prior, hash, { result: { text: "different attempt" } }),
        ).toBe(true);
    }
    if (options.toolTiming) f.clock.advance(options.toolTiming === "backwards" ? -1 : 3_000);
    if (options.receipt === "confirmed")
      expect(j.store.finishToolReceipt(key, hash, { result: { text: "saved-read" } })).toBe(true);
    const { row } = j.session;
    f.engine.log.appendModelTurn(
      {
        projectId: f.projectId,
        threadId: null,
        trust: "relay",
        actor: { kind: "worker", id: row.workerId },
        payload: {
          role: row.roleId,
          refs: { sessionId: row.id, issueId: row.issueId },
          inputTokens: 2,
          outputTokens: 1,
          ...(options.toolTiming
            ? {
                step: 0,
                toolCallIds: [
                  options.toolTiming === "wrong_call" ? "other-call" : "provider-call",
                  ...(options.twoMissing ? ["provider-second"] : []),
                ],
              }
            : {}),
        },
      },
      undefined,
      false,
      { ...j.key, attempt: 1 },
    );
  }
  let pendingProject: string | undefined;
  if (failure === "other_reservation_recheck") {
    pendingProject = f.engine.createProject({
      key: "RECHECK",
      name: "Recheck fixture",
      ownerId: j.session.meta.actor.id,
      settings: { repo: "acme/app" },
    }).id;
    const claim = vi.spyOn(f.engine.board, "claimBoardDispatch").mockReturnValue(false);
    try {
      const response = await f.app.request(`/api/projects/${pendingProject}/issues`, {
        method: "POST",
        headers: { Authorization: `Bearer ${owner}`, "Content-Type": "application/json" },
        body: JSON.stringify({ title: "Pending start", description: "@worker reserved" }),
      });
      expect(response.status).toBe(201);
      expect(f.engine.board.boardDispatchesToRecover()).toMatchObject([
        { phase: "reserved", recipe: { kind: "start", waits: false } },
      ]);
    } finally {
      claim.mockRestore();
    }
  }
  const restart = async () => {
    const stop = vi.fn(async () => {});
    const engine = new Engine({
      databasePath,
      clock: f.clock,
      workers: f.workers,
      repo: new FakeRepo(),
      models: {
        coordinator: { model: f.model },
        orchestrator: { model: f.model },
        "test-model": { model: f.model, replayModel: f.model, resumeRouteFingerprint: route },
      },
      defaults: { coordinator: "coordinator", orchestrator: "orchestrator" },
      journalReadWorkers: true,
      ...(failure === "stop_unconfirmed" ? {} : { stopRecoveredRead: stop }),
      pauseWorkerDispatch: failure === "dispatch_stopped",
    });
    engines.push(engine);
    if (pendingProject !== undefined) {
      const original = engine.board.workerBudgetBlock.bind(engine.board);
      vi.spyOn(engine.board, "workerBudgetBlock").mockImplementation((id) =>
        id === pendingProject ? "budget_stop_unconfirmed" : original(id),
      );
      await engine.recoverBoardDispatches();
    }
    await engine.idle();
    return engine;
  };
  if (options?.priorRecovery) {
    f.boot("fixture-prior-recovery").recover();
    j.session.key.generation++;
  }
  await f.engine.close();
  const e = await restart();
  const db = e.database.sqlite;
  const key = { projectId: f.projectId, ...j.session.key };
  const personId = j.session.meta.actor.id;
  const chosenAt = f.clock.now();
  const approval = { ...key, choice: "continue" as const, personId, chosenAt };
  const approve = () =>
    db
      .prepare(`UPDATE read_recovery_ticket SET choice='continue',chosen_at=?,chosen_by=?
      WHERE project_id=? AND session_id=? AND generation=? AND checkpoint=?`)
      .run(chosenAt, personId, key.projectId, key.sessionId, key.generation, key.checkpoint);
  const ownerRow = () => db.prepare("SELECT generation, phase FROM read_worker_owner").get();
  const noRun = () => {
    expect(f.workers.started).toEqual([]);
    expect(f.model.doGenerateCalls).toHaveLength(0);
    expect(db.prepare("SELECT * FROM read_worker_receipt").all()).toEqual([]);
  };
  return { f, j, e, db, databasePath, key, approval, approve, ownerRow, noRun, restart };
}

describe("COW-263 B2-2 explicit read reentry reservation", () => {
  const dirs: string[] = [];
  const makeDir = () => {
    const dir = mkdtempSync(join(tmpdir(), "cow-b22-"));
    dirs.push(dir);
    return dir;
  };
  afterEach(async () => {
    for (const engine of engines) await engine.close();
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it.each([
    ["dispatch_stopped", "dispatch_stopped"],
    ["project_stop", "budget_stop_requested"],
    ["persistent_hold", "budget_stop_requested"],
    ["project_lookup", "budget_stop_unconfirmed"],
    ["role_budget", "budget_unproven"],
    ["evidence", "reentry_evidence_unverified"],
    ["hash", "reentry_evidence_unverified"],
    ["proof_checkpoint", "reentry_evidence_unverified"],
    ["ownership", "stale_ticket"],
    ["wrong_boot", "stale_ticket"],
    ["stop_unconfirmed", "stop_unconfirmed"],
    ["missing_approval", "approval_unverified"],
    ["missing_approval_argument", "approval_unverified"],
    ["wrong_session", "approval_unverified"],
    ["wrong_generation", "approval_unverified"],
  ] as const)("holds %s without reservation, model, or tool calls", async (failure, reason) => {
    const x = await reentryFixture(makeDir(), failure === "persistent_hold" ? undefined : failure);
    if (failure !== "missing_approval") x.approve();
    if (failure === "project_stop" || failure === "persistent_hold")
      stopProjectBudget(x.e, x.key.projectId);
    if (failure === "persistent_hold") retainBudgetSession(x.e, x.key.projectId, x.key.sessionId);
    if (failure === "project_lookup") {
      const prepare = x.db.prepare.bind(x.db);
      vi.spyOn(x.db, "prepare").mockImplementation((sql) => {
        if (sql.includes('from "project_budget_stop"')) throw new Error("fixture lookup failure");
        return prepare(sql);
      });
    }
    if (failure === "ownership")
      x.db.prepare("UPDATE read_worker_owner SET generation=generation+1").run();
    if (failure === "wrong_boot") {
      x.db
        .prepare("INSERT INTO read_recovery_batch VALUES (?, 'stale-boot', 'stale-notice', ?)")
        .run(x.key.projectId, x.approval.chosenAt);
      x.db.prepare("UPDATE read_recovery_ticket SET boot_id='stale-boot'").run();
      x.db.prepare("UPDATE read_worker_owner SET boot_id='stale-boot'").run();
    }
    if (failure === "hash" || failure === "proof_checkpoint") {
      const prepare = x.e.connector.prepareReadReplay.bind(x.e.connector);
      vi.spyOn(x.e.connector, "prepareReadReplay").mockImplementation((...args) => {
        const replay = prepare(...args);
        if (replay.kind === "ready") {
          const evidence = replay.store.readReentryEvidence.bind(replay.store);
          vi.spyOn(replay.store, "readReentryEvidence").mockImplementation((key) => {
            const result = evidence(key);
            return result.kind === "found"
              ? {
                  ...result,
                  ...(failure === "hash"
                    ? { requestFingerprint: "0".repeat(64) }
                    : { checkpoint: result.checkpoint + 1 }),
                }
              : result;
          });
        }
        return replay;
      });
    }
    const approval =
      failure === "wrong_session"
        ? { ...x.approval, sessionId: "other-session" }
        : failure === "wrong_generation"
          ? { ...x.approval, generation: x.approval.generation + 1 }
          : x.approval;
    const before = x.ownerRow();
    const attempts = x.db.prepare("SELECT * FROM resume_model_attempt").all();
    const request = failure === "missing_approval_argument" ? x.key : { ...x.key, approval };
    expect(x.e.reserveReadReentry(request)).toEqual({ state: "held", reason });
    expect(x.ownerRow()).toEqual(before);
    expect(x.db.prepare("SELECT * FROM resume_model_attempt").all()).toEqual(attempts);
    expect(x.db.prepare("SELECT * FROM read_recovery_send").all()).toEqual([]);
    x.noRun();
  });

  it("reserves read recovery while another project waits for a boot recheck", async () => {
    vi.useFakeTimers();
    try {
      const x = await reentryFixture(makeDir(), "other_reservation_recheck");
      x.approve();
      expect(x.e.board.boardDispatchesToRecover()).toMatchObject([{ phase: "reserved" }]);
      expect(x.e.workerDispatchState).toBe("ready");
      expect(x.e.reserveReadReentry({ ...x.key, approval: x.approval })).toEqual({
        state: "reserved",
        generation: x.key.generation + 1,
      });
      x.noRun();
    } finally {
      vi.useRealTimers();
    }
  });

  it("reserves the next generation once and after reopening asks again without running", async () => {
    const x = await reentryFixture(makeDir());
    x.approve();
    const results = await Promise.all(
      [1, 2].map(async () => x.e.reserveReadReentry({ ...x.key, approval: x.approval })),
    );
    expect(results.filter((r) => r.state === "reserved")).toEqual([
      { state: "reserved", generation: 3 },
    ]);
    expect(x.ownerRow()).toEqual({ generation: 3, phase: "approved" });
    expect(x.db.prepare("SELECT * FROM read_recovery_send").all()).toEqual([]);
    x.noRun();
    await x.e.close();
    const reopened = await x.restart();
    const db = reopened.database.sqlite;
    expect(db.prepare("SELECT generation, phase FROM read_worker_owner").get()).toEqual({
      generation: 4,
      phase: "awaiting_approval",
    });
    expect(
      db.prepare("SELECT generation, choice FROM read_recovery_ticket ORDER BY generation").all(),
    ).toEqual([
      { generation: 2, choice: "continue" },
      { generation: 4, choice: null },
    ]);
    expect(reopened.reserveReadReentry({ ...x.key, generation: 4, approval: x.approval })).toEqual({
      state: "held",
      reason: "approval_unverified",
    });
    expect(db.prepare("SELECT * FROM read_recovery_send").all()).toEqual([]);
    expect(db.prepare("SELECT * FROM read_worker_receipt").all()).toEqual([]);
    expect(x.f.model.doGenerateCalls).toHaveLength(0);
    expect(x.f.workers.started).toEqual([]);
  });

  it("holds the database write lock from project budget check through reservation", async () => {
    const x = await reentryFixture(makeDir());
    x.approve();
    const rival = new Database(x.databasePath, { timeout: 0 });
    try {
      const gate = x.e.board.workerBudgetBlock.bind(x.e.board);
      let checks = 0;
      vi.spyOn(x.e.board, "workerBudgetBlock").mockImplementation((project) => {
        expect(x.db.inTransaction).toBe(true);
        expect(() => rival.exec("BEGIN IMMEDIATE")).toThrow(/database is locked/);
        checks++;
        return gate(project);
      });
      expect(x.e.reserveReadReentry({ ...x.key, approval: x.approval })).toEqual({
        state: "reserved",
        generation: 3,
      });
      expect(checks).toBeGreaterThan(0);
      expect(rival.prepare("SELECT generation, phase FROM read_worker_owner").get()).toEqual({
        generation: 3,
        phase: "approved",
      });
      x.noRun();
    } finally {
      rival.close();
    }
  });

  it("rejects reentry inside an outer transaction without consuming approval", async () => {
    const x = await reentryFixture(makeDir());
    x.approve();
    const attempt = () => x.e.reserveReadReentry({ ...x.key, approval: x.approval });
    const rollback = new Error("outer transaction rolled back");
    expect(() =>
      x.db
        .transaction(() => {
          expect(attempt()).toEqual({ state: "held", reason: "storage_unconfirmed" });
          expect(x.ownerRow()).toEqual({ generation: 2, phase: "awaiting_approval" });
          throw rollback;
        })
        .immediate(),
    ).toThrow(rollback);
    x.noRun();
    expect(attempt()).toEqual({ state: "reserved", generation: 3 });
  });

  it("classifies a SQLite evidence lookup failure only for reentry reservation", async () => {
    const x = await reentryFixture(makeDir());
    x.approve();
    const store = new ResumeStore(x.db, exactCredentialMask(""));
    expect(store.readReentryEvidence({ ...x.j.key, attempt: 1 }).kind).toBe("found");
    const prepare = x.db.prepare.bind(x.db);
    const lookup = vi
      .spyOn(x.db, "prepare")
      .mockImplementation((sql) =>
        prepare(
          sql.includes("snapshot_id=? AND format_version=1") ? "SELECT * FROM absent_fixture" : sql,
        ),
      );
    try {
      expect(store.readReentryEvidence({ ...x.j.key, attempt: 1 })).toEqual({
        kind: "no_evidence",
      });
      expect(x.e.reserveReadReentry({ ...x.key, approval: x.approval })).toEqual({
        state: "held",
        reason: "storage_unconfirmed",
      });
    } finally {
      lookup.mockRestore();
    }
    expect(x.ownerRow()).toEqual({ generation: 2, phase: "awaiting_approval" });
    x.noRun();
  });

  it("keeps the B1 Continue receipt and exact replay when the B2-2 evidence also exists", async () => {
    const x = await reentryFixture(makeDir(), undefined, { startedAgoMs: 3 });
    x.f.clock.advance(120_000);
    const chosenAt = x.f.clock.now();
    const generate = x.f.model.doGenerate.bind(x.f.model);
    vi.spyOn(x.f.model, "doGenerate").mockImplementation(async (input) => {
      x.f.clock.advance(5_000);
      return generate(input);
    });
    const app = createApi(x.e, { tokens: [{ token: owner, personId: x.approval.personId }] });
    const { sessionId, generation, checkpoint } = x.key;
    const response = await app.request(`/api/projects/${x.key.projectId}/read-recovery/choice`, {
      method: "POST",
      headers: { Authorization: `Bearer ${owner}`, "Content-Type": "application/json" },
      body: JSON.stringify({ sessionId, generation, checkpoint, choice: "continue" }),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      sessionId,
      generation,
      checkpoint,
      choice: "continue",
      chosenAt,
    });
    await vi.waitFor(() =>
      expect(x.db.prepare("SELECT outcome FROM read_recovery_send").get()).toEqual({
        outcome: "completed",
      }),
    );
    expect(x.f.model.doGenerateCalls).toHaveLength(1);
    const [call] = x.f.model.doGenerateCalls;
    expect(call?.prompt).toEqual(x.j.input.prompt);
    const store = new ResumeStore(x.db, exactCredentialMask(""));
    expect(store.readReentryEvidence({ ...x.j.key, attempt: 1 }, true, true)).toMatchObject({
      kind: "found",
      limits: { millis: 24_997 },
    });
    expect(x.e.reserveReadReentry({ ...x.key, approval: { ...x.approval, chosenAt } })).toEqual({
      state: "held",
      reason: "approval_already_used",
    });
    expect(x.f.model.doGenerateCalls).toHaveLength(1);
    expect(x.ownerRow()).toEqual({ generation: 2, phase: "awaiting_approval" });
    expect(x.f.workers.started).toEqual([]);
  });
});

describe("COW-263 B2-3a1 read-only preparation", () => {
  const dirs: string[] = [];
  const makeDir = () => {
    const dir = mkdtempSync(join(tmpdir(), "cow-b23a1-"));
    dirs.push(dir);
    return dir;
  };
  afterEach(async () => {
    for (const engine of engines) await engine.close();
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it.each([
    ["missing", { state: "ready", calls: [{ receiptState: "missing", resultRef: null }] }],
    [
      "confirmed",
      { state: "ready", calls: [{ receiptState: "candidate", resultRef: { slot: 0 } }] },
    ],
    ["started", { state: "held", reason: "tool_outcome_unconfirmed" }],
    ["unknown", { state: "held", reason: "tool_outcome_unconfirmed" }],
    ["other_attempt", { state: "held", reason: "tool_outcome_unconfirmed" }],
    ["other_confirmed", { state: "held", reason: "tool_outcome_unconfirmed" }],
    ["write", { state: "held", reason: "tool_scope_changed" }],
  ] as const)(
    "distinguishes %s without changing B2-1 or starting a Worker",
    async (receipt, decision) => {
      const x = await reentryFixture(makeDir(), undefined, {
        receipt,
        ...(receipt === "confirmed" ? { toolTiming: "linked" } : {}),
      });
      x.approve();
      const request = { ...x.key, approval: x.approval };
      expect(x.e.inspectReadReentry(request, 3)).toEqual({
        state: "held",
        reason: "reservation_unverified",
      });
      expect(x.e.reserveReadReentry(request)).toEqual({ state: "reserved", generation: 3 });
      const store = new ResumeStore(x.db, exactCredentialMask(""));
      const before = x.db.prepare("SELECT * FROM read_worker_receipt").all();
      expect(store.readReentryEvidence({ ...x.j.key, attempt: 1 })).toMatchObject({
        kind: "found",
        calls: [{ toolName: receipt === "write" ? "write_file" : "read_file" }],
      });
      expect(x.e.inspectReadReentry(request, 3)).toMatchObject(decision);
      const proof = store.readReentryEvidence({ ...x.j.key, attempt: 1 });
      if (proof.kind !== "found") throw new Error("Missing legacy evidence");
      expect(proof.calls?.[0]).not.toHaveProperty("receiptState");
      expect(x.db.prepare("SELECT * FROM read_worker_receipt").all()).toEqual(before);
      expect(x.ownerRow()).toEqual({ generation: 3, phase: "approved" });
      expect(x.f.model.doGenerateCalls).toHaveLength(0);
      expect(x.f.workers.started).toEqual([]);
    },
  );

  it.each([
    [4, 120_000, { state: "ready", limits: { steps: 2, millis: 60_000 } }],
    [0, 120_000, { state: "held", reason: "limits_exhausted" }],
    [4, 0, { state: "held", reason: "limits_exhausted" }],
  ] as const)("uses the proven smaller limits (%s steps, %s ms)", async (steps, millis, result) => {
    const x = await reentryFixture(makeDir(), undefined, { steps, millis });
    x.approve();
    const request = { ...x.key, approval: x.approval };
    expect(x.e.reserveReadReentry(request)).toEqual({ state: "reserved", generation: 3 });
    x.db
      .prepare(`UPDATE actor SET worker_spec=json_set(worker_spec, '$.limits.maxSteps', 2,
      '$.limits.maxRunMinutes', 1) WHERE id=?`)
      .run(x.j.session.row.workerId);
    expect(x.e.inspectReadReentry(request, 3)).toMatchObject(result);
    x.noRun();
  });

  it.each([
    ["confirmed", "linked", { state: "ready", limits: { millis: 5_000 } }],
    ["confirmed", undefined, { state: "held", reason: "allowance_unproven" }],
    ["confirmed", "wrong_call", { state: "held", reason: "allowance_unproven" }],
    ["confirmed", "backwards", { state: "held", reason: "allowance_unproven" }],
    ["missing", "linked", { state: "ready", limits: { millis: 8_000 } }],
  ] as const)("bounds active tool time (%s, %s)", async (receipt, toolTiming, wanted) => {
    const x = await reentryFixture(makeDir(), undefined, {
      receipt,
      millis: 10_000,
      ...(toolTiming ? { toolTiming } : {}),
    });
    x.approve();
    const request = { ...x.key, approval: x.approval };
    expect(x.e.reserveReadReentry(request)).toEqual({ state: "reserved", generation: 3 });
    x.f.clock.advance(120_000);
    const store = new ResumeStore(x.db, exactCredentialMask(""));
    expect(store.readReentryEvidence({ ...x.j.key, attempt: 1 })).toMatchObject({
      kind: "found",
      limits: { millis: toolTiming ? 8_000 : 10_000 },
    });
    expect(x.e.inspectReadReentry(request, 3)).toMatchObject(wanted);
    expect(x.f.workers.started).toEqual([]);
    expect(x.f.model.doGenerateCalls).toHaveLength(0);
  });

  it.each(["not-a-date", "2099-01-01T00:00:00.000Z", null])(
    "holds preparation when the origin active duration is unproved (%s)",
    async (startedAt) => {
      const x = await reentryFixture(makeDir());
      x.approve();
      const request = { ...x.key, approval: x.approval };
      expect(x.e.reserveReadReentry(request)).toEqual({ state: "reserved", generation: 3 });
      const actual = ResumeStore.prototype.readAttempt;
      const attempt = vi.spyOn(ResumeStore.prototype, "readAttempt").mockImplementation(function (
        this: ResumeStore,
        key,
        n,
      ) {
        const value = actual.call(this, key, n);
        if (!value || key.requestKey !== x.j.key.requestKey || n !== 1) return value;
        return startedAt === null ? { ...value, finishedAt: null } : { ...value, startedAt };
      });
      try {
        expect(x.e.inspectReadReentry(request, 3)).toEqual({
          state: "held",
          reason: "allowance_unproven",
        });
      } finally {
        attempt.mockRestore();
      }
      expect(x.ownerRow()).toEqual({ generation: 3, phase: "approved" });
      x.noRun();
    },
  );

  it.each(["recovery_not_sent", "recovery_uncertain"])(
    "charges only entered replay time (%s)",
    async (disposition) => {
      const x = await reentryFixture(makeDir());
      x.approve();
      const { projectId, sessionId, generation, checkpoint } = x.key;
      const key = x.j.key;
      const store = new ResumeStore(x.db, exactCredentialMask(""));
      x.db
        .prepare("INSERT INTO read_recovery_send VALUES (?,?,?,?,?,?,?, 'not_sent')")
        .run(projectId, sessionId, generation, checkpoint, key.generation, key.requestKey, 1);
      expect(store.startAttempt(key, 2, x.f.clock.iso())).toBe(true);
      x.f.clock.advance(5_000);
      expect(store.finishAttempt(key, 2, "failed", null, x.f.clock.iso(), { disposition })).toBe(
        true,
      );
      const request = { ...x.key, approval: x.approval };
      if (disposition === "recovery_not_sent") {
        expect(x.e.reserveReadReentry(request)).toEqual({ state: "reserved", generation: 3 });
        expect(x.e.inspectReadReentry(request, 3)).toMatchObject({
          state: "ready",
          limits: { steps: 4, millis: 30_000 },
        });
      } else {
        expect(x.e.reserveReadReentry(request)).toEqual({
          state: "held",
          reason: "budget_unproven",
        });
      }
      x.noRun();
    },
  );

  it("does not treat a legacy reservation as a proven checkout", async () => {
    const x = await reentryFixture(makeDir(), undefined, { noCheckout: true });
    x.approve();
    const request = { ...x.key, approval: x.approval };
    expect(x.e.reserveReadReentry(request)).toEqual({ state: "reserved", generation: 3 });
    expect(x.e.inspectReadReentry(request, 3)).toEqual({
      state: "held",
      reason: "checkout_unproven",
    });
    expect(x.ownerRow()).toEqual({ generation: 3, phase: "approved" });
    x.noRun();
  });

  async function readyToConsume(x: Awaited<ReturnType<typeof reentryFixture>>) {
    x.approve();
    const request = { ...x.key, approval: x.approval };
    const generation = x.key.generation + 1;
    expect(x.e.reserveReadReentry(request)).toEqual({ state: "reserved", generation });
    const controller = new AbortController();
    const verifySavedReadCheckout = vi.fn(async () => true);
    const proof = await preflightReadReentry(
      x.e,
      { verifySavedReadCheckout },
      request,
      generation,
      controller.signal,
    );
    expect(proof.state).toBe("ready");
    return { proof, controller, request, verifySavedReadCheckout };
  }

  it.each([
    "all",
    "partial",
    "moved",
    "lost-before",
    "lost-during",
    "crash",
    "budget",
    "cancel",
    "expired",
  ] as const)("registers a consumed read generation and fences replay (%s)", async (mode) => {
    const x = await reentryFixture(makeDir(), undefined, {
      receipt: mode === "partial" ? "confirmed" : "missing",
      firstCheckpoint: true,
      fullHistory: true,
      twoMissing: true,
      ...(mode === "partial" ? { toolTiming: "linked" as const } : {}),
    });
    const { proof, controller } = await readyToConsume(x);
    if (proof.state !== "ready") throw new Error("Missing approved proof.");
    const consumed = x.e.consumeReadReentry(proof, controller.signal);
    if (consumed.state !== "consumed") throw new Error("Missing consumed owner.");
    const identity = x.db
      .prepare(
        "SELECT boot_id AS bootId,role_id AS roleId,generation,checkpoint FROM read_worker_owner",
      )
      .get() as { bootId: string; roleId: string; generation: number; checkpoint: number };
    const owner = consumed.owner;
    const binding = { ...identity, projectId: owner.projectId, sessionId: owner.sessionId };
    const row = x.e.board.getSession(owner.sessionId);
    if (!row || row.model === null) throw new Error("Missing consumed session.");
    const request = {
      sessionId: row.id,
      issueId: row.issueId,
      workerId: row.workerId,
      role: row.roleId,
      model: row.model,
      effort: row.effort,
      directive: "",
      branch: null,
      baseRef: proof.checkout.head,
    };
    const blocking = ["lost-during", "crash", "budget", "cancel"].includes(mode);
    let entered!: () => void;
    const inside = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let release!: () => void;
    const wait = new Promise<void>((resolve) => {
      release = resolve;
    });
    const calls = vi.fn(async (call: { tool: string; input: unknown }) => {
      if (call.tool === "read_file" && blocking) {
        entered();
        await wait;
      }
      return {
        result: { text: "file" },
        detachedHead: mode === "moved" ? "b".repeat(64) : proof.checkout.head,
      };
    });
    const workspace = new RunnerReadOnlyWorkspace({
      client: { call: calls as never },
      probe: async () => ({ status: "ready", readOnlyWorkspaces: true }),
      readHead: async () => {
        throw new Error("Unexpected branch lookup");
      },
    });
    const workers = new BuiltinWorkers({
      board: x.e.board,
      log: x.e.log,
      ids: x.e.ids,
      clock: x.f.clock,
      connector: x.e.connector,
      workspace,
    });
    const store = new ResumeStore(x.db, exactCredentialMask(""));
    const origin = { ...x.j.key, attempt: 1 };
    const evidence = store.readReentryEvidence(origin, false, true);
    if (evidence.kind !== "found") throw new Error("No evidence.");
    if (mode === "lost-before")
      x.db.prepare("UPDATE read_worker_owner SET generation=generation+1").run();
    if (mode === "expired") x.f.clock.advance(proof.limits.millis);
    const running = workers.resumeConsumedRead(request, {
      owner,
      binding,
      store,
      origin,
      expected: evidence,
      limits: proof.limits,
    });
    let canceled: Promise<void> | undefined;
    if (blocking) {
      await inside;
      if (mode === "lost-during")
        x.db.prepare("UPDATE read_worker_owner SET generation=generation+1").run();
      if (mode === "crash") await x.e.close();
      if (mode === "budget") workers.requestBudgetStop(owner.projectId, true);
      if (mode === "cancel") canceled = workers.cancel(row.id, "fixture cancel");
      release();
    }
    const ready = mode === "all" || mode === "partial";
    expect(await running).toEqual({ state: ready ? "ready" : "held" });
    await canceled;
    const readCalls = calls.mock.calls.filter(([call]) => call.tool === "read_file");
    if (mode !== "crash") {
      const owned = x.e.log.list({
        projectId: owner.projectId,
        types: ["session.read_runtime_owned"],
      });
      expect(owned.filter(({ line }) => line.payload.sessionId === row.id)).toHaveLength(
        mode === "lost-before" ? 1 : 2,
      );
    }

    expect(readCalls).toHaveLength(mode === "all" ? 2 : mode === "partial" || blocking ? 1 : 0);
    if (mode === "partial") expect(readCalls[0]?.[0].input).toEqual({ path: "second.txt" });
    expect(x.f.model.doGenerateCalls).toHaveLength(0);
    if (mode === "crash") {
      const restarted = await x.restart();
      const db = restarted.database.sqlite;
      expect(db.prepare("SELECT outcome FROM read_worker_receipt WHERE slot=0").pluck().get()).toBe(
        "started",
      );
      expect(
        db
          .prepare(
            "SELECT 1 FROM resume_request_snapshot WHERE snapshot_id LIKE 'read-settlement-v1:%'",
          )
          .get(),
      ).toBeUndefined();
      expect(db.prepare("SELECT generation FROM read_worker_owner").pluck().get()).toBeGreaterThan(
        binding.generation,
      );
      return;
    }
    if (mode === "moved") {
      expect(x.e.board.getSession(row.id)?.state).toBe("error");
      expect(
        x.db
          .prepare(
            "SELECT 1 FROM resume_request_snapshot WHERE snapshot_id LIKE 'read-consumed-v1:%'",
          )
          .get(),
      ).toBeDefined();
      expect(x.db.prepare("SELECT choice FROM read_recovery_ticket").pluck().get()).toBe(
        "continue",
      );
    }
    if (ready) {
      expect(store.readReentryTiming(binding, origin)).toMatchObject({
        settledAt: x.f.clock.now(),
      });
      expect(x.e.board.getSession(row.id)?.state).not.toBe("complete");
      expect(
        await workers.resumeConsumedRead(request, {
          owner,
          binding,
          store,
          origin,
          expected: evidence,
          limits: proof.limits,
        }),
      ).toEqual({ state: "held" });
      expect(calls.mock.calls.filter(([call]) => call.tool === "read_file")).toHaveLength(
        readCalls.length,
      );
      await expect(workers.prompt(row.id, "must not run")).rejects.toThrow();
      await workers.cancel(row.id, "fixture complete");
    } else {
      expect(
        x.db
          .prepare(
            "SELECT 1 FROM resume_request_snapshot WHERE snapshot_id LIKE 'read-settlement-v1:%'",
          )
          .get(),
      ).toBeUndefined();
    }
    if (mode === "budget")
      expect(isBudgetHeld(x.e.log, owner.projectId, row.id, row.issueId)).toBe(true);
    if (mode === "cancel") expect(x.e.board.getSession(row.id)?.state).toBe("canceled");
  });

  it("binds consumed approval to its exact prior call and settles only a missing receipt", async () => {
    const x = await reentryFixture(makeDir(), undefined, {
      receipt: "missing",
      firstCheckpoint: true,
    });
    const { proof, controller } = await readyToConsume(x);
    expect(x.e.consumeReadReentry(proof, controller.signal)).toEqual({
      state: "consumed",
      generation: 3,
      owner: expect.any(Object),
    });
    const owner = x.db
      .prepare(
        "SELECT boot_id AS bootId, role_id AS roleId, generation, checkpoint FROM read_worker_owner",
      )
      .get() as {
      bootId: string;
      roleId: string;
      generation: number;
      checkpoint: number;
    };
    const key = { ...owner, projectId: x.key.projectId, sessionId: x.key.sessionId };
    const store = new ResumeStore(x.db, exactCredentialMask(""));
    const origin = { ...x.j.key, attempt: 1 };
    const input = { path: "fixture.txt" };
    const call = { slot: 0, toolName: "read_file", input };
    expect(
      x.db
        .prepare(
          "SELECT count(*) AS n FROM resume_request_snapshot WHERE snapshot_id LIKE 'read-consumed-v1:%'",
        )
        .get(),
    ).toEqual({ n: 1 });
    expect(
      store.writeReentryReceipt({ ...key, bootId: "stale" }, origin, call, { kind: "start" }),
    ).toBe(false);
    expect(
      store.writeReentryReceipt(key, { ...origin, requestKey: "wrong" }, call, { kind: "start" }),
    ).toBe(false);
    expect(
      store.writeReentryReceipt(
        key,
        origin,
        { ...call, input: { path: "different" } },
        { kind: "start" },
      ),
    ).toBe(false);
    expect(
      store.writeReentryReceipt(
        key,
        origin,
        { ...call, toolName: "write_file" },
        { kind: "start" },
      ),
    ).toBe(false);
    const binding = x.db
      .prepare(
        "SELECT input_json AS json, snapshot_id AS id FROM resume_request_snapshot WHERE snapshot_id LIKE 'read-consumed-v1:%'",
      )
      .get() as { json: string; id: string };
    expect(() =>
      x.db
        .prepare("UPDATE resume_request_snapshot SET input_json=? WHERE snapshot_id=?")
        .run("[]", binding.id),
    ).toThrow();
    x.db.exec("DROP TRIGGER resume_snapshot_immutable");
    x.db
      .prepare(
        "UPDATE resume_request_snapshot SET input_json=?, verified_bytes=2 WHERE snapshot_id=?",
      )
      .run("[]", binding.id);
    expect(store.writeReentryReceipt(key, origin, call, { kind: "start" })).toBe(false);
    x.db
      .prepare(
        "UPDATE resume_request_snapshot SET input_json=?,verified_bytes=? WHERE snapshot_id=?",
      )
      .run(binding.json, Buffer.byteLength(binding.json), binding.id);
    expect(
      store.writeReentryReceipt({ ...key, sessionId: "other" }, origin, call, { kind: "start" }),
    ).toBe(false);
    expect(
      store.writeReentryReceipt({ ...key, generation: 2 }, origin, call, { kind: "start" }),
    ).toBe(false);
    expect(x.db.prepare("SELECT count(*) AS n FROM read_worker_receipt").get()).toEqual({ n: 0 });
    expect(store.writeReentryReceipt(key, origin, call, { kind: "start" })).toBe(true);
    expect(store.writeReentryReceipt(key, origin, call, { kind: "start" })).toBe(false);
    expect(
      store.writeReentryReceipt({ ...key, generation: 4 }, origin, call, {
        kind: "finish",
        record: { result: "saved" },
      }),
    ).toBe(false);
    expect(
      store.writeReentryReceipt(key, origin, call, { kind: "finish", record: { result: "saved" } }),
    ).toBe(true);
    expect(
      store.writeReentryReceipt(key, origin, call, { kind: "finish", record: { result: "saved" } }),
    ).toBe(false);
    expect(
      store.readToolReceipt(
        { ...origin, generation: 1, roleId: key.roleId, slot: 0 },
        store.toolInputDigest("read_file", input),
      ),
    ).toEqual({ kind: "candidate", result: "saved" });
  });

  it.each([false, true])(
    "charges later missing receipt time from consumption, overclaim=%s",
    async (overclaim) => {
      const x = await reentryFixture(makeDir(), undefined, {
        receipt: "missing",
        firstCheckpoint: true,
      });
      const { proof, controller } = await readyToConsume(x);
      if (proof.state !== "ready") throw new Error("Missing approved proof.");
      expect(x.e.consumeReadReentry(proof, controller.signal)).toMatchObject({
        state: "consumed",
        generation: 3,
      });
      const owner = x.db
        .prepare(
          "SELECT boot_id AS bootId,role_id AS roleId,generation,checkpoint FROM read_worker_owner",
        )
        .get() as { bootId: string; roleId: string; generation: number; checkpoint: number };
      const key = { ...owner, projectId: x.key.projectId, sessionId: x.key.sessionId };
      const store = new ResumeStore(x.db, exactCredentialMask(""));
      const origin = { ...x.j.key, attempt: 1 };
      const call = { slot: 0, toolName: "read_file", input: { path: "fixture.txt" } };
      expect(store.readReentryTiming(key, origin)).toEqual({ consumedAt: x.f.clock.now() });
      expect(store.settleReentryTools(key, origin, x.f.clock.iso())).toBe(false);
      expect(store.writeReentryReceipt(key, origin, call, { kind: "start" })).toBe(true);
      x.f.clock.advance(200);
      expect(
        store.writeReentryReceipt(key, origin, call, {
          kind: "finish",
          record: { result: "saved" },
        }),
      ).toBe(true);
      expect(store.readReentryEvidence(origin, false, true)).toMatchObject({
        kind: "found",
        toolMillis: undefined,
      });
      expect(store.settleReentryTools({ ...key, bootId: "wrong" }, origin, x.f.clock.iso())).toBe(
        false,
      );
      expect(
        store.settleReentryTools(key, origin, new Date(x.f.clock.now() - 201).toISOString()),
      ).toBe(false);
      expect(store.settleReentryTools(key, origin, x.f.clock.iso())).toBe(true);
      expect(() =>
        x.db
          .prepare(
            "UPDATE resume_request_snapshot SET created_at=? WHERE snapshot_id LIKE 'read-settlement-v1:%'",
          )
          .run(x.f.clock.iso()),
      ).toThrow();
      expect(store.settleReentryTools(key, origin, x.f.clock.iso())).toBe(false);
      expect(store.readReentryTiming(key, origin)).toEqual({
        consumedAt: x.f.clock.now() - 200,
        settledAt: x.f.clock.now(),
        cumulativeMillis: 200,
      });
      x.db.prepare("UPDATE read_worker_owner SET checkpoint=checkpoint+1").run();
      const next = {
        projectId: key.projectId,
        sessionId: key.sessionId,
        generation: 3,
        requestKey: "next-fixture",
        attempt: 1,
      };
      const intent = store.readIntent(origin);
      if (!intent) throw new Error("Missing origin.");
      store.startJournalAttempt(
        next,
        {
          roleId: key.roleId,
          settingsFingerprint: x.j.binding.settingsFingerprint,
          expectedGeneration: 3,
        },
        intent.input,
        1,
        x.f.clock.iso(),
        { steps: proof.limits.steps - 1, millis: proof.limits.millis - 200 + (overclaim ? 1 : 0) },
      );
      x.f.clock.advance(100);
      store.finishAttempt(next, 1, "completed", null, x.f.clock.iso(), {
        content: [{ type: "text", text: "done" }],
        finishReason: "stop",
      });
      expect(store.readReentryChain(next, 4)).toEqual(
        overclaim
          ? { kind: "held" }
          : {
              kind: "verified",
              limits: { steps: proof.limits.steps - 1, millis: proof.limits.millis - 300 },
            },
      );
      if (!overclaim) {
        x.db.prepare("UPDATE read_worker_receipt SET result_json=? WHERE slot=0").run('"changed"');
        expect(store.readReentryChain(next, 4)).toEqual({ kind: "held" });
        x.db.prepare("UPDATE read_worker_receipt SET result_json=? WHERE slot=0").run('"saved"');
        expect(store.readReentryChain(next, 4).kind).toBe("verified");
        // Alter historical binding only in this corruption fixture to model originally confirmed without timing evidence.
        x.db.exec("DROP TRIGGER resume_snapshot_immutable");
        const row = x.db
          .prepare(
            "SELECT snapshot_id AS id,input_json AS json FROM resume_request_snapshot WHERE snapshot_id LIKE 'read-consumed-v1:%'",
          )
          .get() as { id: string; json: string };
        const [binding] = JSON.parse(row.json);
        binding[9] = [];
        const json = JSON.stringify([
          binding,
          createHash("sha256")
            .update(JSON.stringify([row.id, binding]))
            .digest("hex"),
        ]);
        x.db
          .prepare(
            "UPDATE resume_request_snapshot SET input_json=?,verified_bytes=? WHERE snapshot_id=?",
          )
          .run(json, Buffer.byteLength(json), row.id);
        expect(store.readReentryChain(next, 4)).toEqual({ kind: "held" });
      }
    },
  );

  it("settles only the complete receipt batch and refuses a lost owner", async () => {
    const x = await reentryFixture(makeDir(), undefined, {
      receipt: "missing",
      firstCheckpoint: true,
      twoMissing: true,
    });
    const { proof, controller } = await readyToConsume(x);
    if (proof.state !== "ready") throw new Error("Missing approved proof.");
    expect(x.e.consumeReadReentry(proof, controller.signal).state).toBe("consumed");
    const owner = x.db
      .prepare(
        "SELECT boot_id AS bootId,role_id AS roleId,generation,checkpoint FROM read_worker_owner",
      )
      .get() as { bootId: string; roleId: string; generation: number; checkpoint: number };
    const key = { ...owner, projectId: x.key.projectId, sessionId: x.key.sessionId };
    const origin = { ...x.j.key, attempt: 1 };
    const store = new ResumeStore(x.db, exactCredentialMask(""));
    const first = { slot: 0, toolName: "read_file", input: { path: "fixture.txt" } };
    const second = { slot: 1, toolName: "read_file", input: { path: "second.txt" } };
    const start = x.f.clock.now();
    expect(store.writeReentryReceipt(key, origin, first, { kind: "start" })).toBe(true);
    x.f.clock.advance(100);
    expect(
      store.writeReentryReceipt(key, origin, first, {
        kind: "finish",
        record: { result: "first" },
      }),
    ).toBe(true);
    expect(store.settleReentryTools(key, origin, x.f.clock.iso())).toBe(false);
    expect(store.readReentryTiming(key, origin)).toEqual({ consumedAt: start });
    expect(store.writeReentryReceipt(key, origin, second, { kind: "start" })).toBe(true);
    x.f.clock.advance(200);
    expect(
      store.writeReentryReceipt(key, origin, second, {
        kind: "finish",
        record: { result: "second" },
      }),
    ).toBe(true);
    expect(store.settleReentryTools(key, origin, x.f.clock.iso())).toBe(true);
    expect(store.readReentryTiming(key, origin)).toEqual({
      consumedAt: start,
      settledAt: start + 300,
      cumulativeMillis: 300,
    });
    x.db.prepare("UPDATE read_worker_owner SET generation=generation+1").run();
    expect(store.readReentryTiming(key, origin)).toBeUndefined();
    expect(store.settleReentryTools(key, origin, x.f.clock.iso())).toBe(false);
  });

  it.each(["IGNORE", "ABORT"])(
    "rolls back consumption if durable binding insert is %s",
    async (kind) => {
      const x = await reentryFixture(makeDir(), undefined, { firstCheckpoint: true });
      const { proof, controller } = await readyToConsume(x);
      x.db.exec(`CREATE TEMP TRIGGER reject_consumed_binding BEFORE INSERT ON resume_request_snapshot
      WHEN NEW.snapshot_id LIKE 'read-consumed-v1:%' BEGIN SELECT RAISE(${kind === "IGNORE" ? "IGNORE" : "ABORT, 'fixture refusal'"}); END;`);
      expect(x.e.consumeReadReentry(proof, controller.signal)).toEqual({
        state: "held",
        reason: "storage_unconfirmed",
      });
      expect(x.ownerRow()).toEqual({ generation: 3, phase: "approved" });
      expect(
        x.db
          .prepare(
            "SELECT count(*) AS n FROM resume_request_snapshot WHERE snapshot_id LIKE 'read-consumed-v1:%'",
          )
          .get(),
      ).toEqual({ n: 0 });
    },
  );

  it.each([false, true])(
    "retains prior-key receipt outcome after restart, settled=%s",
    async (settled) => {
      const x = await reentryFixture(makeDir(), undefined, {
        receipt: "missing",
        firstCheckpoint: true,
        toolTiming: "linked",
      });
      const { proof, controller, request } = await readyToConsume(x);
      expect(x.e.consumeReadReentry(proof, controller.signal)).toEqual({
        state: "consumed",
        generation: 3,
        owner: expect.any(Object),
      });
      const owner = x.db
        .prepare(
          "SELECT boot_id AS bootId,role_id AS roleId,generation,checkpoint FROM read_worker_owner",
        )
        .get() as { bootId: string; roleId: string; generation: number; checkpoint: number };
      const key = { ...owner, projectId: x.key.projectId, sessionId: x.key.sessionId };
      const origin = { ...x.j.key, attempt: 1 };
      const call = { slot: 0, toolName: "read_file", input: { path: "fixture.txt" } };
      const store = new ResumeStore(x.db, exactCredentialMask(""));
      expect(store.writeReentryReceipt(key, origin, call, { kind: "start" })).toBe(true);
      if (settled)
        expect(
          store.writeReentryReceipt(key, origin, call, {
            kind: "finish",
            record: { result: "saved" },
          }),
        ).toBe(true);
      await x.e.close();
      const restarted = await x.restart();
      const db = restarted.database.sqlite;
      const reopened = new ResumeStore(db, exactCredentialMask(""));
      expect(
        reopened.writeReentryReceipt(key, origin, call, {
          kind: "finish",
          record: { result: "late" },
        }),
      ).toBe(false);
      expect(reopened.readReentryEvidence(origin, false, true)).toMatchObject({
        kind: "found",
        ambiguousTools: !settled,
        calls: [{ receiptState: settled ? "candidate" : "hold" }],
      });
      const fresh = { ...request, generation: 4, approval: { ...x.approval, generation: 4 } };
      db.prepare(
        "UPDATE read_recovery_ticket SET choice='continue',chosen_by=?,chosen_at=? WHERE generation=4",
      ).run(x.approval.personId, x.approval.chosenAt);
      expect(restarted.reserveReadReentry(fresh)).toEqual({ state: "reserved", generation: 5 });
      expect(restarted.inspectReadReentry(fresh, 5)).toMatchObject(
        settled ? { state: "ready" } : { state: "held", reason: "tool_outcome_unconfirmed" },
      );
    },
  );

  it("reopens a recovered error only through the consumed approval and returns a fenced owner", async () => {
    const x = await reentryFixture(makeDir(), undefined, { firstCheckpoint: true });
    const { proof, controller } = await readyToConsume(x);
    const row = x.e.board.getSession(x.key.sessionId);
    expect(row?.state).toBe("error");
    if (!row) throw new Error("Missing session fixture.");
    const issue = x.e.board.getIssue(row.issueId);
    if (!issue) throw new Error("Missing issue fixture.");
    expect(() =>
      x.e.board.setSessionState(x.key.sessionId, "active", {
        projectId: x.key.projectId,
        threadId: issue.threadId,
        actor: { kind: "system", id: x.e.system.id },
        trust: "relay",
      }),
    ).toThrow();
    const consumed = x.e.consumeReadReentry(proof, controller.signal);
    expect(consumed).toMatchObject({ state: "consumed", generation: 3, owner: expect.any(Object) });
    if (consumed.state !== "consumed") throw new Error("Missing consumed owner.");
    expect(x.e.board.getSession(x.key.sessionId)?.state).toBe("active");
    expect(
      x.e.log.list({ sessionId: x.key.sessionId, types: ["activity.created"], latest: 1 })[0]?.line,
    ).toMatchObject({
      actor: { kind: "system", id: x.e.system.id },
      payload: { type: "action", action: "read_reentry" },
    });
    expect(consumed.owner).toMatchObject({
      projectId: x.key.projectId,
      sessionId: x.key.sessionId,
      checkout: { repository: "acme/app", head: "a".repeat(64) },
    });
    expect(Object.isFrozen(consumed.owner)).toBe(true);
    expect(Object.isFrozen(consumed.owner.checkout)).toBe(true);
    expect(() => consumed.owner.assert()).not.toThrow();
    x.db.exec("UPDATE read_worker_owner SET generation=generation+1");
    expect(() => consumed.owner.assert()).toThrow(ReadOwnershipLost);
    x.db.exec("UPDATE read_worker_owner SET generation=3,boot_id='other-boot'");
    expect(() => consumed.owner.assert()).toThrow(ReadOwnershipLost);
    x.noRun();
  });

  it.each(["role_busy", "capacity", "later_terminal", "canceled", "complete", "reopen_ignored"])(
    "holds the consumed approval atomically for %s",
    async (mode) => {
      const x = await reentryFixture(makeDir(), undefined, { firstCheckpoint: true });
      const { proof, controller } = await readyToConsume(x);
      const row = x.e.board.getSession(x.key.sessionId);
      if (!row) throw new Error("Missing fixture row.");
      const meta = {
        projectId: x.key.projectId,
        threadId: null,
        actor: { kind: "system" as const, id: x.e.system.id },
        trust: "relay" as const,
      };
      if (mode === "role_busy") {
        x.e.board.createSession(
          {
            issueId: row.issueId,
            workerId: row.workerId,
            roleId: row.roleId,
            model: row.model ?? "test-model",
            effort: row.effort,
            trigger: "worker_call",
            directiveCommentId: row.directiveCommentId,
            writes: false,
            branch: null,
            state: "active",
          },
          meta,
        );
      }
      if (mode === "capacity") vi.spyOn(x.e.board, "countWorkerSlots").mockReturnValue(2);
      if (mode === "later_terminal")
        x.e.log.append({
          ...meta,
          type: "session.updated",
          payload: {
            sessionId: row.id,
            issueId: row.issueId,
            state: { from: "active", to: "error" },
          },
        });
      if (mode === "canceled" || mode === "complete") x.e.board.setSessionState(row.id, mode, meta);
      if (mode === "reopen_ignored")
        x.db.exec(
          "CREATE TEMP TRIGGER refuse_reopen BEFORE UPDATE ON agent_session WHEN NEW.state='active' BEGIN SELECT RAISE(IGNORE); END",
        );
      const before = x.e.board.getSession(row.id)?.state;
      expect(x.e.consumeReadReentry(proof, controller.signal)).toMatchObject({ state: "held" });
      expect(x.e.board.getSession(row.id)?.state).toBe(before);
      expect(x.ownerRow()).toEqual({ generation: 3, phase: "approved" });
      expect(
        x.db
          .prepare(
            "SELECT count(*) AS n FROM resume_request_snapshot WHERE snapshot_id LIKE 'read-consumed-v1:%'",
          )
          .get(),
      ).toEqual({ n: 0 });
      x.noRun();
    },
  );

  it.each(["pending", "active", "awaitingInput"] as const)(
    "keeps the existing open state %s without reopening",
    async (state) => {
      const x = await reentryFixture(makeDir(), undefined, { firstCheckpoint: true });
      // An already open, stopped session remains in its current state.
      x.db.prepare("UPDATE agent_session SET state=? WHERE id=?").run(state, x.key.sessionId);
      const { proof, controller } = await readyToConsume(x);
      expect(x.e.consumeReadReentry(proof, controller.signal)).toMatchObject({ state: "consumed" });
      expect(x.e.board.getSession(x.key.sessionId)?.state).toBe(state);
      x.noRun();
      await x.e.close();
      const restarted = await x.restart();
      expect(
        restarted.database.sqlite.prepare("SELECT generation,phase FROM read_worker_owner").get(),
      ).toEqual({ generation: 4, phase: "awaiting_approval" });
      expect(x.f.workers.started).toEqual([]);
      expect(x.f.model.doGenerateCalls).toHaveLength(0);
    },
  );

  it("consumes a checked reservation once across SQLite connections, without starting a Worker", async () => {
    const x = await reentryFixture(makeDir(), undefined, { firstCheckpoint: true });
    const { proof, controller, verifySavedReadCheckout } = await readyToConsume(x);
    const rival = new Database(x.databasePath, { timeout: 0 });
    const gate = x.e.board.workerBudgetBlock.bind(x.e.board);
    const entered = vi.spyOn(x.e.board, "workerBudgetBlock").mockImplementation((project) => {
      expect(x.db.inTransaction).toBe(true);
      expect(() => rival.exec("BEGIN IMMEDIATE")).toThrow(/database is locked/);
      return gate(project);
    });
    try {
      expect(x.e.consumeReadReentry({ ...proof }, controller.signal)).toMatchObject({
        state: "held",
      });
      const results = await Promise.all(
        [1, 2].map(async () => x.e.consumeReadReentry(proof, controller.signal)),
      );
      expect(results).toEqual([
        { state: "consumed", generation: 3, owner: expect.any(Object) },
        { state: "held", reason: "reservation_unverified" },
      ]);
      expect(entered).toHaveBeenCalledTimes(1);
      expect(verifySavedReadCheckout).toHaveBeenCalledTimes(1);
      expect(rival.prepare("SELECT generation, phase FROM read_worker_owner").get()).toEqual({
        generation: 3,
        phase: "running",
      });
      x.noRun();
    } finally {
      entered.mockRestore();
      rival.close();
    }
  });

  it.each([
    ["expiry", "reservation_unverified"],
    ["owner", "approval_unverified"],
    ["budget", "budget_stop_requested"],
    ["persistent_hold", "budget_stop_requested"],
    ["dispatch", "dispatch_stopped"],
    ["role", "scope_changed"],
    ["model", "reentry_evidence_unverified"],
    ["repo", "checkout_unproven"],
    ["exhausted", "limits_exhausted"],
    ["aborted", "aborted"],
    ["latest", "conversation_unverified"],
    ["changed", "reentry_evidence_changed"],
  ] as const)("does not consume after preflight when %s changes", async (change, reason) => {
    const x = await reentryFixture(makeDir(), undefined, {
      firstCheckpoint: true,
      priorRecovery: change === "latest",
    });
    const { proof, controller } = await readyToConsume(x);
    if (change === "expiry") x.f.clock.advance(16 * 60_000);
    if (change === "owner")
      x.db
        .prepare("UPDATE project SET owner_id=(SELECT owner_id FROM project WHERE id=?) WHERE id=?")
        .run(x.f.foreign, x.key.projectId);
    if (change === "budget" || change === "persistent_hold")
      stopProjectBudget(x.e, x.key.projectId);
    if (change === "persistent_hold") {
      retainBudgetSession(x.e, x.key.projectId, x.key.sessionId);
      expect(
        x.e.inspectReadReentry({ ...x.key, approval: x.approval }, x.key.generation + 1),
      ).toEqual({ state: "held", reason });
    }
    if (change === "dispatch")
      vi.spyOn(x.e, "workerDispatchState", "get").mockReturnValue("paused");
    if (change === "role")
      x.db.prepare("UPDATE actor SET disabled=1 WHERE id=?").run(x.j.session.row.workerId);
    if (change === "model")
      x.db.prepare("UPDATE agent_session SET model='other-model' WHERE id=?").run(x.key.sessionId);
    if (change === "repo")
      x.db
        .prepare("UPDATE project SET settings=json_set(settings,'$.repo','other/repo') WHERE id=?")
        .run(x.key.projectId);
    if (change === "aborted") controller.abort();
    if (change === "latest") {
      const fp = x.db
        .prepare("SELECT settings_fingerprint AS fp FROM resume_model_boundary")
        .get() as { fp: string };
      // Insert a test-only historical request at the same checkpoint, after the
      // original owner but before the approval. Keep the real reservation intact.
      const fresh = { ...x.j.key, requestKey: "newer-fixture-request" };
      x.db.transaction(() => {
        x.db.exec("UPDATE read_worker_owner SET generation=2, phase='running'");
        const store = new ResumeStore(x.db, exactCredentialMask(""));
        store.startJournalAttempt(
          fresh,
          { roleId: x.j.binding.roleId, settingsFingerprint: fp.fp },
          x.j.input,
          1,
          x.f.clock.iso(),
          { steps: 4, millis: 30_000 },
          { repository: "acme/app", head: "a".repeat(64) },
        );
        store.finishAttempt(fresh, 1, "failed", null, x.f.clock.iso(), {
          disposition: "not_sent_deadline_or_abort",
        });
        x.db
          .prepare("UPDATE read_worker_owner SET generation=?, phase='approved'")
          .run(x.key.generation + 1);
      })();
    }
    if (change === "exhausted" || change === "changed") {
      const prepare = x.e.connector.prepareReadReplay.bind(x.e.connector);
      vi.spyOn(x.e.connector, "prepareReadReplay").mockImplementation((...args) => {
        const replay = prepare(...args);
        if (replay.kind === "ready") {
          const evidence = replay.store.readReentryEvidence.bind(replay.store);
          vi.spyOn(replay.store, "readReentryEvidence").mockImplementation((...params) => {
            const result = evidence(...params);
            return result.kind === "found"
              ? { ...result, limits: { ...result.limits, millis: change === "exhausted" ? 0 : 1 } }
              : result;
          });
        }
        return replay;
      });
    }
    expect(x.e.consumeReadReentry(proof, controller.signal)).toEqual({ state: "held", reason });
    expect(x.ownerRow()).toEqual({ generation: x.key.generation + 1, phase: "approved" });
    x.noRun();
  });

  it.each(["IGNORE", "ROLLBACK"] as const)(
    "keeps the approval when UPDATE triggers %s",
    async (action) => {
      const x = await reentryFixture(makeDir(), undefined, { firstCheckpoint: true });
      const { proof, controller } = await readyToConsume(x);
      x.db.exec(`CREATE TEMP TRIGGER fixture_consume_failure BEFORE UPDATE ON read_worker_owner
      WHEN NEW.phase='running' BEGIN SELECT RAISE(${action === "IGNORE" ? "IGNORE" : "ROLLBACK, 'fixture rollback'"}); END`);
      expect(x.e.consumeReadReentry(proof, controller.signal)).toEqual({
        state: "held",
        reason: action === "IGNORE" ? "reservation_unverified" : "storage_unconfirmed",
      });
      expect(x.ownerRow()).toEqual({ generation: 3, phase: "approved" });
      x.noRun();
    },
  );

  it("rolls the UPDATE back when interrupted before commit", async () => {
    const x = await reentryFixture(makeDir(), undefined, { firstCheckpoint: true });
    const { proof, controller } = await readyToConsume(x);
    x.db.function("fixture_consume_abort", () => {
      controller.abort();
      return 0;
    });
    x.db.exec(`CREATE TEMP TRIGGER fixture_consume_abort_after AFTER UPDATE ON read_worker_owner
      WHEN NEW.phase='running' BEGIN SELECT fixture_consume_abort(); END`);
    expect(x.e.consumeReadReentry(proof, controller.signal)).toEqual({
      state: "held",
      reason: "aborted",
    });
    expect(x.ownerRow()).toEqual({ generation: 3, phase: "approved" });
    x.noRun();
  });

  it.each([false, true])(
    "asks again after consuming and restarting (send evidence = %s)",
    async (sent) => {
      const x = await reentryFixture(makeDir(), undefined, { firstCheckpoint: true });
      const { proof, controller, request } = await readyToConsume(x);
      expect(x.e.consumeReadReentry(proof, controller.signal)).toEqual({
        state: "consumed",
        generation: 3,
        owner: expect.any(Object),
      });
      expect(x.e.board.getSession(x.key.sessionId)?.state).toBe("active");
      if (sent) {
        const fp = x.db
          .prepare("SELECT settings_fingerprint AS fp FROM resume_model_boundary")
          .get() as { fp: string };
        const inFlight = { ...x.j.key, requestKey: "synthetic-in-flight" };
        new ResumeStore(x.db, exactCredentialMask("")).startJournalAttempt(
          inFlight,
          { roleId: x.j.binding.roleId, settingsFingerprint: fp.fp },
          x.j.input,
          1,
          x.f.clock.iso(),
          { steps: 3, millis: 20_000 },
          { repository: "acme/app", head: "a".repeat(64) },
        );
        expect(
          x.db
            .prepare("SELECT outcome FROM resume_model_attempt WHERE request_key=?")
            .get(inFlight.requestKey),
        ).toEqual({ outcome: null });
      }
      await x.e.close();
      const restarted = await x.restart();
      const db = restarted.database.sqlite;
      expect(restarted.board.getSession(x.key.sessionId)?.state).toBe("error");
      expect(db.prepare("SELECT generation, phase FROM read_worker_owner").get()).toEqual({
        generation: 4,
        phase: "awaiting_approval",
      });
      expect(
        db.prepare("SELECT generation, choice FROM read_recovery_ticket ORDER BY generation").all(),
      ).toEqual([
        { generation: 2, choice: "continue" },
        { generation: 4, choice: null },
      ]);
      expect(
        db
          .prepare(`SELECT count(*) AS count FROM read_recovery_batch b
      JOIN read_recovery_ticket t USING (project_id,boot_id) WHERE t.generation=4`)
          .get(),
      ).toEqual({ count: 1 });
      expect(restarted.consumeReadReentry(proof, controller.signal)).toMatchObject({
        state: "held",
      });
      expect(restarted.inspectReadReentry(request, 3)).toMatchObject({ state: "held" });
      const fresh = { ...request, generation: 4, approval: { ...x.approval, generation: 4 } };
      db.prepare(
        "UPDATE read_recovery_ticket SET choice='continue',chosen_by=?,chosen_at=? WHERE generation=4",
      ).run(x.approval.personId, x.approval.chosenAt);
      expect(restarted.reserveReadReentry(fresh)).toEqual(
        sent ? { state: "held", reason: "budget_unproven" } : { state: "reserved", generation: 5 },
      );
      if (!sent) expect(restarted.inspectReadReentry(fresh, 5)).toMatchObject({ state: "ready" });
      expect(db.prepare("SELECT * FROM read_recovery_send").all()).toEqual([]);
      expect(x.f.model.doGenerateCalls).toHaveLength(0);
      expect(x.f.workers.started).toEqual([]);
    },
  );

  it("holds cached checkout evidence when the configured repository changes", async () => {
    const x = await reentryFixture(makeDir());
    x.approve();
    const request = { ...x.key, approval: x.approval };
    expect(x.e.reserveReadReentry(request)).toEqual({ state: "reserved", generation: 3 });
    x.db
      .prepare("UPDATE project SET settings=json_set(settings,'$.repo','other/repo') WHERE id=?")
      .run(x.key.projectId);
    expect(x.e.inspectReadReentry(request, 3)).toEqual({
      state: "held",
      reason: "checkout_unproven",
    });
    x.noRun();
  });

  it("rechecks budget and rejects a stale, wrong-generation or restarted reservation", async () => {
    const x = await reentryFixture(makeDir());
    x.approve();
    const request = { ...x.key, approval: x.approval };
    expect(x.e.reserveReadReentry(request)).toEqual({ state: "reserved", generation: 3 });
    expect(x.e.inspectReadReentry(request, 4)).toEqual({
      state: "held",
      reason: "reservation_unverified",
    });
    const dispatch = vi.spyOn(x.e, "workerDispatchState", "get").mockReturnValue("paused");
    expect(x.e.inspectReadReentry(request, 3)).toEqual({
      state: "held",
      reason: "dispatch_stopped",
    });
    dispatch.mockRestore();
    const evidence = vi
      .spyOn(x.e.connector, "prepareReadReplay")
      .mockReturnValue({ kind: "missing" });
    expect(x.e.inspectReadReentry(request, 3)).toEqual({
      state: "held",
      reason: "reentry_evidence_unverified",
    });
    evidence.mockRestore();
    stopProjectBudget(x.e, x.key.projectId);
    expect(x.e.inspectReadReentry(request, 3)).toEqual({
      state: "held",
      reason: "budget_stop_requested",
    });
    await x.e.close();
    const next = await x.restart();
    expect(next.inspectReadReentry(request, 3)).toEqual({
      state: "held",
      reason: "reservation_unverified",
    });
    expect(x.f.workers.started).toEqual([]);
    expect(x.f.model.doGenerateCalls).toHaveLength(0);
  });

  it.each([false, true])(
    "journals against the bound live generation (changed = %s)",
    async (changed) => {
      const f = fixture();
      const j = journal(f);
      const setGeneration = (generation: number) =>
        f.db
          .prepare("UPDATE read_worker_owner SET generation=? WHERE session_id=?")
          .run(generation, j.key.sessionId);
      setGeneration(3);
      const journalHook = readWorkerSendJournal(
        f.db,
        f.clock,
        j.key.sessionId,
        j.binding.roleId,
        undefined,
        () => {
          throw new Error("pre-adapter stop");
        },
        undefined,
        () => {},
        route,
        () => ({ steps: 2, millis: 5_000 }),
      );
      if (changed) setGeneration(4);
      const wrapped = wrapLanguageModel({ model: f.model, middleware: journalHook.middleware });
      await expect(
        wrapped.doGenerate({ prompt: [{ role: "system", content: "fixture" }] }),
      ).rejects.toThrow();
      expect(f.db.prepare("SELECT generation FROM resume_model_attempt").all()).toEqual(
        changed ? [] : [{ generation: 3 }],
      );
      expect(f.model.doGenerateCalls).toHaveLength(0);
    },
  );
});

it("keeps stop pending for a superseded runtime source and accepts only the current causal proof", async () => {
  const f = fixture();
  const { key, row, issue } = f.read();
  f.boot("restart").recover();
  const original = f.engine.log.list({
    sessionId: row.id,
    types: ["session.read_runtime_owned"],
    latest: 1,
  })[0]?.line;
  if (!original) throw new Error("Missing runtime source");
  const meta = { projectId: f.projectId, threadId: null, trust: "relay" as const };
  const payload = { sessionId: row.id, issueId: issue.id };
  const newer = f.engine.log.append({
    ...meta,
    actor: original.actor,
    type: "session.read_runtime_owned",
    payload,
  });
  const proof = (causedBy: string) =>
    f.engine.log.append({
      ...meta,
      causedBy,
      actor: { kind: "system", id: f.engine.system.id },
      type: "session.read_runtime_lost",
      payload: { ...payload, previousState: "pending", confirmedBy: "runner_stop" },
    });
  const confirmed = async (want: boolean) =>
    expect(await (await f.get()).json()).toMatchObject({
      batches: [{ tickets: [{ ...key, stopConfirmed: want }] }],
    });
  await confirmed(false);
  proof(original.id);
  await confirmed(false);
  expect((await f.choose(key, "continue")).status).toBe(409);
  proof(newer.id);
  await confirmed(true);
  proof(newer.id);
  await confirmed(true);
  expect((await f.choose(key, "continue")).status).toBe(200);
  await f.noDispatch();
});

it("keeps timed-out and other-generation Runner stops pending until a fresh confirmation", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cow-read-stop-generation-"));
  const db = join(dir, "board.sqlite");
  const f = fixture({ databasePath: db });
  const { row } = f.read();
  await f.engine.close();
  const completions: Array<() => void> = [];
  const stop = vi.fn(() => new Promise<void>((resolve) => completions.push(resolve)));
  vi.useFakeTimers();
  let restarted: Engine | undefined;
  try {
    restarted = new Engine({
      databasePath: db,
      workers: f.workers,
      repo: new FakeRepo(),
      clock: f.clock,
      stopRecoveredRead: stop,
      models: { coordinator: { model: f.model }, orchestrator: { model: f.model } },
      defaults: { coordinator: "coordinator", orchestrator: "orchestrator" },
    });
    const e = restarted;
    const project = e.board.getProject(f.projectId);
    if (!project) throw new Error("Missing fixture project.");
    const app = createApi(e, {
      tokens: [{ token: owner, personId: project.ownerId }],
    });
    const fromRunner = () =>
      e.log.list({ sessionId: row.id, types: ["session.read_runtime_lost"] });
    const getTickets = async () =>
      (
        await app.request(`/api/projects/${f.projectId}/read-recovery`, {
          headers: { Authorization: `Bearer ${owner}` },
        })
      ).json();
    await vi.advanceTimersByTimeAsync(0);
    expect(stop).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(fromRunner()).toHaveLength(0);
    completions[0]?.();
    await vi.advanceTimersByTimeAsync(250);
    expect(stop).toHaveBeenCalledTimes(2);
    new ReadOwnership(e.database.sqlite, "another-boot", () => f.clock.now()).recover();
    completions[1]?.();
    await vi.advanceTimersByTimeAsync(0);
    expect(fromRunner()).toHaveLength(0);
    expect(await getTickets()).toMatchObject({
      batches: expect.arrayContaining([
        expect.objectContaining({
          tickets: [expect.objectContaining({ generation: 3, stopConfirmed: false })],
        }),
      ]),
    });
    await vi.advanceTimersByTimeAsync(500);
    expect(stop).toHaveBeenCalledTimes(3);
    completions[2]?.();
    await vi.advanceTimersByTimeAsync(0);
    expect(fromRunner()).toHaveLength(1);
    expect(await getTickets()).toMatchObject({
      batches: expect.arrayContaining([
        expect.objectContaining({
          tickets: [expect.objectContaining({ generation: 3, stopConfirmed: true })],
        }),
      ]),
    });
    expect(f.workers.started).toEqual([]);
  } finally {
    await restarted?.close();
    vi.useRealTimers();
    rmSync(dir, { recursive: true, force: true });
  }
});

it("does not treat a released Worker slot as permission to continue a stop-pending read", async () => {
  const f = fixture({ replay: true });
  const { key, row } = f.read();
  f.boot("restart").recover();
  expect(f.engine.board.countWorkerSlots(row.workerId)).toBe(1);
  stopProjectBudget(f.engine, f.projectId);
  f.db
    .prepare(
      "INSERT INTO project_budget_stop_phase VALUES (?, 'cancel_requested', 'hard_threshold', 0, ?)",
    )
    .run(f.projectId, f.clock.iso());
  const preserve = requestRuntimeHold(f.engine.log, f.projectId, row.id, false);
  if (!preserve) throw new Error("Missing fixture hold");
  preserve();
  f.engine.log.append({
    projectId: f.projectId,
    threadId: null,
    actor: { kind: "system", id: f.engine.system.id },
    trust: "relay",
    type: "session.read_stop_pending",
    payload: { sessionId: row.id, issueId: row.issueId, previousState: "pending" },
  });
  // Budget preservation is independent from the B1/B2 stop-proof gate.
  // Preserve a finished phase from the same owner epoch for the slot check;
  // the current approval fixture still has no valid Runner stop evidence.
  f.db
    .prepare("UPDATE read_worker_owner SET phase='finished',expires_at=NULL WHERE session_id=?")
    .run(row.id);
  expect(f.engine.board.countWorkerSlots(row.workerId)).toBe(0);
  expect(await (await f.get()).json()).toMatchObject({
    batches: [{ tickets: [{ ...key, stopConfirmed: false }] }],
  });
  expect((await f.choose(key, "continue")).status).toBe(409);
  await f.noDispatch();
});

it("authenticates the detached checkout before binding a private sidecar without changing the original request", async () => {
  const f = fixture();
  const j = journal(f);
  const head = "4".repeat(64);
  const repository = "acme/app";
  const call = vi.fn(async () => ({ result: {}, detachedHead: head }));
  const workspace = new RunnerReadOnlyWorkspace({
    client: { call: call as never },
    probe: async () => ({ status: "ready", readOnlyWorkspaces: true }),
    readHead: async () => ({ repository, head }),
  });
  const { row, issue } = j.session;
  const ctx = { sessionId: row.id, issueId: issue.id, branch: null, baseRef: "main" };
  const prepared = await workspace.prepare(ctx, new AbortController().signal);
  const checkout = runnerReadCheckout(prepared, row.id, issue.id);
  expect(call).toHaveBeenCalledWith(expect.objectContaining({ expectedDetachedHead: head }));
  expect(runnerReadCheckout({ ...prepared }, row.id, issue.id)).toBeUndefined();
  expect(runnerReadCheckout(prepared, "ses_other", issue.id)).toBeUndefined();
  expect(checkout).toEqual({ repository, head });

  const limits = { steps: 4, millis: 30_000 };
  j.store.startJournalAttempt(j.key, j.binding, j.input, 1, f.clock.iso(), limits, checkout);
  const compare = { ...j.key, requestKey: "legacy-compare" };
  f.db.prepare("UPDATE read_worker_owner SET checkpoint=7 WHERE session_id=?").run(row.id);
  j.store.startJournalAttempt(compare, j.binding, j.input, 1, f.clock.iso(), limits);
  const fingerprints = f.db.prepare("SELECT fingerprint FROM resume_model_request").pluck().all();
  expect(new Set(fingerprints).size).toBe(1);
  const key = { ...j.key, attempt: 1 };
  expect(j.store.verifyReplay(key, 1, j.config)).toEqual({ kind: "verified", input: j.input });
  expect(j.store.readReentryEvidence(key)).not.toHaveProperty("checkout");
  expect(j.store.readReentryEvidence(key, true, true)).toMatchObject({ checkout });
  expect(j.store.readReentryEvidence({ ...compare, attempt: 1 }, true, true)).toMatchObject({
    checkout: undefined,
  });

  const saved = f.db
    .prepare(`SELECT input_json FROM resume_request_snapshot
    WHERE snapshot_id LIKE 'read-checkout-v1:%'`)
    .pluck()
    .get() as string;
  const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
  const snapshotId = `read-checkout-v1:${hash([
    key.projectId,
    key.sessionId,
    key.generation,
    key.requestKey,
    key.attempt,
  ])}`;
  const boundary = f.db
    .prepare(
      "SELECT owner_generation AS generation, checkpoint FROM resume_model_boundary WHERE request_key=? AND attempt=?",
    )
    .get(key.requestKey, key.attempt) as { generation: number; checkpoint: number };
  const savedDigest = (fingerprint: unknown, sha: string) =>
    hash([snapshotId, boundary.generation, boundary.checkpoint, fingerprint, repository, sha]);
  expect(JSON.parse(saved)).toEqual([checkout, savedDigest(fingerprints[0], head)]);
  expect(JSON.parse(saved)[1]).not.toBe(savedDigest(fingerprints[0], "5".repeat(64)));
  expect(JSON.parse(saved)[1]).not.toBe(savedDigest("0".repeat(64), head));
  const add = f.db.prepare(`INSERT INTO resume_request_snapshot
    (project_id,snapshot_id,input_json,verified_bytes,created_at) VALUES (?,?,?,?,?)`);
  for (const [generation, checkpoint] of [
    [1, 1],
    [2, 0],
  ] as const) {
    f.db
      .prepare("UPDATE read_worker_owner SET generation=?, checkpoint=? WHERE session_id=?")
      .run(generation, checkpoint, row.id);
    const other = {
      ...j.key,
      generation,
      requestKey: `copied-${generation}-${checkpoint}`,
      attempt: 1,
    };
    j.store.startJournalAttempt(other, j.binding, j.input, 1, f.clock.iso(), limits);
    const id =
      "read-checkout-v1:" +
      createHash("sha256")
        .update(
          JSON.stringify([
            other.projectId,
            other.sessionId,
            other.generation,
            other.requestKey,
            other.attempt,
          ]),
        )
        .digest("hex");
    add.run(other.projectId, id, saved, Buffer.byteLength(saved), f.clock.iso());
    expect(j.store.readReentryEvidence(other, true, true)).toMatchObject({ checkout: undefined });
  }
});

it.each(["https://secret-token@example.test/team/repo", "/tmp/repo", "fixture-auth-secret/repo"])(
  "does not persist unvalidated or credential-bearing checkout proof",
  (repo) => {
    const f = fixture();
    const j = journal(f);
    const store = new ResumeStore(f.db, exactCredentialMask("fixture-auth-secret"));
    store.startJournalAttempt(
      j.key,
      j.binding,
      j.input,
      1,
      f.clock.iso(),
      { steps: 4, millis: 1_000 },
      { repository: repo, head: "a".repeat(64) },
    );
    const rows = f.db
      .prepare("SELECT input_json FROM resume_request_snapshot")
      .pluck()
      .all()
      .join("");
    expect(rows).not.toContain(repo);
    expect(
      f.db
        .prepare(
          `SELECT 1 FROM resume_request_snapshot WHERE snapshot_id LIKE 'read-checkout-v1:%'`,
        )
        .get(),
    ).toBeUndefined();
  },
);

it("does not mint proof from a head lookup without a matching Runner confirmation", async () => {
  const f = fixture();
  const { row, issue } = f.read();
  const head = "4".repeat(64);
  for (const detachedHead of [undefined, "5".repeat(64)]) {
    const workspace = new RunnerReadOnlyWorkspace({
      client: {
        call: async <T>() => ({ result: {} as T, ...(detachedHead ? { detachedHead } : {}) }),
      },
      probe: async () => ({ status: "ready", readOnlyWorkspaces: true }),
      readHead: async () => ({ repository: "acme/app", head }),
    });
    const prepared = await workspace.prepare(
      {
        sessionId: row.id,
        issueId: issue.id,
        branch: null,
        baseRef: "main",
      },
      new AbortController().signal,
    );
    expect(runnerReadCheckout(prepared, row.id, issue.id)).toBeUndefined();
  }
});

it("preserves the old journal when writing optional checkout evidence fails", () => {
  const f = fixture();
  const j = journal(f);
  f.db.exec(`CREATE TEMP TRIGGER deny_checkout BEFORE INSERT ON resume_request_snapshot
    WHEN NEW.snapshot_id LIKE 'read-checkout-v1:%'
    BEGIN SELECT RAISE(ABORT, 'sidecar fixture failure'); END`);
  j.store.startJournalAttempt(
    j.key,
    j.binding,
    j.input,
    1,
    f.clock.iso(),
    { steps: 4, millis: 1_000 },
    { repository: "acme/app", head: "a".repeat(64) },
  );
  const key = { ...j.key, attempt: 1 };
  expect(j.store.verifyReplay(key, 1, j.config)).toEqual({ kind: "verified", input: j.input });
  expect(j.store.readReentryEvidence(key, true, true)).toMatchObject({
    kind: "found",
    checkout: undefined,
  });
});

describe("durable read reentry conversation", () => {
  it.each([
    "first",
    "linked",
    "prefix",
    "answer",
    "tool-order",
    "tool-id",
    "tool-output",
    "gap",
    "unknown",
  ])("checks %s against separate SQLite journal rows before any Runner probe", async (mode) => {
    const f = fixture({ replay: true });
    const j = journal(f);
    const { key, input, binding, store } = j;
    const first = mode === "first";
    const prior = { ...key, requestKey: "earlier-request" };
    const step = (checkpoint: number) =>
      f.db
        .prepare("UPDATE read_worker_owner SET checkpoint=? WHERE session_id=?")
        .run(checkpoint, key.sessionId);
    const text = (value: string) => ({ type: "text", text: value });
    const toolCalls = ["one", "two"].map((toolCallId) => ({
      type: "tool-call",
      toolCallId,
      toolName: "read_file",
      input: { path: toolCallId },
    }));
    const toolResults = toolCalls.map(({ toolCallId, toolName }) => ({
      type: "tool-result",
      toolCallId,
      toolName,
      output: { type: "json", value: { contents: toolCallId } },
    }));
    if (!first && mode !== "gap") {
      step(1);
      store.startJournalAttempt(prior, binding, input, 1, f.clock.iso());
      if (mode === "unknown") {
        expect(store.finishAttempt(prior, 1, "unknown", null, f.clock.iso())).toBe(true);
      } else {
        expect(
          store.finishAttempt(prior, 1, "completed", null, f.clock.iso(), {
            content: [text("Answer"), ...toolCalls.map((call, slot) => ({ ...call, slot }))],
          }),
        ).toBe(true);
        for (const [slot, call] of toolCalls.entries()) {
          const receipt = { ...prior, roleId: binding.roleId, attempt: 1, slot };
          const digest = store.toolInputDigest(call.toolName, call.input);
          expect(store.startToolReceipt(receipt, digest)).toBe(true);
          expect(
            store.finishToolReceipt(receipt, digest, {
              result: { contents: call.toolCallId },
            }),
          ).toBe(true);
        }
      }
    }
    const messages = [
      mode === "prefix" ? { role: "system", content: "Different context" } : input.prompt[0],
      ...(!first
        ? [
            {
              role: "assistant",
              content: [text(mode === "answer" ? "Different answer" : "Answer"), ...toolCalls],
            },
            {
              role: "tool",
              content:
                mode === "tool-order"
                  ? [...toolResults].reverse()
                  : toolResults.map((result, i) =>
                      i !== 0
                        ? result
                        : {
                            ...result,
                            ...(mode === "tool-id" ? { toolCallId: "wrong" } : {}),
                            ...(mode === "tool-output"
                              ? { output: { type: "text", value: "changed" } }
                              : {}),
                          },
                    ),
            },
          ]
        : []),
      { role: "user", content: [text("Read next file")] },
    ];
    step(first ? 1 : 2);
    store.startJournalAttempt(key, binding, { ...input, prompt: messages }, 1, f.clock.iso());
    const origin = { ...key, attempt: 1 };
    const read = () => {
      const result = store.verifyReplay(origin, 1, j.config);
      if (result.kind !== "verified") throw new Error("Unverified fixture");
      return { kind: "ready", store, input: result.input };
    };
    const request = {
      projectId: key.projectId,
      sessionId: key.sessionId,
      generation: 2,
      checkpoint: first ? 1 : 2,
    };
    const verifySavedReadCheckout = vi.fn(async () => true);
    const engine = {
      board: f.engine.board,
      inspectReadReentry: () => ({
        state: "ready",
        origin,
        checkout: { repository: "acme/app", head: "a".repeat(64) },
      }),
      connector: { prepareReadReplay: read },
    } as unknown as Parameters<typeof preflightReadReentry>[0];
    const checked = await preflightReadReentry(
      engine,
      { verifySavedReadCheckout },
      request,
      3,
      new AbortController().signal,
    );
    const passes = first || mode === "linked";
    expect(checked).toMatchObject(
      passes
        ? { state: "ready", prompt: messages }
        : { state: "held", reason: "conversation_unverified" },
    );
    expect(verifySavedReadCheckout).toHaveBeenCalledTimes(passes ? 1 : 0);
    await f.noDispatch();
  });
});
