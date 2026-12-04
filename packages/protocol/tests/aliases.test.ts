import { describe, expect, it } from "vitest";
import {
  ALIAS_PATTERN,
  AliasTable,
  aliasIdPatterns,
  IssueSaveInput,
  PrOpenInput,
  ThreadOpenInput,
  ToolInputs,
  toJsonSchema,
  toolDefinitions,
  WorkerCallInput,
} from "../src/index.js";

const EVT_A = "evt_01JF3Q7Y6X5W4V3T2S1R0Q9P8N";
const EVT_B = "evt_01JF3Q8Z7K2W9M4N5P6R7S8T9V";
const THR = "thr_01JF3Q2A4B5C6D7E8F9G0H1J2K";

describe("AliasTable", () => {
  it("numbers aliases per letter in first-seen order", () => {
    const table = new AliasTable();
    expect(table.alias(EVT_A)).toBe("m_1");
    expect(table.alias(THR)).toBe("t_1");
    expect(table.alias(EVT_B)).toBe("m_2");
    expect(table.alias(EVT_A)).toBe("m_1");
  });

  it("passes non-id strings through", () => {
    const table = new AliasTable();
    expect(table.alias("hello")).toBe("hello");
    expect(table.alias("evt_short")).toBe("evt_short");
  });

  it("resolves known aliases and leaves unknown ones for the schema to reject", () => {
    const table = new AliasTable();
    table.alias(EVT_A);
    expect(table.resolve("m_1")).toBe(EVT_A);
    expect(table.resolve("m_9")).toBe("m_9");
  });

  it("maps ids and aliases inside nested JSON both ways", () => {
    const table = new AliasTable();
    const data = { threadId: THR, cites: [EVT_A, "text"], n: 3, ok: true, none: null };
    const aliased = table.aliasDeep(data);
    expect(aliased).toEqual({
      threadId: "t_1",
      cites: ["m_1", "text"],
      n: 3,
      ok: true,
      none: null,
    });
    expect(table.resolveDeep(aliased)).toEqual(data);
  });

  it("does not resolve ordinary text that only looks like an alias", () => {
    const table = new AliasTable();
    expect(table.resolveDeep({ text: "see m_1 above" })).toEqual({ text: "see m_1 above" });
  });
});

describe("alias-friendly tool definitions", () => {
  it("replaces id patterns with alias patterns", () => {
    const json = aliasIdPatterns(toJsonSchema(ThreadOpenInput));
    const text = JSON.stringify(json);
    expect(text).not.toContain("evt_");
    expect(text).toContain("^m_[1-9][0-9]*$");
  });

  it("leaves no real id pattern in any tool definition", () => {
    for (const layer of ["coordinator", "orchestrator"] as const) {
      for (const definition of toolDefinitions(layer)) {
        const text = JSON.stringify(definition.parameters);
        expect(text, definition.name).not.toMatch(/(prj|act|thr|iss|cmt|ses|acv|dec|evt)_\[/);
      }
    }
  });

  it("uses an alias pattern that every alias matches", () => {
    expect(ALIAS_PATTERN.test("m_1")).toBe(true);
    expect(ALIAS_PATTERN.test("t_12")).toBe(true);
    expect(ALIAS_PATTERN.test("m_0")).toBe(false);
    expect(ALIAS_PATTERN.test("evt_1")).toBe(false);
  });
});

describe("idempotency keys live in the named input schemas", () => {
  it("accepts idempotencyKey on each creating tool", () => {
    expect(
      ThreadOpenInput.safeParse({
        title: "t",
        goal: "g",
        citeMessageIds: [EVT_A],
        idempotencyKey: "k",
      }).success,
    ).toBe(true);
    expect(IssueSaveInput.safeParse({ title: "t", idempotencyKey: "k" }).success).toBe(true);
    expect(
      WorkerCallInput.safeParse({
        issueId: "iss_01JF3Q2A4B5C6D7E8F9G0H1J2K",
        workerId: "act_01JF3Q2A4B5C6D7E8F9G0H1J2K",
        directive: "d",
        reason: "r",
        idempotencyKey: "k",
      }).success,
    ).toBe(true);
    expect(
      PrOpenInput.safeParse({
        repo: "r",
        head: "h",
        base: "b",
        title: "t",
        body: "b",
        idempotencyKey: "k",
      }).success,
    ).toBe(true);
  });

  it("keeps ToolInputs pointing at the same schemas", () => {
    expect(ToolInputs.shape.thread_open).toBe(ThreadOpenInput);
    expect(ToolInputs.shape.issue_save).toBe(IssueSaveInput);
    expect(ToolInputs.shape.worker_call).toBe(WorkerCallInput);
    expect(ToolInputs.shape.pr_open).toBe(PrOpenInput);
  });

  it("still requires a title when issue_save creates", () => {
    expect(IssueSaveInput.safeParse({ idempotencyKey: "k" }).success).toBe(false);
  });
});
