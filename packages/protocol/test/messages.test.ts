import { describe, expect, it } from "vitest";
import { MessageEnvelope, SessionEventBody } from "../src/index.js";
import { jsonBlocks } from "./doc-examples.js";

/** 03 §7. The thread-open message example, read from the doc. */
function threadOpenMessage(): Record<string, unknown> {
  const [message, ...rest] = jsonBlocks("03-protocol.md");
  expect(rest).toHaveLength(0);
  return message as Record<string, unknown>;
}

function actId(): string {
  const message = threadOpenMessage();
  return (message.from as { id: string }).id;
}

function baseEnvelope(kind: string, body: unknown): Record<string, unknown> {
  return {
    id: "evt_01JF3Q8Z7K2W9M4N5P6R7S8T9V",
    ts: "2026-12-04T06:29:33Z",
    projectId: "prj_01JF3Q2A4B5C6D7E8F9G0H1J2K",
    from: { kind: "orchestrator", id: actId() },
    to: { kind: "human", id: actId() },
    kind,
    body,
    trust: "relay",
  };
}

describe("03 §7 thread.open example", () => {
  it("parses with MessageEnvelope", () => {
    const result = MessageEnvelope.safeParse(threadOpenMessage());
    if (!result.success) {
      throw new Error(JSON.stringify(result.error.issues, null, 2));
    }
    expect(result.data.kind).toBe("thread.open");
  });

  it("drops nothing and rejects unknown keys", () => {
    const message = { ...threadOpenMessage(), unexpected: true };
    expect(MessageEnvelope.safeParse(message).success).toBe(false);
  });

  it("rejects a body that does not match the kind", () => {
    const message = threadOpenMessage();
    expect(MessageEnvelope.safeParse({ ...message, kind: "thread.note" }).success).toBe(false);
    expect(MessageEnvelope.safeParse({ ...message, body: { title: "only a title" } }).success).toBe(
      false,
    );
  });

  it("rejects a timestamp with an offset or without Z", () => {
    for (const ts of ["2026-12-04T06:29:33+09:00", "2026-12-04T06:29:33", "2026-12-04"]) {
      expect(MessageEnvelope.safeParse({ ...threadOpenMessage(), ts }).success).toBe(false);
    }
  });

  it("rejects unknown trust, unknown message kinds and bad ids", () => {
    const message = threadOpenMessage();
    expect(MessageEnvelope.safeParse({ ...message, trust: "owner" }).success).toBe(false);
    expect(MessageEnvelope.safeParse({ ...message, kind: "chat.other" }).success).toBe(false);
    expect(MessageEnvelope.safeParse({ ...message, id: "msg_1" }).success).toBe(false);
  });
});

describe("MessageEnvelope bodies", () => {
  it("accepts each kind with its documented body", () => {
    const sessionId = "ses_01JF3Q2A4B5C6D7E8F9G0H1J2K";
    const issueId = "iss_01JF3Q2A4B5C6D7E8F9G0H1J2K";
    const cases: [string, unknown][] = [
      ["chat.message", { text: "hi", outputs: [{ kind: "pr", ref: "https://x.y/1" }] }],
      ["thread.open", { title: "t", goal: "g", constraints: ["c"] }],
      ["thread.note", { text: "note" }],
      ["thread.report", { outcome: "result", summary: "s", outputs: [] }],
      ["thread.request", { text: "please" }],
      ["thread.message", { text: "hi" }],
      ["checklist.update", { title: "t", steps: [{ text: "s", state: "todo" }] }],
      [
        "decision.request",
        {
          question: "Merge?",
          options: [
            { label: "Merge", consequence: "Lands", executes: true },
            { label: "Wait", consequence: "Nothing" },
          ],
          recommended: 0,
          action: { type: "branch.delete", repo: "o/n", branch: "b", sha: "a".repeat(40) },
        },
      ],
      ["decision.answer", { decisionId: "dec_01JF3Q2A4B5C6D7E8F9G0H1J2K", chosen: 1 }],
      ["decision.close", { decisionId: "dec_01JF3Q2A4B5C6D7E8F9G0H1J2K", reason: "done" }],
      [
        "session.event",
        {
          sessionId,
          issueId,
          activity: {
            id: "acv_01JF3Q2A4B5C6D7E8F9G0H1J2K",
            sessionId,
            type: "response",
            body: "{}",
            authorId: actId(),
          },
        },
      ],
    ];
    for (const [kind, body] of cases) {
      const result = MessageEnvelope.safeParse(baseEnvelope(kind, body));
      expect(result.success, `${kind}: ${JSON.stringify(result.error?.issues)}`).toBe(true);
    }
  });

  it("rejects decision.answer with a negative choice", () => {
    const envelope = baseEnvelope("decision.answer", {
      decisionId: "dec_01JF3Q2A4B5C6D7E8F9G0H1J2K",
      chosen: -1,
    });
    expect(MessageEnvelope.safeParse(envelope).success).toBe(false);
  });

  it("rejects session.event with an unknown activity kind", () => {
    const sessionId = "ses_01JF3Q2A4B5C6D7E8F9G0H1J2K";
    const body = {
      sessionId,
      issueId: "iss_01JF3Q2A4B5C6D7E8F9G0H1J2K",
      activity: { id: "x", sessionId, type: "chat", body: "", authorId: actId() },
    };
    expect(SessionEventBody.safeParse(body).success).toBe(false);
    expect(MessageEnvelope.safeParse(baseEnvelope("session.event", body)).success).toBe(false);
  });
});
