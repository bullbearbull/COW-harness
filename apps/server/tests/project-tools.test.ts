import { afterEach, describe, expect, it } from "vitest";
import type { ChangeMeta, NewIssue } from "../src/board.js";
import {
  aliasNear,
  coordinatorCall,
  fails,
  ok,
  openThread,
  scriptedModel,
  setup,
} from "./helpers.js";

const engines: ReturnType<typeof setup>["engine"][] = [];

afterEach(async () => {
  for (const engine of engines.splice(0)) {
    await engine.idle();
    engine.close();
  }
});

function fixture(options?: Parameters<typeof setup>[0]) {
  const s = setup(options);
  const { board } = s.engine;
  engines.push(s.engine);
  const meta: ChangeMeta = {
    actor: { kind: "human", id: s.ownerId },
    trust: "principal",
    threadId: null,
  };
  const issue = (input: Partial<NewIssue> = {}) =>
    board.createIssue({ projectId: s.projectId, title: "Issue", threadId: null, ...input }, meta);
  const other = () => s.engine.createProject({ key: "OTHER", name: "Second", ownerId: s.ownerId });
  return { ...s, board, meta, issue, other };
}

describe("board_query", () => {
  it("returns only issue summaries, defaulting to 20 and paging up to 50", async () => {
    const s = fixture();
    const { chat } = await openThread(s);
    const call = coordinatorCall(s, chat.id);
    for (let number = 1; number <= 53; number++) {
      s.issue({ title: `Issue ${number}`, description: "Detail only" });
    }
    const page = await ok(s, call, "board_query", { filter: { kind: "issues" } });
    expect(page.nextCursor).toBe(34);
    expect(page.issues).toHaveLength(20);
    expect((page.issues as unknown[])[0]).toEqual({
      key: "APP-53",
      title: "Issue 53",
      owningThreadId: null,
      isOwnThread: false,
      status: { id: "backlog", name: "Backlog", type: "backlog" },
      team: { id: `tem_${s.projectId}`, key: "APP", name: "Example App" },
      labels: [],
      assigneeId: null,
      delegateId: null,
      updatedAt: s.clock.iso(),
    });
    const second = await ok(s, call, "board_query", {
      filter: { kind: "issues", limit: 50, cursor: page.nextCursor },
    });
    expect(second.issues).toHaveLength(33);
    expect((second.issues as { key: string }[]).map((issue) => issue.key)).toEqual(
      Array.from({ length: 33 }, (_, index) => `APP-${33 - index}`),
    );
    expect(second.nextCursor).toBeNull();
  });

  it("combines real team, status types, labels, assignment, delegation, and literal text filters", async () => {
    const s = fixture();
    const { call } = await openThread(s);
    const team = s.board.createTeam({ projectId: s.projectId, key: "EXT", name: "Extension" });
    const label = s.board.createLabel({ teamId: team.id, name: "Feature", color: "#abcdef" });
    const exact = s.issue({
      teamId: team.id,
      statusId: `${team.id}:duplicate`,
      description: "Only 10% ready",
      assigneeId: s.ownerId,
      delegateId: s.workerId,
    });
    s.board.setIssueLabels(exact.id, [label.id]);
    const decimal = s.issue({
      teamId: team.id,
      statusId: `${team.id}:duplicate`,
      description: "Only 100 ready",
      assigneeId: s.ownerId,
      delegateId: s.workerId,
    });
    s.board.setIssueLabels(decimal.id, [label.id]);
    const wrongStatus = s.issue({
      teamId: team.id,
      description: "Only 10% ready",
      assigneeId: s.ownerId,
      delegateId: s.workerId,
    });
    s.board.setIssueLabels(wrongStatus.id, [label.id]);
    s.issue({ statusId: "canceled", description: "Only 10% ready" });
    const result = await ok(s, call, "board_query", {
      filter: {
        kind: "issues",
        team: team.key,
        statusTypes: ["canceled"],
        labels: [label.id],
        assignee: s.ownerId,
        delegate: s.workerId,
        text: "10%",
      },
    });
    expect(result).toMatchObject({
      issues: [
        {
          key: s.board.issueKey(exact),
          status: { type: "canceled", name: "Duplicate" },
          labels: [{ id: label.id, name: "Feature", color: "#abcdef" }],
          assigneeId: s.ownerId,
          delegateId: s.workerId,
        },
      ],
      nextCursor: null,
    });
    const acrossTeams = await ok(s, call, "board_query", {
      filter: { kind: "issues", statusTypes: ["canceled"] },
    });
    expect(acrossTeams.issues).toHaveLength(3);
    expect(await ok(s, call, "board_query", { filter: { kind: "teams" } })).toMatchObject({
      teams: expect.arrayContaining([
        expect.objectContaining({ key: "APP" }),
        { id: team.id, key: team.key, name: team.name },
      ]),
    });
    expect(await ok(s, call, "board_query", { filter: { kind: "labels", team: team.id } })).toEqual(
      { labels: [{ id: label.id, name: label.name, color: label.color }] },
    );
  });

  it("resolves detail by key or id, with only the last 20 comments and only open sessions", async () => {
    const s = fixture();
    const { call } = await openThread(s);
    const issue = s.issue({ title: "Export", description: "Complete issue body" });
    const sibling = s.issue();
    s.board.addRelation(issue.id, sibling.id, "blocks");
    s.board.upsertLink(issue.id, { kind: "url", relation: "links", url: "https://example.test" });
    const comments = Array.from({ length: 22 }, (_, index) => {
      s.clock.advance(1);
      return s.board.addComment({ issueId: issue.id, body: `Comment ${index}` }, s.meta);
    });
    const directive = comments[0];
    if (!directive) throw new Error("test comment missing");
    const directiveId = directive.id;
    function session(state: "active" | "complete") {
      return s.board.createSession(
        {
          issueId: issue.id,
          roleId: "worker",
          workerId: s.workerId,
          model: "worker",
          effort: "low",
          trigger: "worker_call",
          directiveCommentId: directiveId,
          writes: true,
          branch: null,
          state,
        },
        s.meta,
      );
    }
    const active = session("active");
    session("complete");
    const result = await ok(s, call, "board_query", { filter: { kind: "issue", issue: issue.id } });
    expect(result.issue).toMatchObject({
      id: issue.id,
      key: "APP-1",
      description: "Complete issue body",
      comments: comments.slice(2),
      relations: [{ issueId: issue.id, relatedId: sibling.id, type: "blocks" }],
      links: [{ url: "https://example.test" }],
      sessions: [
        {
          id: active.id,
          roleId: "worker",
          workerId: s.workerId,
          model: "worker",
          effort: "low",
          state: "active",
          updatedAt: s.clock.iso(),
        },
      ],
    });
    expect(await ok(s, call, "board_query", { filter: { kind: "issue", issue: "APP-1" } })).toEqual(
      result,
    );
  });

  it("marks issue ownership without disclosing thread content or changing mutation fences", async () => {
    const s = fixture();
    const { call, thread, chat } = await openThread(s);
    const foreign = s.other();
    const threadTitle = "Sensitive sibling thread title";
    const privateThreadText = "Sensitive sibling thread conversation";
    const { threadId: siblingId } = await ok(s, coordinatorCall(s, chat.id), "thread_open", {
      title: threadTitle,
      goal: "Separate work",
      citeMessageIds: [chat.id],
    });
    if (typeof siblingId !== "string") throw new Error("Sibling thread was not created.");
    s.engine.postThreadMessage(siblingId, s.ownerId, privateThreadText);
    await s.engine.idle();
    const { thread: foreignThread } = await openThread(
      { ...s, projectId: foreign.id },
      "Another project's private request",
    );
    const own = s.issue({ title: "Own issue", threadId: thread.id });
    const sibling = s.issue({ title: "Sibling issue", threadId: siblingId });
    const unowned = s.issue({ title: "Unowned issue" });
    const outside = s.issue({
      title: "Foreign issue",
      projectId: foreign.id,
      threadId: foreignThread.id,
    });
    const wrongProjectLink = s.issue({ title: "Invalid legacy link", threadId: foreignThread.id });

    const cases = [
      { issue: own, owningThreadId: thread.id, isOwnThread: true },
      { issue: sibling, owningThreadId: siblingId, isOwnThread: false },
      { issue: unowned, owningThreadId: null, isOwnThread: false },
      { issue: wrongProjectLink, owningThreadId: null, isOwnThread: false },
    ];
    const page = await ok(s, call, "board_query", { filter: { kind: "issues" } });
    expect(page.issues).toHaveLength(cases.length);
    expect(page.issues).toEqual(
      expect.arrayContaining(
        cases.map(({ issue, ...owner }) =>
          expect.objectContaining({ key: s.board.issueKey(issue), ...owner }),
        ),
      ),
    );
    const assertNoThreadContent = (result: unknown) => {
      const json = JSON.stringify(result);
      expect(json).not.toContain(threadTitle);
      expect(json).not.toContain(privateThreadText);
      expect(json).not.toContain(foreignThread.id);
    };
    assertNoThreadContent(page);
    for (const { issue, ...owner } of cases) {
      const details = await ok(s, call, "board_query", {
        filter: { kind: "issue", issue: issue.id },
      });
      expect(details.issue).toMatchObject({ id: issue.id, ...owner });
      assertNoThreadContent(details);
    }
    expect(
      (await fails(s, call, "board_query", { filter: { kind: "issue", issue: outside.id } })).code,
    ).toBe("not_found");
    expect(
      (await fails(s, call, "issue_save", { id: sibling.id, title: "Must not change" })).code,
    ).toBe("forbidden");
    expect(
      (
        await fails(s, call, "worker_call", {
          issueId: sibling.id,
          role: "worker",
          directive: "Must not start",
          reason: "Ownership regression check",
        })
      ).code,
    ).toBe("forbidden");
    expect(s.board.getIssue(sibling.id)?.title).toBe("Sibling issue");
    expect(s.workers.started).toHaveLength(0);
  });

  it("keeps other projects' issue ids, keys, teams and labels out of results", async () => {
    const s = fixture();
    const { call } = await openThread(s);
    const foreign = s.other();
    const hidden = s.issue({ projectId: foreign.id, title: "Hidden" });
    const foreignLabel = s.board.createLabel({
      teamId: `tem_${foreign.id}`,
      name: "Hidden",
      color: "#ffffff",
    });
    for (const filter of [
      { kind: "issue", issue: hidden.id },
      { kind: "issue", issue: "OTHER-1" },
      { kind: "labels", team: `tem_${foreign.id}` },
      { kind: "issues", team: "OTHER" },
      { kind: "issues", labels: [foreignLabel.id] },
    ]) {
      expect((await fails(s, call, "board_query", { filter })).code).toBe("not_found");
    }
    expect(await ok(s, call, "board_query", { filter: { kind: "issues" } })).toEqual({
      issues: [],
      nextCursor: null,
    });
  });

  it.each([
    { kind: "unknown" },
    { kind: "issue", issue: "not a key" },
    { kind: "issues", cursor: "2" },
    { kind: "issues", cursor: 0 },
    { kind: "issues", statusTypes: ["unknown"] },
    { kind: "issues", limit: 51 },
    { kind: "issues", assignee: "not an actor id" },
    { kind: "issues", labels: ["not a label id"] },
    { kind: "labels" },
  ])("rejects a malformed filter: %j", async (filter) => {
    const s = fixture();
    const { call } = await openThread(s);
    expect((await fails(s, call, "board_query", { filter })).code).toBe("invalid_input");
  });
});

describe("project memory", () => {
  it("lists and reads a project's memory, and overwrites from either layer", async () => {
    const s = fixture();
    const { chat, call } = await openThread(s);
    const coordinator = coordinatorCall(s, chat.id);
    expect(await ok(s, coordinator, "memory_read", {})).toEqual({ subjects: [] });
    expect(
      await ok(s, coordinator, "memory_write", { subject: "design-notes", content: "Initial" }),
    ).toEqual({ subject: "design-notes" });
    await ok(s, call, "memory_write", { subject: "design-notes", content: "Updated" });
    await ok(s, call, "memory_write", { subject: "a-plan", content: "Reuse the cache." });
    expect(await ok(s, call, "memory_read", {})).toEqual({ subjects: ["a-plan", "design-notes"] });
    expect(await ok(s, coordinator, "memory_read", { subject: "design-notes" })).toEqual({
      subject: "design-notes",
      content: "Updated",
    });
    const changes = s.engine.log.list({ types: ["memory.updated"], projectId: s.projectId });
    expect(changes.map(({ line }) => line.payload)).toMatchObject([
      { subject: "design-notes", previousLength: 0, newLength: 7 },
      { subject: "design-notes", previousLength: 7, newLength: 7 },
      { subject: "a-plan", previousLength: 0, newLength: 16 },
    ]);
  });

  it("does not let a subject or guessed project id access another project's memory", async () => {
    const s = fixture();
    const { call } = await openThread(s);
    const foreign = s.other();
    s.board.writeMemory(foreign.id, "hidden-notes", "Hidden content", s.meta);
    expect(await ok(s, call, "memory_read", {})).toEqual({ subjects: [] });
    expect((await fails(s, call, "memory_read", { subject: "hidden-notes" })).code).toBe(
      "not_found",
    );
    expect((await fails(s, call, "memory_read", { projectId: foreign.id })).code).toBe(
      "invalid_input",
    );
  });

  it("validates a 64-character kebab subject and a UTF-8 byte cap", async () => {
    const s = fixture();
    const { call } = await openThread(s);
    const subject = `${"a".repeat(60)}-v12`;
    const content = `${"가".repeat(5461)}a`;
    expect(await ok(s, call, "memory_write", { subject, content })).toEqual({ subject });
    for (const invalid of ["Upper", "bad--subject", `${subject}a`, "ends-"]) {
      expect((await fails(s, call, "memory_read", { subject: invalid })).code).toBe(
        "invalid_input",
      );
      expect((await fails(s, call, "memory_write", { subject: invalid, content })).code).toBe(
        "invalid_input",
      );
    }
    expect((await fails(s, call, "memory_write", { subject, content: `${content}a` })).code).toBe(
      "invalid_input",
    );
    expect(await ok(s, call, "memory_read", { subject })).toEqual({ subject, content });
  });

  it("rejects synthetic secrets in contents and subjects without storing or echoing them", async () => {
    const s = fixture();
    const { call } = await openThread(s);
    const fakeSecret = ["AKIA", "ABCDEFGHIJKLMNOP"].join("");
    const fakeSubject = ["sk-", "a".repeat(24)].join("");
    const rejected = [
      { subject: "regular-notes", content: `Private value: ${fakeSecret}` },
      { subject: fakeSubject, content: "Safe content" },
    ];
    for (const input of rejected) {
      const result = await fails(s, call, "memory_write", input);
      expect(result.code).toBe("invalid_input");
      expect(result.message).toContain("P6");
    }
    expect(await ok(s, call, "memory_read", {})).toEqual({ subjects: [] });
    expect(s.engine.log.list({ types: ["memory.updated"] })).toEqual([]);
    const events = JSON.stringify(s.engine.log.list({ projectId: s.projectId }));
    expect(events).not.toContain(fakeSecret);
    expect(events).not.toContain(fakeSubject);
    const calls = s.engine.log
      .list({ types: ["tool.call"] })
      .filter(({ line }) => line.payload.tool === "memory_write");
    expect(calls).toHaveLength(2);
    for (const { line } of calls) {
      expect(line.payload.input).toBeNull();
      expect(line.payload).not.toHaveProperty("inputHash");
      const raw = s.engine.database.sqlite
        .prepare("SELECT payload FROM event WHERE id = ?")
        .pluck()
        .get(line.id);
      expect(raw).not.toContain("inputHash");
    }
  });
});

describe("request_thread", () => {
  it("routes a relay request, with original principal citations, to the Coordinator's next move", async () => {
    const coordinator = scriptedModel([]);
    const orchestrator = scriptedModel([
      (prompt) => ({
        calls: [
          {
            name: "request_thread",
            input: {
              text: "Please consider a follow-up thread.",
              citeMessageIds: [aliasNear(prompt, /cites \[(m_\d+)\]/)],
            },
          },
        ],
      }),
    ]);
    const s = fixture({
      models: {
        coordinator: { model: coordinator.model },
        orchestrator: { model: orchestrator.model },
      },
    });
    const { chat, thread } = await openThread(s, "Please keep the tests.");
    const events = s.engine.log.list({ projectId: s.projectId, types: ["message.thread.request"] });
    expect(events).toHaveLength(1);
    const event = events[0]?.line;
    expect(event).toMatchObject({
      actor: { kind: "orchestrator", id: thread.orchestratorId },
      trust: "relay",
      thread: thread.id,
      payload: {
        body: { text: "Please consider a follow-up thread." },
        to: { kind: "coordinator", id: s.board.getProject(s.projectId)?.coordinatorId },
        cites: [{ messageId: chat.id, text: "Please keep the tests." }],
      },
    });
    expect(coordinator.prompts).toHaveLength(2);
    expect(coordinator.prompts[1]).toContain("thread.request");
    expect(coordinator.prompts[1]).toContain("Please consider a follow-up thread.");
    expect(coordinator.prompts[1]).toContain("Please keep the tests.");
    expect(s.engine.log.get(event?.causedBy ?? "")?.line).toMatchObject({
      type: "tool.call",
      payload: { tool: "request_thread" },
    });
    expect(s.board.listThreads(s.projectId)).toHaveLength(1);

    for (const [layer, model] of [
      ["coordinator", coordinator.model],
      ["orchestrator", orchestrator.model],
    ] as const) {
      const tools = model.doGenerateCalls[0]?.tools?.map((tool) => tool.name);
      expect(tools).toEqual(s.engine.tools.available(layer));
      expect(tools).toEqual(expect.arrayContaining(["memory_read", "memory_write", "board_query"]));
      if (layer === "coordinator") {
        expect(tools).not.toContain("request_thread");
        expect(tools).toContain("thread_open");
      } else {
        expect(tools).toContain("request_thread");
        expect(tools).not.toContain("thread_open");
      }
    }
  });

  it("accepts a request with no citations and does not open a thread itself", async () => {
    const s = fixture();
    const { call } = await openThread(s);
    const { messageId } = await ok(s, call, "request_thread", { text: "Consider a follow-up." });
    const request = s.engine.log.list({ types: ["message.thread.request"] });
    expect(request[0]?.line.id).toBe(messageId);
    expect(request[0]?.line.payload.cites).toBeUndefined();
    expect(s.board.listThreads(s.projectId)).toHaveLength(1);
  });

  it("replays a request thread result without posting a second message", async () => {
    const s = fixture();
    const { call } = await openThread(s);
    const input = { text: "Consider a follow-up.", idempotencyKey: "request-follow-up" };
    const { messageId } = await ok(s, call, "request_thread", input);
    expect(await ok(s, call, "request_thread", input)).toEqual({ messageId });
    expect(
      (await fails(s, call, "request_thread", { ...input, text: "A different request." })).code,
    ).toBe("conflict");
    expect(s.engine.log.list({ types: ["message.thread.request"] })).toHaveLength(1);
  });

  it("rejects foreign citations, non-principal text, wrong layers, and protected text without waking", async () => {
    const coordinator = scriptedModel([]);
    const s = fixture({
      models: {
        coordinator: { model: coordinator.model },
        orchestrator: { model: scriptedModel([]).model },
      },
    });
    const { chat, call, thread } = await openThread(s);
    const another = s.other();
    const citation = s.engine.postChat(another.id, s.ownerId, "Text in the other project.");
    await s.engine.idle();
    const originalMoves = coordinator.prompts.length;
    const text = "Please consider a follow-up.";
    for (const id of [citation.id, thread.openEventId]) {
      expect((await fails(s, call, "request_thread", { text, citeMessageIds: [id] })).code).toBe(
        "invalid_input",
      );
    }
    expect((await fails(s, coordinatorCall(s, chat.id), "request_thread", { text })).code).toBe(
      "forbidden",
    );
    expect((await fails(s, call, "request_thread", { text: "Ask @outsider." })).message).toContain(
      "P5",
    );
    const fakeSecret = ["AKIA", "ABCDEFGHIJKLMNOP"].join("");
    expect((await fails(s, call, "request_thread", { text: fakeSecret })).code).toBe(
      "invalid_input",
    );
    await s.engine.idle();
    expect(coordinator.prompts).toHaveLength(originalMoves);
    expect(s.engine.log.list({ types: ["message.thread.request"] })).toEqual([]);
    const events = JSON.stringify(s.engine.log.list({ projectId: s.projectId }));
    expect(events).not.toContain(fakeSecret);
    expect(events).not.toContain("@outsider");
    const calls = s.engine.log
      .list({ types: ["tool.call"] })
      .filter(({ line }) => line.payload.tool === "request_thread");
    const omitted = calls.filter(({ line }) => line.payload.input === null);
    expect(omitted).toHaveLength(2);
    for (const { line } of omitted) {
      expect(line.payload).not.toHaveProperty("inputHash");
      const raw = s.engine.database.sqlite
        .prepare("SELECT payload FROM event WHERE id = ?")
        .pluck()
        .get(line.id);
      expect(raw).not.toContain("inputHash");
    }
  });
});
