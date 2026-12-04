import { describe, expect, it } from "vitest";
import { EventLogLine, EventType } from "../src/index.js";
import { jsonBlocks } from "./doc-examples.js";

/** 06 §1. The one-line JSONL event example, read from the doc. */
function eventLine(): Record<string, unknown> {
  const [event, ...rest] = jsonBlocks("06-transcripts.md");
  expect(rest).toHaveLength(1); // §2 is a training sample, not an event
  return event as Record<string, unknown>;
}

describe("06 §1 event log line", () => {
  it("parses the example", () => {
    const result = EventLogLine.safeParse(eventLine());
    if (!result.success) {
      throw new Error(JSON.stringify(result.error.issues, null, 2));
    }
    expect(result.data.type).toBe("tool.call");
    expect(result.data.schema).toBe(1);
    expect(result.data.thread).toBeNull();
  });

  it("rejects a missing or non-integer schema version", () => {
    const { schema: _schema, ...withoutSchema } = eventLine();
    expect(EventLogLine.safeParse(withoutSchema).success).toBe(false);
    expect(EventLogLine.safeParse({ ...eventLine(), schema: 0 }).success).toBe(false);
    expect(EventLogLine.safeParse({ ...eventLine(), schema: "1" }).success).toBe(false);
  });

  it("rejects unknown keys, bad ids and non-UTC timestamps", () => {
    const event = eventLine();
    expect(EventLogLine.safeParse({ ...event, extra: 1 }).success).toBe(false);
    expect(EventLogLine.safeParse({ ...event, id: "evt_1" }).success).toBe(false);
    expect(EventLogLine.safeParse({ ...event, ts: "2026-12-04T06:29:40+09:00" }).success).toBe(
      false,
    );
    expect(EventLogLine.safeParse({ ...event, trust: "trusted" }).success).toBe(false);
  });

  it("rejects a thread id when it is not null or an id", () => {
    expect(EventLogLine.safeParse({ ...eventLine(), thread: "thr_1" }).success).toBe(false);
    expect(
      EventLogLine.safeParse({ ...eventLine(), thread: "thr_01JF3Q2A4B5C6D7E8F9G0H1J2K" }).success,
    ).toBe(true);
  });

  it("keeps payload loose because per-type payloads are not defined", () => {
    expect(EventLogLine.safeParse({ ...eventLine(), payload: { any: ["thing"] } }).success).toBe(
      true,
    );
  });

  it("lists the documented event families", () => {
    for (const type of [
      "message",
      "tool.call",
      "tool.result",
      "model.turn",
      "session",
      "activity.created",
      "decision",
      "issue",
      "comment",
      "link",
      "memory.updated",
    ]) {
      expect(EventType.safeParse(type).success, type).toBe(true);
    }
  });
});
