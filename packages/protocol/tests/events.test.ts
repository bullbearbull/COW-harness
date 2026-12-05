import { describe, expect, it } from "vitest";
import { EventLogLine } from "../src/index.js";
import { jsonBlocks } from "./doc-examples.js";

/** 06 §1. The one-line JSONL event example, read from the doc. */
function eventLine(): Record<string, unknown> {
  const [event, ...rest] = jsonBlocks("06-transcripts.md");
  expect(rest).toHaveLength(1); // §2 is a training sample, not an event
  return event as Record<string, unknown>;
}

/** 03 §7. The thread-open message example, read from the doc. */
function threadOpenMessage(): Record<string, unknown> {
  const [message] = jsonBlocks("03-protocol.md");
  return message as Record<string, unknown>;
}

const ACT = "act_01JF3Q2C0RD1NAT0R00000000A";

/** A minimal valid envelope for `kind`, used as a `message.<kind>` payload. */
function envelopeOfKind(kind: string): Record<string, unknown> {
  if (kind === "thread.open") {
    return threadOpenMessage();
  }
  const bodies: Record<string, unknown> = {
    "chat.message": { text: "hi" },
    "thread.note": { text: "note" },
    "thread.report": { outcome: "result", summary: "s", outputs: [] },
    "thread.request": { text: "please" },
    "thread.message": { text: "hi" },
    "checklist.update": { title: "t", steps: [{ text: "s", state: "todo" }] },
    "decision.request": {
      question: "Merge?",
      options: [
        { label: "Merge", consequence: "Lands" },
        { label: "Wait", consequence: "Nothing" },
      ],
      recommended: 0,
    },
    "decision.answer": { decisionId: "dec_01JF3Q2A4B5C6D7E8F9G0H1J2K", chosen: 0 },
    "decision.close": { decisionId: "dec_01JF3Q2A4B5C6D7E8F9G0H1J2K", reason: "done" },
    "session.event": {
      sessionId: "ses_01JF3Q2A4B5C6D7E8F9G0H1J2K",
      issueId: "iss_01JF3Q2A4B5C6D7E8F9G0H1J2K",
      activity: {
        id: "acv_01JF3Q2A4B5C6D7E8F9G0H1J2K",
        sessionId: "ses_01JF3Q2A4B5C6D7E8F9G0H1J2K",
        type: "thought",
        body: "thinking",
        authorId: ACT,
      },
    },
  };
  return {
    id: "evt_01JF3Q8Z7K2W9M4N5P6R7S8T9V",
    ts: "2026-12-04T06:29:33Z",
    projectId: "prj_01JF3Q2A4B5C6D7E8F9G0H1J2K",
    from: { kind: "orchestrator", id: ACT },
    to: { kind: "human", id: ACT },
    kind,
    body: bodies[kind],
    trust: "relay",
  };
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

  it("accepts an optional audit digest only in SHA-256 hex form", () => {
    const event = eventLine();
    for (const [inputHash, success] of [
      ["0".repeat(64), true],
      ["0".repeat(63), false],
      ["z".repeat(64), false],
    ] as const) {
      expect(
        EventLogLine.safeParse({
          ...event,
          payload: { ...(event.payload as Record<string, unknown>), inputHash },
        }).success,
      ).toBe(success);
    }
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

  it("requires a project id and accepts a causedBy event id", () => {
    expect(EventLogLine.safeParse({ ...eventLine(), project: "nope" }).success).toBe(false);
    expect(
      EventLogLine.safeParse({
        ...eventLine(),
        causedBy: "evt_01JF3Q7Y6X5W4V3T2S1R0Q9P8N",
      }).success,
    ).toBe(true);
    expect(EventLogLine.safeParse({ ...eventLine(), causedBy: "thr_1" }).success).toBe(false);
  });

  it("rejects a tool.unknown type", () => {
    expect(EventLogLine.safeParse({ ...eventLine(), type: "tool.unknown" }).success).toBe(false);
  });

  it("accepts the documented event families and rejects others", () => {
    for (const type of [
      "message.chat.message",
      "message.thread.open",
      "message.thread.report",
      "tool.call",
      "tool.result",
      "model.turn",
      "model.assignment",
      "activity.created",
      "session.created",
      "session.prompted",
      "decision.request",
      "issue.created",
      "comment.created",
      "link.created",
      "memory.updated",
    ]) {
      // Keep the payload valid for the type; only the type is under test.
      const payload =
        type === "tool.call"
          ? { tool: "thread_open", callId: "call_1", input: {} }
          : type === "tool.result"
            ? { callId: "call_1", result: { ok: true, data: {} } }
            : type.startsWith("message.")
              ? envelopeOfKind(type.slice("message.".length))
              : { any: ["thing"] };
      const result = EventLogLine.safeParse({ ...eventLine(), type, payload });
      expect(result.success, `${type}: ${JSON.stringify(result.error?.issues)}`).toBe(true);
    }

    for (const type of [
      "tool.unknown",
      "model.other",
      "session",
      "decision",
      "message",
      "Message.thread",
    ]) {
      expect(EventLogLine.safeParse({ ...eventLine(), type }).success, type).toBe(false);
    }
  });

  it("accepts a message payload matching its type but not a different kind", () => {
    const message = threadOpenMessage();
    expect(
      EventLogLine.safeParse({
        ...eventLine(),
        type: "message.thread.open",
        payload: message,
      }).success,
    ).toBe(true);
    expect(
      EventLogLine.safeParse({
        ...eventLine(),
        type: "message.chat.message",
        payload: message,
      }).success,
    ).toBe(false);
  });

  it("validates tool.call and tool.result payloads", () => {
    const call = eventLine();
    expect(
      EventLogLine.safeParse({
        ...call,
        payload: { tool: "thread_open", callId: "call_1" },
      }).success,
    ).toBe(false);
    expect(
      EventLogLine.safeParse({
        ...call,
        type: "tool.result",
        payload: { callId: "call_1", result: { ok: false, error: { code: "oops" } } },
      }).success,
    ).toBe(false);
    expect(
      EventLogLine.safeParse({
        ...call,
        type: "tool.result",
        payload: { callId: "call_1", tool: "thread_open", result: { ok: true, data: {} } },
      }).success,
    ).toBe(true);
  });

  it("accepts only bounded metadata in a boundary check event", () => {
    const event = { ...eventLine(), type: "policy.boundary_checked" };
    for (const nameCoverage of ["list", "list_and_detector"]) {
      const payload = { kind: "pr_body", ok: false, nameCoverage };
      expect(EventLogLine.safeParse({ ...event, payload }).success).toBe(true);
      expect(
        EventLogLine.safeParse({ ...event, payload: { ...payload, text: "omitted" } }).success,
      ).toBe(false);
    }
    expect(
      EventLogLine.safeParse({ ...event, payload: { kind: "pr_body", ok: true } }).success,
    ).toBe(false);
    expect(
      EventLogLine.safeParse({
        ...event,
        payload: { kind: "pr_body", ok: true, nameCoverage: "unknown" },
      }).success,
    ).toBe(false);
  });

  it("accepts an optional SHA-256 input reference on old and new model turns", () => {
    const old = { ...eventLine(), type: "model.turn", payload: { step: 0 } };
    expect(EventLogLine.parse(old)).toEqual(old);
    const payload = { ...old.payload, inputSha: "a".repeat(64) };
    expect(EventLogLine.parse({ ...old, payload }).payload).toEqual(payload);
    for (const inputSha of [null, "a".repeat(63), "Z".repeat(64), 42]) {
      expect(EventLogLine.safeParse({ ...old, payload: { ...payload, inputSha } }).success).toBe(
        false,
      );
    }
  });

  it("keeps other payloads loose because per-type payloads are not defined", () => {
    expect(
      EventLogLine.safeParse({
        ...eventLine(),
        type: "model.turn",
        payload: { any: ["thing"] },
      }).success,
    ).toBe(true);
  });
});
