import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChangeMeta, NewIssue } from "../src/board.js";
import { issueLabel } from "../src/db/schema.js";
import { ok, openThread, setup } from "./helpers.js";

const engines: ReturnType<typeof setup>["engine"][] = [];

afterEach(() => {
  for (const engine of engines.splice(0)) engine.close();
});

function fixture() {
  const s = setup();
  const { engine, projectId, ownerId, workerId } = s;
  engines.push(engine);
  const board = engine.board;
  const meta: ChangeMeta = {
    actor: { kind: "human", id: ownerId },
    trust: "principal",
    threadId: null,
  };
  const defaultTeam = board.listTeams(projectId)[0];
  if (!defaultTeam) throw new Error("missing default team");
  const issue = (input: Partial<NewIssue> = {}) =>
    board.createIssue(
      {
        projectId,
        title: "Build a feature",
        threadId: null,
        ...input,
      },
      meta,
    );
  const anotherTeam = () => board.createTeam({ projectId, key: "EXT", name: "Extension" }, meta);
  const label = (teamId: string, name = "Bug") =>
    board.createLabel({ teamId, name, color: "#ffaa00" }, meta);
  const session = (issueId: string) => {
    const directive = board.addComment({ issueId, body: "Investigate" }, meta);
    return board.createSession(
      {
        issueId,
        workerId,
        model: "worker",
        effort: null,
        roleId: "worker",
        trigger: "worker_call",
        directiveCommentId: directive.id,
        writes: true,
        branch: null,
        state: "pending",
      },
      meta,
    );
  };
  return { ...s, board, meta, defaultTeam, issue, anotherTeam, label, session };
}

describe("board data", () => {
  it("creates a default team and copies team-specific statuses without renumbering issues", () => {
    const s = fixture();
    expect(s.defaultTeam).toMatchObject({
      id: `tem_${s.projectId}`,
      key: "APP",
      name: "Example App",
    });
    const initial = s.issue({ statusId: "todo" });
    expect(initial).toMatchObject({ teamId: s.defaultTeam.id, statusId: "todo" });
    const team = s.anotherTeam();
    const second = s.issue({ teamId: team.id });
    expect(s.board.getStatus(s.projectId, second.statusId)).toMatchObject({
      teamId: team.id,
      type: "backlog",
    });
    const moved = s.board.updateIssue(initial.id, { teamId: team.id }, s.meta);
    expect(s.board.getStatus(s.projectId, moved.statusId)).toMatchObject({
      teamId: team.id,
      type: "unstarted",
    });
    expect(moved.number).toBe(initial.number);
    expect(s.board.issueKey(moved)).toBe("APP-1");
    expect(s.board.issueKey(second)).toBe("APP-2");
    const done = s.board.statusOfType(s.projectId, "completed");
    expect(done?.teamId).toBe(s.defaultTeam.id);
    expect(s.board.getTeam(team.id)).toEqual(team);
  });

  it("includes the current team in ordinary issue updates and both teams in move changes", () => {
    const s = fixture();
    const issue = s.issue();
    s.board.updateIssue(issue.id, { title: "Revised title" }, s.meta);
    const ordinary = s.engine.log.list({ types: ["issue.updated"], issueId: issue.id });
    expect(ordinary).toHaveLength(1);
    expect(ordinary[0]?.line.payload).toEqual({
      issueId: issue.id,
      teamId: s.defaultTeam.id,
      changes: { title: { from: issue.title, to: "Revised title" } },
    });

    const destination = s.anotherTeam();
    s.board.updateIssue(issue.id, { teamId: destination.id }, s.meta);
    const moved = s.engine.log.list({ types: ["issue.updated"], issueId: issue.id });
    expect(moved).toHaveLength(2);
    expect(moved.map(({ line }) => line.payload)).toContainEqual(
      expect.objectContaining({
        teamId: destination.id,
        changes: expect.objectContaining({
          teamId: { from: s.defaultTeam.id, to: destination.id },
        }),
      }),
    );
  });

  it.each(["backlog", "unstarted"])(
    "moves a non-default team's %s issue to its own started status when opening a Worker session",
    async (type) => {
      const s = fixture();
      const team = s.anotherTeam();
      const { thread, call } = await openThread(s);
      const initial = s.board.statusOfType(s.projectId, type, team.id);
      if (!initial) throw new Error("missing initial status");
      const issue = s.issue({ teamId: team.id, statusId: initial.id, threadId: thread.id });

      const result = await ok(s, call, "worker_call", {
        issueId: issue.id,
        role: "worker",
        directive: "Implement the change.",
        branchSlug: "implement-change",
        reason: "The issue needs a code change.",
      });

      const updated = s.board.getIssue(issue.id);
      expect(updated).toMatchObject({ teamId: team.id, delegateId: s.workerId });
      expect(s.board.getStatus(s.projectId, updated?.statusId ?? "")).toMatchObject({
        teamId: team.id,
        type: "started",
      });
      expect(s.board.listSessions(issue.id)).toMatchObject([{ id: result.sessionId }]);
      expect(s.workers.started).toMatchObject([{ sessionId: result.sessionId, issueId: issue.id }]);
      await s.engine.idle();
    },
  );

  it("rejects a team move atomically with only the incompatible label IDs", () => {
    const s = fixture();
    const issue = s.issue({ statusId: "todo" });
    const destination = s.anotherTeam();
    const first = s.label(s.defaultTeam.id, "Source tag Z");
    const second = s.label(s.defaultTeam.id, "Source tag A");
    const compatible = s.label(destination.id, "Destination tag");
    s.board.setIssueLabels(issue.id, [first.id, second.id], s.meta);
    // A legacy inconsistent row may already contain a destination-team label.
    s.engine.database.db
      .insert(issueLabel)
      .values({ issueId: issue.id, labelId: compatible.id })
      .run();
    const previousLabels = s.board.listIssueLabels(issue.id);
    const previousEvents = s.engine.log.list({ types: ["issue.updated"] });

    expect(() => s.board.updateIssue(issue.id, { teamId: destination.id }, s.meta)).toThrow(
      expect.objectContaining({
        error: {
          code: "invalid_input",
          message: `Remove labels from other teams before moving the issue: ${[first.id, second.id].sort().join(", ")}.`,
          retryable: false,
        },
      }),
    );
    expect(s.board.getIssue(issue.id)).toEqual(issue);
    expect(s.board.listIssueLabels(issue.id)).toEqual(previousLabels);
    expect(s.engine.log.list({ types: ["issue.updated"] })).toEqual(previousEvents);
  });

  it.each([false, true])("allows a team move with destination label present: %s", (withLabel) => {
    const s = fixture();
    const issue = s.issue({ statusId: "todo" });
    const destination = s.anotherTeam();
    const labels = withLabel ? [s.label(destination.id)] : [];
    for (const label of labels) {
      // Simulate a destination label already attached before enforcing team moves.
      s.engine.database.db
        .insert(issueLabel)
        .values({ issueId: issue.id, labelId: label.id })
        .run();
    }

    const moved = s.board.updateIssue(issue.id, { teamId: destination.id }, s.meta);
    expect(moved.teamId).toBe(destination.id);
    expect(s.board.getStatus(s.projectId, moved.statusId)).toMatchObject({
      teamId: destination.id,
      type: "unstarted",
    });
    expect(s.board.listIssueLabels(issue.id)).toEqual(labels);
  });

  it("rejects other-team labels and atomically replaces the current set", () => {
    const s = fixture();
    const issue = s.issue();
    const first = s.label(s.defaultTeam.id);
    const next = s.label(s.defaultTeam.id, "Feature");
    const offTeam = s.label(s.anotherTeam().id);
    expect(s.board.setIssueLabels(issue.id, [first.id, first.id], s.meta)).toEqual([first]);
    expect(() => s.board.setIssueLabels(issue.id, [next.id, offTeam.id], s.meta)).toThrow(
      expect.objectContaining({ error: expect.objectContaining({ code: "invalid_input" }) }),
    );
    expect(s.board.listIssueLabels(issue.id)).toEqual([first]);
    expect(s.board.setIssueLabels(issue.id, [next.id], s.meta)).toEqual([next]);
    expect(s.board.listIssueLabels(issue.id)).toEqual([next]);
    expect(s.board.listLabels(s.defaultTeam.id)).toEqual([first, next]);
  });

  it("rejects self and duplicate relations and lists relations from either end", () => {
    const s = fixture();
    const a = s.issue();
    const b = s.issue();
    expect(() => s.board.addRelation(a.id, a.id, "related", s.meta)).toThrow(
      expect.objectContaining({ error: expect.objectContaining({ code: "invalid_input" }) }),
    );
    const relation = s.board.addRelation(a.id, b.id, "blocks", s.meta);
    expect(() => s.board.addRelation(a.id, b.id, "blocks", s.meta)).toThrow(
      expect.objectContaining({ error: expect.objectContaining({ code: "conflict" }) }),
    );
    expect(s.board.listRelations(a.id)).toEqual([relation]);
    expect(s.board.listRelations(b.id)).toEqual([relation]);
    s.board.removeRelation(a.id, b.id, "blocks", s.meta);
    expect(s.board.listRelations(a.id)).toEqual([]);
    expect(s.board.listRelations(b.id)).toEqual([]);
  });

  it("only lets the comment author edit and records the timestamp and event", () => {
    const s = fixture();
    const issue = s.issue();
    const comment = s.board.addComment({ issueId: issue.id, body: "Before" }, s.meta);
    const other = s.engine.addPerson({ handle: "reader", displayName: "Reader" });
    expect(() =>
      s.board.editComment(comment.id, "Not mine", {
        ...s.meta,
        actor: { kind: "human", id: other.id },
      }),
    ).toThrow(expect.objectContaining({ error: expect.objectContaining({ code: "forbidden" }) }));
    expect(s.board.getComment(comment.id)).toEqual(comment);
    s.clock.advance(500);
    const edited = s.board.editComment(comment.id, "After", s.meta);
    expect(edited).toMatchObject({
      body: "After",
      editedAt: s.clock.iso(),
      createdAt: comment.createdAt,
    });
    expect(s.board.listComments(issue.id)).toEqual([edited]);
    expect(
      s.engine.log.list({ types: ["comment.edited"] }).map(({ line }) => line.payload),
    ).toEqual([{ commentId: comment.id, issueId: issue.id, body: "After" }]);
  });

  it("records mentions with optional comments and links them to an issue's session", () => {
    const s = fixture();
    const issue = s.issue();
    const comment = s.board.addComment({ issueId: issue.id, body: "Recorded mention" }, s.meta);
    const [body] = s.board.recordMentions(issue.id, null, [s.ownerId], s.meta);
    const [reply] = s.board.recordMentions(issue.id, comment.id, [s.workerId, s.workerId], s.meta);
    if (!reply || !body) throw new Error("missing mentions");
    const session = s.session(issue.id);
    const resolved = s.board.linkMentionSession(reply.id, session.id, s.meta);
    expect(body).toMatchObject({ actorId: s.ownerId, commentId: null, sessionId: null });
    expect(resolved).toMatchObject({
      actorId: s.workerId,
      commentId: comment.id,
      sessionId: session.id,
    });
    expect(s.board.listMentions(issue.id)).toEqual([body, resolved]);
    const foreign = s.session(s.issue().id);
    expect(() => s.board.linkMentionSession(reply.id, foreign.id, s.meta)).toThrow(
      /does not belong/,
    );
  });

  it("validates activities, completes each action once, and filters transient activity", () => {
    const s = fixture();
    const issue = s.issue();
    const session = s.session(issue.id);
    const input = { sessionId: session.id, authorId: s.workerId };
    expect(() => s.board.addActivity({ ...input, type: "thought", body: "" })).toThrow(
      /does not match/,
    );
    const thought = s.board.addActivity({
      ...input,
      type: "thought",
      body: "Working",
      ephemeral: true,
    });
    const action = s.board.addActivity({
      ...input,
      type: "action",
      action: "Read",
      parameter: "document",
    });
    expect(() => s.board.completeAction(thought.id, "Not an action")).toThrow(/not an action/);
    const completed = s.board.completeAction(action.id, "Done");
    expect(completed).toEqual({ ...action, result: "Done" });
    expect(() => s.board.completeAction(action.id, "Duplicate")).toThrow(/already complete/);
    expect(s.board.listActivities(session.id, { includeEphemeral: false })).toEqual([completed]);
    expect(s.board.listActivities(session.id, { includeEphemeral: true })).toEqual([
      thought,
      completed,
    ]);
    expect(s.board.getSession(session.id)?.state).toBe("pending");
    expect(
      s.engine.log.list({ types: ["activity.created", "session.action_completed"] }),
    ).toHaveLength(3);
  });

  it("updates an existing issue link by URL, stores state, and removes it", () => {
    const s = fixture();
    const issue = s.issue();
    const url = "https://example.test/change/1";
    const first = s.board.upsertLink(issue.id, { url, kind: "url", relation: "links" }, s.meta);
    s.clock.advance(500);
    const second = s.board.upsertLink(
      issue.id,
      { url, kind: "pull_request", relation: "closes" },
      s.meta,
    );
    expect(second).toMatchObject({
      id: first.id,
      createdAt: first.createdAt,
      updatedAt: s.clock.iso(),
      kind: "pull_request",
    });
    const latest = s.board.updateLinkState(second.id, { state: "open", head: "hash" }, s.meta);
    expect(s.board.listLinks(issue.id)).toEqual([latest]);
    expect(latest.externalState).toEqual({ state: "open", head: "hash" });
    s.board.removeLink(latest.id, s.meta);
    expect(s.board.listLinks(issue.id)).toEqual([]);
  });

  it("creates and updates documents and replaces memory with length-only audit content", () => {
    const s = fixture();
    const document = s.board.createDocument(
      { projectId: s.projectId, title: "Plan", body: "Initial" },
      s.meta,
    );
    const edited = s.board.updateDocument(document.id, { body: "Updated" }, s.meta);
    expect(edited).toMatchObject({ createdBy: s.ownerId, title: "Plan", body: "Updated" });
    expect(s.board.getDocument(document.id)).toEqual(edited);
    expect(s.board.listDocuments(s.projectId)).toEqual([edited]);
    const first = s.board.writeMemory(s.projectId, "plan", "short", s.meta);
    const next = s.board.writeMemory(s.projectId, "plan", "longer text", s.meta);
    s.board.writeMemory(s.projectId, "other", "Other", s.meta);
    expect(next).toMatchObject({ id: first.id, updatedBy: s.ownerId, content: "longer text" });
    expect(s.board.readMemory(s.projectId, "plan")).toEqual(next);
    expect(s.board.listMemorySubjects(s.projectId)).toEqual(["other", "plan"]);
    const event = s.engine.log.list({ types: ["memory.updated"] })[1]?.line;
    expect(event?.payload).toEqual({
      memoryId: first.id,
      subject: "plan",
      previousLength: 5,
      newLength: 11,
    });
  });

  it("lists issues by project, team, status, label, assignee, delegate, literal text, and number cursor", () => {
    const s = fixture();
    const team = s.anotherTeam();
    const needle = s.issue({
      title: "Text 100% matched",
      assigneeId: s.ownerId,
      delegateId: s.workerId,
      statusId: "todo",
    });
    const second = s.issue({ title: "Different", description: "Something MATCHED" });
    const third = s.issue({ title: "Team issue", teamId: team.id });
    const label = s.label(s.defaultTeam.id);
    s.board.setIssueLabels(needle.id, [label.id]);
    expect(s.board.listIssues(s.projectId, { teamId: team.id })).toEqual([third]);
    expect(s.board.listIssues(s.projectId, { statusIds: ["todo"] })).toEqual([needle]);
    expect(s.board.listIssues(s.projectId, { labelIds: [label.id] })).toEqual([needle]);
    expect(
      s.board.listIssues(s.projectId, { assigneeId: s.ownerId, delegateId: s.workerId }),
    ).toEqual([needle]);
    expect(s.board.listIssues(s.projectId, { text: "matched" })).toEqual([second, needle]);
    expect(s.board.listIssues(s.projectId, { text: "%" })).toEqual([needle]);
    expect(s.board.listIssues(s.projectId, { limit: 2 })).toEqual([third, second]);
    expect(s.board.listIssues(s.projectId, { cursor: second.number, limit: 2 })).toEqual([needle]);
    expect(s.board.listIssues("missing", { statusIds: ["todo"] })).toEqual([]);
  });

  it("writes exactly one event per operation and rolls back failed event appends", () => {
    const s = fixture();
    let count = s.engine.log.list().length;
    const once = <T>(fn: () => T) => {
      const result = fn();
      expect(s.engine.log.list()).toHaveLength(++count);
      return result;
    };
    const issue = once(() => s.issue());
    const other = once(() => s.issue());
    const team = once(s.anotherTeam);
    const label = once(() => s.label(s.defaultTeam.id));
    once(() => s.board.setIssueLabels(issue.id, [label.id]));
    once(() => s.board.addRelation(issue.id, other.id, "duplicate"));
    once(() => s.board.removeRelation(issue.id, other.id, "duplicate"));
    const comment = once(() => s.board.addComment({ issueId: issue.id, body: "Before" }, s.meta));
    once(() => s.board.editComment(comment.id, "After", s.meta));
    const controller = once(() =>
      s.board.createDocument({ projectId: s.projectId, title: "Guide", body: "Contents" }),
    );
    once(() => s.board.updateDocument(controller.id, { body: "Updated" }));
    const link = once(() =>
      s.board.upsertLink(issue.id, { kind: "url", url: "https://example.test", relation: "links" }),
    );
    once(() => s.board.updateLinkState(link.id, { state: "open" }));
    once(() => s.board.removeLink(link.id));
    once(() => s.board.writeMemory(s.projectId, "subject", "before", s.meta));
    const seen = vi.fn();
    const unsubscribe = s.engine.log.subscribe(seen);
    const invalid = { ...s.meta, actor: { kind: "system", id: "invalid" } } as ChangeMeta;
    expect(() =>
      s.board.createLabel({ teamId: team.id, name: "Rollback", color: "#ffaabb" }, invalid),
    ).toThrow();
    expect(() => s.board.setIssueLabels(issue.id, [], invalid)).toThrow();
    expect(s.board.listLabels(team.id)).toEqual([]);
    expect(s.board.listIssueLabels(issue.id)).toEqual([label]);
    expect(s.engine.log.list()).toHaveLength(count);
    expect(seen).not.toHaveBeenCalled();
    unsubscribe();
  });
});
