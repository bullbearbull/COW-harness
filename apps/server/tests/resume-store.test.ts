import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { MIGRATIONS, migrate } from "../src/db/migrations.js";
import { openDatabase } from "../src/db/open.js";
import { RESUME_MAX_BYTES, ResumeStore } from "../src/db/resume-store.js";

import { exactCredentialMask } from "../src/redaction.js";

const NOW = "2026-01-01T00:00:00.000Z";
const key = {
  projectId: "fixture-a",
  sessionId: "fixture-session",
  generation: 1,
  requestKey: "fixture-turn",
};

function projects(sqlite: Database.Database) {
  sqlite
    .prepare(
      "INSERT INTO actor (id, kind, handle, display_name, created_at) VALUES ('fixture-owner', 'human', 'fixture-owner', 'Fixture', ?)",
    )
    .run(NOW);
  const insert = sqlite.prepare(
    "INSERT INTO project (id, key, name, owner_id, coordinator_id, created_at) VALUES (?, ?, 'Fixture', 'fixture-owner', 'fixture-owner', ?)",
  );
  insert.run(key.projectId, "F1", NOW);
  insert.run("fixture-b", "F2", NOW);
}

function event(sqlite: Database.Database, id: number, project: string, input: unknown): number {
  return Number(
    sqlite
      .prepare(`INSERT INTO event (id, project_id, ts, type, schema_version, actor_kind, actor_id, trust, payload)
    VALUES (?, ?, ?, 'fixture', 1, 'human', 'fixture-owner', 'principal', ?)`)
      .run(`fixture-event-${id}`, project, NOW, JSON.stringify(input)).lastInsertRowid,
  );
}

function fixture(run: (store: ResumeStore, sqlite: Database.Database) => void) {
  const db = openDatabase(":memory:");
  try {
    projects(db.sqlite);
    const store = new ResumeStore(db.sqlite, exactCredentialMask(""));
    store.createGeneration(key, NOW);
    run(store, db.sqlite);
  } finally {
    db.close();
  }
}

function count(sqlite: Database.Database, table: string) {
  return sqlite.prepare(`SELECT count(*) FROM ${table}`).pluck().get();
}

describe("private resume journal", () => {
  it("adds the private v24 through v27 tables without changing populated v23 data or backfilling", () => {
    const sqlite = new Database(":memory:");
    try {
      sqlite.pragma("foreign_keys = ON");
      MIGRATIONS.slice(0, 23).forEach((migration) => {
        sqlite.exec(migration);
      });
      sqlite.pragma("user_version = 23");
      projects(sqlite);
      event(sqlite, 1, key.projectId, { previous: true });
      const prior = sqlite.prepare("SELECT * FROM event").all();
      migrate(sqlite);
      migrate(sqlite);
      expect(sqlite.pragma("user_version", { simple: true })).toBe(MIGRATIONS.length);
      expect(sqlite.prepare("SELECT * FROM event").all()).toEqual(prior);
      expect(count(sqlite, "project")).toBe(2);
      expect(count(sqlite, "resume_generation")).toBe(0);
      expect(count(sqlite, "read_worker_owner")).toBe(0);
      expect(count(sqlite, "read_worker_receipt")).toBe(0);
      expect(count(sqlite, "read_recovery_batch")).toBe(0);
      expect(count(sqlite, "read_recovery_ticket")).toBe(0);
      expect(count(sqlite, "resume_model_boundary")).toBe(0);
      expect(count(sqlite, "read_recovery_send")).toBe(0);
      expect(count(sqlite, "resume_attempt_usage")).toBe(0);
      expect(sqlite.pragma("foreign_key_check")).toEqual([]);
    } finally {
      sqlite.close();
    }
  });

  it("anchors checkpoints and references within the project and rejects direct cross-project inserts", () =>
    fixture((store, sqlite) => {
      const local = event(sqlite, 1, key.projectId, { note: "fixture" });
      const foreign = event(sqlite, 2, "fixture-b", {});
      expect(store.createGeneration(key, NOW)).toBe(false);
      store.checkpoint(key, 1, local, 3);
      expect(store.latestCheckpoint(key)).toEqual({
        version: 1,
        eventSeq: local,
        summaryVersion: 3,
      });
      expect(store.latestCheckpoint({ ...key, projectId: "fixture-b" })).toBeUndefined();
      expect(
        sqlite.prepare("SELECT event_seq,summary_version FROM resume_checkpoint").get(),
      ).toEqual({ event_seq: local, summary_version: 3 });
      expect(() => store.checkpoint(key, 2, foreign)).toThrow("scope");
      expect(() => store.recordIntent(key, {}, [foreign], NOW)).toThrow("invalid resume reference");
      sqlite
        .prepare(
          "INSERT INTO resume_request_snapshot (project_id, snapshot_id, input_json, verified_bytes, created_at) VALUES (?, 'fixture-orphan', '{}', 2, ?)",
        )
        .run(key.projectId, NOW);
      expect(() =>
        sqlite
          .prepare("INSERT INTO resume_snapshot_ref VALUES (?, 'fixture-orphan', 0, ?, ?, 2)")
          .run(key.projectId, foreign, "a".repeat(64)),
      ).toThrow("invalid or sealed");
      expect(() => store.recordIntent({ ...key, projectId: "fixture-b" }, {}, [], NOW)).toThrow(
        /FOREIGN KEY/,
      );
      expect(count(sqlite, "resume_request_snapshot")).toBe(1);
    }));

  it("makes checkpoint rows immutable without affecting append-only updates", () =>
    fixture((store, sqlite) => {
      const foreignProject = { ...key, projectId: "fixture-b" };
      store.createGeneration(foreignProject, NOW);
      const first = event(sqlite, 1, key.projectId, {});
      const foreign = event(sqlite, 2, foreignProject.projectId, {});
      const next = event(sqlite, 3, key.projectId, {});
      store.checkpoint(key, 1, first);
      expect(() =>
        sqlite
          .prepare("UPDATE resume_checkpoint SET event_seq = ? WHERE project_id = ?")
          .run(foreign, key.projectId),
      ).toThrow("immutable resume checkpoint");
      expect(() =>
        sqlite
          .prepare("UPDATE resume_checkpoint SET project_id = ? WHERE project_id = ?")
          .run(foreignProject.projectId, key.projectId),
      ).toThrow("immutable resume checkpoint");
      store.checkpoint(key, 2, next);
      expect(store.latestCheckpoint(key)).toEqual({
        version: 2,
        eventSeq: next,
        summaryVersion: null,
      });
      expect(store.latestCheckpoint(foreignProject)).toBeUndefined();
      expect(count(sqlite, "resume_checkpoint")).toBe(2);
    }));

  it("requires an explicit credential mask even for an untyped caller", () =>
    fixture((store, sqlite) => {
      expect(() => Reflect.construct(ResumeStore, [sqlite])).toThrow("credential mask is required");
      expect(() => store.recordIntent(key, { note: "plain fixture" }, [], NOW)).not.toThrow();
    }));

  it("rejects exact masked credentials in snapshots, request keys and attempt data", () =>
    fixture((_store, sqlite) => {
      const value = "masked fixture phrase";
      const store = new ResumeStore(sqlite, exactCredentialMask(value));
      const maskedKey = { ...key, requestKey: value };
      const ref = event(sqlite, 1, key.projectId, { note: value });
      expect(() => store.recordIntent(key, { note: value }, [], NOW)).toThrow("unsafe");
      expect(() =>
        store.recordIntent(
          key,
          { note: `https://example.test/${encodeURIComponent(value)}` },
          [],
          NOW,
        ),
      ).toThrow("unsafe");

      expect(() => store.recordIntent(key, {}, [ref], NOW)).toThrow("unsafe");
      expect(() => store.recordIntent(maskedKey, {}, [], NOW)).toThrow(
        "invalid resume request key",
      );
      expect(count(sqlite, "resume_request_snapshot")).toBe(0);
      store.recordIntent(key, {}, [], NOW);
      expect(() => store.startAttempt(maskedKey, 1, NOW)).toThrow("invalid resume request key");
      expect(store.startAttempt(key, 1, NOW)).toBe(true);
      expect(() => store.finishAttempt(maskedKey, 1, "completed", null, NOW)).toThrow(
        "invalid resume request key",
      );
      expect(() => store.finishAttempt(key, 1, "completed", { note: value }, NOW)).toThrow(
        "unsafe",
      );
      expect(() => store.finishAttempt(key, 1, "completed", null, NOW, { note: value })).toThrow(
        "unsafe",
      );
      expect(store.readAttempt(key, 1)).toMatchObject({ outcome: null, usage: null, result: null });
      expect(store.finishAttempt(key, 1, "completed", null, NOW, { note: "plain fixture" })).toBe(
        true,
      );
    }));

  it.each([
    { anthropic: { unknown: "value" } },
    { anthropic: { thinking: { type: "enabled", budgetTokens: 500 } } },
    { anthropic: { effort: "arbitrary" } },
    { anthropic: { effort: "high" }, other: { enabled: true } },
  ])("rejects options outside the MiniMax Messages journal allowlist (%j)", (providerOptions) =>
    fixture((store, sqlite) => {
      expect(() =>
        store.recordIntent(
          key,
          {
            provider: "minimax-anthropic.messages",
            providerOptions,
          },
          [],
          NOW,
          "sdk-input",
        ),
      ).toThrow();
      expect(count(sqlite, "resume_request_snapshot")).toBe(0);
    }),
  );

  it("journals payload and references once, resolves exact replay and seals live snapshots", () =>
    fixture((store, sqlite) => {
      const ref = event(sqlite, 1, key.projectId, { note: "한글" });
      const first = store.recordIntent(key, { b: 2, a: 1 }, [ref], NOW);
      expect(first.replay).toBe(false);
      expect(store.readIntent(key)).toMatchObject({
        snapshotId: first.snapshotId,
        formatVersion: 1,
        input: { a: 1, b: 2 },
        refs: [{ eventSeq: ref }],
      });
      expect(store.readIntent({ ...key, projectId: "fixture-b" })).toBeUndefined();
      expect(store.recordIntent(key, { a: 1, b: 2 }, [ref], NOW)).toEqual({
        ...first,
        replay: true,
      });
      expect(() => store.recordIntent(key, { a: 1, b: 3 }, [ref], NOW)).toThrow("key conflict");
      expect(() => store.recordIntent(key, { a: 1, b: 2 }, [], NOW)).toThrow("key conflict");
      store.createGeneration({ ...key, generation: 2 }, NOW);
      expect(() =>
        store.recordIntent({ ...key, generation: 2 }, { a: 1, b: 2 }, [ref], NOW),
      ).toThrow("key conflict");
      expect(count(sqlite, "resume_request_snapshot")).toBe(1);
      expect(count(sqlite, "resume_model_request")).toBe(1);
      expect(
        sqlite
          .prepare(
            "SELECT event_seq,content_bytes,length(digest) digest_bytes FROM resume_snapshot_ref",
          )
          .get(),
      ).toEqual({
        event_seq: ref,
        content_bytes: Buffer.byteLength('{"note":"한글"}'),
        digest_bytes: 64,
      });
      expect(() => sqlite.exec("UPDATE resume_request_snapshot SET input_json = 'null'")).toThrow(
        "immutable",
      );
      expect(() => sqlite.exec("DELETE FROM resume_request_snapshot")).toThrow(/FOREIGN KEY/);
      expect(() => sqlite.exec("DELETE FROM resume_snapshot_ref")).toThrow("live resume reference");
    }));

  it("rejects untrusted transport fields and aggregates actual persisted reference bytes", () =>
    fixture((store, sqlite) => {
      const unsafe = event(sqlite, 1, key.projectId, { headers: { authorization: "fixture" } });
      const large = event(sqlite, 2, key.projectId, "한 ".repeat(RESUME_MAX_BYTES / 8));
      expect(() => store.recordIntent(key, { nested: { api_key: "fixture" } }, [], NOW)).toThrow(
        "unsafe",
      );
      expect(() => store.recordIntent(key, {}, [unsafe], NOW)).toThrow("unsafe");
      expect(() => store.recordIntent(key, {}, [large, large], NOW)).toThrow("8 MiB");
      expect(() => store.recordIntent(key, "한".repeat(3 * 1024 * 1024), [], NOW)).toThrow("8 MiB");
      expect(count(sqlite, "resume_model_request")).toBe(0);
      expect(count(sqlite, "resume_snapshot_ref")).toBe(0);
    }));

  it("rolls back snapshot and evidence if intent insertion fails", () =>
    fixture((store, sqlite) => {
      const ref = event(sqlite, 1, key.projectId, {});
      sqlite.exec(`CREATE TRIGGER fixture_fail BEFORE INSERT ON resume_model_request
      BEGIN SELECT RAISE(ABORT, 'fixture abort'); END;`);
      expect(() => store.recordIntent(key, {}, [ref], NOW)).toThrow("fixture abort");
      expect(count(sqlite, "resume_request_snapshot")).toBe(0);
      expect(count(sqlite, "resume_snapshot_ref")).toBe(0);
      expect(count(sqlite, "resume_model_request")).toBe(0);
      expect(count(sqlite, "event")).toBe(1);
    }));

  it("uses one completion transition per recorded attempt and never touches events", () =>
    fixture((store, sqlite) => {
      expect(() => store.startAttempt(key, 1, NOW)).toThrow(/FOREIGN KEY/);
      store.recordIntent(key, [], [], NOW);
      expect(store.startAttempt(key, 1, NOW)).toBe(true);
      expect(store.startAttempt(key, 1, NOW)).toBe(false);
      expect(store.readAttempt(key, 1)).toEqual({
        startedAt: NOW,
        outcome: null,
        usage: null,
        result: null,
        finishedAt: null,
      });
      expect(() => store.finishAttempt(key, 1, "completed", { cookie: "fixture" }, NOW)).toThrow(
        "unsafe",
      );
      expect(() =>
        store.finishAttempt(key, 1, "completed", null, NOW, { password: "fixture" }),
      ).toThrow("unsafe");
      expect(
        store.finishAttempt(key, 1, "completed", { inputTokens: 3 }, NOW, { status: "fixture" }),
      ).toBe(true);
      expect(store.readAttempt(key, 1)).toMatchObject({
        outcome: "completed",
        usage: { inputTokens: 3 },
        result: { status: "fixture" },
      });
      expect(store.finishAttempt(key, 1, "unknown", null, NOW)).toBe(false);
      expect(() => sqlite.exec("UPDATE resume_model_attempt SET outcome = 'unknown'")).toThrow(
        "invalid attempt transition",
      );
      expect(sqlite.prepare("SELECT outcome,usage_json FROM resume_model_attempt").get()).toEqual({
        outcome: "completed",
        usage_json: '{"inputTokens":3}',
      });
      expect(count(sqlite, "event")).toBe(0);
    }));
});
