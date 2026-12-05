import { redactSecrets } from "@cow-harness/policy";
import { Timestamp, ULID_PATTERN } from "@cow-harness/protocol";
import type { Hono } from "hono";
import { z } from "zod";
import { INBOX_KINDS, type InboxSortKey, mergeInbox } from "../board/inbox.js";
import type { IssueRow } from "../board.js";
import type { Engine } from "../engine.js";
import { ToolFailure } from "../tools/errors.js";
import type { ApiEnv } from "./app.js";
import { pageLimit, pageRows } from "./pagination.js";

type IssueLink = { id: string; key: string; title: string };

type InboxEntry = {
  id: string;
  createdAt: string;
  issue: IssueLink | null;
  threadId: string | null;
} & (
  | { kind: "mention"; commentId: string | null }
  | { kind: "decision"; threadTitle: string }
  | { kind: "blocked_session"; reason: string }
);

const kindPrefixes = { mention: "men_", decision: "dec_", blocked_session: "ses_" } as const;
const Boundary = z.tuple([Timestamp, z.enum(INBOX_KINDS), z.string().length(30)]);

function encodeBoundary(entry: InboxSortKey): string {
  return Buffer.from(JSON.stringify([entry.createdAt, entry.kind, entry.id])).toString("base64url");
}

function decodeBoundary(cursor: string): InboxSortKey {
  try {
    if (cursor.length > 256 || !/^[A-Za-z0-9_-]+$/u.test(cursor)) throw new Error();
    const data = Buffer.from(cursor, "base64url");
    if (data.toString("base64url") !== cursor) throw new Error();
    const [createdAt, kind, id] = Boundary.parse(JSON.parse(data.toString("utf8")));
    if (!id.startsWith(kindPrefixes[kind]) || !ULID_PATTERN.test(id.slice(4))) throw new Error();
    return { createdAt, kind, id };
  } catch {
    throw new ToolFailure("invalid_input", "Invalid inbox cursor.");
  }
}

function blocker(body: unknown): string {
  const firstLine = typeof body === "string" ? body.split(/\r?\n/u, 1)[0]?.trim() : undefined;
  return firstLine
    ? redactSecrets(firstLine).text.slice(0, 160)
    : "The Worker is waiting for human input.";
}

export function registerInboxRoutes(app: Hono<ApiEnv>, engine: Engine) {
  app.get("/api/projects/:projectId/inbox", (c) => {
    const person = c.get("personId");
    const project = engine.requireMember(c.req.param("projectId"), person);
    c.header("Cache-Control", "no-store");
    const board = engine.board;
    const query = { limit: c.req.query("limit"), cursor: c.req.query("cursor") };
    // The documented mentions-only shape remains available for existing clients.
    if (c.req.query("view") !== "all") {
      const mentions = board.listInboxMentions(project.id, person);
      const { rows, nextCursor } = pageRows(mentions, query, (entry) => entry.id);
      return c.json({ mentions: rows, nextCursor });
    }
    const limit = pageLimit(query.limit);
    const boundary = query.cursor === undefined ? undefined : decodeBoundary(query.cursor);
    const sourceQuery = { boundary, take: limit + 1 };
    const mentions = board
      .pageInboxMentions(project.id, person, sourceQuery)
      .map((row) => ({ ...row, kind: "mention" as const }));
    const decisions = board
      .pageInboxDecisions(project.id, sourceQuery)
      .map((row) => ({ ...row, kind: "decision" as const }));
    const sessions = board
      .pageInboxWaitingSessions(project.id, sourceQuery)
      .map((row) => ({ ...row, kind: "blocked_session" as const }));
    const merged = mergeInbox<
      (typeof mentions)[number] | (typeof decisions)[number] | (typeof sessions)[number]
    >([mentions, decisions, sessions], limit + 1);
    const selected = merged.slice(0, limit);
    const last = selected.at(-1);
    const items: InboxEntry[] = selected.flatMap((row): InboxEntry[] => {
      const { id, createdAt } = row;
      const issueRow = row.issueId === null ? undefined : board.getIssue(row.issueId);
      const issue = issueRow?.projectId === project.id ? issueRow : undefined;
      if (row.kind === "decision") {
        const thread = board.getThread(row.threadId);
        return thread?.projectId === project.id
          ? [
              {
                id,
                kind: row.kind,
                createdAt,
                issue: issue === undefined ? null : issueLink(project.key, issue),
                threadId: thread.id,
                threadTitle: thread.title,
              },
            ]
          : [];
      }
      if (issue === undefined) return [];
      const base = {
        id,
        createdAt,
        issue: issueLink(project.key, issue),
        threadId: issue.threadId,
      };
      return row.kind === "mention"
        ? [{ ...base, kind: row.kind, commentId: row.commentId }]
        : [{ ...base, kind: row.kind, reason: blocker(board.latestInboxElicitation(id)?.body) }];
    });
    return c.json({
      items,
      nextCursor: last !== undefined && merged.length > limit ? encodeBoundary(last) : null,
    });
  });
}

function issueLink(projectKey: string, issue: IssueRow): IssueLink {
  return { id: issue.id, key: `${projectKey}-${issue.number}`, title: issue.title };
}
