import * as policy from "@cow-harness/policy";
import { AliasTable, MemoryWriteInput } from "@cow-harness/protocol";
import { eq } from "drizzle-orm";
import { afterEach, expect, it, vi } from "vitest";
import { MIGRATIONS, migrate } from "../src/db/migrations.js";
import { memory, project } from "../src/db/schema.js";
import { aliasDecisionMemoryResult } from "../src/decision-memory.js";
import {
  coordinatorCall,
  fails,
  linkMergeFixture,
  ok,
  openThread,
  scriptedModel,
  setup,
} from "./helpers.js";

const engines: ReturnType<typeof setup>["engine"][] = [];
const wait = { label: "Wait", consequence: "Stop." };
const defaults = {
  question: "Proceed with this plan?",
  options: [{ label: "Proceed", consequence: "Continue." }, wait],
  recommended: 0,
};

function fixture(options?: Parameters<typeof setup>[0]) {
  const f = setup(options);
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

it("uses the v23 index for the actual scoped decision-memory evidence lookup on existing data", async () => {
  const f = fixture();
  const { call } = await openThread(f);
  const id = await createCard(f, call);
  f.engine.answerDecision(id, f.ownerId, 0);
  const page = f.engine.board.readMemory(f.projectId, "decisions");
  if (page === undefined) throw new Error("Fixture decision page missing.");
  const sqlite = f.engine.database.sqlite;
  sqlite.exec("DROP INDEX event_decision_memory_evidence; PRAGMA user_version = 22");
  const read = () => ok(f, call, "memory_read", { subject: "decisions" });
  const before = await read();
  migrate(sqlite);
  expect(sqlite.pragma("user_version", { simple: true })).toBe(MIGRATIONS.length);
  // Simulate a preexisting index with a v22 schema marker as well as a normal reopen.
  sqlite.pragma("user_version = 22");
  migrate(sqlite);
  migrate(sqlite);
  expect(sqlite.pragma("user_version", { simple: true })).toBe(MIGRATIONS.length);

  const prepare = vi.spyOn(sqlite, "prepare");
  let query: string | undefined;
  try {
    expect(await read()).toEqual(before);
    query = prepare.mock.calls.map(([sql]) => sql).find((sql) => sql.includes("'$.memoryId'"));
  } finally {
    prepare.mockRestore();
  }
  if (query === undefined)
    throw new Error("The decision-memory evidence statement was not prepared.");
  const plan = sqlite
    .prepare(`EXPLAIN QUERY PLAN ${query}`)
    .all(f.projectId, "memory.updated", page.id, 128) as { detail: string }[];
  const detail = plan.map(({ detail }) => detail).join(" ");
  expect(detail).toContain(
    "USING INDEX event_decision_memory_evidence (project_id=? AND type=? AND <expr>=?)",
  );
  expect(detail).not.toContain("TEMP B-TREE");
});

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
    question: "Line one? Confirm <SECRET>",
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

it("aliases embedded IDs only on the live model surface", async () => {
  const quiet = scriptedModel([]).model;
  const model = scriptedModel([
    { text: "Opened." },
    { text: "Answer recorded." },
    { calls: [{ name: "memory_read", input: { subject: "decisions" } }] },
    (prompt) => {
      type Result = {
        content: Array<{ toolName?: string; output?: { value?: { data?: { content: string } } } }>;
      };
      const messages = JSON.parse(prompt) as Result[];
      const memory = messages
        .flatMap(({ content }) => content)
        .find((item) => item.toolName === "memory_read" && item.output !== undefined);
      const row = JSON.parse(memory?.output?.value?.data?.content ?? "{}");
      return { calls: [{ name: "decision_diff_comments", input: { decisionId: row.decisionId } }] };
    },
    { text: "Read." },
  ]);
  const f = fixture({
    models: { coordinator: { model: quiet }, orchestrator: { model: model.model } },
  });
  const { call, thread } = await openThread(f);
  linkMergeFixture(f, thread.id, "acme/app", 5, "a".repeat(40));
  const { decisionId } = await ok(f, call, "decision_request", {
    question: "Merge the reviewed fixture?",
    options: [{ label: "Merge", consequence: "Merge this revision.", executes: true }, wait],
    recommended: 1,
    action: {
      type: "pr.merge",
      repo: "acme/app",
      pr: 5,
      headSha: "a".repeat(40),
      method: "squash",
    },
  });
  const id = String(decisionId);
  const answer = f.engine.answerDecision(id, f.ownerId, 1);
  await f.engine.idle();
  const before = f.engine.board.readMemory(f.projectId, "decisions")?.content;
  expect(before).toContain(id);
  f.engine.postThreadMessage(thread.id, f.ownerId, "Read the decision ledger.");
  await f.engine.idle();
  const last = model.prompts.at(-1) ?? "";
  expect(last).toContain("memory_read");
  for (const raw of [id, thread.id, f.ownerId, answer.replyTo, answer.id]) {
    if (raw !== undefined && raw !== null) expect(last).not.toContain(raw);
  }
  expect(last).toMatch(/decisionId[^\n]+d_[1-9]/u);
  expect(last).toMatch(/requestEventId[^\n]+m_[1-9]/u);
  const called = f.engine.log.list({ projectId: f.projectId, types: ["tool.call", "tool.result"] });
  expect(
    called.map(({ line }) => line.payload).filter(({ tool }) => tool === "decision_diff_comments"),
  ).toMatchObject([
    { input: { decisionId: id } },
    { result: { ok: true, data: { comments: [] } } },
  ]);
  expect(f.engine.board.readMemory(f.projectId, "decisions")?.content).toBe(before);
});

it.each(["non_system", "unknown"] as const)(
  "flags a %s prefix but recognizes only its witnessed automatic suffix",
  async (source) => {
    const f = fixture();
    const { chat, call, thread } = await openThread(f);
    const id = await createCard(f, call);
    const answer = f.engine.answerDecision(id, f.ownerId, 0);
    const genuine = f.engine.board.readMemory(f.projectId, "decisions")?.content;
    if (genuine === undefined) throw new Error("Fixture decision row missing.");
    // Deliberately copy the exact same syntactically valid row and add
    // malformed text. Neither shape nor the page's last system writer proves
    // the provenance of an earlier line.
    const prefix = `${genuine}\nlegacy prose, not JSON`;
    const subject = "decisions-2";
    const memoryId = f.engine.ids.next("mem");
    const actor =
      source === "non_system"
        ? coordinatorCall(f, chat.id).agent
        : { kind: "system" as const, id: f.engine.system.id };
    f.engine.database.db
      .insert(memory)
      .values({
        id: memoryId,
        projectId: f.projectId,
        subject,
        content: prefix,
        updatedBy: actor.id,
        updatedAt: f.clock.iso(),
      })
      .run();
    if (source === "non_system") {
      f.engine.log.append({
        projectId: f.projectId,
        threadId: null,
        type: "memory.updated",
        actor,
        trust: "relay",
        payload: { memoryId, subject, previousLength: 0, newLength: prefix.length },
      });
    }
    const combined = `${prefix}\n${genuine}`;
    if (source === "unknown") {
      // A system last-writer without an event naming that page is not proof.
      expect(await ok(f, call, "memory_read", { subject })).toMatchObject({
        decisionMemoryProvenance: { source: "unknown" },
      });
    }
    f.engine.board.writeMemory(f.projectId, subject, combined, {
      actor: { kind: "system", id: f.engine.system.id },
      trust: "relay",
      threadId: thread.id,
      causedBy: answer.id,
    });
    const provenance = {
      source: "mixed",
      nonAutomaticLines: [
        { line: 1, source },
        { line: 2, source },
      ],
    };
    const data = await ok(f, call, "memory_read", { subject });
    expect(data).toEqual({ subject, content: combined, decisionMemoryProvenance: provenance });
    const list = vi.spyOn(f.engine.log, "list");
    const readPage = vi.spyOn(f.engine.board, "readMemory");
    try {
      expect(await ok(f, call, "memory_read", {})).toEqual({ subjects: ["decisions", subject] });
      expect(readPage).not.toHaveBeenCalled();
      expect(list.mock.calls.some(([query]) => query?.memoryId !== undefined)).toBe(false);
    } finally {
      readPage.mockRestore();
      list.mockRestore();
    }
    const result = aliasDecisionMemoryResult(
      f.engine.board,
      f.engine.log,
      f.projectId,
      { ok: true, data },
      new AliasTable(),
    ) as { data: { content: string } };
    const [copied, malformed, automatic] = result.data.content.split("\n");
    expect(copied).toBe(genuine);
    expect(malformed).toBe("legacy prose, not JSON");
    expect(JSON.parse(automatic ?? "{}")).toMatchObject({ decisionId: "d_1", threadId: "t_1" });
    expect(f.engine.board.readMemory(f.projectId, subject)?.content).toBe(combined);
  },
);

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
  expect(row.question).toMatch(/^Status <SECRET> (?:🧭)+$/u);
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

it("normalizes newlines and tabs before serializing and keeps URL fields separate", async () => {
  const f = fixture();
  const { call } = await openThread(f);
  const syntheticIdentifier = "A1b2C3d4E5f6G7h8I9j0Kz";
  const id = await createCard(
    f,
    call,
    `Confirm:\n${syntheticIdentifier}\t Visit https://example.test`,
    "`@ops`",
  );
  f.engine.answerDecision(id, f.ownerId, 0);
  const { content } = await ok(f, call, "memory_read", { subject: "decisions" });
  expect(JSON.parse(String(content))).toMatchObject({
    decisionId: id,
    question: `Confirm: ${syntheticIdentifier}  Visit https://example.test`,
    label: "`@ops`",
  });
  expect(f.engine.log.list({ types: ["decision.memory_skipped"] })).toHaveLength(0);
});

it("withholds an individually unsafe normalized field without saving its value", async () => {
  const f = fixture();
  const { call } = await openThread(f);
  const syntheticValue = "demoFixture12345";
  const id = await createCard(f, call, `token\u0000= ${syntheticValue}`, "Safe label");
  f.engine.answerDecision(id, f.ownerId, 0);
  const { content } = await ok(f, call, "memory_read", { subject: "decisions" });
  expect(JSON.parse(String(content))).toMatchObject({
    decisionId: id,
    question: "[withheld]",
    label: "Safe label",
    withheld: ["question"],
  });
  expect(String(content)).not.toContain(syntheticValue);
});

it("commits the answer with one content-free warning when even a new page fails policy", async () => {
  const f = fixture();
  const { call } = await openThread(f);
  const first = await createCard(f, call);
  f.engine.answerDecision(first, f.ownerId, 0);
  const original = f.engine.board.readMemory(f.projectId, "decisions")?.content;
  const second = await createCard(
    f,
    call,
    "Never repeat this question.",
    "Never repeat this label.",
  );
  const actual = policy.checkSecrets;
  const deny = actual(["AKIA", "ABCDEFGHIJKLMNOP"].join(""));
  const spy = vi
    .spyOn(policy, "checkSecrets")
    .mockImplementation((text) =>
      text.startsWith("{") && text.includes(second) ? deny : actual(text),
    );
  try {
    const answer = f.engine.answerDecision(second, f.ownerId, 0, "memory-skip");
    expect(f.engine.answerDecision(second, f.ownerId, 0, "memory-skip")).toEqual(answer);
    expect(f.engine.board.getDecision(second)?.status).toBe("answered");
    expect(f.engine.board.readMemory(f.projectId, "decisions")?.content).toBe(original);
    expect(f.engine.board.readMemory(f.projectId, "decisions-2")).toBeUndefined();
    const warnings = f.engine.log.list({ types: ["decision.memory_skipped"] });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.line.causedBy).toBe(answer.id);
    expect(warnings[0]?.line.payload).toEqual({ decisionId: second, reason: "memory_policy" });
  } finally {
    spy.mockRestore();
  }
});

it("rejects agent writes to reserved topics, permits reads and leaves old agent pages intact", async () => {
  const f = fixture();
  const { chat, call } = await openThread(f);
  const coordinator = coordinatorCall(f, chat.id);
  f.engine.database.db
    .insert(memory)
    .values({
      id: f.engine.ids.next("mem"),
      projectId: f.projectId,
      subject: "decisions",
      content: "Legacy authored content.",
      updatedBy: coordinator.agent.id,
      updatedAt: f.clock.iso(),
    })
    .run();
  for (const actor of [coordinator, call]) {
    for (const subject of ["decisions", "decisions-2"]) {
      expect((await fails(f, actor, "memory_write", { subject, content: "Rejected." })).code).toBe(
        "reserved_subject",
      );
    }
    expect(await ok(f, actor, "memory_read", { subject: "decisions" })).toEqual({
      subject: "decisions",
      content: "Legacy authored content.",
      decisionMemoryProvenance: { source: "non_system" },
    });
  }
  expect(await ok(f, call, "memory_read", {})).toEqual({ subjects: ["decisions"] });
  const id = await createCard(f, call);
  f.engine.answerDecision(id, f.ownerId, 0);
  expect(f.engine.board.readMemory(f.projectId, "decisions")?.updatedBy).toBe(coordinator.agent.id);
  expect(f.engine.board.readMemory(f.projectId, "decisions")?.content).toBe(
    "Legacy authored content.",
  );
  expect(
    JSON.parse(f.engine.board.readMemory(f.projectId, "decisions-2")?.content ?? "{}"),
  ).toMatchObject({ decisionId: id });
  expect(
    f.engine.log
      .list({ types: ["tool.result"] })
      .filter(({ line }) => JSON.stringify(line.payload).includes("reserved_subject")),
  ).toHaveLength(4);
});

function settings(f: ReturnType<typeof fixture>, values: Record<string, unknown>) {
  f.engine.database.db
    .update(project)
    .set({ settings: { repo: "acme/app", ...values } })
    .where(eq(project.id, f.projectId))
    .run();
}

it("withholds configured and detected names or mentions without polluting memory audit events", async () => {
  const known = "Marmalade Quill";
  const detected = "Zeffra Moonglass";
  const mention = "@fixture-only";
  const f = fixture({
    decisionMemoryNameDetector: (text) => {
      const start = text.indexOf(detected);
      return start < 0 ? [] : [{ start, end: start + detected.length }];
    },
  });
  settings(f, {
    boundary: {
      personNames: [known],
      internalNames: ["Internal Ledger"],
      enabled: {
        board_ref: true,
        internal_name: true,
        schedule: true,
      },
    },
  });
  const { call } = await openThread(f);
  const one = await createCard(f, call, `${known} approves?`, `Notify ${mention}`);
  const two = await createCard(f, call, `Ask ${detected}?`, "Proceed");
  const three = await createCard(
    f,
    call,
    "Check APP-12 and the Internal Ledger tomorrow?",
    "Proceed",
  );
  for (const id of [one, two, three]) f.engine.answerDecision(id, f.ownerId, 0);
  const { content } = await ok(f, call, "memory_read", { subject: "decisions" });
  expect(
    String(content)
      .split("\n")
      .map((line) => JSON.parse(line)),
  ).toMatchObject([
    {
      decisionId: one,
      question: "[withheld]",
      label: "[withheld]",
      withheld: ["question", "label"],
    },
    { decisionId: two, question: "[withheld]", label: "Proceed", withheld: ["question"] },
    {
      decisionId: three,
      question: "Check APP-12 and the Internal Ledger tomorrow?",
      label: "Proceed",
    },
  ]);
  const scope = [...f.engine.log.list({ types: ["memory.updated", "decision.memory_skipped"] })];
  for (const privateText of [known, detected, mention]) {
    expect(String(content)).not.toContain(privateText);
    expect(JSON.stringify(scope)).not.toContain(privateText);
  }
});

it("honors explicit boundary switches but defaults to checking both if the settings are invalid", async () => {
  const name = "Velluma Fable";
  const mention = "@fixture-only";
  const f = fixture();
  f.engine.addPerson({ handle: "privacy-fixture", displayName: name });
  settings(f, { boundary: { enabled: { person_name: false, mention: false } } });
  const { call } = await openThread(f);
  const first = await createCard(f, call, `Ask ${name}?`, mention);
  f.engine.answerDecision(first, f.ownerId, 0);
  const second = await createCard(f, call, `Ask ${name}?`, mention);
  settings(f, { boundary: { enabled: { person_name: "invalid" } } });
  f.engine.answerDecision(second, f.ownerId, 0);
  const { content } = await ok(f, call, "memory_read", { subject: "decisions" });
  expect(
    String(content)
      .split("\n")
      .map((line) => JSON.parse(line)),
  ).toMatchObject([
    { decisionId: first, question: `Ask ${name}?`, label: mention },
    {
      decisionId: second,
      question: "[withheld]",
      label: "[withheld]",
      withheld: ["question", "label"],
    },
  ]);
});

it("honors a project boundary snippet exception without permitting other occurrences of a registered name", async () => {
  const name = "Fidella Sprig";
  const f = fixture();
  f.engine.addPerson({ handle: "snippet-fixture", displayName: name });
  const exception = `Approve ${name} fixture?`;
  settings(f, { boundary: { allowedSnippets: [exception] } });
  const { call } = await openThread(f);
  const permitted = await createCard(f, call, exception);
  const withheld = await createCard(f, call, `Send to ${name}?`);
  f.engine.answerDecision(permitted, f.ownerId, 0);
  f.engine.answerDecision(withheld, f.ownerId, 0);
  const { content } = await ok(f, call, "memory_read", { subject: "decisions" });
  expect(
    String(content)
      .split("\n")
      .map((line) => JSON.parse(line)),
  ).toMatchObject([
    { decisionId: permitted, question: exception },
    { decisionId: withheld, question: "[withheld]", withheld: ["question"] },
  ]);
});

it("through memory_read preserves JSONL and field values whose colons resemble headers", async () => {
  const f = fixture();
  const { call } = await openThread(f);
  const first = await createCard(f, call, "Preserve the word cookie:", "No changes:");
  const second = await createCard(f, call, "Follow-up:", "Keep the word cookie:");
  f.engine.answerDecision(first, f.ownerId, 0);
  f.engine.answerDecision(second, f.ownerId, 0);
  const { content } = await ok(f, call, "memory_read", { subject: "decisions" });
  expect(
    String(content)
      .split("\n")
      .map((line) => JSON.parse(line)),
  ).toMatchObject([
    { decisionId: first, question: "Preserve the word cookie:", label: "No changes:" },
    { decisionId: second, question: "Follow-up:", label: "Keep the word cookie:" },
  ]);
  expect(String(content)).toContain("\\u003a");
});
