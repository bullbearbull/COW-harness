import { redactSecrets } from "@cow-harness/policy";
import type { Hono } from "hono";
import type { IssueRow } from "../board.js";
import type { Engine } from "../engine.js";
import type { ApiEnv } from "./app.js";
import { pageRows } from "./pagination.js";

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
    entries.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id));
    const { rows, nextCursor } = pageRows(entries, query, ({ kind, id }) => `${kind}:${id}`);
    return c.json({ items: rows, nextCursor });
  });
}
