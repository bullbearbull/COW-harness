import { AnyId, ULID_PATTERN } from "@cow-harness/protocol";
import Database from "better-sqlite3";
import { getTableConfig } from "drizzle-orm/sqlite-core";
import { describe, expect, it, vi } from "vitest";
import { ManualClock } from "../src/clock.js";
import { MIGRATIONS, migrate } from "../src/db/migrations.js";
import { openDatabase } from "../src/db/open.js";
import * as schema from "../src/db/schema.js";
import { EventLog } from "../src/events/log.js";
import { IdGenerator } from "../src/ids.js";
import { counterRandom, setup } from "./helpers.js";

const PROJECT = "prj_01JF3Q2A4B5C6D7E8F9G0H1J2K";
const ACTOR = { kind: "system", id: "act_01JF3Q2A4B5C6D7E8F9G0H1J2K" } as const;

describe("IdGenerator", () => {
  it("makes prefixed ULIDs that the protocol accepts", () => {
    const ids = new IdGenerator({
      now: () => Date.parse("2026-12-04T06:00:00Z"),
      random: counterRandom(),
    });
    const id = ids.next("evt");
    expect(AnyId.safeParse(id).success).toBe(true);
    expect(ULID_PATTERN.test(id.slice(4))).toBe(true);
  });

  it("encodes the time in the first ten characters", () => {
    const ids = new IdGenerator({ now: () => 0, random: counterRandom() });
    expect(ids.ulid().slice(0, 10)).toBe("0000000000");
    const later = new IdGenerator({ now: () => 32 ** 2, random: counterRandom() });
    expect(later.ulid().slice(0, 10)).toBe("0000000100");
  });

  it("stays sorted within one millisecond and when the clock goes back", () => {
    // The same random bytes every time: order must come from the increment.
    let now = 1_000_000;
    const ids = new IdGenerator({ now: () => now, random: () => new Uint8Array(10).fill(0x7f) });
    const made = [ids.ulid(), ids.ulid()];
    now = 999_000;
    made.push(ids.ulid());
    now = 1_000_001;
    made.push(ids.ulid());
    expect([...made].sort()).toEqual(made);
    expect(new Set(made).size).toBe(made.length);
  });
});

describe("database", () => {
  it("creates every table that the query schema describes, with the same columns", () => {
    const { sqlite } = openDatabase(":memory:");
    for (const table of Object.values(schema)) {
      const config = getTableConfig(table);
      const columns = sqlite.pragma(`table_info(${config.name})`) as { name: string }[];
      expect(columns.map((c) => c.name).sort(), config.name).toEqual(
        config.columns.map((c) => c.name).sort(),
      );
    }
  });

  it("enforces model assignment target uniqueness and excludes Coordinator effort", () => {
    const { engine, projectId, ownerId } = setup();
    const insert = engine.database.sqlite.prepare(
      `INSERT INTO model_assignment (id, project_id, target, model, effort, changed_by, changed_at)
       VALUES (?, ?, 'coordinator', 'model', ?, ?, ?)`,
    );
    expect(() => insert.run("mas_first", projectId, "high", ownerId, engine.clock.iso())).toThrow(
      /CHECK/,
    );
    insert.run("mas_first", projectId, null, ownerId, engine.clock.iso());
    expect(() => insert.run("mas_second", projectId, null, ownerId, engine.clock.iso())).toThrow(
      /UNIQUE/,
    );
    engine.close();
  });

  it("runs each migration once", () => {
    const { sqlite } = openDatabase(":memory:");
    expect(sqlite.pragma("user_version", { simple: true })).toBe(MIGRATIONS.length);
    expect(() => migrate(sqlite)).not.toThrow();
  });

  it("adds the latest inbox elicitation index when upgrading from v18", () => {
    const sqlite = new Database(":memory:");
    try {
      for (const sql of MIGRATIONS.slice(0, 18)) sqlite.exec(sql);
      sqlite.pragma("user_version = 18");
      const indexName = "agent_activity_latest_elicitation";
      expect(sqlite.pragma(`index_xinfo(${indexName})`)).toEqual([]);
      migrate(sqlite);
      expect(sqlite.pragma("user_version", { simple: true })).toBe(MIGRATIONS.length);
      expect(
        getTableConfig(schema.agentActivity).indexes.map((entry) => entry.config.name),
      ).toContain(indexName);
      const keys = sqlite.pragma(`index_xinfo(${indexName})`) as {
        name: string;
        desc: number;
        key: number;
      }[];
      expect(
        keys.filter((column) => column.key === 1).map(({ name, desc }) => [name, desc]),
      ).toEqual([
        ["session_id", 0],
        ["type", 0],
        ["ephemeral", 0],
        ["created_at", 1],
        ["id", 1],
      ]);
      expect(() => migrate(sqlite)).not.toThrow();
    } finally {
      sqlite.close();
    }
  });

  it("adds hidden state in v21 after the inbox and usage indexes", () => {
    const sqlite = new Database(":memory:");
    try {
      for (const sql of MIGRATIONS.slice(0, 20)) sqlite.exec(sql);
      sqlite.pragma("user_version = 20");
      expect(sqlite.pragma("index_list(agent_activity)")).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ name: "agent_activity_latest_elicitation" }),
        ]),
      );
      expect(sqlite.pragma("index_list(event)")).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ name: "event_model_usage_history" }),
          expect.objectContaining({ name: "event_model_error_history" }),
        ]),
      );
      expect(sqlite.pragma("table_info(thread)")).not.toEqual(
        expect.arrayContaining([expect.objectContaining({ name: "hidden" })]),
      );
      migrate(sqlite);
      expect(sqlite.pragma("user_version", { simple: true })).toBe(MIGRATIONS.length);
      expect(sqlite.pragma("table_info(thread)")).toEqual(
        expect.arrayContaining([expect.objectContaining({ name: "hidden", dflt_value: "0" })]),
      );
    } finally {
      sqlite.close();
    }
  });

  it("upgrades a populated board and model database without reapplying its migrations", () => {
    const sqlite = new Database(":memory:");
    try {
      sqlite.pragma("foreign_keys = ON");
      const boardVersion = 4;
      for (const sql of MIGRATIONS.slice(0, boardVersion)) sqlite.exec(sql);
      sqlite.pragma(`user_version = ${boardVersion}`);
      sqlite.exec(`
        INSERT INTO actor (id, kind, handle, display_name, created_at)
          VALUES ('owner', 'human', 'owner', 'Owner', 'created');
        INSERT INTO project (id, key, name, owner_id, coordinator_id, created_at)
          VALUES ('project', 'APP', 'Example', 'owner', 'owner', 'created');
        INSERT INTO team (id, project_id, key, name, created_at)
          VALUES ('team', 'project', 'APP', 'Delivery', 'created');
        INSERT INTO status (project_id, id, name, type, position, team_id)
          VALUES ('project', 'todo', 'Todo', 'unstarted', 1, 'team');
        INSERT INTO issue
          (id, project_id, number, title, status_id, team_id, created_by, created_at, updated_at)
          VALUES ('issue', 'project', 1, 'Kept issue', 'todo', 'team', 'owner', 'created', 'created');
        INSERT INTO label (id, team_id, name, color, created_at)
          VALUES ('label', 'team', 'Kept label', '#123456', 'created');
        INSERT INTO issue_label (issue_id, label_id) VALUES ('issue', 'label');
        INSERT INTO provider_account (id, project_id, provider, balance_source, last_balance)
          VALUES ('provider', 'project', 'example', 'counted', 7);
      `);
      expect(() => sqlite.prepare("SELECT * FROM worker_finish")).toThrow(/no such table/);

      migrate(sqlite);
      expect(sqlite.pragma("user_version", { simple: true })).toBe(MIGRATIONS.length);
      expect(sqlite.prepare("SELECT title, team_id FROM issue").get()).toEqual({
        title: "Kept issue",
        team_id: "team",
      });
      expect(sqlite.prepare("SELECT issue_id, label_id FROM issue_label").get()).toEqual({
        issue_id: "issue",
        label_id: "label",
      });
      expect(sqlite.prepare("SELECT last_balance FROM provider_account").pluck().get()).toBe(7);
      expect(sqlite.prepare("SELECT count(*) FROM worker_finish").pluck().get()).toBe(0);
      expect(sqlite.prepare("SELECT count(*) FROM external_effect").pluck().get()).toBe(0);
      expect(sqlite.prepare("SELECT count(*) FROM issue_pull").pluck().get()).toBe(0);
      expect(sqlite.prepare("SELECT count(*) FROM issue_unpushed").pluck().get()).toBe(0);
      expect(sqlite.pragma("foreign_key_check")).toEqual([]);
      expect(() => migrate(sqlite)).not.toThrow();
    } finally {
      sqlite.close();
    }
  });

  it("backfills cleanup jobs for finalized feature databases without scheduling open sessions", () => {
    const sqlite = new Database(":memory:");
    try {
      sqlite.pragma("foreign_keys = OFF");
      for (const sql of MIGRATIONS.slice(0, 5)) sqlite.exec(sql);
      sqlite.pragma("user_version = 5");
      sqlite.exec(`
        INSERT INTO agent_session
          (id, issue_id, worker_id, trigger, state, writes, created_at, updated_at, finalized_at)
        VALUES
          ('released', 'issue', 'worker', 'worker_call', 'complete', 1, 'created', 'changed', 'released'),
          ('held', 'issue', 'worker', 'worker_call', 'active', 1, 'created', 'changed', NULL);
        INSERT INTO worker_finish (session_id, outcome) VALUES ('released', 'done'), ('held', 'error');
      `);
      migrate(sqlite);
      expect(
        sqlite
          .prepare(
            "SELECT session_id, retain_only, checkpoints_pending FROM worker_finish ORDER BY session_id",
          )
          .all(),
      ).toEqual([
        { session_id: "held", retain_only: 0, checkpoints_pending: 0 },
        { session_id: "released", retain_only: 0, checkpoints_pending: 1 },
      ]);
    } finally {
      sqlite.close();
    }
  });

  it("refuses to open a database with a newer schema rather than attempting a downgrade", () => {
    const sqlite = new Database(":memory:");
    try {
      sqlite.pragma(`user_version = ${MIGRATIONS.length + 1}`);
      expect(() => migrate(sqlite)).toThrow(/newer than this engine/);
      expect(sqlite.pragma("user_version", { simple: true })).toBe(MIGRATIONS.length + 1);
    } finally {
      sqlite.close();
    }
  });

  /** A database at schema version 1, before roles. */
  function versionOne() {
    const sqlite = new Database(":memory:");
    // Only the rows a migration reads; the rest of the graph is not needed here.
    sqlite.pragma("foreign_keys = OFF");
    sqlite.exec(MIGRATIONS[0] ?? "");
    sqlite.pragma("user_version = 1");
    const actor = sqlite.prepare(
      "INSERT INTO actor (id, kind, handle, display_name, worker_spec, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    );
    return { sqlite, actor };
  }

  it("brings sessions and Workers recorded before roles up to date", () => {
    const { sqlite, actor } = versionOne();
    const created = "2026-12-04T06:00:00Z";
    const ended = "2026-12-04T07:00:00Z";
    actor.run("act_coder", "worker", "worker", "Coder", "{}", created);
    actor.run("act_other", "worker", "kilo", "Kilo", "{}", created);
    actor.run("act_person", "human", "jane", "Jane Roe", null, created);
    const session = sqlite.prepare(
      `INSERT INTO agent_session (id, issue_id, worker_id, trigger, state, writes, created_at, updated_at)
       VALUES (?, 'iss_1', 'act_coder', 'worker_call', ?, ?, ?, ?)`,
    );
    session.run("ses_done", "complete", 1, created, ended);
    session.run("ses_open", "active", 1, created, ended);
    session.run("ses_read", "complete", 0, created, ended);

    migrate(sqlite);

    expect(sqlite.prepare("SELECT id, handle, disabled FROM actor ORDER BY id").all()).toEqual([
      { id: "act_coder", handle: "legacy-act_coder", disabled: 1 },
      { id: "act_other", handle: "kilo", disabled: 1 },
      { id: "act_person", handle: "jane", disabled: 0 },
    ]);
    expect(
      sqlite.prepare("SELECT id, role_id, finalized_at FROM agent_session ORDER BY id").all(),
    ).toEqual([
      { id: "ses_done", role_id: "worker", finalized_at: ended },
      { id: "ses_open", role_id: "worker", finalized_at: null },
      { id: "ses_read", role_id: "explore", finalized_at: null },
    ]);
  });

  it("renames a legacy Worker around a handle another actor already has", () => {
    const { sqlite, actor } = versionOne();
    const created = "2026-12-04T06:00:00Z";
    actor.run("act_coder", "worker", "worker", "Coder", "{}", created);
    actor.run("act_person", "human", "legacy-act_coder", "Jane Roe", null, created);

    migrate(sqlite);

    const rows = sqlite.prepare("SELECT id, handle FROM actor ORDER BY id").all() as {
      id: string;
      handle: string;
    }[];
    expect(rows[0]?.handle).toMatch(/^legacy-act_coder-[0-9a-f]{16}$/);
    expect(rows[1]).toEqual({ id: "act_person", handle: "legacy-act_coder" });
  });

  it("backfills default teams, statuses, and issues from version three", () => {
    const sqlite = new Database(":memory:");
    sqlite.pragma("foreign_keys = ON");
    for (const migration of MIGRATIONS.slice(0, 3)) sqlite.exec(migration);
    sqlite.pragma("user_version = 3");
    const createdAt = "2025-01-01T00:00:00Z";
    sqlite
      .prepare(
        "INSERT INTO actor (id, kind, handle, display_name, created_at) VALUES ('act_test', 'human', 'test', 'Test', ?)",
      )
      .run(createdAt);
    sqlite
      .prepare(
        `INSERT INTO project (id, key, name, owner_id, coordinator_id, created_at)
       VALUES ('prj_test', 'APP', 'Test App', 'act_test', 'act_test', ?)`,
      )
      .run(createdAt);
    sqlite.exec(
      "INSERT INTO status (project_id, id, name, type, position) VALUES ('prj_test', 'todo', 'Todo', 'unstarted', 0)",
    );
    sqlite
      .prepare(
        `INSERT INTO issue (id, project_id, number, title, status_id, created_by, created_at, updated_at)
       VALUES ('iss_test', 'prj_test', 1, 'Retained issue', 'todo', 'act_test', ?, ?)`,
      )
      .run(createdAt, createdAt);
    migrate(sqlite);
    expect(sqlite.pragma("user_version", { simple: true })).toBe(MIGRATIONS.length);
    expect(sqlite.prepare("SELECT * FROM team").all()).toEqual([
      {
        id: "tem_prj_test",
        project_id: "prj_test",
        key: "APP",
        name: "Test App",
        created_at: createdAt,
      },
    ]);
    expect(sqlite.prepare("SELECT team_id, id FROM status").get()).toEqual({
      team_id: "tem_prj_test",
      id: "todo",
    });
    expect(sqlite.prepare("SELECT team_id, number, status_id FROM issue").get()).toEqual({
      team_id: "tem_prj_test",
      number: 1,
      status_id: "todo",
    });
    expect(sqlite.pragma("foreign_key_check")).toEqual([]);
    sqlite.close();
  });

  it("backfills session inactivity from legacy flat and nested activity events", () => {
    const sqlite = new Database(":memory:");
    try {
      for (const text of MIGRATIONS.slice(0, 4)) sqlite.exec(text);
      sqlite.pragma("user_version = 4");
      sqlite.exec(`
        INSERT INTO actor (id, kind, handle, display_name, created_at)
        VALUES ('act_a', 'worker', 'worker', 'Worker', '2025-01-01T00:00:00Z'),
               ('act_b', 'human', 'owner', 'Owner', '2025-01-01T00:00:00Z');
        INSERT INTO project (id, key, name, owner_id, coordinator_id, created_at)
        VALUES ('prj_a', 'APP', 'Project', 'act_b', 'act_b', '2025-01-01T00:00:00Z');
        INSERT INTO status (id, project_id, name, type, position)
        VALUES ('todo', 'prj_a', 'Todo', 'unstarted', 0);
        INSERT INTO issue (id, project_id, number, title, status_id, created_by, created_at, updated_at)
        VALUES ('iss_a', 'prj_a', 1, 'Work', 'todo', 'act_b', '2025-01-01T00:00:00Z', '2025-01-01T00:00:00Z');
        INSERT INTO agent_session (id, issue_id, worker_id, role_id, trigger, state, writes, created_at, updated_at)
        VALUES ('ses_a', 'iss_a', 'act_a', 'worker', 'worker_call', 'active', 0,
                '2025-01-01T00:00:00Z', '2025-01-01T00:00:00Z'),
               ('ses_b', 'iss_a', 'act_a', 'worker', 'worker_call', 'pending', 0,
                '2025-01-01T00:00:00Z', '2025-01-01T00:00:00Z');
        INSERT INTO event (id, project_id, ts, type, schema_version, actor_kind, actor_id, trust, payload)
        VALUES ('evt_flat', 'prj_a', '2025-01-01T00:20:00.500Z', 'activity.created', 2, 'worker', 'act_a', 'relay',
                '{"sessionId":"ses_a"}'),
               ('evt_nested', 'prj_a', '2025-01-01T00:20:00Z', 'activity.created', 2, 'human', 'act_b', 'principal',
                '{"activity":{"sessionId":"ses_a"}}'),
               ('evt_not_activity', 'prj_a', '2025-01-01T00:50:00Z', 'session.updated', 2, 'worker', 'act_a', 'relay',
                '{"sessionId":"ses_a"}');
      `);
      migrate(sqlite);
      expect(
        sqlite.prepare("SELECT id, last_activity_at FROM agent_session ORDER BY id").all(),
      ).toEqual([
        { id: "ses_a", last_activity_at: "2025-01-01T00:20:00.500Z" },
        { id: "ses_b", last_activity_at: null },
      ]);
      expect(sqlite.prepare("SELECT schema_version FROM event ORDER BY seq").all()).toEqual([
        { schema_version: 2 },
        { schema_version: 2 },
        { schema_version: 2 },
      ]);
    } finally {
      sqlite.close();
    }
  });

  it("refuses to change or delete events", () => {
    const opened = openDatabase(":memory:");
    const clock = new ManualClock("2026-12-04T06:00:00Z");
    const log = new EventLog(
      opened,
      new IdGenerator({ now: () => clock.now(), random: counterRandom() }),
      clock,
    );
    log.append({
      projectId: PROJECT,
      threadId: null,
      type: "issue.created",
      actor: ACTOR,
      trust: "relay",
      payload: {},
    });
    expect(() => opened.sqlite.exec("UPDATE event SET type = 'issue.updated'")).toThrow(
      /append-only/,
    );
    expect(() => opened.sqlite.exec("DELETE FROM event")).toThrow(/append-only/);
  });
});

describe("EventLog", () => {
  function newLog() {
    const opened = openDatabase(":memory:");
    const clock = new ManualClock("2026-12-04T06:00:00Z");
    const ids = new IdGenerator({ now: () => clock.now(), random: counterRandom() });
    return new EventLog(opened, ids, clock);
  }

  it("checks every line against the protocol before writing it", () => {
    const log = newLog();
    expect(() =>
      log.append({
        projectId: PROJECT,
        threadId: null,
        type: "tool.unknown",
        actor: ACTOR,
        trust: "relay",
        payload: {},
      }),
    ).toThrow();
    expect(() =>
      log.append({
        projectId: PROJECT,
        threadId: null,
        type: "tool.call",
        actor: ACTOR,
        trust: "relay",
        payload: { tool: "x" },
      }),
    ).toThrow();
    expect(log.list()).toEqual([]);
  });

  it("lists in order, after a position, and the newest few", () => {
    const log = newLog();
    for (let i = 0; i < 5; i++) {
      log.append({
        projectId: PROJECT,
        threadId: null,
        type: "issue.updated",
        actor: ACTOR,
        trust: "relay",
        payload: { i },
      });
    }
    const all = log.list();
    expect(all.map((e) => e.line.payload.i)).toEqual([0, 1, 2, 3, 4]);
    expect(log.list({ afterSeq: all[2]?.seq }).map((e) => e.line.payload.i)).toEqual([3, 4]);
    expect(log.list({ latest: 2 }).map((e) => e.line.payload.i)).toEqual([3, 4]);
    expect(log.get(all[1]?.line.id ?? "")?.line.payload).toEqual({ i: 1 });
  });

  it("announces events only after their transaction commits", () => {
    const log = newLog();
    const heard = vi.fn();
    log.subscribe(heard);
    const append = () =>
      log.append({
        projectId: PROJECT,
        threadId: null,
        type: "issue.updated",
        actor: ACTOR,
        trust: "relay",
        payload: {},
      });

    log.transaction(() => {
      append();
      expect(heard).not.toHaveBeenCalled();
    });
    expect(heard).toHaveBeenCalledTimes(1);

    expect(() =>
      log.transaction(() => {
        append();
        throw new Error("roll back");
      }),
    ).toThrow("roll back");
    expect(heard).toHaveBeenCalledTimes(1);
    expect(log.list()).toHaveLength(1);
  });
});
