import { AnyId, ULID_PATTERN } from "@cow-harness/protocol";
import { getTableConfig } from "drizzle-orm/sqlite-core";
import { describe, expect, it, vi } from "vitest";
import { ManualClock } from "../src/clock.js";
import { MIGRATIONS, migrate } from "../src/db/migrations.js";
import { openDatabase } from "../src/db/open.js";
import * as schema from "../src/db/schema.js";
import { EventLog } from "../src/events/log.js";
import { IdGenerator } from "../src/ids.js";
import { counterRandom } from "./helpers.js";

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

  it("runs each migration once", () => {
    const { sqlite } = openDatabase(":memory:");
    expect(sqlite.pragma("user_version", { simple: true })).toBe(MIGRATIONS.length);
    expect(() => migrate(sqlite)).not.toThrow();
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
