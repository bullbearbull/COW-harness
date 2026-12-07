import { createHash } from "node:crypto";
import {
  Activity,
  ActorKind,
  type ActorRef,
  type ThreadId,
  Timestamp,
} from "@cow-harness/protocol";
import { and, asc, desc, eq, gt, inArray, isNull, lt, or, type SQL, sql } from "drizzle-orm";
import type {
  ActorRow,
  ChangeMeta,
  CommentRow,
  IssueRow,
  ProjectRow,
  SessionRow,
  StatusRow,
} from "../board.js";
import type { Clock } from "../clock.js";
import type { Db } from "../db/open.js";
import * as t from "../db/schema.js";
import { isDecisionMemorySubject } from "../decision-memory.js";
import type { EventLog } from "../events/log.js";
import type { IdGenerator } from "../ids.js";
import { notFound, ToolFailure } from "../tools/errors.js";

export type TeamRow = typeof t.team.$inferSelect;
export type LabelRow = typeof t.label.$inferSelect;
export type IssueRelationRow = typeof t.issueRelation.$inferSelect;
export type MentionRow = typeof t.mention.$inferSelect;
export type LinkRow = typeof t.link.$inferSelect;
export type DocumentRow = typeof t.document.$inferSelect;
export type MemoryRow = typeof t.memory.$inferSelect;
type ActivityRow = typeof t.agentActivity.$inferSelect;
type WithoutId<T> = T extends Activity ? Omit<T, "id"> : never;
export type NewActivity = WithoutId<Activity>;

export interface IssueFilter {
  teamId?: string;
  statusIds?: readonly string[];
  statusTypes?: readonly string[];
  labelIds?: readonly string[];
  assigneeId?: string;
  delegateId?: string;
  text?: string;
  limit?: number;
  cursor?: number;
}

export type NewLink = Pick<LinkRow, "kind" | "url" | "relation"> & {
  externalState?: LinkRow["externalState"];
};

interface StoredPage {
  limit: number;
  cursor?: string;
}

function readPage<T extends { id: string }, K>(
  page: StoredPage,
  find: (id: string) => K | undefined,
  read: (after: K | undefined, limit: number) => T[],
): { rows: T[]; nextCursor: string | null } {
  const after = page.cursor === undefined ? undefined : find(page.cursor);
  if (page.cursor !== undefined && after === undefined) {
    throw new ToolFailure("invalid_input", "The cursor is not in this list.");
  }
  const values = read(after, page.limit + 1);
  const rows = values.slice(0, page.limit);
  return { rows, nextCursor: values.length > page.limit ? (rows.at(-1)?.id ?? null) : null };
}

function linkCursor(row: Pick<LinkRow, "issueId" | "createdAt" | "id">): string {
  return Buffer.from(JSON.stringify([row.issueId, row.createdAt, row.id])).toString("base64url");
}

function linkPosition(cursor: string, issueId: string): { createdAt: string; id: string } {
  try {
    const bytes = Buffer.from(cursor, "base64url");
    if (bytes.toString("base64url") !== cursor) throw new Error();
    const raw: unknown = JSON.parse(bytes.toString("utf8"));
    if (Array.isArray(raw) && raw.length === 3) {
      const [scope, createdAt, id] = raw;
      if (
        scope === issueId &&
        typeof createdAt === "string" &&
        Timestamp.safeParse(createdAt).success &&
        typeof id === "string" &&
        /^lnk_[0-9A-HJKMNP-TV-Z]{26}$/u.test(id)
      ) {
        return { createdAt, id };
      }
    }
  } catch {
    // Do not repeat caller data in the error.
  }
  throw new ToolFailure("invalid_input", "The cursor is not in this list.");
}

export const DEFAULT_STATUSES = [
  { id: "backlog", name: "Backlog", type: "backlog" },
  { id: "todo", name: "Todo", type: "unstarted" },
  { id: "in_progress", name: "In Progress", type: "started" },
  { id: "in_review", name: "In Review", type: "review" },
  { id: "done", name: "Done", type: "completed" },
  { id: "canceled", name: "Canceled", type: "canceled" },
  { id: "duplicate", name: "Duplicate", type: "canceled" },
] as const;

const SYSTEM: ActorRef = { kind: "system", id: "act_00000000000000000000000000" };
const SYSTEM_META: ChangeMeta = { actor: SYSTEM, trust: "relay", threadId: null };

export function defaultTeamId(projectId: string): string {
  return `tem_${projectId}`;
}

function asActivity(row: ActivityRow): Activity {
  const base = { id: row.id, sessionId: row.sessionId, authorId: row.authorId, type: row.type };
  const ephemeral = row.ephemeral ? { ephemeral: true } : {};
  if (row.type === "action") {
    return Activity.parse({
      ...base,
      action: row.action,
      ...(row.parameter === null ? {} : { parameter: row.parameter }),
      ...(row.result === null ? {} : { result: row.result }),
      ...ephemeral,
    });
  }
  return Activity.parse({ ...base, body: row.body, ...ephemeral });
}

function checkedActivity(value: unknown): Activity {
  const result = Activity.safeParse(value);
  if (!result.success)
    throw new ToolFailure("invalid_input", "The activity does not match its kind.");
  return result.data;
}

/** Team-scoped board storage and its event records. */
export abstract class BoardData {
  constructor(
    private readonly dataDb: Db,
    private readonly dataLog: EventLog,
    private readonly dataIds: IdGenerator,
    private readonly dataClock: Clock,
  ) {}

  abstract getActor(id: string): ActorRow | undefined;
  abstract getProject(id: string): ProjectRow | undefined;
  abstract getIssue(id: string): IssueRow | undefined;
  abstract getComment(id: string): CommentRow | undefined;
  abstract getSession(id: string): SessionRow | undefined;
  abstract listStatuses(projectId: string, teamId: string): StatusRow[];

  private notify(
    projectId: string,
    type: string,
    payload: Record<string, unknown>,
    meta: ChangeMeta = SYSTEM_META,
  ) {
    this.dataLog.append({ projectId, type, payload, ...meta });
  }

  private byIssue(issue: IssueRow, meta?: ChangeMeta): ChangeMeta {
    return meta ?? { ...SYSTEM_META, threadId: issue.threadId as ThreadId | null };
  }

  private requireIssue(id: string): IssueRow {
    const issue = this.getIssue(id);
    if (!issue) throw notFound("The issue");
    return issue;
  }

  private requireProject(id: string): ProjectRow {
    const project = this.getProject(id);
    if (!project) throw notFound("The project");
    return project;
  }

  private requireTeam(id: string): TeamRow {
    const team = this.getTeam(id);
    if (!team) throw notFound("The team");
    return team;
  }

  protected teamForProject(projectId: string, teamId = defaultTeamId(projectId)): TeamRow {
    const team = this.requireTeam(teamId);
    if (team.projectId !== projectId) {
      throw new ToolFailure("invalid_input", "The team is not in this project.");
    }
    return team;
  }

  protected insertTeam(input: Omit<TeamRow, "createdAt">, isDefault: boolean, meta?: ChangeMeta) {
    const team = this.dataDb
      .insert(t.team)
      .values({ ...input, createdAt: this.dataClock.iso() })
      .returning()
      .get();
    this.dataDb
      .insert(t.status)
      .values(
        DEFAULT_STATUSES.map(({ id, ...status }, position) => ({
          ...status,
          id: isDefault ? id : `${team.id}:${id}`,
          projectId: team.projectId,
          teamId: team.id,
          position,
        })),
      )
      .run();
    this.notify(team.projectId, "issue.team_created", { teamId: team.id, key: team.key }, meta);
    return team;
  }

  createTeam(input: Pick<TeamRow, "projectId" | "key" | "name">, meta?: ChangeMeta): TeamRow {
    return this.dataLog.transaction(() => {
      this.requireProject(input.projectId);
      const existing = this.dataDb
        .select()
        .from(t.team)
        .where(and(eq(t.team.projectId, input.projectId), eq(t.team.key, input.key)))
        .get();
      if (existing) throw new ToolFailure("conflict", "The team key is already in use.");
      return this.insertTeam({ ...input, id: this.dataIds.next("tem") }, false, meta);
    });
  }

  listTeams(projectId: string): TeamRow[] {
    return this.dataDb
      .select()
      .from(t.team)
      .where(eq(t.team.projectId, projectId))
      .orderBy(asc(t.team.createdAt), asc(t.team.id))
      .all();
  }

  getTeam(id: string): TeamRow | undefined {
    return this.dataDb.select().from(t.team).where(eq(t.team.id, id)).get();
  }

  renameTeamStatus(
    teamId: string,
    statusId: string,
    requestedName: string,
    meta: ChangeMeta,
  ): StatusRow {
    return this.dataLog.transaction(() => {
      const team = this.requireTeam(teamId);
      const before = this.listStatuses(team.projectId, teamId);
      const current = before.find(({ id }) => id === statusId);
      if (!current) throw notFound("The team status");
      const name = requestedName.trim();
      if (!name || name.length > 250)
        throw new ToolFailure("invalid_input", "The status name must contain 1–250 characters.");
      if (before.some((row) => row.id !== statusId && row.name.trim() === name))
        throw new ToolFailure("conflict", "The status name is already in use in this team.");
      if (name === current.name) return current;
      const after = before.map((row) => (row.id === statusId ? { ...row, name } : row));
      this.dataDb
        .update(t.status)
        .set({ name })
        .where(
          and(
            eq(t.status.projectId, team.projectId),
            eq(t.status.teamId, teamId),
            eq(t.status.id, statusId),
          ),
        )
        .run();
      this.recordTeamStatuses(team, before, after, meta);
      return { ...current, name };
    });
  }

  reorderTeamStatuses(
    teamId: string,
    orderedIds: readonly string[],
    meta: ChangeMeta,
  ): StatusRow[] {
    return this.dataLog.transaction(() => {
      const team = this.requireTeam(teamId);
      const before = this.listStatuses(team.projectId, teamId);
      const byId = new Map(before.map((row) => [row.id, row]));
      if (orderedIds.length !== byId.size || new Set(orderedIds).size !== byId.size)
        throw new ToolFailure("invalid_input", "Supply every team status exactly once.");
      const after = orderedIds.map((id, position) => {
        const row = byId.get(id);
        if (!row) throw new ToolFailure("invalid_input", "Supply only statuses of this team.");
        return { ...row, position };
      });
      let changed = false;
      for (const row of after) {
        if (byId.get(row.id)?.position === row.position) continue;
        changed = true;
        this.dataDb
          .update(t.status)
          .set({ position: row.position })
          .where(
            and(
              eq(t.status.projectId, team.projectId),
              eq(t.status.teamId, teamId),
              eq(t.status.id, row.id),
            ),
          )
          .run();
      }
      if (changed) this.recordTeamStatuses(team, before, after, meta);
      return after;
    });
  }

  private recordTeamStatuses(
    team: TeamRow,
    before: readonly StatusRow[],
    after: readonly StatusRow[],
    meta: ChangeMeta,
  ) {
    const snapshot = (rows: readonly StatusRow[]) =>
      rows.map(({ id, name, position }) => ({ id, name, position }));
    this.notify(
      team.projectId,
      "issue.team_statuses_updated",
      { teamId: team.id, before: snapshot(before), after: snapshot(after) },
      meta,
    );
  }

  createLabel(input: Pick<LabelRow, "teamId" | "name" | "color">, meta?: ChangeMeta): LabelRow {
    return this.dataLog.transaction(() => {
      const team = this.requireTeam(input.teamId);
      const existing = this.dataDb
        .select()
        .from(t.label)
        .where(and(eq(t.label.teamId, input.teamId), eq(t.label.name, input.name)))
        .get();
      if (existing) throw new ToolFailure("conflict", "The label already exists in this team.");
      const label = this.dataDb
        .insert(t.label)
        .values({
          ...input,
          id: this.dataIds.next("lbl"),
          createdAt: this.dataClock.iso(),
        })
        .returning()
        .get();
      this.notify(
        team.projectId,
        "issue.label_created",
        { labelId: label.id, teamId: team.id },
        meta,
      );
      return label;
    });
  }

  listLabels(teamId: string): LabelRow[] {
    return this.dataDb
      .select()
      .from(t.label)
      .where(eq(t.label.teamId, teamId))
      .orderBy(asc(t.label.name), asc(t.label.id))
      .all();
  }

  setIssueLabels(issueId: string, labelIds: readonly string[], meta?: ChangeMeta): LabelRow[] {
    return this.dataLog.transaction(() => {
      const issue = this.requireIssue(issueId);
      const ids = [...new Set(labelIds)];
      const labels = this.dataDb.select().from(t.label).where(inArray(t.label.id, ids)).all();
      if (labels.length !== ids.length || labels.some((label) => label.teamId !== issue.teamId)) {
        throw new ToolFailure("invalid_input", "Every label must belong to the issue's team.");
      }
      this.dataDb.delete(t.issueLabel).where(eq(t.issueLabel.issueId, issueId)).run();
      if (ids.length > 0) {
        this.dataDb
          .insert(t.issueLabel)
          .values(ids.map((labelId) => ({ issueId, labelId })))
          .run();
      }
      this.notify(
        issue.projectId,
        "issue.labels_set",
        { issueId, labelIds: ids },
        this.byIssue(issue, meta),
      );
      return this.listIssueLabels(issueId);
    });
  }

  listIssueLabels(issueId: string): LabelRow[] {
    return this.dataDb
      .select({ label: t.label })
      .from(t.issueLabel)
      .innerJoin(t.label, eq(t.label.id, t.issueLabel.labelId))
      .where(eq(t.issueLabel.issueId, issueId))
      .orderBy(asc(t.label.name), asc(t.label.id))
      .all()
      .map(({ label }) => label);
  }

  addRelation(
    issueId: string,
    relatedId: string,
    type: IssueRelationRow["type"],
    meta?: ChangeMeta,
  ): IssueRelationRow {
    return this.dataLog.transaction(() => {
      const issue = this.requireIssue(issueId);
      const related = this.requireIssue(relatedId);
      if (issueId === relatedId || issue.projectId !== related.projectId) {
        throw new ToolFailure(
          "invalid_input",
          "A relation needs two distinct issues in the same project.",
        );
      }
      const key = and(
        eq(t.issueRelation.issueId, issueId),
        eq(t.issueRelation.relatedId, relatedId),
        eq(t.issueRelation.type, type),
      );
      if (this.dataDb.select().from(t.issueRelation).where(key).get()) {
        throw new ToolFailure("conflict", "The issue relation already exists.");
      }
      const relation = this.dataDb
        .insert(t.issueRelation)
        .values({ issueId, relatedId, type, createdAt: this.dataClock.iso() })
        .returning()
        .get();
      this.notify(
        issue.projectId,
        "issue.relation_added",
        { issueId, relatedId, type },
        this.byIssue(issue, meta),
      );
      return relation;
    });
  }

  removeRelation(
    issueId: string,
    relatedId: string,
    type: IssueRelationRow["type"],
    meta?: ChangeMeta,
  ): void {
    this.dataLog.transaction(() => {
      const issue = this.requireIssue(issueId);
      const row = this.dataDb
        .delete(t.issueRelation)
        .where(
          and(
            eq(t.issueRelation.issueId, issueId),
            eq(t.issueRelation.relatedId, relatedId),
            eq(t.issueRelation.type, type),
          ),
        )
        .returning()
        .get();
      if (!row) throw notFound("The issue relation");
      this.notify(
        issue.projectId,
        "issue.relation_removed",
        { issueId, relatedId, type },
        this.byIssue(issue, meta),
      );
    });
  }

  listRelations(issueId: string): IssueRelationRow[] {
    return this.dataDb
      .select()
      .from(t.issueRelation)
      .where(or(eq(t.issueRelation.issueId, issueId), eq(t.issueRelation.relatedId, issueId)))
      .orderBy(
        asc(t.issueRelation.createdAt),
        asc(t.issueRelation.issueId),
        asc(t.issueRelation.relatedId),
        asc(t.issueRelation.type),
      )
      .all();
  }

  editComment(id: string, body: string, meta: ChangeMeta): CommentRow {
    return this.dataLog.transaction(() => {
      const comment = this.getComment(id);
      if (!comment) throw notFound("The comment");
      if (comment.authorId !== meta.actor.id) {
        throw new ToolFailure("forbidden", "Only the comment's author can edit it.");
      }
      const issue = this.requireIssue(comment.issueId);
      const row = this.dataDb
        .update(t.comment)
        .set({ body, editedAt: this.dataClock.iso() })
        .where(eq(t.comment.id, id))
        .returning()
        .get();
      this.notify(
        issue.projectId,
        "comment.edited",
        { commentId: id, issueId: issue.id, body },
        meta,
      );
      return row;
    });
  }

  recordMentions(
    issueId: string,
    commentId: string | null,
    actorIds: readonly string[],
    meta?: ChangeMeta,
  ): MentionRow[] {
    return this.dataLog.transaction(() => {
      const issue = this.requireIssue(issueId);
      if (commentId !== null && this.getComment(commentId)?.issueId !== issueId) {
        throw new ToolFailure("invalid_input", "The comment does not belong to the issue.");
      }
      const ids = [...new Set(actorIds)];
      if (ids.length === 0) return [];
      if (ids.some((id) => !this.getActor(id))) throw notFound("A mentioned actor");
      const existing = this.dataDb
        .select()
        .from(t.mention)
        .where(
          and(
            eq(t.mention.issueId, issueId),
            commentId === null ? isNull(t.mention.commentId) : eq(t.mention.commentId, commentId),
          ),
        )
        .all();
      const byActor = new Map(existing.map((row) => [row.actorId, row]));
      const missing = ids.filter((id) => !byActor.has(id));
      if (missing.length === 0) return ids.flatMap((id) => byActor.get(id) ?? []);
      const createdAt = this.dataClock.iso();
      const mentions = this.dataDb
        .insert(t.mention)
        .values(
          missing.map((actorId) => ({
            id: this.dataIds.next("men"),
            issueId,
            commentId,
            actorId,
            sessionId: null,
            createdAt,
          })),
        )
        .returning()
        .all();
      this.notify(
        issue.projectId,
        "issue.mentions_recorded",
        { issueId, commentId, mentionIds: mentions.map(({ id }) => id), actorIds: missing },
        this.byIssue(issue, meta),
      );
      for (const row of mentions) byActor.set(row.actorId, row);
      return ids.flatMap((id) => byActor.get(id) ?? []);
    });
  }

  linkMentionSession(mentionId: string, sessionId: string, meta?: ChangeMeta): MentionRow {
    return this.dataLog.transaction(() => {
      const mention = this.dataDb.select().from(t.mention).where(eq(t.mention.id, mentionId)).get();
      if (!mention) throw notFound("The mention");
      const session = this.getSession(sessionId);
      if (!session) throw notFound("The session");
      if (session.issueId !== mention.issueId) {
        throw new ToolFailure(
          "invalid_input",
          "The session does not belong to the mentioned issue.",
        );
      }
      if (mention.sessionId === sessionId) return mention;
      const issue = this.requireIssue(mention.issueId);
      const row = this.dataDb
        .update(t.mention)
        .set({ sessionId })
        .where(eq(t.mention.id, mentionId))
        .returning()
        .get();
      this.notify(
        issue.projectId,
        "session.mention_linked",
        { issueId: issue.id, mentionId, sessionId },
        this.byIssue(issue, meta),
      );
      return row;
    });
  }

  listMentions(issueId: string): MentionRow[] {
    return this.dataDb
      .select()
      .from(t.mention)
      .where(eq(t.mention.issueId, issueId))
      .orderBy(asc(t.mention.createdAt), asc(t.mention.id))
      .all();
  }

  listInboxMentions(projectId: string, actorId: string): MentionRow[] {
    return this.dataDb
      .select({ mention: t.mention })
      .from(t.mention)
      .innerJoin(t.issue, eq(t.issue.id, t.mention.issueId))
      .where(and(eq(t.issue.projectId, projectId), eq(t.mention.actorId, actorId)))
      .orderBy(desc(t.mention.createdAt), desc(t.mention.id))
      .all()
      .map(({ mention }) => mention);
  }

  addActivity(
    input: NewActivity,
    meta?: ChangeMeta,
    eventShape: "nested" | "flat" = "nested",
  ): Activity {
    return this.dataLog.transaction(() => {
      const activity = checkedActivity({ ...input, id: this.dataIds.next("acv") });
      const session = this.getSession(activity.sessionId);
      if (!session) throw notFound("The session");
      const author = this.getActor(activity.authorId);
      if (!author) throw notFound("The author");
      const issue = this.requireIssue(session.issueId);
      const createdAt = this.dataClock.iso();
      this.dataDb
        .insert(t.agentActivity)
        .values({
          id: activity.id,
          sessionId: activity.sessionId,
          type: activity.type,
          body: "body" in activity ? activity.body : null,
          action: activity.type === "action" ? activity.action : null,
          parameter: activity.type === "action" ? (activity.parameter ?? null) : null,
          result: activity.type === "action" ? (activity.result ?? null) : null,
          ephemeral: "ephemeral" in activity && activity.ephemeral === true,
          authorId: activity.authorId,
          createdAt,
        })
        .run();
      this.touchSessionActivity(activity.sessionId, createdAt);
      this.notify(
        issue.projectId,
        "activity.created",
        eventShape === "flat" ? { ...activity } : { issueId: issue.id, activity },
        meta ?? {
          ...this.byIssue(issue),
          actor: { id: author.id, kind: ActorKind.parse(author.kind) },
        },
      );
      return activity;
    });
  }

  private touchSessionActivity(sessionId: string, lastActivityAt: string): void {
    this.dataDb
      .update(t.agentSession)
      .set({ lastActivityAt })
      .where(eq(t.agentSession.id, sessionId))
      .run();
  }

  completeAction(activityId: string, result: string, meta?: ChangeMeta): Activity {
    return this.dataLog.transaction(() => {
      const activity = this.dataDb
        .select()
        .from(t.agentActivity)
        .where(eq(t.agentActivity.id, activityId))
        .get();
      if (!activity) throw notFound("The activity");
      if (activity.type !== "action")
        throw new ToolFailure("invalid_input", "The activity is not an action.");
      if (activity.result !== null)
        throw new ToolFailure("conflict", "The action is already complete.");
      const completed = checkedActivity({ ...asActivity(activity), result });
      const session = this.getSession(activity.sessionId);
      if (!session) throw notFound("The session");
      const issue = this.requireIssue(session.issueId);
      this.dataDb
        .update(t.agentActivity)
        .set({ result })
        .where(and(eq(t.agentActivity.id, activityId), isNull(t.agentActivity.result)))
        .run();
      this.touchSessionActivity(activity.sessionId, this.dataClock.iso());
      this.notify(
        issue.projectId,
        "session.action_completed",
        { issueId: issue.id, activity: completed },
        this.byIssue(issue, meta),
      );
      return completed;
    });
  }

  listActivities(sessionId: string, { includeEphemeral = false } = {}): Activity[] {
    return this.dataDb
      .select()
      .from(t.agentActivity)
      .where(
        and(
          eq(t.agentActivity.sessionId, sessionId),
          includeEphemeral ? undefined : eq(t.agentActivity.ephemeral, false),
        ),
      )
      .orderBy(asc(t.agentActivity.createdAt), asc(t.agentActivity.id))
      .all()
      .map(asActivity);
  }

  pageActivities(
    sessionId: string,
    {
      includeEphemeral,
      limit,
      cursor,
    }: { includeEphemeral: boolean; limit: number; cursor?: string },
  ): { rows: Activity[]; nextCursor: string | null } {
    const scope = and(
      eq(t.agentActivity.sessionId, sessionId),
      includeEphemeral ? undefined : eq(t.agentActivity.ephemeral, false),
    );
    const after =
      cursor === undefined
        ? undefined
        : this.dataDb
            .select({ id: t.agentActivity.id, createdAt: t.agentActivity.createdAt })
            .from(t.agentActivity)
            .where(and(scope, eq(t.agentActivity.id, cursor)))
            .get();
    if (cursor !== undefined && after === undefined) {
      throw new ToolFailure("invalid_input", "The cursor is not in this list.");
    }
    const items = this.dataDb
      .select()
      .from(t.agentActivity)
      .where(
        and(
          scope,
          after === undefined
            ? undefined
            : or(
                gt(t.agentActivity.createdAt, after.createdAt),
                and(
                  eq(t.agentActivity.createdAt, after.createdAt),
                  gt(t.agentActivity.id, after.id),
                ),
              ),
        ),
      )
      .orderBy(asc(t.agentActivity.createdAt), asc(t.agentActivity.id))
      .limit(limit + 1)
      .all();
    const rows = items.slice(0, limit).map(asActivity);
    return { rows, nextCursor: items.length > limit ? (rows.at(-1)?.id ?? null) : null };
  }

  upsertLink(issueId: string, input: NewLink, meta?: ChangeMeta, checkedAt?: string): LinkRow {
    return this.dataLog.transaction(() => {
      const issue = this.requireIssue(issueId);
      const now = this.dataClock.iso();
      const externalState = this.linkExternalState(undefined, input.externalState, checkedAt);
      const keepStoredCheck = sql`CASE
        WHEN json_type(${t.link.externalState}, '$.checkedAt') = 'text'
          THEN json_set(${JSON.stringify(externalState ?? {})}, '$.checkedAt',
            json_extract(${t.link.externalState}, '$.checkedAt'))
        ELSE ${externalState === null ? null : JSON.stringify(externalState)}
        END`;
      const row = this.dataDb
        .insert(t.link)
        .values({
          ...input,
          externalState,
          issueId,
          id: this.dataIds.next("lnk"),
          createdAt: now,
          updatedAt: now,
        })
        .onConflictDoUpdate({
          target: [t.link.issueId, t.link.url],
          set: {
            kind: input.kind,
            relation: input.relation,
            ...(input.externalState === undefined && checkedAt === undefined
              ? {}
              : {
                  externalState: checkedAt === undefined ? keepStoredCheck : externalState,
                }),
            updatedAt: now,
          },
        })
        .returning()
        .get();
      const managed = and(eq(t.issuePull.issueId, issueId), eq(t.issuePull.url, row.url));
      if (row.kind !== "pull_request" || row.relation === "links") {
        this.dataDb.delete(t.issuePull).where(managed).run();
      } else if (row.relation === "contributes") {
        // A board edit may relinquish ownership, but only a validated repository
        // operation can establish a managed closes association.
        this.dataDb
          .update(t.issuePull)
          .set({ relation: "contributes" })
          .where(and(managed, eq(t.issuePull.relation, "closes")))
          .run();
      }
      this.notify(
        issue.projectId,
        "link.upserted",
        { issueId, linkId: row.id, kind: row.kind, relation: row.relation },
        this.byIssue(issue, meta),
      );
      return row;
    });
  }

  findIssueLink(issueId: string, url: string): LinkRow | undefined {
    return this.dataDb
      .select()
      .from(t.link)
      .where(and(eq(t.link.issueId, issueId), eq(t.link.url, url)))
      .get();
  }

  hasLink(issueId: string, url: string): boolean {
    return (
      this.dataDb
        .select({ id: t.link.id })
        .from(t.link)
        .where(and(eq(t.link.issueId, issueId), eq(t.link.url, url)))
        .get() !== undefined
    );
  }

  private linkExternalState(
    previous: LinkRow | undefined,
    requested: NewLink["externalState"],
    checkedAt?: string,
  ): LinkRow["externalState"] {
    if (requested === undefined && checkedAt === undefined) return previous?.externalState ?? null;
    const { checkedAt: _untrusted, ...next } = requested ?? {};
    const lastCheck = checkedAt ?? previous?.externalState?.checkedAt;
    // An explicit null clears caller-managed state, never the server timestamp.
    if (typeof lastCheck === "string") return { ...next, checkedAt: lastCheck };
    return requested == null ? null : next;
  }

  getLink(id: string): LinkRow | undefined {
    return this.dataDb.select().from(t.link).where(eq(t.link.id, id)).get();
  }

  updateLinkState(
    linkId: string,
    externalState: LinkRow["externalState"],
    meta?: ChangeMeta,
  ): LinkRow {
    return this.dataLog.transaction(() => {
      const row = this.dataDb
        .update(t.link)
        .set({
          externalState: this.linkExternalState(this.getLink(linkId), externalState),
          updatedAt: this.dataClock.iso(),
        })
        .where(eq(t.link.id, linkId))
        .returning()
        .get();
      if (!row) throw notFound("The link");
      const issue = this.requireIssue(row.issueId);
      this.notify(
        issue.projectId,
        "link.state_updated",
        { issueId: issue.id, linkId },
        this.byIssue(issue, meta),
      );
      return row;
    });
  }

  listLinks(issueId: string): LinkRow[] {
    return this.dataDb
      .select()
      .from(t.link)
      .where(eq(t.link.issueId, issueId))
      .orderBy(asc(t.link.createdAt), asc(t.link.id))
      .all();
  }

  pageLinks(issueId: string, { limit, cursor }: StoredPage) {
    const after = cursor === undefined ? undefined : linkPosition(cursor, issueId);
    const items = this.dataDb
      .select()
      .from(t.link)
      .where(
        and(
          eq(t.link.issueId, issueId),
          after === undefined
            ? undefined
            : or(
                gt(t.link.createdAt, after.createdAt),
                and(eq(t.link.createdAt, after.createdAt), gt(t.link.id, after.id)),
              ),
        ),
      )
      .orderBy(asc(t.link.createdAt), asc(t.link.id))
      .limit(limit + 1)
      .all();
    const rows = items.slice(0, limit);
    const last = rows.at(-1);
    return {
      rows,
      nextCursor: items.length > limit && last !== undefined ? linkCursor(last) : null,
    };
  }

  removeLink(linkId: string, meta?: ChangeMeta): void {
    this.dataLog.transaction(() => {
      const row = this.dataDb.delete(t.link).where(eq(t.link.id, linkId)).returning().get();
      if (!row) throw notFound("The link");
      // A human link later added at the same URL does not revive this relation.
      this.dataDb
        .delete(t.issuePull)
        .where(and(eq(t.issuePull.issueId, row.issueId), eq(t.issuePull.url, row.url)))
        .run();
      const issue = this.requireIssue(row.issueId);
      this.notify(
        issue.projectId,
        "link.removed",
        { issueId: issue.id, linkId, urlHash: createHash("sha256").update(row.url).digest("hex") },
        this.byIssue(issue, meta),
      );
    });
  }

  createDocument(
    input: Pick<DocumentRow, "projectId" | "title" | "body"> & { createdBy?: string },
    meta?: ChangeMeta,
  ): DocumentRow {
    return this.dataLog.transaction(() => {
      const project = this.requireProject(input.projectId);
      const createdBy = input.createdBy ?? meta?.actor.id ?? project.ownerId;
      const now = this.dataClock.iso();
      const row = this.dataDb
        .insert(t.document)
        .values({
          ...input,
          id: this.dataIds.next("doc"),
          createdBy,
          createdAt: now,
          updatedAt: now,
        })
        .returning()
        .get();
      this.notify(project.id, "issue.document_created", { documentId: row.id }, meta);
      return row;
    });
  }

  updateDocument(
    id: string,
    patch: Partial<Pick<DocumentRow, "title" | "body">>,
    meta?: ChangeMeta,
  ): DocumentRow {
    return this.dataLog.transaction(() => {
      const row = this.dataDb
        .update(t.document)
        .set({ ...patch, updatedAt: this.dataClock.iso() })
        .where(eq(t.document.id, id))
        .returning()
        .get();
      if (!row) throw notFound("The document");
      this.notify(row.projectId, "issue.document_updated", { documentId: id }, meta);
      return row;
    });
  }

  getDocument(id: string): DocumentRow | undefined {
    return this.dataDb.select().from(t.document).where(eq(t.document.id, id)).get();
  }

  listDocuments(projectId: string): DocumentRow[] {
    return this.dataDb
      .select()
      .from(t.document)
      .where(eq(t.document.projectId, projectId))
      .orderBy(asc(t.document.createdAt), asc(t.document.id))
      .all();
  }

  pageDocuments(projectId: string, page: StoredPage) {
    const scope = eq(t.document.projectId, projectId);
    return readPage(
      page,
      (id) =>
        this.dataDb
          .select()
          .from(t.document)
          .where(and(scope, eq(t.document.id, id)))
          .get(),
      (after, limit) =>
        this.dataDb
          .select()
          .from(t.document)
          .where(
            and(
              scope,
              after === undefined
                ? undefined
                : or(
                    gt(t.document.createdAt, after.createdAt),
                    and(eq(t.document.createdAt, after.createdAt), gt(t.document.id, after.id)),
                  ),
            ),
          )
          .orderBy(asc(t.document.createdAt), asc(t.document.id))
          .limit(limit)
          .all(),
    );
  }

  recordDecisionMemorySkipped(
    projectId: string,
    decisionId: string,
    reason: "memory_policy",
    meta: ChangeMeta,
  ): void {
    this.notify(projectId, "decision.memory_skipped", { decisionId, reason }, meta);
  }

  writeMemory(projectId: string, subject: string, content: string, meta: ChangeMeta): MemoryRow {
    if (meta.actor.kind !== "system" && isDecisionMemorySubject(subject)) {
      throw new ToolFailure(
        "reserved_subject",
        "This project memory subject is reserved for the system.",
      );
    }
    return this.dataLog.transaction(() => {
      this.requireProject(projectId);
      const previous = this.readMemory(projectId, subject);
      const values = { content, updatedBy: meta.actor.id, updatedAt: this.dataClock.iso() };
      const row = this.dataDb
        .insert(t.memory)
        .values({
          ...values,
          id: this.dataIds.next("mem"),
          projectId,
          subject,
        })
        .onConflictDoUpdate({ target: [t.memory.projectId, t.memory.subject], set: values })
        .returning()
        .get();
      this.notify(
        projectId,
        "memory.updated",
        {
          memoryId: row.id,
          subject,
          previousLength: previous?.content.length ?? 0,
          newLength: content.length,
        },
        meta,
      );
      return row;
    });
  }

  readMemory(projectId: string, subject: string): MemoryRow | undefined {
    return this.dataDb
      .select()
      .from(t.memory)
      .where(and(eq(t.memory.projectId, projectId), eq(t.memory.subject, subject)))
      .get();
  }

  hasMemorySubject(projectId: string, subject: string): boolean {
    return (
      this.dataDb
        .select({ subject: t.memory.subject })
        .from(t.memory)
        .where(and(eq(t.memory.projectId, projectId), eq(t.memory.subject, subject)))
        .get() !== undefined
    );
  }

  memoryCursorId(projectId: string, subject: string): string | undefined {
    return this.dataDb
      .select({ id: t.memory.id })
      .from(t.memory)
      .where(and(eq(t.memory.projectId, projectId), eq(t.memory.subject, subject)))
      .get()?.id;
  }

  memoryCursorSubject(projectId: string, id: string): string | undefined {
    return this.dataDb
      .select({ subject: t.memory.subject })
      .from(t.memory)
      .where(and(eq(t.memory.projectId, projectId), eq(t.memory.id, id)))
      .get()?.subject;
  }

  listMemorySubjects(projectId: string, page?: { after?: string; limit: number }): string[] {
    const query = this.dataDb
      .select({ subject: t.memory.subject })
      .from(t.memory)
      .where(
        and(
          eq(t.memory.projectId, projectId),
          page?.after === undefined ? undefined : gt(t.memory.subject, page.after),
        ),
      )
      .orderBy(asc(t.memory.subject));
    return (page === undefined ? query.all() : query.limit(page.limit).all()).map(
      ({ subject }) => subject,
    );
  }

  getIssueByNumber(projectId: string, number: number): IssueRow | undefined {
    return this.dataDb
      .select()
      .from(t.issue)
      .where(and(eq(t.issue.projectId, projectId), eq(t.issue.number, number)))
      .get();
  }

  listIssues(projectId: string, filter: IssueFilter = {}): IssueRow[] {
    const where: (SQL | undefined)[] = [eq(t.issue.projectId, projectId)];
    if (filter.teamId !== undefined) where.push(eq(t.issue.teamId, filter.teamId));
    if (filter.statusIds !== undefined) where.push(inArray(t.issue.statusId, filter.statusIds));
    if (filter.statusTypes !== undefined) {
      where.push(
        inArray(
          t.issue.statusId,
          this.dataDb
            .select({ id: t.status.id })
            .from(t.status)
            .where(
              and(eq(t.status.projectId, projectId), inArray(t.status.type, filter.statusTypes)),
            ),
        ),
      );
    }
    if (filter.labelIds !== undefined) {
      where.push(
        inArray(
          t.issue.id,
          this.dataDb
            .select({ issueId: t.issueLabel.issueId })
            .from(t.issueLabel)
            .where(inArray(t.issueLabel.labelId, filter.labelIds)),
        ),
      );
    }
    if (filter.assigneeId !== undefined) where.push(eq(t.issue.assigneeId, filter.assigneeId));
    if (filter.delegateId !== undefined) where.push(eq(t.issue.delegateId, filter.delegateId));
    if (filter.cursor !== undefined) where.push(lt(t.issue.number, filter.cursor));
    if (filter.text) {
      const value = `%${filter.text.replace(/[!%_]/g, "!$&")}%`;
      where.push(
        sql`(${t.issue.title} LIKE ${value} ESCAPE '!' OR ${t.issue.description} LIKE ${value} ESCAPE '!')`,
      );
    }
    const limit = filter.limit ?? 50;
    if (!Number.isSafeInteger(limit) || limit < 1) {
      throw new ToolFailure("invalid_input", "The limit must be a positive integer.");
    }
    return this.dataDb
      .select()
      .from(t.issue)
      .where(and(...where))
      .orderBy(desc(t.issue.number))
      .limit(Math.min(limit, 200))
      .all();
  }
}
