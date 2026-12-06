import { checkDecisionAnswer } from "@cow-harness/policy";
import { AliasTable, type EventLogLine } from "@cow-harness/protocol";
import { expect, it } from "vitest";
import { coordinatorInput, orchestratorInput } from "../src/agents/context.js";
import { WORKER_FAILED } from "../src/agents/wakes.js";
import { decisionRecord } from "../src/tools/handlers.js";
import { ok, openThread, setup } from "./helpers.js";

it("labels stored all four stored trust levels without assigning trust to citations", async () => {
  const s = setup();
  try {
    const { chat, thread } = await openThread(s, "Synthetic request for a status summary.");
    const { log, board, assignments } = s.engine;
    const deps = { log, board, assignments };
    const principal = log.get(chat.id);
    if (principal === undefined) throw new Error("Missing principal fixture");
    const coordinator = coordinatorInput(deps, s.projectId, principal, new AliasTable());
    expect(coordinator.prompt).toMatch(/\[trust=principal\] chat\.message/);

    const cited = s.engine.messages.post({
      projectId: s.projectId,
      threadId: thread.id,
      from: { kind: "system", id: s.engine.system.id },
      to: { kind: "orchestrator", id: thread.orchestratorId },
      kind: "thread.note",
      body: { text: "Synthetic cited context." },
      trust: "cited",
    });
    const notice = log.append({
      projectId: s.projectId,
      threadId: thread.id,
      type: WORKER_FAILED,
      actor: { kind: "worker", id: s.workerId },
      trust: "external",
      payload: { summary: "Notice payload outside the permitted projection." },
    });
    const trigger = log.get(notice.id);
    if (trigger === undefined) throw new Error("Missing Worker fixture");
    const move = orchestratorInput(deps, thread, thread.orchestratorId, trigger, new AliasTable());
    const { prompt } = move;
    expect(move.refs.events).toEqual([thread.openEventId, cited.id]);
    expect(prompt).toMatch(/\[trust=relay\] thread\.open/);
    expect(prompt).toMatch(/cites \[[^\]]+\] human .*Synthetic request/);
    expect(prompt).toMatch(/\[trust=cited\] thread\.note .*Synthetic cited context/);
    expect(prompt).toMatch(/\[trust=external\] session\.worker_failed/);
    expect(prompt).not.toContain("Notice payload outside the permitted projection.");

    const legacy = { ...trigger, line: { ...trigger.line, trust: undefined } };
    const legacyPrompt = orchestratorInput(
      deps,
      thread,
      thread.orchestratorId,
      { ...legacy, line: legacy.line as unknown as EventLogLine },
      new AliasTable(),
    ).prompt;
    expect(legacyPrompt.split("New event:")[1]).not.toContain("[trust=");
    expect(legacyPrompt).toContain(WORKER_FAILED);
  } finally {
    await s.engine.close();
  }
});

it("keeps a displayed relay event ineligible to answer a decision", async () => {
  const s = setup();
  try {
    const { thread, call } = await openThread(s);
    const { log, board, assignments } = s.engine;
    const relay = log.get(thread.openEventId);
    if (relay === undefined) throw new Error("Missing relay fixture");
    const result = await ok(s, call, "decision_request", {
      question: "Use the fixture title?",
      options: [
        { label: "Use it", consequence: "Records this choice." },
        { label: "Wait", consequence: "Keeps the current title." },
      ],
      recommended: 0,
    });
    const card = board.getDecision(String(result.decisionId));
    if (card === undefined) throw new Error("Missing decision fixture");

    expect(
      orchestratorInput(
        { log, board, assignments },
        thread,
        thread.orchestratorId,
        relay,
        new AliasTable(),
      ).prompt,
    ).toMatch(/\[trust=relay\] thread\.open/);
    expect(
      checkDecisionAnswer(decisionRecord(card), { chosen: 0, trust: relay.line.trust }),
    ).toMatchObject({ ok: false, rule: "P1", code: "forbidden" });
    expect(board.getDecision(card.id)?.status).toBe("open");
    expect(s.engine.answerDecision(card.id, s.ownerId, 0).trust).toBe("principal");
  } finally {
    await s.engine.close();
  }
});
