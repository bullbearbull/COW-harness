import { MemoryWriteInput } from "@cow-harness/protocol";
import { afterEach, expect, it } from "vitest";
import { ok, openThread, setup } from "./helpers.js";

const engines: ReturnType<typeof setup>["engine"][] = [];
const wait = { label: "Wait", consequence: "Stop." };
const defaults = {
  question: "Proceed with this plan?",
  options: [{ label: "Proceed", consequence: "Continue." }, wait],
  recommended: 0,
};

function fixture() {
  const f = setup();
  engines.push(f.engine);
  return f;
}

afterEach(async () => {
  for (const engine of engines.splice(0)) await engine.close();
});

async function createCard(
  f: ReturnType<typeof setup>,
  call: Awaited<ReturnType<typeof openThread>>["call"],
  question = defaults.question,
  label = "Proceed",
) {
  const result = await ok(f, call, "decision_request", {
    ...defaults,
    question,
    options: [{ label, consequence: "Continue." }, wait],
  });
  return String(result.decisionId);
}

it("stores literal masked text once and makes the system-audited decision readable in another thread", async () => {
  const f = fixture();
  const source = await openThread(f);
  const secret = ["AKIA", "ABCDEFGHIJKLMNOP"].join("");
  const id = await createCard(f, source.call, `Line one?\nConfirm ${secret}`, `Use ${secret}`);
  const event = f.engine.answerDecision(id, f.ownerId, 0, "answer-ledger");
  expect(f.engine.answerDecision(id, f.ownerId, 0, "answer-ledger")).toEqual(event);
  expect(() => f.engine.answerDecision(id, f.ownerId, 0)).toThrow();
  const audience = await openThread(f, "Open another task.");
  expect(audience.thread.id).not.toBe(source.thread.id);
  expect(await ok(f, audience.call, "memory_read", {})).toEqual({ subjects: ["decisions"] });
  const { content } = await ok(f, audience.call, "memory_read", { subject: "decisions" });
  expect(String(content).split("\n")).toHaveLength(1);
  expect(String(content)).not.toContain(secret);
  expect(JSON.parse(String(content))).toEqual({
    answeredAt: "2026-12-04T06:00:00.000Z",
    decisionId: id,
    threadId: source.thread.id,
    personId: f.ownerId,
    chosen: 0,
    requestEventId: event.replyTo,
    answerEventId: event.id,
    question: "Line one?\nConfirm <SECRET>",
    label: "Use <SECRET>",
  });
  expect(f.engine.log.list({ types: ["memory.updated"] }).map(({ line }) => line)).toMatchObject([
    {
      actor: { kind: "system", id: f.engine.system.id },
      causedBy: event.id,
      payload: { subject: "decisions" },
    },
  ]);
});

it("moves to the next subject only when the joined UTF-8 document reaches the existing limit", async () => {
  const f = fixture();
  const { call } = await openThread(f);
  const first = await createCard(f, call, "한".repeat(5300));
  f.engine.answerDecision(first, f.ownerId, 0);
  const original = f.engine.board.readMemory(f.projectId, "decisions")?.content;
  expect(MemoryWriteInput.safeParse({ subject: "decisions", content: original }).success).toBe(
    true,
  );
  const second = await createCard(f, call, "두".repeat(100));
  f.engine.answerDecision(second, f.ownerId, 0);
  const third = await createCard(f, call);
  f.engine.answerDecision(third, f.ownerId, 0);
  expect(await ok(f, call, "memory_read", {})).toEqual({ subjects: ["decisions", "decisions-2"] });
  expect(f.engine.board.readMemory(f.projectId, "decisions")?.content).toBe(original);
  const { content } = await ok(f, call, "memory_read", { subject: "decisions-2" });
  expect(
    String(content)
      .split("\n")
      .map((line) => JSON.parse(line)),
  ).toMatchObject([
    { decisionId: second, question: "두".repeat(100) },
    { decisionId: third, question: defaults.question },
  ]);
});

it("keeps references and choice when one oversized masked row must be shortened without splitting Unicode", async () => {
  const f = fixture();
  const { call } = await openThread(f);
  const synthetic = ["AKIA", "ABCDEFGHIJKLMNOP"].join("");
  const q = `Status ${synthetic}\n${"🧭".repeat(6000)}`;
  const l = "📚".repeat(6000);
  const id = await createCard(f, call, q, l);
  const answer = f.engine.answerDecision(id, f.ownerId, 0);
  expect(f.engine.board.getDecision(id)?.status).toBe("answered");
  const content = f.engine.board.readMemory(f.projectId, "decisions")?.content;
  expect(typeof content).toBe("string");
  expect(MemoryWriteInput.safeParse({ subject: "decisions", content }).success).toBe(true);
  const row = JSON.parse(String(content));
  expect(row).toMatchObject({
    decisionId: id,
    chosen: 0,
    answeredAt: "2026-12-04T06:00:00.000Z",
    requestEventId: answer.replyTo,
    answerEventId: answer.id,
    truncated: true,
  });
  expect(row.question).toMatch(/^Status <SECRET>\n(?:🧭)+$/u);
  expect(row.label).toMatch(/^(?:📚)+$/u);
  expect(JSON.stringify(f.engine.board.getDecision(id)?.request)).toContain(q.slice(-100));
  expect(Buffer.byteLength(String(content))).toBeLessThanOrEqual(16 * 1024);
});

it("excludes withdrawn, relay-answered and preserved-ref cards", async () => {
  const f = fixture();
  const { thread, call } = await openThread(f);
  const withdrawn = await createCard(f, call);
  f.engine.board.withdrawDecision(withdrawn);
  expect(() => f.engine.answerDecision(withdrawn, f.ownerId, 0)).toThrow();
  const nonPrincipal = await createCard(f, call);
  expect(f.engine.board.answerDecision(nonPrincipal, 0, call.agent.id, "relay")).toBeDefined();
  expect(() => f.engine.answerDecision(nonPrincipal, f.ownerId, 0)).toThrow();
  const discard = f.engine.board.createDecision({
    id: "fixture-preserved-decision",
    issueId: null,
    threadId: thread.id,
    requestEventId: thread.openEventId,
    request: {
      ...defaults,
      options: [{ label: "Discard", executes: true, consequence: "Discard preserved work." }, wait],
      action: {
        type: "preserved_ref.discard",
        repo: "acme/app",
        issueId: "fixture-issue",
        ref: "refs/cow/fixture",
        sha: "a".repeat(40),
      },
    },
  });
  expect(() => f.engine.answerDecision(discard.id, f.ownerId, 0)).toThrow(
    /preserved work controls/,
  );
  expect(f.engine.board.answerDecision(discard.id, 0, f.ownerId, "principal")).toBeDefined();
  expect(f.engine.board.listMemorySubjects(f.projectId)).toEqual([]);
  expect(f.engine.log.list({ types: ["memory.updated"] })).toHaveLength(0);
});
