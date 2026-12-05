import { redactSecrets } from "@cow-harness/policy";
import { Timestamp, ULID_PATTERN } from "@cow-harness/protocol";
import type { Hono } from "hono";
import { z } from "zod";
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

type SortKey = Pick<InboxEntry, "createdAt" | "kind" | "id">;
const kindPrefixes = { mention: "men_", decision: "dec_", blocked_session: "ses_" } as const;
const Boundary = z.tuple([
  Timestamp,
  z.enum(["mention", "decision", "blocked_session"]),
  z.string().length(30),
]);

function compare(a: SortKey, b: SortKey): number {
  return (
    b.createdAt.localeCompare(a.createdAt) ||
    b.kind.localeCompare(a.kind) ||
    b.id.localeCompare(a.id)
  );
}

function encodeBoundary(entry: SortKey): string {
  return Buffer.from(JSON.stringify([entry.createdAt, entry.kind, entry.id])).toString("base64url");
}

function decodeBoundary(cursor: string): SortKey {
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

function pageInbox(entries: InboxEntry[], query: { limit?: string; cursor?: string }) {
  const limit = pageLimit(query.limit);
  const boundary = query.cursor === undefined ? undefined : decodeBoundary(query.cursor);
  const eligible =
    boundary === undefined ? entries : entries.filter((row) => compare(row, boundary) > 0);
  eligible.sort(compare);
  const items = eligible.slice(0, limit);
  const last = items.at(-1);
  return {
    items,
    nextCursor: last !== undefined && eligible.length > limit ? encodeBoundary(last) : null,
  };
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
    const mentions = board.listInboxMentions(project.id, person);
    const query = { limit: c.req.query("limit"), cursor: c.req.query("cursor") };
    // The documented mentions-only shape remains available for existing clients.
    if (c.req.query("view") !== "all") {
      const { rows, nextCursor } = pageRows(mentions, query, (entry) => entry.id);
      return c.json({ mentions: rows, nextCursor });
    }
    const issueLink = (issue: IssueRow): IssueLink => ({
      id: issue.id,
      key: `${project.key}-${issue.number}`,
      title: issue.title,
    });
    const issueFor = (id: string | null) => {
      const issue = id === null ? undefined : board.getIssue(id);
      return issue?.projectId === project.id ? issue : undefined;
    };
    const entries: InboxEntry[] = [];
    for (const mention of mentions) {
      const issue = issueFor(mention.issueId);
      if (issue !== undefined) {
        entries.push({
          id: mention.id,
          kind: "mention",
          createdAt: mention.createdAt,
          issue: issueLink(issue),
          threadId: issue.threadId,
          commentId: mention.commentId,
        });
      }
    }
    for (const { card, thread } of board.listOpenInboxDecisions(project.id)) {
      const issue = issueFor(card.issueId);
      entries.push({
        id: card.id,
        kind: "decision",
        createdAt: card.createdAt,
        threadId: thread.id,
        threadTitle: thread.title,
        issue: issue === undefined ? null : issueLink(issue),
      });
    }
    for (const { session, issue } of board.listWaitingInboxSessions(project.id)) {
      const evidence = board.latestInboxElicitation(session.id);
      entries.push({
        id: session.id,
        kind: "blocked_session",
        createdAt: evidence?.createdAt ?? session.updatedAt,
        issue: issueLink(issue),
        threadId: issue.threadId,
        reason: blocker(evidence?.body),
      });
    }
    return c.json(pageInbox(entries, query));
  });
}
