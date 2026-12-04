import { EventLogLine, type SessionState } from "@cow-harness/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApi } from "../src/api/app.js";
import { handlesIn } from "../src/board/mentions.js";
import type { ChangeMeta, NewIssue } from "../src/board.js";
import { WorkerPromptRejected } from "../src/ports.js";
import { ToolFailure } from "../src/tools/errors.js";
import { workerPrompt } from "../src/workers/context.js";
import { ok, openThread, setup, testRole } from "./helpers.js";

const engines: ReturnType<typeof setup>["engine"][] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const engine of engines.splice(0)) engine.close();
});

function fixture() {
  const s = setup();
  const { engine, ownerId, projectId, workerId } = s;
  engines.push(engine);
  const board = engine.board;
  const api = createApi(engine, { tokens: [{ token: "board-test", personId: ownerId }] });
  const request = (path: string, method = "GET", body?: unknown, key?: string) =>
    api.request(`/api${path}`, {
      method,
      headers: {
        Authorization: "Bearer board-test",
        "Content-Type": "application/json",
        ...(key === undefined ? {} : { "Idempotency-Key": key }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const meta: ChangeMeta = {
    actor: { kind: "human", id: ownerId },
    trust: "principal",
    threadId: null,
  };
  const issue = (input?: Partial<NewIssue>, changeMeta = meta) =>
    board.createIssue({ projectId, title: "Example issue", threadId: null, ...input }, changeMeta);
  const session = (issueId: string, state: SessionState) =>
    board.createSession(
      {
        issueId,
        workerId,
        roleId: "worker",
        model: "test-model",
        effort: null,
        trigger: "worker_call",
        directiveCommentId: null,
        writes: true,
        branch: null,
        state,
      },
      meta,
    );
  const activity = (sessionId: string) =>
    board.addActivity({
      sessionId,
      authorId: workerId,
      type: "thought",
      body: "Checking the task.",
    });
  const issues = `/projects/${projectId}/issues`;
  return { ...s, board, request, issues, meta, issue, session, activity };
}

async function json(response: Response | Promise<Response>, status = 200) {
  const received = await response;
  expect(received.status).toBe(status);
  return received.json();
}

function deferred() {
  let resolve = () => {};
  const promise = new Promise<void>((finish) => {
    resolve = finish;
  });
  return { promise, resolve };
}

function diagnostics(s: ReturnType<typeof fixture>) {
  return s.engine.log.list({ types: ["issue.mention_dispatched"] }).map(({ line }) => line.payload);
}

describe("board posts and Worker mentions", () => {
  it("extracts only handles in prose with ASCII case folding", () => {
    const prose = [
      "Use (@WoRkEr), @Jane.Doe, @별빛 and @K.",
      "email a@search and example+label@explore.test",
      "`inline @explore` and ``extended ` @search``",
      "```ts",
      "@explore",
      "`````",
      "- ~~~~ text",
      "  @search",
      "  ~~~~",
      "> ```",
      "> @search",
      "> ```",
      "",
      "    @hidden",
      "",
      "\\@escaped and one unmatched ` followed by @visible",
      "",
      "`",
    ].join("\n");
    expect([...handlesIn(prose)]).toEqual(["worker", "jane.doe", "별빛", "K", "visible"]);
  });

  it("starts one Worker per role in a person's new issue, provides only the issue directive, and records the owner inbox", async () => {
    const s = fixture();
    const search = s.engine.addWorker(testRole("search"));
    const other = s.engine.addPerson({ handle: "outsider", displayName: "Outside project" });
    const description = "@WoRkEr, @worker, @SEARCH and @Jane. `@demo-tester` a@explore @outsider";
    const response = await json(
      s.request(s.issues, "POST", { title: "Do the work", description }),
      201,
    );
    const { issue, mentionDispatches } = response;
    expect(issue).toMatchObject({ statusId: "in_progress", delegateId: null });
    expect(mentionDispatches).toMatchObject([
      { role: "worker", status: "started" },
      { role: "search", status: "started" },
    ]);
    expect(s.workers.started).toMatchObject([
      { workerId: s.workerId, directive: description },
      { workerId: search.id, directive: description },
    ]);
    const stored = s.board.getIssue(issue.id);
    const row = s.board.getSession(s.workers.started[0]?.sessionId ?? "");
    if (!stored || !row || !s.workers.started[0]) throw new Error("Missing Worker context");
    expect(row).toMatchObject({ trigger: "mention", directiveCommentId: null });
    const prompt = workerPrompt(
      s.board,
      row,
      stored,
      testRole("worker"),
      { workerCommands: [] },
      s.workers.started[0],
    );
    expect(prompt).toContain('<directive source="issue">');
    expect(prompt).not.toContain("<description>");
    expect(s.board.listActivities(row.id)).toMatchObject([{ type: "prompt", body: description }]);
    expect(s.board.listMentions(issue.id)).toMatchObject([
      { actorId: s.workerId, sessionId: row.id },
      { actorId: search.id, sessionId: s.workers.started[1]?.sessionId },
      { actorId: s.ownerId, sessionId: null },
    ]);
    expect(s.board.listInboxMentions(s.projectId, other.id)).toEqual([]);
    expect(s.board.listInboxMentions(s.projectId, s.ownerId)).toMatchObject([
      { issueId: issue.id },
    ]);
    expect(diagnostics(s)).toMatchObject(mentionDispatches);
  });

  it("reuses a delegate dispatch for the same role while preserving explicit assignment", async () => {
    const s = fixture();
    s.engine.addWorker(testRole("search"));
    const input = {
      title: "Both sources",
      description: "@Worker @WORKER @search",
      delegateId: s.workerId,
    };
    const result = await json(s.request(s.issues, "POST", input, "same-role"), 201);
    expect(result.issue.delegateId).toBe(s.workerId);
    expect(result.mentionDispatches).toMatchObject([
      { role: "worker", ...result.dispatch },
      { role: "search", status: "started" },
    ]);
    expect(await json(s.request(s.issues, "POST", input, "same-role"), 201)).toEqual(result);
    expect(s.workers.started).toHaveLength(2);
    expect(s.workers.prompted).toEqual([]);
  });

  it("dispatches a comment's original directive, then prompts the same open role without creating duplicates", async () => {
    const s = fixture();
    const issue = s.issue({ description: "Original issue body." });
    const path = `/issues/${issue.id}/comments`;
    const first = await json(
      s.request(path, "POST", { body: "Check the task @WoRkEr." }, "post-1"),
      201,
    );
    const sessionId = first.mentionDispatches[0].sessionId;
    expect(s.board.getSession(sessionId)).toMatchObject({
      trigger: "mention",
      directiveCommentId: first.comment.id,
    });
    expect(s.workers.started[0]).toMatchObject({ directive: first.comment.body });
    const follow = { body: "Now check the tests @worker @WORKER." };
    const second = await json(s.request(path, "POST", follow, "post-2"), 201);
    expect(second.mentionDispatches).toMatchObject([
      { role: "worker", sessionId, status: "prompted" },
    ]);
    expect(await json(s.request(path, "POST", follow, "post-2"), 201)).toEqual(second);
    expect(s.workers.started).toHaveLength(1);
    expect(s.workers.prompted).toEqual([{ sessionId, text: follow.body }]);
    expect(s.board.listComments(issue.id)).toHaveLength(2);
    expect(s.board.listMentions(issue.id)).toMatchObject([
      { commentId: first.comment.id, sessionId },
      { commentId: second.comment.id, sessionId },
    ]);
    const third = await json(s.request(path, "POST", follow), 201);
    expect(third.comment.id).not.toBe(second.comment.id);
    expect(s.workers.prompted).toHaveLength(2);
  });

  it("cannot resend while the same HTTP post is still awaiting its gateway, and rejects changed inputs", async () => {
    const s = fixture();
    const gate = deferred();
    const entered = deferred();
    const start = vi.spyOn(s.workers, "start").mockImplementationOnce(async () => {
      entered.resolve();
      await gate.promise;
    });
    const payload = { title: "A durable post", description: "Please work @worker." };
    const sending = Promise.resolve(s.request(s.issues, "POST", payload, "retry"));
    try {
      await Promise.race([
        entered.promise,
        sending.then(() => {
          throw new Error("never dispatched");
        }),
      ]);
      const racing = await json(s.request(s.issues, "POST", payload, "retry"), 201);
      expect(racing.mentionDispatches).toMatchObject([{ status: "unknown" }]);
      expect(racing.issue.statusId).toBe("backlog");
      const conflict = await json(
        s.request(s.issues, "POST", { ...payload, title: "Other content" }, "retry"),
        409,
      );
      expect(conflict).toMatchObject({ error: { code: "conflict" } });
      expect(s.board.listIssues(s.projectId)).toHaveLength(1);
      expect(start).toHaveBeenCalledOnce();
    } finally {
      gate.resolve();
      await sending;
    }
    const result = await json(sending, 201);
    expect(result).toMatchObject({
      issue: { statusId: "in_progress" },
      mentionDispatches: [{ status: "started" }],
    });
    expect(await json(s.request(s.issues, "POST", payload, "retry"), 201)).toEqual(result);
  });

  it("retains a non-executable receipt when completion persistence fails", async () => {
    const s = fixture();
    const issue = s.issue();
    const path = `/issues/${issue.id}/comments`;
    const body = { body: "Work @worker" };
    vi.spyOn(s.board, "completeIdempotent").mockImplementationOnce(() => {
      throw new Error("Fixture persistence failure");
    });
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const original = await json(s.request(path, "POST", body, "sticky"), 201);
    const replay = await json(s.request(path, "POST", body, "sticky"), 201);
    expect(original).toMatchObject({ mentionDispatches: [{ status: "started" }] });
    expect(replay).toMatchObject({
      comment: { id: original.comment.id },
      mentionDispatches: [
        { sessionId: original.mentionDispatches[0].sessionId, status: "unknown" },
      ],
    });
    expect(s.workers.started).toHaveLength(1);
    expect(s.board.listComments(issue.id)).toHaveLength(1);
    expect(log).toHaveBeenCalledExactlyOnceWith(
      "The engine could not update a board post receipt.",
    );
  });

  it("dispatches Orchestrator posts using its own thread and the tool's durable request key", async () => {
    const s = fixture();
    const { thread, call } = await openThread(s);
    const draft = {
      title: "Sample",
      description: "Review @worker @WORKER.",
      idempotencyKey: "issue-1",
    };
    const created = await ok(s, call, "issue_save", draft);
    expect(created).toMatchObject({
      threadId: thread.id,
      mentionDispatches: [{ status: "started" }],
    });
    expect(await ok(s, call, "issue_save", draft)).toEqual(created);
    const issueId = String(created.id);
    const follow = {
      issueId,
      body: "Check the new requirement @WORKER.",
      idempotencyKey: "comment-1",
    };
    const comment = await ok(s, call, "comment_save", follow);
    expect(await ok(s, call, "comment_save", follow)).toEqual(comment);
    expect(comment).toMatchObject({ mentionDispatches: [{ status: "prompted" }] });
    expect(s.workers.started).toHaveLength(1);
    expect(s.workers.prompted).toHaveLength(1);
    expect(s.board.listComments(issueId)).toMatchObject([{ authorId: call.agent.id }]);
    const edited = await ok(s, call, "issue_save", {
      id: issueId,
      description: "@worker again",
      idempotencyKey: "issue-edit",
    });
    expect(edited).not.toHaveProperty("mentionDispatches");
    expect(s.workers.prompted).toHaveLength(1);
  });

  it("records Worker-written mentions and a project member notification without dispatching", async () => {
    const s = fixture();
    const meta = { ...s.meta, actor: { kind: "worker", id: s.workerId }, trust: "relay" } as const;
    const issue = s.issue({ description: "See @worker @JANE." }, meta);
    const comment = s.board.addComment({ issueId: issue.id, body: "Ask @Worker or @jane." }, meta);
    const mentions = s.board.listMentions(issue.id);
    expect(mentions).toMatchObject([
      { commentId: null, actorId: s.workerId, sessionId: null },
      { commentId: null, actorId: s.ownerId, sessionId: null },
      { commentId: comment.id, actorId: s.workerId, sessionId: null },
      { commentId: comment.id, actorId: s.ownerId, sessionId: null },
    ]);
    expect(s.workers.started).toEqual([]);
    expect(s.workers.prompted).toEqual([]);
    expect(diagnostics(s)).toEqual([]);
  });

  it("does not dispatch from edited text or code-only posts", async () => {
    const s = fixture();
    const created = await json(
      s.request(s.issues, "POST", {
        title: "@worker is only in the title",
        description: "`@worker` and a@worker and \n\n    @worker",
      }),
      201,
    );
    const issueId = created.issue.id;
    const comments = `/issues/${issueId}/comments`;
    const reply = await json(s.request(comments, "POST", { body: " ```\n@worker\n```" }), 201);
    expect(created).not.toHaveProperty("mentionDispatches");
    expect(reply).not.toHaveProperty("mentionDispatches");
    await json(s.request(`/comments/${reply.comment.id}`, "PATCH", { body: "Now @worker" }));
    await json(s.request(`/issues/${issueId}`, "PATCH", { description: "Changed to @worker" }));
    expect(s.workers.started).toEqual([]);
    expect(s.workers.prompted).toEqual([]);
    expect(s.board.listMentions(issueId)).toEqual([]);
  });

  it.each(["failed", "unknown", "denied"] as const)(
    "stores the comment and safely reports %s Worker calls",
    async (status) => {
      const s = fixture();
      const issue = s.issue({ statusId: "todo" });
      if (status === "failed") s.workers.failNext = true;
      if (status === "unknown")
        vi.spyOn(s.workers, "start").mockRejectedValueOnce(new Error("Raw internal exception"));
      if (status === "denied")
        vi.spyOn(s.board, "addActivity").mockImplementationOnce(() => {
          throw new ToolFailure("limit", "Internal reservation details");
        });
      const response = await json(
        s.request(`/issues/${issue.id}/comments`, "POST", { body: "Please @worker." }, "recorded"),
        201,
      );
      expect(response).toMatchObject({
        comment: { body: "Please @worker." },
        mentionDispatches: [{ status, error: { code: expect.any(String) } }],
      });
      expect(JSON.stringify(response)).not.toMatch(/Raw internal|Internal reservation/);
      expect(diagnostics(s)).toMatchObject(response.mentionDispatches);
      expect(JSON.stringify(diagnostics(s))).not.toMatch(/Raw internal|Internal reservation/);
      expect(s.board.getIssue(issue.id)).toMatchObject({ statusId: "todo" });
      expect(s.board.listComments(issue.id)).toHaveLength(1);
      expect(s.board.listSessions(issue.id)).toHaveLength(status === "denied" ? 0 : 1);
      if (status === "denied") {
        expect(s.board.getIssue(issue.id)?.branch).toBeNull();
        expect(s.engine.log.list({ types: ["session.created"] })).toEqual([]);
        expect(s.board.listMentions(issue.id)).toMatchObject([{ sessionId: null }]);
      }
    },
  );

  it.each(["failed", "unknown"] as const)(
    "reports %s prompts and never resends the same post",
    async (status) => {
      const s = fixture();
      const issue = s.issue();
      const path = `/issues/${issue.id}/comments`;
      await json(s.request(path, "POST", { body: "Get started @worker" }), 201);
      const prompt = vi
        .spyOn(s.workers, "prompt")
        .mockRejectedValueOnce(
          status === "failed" ? new WorkerPromptRejected() : new Error("Raw transport failure"),
        );
      const follow = { body: "@worker check the follow up" };
      const response = await json(s.request(path, "POST", follow, "follow"), 201);
      expect(response.mentionDispatches).toMatchObject([{ status }]);
      expect(JSON.stringify(response)).not.toContain("Raw transport failure");
      expect(await json(s.request(path, "POST", follow, "follow"), 201)).toEqual(response);
      expect(prompt).toHaveBeenCalledOnce();
      expect(s.board.listSessions(issue.id)).toHaveLength(1);
    },
  );

  it("leaves queued starts in backlog until the first real Worker activity, using the current team's started status", async () => {
    const s = fixture();
    // The fixture role has two slots; keep both occupied.
    s.session(s.issue().id, "active");
    s.session(s.issue().id, "pending");
    const team = s.board.createTeam(
      { projectId: s.projectId, key: "ALT", name: "Second team" },
      s.meta,
    );
    const todo = s.board.statusOfType(s.projectId, "unstarted", team.id);
    const started = s.board.statusOfType(s.projectId, "started", team.id);
    const result = await json(
      s.request(s.issues, "POST", {
        title: "Queued",
        description: "@worker",
        teamId: team.id,
        statusId: todo?.id,
      }),
      201,
    );
    expect(result).toMatchObject({
      issue: { statusId: todo?.id },
      mentionDispatches: [{ status: "pending" }],
    });
    expect(s.workers.started).toEqual([]);
    const sessionId = result.mentionDispatches[0].sessionId;
    s.engine.log.transaction(() => {
      s.activity(sessionId);
      s.board.setSessionState(sessionId, "active", { ...s.meta, projectId: s.projectId });
    });
    expect(s.board.getIssue(result.issue.id)).toMatchObject({ statusId: started?.id });
  });

  it("uses the configured directive length limit before invoking a role", async () => {
    const s = fixture();
    s.engine.addWorker(
      testRole("search", {
        limits: { maxRunMinutes: 10, maxSteps: 10, maxConcurrent: 1, maxDirectiveChars: 8 },
      }),
    );
    const issue = s.issue();
    const result = await json(
      s.request(`/issues/${issue.id}/comments`, "POST", { body: "@search review a longer task" }),
      201,
    );
    expect(result.mentionDispatches).toMatchObject([
      { status: "denied", error: { code: "limit" } },
    ]);
    expect(s.board.listSessions(issue.id)).toEqual([]);
    expect(s.workers.started).toEqual([]);
  });

  it("does not overwrite a review status while Worker acceptance is in flight", async () => {
    const s = fixture();
    const issue = s.issue();
    vi.spyOn(s.workers, "start").mockImplementationOnce(async () => {
      s.board.updateIssue(issue.id, { statusId: "in_review" }, s.meta);
    });
    await json(s.request(`/issues/${issue.id}/comments`, "POST", { body: "@worker" }), 201);
    expect(s.board.getIssue(issue.id)).toMatchObject({ statusId: "in_review" });
  });
});

describe("session inactivity at read time", () => {
  it("uses a 30 minute inclusive cutoff from the last activity for REST and SSE without changing history", async () => {
    const s = fixture();
    const issue = s.issue();
    const active = s.session(issue.id, "active");
    const before = s.engine.log.list().at(-2)?.line.id;
    const path = `/sessions/${active.id}`;
    s.activity(active.id);
    s.clock.advance(30 * 60_000 - 1);
    expect(await json(s.request(path))).toMatchObject({ session: { state: "active" } });
    s.clock.advance(1);
    expect(await json(s.request(path))).toMatchObject({ session: { state: "stale" } });
    expect(await json(s.request(`/issues/${issue.id}/sessions`))).toMatchObject({
      sessions: [{ state: "stale" }],
    });
    const stream = await s.request(`/projects/${s.projectId}/events?since=${before}`);
    const reader = stream.body?.getReader();
    if (reader === undefined) throw new Error("Missing SSE body");
    try {
      const first = await reader.read();
      const frame = new TextDecoder().decode(first.value);
      const payload = JSON.parse(
        frame
          .split("\n")
          .find((line) => line.startsWith("data: "))
          ?.slice(6) ?? "{}",
      );
      expect(EventLogLine.parse(payload)).toMatchObject({
        type: "session.created",
        payload: { state: "active", sessionState: "stale" },
      });
    } finally {
      await reader.cancel();
    }
    expect(s.board.getSession(active.id)?.state).toBe("active");
    expect(s.engine.log.list({ types: ["session.created"] })[0]?.line.payload.state).toBe("active");
    s.activity(active.id);
    expect(await json(s.request(path))).toMatchObject({
      session: { state: "active", lastActivityAt: s.clock.iso() },
    });
    s.clock.advance(30 * 60_000);
    expect(await json(s.request(path))).toMatchObject({ session: { state: "stale" } });
  });

  it("never derives stale from pending, awaiting input, or terminal sessions", async () => {
    const s = fixture();
    const issue = s.issue();
    const states = ["pending", "awaitingInput", "complete", "error", "canceled"] as const;
    for (const state of states) {
      const session = s.session(issue.id, state);
      s.activity(session.id);
    }
    s.clock.advance(48 * 60 * 60_000);
    expect(await json(s.request(`/issues/${issue.id}/sessions`))).toMatchObject({
      sessions: states.map((state) => ({ state })),
    });
  });
});
