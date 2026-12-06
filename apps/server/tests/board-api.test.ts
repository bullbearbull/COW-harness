import { randomUUID } from "node:crypto";
import { OPEN_SESSION_STATES } from "@cow-harness/policy";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApi } from "../src/api/app.js";
import type { ChangeMeta, NewIssue } from "../src/board.js";
import { unconnectedWorkers, type WorkerGateway } from "../src/ports.js";
import { ToolFailure } from "../src/tools/errors.js";
import { setup } from "./helpers.js";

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
  const outsider = engine.addPerson({ handle: "reviewer", displayName: "Reviewer" });
  const secondProject = engine.createProject({
    key: "OTHER",
    name: "Another Project",
    ownerId: outsider.id,
  });
  const team = board.listTeams(projectId)[0];
  const otherTeam = board.listTeams(secondProject.id)[0];
  if (!team || !otherTeam) throw new Error("missing seeded teams");

  const ownerToken = randomUUID();
  const visitorToken = randomUUID();
  const app = createApi(engine, {
    tokens: [
      { token: ownerToken, personId: ownerId },
      { token: visitorToken, personId: outsider.id },
    ],
  });
  const request = (path: string, method = "GET", data?: unknown, token = ownerToken) =>
    app.request(`/api${path}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      ...(data === undefined ? {} : { body: JSON.stringify(data) }),
    });

  const meta: ChangeMeta = {
    actor: { id: ownerId, kind: "human" },
    trust: "principal",
    threadId: null,
  };
  const issue = (input: Partial<NewIssue> = {}, change = meta) =>
    board.createIssue({ projectId, title: "Review display", threadId: null, ...input }, change);
  const doc = () => board.createDocument({ projectId, title: "Guide", body: "Page." }, meta);
  const link = (issueId: string) =>
    board.upsertLink(
      issueId,
      { kind: "url", url: "https://example.test/guide", relation: "links" },
      meta,
    );
  const newSession = (issueId: string, directiveCommentId: string) =>
    board.createSession(
      {
        issueId,
        directiveCommentId,
        workerId,
        roleId: "worker",
        model: "worker",
        effort: null,
        trigger: "worker_call",
        branch: null,
        state: "pending",
        writes: true,
      },
      meta,
    );
  return {
    ...s,
    board,
    request,
    visitorToken,
    outsider,
    secondProject,
    team,
    otherTeam,
    meta,
    issue,
    doc,
    link,
    newSession,
  };
}

type Fixture = ReturnType<typeof fixture>;
type Request = Fixture["request"];

async function checked(
  request: Request,
  path: string,
  method = "GET",
  status = 200,
  input?: unknown,
) {
  const response = await request(path, method, input);
  expect(response.status, `${method} ${path}`).toBe(status);
  return response;
}

async function written(
  fixture: Fixture,
  path: string,
  method: string,
  status: number,
  event: string | readonly string[],
  input?: unknown,
) {
  const { engine, request, meta, projectId } = fixture;
  const before = engine.log.list().length;
  const response = await checked(request, path, method, status, input);
  const events = engine.log
    .list()
    .slice(before)
    .map(({ line }) => line);
  expect(events, `event written by ${method} ${path}`).toMatchObject(
    (typeof event === "string" ? [event] : event).map((type) => ({
      type,
      actor: meta.actor,
      project: projectId,
      trust: "principal",
    })),
  );
  return response;
}

async function error(response: Response, status: number, code: string, path: string) {
  expect(response.status, path).toBe(status);
  expect(await response.json(), path).toEqual({
    error: { code, message: expect.any(String), retryable: false },
  });
}

describe("board HTTP API", () => {
  it("renames and reorders team statuses with durable before/after events and preserves issue status", async () => {
    const s = fixture();
    const issue = s.issue();
    const path = `/teams/${s.team.id}/statuses`;
    const statuses = s.board.listStatuses(s.projectId, s.team.id);
    const current = statuses.find(({ id }) => id === issue.statusId);
    if (!current) throw new Error("missing issue status");
    const changed = await written(
      s,
      `${path}/${current.id}`,
      "PATCH",
      200,
      "issue.team_statuses_updated",
      { name: "   Planned   " },
    );
    const renamed = { ...current, name: "Planned" };
    expect(await changed.json()).toEqual({ status: renamed });
    const precedingNames = s.engine.log.list().at(-1)?.line.payload;
    expect(precedingNames).toMatchObject({
      teamId: s.team.id,
      before: expect.arrayContaining([
        { id: current.id, name: current.name, position: current.position },
      ]),
      after: expect.arrayContaining([
        { id: current.id, name: "Planned", position: current.position },
      ]),
    });

    const latest = statuses.map((row) => (row.id === current.id ? renamed : row));
    const ordered = latest.toReversed().map((row, position) => ({ ...row, position }));
    const order = { statusIds: ordered.map(({ id }) => id) };
    const result = await written(s, path, "PUT", 200, "issue.team_statuses_updated", order);
    expect(await result.json()).toEqual({ statuses: ordered });
    const snapshot = (rows: typeof statuses) =>
      rows.map(({ id, name, position }) => ({ id, name, position }));
    expect(s.engine.log.list().at(-1)?.line.payload).toEqual({
      teamId: s.team.id,
      before: snapshot(latest),
      after: snapshot(ordered),
    });
    const teams = await checked(s.request, `/projects/${s.projectId}/teams`);
    expect(await teams.json()).toMatchObject({ teams: [{ id: s.team.id, statuses: ordered }] });
    expect(s.board.getIssue(issue.id)?.statusId).toBe(current.id);

    // Retries that already match the durable state do not record a second change.
    const count = s.engine.log.list().length;
    await checked(s.request, path, "PUT", 200, order);
    await checked(s.request, `${path}/${current.id}`, "PATCH", 200, { name: "Planned" });
    expect(s.engine.log.list()).toHaveLength(count);
  });

  it("rejects duplicate names, invalid permutations and non-owner writes without changing settings", async () => {
    const s = fixture();
    const team = s.board.createTeam(
      { projectId: s.projectId, key: "ALT", name: "Other team" },
      s.meta,
    );
    const statuses = s.board.listStatuses(s.projectId, s.team.id);
    const ids = statuses.map(({ id }) => id);
    const other = s.board.listStatuses(s.projectId, team.id)[0]?.id;
    const current = statuses[0];
    const duplicate = statuses[1];
    if (!other || !current || !duplicate) throw new Error("missing statuses");
    const path = `/teams/${s.team.id}/statuses`;
    const rename = `${path}/${current.id}`;
    const before = s.engine.log.list().length;
    await error(
      await s.request(rename, "PATCH", { name: `   ${duplicate.name}   ` }),
      409,
      "conflict",
      rename,
    );
    await error(
      await s.request(rename, "PATCH", { name: "Name", type: "started" }),
      400,
      "invalid_input",
      rename,
    );
    await error(await s.request(rename, "PATCH", { name: "  " }), 400, "invalid_input", rename);
    const foreign = `${path}/${encodeURIComponent(other)}`;
    await error(await s.request(foreign, "PATCH", { name: "Name" }), 404, "not_found", foreign);
    for (const statusIds of [
      ids.slice(1),
      [duplicate.id, ...ids.slice(1)],
      [other, ...ids.slice(1)],
    ])
      await error(await s.request(path, "PUT", { statusIds }), 400, "invalid_input", path);
    await error(
      await s.request(rename, "PATCH", { name: "Unowned" }, s.visitorToken),
      403,
      "forbidden",
      rename,
    );
    await error(
      await s.request(path, "PUT", { statusIds: ids }, s.visitorToken),
      403,
      "forbidden",
      path,
    );
    const foreignPath = `/teams/${s.otherTeam.id}/statuses`;
    await error(
      await s.request(foreignPath, "PUT", { statusIds: ids }),
      403,
      "forbidden",
      foreignPath,
    );
    expect(s.board.listStatuses(s.projectId, s.team.id)).toEqual(statuses);
    expect(s.engine.log.list()).toHaveLength(before);
  });

  it("lists and creates teams and their labels with exactly one principal event for each write", async () => {
    const s = fixture();
    const project = `/projects/${s.projectId}`;
    s.clock.advance(1_000);
    const response = await written(s, `${project}/teams`, "POST", 201, "issue.team_created", {
      key: "DOC",
      name: "Documentation",
    });
    const { team } = (await response.json()) as { team: { id: string; statuses: unknown[] } };
    expect(team).toMatchObject({ projectId: s.projectId, key: "DOC", name: "Documentation" });
    expect(team.statuses).toHaveLength(7);
    expect(team.statuses[1]).toMatchObject({ teamId: team.id, name: "Todo", type: "unstarted" });
    const listed = await checked(s.request, `${project}/teams`);
    expect(await listed.json()).toMatchObject({
      teams: [{ id: s.team.id, statuses: expect.any(Array) }, team],
      nextCursor: null,
    });

    const path = `/teams/${team.id}/labels`;
    const label = await written(s, path, "POST", 201, "issue.label_created", {
      name: "Docs",
      color: "#a07822",
    });
    const { label: created } = (await label.json()) as { label: { id: string; teamId: string } };
    expect(created.teamId).toBe(team.id);
    expect(await (await checked(s.request, path)).json()).toEqual({
      labels: [created],
      nextCursor: null,
    });
  });

  it("creates, reads, patches, moves, and labels issues using member identity", async () => {
    const s = fixture();
    const label = s.board.createLabel({ teamId: s.team.id, name: "UI", color: "#1255aa" }, s.meta);
    const seed = s.issue();
    const response = await written(
      s,
      `/projects/${s.projectId}/issues`,
      "POST",
      201,
      [
        "issue.created",
        "policy.boundary_checked",
        "issue.updated",
        "session.created",
        "activity.created",
        "session.call_identity",
        "issue.updated",
      ],
      {
        title: "Add filters",
        description: "Search issues",
        assigneeId: s.ownerId,
        delegateId: s.workerId,
        parentId: seed.id,
      },
    );
    const { issue } = (await response.json()) as {
      issue: { id: string; key: string; statusId: string };
    };
    expect(issue).toMatchObject({
      key: "APP-2",
      createdBy: s.ownerId,
      parentId: seed.id,
      teamId: s.team.id,
      statusId: "in_progress",
    });
    expect(issue).not.toHaveProperty("branchWorkerId");
    const identity = s.engine.log.list({
      projectId: s.projectId,
      issueId: issue.id,
      types: ["session.call_identity"],
    })[0];
    expect(identity?.line.payload).toEqual({
      issueId: issue.id,
      sessionId: expect.any(String),
      fingerprint: expect.stringMatching(/^[0-9a-f]{64}$/u),
    });
    const path = `/issues/${issue.id}`;
    expect(await (await checked(s.request, path)).json()).toEqual({ issue });
    const patch = await written(s, path, "PATCH", 200, "issue.updated", {
      priority: 2,
      parentId: null,
    });
    expect(await patch.json()).toMatchObject({
      issue: { id: issue.id, priority: 2, parentId: null },
    });
    const status = await written(s, `${path}/status`, "PATCH", 200, "issue.updated", {
      statusId: "todo",
    });
    expect(await status.json()).toMatchObject({ issue: { id: issue.id, statusId: "todo" } });
    const tags = await written(s, `${path}/labels`, "PUT", 200, "issue.labels_set", {
      labelIds: [label.id],
    });
    expect(await tags.json()).toEqual({ labels: [label] });
    expect(await (await checked(s.request, `${path}/labels`)).json()).toEqual({
      labels: [label],
      nextCursor: null,
    });
    const other = s.board.createTeam(
      { projectId: s.projectId, key: "UI", name: "Interface" },
      s.meta,
    );
    const beforeMove = s.engine.log.list().length;
    const blocked = await checked(s.request, path, "PATCH", 400, { teamId: other.id });
    expect(await blocked.json()).toEqual({
      error: {
        code: "invalid_input",
        message: `Remove labels from other teams before moving the issue: ${label.id}.`,
        retryable: false,
      },
    });
    expect(s.engine.log.list()).toHaveLength(beforeMove);
    const cleared = await written(s, `${path}/labels`, "PUT", 200, "issue.labels_set", {
      labelIds: [],
    });
    expect(await cleared.json()).toEqual({ labels: [] });
    const moved = await written(s, path, "PATCH", 200, "issue.updated", { teamId: other.id });
    const target = s.board.statusOfType(s.projectId, "unstarted", other.id);
    expect(await moved.json()).toMatchObject({
      issue: { teamId: other.id, statusId: target?.id, key: issue.key },
    });
  });

  it("keeps the seeded type match when moving to a reordered team", async () => {
    const s = fixture();
    const before = s.issue({ statusId: "canceled" });
    const other = s.board.createTeam(
      { projectId: s.projectId, key: "TARGET", name: "Target team" },
      s.meta,
    );
    const path = `/teams/${other.id}/statuses`;
    const order = s.board
      .listStatuses(s.projectId, other.id)
      .toReversed()
      .map(({ id }) => id);
    const reordered = await written(s, path, "PUT", 200, "issue.team_statuses_updated", {
      statusIds: order,
    });
    const { statuses } = (await reordered.json()) as { statuses: { id: string }[] };
    expect(statuses.map(({ id }) => id)).toEqual(order);
    expect(statuses[0]?.id).toBe(`${other.id}:duplicate`);
    const moved = await written(s, `/issues/${before.id}`, "PATCH", 200, "issue.updated", {
      teamId: other.id,
    });
    expect(await moved.json()).toMatchObject({
      issue: { id: before.id, teamId: other.id, statusId: `${other.id}:canceled` },
    });
  });

  it("writes and edits comments and creates and removes relations", async () => {
    const s = fixture();
    const first = s.issue();
    const second = s.issue();
    const commentsPath = `/issues/${first.id}/comments`;
    const seed = s.board.addComment({ issueId: first.id, body: "Original" }, s.meta);
    const response = await written(s, commentsPath, "POST", 201, "comment.created", {
      body: "  Preserve Markdown spacing.  ",
      parentId: seed.id,
    });
    const { comment } = (await response.json()) as { comment: { id: string } };
    expect(comment).toMatchObject({
      body: "  Preserve Markdown spacing.  ",
      authorId: s.ownerId,
      parentId: seed.id,
    });
    s.clock.advance(1_000);
    const edited = await written(s, `/comments/${comment.id}`, "PATCH", 200, "comment.edited", {
      body: "Updated",
    });
    expect(await edited.json()).toMatchObject({
      comment: { id: comment.id, body: "Updated", editedAt: s.clock.iso() },
    });
    expect(await (await checked(s.request, commentsPath)).json()).toMatchObject({
      comments: [seed, { id: comment.id, body: "Updated" }],
      nextCursor: null,
    });
    const relationsPath = `/issues/${first.id}/relations`;
    const relation = await written(s, relationsPath, "POST", 201, "issue.relation_added", {
      relatedId: second.id,
      type: "blocks",
    });
    const created = { issueId: first.id, relatedId: second.id, type: "blocks" };
    expect(await relation.json()).toMatchObject({ relation: created });
    expect(await (await checked(s.request, `/issues/${second.id}/relations`)).json()).toMatchObject(
      {
        relations: [created],
        nextCursor: null,
      },
    );
    const removed = await written(
      s,
      `${relationsPath}/${second.id}/blocks`,
      "DELETE",
      204,
      "issue.relation_removed",
    );
    expect(await removed.text()).toBe("");
  });

  it("reads sessions, filters activities, and reads only the recipient's inbox", async () => {
    const s = fixture();
    const issue = s.issue();
    const directive = s.board.addComment({ issueId: issue.id, body: "Investigate" }, s.meta);
    const session = s.newSession(issue.id, directive.id);
    const normal = s.board.addActivity({
      sessionId: session.id,
      authorId: s.workerId,
      type: "thought",
      body: "Started",
    });
    const ephemeral = s.board.addActivity({
      sessionId: session.id,
      authorId: s.workerId,
      type: "thought",
      body: "Progress",
      ephemeral: true,
    });
    const mentions = s.board.recordMentions(
      issue.id,
      directive.id,
      [s.ownerId, s.workerId],
      s.meta,
    );
    const outsiderIssue = s.issue(
      { projectId: s.secondProject.id },
      {
        ...s.meta,
        actor: { kind: "human", id: s.outsider.id },
      },
    );
    s.board.recordMentions(outsiderIssue.id, null, [s.ownerId]);

    const path = `/sessions/${session.id}`;
    const current = { ...session, lastActivityAt: s.clock.iso() };
    expect(await (await checked(s.request, `/issues/${issue.id}/sessions`)).json()).toEqual({
      sessions: [current],
      nextCursor: null,
    });
    expect(await (await checked(s.request, path)).json()).toEqual({ session: current });
    expect(await (await checked(s.request, `${path}/activities`)).json()).toEqual({
      activities: [normal],
      nextCursor: null,
    });
    expect(
      await (await checked(s.request, `${path}/activities?includeEphemeral=true`)).json(),
    ).toEqual({ activities: [normal, ephemeral], nextCursor: null });
    expect(await (await checked(s.request, `/issues/${issue.id}/mentions`)).json()).toEqual({
      mentions,
      nextCursor: null,
    });
    expect(await (await checked(s.request, `/projects/${s.projectId}/inbox`)).json()).toEqual({
      mentions: mentions.filter(({ actorId }) => actorId === s.ownerId),
      nextCursor: null,
    });
    expect((await s.request(`${path}/activities`, "POST", {})).status).toBe(404);
  });

  it("combines recipient mentions and open project work waiting for a person", async () => {
    const s = fixture();
    const requestCard = (projectId: string, title: string, issueId: string | null) => {
      const thread = s.board.createThread({
        projectId,
        title,
        goal: "Review the work.",
        orchestratorId: s.engine.system.id,
        openEventId: s.engine.ids.next("evt"),
      });
      return s.board.createDecision({
        id: s.engine.ids.next("dec"),
        threadId: thread.id,
        issueId,
        request: {
          question: "Continue?",
          options: [
            { label: "Yes", consequence: "Continue." },
            { label: "No", consequence: "Pause." },
          ],
          recommended: 0,
        },
        requestEventId: s.engine.ids.next("evt"),
      });
    };
    const issue = s.issue();
    const comment = s.board.addComment({ issueId: issue.id, body: "Investigate" }, s.meta);
    const [mention] = s.board.recordMentions(issue.id, comment.id, [s.ownerId], s.meta);
    s.clock.advance(1_000);
    const session = s.newSession(issue.id, comment.id);
    const card = requestCard(s.projectId, "Thread only", null);
    const other = s.issue({ projectId: s.secondProject.id });
    const outsideCard = requestCard(s.secondProject.id, "Outsider thread", other.id);
    const outside = s.newSession(other.id, comment.id);
    const dormant = s.newSession(issue.id, comment.id);
    const move = (
      id: string,
      state: "active" | "awaitingInput" | "stale",
      projectId = s.projectId,
    ) => s.board.setSessionState(id, state, { ...s.meta, projectId });
    s.clock.advance(1_000);
    s.board.addActivity({
      sessionId: session.id,
      authorId: s.workerId,
      type: "elicitation",
      body: "Which format should I use?\nUnneeded follow-up detail.",
    });
    move(session.id, "awaitingInput");
    move(outside.id, "awaitingInput", s.secondProject.id);
    move(dormant.id, "stale");
    const path = `/projects/${s.projectId}/inbox?view=all`;
    const initial = await (await checked(s.request, path)).json();
    expect(initial.items).toHaveLength(3);
    expect(initial.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: mention?.id,
          kind: "mention",
          issue: { id: issue.id, title: issue.title, key: `APP-${issue.number}` },
          commentId: comment.id,
        }),
        expect.objectContaining({
          id: card.id,
          kind: "decision",
          issue: null,
          threadTitle: "Thread only",
        }),
        expect.objectContaining({
          id: session.id,
          kind: "blocked_session",
          reason: "Which format should I use?",
        }),
      ]),
    );
    expect(JSON.stringify(initial)).not.toContain(outsideCard.id);
    expect((await s.request(path, "GET", undefined, s.visitorToken)).status).toBe(403);
    const first = await (await checked(s.request, `${path}&limit=1`)).json();
    expect(first.items).toMatchObject([{ kind: "blocked_session", id: session.id }]);
    expect(typeof first.nextCursor).toBe("string");
    move(session.id, "active");
    const next = await (
      await checked(s.request, `${path}&limit=1&cursor=${encodeURIComponent(first.nextCursor)}`)
    ).json();
    expect(next.items).toMatchObject([{ kind: "decision", id: card.id }]);
    expect(typeof next.nextCursor).toBe("string");
    s.board.answerDecision(card.id, 0, s.ownerId, "principal");
    const last = await (
      await checked(s.request, `${path}&limit=1&cursor=${encodeURIComponent(next.nextCursor)}`)
    ).json();
    expect(last.items).toMatchObject([{ kind: "mention", id: mention?.id }]);
    expect(last.nextCursor).toBeNull();
    const malformed = Buffer.from(JSON.stringify([card.createdAt, "mention", card.id])).toString(
      "base64url",
    );
    await checked(s.request, `${path}&cursor=not-an-inbox-cursor`, "GET", 400);
    await checked(s.request, `${path}&cursor=${malformed}`, "GET", 400);
    expect((await (await checked(s.request, path)).json()).items).toMatchObject([
      { kind: "mention" },
    ]);
  });

  it("reads only bounded source pages and preserves exhaustive Inbox ordering", async () => {
    const s = fixture();
    const issue = s.issue();
    const thread = s.board.createThread({
      projectId: s.projectId,
      title: "Inbox review",
      goal: "Review all three sources.",
      orchestratorId: s.engine.system.id,
      openEventId: s.engine.ids.next("evt"),
    });
    const expected: { createdAt: string; kind: string; id: string }[] = [];
    // After the first 7 merged rows there must still be at least 32 per source.
    for (let i = 0; i < 40; i++) {
      // Groups share a timestamp across kinds and IDs; exercise all tiebreakers.
      if (i % 4 === 0) s.clock.advance(1_000);
      const comment = s.board.addComment({ issueId: issue.id, body: "Review this entry." }, s.meta);
      const [mention] = s.board.recordMentions(issue.id, comment.id, [s.ownerId], s.meta);
      if (mention === undefined) throw new Error("missing mention fixture");
      expected.push({ createdAt: mention.createdAt, kind: "mention", id: mention.id });
      const card = s.board.createDecision({
        id: s.engine.ids.next("dec"),
        threadId: thread.id,
        issueId: issue.id,
        request: {
          question: "Continue?",
          options: [
            { label: "Yes", consequence: "Continue." },
            { label: "No", consequence: "Pause." },
          ],
          recommended: 0,
        },
        requestEventId: s.engine.ids.next("evt"),
      });
      expected.push({ createdAt: card.createdAt, kind: "decision", id: card.id });
      const session = s.newSession(issue.id, comment.id);
      const elicitationAt = s.clock.iso();
      if (i % 2 === 0) {
        s.board.addActivity({
          sessionId: session.id,
          authorId: s.workerId,
          type: "elicitation",
          body: "Choose a format.",
        });
      }
      if (i === 0) s.clock.advance(500);
      s.board.setSessionState(session.id, "awaitingInput", {
        ...s.meta,
        projectId: s.projectId,
      });
      expected.push({
        createdAt: i % 2 === 0 ? elicitationAt : s.clock.iso(),
        kind: "blocked_session",
        id: session.id,
      });
    }
    expected.sort(
      (a, b) =>
        b.createdAt.localeCompare(a.createdAt) ||
        b.kind.localeCompare(a.kind) ||
        b.id.localeCompare(a.id),
    );
    const mentions = vi.spyOn(s.board, "pageInboxMentions");
    const decisions = vi.spyOn(s.board, "pageInboxDecisions");
    const sessions = vi.spyOn(s.board, "pageInboxWaitingSessions");
    const legacy = vi.spyOn(s.board, "listInboxMentions");
    const issueReads = vi.spyOn(s.board, "getIssue");
    const threadReads = vi.spyOn(s.board, "getThread");
    const evidenceReads = vi.spyOn(s.board, "latestInboxElicitation");
    const path = `/projects/${s.projectId}/inbox?view=all`;

    await checked(s.request, `${path}&cursor=not-an-inbox-cursor`, "GET", 400);
    for (const read of [
      mentions,
      decisions,
      sessions,
      legacy,
      issueReads,
      threadReads,
      evidenceReads,
    ]) {
      expect(read).not.toHaveBeenCalled();
    }
    const first = await (await checked(s.request, `${path}&limit=7`)).json();
    expect(first.items).toHaveLength(7);
    for (const source of [mentions, decisions, sessions]) {
      expect(source).toHaveBeenCalledTimes(1);
      expect(source.mock.results[0]?.value).toHaveLength(8);
    }
    expect(issueReads).toHaveBeenCalledTimes(7);
    expect(threadReads).toHaveBeenCalledTimes(
      first.items.filter((row: { kind: string }) => row.kind === "decision").length,
    );
    expect(evidenceReads).toHaveBeenCalledTimes(
      first.items.filter((row: { kind: string }) => row.kind === "blocked_session").length,
    );
    expect(legacy).not.toHaveBeenCalled();

    type Key = (typeof expected)[number];
    const rows: Key[] = first.items;
    const cursors = new Set<string>();
    let cursor: string | null = first.nextCursor;
    while (cursor !== null) {
      expect(cursors.has(cursor)).toBe(false);
      cursors.add(cursor);
      const page = await (
        await checked(s.request, `${path}&limit=31&cursor=${encodeURIComponent(cursor)}`)
      ).json();
      expect(page.items.length).toBeLessThanOrEqual(31);
      rows.push(...page.items);
      cursor = page.nextCursor;
      expect(rows.length).toBeLessThanOrEqual(expected.length);
    }
    expect(cursors.size).toBeGreaterThan(1);
    expect(rows.map(({ createdAt, kind, id }) => ({ createdAt, kind, id }))).toEqual(expected);
    expect(new Set(rows.map(({ id }) => id)).size).toBe(expected.length);
    for (const source of [mentions, decisions, sessions]) {
      expect(source).toHaveBeenCalledTimes(cursors.size + 1);
      expect(source.mock.results[1]?.value).toHaveLength(32);
      for (const result of source.mock.results) expect(result.value.length).toBeLessThanOrEqual(32);
    }
  });

  it("opens and reuses Worker sessions when the issue delegate actually changes", async () => {
    const s = fixture();
    const response = await checked(s.request, `/projects/${s.projectId}/issues`, "POST", 201, {
      title: "Delegated issue",
      description: "Use this issue body as the directive.",
      delegateId: s.workerId,
    });
    const { issue, dispatch } = (await response.json()) as {
      issue: { id: string };
      dispatch: { status: string; sessionId: string };
    };
    const path = `/issues/${issue.id}`;
    const session = s.board.listSessions(issue.id)[0];
    if (session === undefined) throw new Error("Missing delegated session.");
    expect(dispatch).toEqual({ status: "started", sessionId: session.id });
    expect(session).toMatchObject({
      workerId: s.workerId,
      trigger: "delegate",
      directiveCommentId: null,
    });
    expect(s.workers.started).toEqual([
      expect.objectContaining({
        sessionId: session?.id,
        directive: "Use this issue body as the directive.",
      }),
    ]);
    expect(s.board.listComments(issue.id)).toEqual([]);
    const noChange = await checked(s.request, path, "PATCH", 200, { delegateId: s.workerId });
    expect(await noChange.json()).not.toHaveProperty("dispatch");
    await checked(s.request, path, "PATCH", 200, { delegateId: null });
    expect(s.workers.prompted).toEqual([]);
    const prompt = vi.spyOn(s.workers, "prompt");
    const prompted = await checked(s.request, path, "PATCH", 200, {
      delegateId: s.workerId,
      description: "Use the updated issue body.",
    });
    expect(await prompted.json()).toMatchObject({
      dispatch: { status: "prompted", sessionId: session.id },
    });
    expect(s.board.listActivities(session.id)).toMatchObject([
      { type: "prompt", authorId: s.ownerId, body: "Use this issue body as the directive." },
    ]);
    expect(s.workers.started).toHaveLength(1);
    expect(s.workers.prompted).toEqual([
      { sessionId: session?.id, text: "Use the updated issue body." },
    ]);
    expect(prompt).toHaveBeenCalledWith(session.id, "Use the updated issue body.", {
      requireRuntime: true,
      fingerprint: expect.stringMatching(/^[0-9a-f]{64}$/u),
      attemptId: s.engine.log.list({
        projectId: s.projectId,
        types: ["session.prompt_attempted"],
        sessionId: session.id,
        latest: 1,
      })[0]?.line.id,
    });
    expect(s.board.listSessions(issue.id)).toHaveLength(1);

    const another = s.issue({ description: "Start on this issue." });
    await checked(s.request, `/issues/${another.id}`, "PATCH", 200, { delegateId: s.workerId });
    expect(s.board.listSessions(another.id)).toHaveLength(1);
  });

  it.each(["POST", "PATCH"])(
    "%s returns the committed issue when the unconnected gateway confirms a rejected start",
    async (method) => {
      const s = fixture();
      const before = method === "PATCH" ? s.issue({ description: "Earlier body." }) : undefined;
      const path =
        before === undefined ? `/projects/${s.projectId}/issues` : `/issues/${before.id}`;
      const gateway = vi.spyOn(s.workers, "start").mockImplementationOnce(unconnectedWorkers.start);
      const directive = "Keep the initial directive.";
      const response = await checked(s.request, path, method, method === "POST" ? 201 : 200, {
        ...(method === "POST" ? { title: "Delegated issue" } : {}),
        description: directive,
        delegateId: s.workerId,
      });
      const { issue, dispatch } = (await response.json()) as {
        issue: { id: string; delegateId: string; description: string };
        dispatch: unknown;
      };
      expect(issue).toMatchObject({ delegateId: s.workerId, description: directive });
      const issuePath = `/issues/${issue.id}`;
      expect(await (await checked(s.request, issuePath)).json()).toEqual({ issue });
      const failed = s.board.listSessions(issue.id)[0];
      if (failed === undefined) throw new Error("Missing recorded failed start.");
      expect(dispatch).toEqual({
        status: "failed",
        sessionId: failed.id,
        error: { code: "upstream", message: "The Worker could not start." },
      });
      expect(failed.state).toBe("error");
      expect(failed.finalizedAt).not.toBeNull();
      expect(s.board.listActivities(failed.id)).toMatchObject([
        { type: "prompt", body: directive, authorId: s.ownerId },
      ]);
      expect(
        s.engine.log.list({ types: ["session.start_rejected"] }).map(({ line }) => line.payload),
      ).toEqual([{ issueId: issue.id, sessionId: failed.id }]);

      const retry = await checked(s.request, issuePath, "PATCH", 200, {
        delegateId: s.workerId,
        description: "Updated directive.",
      });
      const next = s.board.listSessions(issue.id)[1];
      if (next === undefined) throw new Error("Missing retry session.");
      expect(await retry.json()).toMatchObject({
        dispatch: { status: "started", sessionId: next.id },
      });
      expect(s.board.listActivities(failed.id)).toMatchObject([{ body: directive }]);
      expect(s.board.listActivities(next.id)).toMatchObject([
        { type: "prompt", body: "Updated directive.", authorId: s.ownerId },
      ]);

      s.board.setSessionState(next.id, "complete", { ...s.meta, projectId: s.projectId });
      s.board.finalizeSession(next.id, { ...s.meta, projectId: s.projectId });
      const again = await checked(s.request, issuePath, "PATCH", 200, { delegateId: s.workerId });
      expect(await again.json()).not.toHaveProperty("dispatch");
      expect(gateway).toHaveBeenCalledTimes(2);
      expect(s.board.listSessions(issue.id)).toHaveLength(2);
    },
  );

  it("retries a durably rejected follow-up exactly once without opening another session", async () => {
    const s = fixture();
    const before = s.issue({ description: "Initial directive." });
    const path = `/issues/${before.id}`;
    await checked(s.request, path, "PATCH", 200, { delegateId: s.workerId });
    await checked(s.request, path, "PATCH", 200, { delegateId: null });
    const session = s.board.listSessions(before.id)[0];
    if (session === undefined) throw new Error("Missing open session.");
    const prompt = vi.spyOn(s.workers, "prompt").mockImplementationOnce(unconnectedWorkers.prompt);
    const input = { delegateId: s.workerId, description: "Follow-up directive." };

    const first = await checked(s.request, path, "PATCH", 200, input);
    expect(await first.json()).toMatchObject({
      issue: { id: before.id, delegateId: s.workerId, description: input.description },
      dispatch: {
        status: "failed",
        sessionId: session.id,
        error: {
          code: "upstream",
          message: "The Worker did not accept the prompt.",
        },
      },
    });
    const [attempt, rejected] = s.engine.log
      .list({
        types: ["session.prompt_attempted", "session.prompt_rejected"],
      })
      .map(({ line }) => line);
    expect(rejected).toMatchObject({
      type: "session.prompt_rejected",
      causedBy: attempt?.id,
      payload: { issueId: before.id, sessionId: session.id },
    });
    expect(rejected?.payload).toEqual({ issueId: before.id, sessionId: session.id });

    const retries = await Promise.all([
      checked(s.request, path, "PATCH", 200, input),
      checked(s.request, path, "PATCH", 200, input),
    ]);
    const bodies = await Promise.all(retries.map((response) => response.json()));
    expect(bodies.map((body) => body.dispatch).filter(Boolean)).toEqual([
      { status: "prompted", sessionId: session.id },
    ]);
    const repeated = await checked(s.request, path, "PATCH", 200, input);
    expect(await repeated.json()).not.toHaveProperty("dispatch");
    expect(prompt.mock.calls).toEqual([
      [session.id, input.description, expect.objectContaining({ requireRuntime: true })],
      [session.id, input.description, expect.objectContaining({ requireRuntime: true })],
    ]);
    expect(s.workers.started).toHaveLength(1);
    expect(s.board.listSessions(before.id)).toHaveLength(1);
    expect(s.board.listActivities(session.id)).toMatchObject([
      { type: "prompt", body: "Initial directive." },
    ]);
  });

  it.each(["current format", "legacy format"] as const)(
    "does not retry unchanged delegation after a %s mention refusal",
    async (format) => {
      const s = fixture();
      const issue = s.issue({ description: "Fixture delegated directive." });
      const path = `/issues/${issue.id}`;
      const patch = { delegateId: s.workerId };
      await checked(s.request, path, "PATCH", 200, patch);
      const session = s.board.listSessions(issue.id)[0];
      if (session === undefined) throw new Error("Missing fixture session");
      const prompt = vi
        .spyOn(s.workers, "prompt")
        .mockImplementationOnce(unconnectedWorkers.prompt);
      if (format === "legacy format") {
        const append = s.engine.log.append.bind(s.engine.log);
        vi.spyOn(s.engine.log, "append").mockImplementation((event) => {
          if (event.type === "session.prompt_attempted" && event.payload.source === "mention") {
            const { source: _source, ...payload } = event.payload;
            return append({ ...event, payload });
          }
          return append(
            event.type === "session.prompt_refused"
              ? { ...event, type: "session.prompt_rejected" }
              : event,
          );
        });
      }
      const response = await checked(s.request, `${path}/comments`, "POST", 201, {
        body: "@worker fixture mention",
      });
      expect(await response.json()).toMatchObject({
        mentionDispatches: [{ status: "failed", sessionId: session.id }],
      });
      expect(
        s.engine.log.list({
          types: [
            format === "legacy format" ? "session.prompt_rejected" : "session.prompt_refused",
          ],
        }),
      ).toHaveLength(1);
      const repeated = await checked(s.request, path, "PATCH", 200, patch);
      expect(await repeated.json()).not.toHaveProperty("dispatch");
      expect(prompt).toHaveBeenCalledOnce();
    },
  );

  it.each(["unknown", "not recorded"] as const)(
    "does not retry a follow-up whose refusal is %s",
    async (mode) => {
      const s = fixture();
      const before = s.issue({ description: "Initial directive." });
      const path = `/issues/${before.id}`;
      await checked(s.request, path, "PATCH", 200, { delegateId: s.workerId });
      await checked(s.request, path, "PATCH", 200, { delegateId: null });
      const prompt = vi.spyOn(s.workers, "prompt");
      const diagnostic = "Private synthetic context.";
      if (mode === "unknown") prompt.mockRejectedValueOnce(new ToolFailure("timeout", diagnostic));
      else {
        prompt.mockImplementationOnce(unconnectedWorkers.prompt);
        const append = s.engine.log.append.bind(s.engine.log);
        vi.spyOn(s.engine.log, "append").mockImplementation((event) => {
          if (event.type === "session.prompt_rejected") throw new Error(diagnostic);
          return append(event);
        });
        vi.spyOn(console, "error").mockImplementation(() => {});
      }
      const input = { delegateId: s.workerId, description: "Follow-up directive." };
      const failed = await (await checked(s.request, path, "PATCH", 200, input)).json();
      expect(failed).toMatchObject({
        dispatch:
          mode === "unknown"
            ? {
                status: "unknown",
                error: {
                  code: "timeout",
                  message: "The engine could not confirm whether the Worker accepted the prompt.",
                },
              }
            : {
                status: "failed",
                error: { code: "upstream", message: "The Worker did not accept the prompt." },
              },
      });
      expect(JSON.stringify(failed)).not.toContain(diagnostic);
      expect(s.engine.log.list({ types: ["session.prompt_rejected"] })).toEqual([]);
      const repeated = await checked(s.request, path, "PATCH", 200, input);
      expect(await repeated.json()).not.toHaveProperty("dispatch");
      expect(prompt).toHaveBeenCalledOnce();
      expect(s.board.listSessions(before.id)).toHaveLength(1);
    },
  );

  it("retries the same delegate PATCH only after exact queued refusal evidence survives its audit failure", async () => {
    const s = fixture();
    const issue = s.issue({ description: "Initial directive." });
    const path = `/issues/${issue.id}`;
    await checked(s.request, path, "PATCH", 200, { delegateId: s.workerId });
    await checked(s.request, path, "PATCH", 200, { delegateId: null });
    const patch = { delegateId: s.workerId, description: "Follow-up directive." };
    const gateway: WorkerGateway = s.workers;
    const prompt = vi.spyOn(gateway, "prompt");
    const accepted = await (await checked(s.request, path, "PATCH", 200, patch)).json();
    expect(accepted).toMatchObject({ dispatch: { status: "prompted" } });
    const sessionId = accepted.dispatch.sessionId;
    const attempt = prompt.mock.calls[0]?.[2]?.attemptId;
    if (typeof attempt !== "string") throw new Error("Missing delegate attempt");
    const proof = {
      projectId: s.projectId,
      threadId: issue.threadId,
      trust: "relay" as const,
      type: "session.prompt_refused",
      causedBy: attempt,
      payload: { issueId: issue.id, sessionId, reason: "repeated_failure" },
    };
    s.engine.log.append({ ...proof, actor: { kind: "human", id: s.ownerId } });
    const unproven = await (await checked(s.request, path, "PATCH", 200, patch)).json();
    expect(unproven).not.toHaveProperty("dispatch");
    expect(prompt).toHaveBeenCalledOnce();
    s.engine.log.append({ ...proof, actor: { kind: "worker", id: s.workerId } });
    // The normal rejection audit/activity were not saved; the separate
    // exact Worker proof is enough to make a new, authored retry.
    expect(s.engine.log.list({ types: ["session.prompt_rejected"] })).toEqual([]);
    const retried = await (await checked(s.request, path, "PATCH", 200, patch)).json();
    expect(retried).toMatchObject({ dispatch: { status: "prompted", sessionId } });
    expect(prompt).toHaveBeenCalledTimes(2);
    const nextAttempt = prompt.mock.calls[1]?.[2]?.attemptId;
    expect(nextAttempt).toEqual(expect.any(String));
    expect(nextAttempt).not.toBe(attempt);
    expect(
      s.engine.log.list({
        projectId: s.projectId,
        issueId: issue.id,
        sessionId,
        types: ["session.prompt_attempted"],
        latest: 1,
      })[0]?.line.id,
    ).toBe(nextAttempt);
  });

  it.each(["", "   "] as const)(
    "rejects a blank existing-session follow-up before committing (%j)",
    async (description) => {
      const s = fixture();
      const before = s.issue({ description: "Initial directive." });
      const path = `/issues/${before.id}`;
      await checked(s.request, path, "PATCH", 200, { delegateId: s.workerId });
      await checked(s.request, path, "PATCH", 200, { delegateId: null });
      const prompt = vi.spyOn(s.workers, "prompt");
      const count = s.engine.log.list().length;
      await error(
        await s.request(path, "PATCH", {
          delegateId: s.workerId,
          title: "Must not be committed",
          description,
        }),
        400,
        "invalid_input",
        path,
      );
      expect(s.board.getIssue(before.id)).toMatchObject({
        title: before.title,
        delegateId: null,
        description: before.description,
      });
      expect(s.engine.log.list()).toHaveLength(count);
      expect(prompt).not.toHaveBeenCalled();
      expect(s.board.listSessions(before.id)).toHaveLength(1);
    },
  );

  it("does not retry an unconfirmed start or expose gateway error detail", async () => {
    const s = fixture();
    const before = s.issue({ description: "Work from the description." });
    const path = `/issues/${before.id}`;
    const detail = "Private gateway diagnostics must not leave the engine.";
    const gateway = vi
      .spyOn(s.workers, "start")
      .mockRejectedValueOnce(new ToolFailure("timeout", detail));

    const response = await checked(s.request, path, "PATCH", 200, { delegateId: s.workerId });
    const body = await response.json();
    const failed = s.board.listSessions(before.id)[0];
    expect(body).toMatchObject({
      issue: { id: before.id, delegateId: s.workerId },
      dispatch: {
        status: "unknown",
        sessionId: failed?.id,
        error: {
          code: "timeout",
          message: "The engine could not confirm whether the Worker started.",
        },
      },
    });
    expect(JSON.stringify(body)).not.toContain(detail);
    expect(s.engine.log.list({ types: ["session.start_rejected"] })).toEqual([]);
    if (failed === undefined) throw new Error("Missing unconfirmed session.");
    expect(failed).toMatchObject({ state: "pending", finalizedAt: null });
    expect(
      s.engine.log.list({ types: ["session.start_unknown"] }).map(({ line }) => line.payload),
    ).toEqual([{ issueId: before.id, sessionId: failed.id }]);
    expect(s.board.countSessions(s.workerId, OPEN_SESSION_STATES)).toBe(1);
    const retry = await checked(s.request, path, "PATCH", 200, { delegateId: s.workerId });
    expect(await retry.json()).not.toHaveProperty("dispatch");
    expect(gateway).toHaveBeenCalledOnce();
    expect(s.board.listSessions(before.id)).toHaveLength(1);

    const other = s.issue({ description: "Another worker task." });
    const queued = s.issue({ description: "Wait for a slot." });
    await checked(s.request, `/issues/${other.id}`, "PATCH", 200, { delegateId: s.workerId });
    const blocked = await checked(s.request, `/issues/${queued.id}`, "PATCH", 200, {
      delegateId: s.workerId,
    });
    expect(await blocked.json()).toMatchObject({ dispatch: { status: "pending" } });
    expect(gateway).toHaveBeenCalledTimes(2);
    s.board.setSessionState(failed.id, "canceled", { ...s.meta, projectId: s.projectId });
    s.board.finalizeSession(failed.id, { ...s.meta, projectId: s.projectId });
    expect(s.board.countSessions(s.workerId, OPEN_SESSION_STATES)).toBe(2);
    expect(gateway).toHaveBeenCalledTimes(2);
  });

  it.each([false, true])(
    "masks the first activity and its API and event copies while preserving the Worker directive (rejected=%s)",
    async (rejected) => {
      const s = fixture();
      const syntheticSecret = ["AKIA", "ABCDEFGHIJKLMNOP"].join("");
      const directive = `Use the test credential ${syntheticSecret} in the fixture.`;
      const issue = s.issue({ description: directive });
      const start = vi.spyOn(s.workers, "start");
      if (rejected) start.mockImplementationOnce(unconnectedWorkers.start);

      const response = await checked(s.request, `/issues/${issue.id}`, "PATCH", 200, {
        delegateId: s.workerId,
      });
      expect(await response.json()).toMatchObject({
        dispatch: { status: rejected ? "failed" : "started" },
      });
      const session = s.board.listSessions(issue.id)[0];
      if (session === undefined) throw new Error("Missing delegated session.");
      expect(start).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ sessionId: session.id, directive }),
      );
      expect(s.board.getIssue(issue.id)?.description).toBe(directive);
      const activities = s.board.listActivities(session.id);
      expect(activities).toMatchObject([
        { type: "prompt", body: "Use the test credential <SECRET> in the fixture." },
      ]);
      const records = s.engine.log.list({ types: ["activity.created"] }).map(({ line }) => line);
      expect(records).toMatchObject([{ payload: { issueId: issue.id, activity: activities[0] } }]);
      const api = await (await checked(s.request, `/sessions/${session.id}/activities`)).json();
      expect(api).toEqual({ activities, nextCursor: null });
      expect(JSON.stringify({ activities, records, api })).not.toContain(syntheticSecret);
    },
  );

  it("uses monotonic session IDs when the wall clock moves backwards before a successful retry", async () => {
    const s = fixture();
    const issue = s.issue({ description: "Initial directive." });
    const path = `/issues/${issue.id}`;
    const start = vi.spyOn(s.workers, "start").mockImplementationOnce(unconnectedWorkers.start);

    const rejected = await (
      await checked(s.request, path, "PATCH", 200, { delegateId: s.workerId })
    ).json();
    expect(rejected.dispatch.status).toBe("failed");
    const first = s.board.getSession(rejected.dispatch.sessionId);
    s.clock.advance(-1000);
    const accepted = await (
      await checked(s.request, path, "PATCH", 200, { delegateId: s.workerId })
    ).json();
    expect(accepted.dispatch.status).toBe("started");
    const latest = s.board.getSession(accepted.dispatch.sessionId);
    if (first === undefined || latest === undefined) throw new Error("Missing fixture sessions.");
    expect(latest.id > first.id).toBe(true);
    expect(latest.createdAt < first.createdAt).toBe(true);

    const repeated = await checked(s.request, path, "PATCH", 200, { delegateId: s.workerId });
    expect(await repeated.json()).not.toHaveProperty("dispatch");
    expect(start).toHaveBeenCalledTimes(2);
    expect(s.workers.prompted).toEqual([]);
  });

  it("releases the confirmed-rejection lease even if recording the retry marker fails", async () => {
    const s = fixture();
    const gateway = vi.spyOn(s.workers, "start").mockImplementationOnce(unconnectedWorkers.start);
    const append = s.engine.log.append.bind(s.engine.log);
    vi.spyOn(s.engine.log, "append").mockImplementation((event) => {
      if (event.type === "session.start_rejected") throw new Error("Fixture persistence failure");
      return append(event);
    });
    const diagnostic = vi.spyOn(console, "error").mockImplementation(() => {});

    const response = await checked(s.request, `/projects/${s.projectId}/issues`, "POST", 201, {
      title: "Committed before dispatch",
      delegateId: s.workerId,
    });
    const { issue, dispatch } = (await response.json()) as {
      issue: { id: string };
      dispatch: unknown;
    };
    const session = s.board.listSessions(issue.id)[0];
    expect(s.board.getIssue(issue.id)).toBeDefined();
    expect(session).toMatchObject({ state: "error", finalizedAt: expect.any(String) });
    expect(s.board.countSessions(s.workerId, OPEN_SESSION_STATES)).toBe(0);
    expect(
      s.engine.log
        .list({ types: ["session.updated", "session.finalized"] })
        .map(({ line }) => line.type),
    ).toEqual(["session.updated", "session.finalized"]);
    expect(dispatch).toEqual({
      status: "failed",
      sessionId: session?.id,
      error: { code: "upstream", message: "The Worker could not start." },
    });
    expect(s.engine.log.list({ types: ["session.start_rejected"] })).toEqual([]);
    expect(diagnostic).toHaveBeenCalledExactlyOnceWith(
      "The engine could not record the Worker start outcome.",
    );

    const retry = await checked(s.request, `/issues/${issue.id}`, "PATCH", 200, {
      delegateId: s.workerId,
    });
    expect(await retry.json()).toMatchObject({ dispatch: { status: "started" } });
    expect(gateway).toHaveBeenCalledTimes(2);
    expect(s.board.listIssues(s.projectId)).toHaveLength(1);
    expect(s.board.listSessions(issue.id)).toHaveLength(2);
  });

  it("persists an empty initial directive before dispatch and does not retry an in-flight start", async () => {
    const s = fixture();
    const before = s.issue();
    const path = `/issues/${before.id}`;
    let signal = () => {};
    const started = new Promise<void>((resolve) => {
      signal = resolve;
    });
    let release = () => {};
    const wait = new Promise<void>((resolve) => {
      release = resolve;
    });
    const gateway = vi.spyOn(s.workers, "start").mockImplementationOnce(async () => {
      signal();
      await wait;
    });
    const pending = Promise.resolve(s.request(path, "PATCH", { delegateId: s.workerId }));
    try {
      await Promise.race([
        started,
        pending.then(async (response) => {
          throw new Error(
            `PATCH finished before Worker start (HTTP ${response.status}): ${await response.clone().text()}`,
          );
        }),
      ]);
      const session = s.board.listSessions(before.id)[0];
      if (session === undefined) throw new Error("Missing pending session.");
      expect(gateway).toHaveBeenCalledWith(expect.objectContaining({ directive: "" }));
      expect(s.board.listActivities(session.id)).toMatchObject([
        { type: "prompt", body: "", authorId: s.ownerId },
      ]);
      expect(session.state).toBe("pending");

      const repeated = await checked(s.request, path, "PATCH", 200, { delegateId: s.workerId });
      expect(await repeated.json()).not.toHaveProperty("dispatch");
      expect(gateway).toHaveBeenCalledOnce();
      expect(s.board.listSessions(before.id)).toHaveLength(1);
    } finally {
      release();
      await pending.catch(() => undefined);
    }
    const response = await pending;
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ dispatch: { status: "started" } });
  });

  it("rolls back the issue and session and never starts a Worker if its first prompt cannot be saved", async () => {
    const s = fixture();
    const path = `/projects/${s.projectId}/issues`;
    const first = vi.spyOn(s.board, "addActivity").mockImplementationOnce(() => {
      throw new ToolFailure("upstream", "The first activity could not be saved.");
    });
    const start = vi.spyOn(s.workers, "start");
    await error(
      await s.request(path, "POST", {
        title: "Atomic delegated issue",
        description: "Plan first.",
        delegateId: s.workerId,
      }),
      502,
      "upstream",
      path,
    );
    expect(first).toHaveBeenCalledOnce();
    expect(start).not.toHaveBeenCalled();
    expect(s.board.listIssues(s.projectId)).toEqual([]);
    expect(
      s.engine.log.list({ types: ["issue.created", "session.created", "activity.created"] }),
    ).toEqual([]);
  });

  it("blocks canceled and duplicate status types while a pull request link remains", async () => {
    const s = fixture();
    const team = s.board.createTeam(
      { projectId: s.projectId, key: "EXTRA", name: "Extra" },
      s.meta,
    );
    const row = s.issue({ teamId: team.id });
    const canceled = s.board
      .listStatuses(s.projectId, team.id)
      .filter(({ type }) => type === "canceled");
    expect(canceled).toHaveLength(2);
    const link = s.board.upsertLink(
      row.id,
      { kind: "pull_request", relation: "links", url: "https://example.test/repo/pull/7" },
      s.meta,
    );
    const path = `/issues/${row.id}`;
    for (const target of canceled) {
      await error(
        await s.request(path, "PATCH", { statusId: target.id }),
        400,
        "invalid_input",
        path,
      );
      expect(s.board.getIssue(row.id)?.statusId).toBe(row.statusId);
    }
    await checked(s.request, `/links/${link.id}`, "DELETE", 204);
    const target = canceled[0];
    if (target === undefined) throw new Error("missing fixture status");
    await checked(s.request, `${path}/status`, "PATCH", 200, { statusId: target.id });
    expect(s.board.getIssue(row.id)?.statusId).toBe(target.id);
  });

  it("passes cursor and limit to activity storage and rejects an out-of-scope cursor", async () => {
    const s = fixture();
    const issue = s.issue();
    const comment = s.board.addComment({ issueId: issue.id, body: "Review" }, s.meta);
    const session = s.newSession(issue.id, comment.id);
    const other = s.newSession(issue.id, comment.id);
    const thought = (sessionId: string, body: string, ephemeral = false) =>
      s.board.addActivity({
        sessionId,
        type: "thought",
        body,
        authorId: s.workerId,
        ...(ephemeral ? { ephemeral } : {}),
      });
    const first = thought(session.id, "First");
    const hidden = thought(session.id, "Hidden", true);
    const last = thought(session.id, "Last");
    const foreign = thought(other.id, "From another session");
    const page = `/sessions/${session.id}/activities?limit=1`;
    expect(await (await checked(s.request, page)).json()).toEqual({
      activities: [first],
      nextCursor: first.id,
    });
    expect(await (await checked(s.request, `${page}&cursor=${first.id}`)).json()).toEqual({
      activities: [last],
      nextCursor: null,
    });
    await error(await s.request(`${page}&cursor=${hidden.id}`), 400, "invalid_input", page);
    await error(await s.request(`${page}&cursor=${foreign.id}`), 400, "invalid_input", page);
  });

  it("pages documents and links at their storage scope", async () => {
    const s = fixture();
    const first = s.doc();
    const last = s.doc();
    const foreignDoc = s.board.createDocument(
      { projectId: s.secondProject.id, title: "Other", body: "Other." },
      { ...s.meta, actor: { id: s.outsider.id, kind: "human" } },
    );
    const docs = `/projects/${s.projectId}/documents?limit=1`;
    expect(await (await checked(s.request, docs)).json()).toEqual({
      documents: [first],
      nextCursor: first.id,
    });
    expect(await (await checked(s.request, `${docs}&cursor=${first.id}`)).json()).toEqual({
      documents: [last],
      nextCursor: null,
    });
    await error(await s.request(`${docs}&cursor=${foreignDoc.id}`), 400, "invalid_input", docs);

    const issue = s.issue();
    const link = s.link(issue.id);
    const lastLink = s.board.upsertLink(
      issue.id,
      { kind: "url", url: "https://example.test/second", relation: "links" },
      s.meta,
    );
    const foreign = s.issue();
    s.link(foreign.id);
    s.board.upsertLink(
      foreign.id,
      { kind: "url", url: "https://example.test/foreign-next", relation: "links" },
      s.meta,
    );
    const links = `/issues/${issue.id}/links?limit=1`;
    const initial = (await (await checked(s.request, links)).json()) as {
      links: unknown;
      nextCursor: string;
    };
    expect(initial.links).toEqual([link]);
    expect(JSON.parse(Buffer.from(initial.nextCursor, "base64url").toString("utf8"))).toEqual([
      issue.id,
      link.createdAt,
      link.id,
    ]);
    expect(lastLink.createdAt).toBe(link.createdAt);
    await checked(s.request, `/links/${link.id}`, "DELETE", 204);
    expect(
      await (await checked(s.request, `${links}&cursor=${initial.nextCursor}`)).json(),
    ).toEqual({
      links: [lastLink],
      nextCursor: null,
    });
    const foreignPage = await (
      await checked(s.request, `/issues/${foreign.id}/links?limit=1`)
    ).json();
    await error(
      await s.request(`${links}&cursor=${foreignPage.nextCursor}`),
      400,
      "invalid_input",
      links,
    );
    await error(await s.request(`${links}&cursor=bad`), 400, "invalid_input", links);
  });

  it("lists, upserts, updates, and removes links without moving the issue", async () => {
    const s = fixture();
    const issue = s.issue();
    const path = `/issues/${issue.id}/links`;
    const input = {
      kind: "pull_request",
      url: "https://example.test/changes/1",
      relation: "closes",
    };
    const response = await written(s, path, "POST", 201, "link.upserted", input);
    const { link } = (await response.json()) as { link: { id: string } };
    const replaced = await written(s, path, "POST", 200, "link.upserted", {
      ...input,
      relation: "contributes",
    });
    expect(await replaced.json()).toMatchObject({ link: { id: link.id, relation: "contributes" } });
    const state = { state: "open", head: "branch-tip" };
    const single = `/links/${link.id}`;
    const updated = await written(s, single, "PATCH", 200, "link.state_updated", {
      externalState: state,
    });
    expect(await updated.json()).toMatchObject({ link: { id: link.id, externalState: state } });
    expect(await (await checked(s.request, path)).json()).toMatchObject({
      links: [{ id: link.id, externalState: state }],
      nextCursor: null,
    });
    expect(await (await written(s, single, "DELETE", 204, "link.removed")).text()).toBe("");
    expect(s.board.getIssue(issue.id)?.statusId).toBe(issue.statusId);
  });

  it("checks link existence in storage by target issue and URL without listing links", async () => {
    const s = fixture();
    const target = s.issue();
    const other = s.issue();
    const input = { url: "https://example.test/shared", kind: "url", relation: "links" } as const;
    s.board.upsertLink(other.id, input, s.meta);
    const list = vi.spyOn(s.board, "listLinks");
    const prepared = vi.spyOn(s.engine.database.sqlite, "prepare");
    const path = `/issues/${target.id}/links`;

    const created = await (await checked(s.request, path, "POST", 201, input)).json();
    const updated = await (await checked(s.request, path, "POST", 200, input)).json();
    expect(updated).toEqual(created);
    expect(list).not.toHaveBeenCalled();
    const queries = prepared.mock.calls
      .map(([statement]) => statement)
      .filter((statement) => /from "link"/i.test(statement));
    expect(queries).toHaveLength(2);
    for (const query of queries) {
      expect(query).toMatch(/^select "id" from "link" where .*"issue_id" = \?.*"url" = \?/i);
    }
  });

  it("lists, creates, reads, and edits documents", async () => {
    const s = fixture();
    const path = `/projects/${s.projectId}/documents`;
    const response = await written(s, path, "POST", 201, "issue.document_created", {
      title: "Guide",
      body: "First.",
    });
    const { document } = (await response.json()) as { document: { id: string } };
    expect(document).toMatchObject({ projectId: s.projectId, createdBy: s.ownerId });
    const single = `/documents/${document.id}`;
    expect(await (await checked(s.request, single)).json()).toEqual({ document });
    const saved = await written(s, single, "PATCH", 200, "issue.document_updated", {
      body: "Second.",
    });
    expect(await saved.json()).toMatchObject({ document: { id: document.id, body: "Second." } });
    expect(await (await checked(s.request, path)).json()).toMatchObject({
      documents: [{ id: document.id, body: "Second." }],
      nextCursor: null,
    });
  });

  it("seeks and limits comment keys in storage before reading bodies", async () => {
    const s = fixture();
    const issue = s.issue();
    const first = s.board.addComment({ issueId: issue.id, body: "First".repeat(1000) }, s.meta);
    const second = s.board.addComment({ issueId: issue.id, body: "Second".repeat(1000) }, s.meta);
    expect(second.createdAt).toBe(first.createdAt);
    s.clock.advance(1000);
    const third = s.board.addComment({ issueId: issue.id, body: "Third".repeat(1000) }, s.meta);
    const foreign = s.board.addComment({ issueId: s.issue().id, body: "Foreign" }, s.meta);
    const fullList = vi.spyOn(s.board, "listComments");
    const prepared = vi.spyOn(s.engine.database.sqlite, "prepare");
    const path = `/issues/${issue.id}/comments?limit=1`;
    expect(await (await checked(s.request, path)).json()).toEqual({
      comments: [first],
      nextCursor: first.id,
    });
    const selects = prepared.mock.calls
      .map(([statement]) => statement)
      .filter((statement) => /from "comment"/i.test(statement));
    expect(selects).toHaveLength(2);
    expect(selects[0]).toMatch(/^select "id" from "comment".*order by .*created_at.*id.*limit/i);
    expect(selects[1]).toMatch(/"body".*from "comment".*"id" in \(\?\)/i);
    prepared.mockClear();
    expect(await (await checked(s.request, `${path}&cursor=${first.id}`)).json()).toEqual({
      comments: [second],
      nextCursor: second.id,
    });
    const nextKeys = prepared.mock.calls
      .map(([statement]) => statement)
      .find((statement) => /^select "id" from "comment"/i.test(statement));
    expect(nextKeys).toMatch(/"created_at" > \?.*"id" > \?.*limit \?/i);
    expect(await (await checked(s.request, `${path}&cursor=${second.id}`)).json()).toEqual({
      comments: [third],
      nextCursor: null,
    });
    await error(await s.request(`${path}&cursor=${foreign.id}`), 400, "invalid_input", path);
    expect(fullList).not.toHaveBeenCalled();
  });

  it("paginates issues and resource lists and passes through all issue filters", async () => {
    const s = fixture();
    const label = s.board.createLabel(
      { teamId: s.team.id, name: "Feature", color: "#334455" },
      s.meta,
    );
    const first = s.issue({
      title: "Alpha 100% complete",
      assigneeId: s.ownerId,
      delegateId: s.workerId,
      statusId: "todo",
    });
    const second = s.issue({ title: "Other 100 complete" });
    const third = s.issue({ title: "Another issue" });
    s.board.setIssueLabels(first.id, [label.id], s.meta);
    const path = `/projects/${s.projectId}/issues`;
    const filter = new URLSearchParams({
      teamId: s.team.id,
      labelIds: label.id,
      assigneeId: s.ownerId,
      delegateId: s.workerId,
      text: "%",
    });
    filter.append("statusIds", "todo");
    filter.append("statusIds", "done");
    expect(await (await checked(s.request, `${path}?${filter}`)).json()).toMatchObject({
      issues: [{ id: first.id }],
      nextCursor: null,
    });
    const pageOne = await checked(s.request, `${path}?limit=2`);
    expect(await pageOne.json()).toMatchObject({
      issues: [{ id: third.id }, { id: second.id }],
      nextCursor: second.number,
    });
    const pageTwo = await checked(s.request, `${path}?limit=2&cursor=${second.number}`);
    expect(await pageTwo.json()).toMatchObject({ issues: [{ id: first.id }], nextCursor: null });

    const firstComment = s.board.addComment({ issueId: first.id, body: "First" }, s.meta);
    const secondComment = s.board.addComment({ issueId: first.id, body: "Second" }, s.meta);
    const comments = `/issues/${first.id}/comments?limit=1`;
    expect(await (await checked(s.request, comments)).json()).toEqual({
      comments: [firstComment],
      nextCursor: firstComment.id,
    });
    expect(
      await (await checked(s.request, `${comments}&cursor=${firstComment.id}`)).json(),
    ).toEqual({ comments: [secondComment], nextCursor: null });
    await error(await s.request(`${comments}&cursor=missing`), 400, "invalid_input", comments);
    await error(await s.request(`${path}?cursor=bad`), 400, "invalid_input", path);
    await error(await s.request(`${path}?limit=0`), 400, "invalid_input", path);
  });

  it("uses 50 items by default and clamps requested page sizes to 200", async () => {
    const s = fixture();
    for (let n = 0; n < 201; n++) s.issue({ title: `Task ${n}` });
    const path = `/projects/${s.projectId}/issues`;
    const defaultPage = (await (await checked(s.request, path)).json()) as {
      issues: unknown[];
      nextCursor: number;
    };
    expect(defaultPage.issues).toHaveLength(50);
    expect(defaultPage.nextCursor).toBe(152);
    const large = (await (await checked(s.request, `${path}?limit=300`)).json()) as {
      issues: unknown[];
      nextCursor: number;
    };
    expect(large.issues).toHaveLength(200);
    expect(large.nextCursor).toBe(2);
  });

  it("requires membership for each route and returns not found for missing resources", async () => {
    const s = fixture();
    const first = s.issue();
    const second = s.issue();
    const comment = s.board.addComment({ issueId: first.id, body: "Comment" }, s.meta);
    const session = s.newSession(first.id, comment.id);
    const link = s.link(first.id);
    const doc = s.doc();
    const project = `/projects/${s.projectId}`;
    const path = `/issues/${first.id}`;
    const team = `/teams/${s.team.id}`;
    const routes = [
      ["GET", `${project}/teams`],
      ["POST", `${project}/teams`],
      ["GET", `${team}/labels`],
      ["POST", `${team}/labels`],
      ["GET", `${project}/issues`],
      ["POST", `${project}/issues`],
      ["GET", path],
      ["PATCH", path],
      ["PATCH", `${path}/status`],
      ["GET", `${path}/labels`],
      ["PUT", `${path}/labels`],
      ["GET", `${path}/relations`],
      ["POST", `${path}/relations`],
      ["DELETE", `${path}/relations/${second.id}/related`],
      ["GET", `${path}/comments`],
      ["POST", `${path}/comments`],
      ["PATCH", `/comments/${comment.id}`],
      ["GET", `${path}/sessions`],
      ["GET", `/sessions/${session.id}`],
      ["GET", `/sessions/${session.id}/activities`],
      ["GET", `${path}/links`],
      ["POST", `${path}/links`],
      ["PATCH", `/links/${link.id}`],
      ["DELETE", `/links/${link.id}`],
      ["GET", `${project}/documents`],
      ["POST", `${project}/documents`],
      ["GET", `/documents/${doc.id}`],
      ["PATCH", `/documents/${doc.id}`],
      ["GET", `${path}/mentions`],
      ["GET", `${project}/inbox`],
    ] as const;
    const before = s.engine.log.list().length;
    for (const [method, target] of routes) {
      await error(
        await s.request(target, method, undefined, s.visitorToken),
        403,
        "forbidden",
        target,
      );
      const missing = target.replace(/^\/([^/]+)\/[^/]+/, "/$1/missing");
      await error(await s.request(missing, method), 404, "not_found", missing);
    }
    expect(s.engine.log.list()).toHaveLength(before);
  });

  it("rejects unsupported fields on every write and non-author edits without recording changes", async () => {
    const s = fixture();
    const issue = s.issue();
    const comment = s.board.addComment(
      { issueId: issue.id, body: "Worker note" },
      {
        ...s.meta,
        actor: { id: s.workerId, kind: "worker" },
      },
    );
    const link = s.link(issue.id);
    const doc = s.doc();
    const project = `/projects/${s.projectId}`;
    const path = `/issues/${issue.id}`;
    const before = s.engine.log.list().length;
    for (const [method, target, payload] of [
      ["POST", `${project}/teams`, { key: "DOC", name: "Docs" }],
      ["POST", `/teams/${s.team.id}/labels`, { name: "Docs", color: "#123456" }],
      ["POST", `${project}/issues`, { title: "Create" }],
      ["PATCH", path, { title: "Patch" }],
      ["PATCH", `${path}/status`, { statusId: "todo" }],
      ["PUT", `${path}/labels`, { labelIds: [] }],
      ["POST", `${path}/relations`, { relatedId: issue.id, type: "related" }],
      ["POST", `${path}/comments`, { body: "Typed" }],
      ["PATCH", `/comments/${comment.id}`, { body: "Typed" }],
      ["POST", `${path}/links`, { kind: "url", url: "https://example.test/", relation: "links" }],
      ["PATCH", `/links/${link.id}`, { externalState: null }],
      ["POST", `${project}/documents`, { title: "Title", body: "Body" }],
      ["PATCH", `/documents/${doc.id}`, { body: "Body" }],
    ] as const) {
      await error(
        await s.request(target, method, { ...payload, unexpected: true }),
        400,
        "invalid_input",
        target,
      );
    }
    await error(
      await s.request(`/comments/${comment.id}`, "PATCH", { body: "Not the author" }),
      403,
      "forbidden",
      path,
    );
    expect(s.engine.log.list()).toHaveLength(before);
  });

  it("requires related resources to be inside the selected project or issue", async () => {
    const s = fixture();
    const first = s.issue();
    const second = s.issue({ parentId: first.id });
    const nearby = s.board.addComment({ issueId: second.id, body: "Another issue" }, s.meta);
    const elsewhere = s.issue(
      { projectId: s.secondProject.id },
      {
        ...s.meta,
        actor: { kind: "human", id: s.outsider.id },
      },
    );
    const outsideLabel = s.board.createLabel({
      teamId: s.otherTeam.id,
      name: "Other",
      color: "#abcd12",
    });
    const path = `/issues/${first.id}`;
    const before = s.engine.log.list().length;
    await error(
      await s.request(`/projects/${s.projectId}/issues`, "POST", {
        title: "Scoped",
        teamId: s.otherTeam.id,
      }),
      404,
      "not_found",
      path,
    );
    await error(await s.request(path, "PATCH", { parentId: elsewhere.id }), 404, "not_found", path);
    await error(
      await s.request(path, "PATCH", { assigneeId: s.outsider.id }),
      404,
      "not_found",
      path,
    );
    await error(
      await s.request(path, "PATCH", { parentId: second.id }),
      400,
      "invalid_input",
      path,
    );
    await error(
      await s.request(`${path}/relations`, "POST", { relatedId: elsewhere.id, type: "related" }),
      404,
      "not_found",
      path,
    );
    await error(
      await s.request(`${path}/comments`, "POST", { body: "Reply", parentId: nearby.id }),
      404,
      "not_found",
      path,
    );
    await error(
      await s.request(`${path}/labels`, "PUT", { labelIds: [outsideLabel.id] }),
      400,
      "invalid_input",
      path,
    );
    expect(s.engine.log.list()).toHaveLength(before);
  });
});
