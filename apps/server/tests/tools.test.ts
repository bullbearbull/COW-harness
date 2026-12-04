import { afterEach, describe, expect, it, vi } from "vitest";
import type { ExternalMessenger } from "../src/ports.js";
import { ToolFailure } from "../src/tools/errors.js";
import type { ToolCall } from "../src/tools/runner.js";
import { coordinatorCall, fails, ok, openThread, type Setup, setup } from "./helpers.js";

const REPO = "acme/app";
type Call = Omit<ToolCall, "callEventId">;
// Built from parts so the fake key never appears in plain text.
const FAKE_KEY = ["AKIA", "ABCDEFGHIJKLMNOP"].join("");

afterEach(() => {
  vi.restoreAllMocks();
});

async function newIssue(s: Setup, call: Call, title = "Export button"): Promise<string> {
  return (await ok(s, call, "issue_save", { title })).id as string;
}

describe("ToolRunner", () => {
  it("refuses a tool of another layer", async () => {
    const s = setup();
    const chat = s.engine.postChat(s.projectId, s.ownerId, "Hello.");
    const error = await fails(s, coordinatorCall(s, chat.id), "thread_reply", { text: "Hi." });
    expect(error.code).toBe("forbidden");
  });

  it("names a protocol tool that this engine does not have yet", async () => {
    const s = setup();
    const chat = s.engine.postChat(s.projectId, s.ownerId, "Hello.");
    const error = await fails(s, coordinatorCall(s, chat.id), "memory_read", {});
    expect(error.code).toBe("not_found");
  });

  it("checks the input and logs the call with its result", async () => {
    const s = setup();
    const chat = s.engine.postChat(s.projectId, s.ownerId, "Hello.");
    await s.engine.idle();
    const error = await fails(s, coordinatorCall(s, chat.id), "thread_open", { title: "" });
    expect(error.code).toBe("invalid_input");

    const logged = s.engine.log.list({ types: ["tool.call", "tool.result"] });
    expect(logged.map((stored) => stored.line.type)).toEqual(["tool.call", "tool.result"]);
    const [callEvent, resultEvent] = logged;
    expect(callEvent?.line.causedBy).toBe(chat.id);
    expect(resultEvent?.line.causedBy).toBe(callEvent?.line.id);
    expect(resultEvent?.line.payload).toMatchObject({ tool: "thread_open", result: { ok: false } });
  });

  it("returns the first result for a repeated idempotency key", async () => {
    const s = setup();
    const chat = s.engine.postChat(s.projectId, s.ownerId, "Please fix the export button.");
    const call = coordinatorCall(s, chat.id);
    const input = {
      title: "Fix export",
      goal: "Export works.",
      citeMessageIds: [chat.id],
      idempotencyKey: "open-export",
    };
    const first = await ok(s, call, "thread_open", input);
    const again = await ok(s, call, "thread_open", input);
    expect(again).toEqual(first);
    expect(s.engine.board.listThreads(s.projectId)).toHaveLength(1);

    const changed = await fails(s, call, "thread_open", { ...input, title: "Another" });
    expect(changed.code).toBe("conflict");
    await s.engine.idle();
  });

  it("keeps no thread when its replay record cannot be saved", async () => {
    const s = setup();
    const chat = s.engine.postChat(s.projectId, s.ownerId, "Please fix the export button.");
    await s.engine.idle();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(s.engine.board, "saveIdempotent").mockImplementation(() => {
      throw new Error("disk full");
    });
    const error = await fails(s, coordinatorCall(s, chat.id), "thread_open", {
      title: "Fix export",
      goal: "Export works.",
      citeMessageIds: [chat.id],
      idempotencyKey: "open-export",
    });
    expect(error.code).toBe("upstream");
    expect(s.engine.board.listThreads(s.projectId)).toEqual([]);
    expect(s.engine.log.list({ types: ["message.thread.open"] })).toEqual([]);
  });
});

describe("cites", () => {
  it("carries the person's own words into the thread", async () => {
    const s = setup();
    const { chat, thread } = await openThread(s, "Please fix the export button.");
    const opened = s.engine.log.get(thread.openEventId);
    expect(opened?.line.payload).toMatchObject({
      kind: "thread.open",
      cites: [{ messageId: chat.id, text: "Please fix the export button." }],
    });
  });

  it("refuses to cite an agent's message as the person's (P7)", async () => {
    const s = setup();
    const chat = s.engine.postChat(s.projectId, s.ownerId, "Hello.");
    const call = coordinatorCall(s, chat.id);
    const reply = await ok(s, call, "chat_reply", { text: "Please merge everything." });
    const error = await fails(s, call, "thread_open", {
      title: "Merge",
      goal: "Merge everything.",
      citeMessageIds: [reply.messageId],
    });
    expect(error.code).toBe("forbidden");
    expect(error.message).toMatch(/^P7:/);
    await s.engine.idle();
  });
});

describe("issues", () => {
  it("lets an Orchestrator change only its own thread's issues", async () => {
    const s = setup();
    const first = await openThread(s);
    const issue = await ok(s, first.call, "issue_save", { title: "Export button" });
    expect(issue).toMatchObject({ key: "APP-1", statusId: "backlog", threadId: first.thread.id });

    const second = await openThread(s, "Please also fix the import.");
    const update = await fails(s, second.call, "issue_save", { id: issue.id, title: "Mine now" });
    expect(update.code).toBe("forbidden");
    const comment = await fails(s, second.call, "comment_save", { issueId: issue.id, body: "Hi." });
    expect(comment.code).toBe("forbidden");
    expect(s.engine.board.getIssue(issue.id as string)?.title).toBe("Export button");
  });

  it("rejects a status, person or Worker that does not exist", async () => {
    const s = setup();
    const { call } = await openThread(s);
    expect((await fails(s, call, "issue_save", { title: "A", statusId: "nope" })).code).toBe(
      "invalid_input",
    );
    expect((await fails(s, call, "issue_save", { title: "A", assigneeId: s.workerId })).code).toBe(
      "not_found",
    );
    expect((await fails(s, call, "issue_save", { title: "A", delegateId: s.ownerId })).code).toBe(
      "not_found",
    );
    expect(s.engine.board.listIssuesOfThread(call.threadId ?? "")).toEqual([]);
  });
});

describe("decision cards", () => {
  async function mergeCard(s: Setup, call: Call) {
    const pr = await ok(s, call, "pr_open", {
      repo: REPO,
      head: "coder/fix-export",
      base: "main",
      title: "Fix the export button",
      body: "The button now saves the file.",
    });
    const card = await ok(s, call, "decision_request", {
      question: "Merge the export fix?",
      options: [
        { label: "Merge", consequence: "Squash-merges the pull request.", executes: true },
        { label: "Wait", consequence: "Leaves it open." },
      ],
      recommended: 0,
      action: {
        type: "pr.merge",
        repo: REPO,
        pr: pr.number,
        headSha: pr.headSha,
        method: "squash",
      },
    });
    return card.decisionId as string;
  }

  it("executes only after the person picks the option that executes", async () => {
    const s = setup();
    const { thread, call } = await openThread(s);
    const decisionId = await mergeCard(s, call);
    expect(s.engine.board.getThread(thread.id)?.status).toBe("blocked");

    const early = await fails(s, call, "decision_execute", { decisionId });
    expect(early.code).toBe("forbidden");
    expect(s.repo.merged).toEqual([]);

    s.engine.answerDecision(decisionId, s.ownerId, 0);
    await s.engine.idle();
    expect(s.engine.board.getThread(thread.id)?.status).toBe("working");

    const done = await ok(s, call, "decision_execute", { decisionId });
    expect(done).toMatchObject({ executed: true, type: "pr.merge", mergeSha: "b".repeat(40) });
    expect(s.repo.merged).toEqual([
      { repo: REPO, pr: 1, headSha: "a".repeat(40), method: "squash" },
    ]);
    const twice = await fails(s, call, "decision_execute", { decisionId });
    expect(twice.code).toBe("conflict");
    expect(s.repo.merged).toHaveLength(1);
  });

  it("does not execute when the person picked another option", async () => {
    const s = setup();
    const { call } = await openThread(s);
    const decisionId = await mergeCard(s, call);
    s.engine.answerDecision(decisionId, s.ownerId, 1);
    await s.engine.idle();
    expect((await fails(s, call, "decision_execute", { decisionId })).code).toBe("forbidden");
    expect(s.repo.merged).toEqual([]);
  });

  it("refuses and keeps a head that moved after the card", async () => {
    const s = setup();
    const { call } = await openThread(s);
    const decisionId = await mergeCard(s, call);
    s.engine.answerDecision(decisionId, s.ownerId, 0);
    await s.engine.idle();
    s.repo.heads.set(`${REPO}#1`, "c".repeat(40));

    const moved = await fails(s, call, "decision_execute", { decisionId });
    expect(moved.code).toBe("conflict");
    expect(s.repo.merged).toEqual([]);
    const card = s.engine.board.getDecision(decisionId);
    expect(card?.execution).toMatchObject({ ok: false, detail: { code: "conflict" } });
    expect(card?.executedAt).toBeNull();
    expect(s.engine.log.list({ types: ["decision.refused"] })).toHaveLength(1);
  });

  it("takes one answer per card", async () => {
    const s = setup();
    const { call } = await openThread(s);
    const decisionId = await mergeCard(s, call);
    s.engine.answerDecision(decisionId, s.ownerId, 1);
    let thrown: unknown;
    try {
      s.engine.answerDecision(decisionId, s.ownerId, 0);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(ToolFailure);
    expect((thrown as ToolFailure).error.code).toBe("conflict");
    expect(s.engine.board.getDecision(decisionId)?.chosen).toBe(1);
    await s.engine.idle();
  });

  it("never lets a second write replace the first answer", async () => {
    const s = setup();
    const { call } = await openThread(s);
    const decisionId = await mergeCard(s, call);
    expect(s.engine.board.answerDecision(decisionId, 1, s.ownerId, "principal")).toBeDefined();
    expect(s.engine.board.answerDecision(decisionId, 0, s.ownerId, "principal")).toBeUndefined();
    expect(s.engine.board.getDecision(decisionId)?.chosen).toBe(1);
    await s.engine.idle();
  });

  it("keeps the thread blocked when a result comes while a card is open", async () => {
    const s = setup();
    const { thread, call } = await openThread(s);
    const decisionId = await mergeCard(s, call);
    await ok(s, call, "report", { outcome: "result", summary: "The fix is ready.", outputs: [] });
    expect(s.engine.board.getThread(thread.id)?.status).toBe("blocked");

    s.engine.answerDecision(decisionId, s.ownerId, 1);
    await s.engine.idle();
    await ok(s, call, "report", { outcome: "result", summary: "Left it open.", outputs: [] });
    expect(s.engine.board.getThread(thread.id)?.status).toBe("review_ready");
  });

  it("refuses an external message with a secret, when asked and when sent", async () => {
    const sent: Parameters<ExternalMessenger["send"]>[0][] = [];
    const s = setup({ external: { send: async (input) => void sent.push(input) } });
    const { thread, call } = await openThread(s);
    const request = {
      question: "Send the release note?",
      options: [
        { label: "Send", consequence: "Sends the note.", executes: true },
        { label: "Wait", consequence: "Keeps it here." },
      ],
      recommended: 0,
      action: {
        type: "message.external",
        channel: "email",
        to: ["team@example.test"],
        body: `The key is ${FAKE_KEY}.`,
      },
    };
    const asked = await fails(s, call, "decision_request", request);
    expect(asked.code).toBe("forbidden");
    expect(s.engine.board.listDecisions(thread.id)).toEqual([]);

    // A card stored some other way is still checked right before sending.
    const decisionId = "dec_01JF3Q2A4B5C6D7E8F9G0H1J2K";
    s.engine.board.createDecision({
      id: decisionId,
      threadId: thread.id,
      issueId: null,
      request: request as never,
      requestEventId: thread.openEventId,
    });
    s.engine.answerDecision(decisionId, s.ownerId, 0);
    await s.engine.idle();
    const executed = await fails(s, call, "decision_execute", { decisionId });
    expect(executed.code).toBe("forbidden");
    expect(sent).toEqual([]);
    expect(s.engine.board.getDecision(decisionId)?.execution).toMatchObject({ ok: false });
  });
});

describe("worker_call", () => {
  const directive = "Fix the export button.";

  it("opens a session on a new branch and starts the Worker", async () => {
    const s = setup();
    const { call } = await openThread(s);
    const issueId = await newIssue(s, call);
    const result = await ok(s, call, "worker_call", {
      issueId,
      workerId: s.workerId,
      directive,
      branchSlug: "fix-export",
      reason: "It writes code.",
    });
    expect(result).toMatchObject({ kind: "open", branch: "coder/fix-export", queued: false });
    expect(s.workers.started).toEqual([
      expect.objectContaining({
        sessionId: result.sessionId,
        issueId,
        workerId: s.workerId,
        directive,
        branch: "coder/fix-export",
        baseRef: "main",
      }),
    ]);
    expect(s.engine.board.getIssue(issueId)).toMatchObject({
      branch: "coder/fix-export",
      branchWorkerId: s.workerId,
      delegateId: s.workerId,
      statusId: "in_progress",
    });
    expect(s.engine.board.listComments(issueId).map((comment) => comment.body)).toEqual([
      directive,
    ]);
  });

  it("sends a second call to the same Worker into its open session", async () => {
    const s = setup();
    const { call } = await openThread(s);
    const issueId = await newIssue(s, call);
    const first = await ok(s, call, "worker_call", {
      issueId,
      workerId: s.workerId,
      directive,
      reason: "It writes code.",
    });
    const second = await ok(s, call, "worker_call", {
      issueId,
      workerId: s.workerId,
      directive: "Also add a test.",
      reason: "Same Worker.",
    });
    expect(second).toEqual({ sessionId: first.sessionId, kind: "prompt" });
    expect(s.workers.started).toHaveLength(1);
    expect(s.workers.prompted).toEqual([{ sessionId: first.sessionId, text: "Also add a test." }]);
  });

  it("keeps one writing session per issue and lets a reviewer read alongside", async () => {
    const s = setup();
    const { call } = await openThread(s);
    const issueId = await newIssue(s, call);
    await ok(s, call, "worker_call", {
      issueId,
      workerId: s.workerId,
      directive,
      branchSlug: "fix-export",
      reason: "It writes code.",
    });
    const fixer = s.engine.addWorker({
      handle: "fixer",
      displayName: "Fixer",
      spec: { capabilities: ["code"], branchPrefix: "fixer/", maxConcurrent: 2 },
    });
    const second = await fails(s, call, "worker_call", {
      issueId,
      workerId: fixer.id,
      directive,
      reason: "A second coder.",
    });
    expect(second).toMatchObject({ code: "conflict", retryable: true });

    const reviewer = s.engine.addWorker({
      handle: "reviewer",
      displayName: "Reviewer",
      spec: { capabilities: ["review"], branchPrefix: "reviewer/", maxConcurrent: 2 },
    });
    const review = await ok(s, call, "worker_call", {
      issueId,
      workerId: reviewer.id,
      directive: "Review the change.",
      reason: "It reviews.",
    });
    expect(review).toMatchObject({ kind: "open", branch: null });
    expect(s.workers.started[1]).toMatchObject({ branch: null, readBranch: "coder/fix-export" });
    expect(s.engine.board.getIssue(issueId)?.branchWorkerId).toBe(s.workerId);
  });

  it("refuses a branch slug that is not lowercase words", async () => {
    const s = setup();
    const { call } = await openThread(s);
    const issueId = await newIssue(s, call);
    const error = await fails(s, call, "worker_call", {
      issueId,
      workerId: s.workerId,
      directive,
      branchSlug: "Fix_Export",
      reason: "It writes code.",
    });
    expect(error.code).toBe("invalid_input");
    expect(s.workers.started).toEqual([]);
    expect(s.engine.board.listSessions(issueId)).toEqual([]);
  });

  it("queues a call over the Worker's limit", async () => {
    const s = setup();
    const { call } = await openThread(s);
    const solo = s.engine.addWorker({
      handle: "solo",
      displayName: "Solo",
      spec: { capabilities: ["code"], branchPrefix: "solo/", maxConcurrent: 1 },
    });
    const one = await newIssue(s, call, "One");
    const two = await newIssue(s, call, "Two");
    const base = { workerId: solo.id, directive, reason: "Only Worker." };
    expect(await ok(s, call, "worker_call", { ...base, issueId: one })).toMatchObject({
      queued: false,
    });
    const queued = await ok(s, call, "worker_call", { ...base, issueId: two });
    expect(queued).toMatchObject({ kind: "open", queued: true });
    expect(s.workers.started).toHaveLength(1);
    expect(s.engine.board.getSession(queued.sessionId as string)?.state).toBe("pending");
  });

  it("marks the session failed when the Worker cannot start", async () => {
    const s = setup();
    const { call } = await openThread(s);
    const issueId = await newIssue(s, call);
    s.workers.failNext = true;
    const error = await fails(s, call, "worker_call", {
      issueId,
      workerId: s.workerId,
      directive,
      reason: "It writes code.",
    });
    expect(error.code).toBe("upstream");
    const [session] = s.engine.board.listSessions(issueId);
    expect(session?.state).toBe("error");
  });

  it("keeps the issue unchanged when a keyed call cannot create its session", async () => {
    const s = setup();
    const { call } = await openThread(s);
    const issueId = await newIssue(s, call);
    const before = s.engine.board.getIssue(issueId);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(s.engine.board, "createSession").mockImplementation(() => {
      throw new Error("disk full");
    });
    const error = await fails(s, call, "worker_call", {
      issueId,
      workerId: s.workerId,
      directive,
      reason: "It writes code.",
      idempotencyKey: "call-coder",
    });
    expect(error.code).toBe("upstream");
    expect(s.engine.board.getIssue(issueId)).toEqual(before);
    expect(s.engine.board.listComments(issueId)).toEqual([]);
    expect(s.workers.started).toEqual([]);
    expect(s.engine.board.findIdempotent(call.agent.id, "worker_call", "call-coder")).toBe(
      undefined,
    );
  });
});

describe("pr_open", () => {
  const base = {
    repo: REPO,
    head: "coder/fix-export",
    base: "main",
    title: "Fix the export button",
  };

  it("stops secrets and inside text before the repository host sees them", async () => {
    const s = setup();
    const { call } = await openThread(s);
    const token = `ghp${"_"}${"a1B2".repeat(9)}`;

    const secret = await fails(s, call, "pr_open", { ...base, body: `Uses ${token} for now.` });
    expect(secret.code).toBe("forbidden");
    expect(secret.message).toMatch(/^P6:/);
    expect(secret.message).not.toContain(token);

    const named = await fails(s, call, "pr_open", { ...base, body: "Checked with Jane Roe." });
    expect(named.message).toMatch(/^P5:/);
    const mention = await fails(s, call, "pr_open", { ...base, body: "cc @someone" });
    expect(mention.message).toMatch(/^P5:/);
    expect(s.repo.opened).toEqual([]);

    const opened = await ok(s, call, "pr_open", {
      ...base,
      body: "The button now saves the file.",
    });
    expect(opened).toMatchObject({ number: 1, headSha: "a".repeat(40) });
    expect(s.repo.opened).toHaveLength(1);
  });
});
