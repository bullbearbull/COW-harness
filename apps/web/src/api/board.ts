import { ApiClient, projectPath } from "./client";

export type Cursor = number | string;
export interface BoardPage<Row, C extends Cursor> {
  rows: Row[];
  nextCursor: C | null;
}

export interface BoardStatus {
  id: string;
  teamId: string;
  name: string;
  type: string;
  position: number;
}

export interface BoardTeam {
  id: string;
  key: string;
  name: string;
  statuses: BoardStatus[];
}

export interface BoardLabel {
  id: string;
  teamId: string;
  name: string;
  color: string;
}

export interface BoardIssue {
  id: string;
  teamId: string | null;
  key: string;
  title: string;
  description: string;
  statusId: string;
  threadId: string | null;
}

export interface BoardComment {
  id: string;
  parentId: string | null;
  authorId: string;
  body: string;
  createdAt: string;
  editedAt: string | null;
}

export interface BoardSession {
  id: string;
  roleId: string;
  model: string | null;
  effort: string | null;
  state: string;
  createdAt: string;
}

export interface BoardActivity {
  id: string;
  type: string;
  body?: unknown;
  action?: string;
  parameter?: string;
  result?: string;
}

export interface BoardLink {
  id: string;
  kind: "pull_request" | "url";
  url: string;
  relation: "closes" | "contributes" | "links";
  externalState: Record<string, unknown> | null;
}

export interface BoardMention {
  id: string;
  issueId: string;
  commentId: string | null;
  createdAt: string;
}

interface IssueFilters {
  teamId?: string;
  labelIds?: readonly string[];
}

function issuePath(id: string) {
  return `/api/issues/${encodeURIComponent(id)}`;
}

/** The project board API uses the same authenticated transport as chat and threads. */
export class BoardClient extends ApiClient {
  listTeams(cursor?: string, signal?: AbortSignal) {
    return this.page<BoardTeam, string, "teams">(
      `${projectPath(this.connection)}/teams`,
      "teams",
      cursor,
      signal,
    );
  }

  listLabels(teamId: string, cursor?: string, signal?: AbortSignal) {
    return this.page<BoardLabel, string, "labels">(
      `/api/teams/${encodeURIComponent(teamId)}/labels`,
      "labels",
      cursor,
      signal,
    );
  }

  listIssues({ teamId, labelIds }: IssueFilters, cursor?: number, signal?: AbortSignal) {
    const query = new URLSearchParams();
    if (teamId !== undefined) query.set("teamId", teamId);
    for (const labelId of labelIds ?? []) query.append("labelIds", labelId);
    return this.page<BoardIssue, number, "issues">(
      `${projectPath(this.connection)}/issues`,
      "issues",
      cursor,
      signal,
      query,
    );
  }

  async getIssue(id: string, signal?: AbortSignal) {
    const result = await this.request<{ issue: BoardIssue }>(issuePath(id), undefined, signal);
    return result.issue;
  }

  listComments(id: string, cursor?: string, signal?: AbortSignal) {
    return this.page<BoardComment, string, "comments">(
      `${issuePath(id)}/comments`,
      "comments",
      cursor,
      signal,
    );
  }

  postComment(id: string, body: string) {
    return this.request<{ comment: BoardComment }>(`${issuePath(id)}/comments`, { body });
  }

  listSessions(id: string, cursor?: string, signal?: AbortSignal) {
    return this.page<BoardSession, string, "sessions">(
      `${issuePath(id)}/sessions`,
      "sessions",
      cursor,
      signal,
    );
  }

  listActivities(id: string, cursor?: string, signal?: AbortSignal) {
    return this.page<BoardActivity, string, "activities">(
      `/api/sessions/${encodeURIComponent(id)}/activities`,
      "activities",
      cursor,
      signal,
    );
  }

  listLinks(id: string, cursor?: string, signal?: AbortSignal) {
    return this.page<BoardLink, string, "links">(`${issuePath(id)}/links`, "links", cursor, signal);
  }

  listInbox(cursor?: string, signal?: AbortSignal) {
    return this.page<BoardMention, string, "mentions">(
      `${projectPath(this.connection)}/inbox`,
      "mentions",
      cursor,
      signal,
    );
  }

  private async page<Row, C extends Cursor, Key extends string>(
    path: string,
    key: Key,
    cursor?: C,
    signal?: AbortSignal,
    query = new URLSearchParams(),
  ): Promise<BoardPage<Row, C>> {
    if (cursor !== undefined) query.set("cursor", String(cursor));
    const qs = query.toString();
    const result = await this.request<Record<Key, Row[]> & { nextCursor: C | null }>(
      qs === "" ? path : `${path}?${qs}`,
      undefined,
      signal,
    );
    return { rows: result[key], nextCursor: result.nextCursor };
  }
}
