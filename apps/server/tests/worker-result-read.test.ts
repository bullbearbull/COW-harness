import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChangeMeta } from "../src/board.js";
import { agentSession } from "../src/db/schema.js";
import { coordinatorCall, fails, ok, openThread, setup } from "./helpers.js";

const engines: ReturnType<typeof setup>["engine"][] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const engine of engines.splice(0)) await engine.close();
});

async function fixture() {
  const s = setup();
  engines.push(s.engine);
  const { board } = s.engine;
  const { call, chat, thread } = await openThread(s);
  const origin: ChangeMeta = { actor: call.agent, threadId: thread.id, trust: "relay" };
  const person: ChangeMeta = {
    actor: { kind: "human", id: s.ownerId },
    threadId: thread.id,
    trust: "principal",
  };
  const worker = {
    actor: { kind: "worker", id: s.workerId },
    threadId: thread.id,
    projectId: s.projectId,
    trust: "relay",
  } as const;
  const issue = board.createIssue(
    { projectId: s.projectId, threadId: thread.id, title: "Keep the results scoped" },
    origin,
  );
  const start = (issueId = issue.id, meta = origin) =>
    board.createSession(
      {
        issueId,
        workerId: s.workerId,
        roleId: "worker",
        model: "test-model",
        effort: "low",
        trigger: "worker_call",
        directiveCommentId: null,
        state: "active",
        writes: false,
        branch: null,
      },
      meta,
    );
  const filter = (sessionId: string, issueId = issue.id) => ({
    filter: { kind: "issue", issue: issueId, sessionId },
  });
  return { s, board, origin, person, worker, issue, call, chat, start, filter };
}

describe("restricted Worker result reads through board_query", () => {
  it("returns only a bounded redacted external completion summary; ordinary issue views do not change", async () => {
    const { s, board, worker, issue, call, start, filter } = await fixture();
    const session = start();
    const secret = "fixture-mcp-credential-for-redaction-cow134";
    vi.stubEnv("COW_MCP_READ_TOKEN", secret);
    board.addActivity(
      {
        sessionId: session.id,
        authorId: s.workerId,
        type: "thought",
        body: "private chain of thought fixture",
      },
      worker,
      "flat",
    );
    board.addActivity(
      {
        sessionId: session.id,
        authorId: s.workerId,
        type: "action",
        action: "run_command",
        parameter: "private command fixture",
        result: "private command output fixture",
      },
      worker,
      "flat",
    );
    board.addActivity(
      {
        sessionId: session.id,
        authorId: s.workerId,
        type: "response",
        body: {
          status: "done",
          summary: `Worker fixture ${secret} ${"한".repeat(1300)}`,
          checks: [{ command: "never return this command", exitCode: 0 }],
          risks: ["never return this risk detail"],
        },
      },
      { ...worker, trust: "external" },
      "flat",
    );
    board.setSessionState(session.id, "complete", worker);

    const result = await ok(s, call, "board_query", filter(session.id, board.issueKey(issue)));
    expect(result).toEqual({
      status: "complete",
      summary: expect.stringMatching(/^Worker fixture <SECRET> 한+/u),
      questions: [],
      trust: "external",
    });
    const summary = String(result.summary);
    expect(Buffer.byteLength(summary)).toBeLessThanOrEqual(2048);
    expect(summary).not.toContain(secret);
    expect(summary).not.toContain("\uFFFD");
    expect(
      await ok(s, call, "board_query", { filter: { kind: "issue", issue: issue.id } }),
    ).toMatchObject({ issue: { id: issue.id, sessions: [] } });
  });

  it("preserves structured questions where available and treats legacy elicitation as one external question", async () => {
    const { s, board, worker, call, start, filter } = await fixture();
    const session = start();
    board.addActivity(
      {
        sessionId: session.id,
        authorId: s.workerId,
        type: "elicitation",
        body: "Legacy multiline fixture\nKeep this line intact",
      },
      worker,
      "flat",
    );
    board.setSessionState(session.id, "awaitingInput", worker);
    expect(await ok(s, call, "board_query", filter(session.id))).toEqual({
      status: "awaitingInput",
      summary: null,
      questions: ["Legacy multiline fixture\nKeep this line intact"],
      trust: "external",
    });

    s.engine.database.db
      .update(agentSession)
      .set({
        result: {
          status: "needs_input",
          summary: "Structured\nsummary",
          questions: [
            "Question one\ncontinues",
            ...Array.from({ length: 8 }, () => "가".repeat(1000)),
          ],
          checks: ["private command output fixture"],
        },
      })
      .where(eq(agentSession.id, session.id))
      .run();
    const structured = await ok(s, call, "board_query", filter(session.id));
    expect(structured).toEqual({
      status: "awaitingInput",
      summary: "Structured\nsummary",
      questions: expect.arrayContaining(["Question one\ncontinues"]),
      trust: "external",
    });
    const questions = structured.questions as string[];
    expect(questions).toHaveLength(5);
    expect(questions.every((question) => Buffer.byteLength(question) <= 1024)).toBe(true);

    board.addActivity(
      { sessionId: session.id, authorId: s.workerId, type: "error", body: "Worker failed safely" },
      worker,
      "flat",
    );
    board.setSessionState(session.id, "error", worker);
    expect(await ok(s, call, "board_query", filter(session.id))).toEqual({
      status: "error",
      summary: "Worker failed safely",
      questions: [],
      trust: "external",
    });
  });

  it("does not distinguish absent, denied, wrong-issue, owner-started, or foreign results", async () => {
    const { s, board, issue, person, origin, worker, call, chat, start, filter } = await fixture();
    const sibling = await openThread(s, "Handle the sibling issue");
    const foreignProject = s.engine.createProject({
      key: "OUT",
      name: "Outside",
      ownerId: s.ownerId,
    });
    const foreign = await openThread({ ...s, projectId: foreignProject.id });
    const foreignIssue = board.createIssue(
      { projectId: foreignProject.id, threadId: foreign.thread.id, title: "Outside" },
      { ...origin, actor: foreign.call.agent, threadId: foreign.thread.id },
    );
    const secondIssue = board.createIssue(
      { projectId: s.projectId, threadId: call.threadId, title: "Wrong issue" },
      origin,
    );
    const own = start();
    const ownerStarted = start(issue.id, person);
    const foreignStarted = start(foreignIssue.id, {
      ...origin,
      actor: foreign.call.agent,
      threadId: foreign.thread.id,
    });
    for (const session of [own, ownerStarted])
      board.setSessionState(session.id, "complete", worker);
    board.setSessionState(foreignStarted.id, "complete", {
      ...worker,
      projectId: foreignProject.id,
      threadId: foreign.thread.id,
    });
    const missing = await fails(s, call, "board_query", filter(`ses_${"0".repeat(26)}`));
    expect(missing.code).toBe("not_found");
    for (const [caller, input] of [
      [call, filter(own.id, secondIssue.id)],
      [call, filter(ownerStarted.id)],
      [call, filter(foreignStarted.id, foreignIssue.id)],
      [coordinatorCall(s, chat.id), filter(own.id)],
      [sibling.call, filter(own.id)],
      [foreign.call, filter(own.id, issue.id)],
    ] as const) {
      expect(await fails(s, caller, "board_query", input)).toEqual(missing);
    }
  });
});

it.each(["complete", "error"] as const)(
  "reads a recovered %s from the exact system actor while keeping masking and scope",
  async (status) => {
    const { s, board, issue, worker, call, start, filter } = await fixture();
    const session = start();
    const sibling = await openThread(s, "Other Orchestrator");
    const other = s.engine.createProject({ key: "OTH", name: "Other project", ownerId: s.ownerId });
    const wrong = board.createActor({
      kind: "system",
      handle: "other-system",
      displayName: "Other system",
    });
    const system = s.engine.system.id;
    const secret = "fixture-mcp-credential-recovery-read-cow134";
    vi.stubEnv("COW_MCP_READ_TOKEN", secret);
    const text = `Recovered fixture ${secret} ${"한".repeat(1200)}`;
    // Match the flat activity.created event written by WorkerFinalizer recovery.
    const append = (
      message: string,
      actorId = system,
      authorId = system,
      projectId = s.projectId,
      sessionId = session.id,
    ) =>
      s.engine.log.append({
        projectId,
        threadId: projectId === s.projectId ? sibling.thread.id : null,
        actor: { kind: "system", id: actorId },
        trust: "relay",
        type: "activity.created",
        payload: {
          id: s.engine.ids.next("acv"),
          sessionId,
          authorId,
          ...(status === "complete"
            ? { type: "response", body: { status: "done", summary: message, risks: ["not shown"] } }
            : { type: "error", body: message }),
        },
      });
    append(text);
    append("Wrong event actor", wrong.id);
    append("Wrong activity author", system, wrong.id);
    append("Wrong project", system, system, other.id);
    append("Wrong session", system, system, s.projectId, s.engine.ids.next("ses"));
    board.setSessionState(session.id, status, worker);
    const result = await ok(s, call, "board_query", filter(session.id, issue.id));
    expect(result).toEqual({
      status,
      summary: expect.stringMatching(/^Recovered fixture <SECRET> 한+$/u),
      questions: [],
      trust: "external",
    });
    expect(Buffer.byteLength(String(result.summary))).toBeLessThanOrEqual(2048);
    expect(await fails(s, sibling.call, "board_query", filter(session.id, issue.id))).toMatchObject(
      { code: "not_found" },
    );
  },
);

it("reads a nested startup recovery error after scoping the bounded query to its session", async () => {
  const { s, board, issue, worker, call, start, filter } = await fixture();
  const session = start();
  const otherSession = start();
  const system = s.engine.system.id;
  const secret = "fixture-mcp-token-for-nested-recovery";
  vi.stubEnv("COW_MCP_READ_TOKEN", secret);
  const meta = {
    actor: { kind: "system", id: system },
    threadId: issue.threadId,
    trust: "relay",
  } as const;
  const activity = board.addActivity(
    {
      sessionId: session.id,
      authorId: system,
      type: "error",
      body: `Interrupted ${secret} ${"한".repeat(1200)}`,
    },
    meta,
  );
  const invalid = (overrides: Record<string, unknown>, projectId = s.projectId) =>
    s.engine.log.append({
      ...meta,
      projectId,
      type: "activity.created",
      payload: {
        issueId: issue.id,
        activity: { ...activity, body: "Untrusted error" },
        ...overrides,
      },
    });
  invalid({ issueId: "outside-issue" });
  invalid({ sessionId: otherSession.id });
  invalid({ activity: { ...activity, authorId: s.workerId, body: "Wrong author" } });
  const foreign = s.engine.createProject({ ownerId: s.ownerId, key: "OTH", name: "Other" });
  invalid({}, foreign.id);
  s.engine.log.transaction(() => {
    for (let i = 0; i < 130; i++) {
      invalid({ activity: { ...activity, sessionId: otherSession.id } });
    }
  });
  board.setSessionState(session.id, "error", worker);
  const result = await ok(s, call, "board_query", filter(session.id, issue.id));
  expect(result).toEqual({
    status: "error",
    summary: expect.stringMatching(/^Interrupted <SECRET> 한+$/u),
    questions: [],
    trust: "external",
  });
  expect(Buffer.byteLength(String(result.summary))).toBeLessThanOrEqual(2048);
});
