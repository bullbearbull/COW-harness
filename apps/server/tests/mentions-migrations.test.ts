import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { MIGRATIONS, migrate } from "../src/db/migrations.js";

describe("merging the mentions migration history after main", () => {
  it("preserves a sending row inherited from migration 9 without a boot id", () => {
    const db = new Database(":memory:");
    try {
      db.exec(MIGRATIONS.slice(0, 9).join("\n"));
      db.pragma("user_version = 9");
      db.pragma("foreign_keys = OFF");
      db.prepare(`
        INSERT INTO board_dispatch
          (id, post_id, post_event_id, session_id, role_id, source, recipe, phase)
        VALUES ('dispatch', 'post', 'event', 'session', 'worker', 'mention', '{}', 'sending')
      `).run();
      migrate(db);
      expect(db.prepare("SELECT phase, sending_boot_id FROM board_dispatch").get()).toEqual({
        phase: "sending",
        sending_boot_id: null,
      });
    } finally {
      db.close();
    }
  });

  it("uses the new post-id expression index when finding receipts to recover", () => {
    const db = new Database(":memory:");
    try {
      db.exec(MIGRATIONS.slice(0, 10).join("\n"));
      db.pragma("user_version = 10");
      migrate(db);
      const plan = db
        .prepare(`
        EXPLAIN QUERY PLAN SELECT * FROM idempotency
         WHERE (tool LIKE 'api.issue.create:%' OR tool LIKE 'api.comment.create:%'
           OR tool LIKE 'tool.issue.create:%' OR tool LIKE 'tool.comment.create:%')
           AND json_extract(result, '$.boardPostId') = ?
      `)
        .all("fixture-post");
      expect(plan).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            detail: expect.stringContaining("USING INDEX idempotency_board_post"),
          }),
        ]),
      );
    } finally {
      db.close();
    }
  });

  it.each([
    { version: 8, hasExpected: false, audited: false },
    { version: 9, hasExpected: true, audited: false },
    { version: 14, hasExpected: false, audited: false },
    { version: 15, hasExpected: true, audited: false },
    { version: 15, hasExpected: false, audited: true },
    { version: 16, hasExpected: true, audited: true },
  ])(
    "integrates an unmerged publication v$version DB (audited=$audited) preserving its receipt",
    ({ version, hasExpected, audited }) => {
      const db = new Database(":memory:");
      try {
        db.exec(MIGRATIONS.slice(0, version < 10 ? 7 : audited ? 14 : 13).join("\n"));
        db.exec(MIGRATIONS[15] ?? "");
        if (hasExpected) db.exec(MIGRATIONS[16] ?? "");
        const storedKey = audited ? `sha256-utf16le-hex:${"b".repeat(64)}` : "raw-key-fixture";
        const auditKey = () =>
          db.prepare("SELECT key FROM audit_installation WHERE singleton = 1").pluck().get();
        const oldAuditKey = audited ? auditKey() : undefined;
        db.prepare(
          "INSERT INTO idempotency(actor_id, tool, key, input_hash, result, created_at) VALUES (?, ?, ?, ?, ?, ?)",
        ).run(
          "actor-fixture",
          "pr_open",
          storedKey,
          "digest-fixture",
          "{}",
          "2000-01-01T00:00:00Z",
        );
        db.prepare(
          "INSERT INTO external_effect (key, input_hash, created_at, attempt) VALUES (?, ?, ?, ?)",
        ).run("publication-fixture", "input-fixture", "2000-01-01T00:00:00Z", "attempt-fixture");
        if (hasExpected)
          db.prepare(
            "UPDATE external_effect SET expected_head = ? WHERE key = 'publication-fixture'",
          ).run("head-fixture");
        db.pragma(`user_version = ${version}`);
        migrate(db);
        migrate(db);
        expect(db.pragma("user_version", { simple: true })).toBe(MIGRATIONS.length);
        expect(
          db
            .prepare(
              "SELECT attempt, expected_head FROM external_effect WHERE key = 'publication-fixture'",
            )
            .get(),
        ).toEqual({
          attempt: "attempt-fixture",
          expected_head: hasExpected ? "head-fixture" : null,
        });
        expect(db.prepare("SELECT key FROM idempotency").pluck().get()).toMatch(
          /sha256-utf16le-hex:[a-f0-9]{64}$/u,
        );
        if (audited) {
          expect(auditKey()).toEqual(oldAuditKey);
          expect(db.prepare("SELECT key FROM idempotency").pluck().get()).toEqual(storedKey);
        }
        expect(auditKey()).toHaveLength(32);
        expect(db.prepare("SELECT sha, json FROM model_turn_input").all()).toEqual([]);
        expect(db.prepare("SELECT sending_boot_id FROM board_dispatch").all()).toEqual([]);
        const names = db
          .prepare("SELECT name FROM sqlite_master WHERE type = 'index'")
          .pluck()
          .all();
        expect(names).toEqual(
          expect.arrayContaining(["event_decision_answer_marker", "idempotency_board_post"]),
        );
      } finally {
        db.close();
      }
    },
  );

  it.each([8, 9])(
    "integrates an unmerged lifecycle v%s DB without skipping any main schema",
    (version) => {
      const db = new Database(":memory:");
      try {
        db.exec(MIGRATIONS.slice(0, 7).join("\n"));
        db.exec(MIGRATIONS[11] ?? "");
        if (version === 9) db.exec(MIGRATIONS[12] ?? "");
        db.pragma(`user_version = ${version}`);
        migrate(db);
        expect(db.pragma("user_version", { simple: true })).toBe(MIGRATIONS.length);
        expect(db.prepare("SELECT sending_boot_id FROM board_dispatch").all()).toEqual([]);
        const names = db
          .prepare("SELECT name FROM sqlite_master WHERE type = 'index'")
          .pluck()
          .all();
        expect(names).toEqual(
          expect.arrayContaining(["event_decision_answer_marker", "idempotency_board_post"]),
        );
      } finally {
        db.close();
      }
    },
  );

  it.each([
    { version: 7, branch: false },
    { version: 7, branch: true },
    { version: 8, branch: true },
  ])(
    "preserves data and both schema histories from v$version (branch=$branch)",
    ({ branch, version }) => {
      const db = new Database(":memory:");
      try {
        const replay = (index: number) => {
          const sql = MIGRATIONS[index - 1];
          if (sql === undefined) throw new Error("Missing fixture migration.");
          db.exec(sql);
        };
        for (let index = 1; index <= 6; index++) replay(index);
        db.prepare(
          "INSERT INTO external_effect (key, input_hash, created_at) VALUES (?, ?, ?)",
        ).run("fixture-key", "fixture-hash", "2000-01-01T00:00:00Z");
        replay(branch ? 8 : 7);
        if (version === 8) replay(9);
        db.pragma(`user_version = ${version}`);
        migrate(db);
        migrate(db);
        expect(db.pragma("user_version", { simple: true })).toBe(MIGRATIONS.length);
        expect(
          db
            .prepare("SELECT input_hash, project_id FROM external_effect WHERE key = ?")
            .get("fixture-key"),
        ).toEqual({ input_hash: "fixture-hash", project_id: null });
        expect(db.prepare("SELECT * FROM board_dispatch").all()).toEqual([]);
        const columns = (table: string) =>
          (db.pragma(`table_info(${table})`) as { name: string }[]).map(({ name }) => name);
        expect(columns("agent_session")).toEqual(
          expect.arrayContaining(["last_activity_at", "start_observed"]),
        );
        expect(columns("issue_pull")).toContain("status_basis");
      } finally {
        db.close();
      }
    },
  );
});
