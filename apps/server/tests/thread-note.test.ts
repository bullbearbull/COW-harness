import { describe, expect, it, vi } from "vitest";
import { coordinatorCall, fails, ok, openThread, setup } from "./helpers.js";

const NOTE = "message.thread.note";

describe("Coordinator thread notes", () => {
  it.each([
    ["omitted", undefined],
    ["empty", []],
  ] as const)("rejects %s citations on a human-triggered turn", async (_name, citeMessageIds) => {
    const s = setup();
    try {
      const { chat, thread } = await openThread(s);
      const wake = vi.spyOn(s.engine.scheduler, "enqueue");
      const result = await fails(s, coordinatorCall(s, chat.id), "thread_note", {
        threadId: thread.id,
        text: "Forward the request.",
        ...(citeMessageIds === undefined ? {} : { citeMessageIds }),
      });
      expect(result).toMatchObject({
        code: "invalid_input",
        message:
          "A note sent on a person's turn must cite a person's original message from this project.",
      });
      expect(s.engine.log.list({ threadId: thread.id, types: [NOTE] })).toEqual([]);
      expect(wake).not.toHaveBeenCalled();
    } finally {
      await s.engine.close();
    }
  });

  it("rejects cross-project, nonhuman and unavailable citations before sending a note or wake", async () => {
    const s = setup();
    try {
      const { chat, thread } = await openThread(s);
      const other = s.engine.createProject({ ownerId: s.ownerId, key: "ALT", name: "Other" });
      const foreign = s.engine.postChat(other.id, s.ownerId, "An unrelated request.");
      await s.engine.idle();
      const wake = vi.spyOn(s.engine.scheduler, "enqueue");
      const call = coordinatorCall(s, chat.id);
      const cases = [
        { cite: foreign.id, code: "not_found" },
        { cite: thread.openEventId, code: "forbidden" },
        { cite: s.engine.ids.next("evt"), code: "not_found" },
      ];
      for (const { cite, code } of cases) {
        expect(
          await fails(s, call, "thread_note", {
            threadId: thread.id,
            text: "Forward the request.",
            citeMessageIds: [chat.id, cite],
          }),
        ).toMatchObject({ code });
      }
      expect(s.engine.log.list({ threadId: thread.id, types: [NOTE] })).toEqual([]);
      expect(wake).not.toHaveBeenCalled();
    } finally {
      await s.engine.close();
    }
  });

  it("forwards a valid same-project quote even if another human message triggered the turn", async () => {
    const s = setup();
    try {
      const { chat: previous, thread } = await openThread(s, "Keep the original words.");
      const trigger = s.engine.postChat(s.projectId, s.ownerId, "Have you seen my request?");
      await s.engine.idle();
      const wake = vi.spyOn(s.engine.scheduler, "enqueue");
      const result = await ok(s, coordinatorCall(s, trigger.id), "thread_note", {
        threadId: thread.id,
        text: "Forward the request.",
        citeMessageIds: [previous.id],
      });
      const note = s.engine.log.list({ threadId: thread.id, types: [NOTE] });
      expect(note).toHaveLength(1);
      expect(note[0]?.line).toMatchObject({
        id: result.messageId,
        payload: { cites: [{ messageId: previous.id, text: "Keep the original words." }] },
      });
      expect(wake).toHaveBeenCalledWith(thread.orchestratorId, result.messageId);
    } finally {
      await s.engine.close();
    }
  });

  it("forwards an internal note without a citation when a relay report triggered the turn", async () => {
    const s = setup();
    try {
      const { call, thread } = await openThread(s);
      await ok(s, call, "report", {
        outcome: "question",
        summary: "Awaiting coordination.",
        outputs: [],
      });
      await s.engine.idle();
      const report = s.engine.log.list({
        threadId: thread.id,
        types: ["message.thread.report"],
      })[0];
      if (report === undefined) throw new Error("Expected the Orchestrator's report.");
      const result = await ok(s, coordinatorCall(s, report.line.id), "thread_note", {
        threadId: thread.id,
        text: "Internal coordination.",
      });
      const note = s.engine.log.list({ threadId: thread.id, types: [NOTE] });
      expect(note).toHaveLength(1);
      expect(note[0]?.line).toMatchObject({
        id: result.messageId,
        payload: { body: { text: "Internal coordination." } },
      });
      expect(note[0]?.line.payload).not.toHaveProperty("cites");
    } finally {
      await s.engine.close();
    }
  });
});
