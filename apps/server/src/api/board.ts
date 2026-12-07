import { GitSha, IssueSpec, type ThreadId } from "@cow-harness/protocol";
import type { Context, Hono } from "hono";
import { z } from "zod";
import type { Board, ChangeMeta, IssueFilter, IssueRow, ProjectRow, SessionRow } from "../board.js";
import type { Engine } from "../engine.js";
import type { StoredEvent } from "../events/log.js";
import { refreshablePullLinkIds } from "../repositories/pull-refresh.js";
import { projectSettings } from "../settings.js";
import { runBoardPost } from "../tools/board-post.js";
import { notFound, ToolFailure } from "../tools/errors.js";
import { maskValue } from "../tools/redact.js";
import { dispatchIssueDelegate, unconfirmedDispatch } from "../tools/worker-dispatch.js";
import type { ApiEnv } from "./app.js";
import { parse, readJson } from "./input.js";
import { pageIssues, pageLimit, pageRows } from "./pagination.js";
import { registerTeamStatusRoutes } from "./team-statuses.js";

const PostKey = z.string().regex(/^[A-Za-z0-9._:-]{1,128}$/);
const ID = z.string().min(1).max(250);
const IdList = z.array(ID).max(200);
const Title = z.string().trim().min(1).max(250);
const Content = z.string().max(100_000);
const Comment = z
  .string()
  .min(1)
  .max(20_000)
  .refine((value) => value.trim().length > 0, "The comment must not be blank.");
const TeamInput = z.strictObject({ key: z.string().regex(/^[A-Z][A-Z0-9]{0,9}$/), name: Title });
const LabelInput = z.strictObject({
  name: Title,
  color: z.string().trim().min(1).max(32),
});
const editableIssue = {
  description: Content.optional(),
  teamId: ID.optional(),
  statusId: ID.optional(),
  priority: z.number().int().nonnegative().optional(),
  assigneeId: ID.nullable().optional(),
  delegateId: ID.nullable().optional(),
  parentId: ID.nullable().optional(),
} as const;
const NewIssueInput = z.strictObject({
  ...editableIssue,
  title: Title,
  threadId: ID.nullable().optional(),
  spec: IssueSpec.optional(),
});
const IssuePatchInput = z
  .strictObject({
    ...editableIssue,
    title: Title.optional(),
    spec: IssueSpec.nullable().optional(),
  })
  .refine((value) => Object.keys(value).length > 0, "At least one field is required.");
const StatusInput = z.strictObject({ statusId: ID });
const LabelsInput = z.strictObject({ labelIds: IdList });
const RelationType = z.enum(["blocks", "related", "duplicate"]);
const RelationInput = z.strictObject({ relatedId: ID, type: RelationType });
const NewCommentInput = z.strictObject({ body: Comment, parentId: ID.nullable().optional() });
const CommentPatchInput = z.strictObject({ body: Comment });
const ExternalState = z.record(z.string(), z.unknown()).nullable();
const LinkInput = z.strictObject({
  kind: z.enum(["pull_request", "url"]),
  url: z.url({ protocol: /^https?$/ }).max(2_048),
  relation: z.enum(["closes", "contributes", "links"]),
  externalState: ExternalState.optional(),
});
const LinkStateInput = z.strictObject({ externalState: ExternalState });
function withoutPullCheck(state: Record<string, unknown> | null | undefined) {
  if (state == null) return state;
  const { checkedAt: _reserved, ...rest } = state;
  return rest;
}

const DocumentInput = z.strictObject({ title: Title, body: Content });
const DocumentPatchInput = DocumentInput.partial().refine(
  (value) => Object.keys(value).length > 0,
  "At least one field is required.",
);

function found<T>(row: T | undefined, label: string): T {
  if (row === undefined) throw notFound(label);
  return row;
}

function member(engine: Engine, c: Context<ApiEnv>, projectId: string) {
  return engine.requireMember(projectId, c.get("personId"));
}

function issueFor(engine: Engine, c: Context<ApiEnv>, id: string) {
  const issue = found(engine.board.getIssue(id), "The issue");
  const project = member(engine, c, issue.projectId);
  return { issue, project };
}

function sessionFor(engine: Engine, c: Context<ApiEnv>, id: string) {
  const session = found(engine.board.getSession(id), "The session");
  issueFor(engine, c, session.issueId);
  return session;
}

function meta(c: Context<ApiEnv>, threadId: string | null = null): ChangeMeta {
  return {
    actor: { kind: "human", id: c.get("personId") },
    trust: "principal",
    threadId: threadId as ThreadId | null,
  };
}

async function body<T>(c: Context<ApiEnv>, schema: z.ZodType<T>): Promise<T> {
  return parse(schema, await readJson(c.req.raw));
}

function postKey(c: Context<ApiEnv>) {
  const key = c.req.header("Idempotency-Key");
  return key === undefined ? undefined : parse(PostKey, key);
}

function workerSelectionReason(
  issue: IssueRow,
  created: StoredEvent,
  call: StoredEvent | undefined,
) {
  if (
    !call ||
    call.seq >= created.seq ||
    call.line.project !== issue.projectId ||
    call.line.thread !== created.line.thread ||
    call.line.actor.kind !== "orchestrator" ||
    call.line.actor.id !== created.line.actor.id ||
    call.line.trust !== "relay" ||
    call.line.type !== "tool.call" ||
    call.line.payload.tool !== "worker_call"
  )
    return undefined;
  const input = call.line.payload.input;
  if (
    input === null ||
    typeof input !== "object" ||
    !("issueId" in input) ||
    input.issueId !== issue.id ||
    !("reason" in input) ||
    typeof input.reason !== "string"
  )
    return undefined;
  return maskValue(input.reason);
}

function workerSelectionReasons(engine: Engine, issue: IssueRow, sessions: readonly SessionRow[]) {
  const ids = sessions.filter(({ trigger }) => trigger === "worker_call").map(({ id }) => id);
  // Select newest first even if its provenance fails. Never fall back to an older reason.
  const creations = engine.log.latestSessionCreations(issue.projectId, issue.id, ids);
  const causes = new Set<string>();
  for (const { line } of creations) {
    if (line.causedBy && line.trust === "relay") causes.add(line.causedBy);
  }
  const calls = engine.log.getToolCalls(issue.projectId, [...causes]);
  const reasons = new Map<string, string>();
  for (const created of creations) {
    const { line } = created;
    const { sessionId } = line.payload;
    if (typeof sessionId !== "string" || !line.causedBy || line.trust !== "relay") continue;
    const reason = workerSelectionReason(issue, created, calls.get(line.causedBy));
    if (reason !== undefined) reasons.set(sessionId, reason);
  }
  return reasons;
}

function issueView(issue: IssueRow, projectKey: string) {
  const { branchWorkerId: _internal, ...fields } = issue;
  return { ...fields, key: `${projectKey}-${issue.number}` };
}

function checkIssueRefs(
  engine: Engine,
  projectId: string,
  ownerId: string,
  input: {
    teamId?: string;
    parentId?: string | null;
    threadId?: string | null;
    assigneeId?: string | null;
    delegateId?: string | null;
  },
  issueId?: string,
) {
  const { board } = engine;
  if (input.teamId && board.getTeam(input.teamId)?.projectId !== projectId)
    throw notFound("The team");
  if (input.threadId && board.getThread(input.threadId)?.projectId !== projectId)
    throw notFound("The thread");
  if (input.assigneeId && input.assigneeId !== ownerId) throw notFound("The project member");
  if (input.delegateId && board.getActor(input.delegateId)?.kind !== "worker")
    throw notFound("The worker");
  if (input.parentId) {
    const parent = board.getIssue(input.parentId);
    if (!parent || parent.projectId !== projectId) throw notFound("The parent issue");
    const seen = new Set<string>(issueId ? [issueId] : []);
    let id: string | null = parent.id;
    while (id !== null) {
      if (seen.has(id))
        throw new ToolFailure("invalid_input", "Issue parents cannot form a cycle.");
      seen.add(id);
      const next = board.getIssue(id);
      if (!next || next.projectId !== projectId) throw notFound("The parent issue");
      id = next.parentId;
    }
  }
}

function queryList(values: string[] | undefined): string[] | undefined {
  return values === undefined
    ? undefined
    : parse(
        IdList,
        values.flatMap((part) => part.split(",")),
      );
}

function paginate<T>(c: Context<ApiEnv>, rows: readonly T[], key: (row: T) => string) {
  return pageRows(rows, { limit: c.req.query("limit"), cursor: c.req.query("cursor") }, key);
}

function keyed<T extends { id: string }>(c: Context<ApiEnv>, rows: readonly T[]) {
  return paginate(c, rows, (row) => row.id);
}

type BoardPage = { cursor?: string; limit?: string };

function rawPage(c: Context<ApiEnv>) {
  return { limit: c.req.query("limit"), cursor: c.req.query("cursor") };
}

function storedPage(c: Context<ApiEnv>) {
  return parseStoredPage(rawPage(c));
}

function parseStoredPage(page: BoardPage) {
  return {
    limit: pageLimit(page.limit),
    ...(page.cursor === undefined ? {} : { cursor: parse(ID, page.cursor) }),
  };
}

export function readBoardIssues(
  board: Board,
  project: Pick<ProjectRow, "id" | "key">,
  page: BoardPage,
  filter: IssueFilter,
) {
  const { rows, nextCursor } = pageIssues(board, project.id, page, filter);
  return { issues: rows.map((row) => issueView(row, project.key)), nextCursor };
}

export function readBoardIssue(issue: IssueRow, project: Pick<ProjectRow, "key">) {
  return { issue: issueView(issue, project.key) };
}

export function readBoardComments(board: Board, issue: IssueRow, page: BoardPage) {
  const { rows: comments, nextCursor } = board.pageComments(issue.id, parseStoredPage(page));
  return { comments, nextCursor };
}

export function registerBoardApi(app: Hono<ApiEnv>, engine: Engine): void {
  const { board } = engine;
  registerTeamStatusRoutes(app, engine);

  app.get("/api/projects/:projectId/teams", (c) => {
    const project = member(engine, c, c.req.param("projectId"));
    const page = keyed(c, board.listTeams(project.id));
    const teams = page.rows.map((team) => ({
      ...team,
      statuses: board.listStatuses(project.id, team.id),
    }));
    return c.json({ teams, nextCursor: page.nextCursor });
  });

  app.post("/api/projects/:projectId/teams", async (c) => {
    const project = member(engine, c, c.req.param("projectId"));
    const input = await body(c, TeamInput);
    const team = board.createTeam({ ...input, projectId: project.id }, meta(c));
    return c.json({ team: { ...team, statuses: board.listStatuses(project.id, team.id) } }, 201);
  });

  app.get("/api/teams/:teamId/labels", (c) => {
    const team = found(board.getTeam(c.req.param("teamId")), "The team");
    member(engine, c, team.projectId);
    const { rows: labels, nextCursor } = keyed(c, board.listLabels(team.id));
    return c.json({ labels, nextCursor });
  });

  app.post("/api/teams/:teamId/labels", async (c) => {
    const team = found(board.getTeam(c.req.param("teamId")), "The team");
    member(engine, c, team.projectId);
    const input = await body(c, LabelInput);
    const label = board.createLabel({ ...input, teamId: team.id }, meta(c));
    return c.json({ label }, 201);
  });

  app.get("/api/projects/:projectId/issues", (c) => {
    const project = member(engine, c, c.req.param("projectId"));
    return c.json(
      readBoardIssues(board, project, rawPage(c), {
        teamId: c.req.query("teamId"),
        statusIds: queryList(c.req.queries("statusIds")),
        labelIds: queryList(c.req.queries("labelIds")),
        assigneeId: c.req.query("assigneeId"),
        delegateId: c.req.query("delegateId"),
        text: c.req.query("text"),
      }),
    );
  });

  app.post("/api/projects/:projectId/issues", async (c) => {
    const project = member(engine, c, c.req.param("projectId"));
    const payload = await body(c, NewIssueInput);
    const { assigneeId, delegateId, parentId, threadId, ...input } = payload;
    const changeMeta = meta(c, threadId);
    const result = await runBoardPost(
      engine.boardCalls,
      {
        actorId: changeMeta.actor.id,
        scope: `api.issue.create:${project.id}`,
        key: postKey(c),
        input: payload,
      },
      () => {
        checkIssueRefs(engine, project.id, project.ownerId, payload);
        const created = board.createIssue(
          {
            ...input,
            projectId: project.id,
            assigneeId: assigneeId ?? undefined,
            delegateId: delegateId ?? undefined,
            parentId: parentId ?? undefined,
            threadId: threadId ?? null,
          },
          changeMeta,
        );
        const delegate = delegateId
          ? {
              workerId: delegateId,
              call: engine.prepareIssueDelegate(created, delegateId, changeMeta),
            }
          : undefined;
        const mentions = engine.preparePostMentions(
          project,
          created,
          created.description,
          null,
          changeMeta,
          delegate,
        );
        return {
          postId: mentions.postId,
          provisional: {
            issue: issueView(board.getIssue(created.id) ?? created, project.key),
            ...(delegate === undefined
              ? {}
              : { dispatch: unconfirmedDispatch(delegate.call.sessionId) }),
            ...(mentions.provisional.length === 0
              ? {}
              : { mentionDispatches: mentions.provisional }),
          },
        };
      },
    );
    return c.json(result, 201);
  });

  app.get("/api/issues/:issueId", (c) => {
    const { issue, project } = issueFor(engine, c, c.req.param("issueId"));
    return c.json(readBoardIssue(issue, project));
  });

  app.get("/api/issues/:issueId/preserved-refs", (c) => {
    const { issue } = issueFor(engine, c, c.req.param("issueId"));
    c.header("Cache-Control", "no-store");
    return c.json({ refs: engine.preservedRefs.list(issue, c.get("personId")) });
  });

  app.post("/api/issues/:issueId/preserved-refs/decisions", async (c) => {
    const input = await body(c, z.strictObject({ ref: ID, sha: GitSha }));
    const { issue } = issueFor(engine, c, c.req.param("issueId"));
    const decisionId = engine.preservedRefs.request(issue, c.get("personId"), input.ref, input.sha);
    return c.json({ decisionId }, 201);
  });

  app.post("/api/issues/:issueId/preserved-refs/decisions/:decisionId/answer", async (c) => {
    const { chosen } = await body(
      c,
      z.strictObject({ chosen: z.union([z.literal(0), z.literal(1)]) }),
    );
    const { issue } = issueFor(engine, c, c.req.param("issueId"));
    const decisionId = c.req.param("decisionId");
    engine.preservedRefs.choose(issue, c.get("personId"), decisionId, chosen);
    return c.json({ decisionId });
  });

  app.post("/api/issues/:issueId/preserved-refs/decisions/:decisionId/execute", async (c) => {
    const { issue } = issueFor(engine, c, c.req.param("issueId"));
    return c.json(
      await engine.preservedRefs.execute(issue, c.get("personId"), c.req.param("decisionId")),
    );
  });

  app.post("/api/issues/:issueId/preserved-refs/decisions/:decisionId/retire", async (c) => {
    const { issue } = issueFor(engine, c, c.req.param("issueId"));
    return c.json(
      await engine.preservedRefs.retire(issue, c.get("personId"), c.req.param("decisionId")),
    );
  });

  app.patch("/api/issues/:issueId", async (c) => {
    const { issue, project } = issueFor(engine, c, c.req.param("issueId"));
    const input = await body(c, IssuePatchInput);
    checkIssueRefs(engine, project.id, project.ownerId, input, issue.id);
    const changeMeta = meta(c, issue.threadId);
    const { changed, dispatch } = engine.log.transaction(() => {
      const before = found(board.getIssue(issue.id), "The issue");
      const changed = board.updateIssue(issue.id, input, changeMeta);
      const delegate = input.delegateId;
      const dispatch =
        delegate &&
        (delegate !== before.delegateId || board.canRetryIssueDelegate(before, delegate))
          ? engine.prepareIssueDelegate(changed, delegate, changeMeta, true)
          : undefined;
      return { changed: board.getIssue(changed.id) ?? changed, dispatch };
    });
    const outcome = await dispatchIssueDelegate(dispatch);
    return c.json({
      issue: issueView(board.getIssue(changed.id) ?? changed, project.key),
      ...(outcome === undefined ? {} : { dispatch: outcome }),
    });
  });

  app.patch("/api/issues/:issueId/status", async (c) => {
    const { issue, project } = issueFor(engine, c, c.req.param("issueId"));
    const input = await body(c, StatusInput);
    const changed = board.updateIssue(issue.id, input, meta(c, issue.threadId));
    return c.json({ issue: issueView(changed, project.key) });
  });

  app.get("/api/issues/:issueId/labels", (c) => {
    const { issue } = issueFor(engine, c, c.req.param("issueId"));
    const { rows: labels, nextCursor } = keyed(c, board.listIssueLabels(issue.id));
    return c.json({ labels, nextCursor });
  });

  app.put("/api/issues/:issueId/labels", async (c) => {
    const { issue } = issueFor(engine, c, c.req.param("issueId"));
    const input = await body(c, LabelsInput);
    const labels = board.setIssueLabels(issue.id, input.labelIds, meta(c, issue.threadId));
    return c.json({ labels });
  });

  app.get("/api/issues/:issueId/relations", (c) => {
    const { issue } = issueFor(engine, c, c.req.param("issueId"));
    const { rows: relations, nextCursor } = paginate(c, board.listRelations(issue.id), (row) =>
      JSON.stringify([row.issueId, row.relatedId, row.type]),
    );
    return c.json({ relations, nextCursor });
  });

  app.post("/api/issues/:issueId/relations", async (c) => {
    const { issue } = issueFor(engine, c, c.req.param("issueId"));
    const input = await body(c, RelationInput);
    if (board.getIssue(input.relatedId)?.projectId !== issue.projectId)
      throw notFound("The related issue");
    return c.json(
      {
        relation: board.addRelation(issue.id, input.relatedId, input.type, meta(c, issue.threadId)),
      },
      201,
    );
  });

  app.delete("/api/issues/:issueId/relations/:relatedId/:type", (c) => {
    const { issue } = issueFor(engine, c, c.req.param("issueId"));
    const relatedId = c.req.param("relatedId");
    if (board.getIssue(relatedId)?.projectId !== issue.projectId)
      throw notFound("The related issue");
    const type = parse(RelationType, c.req.param("type"));
    board.removeRelation(issue.id, relatedId, type, meta(c, issue.threadId));
    return c.body(null, 204);
  });

  app.get("/api/issues/:issueId/comments", (c) => {
    const { issue } = issueFor(engine, c, c.req.param("issueId"));
    return c.json(readBoardComments(board, issue, rawPage(c)));
  });

  app.post("/api/issues/:issueId/comments", async (c) => {
    const { issue, project } = issueFor(engine, c, c.req.param("issueId"));
    const input = await body(c, NewCommentInput);
    const changeMeta = meta(c, issue.threadId);
    const result = await runBoardPost(
      engine.boardCalls,
      {
        actorId: changeMeta.actor.id,
        scope: `api.comment.create:${issue.id}`,
        key: postKey(c),
        input,
      },
      () => {
        if (input.parentId && board.getComment(input.parentId)?.issueId !== issue.id)
          throw notFound("The parent comment");
        const comment = board.addComment(
          { issueId: issue.id, body: input.body, parentId: input.parentId ?? undefined },
          changeMeta,
        );
        const mentions = engine.preparePostMentions(
          project,
          issue,
          comment.body,
          comment.id,
          changeMeta,
        );
        return {
          postId: mentions.postId,
          provisional: {
            comment,
            ...(mentions.provisional.length === 0
              ? {}
              : { mentionDispatches: mentions.provisional }),
          },
        };
      },
    );
    return c.json(result, 201);
  });

  app.patch("/api/comments/:commentId", async (c) => {
    const before = found(board.getComment(c.req.param("commentId")), "The comment");
    const { issue } = issueFor(engine, c, before.issueId);
    const input = await body(c, CommentPatchInput);
    const comment = board.editComment(before.id, input.body, meta(c, issue.threadId));
    return c.json({ comment });
  });

  app.get("/api/issues/:issueId/sessions", (c) => {
    const { issue } = issueFor(engine, c, c.req.param("issueId"));
    const { rows: sessions, nextCursor } = keyed(c, board.listSessions(issue.id));
    const blocked = board.chainLimitedWorkerNotices(
      issue,
      sessions.map(({ id }) => id),
    );
    const reasons = workerSelectionReasons(engine, issue, sessions);
    return c.json({
      sessions: sessions.map((session) => {
        const selectionReason = reasons.get(session.id);
        return {
          ...board.sessionView(session),
          ...(blocked.has(session.id) ? { noticeBlocked: "agent_chain_limit" as const } : {}),
          ...(selectionReason === undefined ? {} : { selectionReason }),
        };
      }),
      nextCursor,
    });
  });

  app.get("/api/sessions/:sessionId", (c) => {
    const session = sessionFor(engine, c, c.req.param("sessionId"));
    return c.json({ session: board.sessionView(session) });
  });

  app.get("/api/sessions/:sessionId/activities", (c) => {
    const session = sessionFor(engine, c, c.req.param("sessionId"));
    const value = c.req.query("includeEphemeral");
    const includeEphemeral =
      value === undefined ? false : parse(z.enum(["true", "false"]), value) === "true";
    const { rows: activities, nextCursor } = board.pageActivities(session.id, {
      ...storedPage(c),
      includeEphemeral,
    });
    return c.json({ activities, nextCursor });
  });

  app.get("/api/issues/:issueId/links", (c) => {
    const { issue, project } = issueFor(engine, c, c.req.param("issueId"));
    const { rows: links, nextCursor } = board.pageLinks(issue.id, storedPage(c));
    const refreshable = refreshablePullLinkIds(board, issue, project, links);
    const managedLinks = links.filter((link) => refreshable.has(link.id));
    const verified = board.verifiedPullCheckIds(issue, managedLinks);
    const blocked = board.blockedPullCompletionIds(issue, managedLinks);
    const repo = projectSettings(project).repo;
    const legacyNonDraftUrls = new Set<string>();
    if (repo !== undefined && managedLinks.length > 0) {
      const nonDraft = new Set(
        engine.log
          .list({ projectId: project.id, issueId: issue.id, types: ["issue.pull_open_reconciled"] })
          .map(({ line }) => line.payload)
          .filter(
            (entry) =>
              entry.repo === repo && entry.draft === false && entry.legacyNonDraft === true,
          )
          .map((entry) => entry.number),
      );
      if (nonDraft.size > 0)
        for (const pull of board.listIssuePulls(
          issue.id,
          repo,
          managedLinks.map((link) => link.url),
        )) {
          if (nonDraft.has(pull.pr)) legacyNonDraftUrls.add(pull.url);
        }
    }
    return c.json({
      links: links.map((link) => ({
        ...link,
        externalState: verified.has(link.id)
          ? link.externalState
          : withoutPullCheck(link.externalState),
        ...(refreshable.has(link.id) ? { refreshable: true } : {}),
        ...(refreshable.has(link.id) && legacyNonDraftUrls.has(link.url)
          ? { legacyNonDraft: true as const }
          : {}),
        ...(blocked.has(link.id) ? { completionBlocked: "issue_status_changed" as const } : {}),
        ...(verified.has(link.id) ? { checkedAt: link.externalState?.checkedAt } : {}),
      })),
      nextCursor,
    });
  });

  app.post("/api/projects/:projectId/issues/:issueId/links/refresh", async (c) => {
    const projectId = c.req.param("projectId");
    const issueId = c.req.param("issueId");
    const personId = c.get("personId");
    c.header("Cache-Control", "no-store");
    return c.json(await engine.refreshIssuePulls(projectId, issueId, personId));
  });

  app.post("/api/issues/:issueId/links", async (c) => {
    const { issue } = issueFor(engine, c, c.req.param("issueId"));
    const input = await body(c, LinkInput);
    const { link, exists } = engine.log.transaction(() => {
      const exists = board.hasLink(issue.id, input.url);
      const externalState = withoutPullCheck(input.externalState);
      const link = board.upsertLink(
        issue.id,
        {
          ...input,
          ...(externalState === undefined ? {} : { externalState }),
        },
        meta(c, issue.threadId),
      );
      return { link, exists };
    });
    return c.json({ link }, exists ? 200 : 201);
  });

  app.patch("/api/links/:linkId", async (c) => {
    const before = found(board.getLink(c.req.param("linkId")), "The link");
    const { issue } = issueFor(engine, c, before.issueId);
    const input = await body(c, LinkStateInput);
    const link = board.updateLinkState(
      before.id,
      withoutPullCheck(input.externalState) ?? null,
      meta(c, issue.threadId),
    );
    return c.json({ link });
  });

  app.delete("/api/links/:linkId", (c) => {
    const link = found(board.getLink(c.req.param("linkId")), "The link");
    const { issue } = issueFor(engine, c, link.issueId);
    board.removeLink(link.id, meta(c, issue.threadId));
    return c.body(null, 204);
  });

  app.get("/api/projects/:projectId/documents", (c) => {
    const project = member(engine, c, c.req.param("projectId"));
    const { rows: documents, nextCursor } = board.pageDocuments(project.id, storedPage(c));
    return c.json({ documents, nextCursor });
  });

  app.post("/api/projects/:projectId/documents", async (c) => {
    const project = member(engine, c, c.req.param("projectId"));
    const input = await body(c, DocumentInput);
    const changeMeta = meta(c);
    const key = postKey(c);
    if (key === undefined) {
      const document = board.createDocument({ ...input, projectId: project.id }, changeMeta);
      return c.json({ document }, 201);
    }
    const result = await runBoardPost(
      engine.boardCalls,
      {
        actorId: changeMeta.actor.id,
        scope: `api.document.create:${project.id}`,
        key,
        input,
      },
      () => {
        const document = board.createDocument({ ...input, projectId: project.id }, changeMeta);
        return { postId: document.id, provisional: { document } };
      },
    );
    return c.json(result, 201);
  });

  app.get("/api/documents/:documentId", (c) => {
    const document = found(board.getDocument(c.req.param("documentId")), "The document");
    member(engine, c, document.projectId);
    return c.json({ document });
  });

  app.patch("/api/documents/:documentId", async (c) => {
    const before = found(board.getDocument(c.req.param("documentId")), "The document");
    member(engine, c, before.projectId);
    const input = await body(c, DocumentPatchInput);
    return c.json({ document: board.updateDocument(before.id, input, meta(c)) });
  });

  app.get("/api/issues/:issueId/mentions", (c) => {
    const { issue } = issueFor(engine, c, c.req.param("issueId"));
    const { rows: mentions, nextCursor } = keyed(c, board.listMentions(issue.id));
    return c.json({ mentions, nextCursor });
  });
}
