import type { Activity, PreservedRetirement } from "@cow-harness/protocol";
import { ApiClient, projectPath } from "./client";
import type { ProjectMemory } from "./memory";
import type { SessionModelUsage } from "./usage";

/** An opaque server token; current issue lists may still return a JSON number. */
export type Cursor = string | number;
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

export type BoardRelationType = "blocks" | "related" | "duplicate";

export interface BoardRelation {
  issueId: string;
  relatedId: string;
  type: BoardRelationType;
}

interface BoardIssueResponse {
  issue: BoardIssue;
}

interface DispatchError {
  code: "upstream" | "timeout" | "not_found";
  message: string;
}

export type BoardDispatch =
  | { status: "started" | "prompted" | "pending"; sessionId: string }
  /** The gateway confirmed it rejected the operation. */
  | { status: "failed"; sessionId: string; error: DispatchError }
  /** Delivery was inconclusive. It must not be treated as a rejection or retried automatically. */
  | { status: "unknown"; sessionId: string; error: DispatchError };

/** Issue create/update only. Reading the issue or writing comments never returns dispatch. */
export interface BoardIssueWriteResponse extends BoardIssueResponse {
  dispatch?: BoardDispatch;
}

export interface BoardComment {
  id: string;
  parentId: string | null;
  authorId: string;
  body: string;
  createdAt: string;
  editedAt: string | null;
}

export interface BoardCommentWriteResponse {
  comment: BoardComment;
  mentionDispatches?: readonly {
    role?: string;
    status: "started" | "prompted" | "pending" | "denied" | "failed" | "unknown";
    error?: { code: string };
  }[];
}

export interface BoardSession {
  selectionReason?: string;
  noticeBlocked?: "agent_chain_limit";
  id: string;
  roleId: string;
  model: string | null;
  effort: string | null;
  state: string;
  createdAt: string;
}

export type BoardActivity = Activity;

export interface BoardLink {
  id: string;
  refreshable?: boolean;
  checkedAt?: string;
  completionBlocked?: "issue_status_changed";
  legacyNonDraft?: true;
  kind: "pull_request" | "url";
  url: string;
  relation: "closes" | "contributes" | "links";
  externalState: Record<string, unknown> | null;
}

export interface PreservedRef {
  issueId: string;
  ref: string;
  sha: string;
  branch: string | null;
  reason:
    | "push_not_confirmed"
    | "model_failed"
    | "repository_mismatch"
    | "publication_disabled"
    | "retained_without_publication";
  canDiscard: boolean;
  retired?: true;
  retirement?: PreservedRetirement;
  decision: { id: string; status: "open" | "answered" } | null;
}

export type InboxEntry = {
  id: string;
  createdAt: string;
  issue: { id: string; key: string | null; title: string | null } | null;
  threadId: string | null;
} & (
  | { kind: "mention"; commentId: string | null }
  | { kind: "decision"; threadTitle: string }
  | { kind: "blocked_session"; reason: string }
);

export type ReadRecoveryChoice = "continue" | "do_not_send";

interface ReadRecoveryKey {
  sessionId: string;
  generation: number;
  checkpoint: number;
}

export interface ReadRecoveryTicket extends ReadRecoveryKey {
  roleId: string;
  issueId: string;
  threadId: string | null;
  expiresAt: number;
  stopConfirmed: boolean;
  status: "awaiting_approval" | "expired" | "superseded" | "approved_waiting" | "declined";
  choice: ReadRecoveryChoice | null;
  chosenAt: number | null;
  recovery?: { state: "held" | "dispatching" | "unknown" | "recovered"; reason?: string };
}

export interface ReadRecoveryBatch {
  id: string;
  createdAt: number;
  tickets: ReadRecoveryTicket[];
}

export interface ReadRecoverySelection extends ReadRecoveryKey {
  choice: ReadRecoveryChoice;
}

export interface ReadRecoveryReceipt extends ReadRecoverySelection {
  chosenAt: number;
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
  async listMemory(
    cursor?: string,
    signal?: AbortSignal,
  ): Promise<BoardPage<{ id: string }, string>> {
    const path = `${projectPath(this.connection)}/memory`;
    const search = cursor === undefined ? "" : `?${new URLSearchParams({ cursor })}`;
    const { subjects, nextCursor } = await this.request<{
      subjects: string[];
      nextCursor: string | null;
    }>(path + search, undefined, signal, "GET", undefined, "no-store");
    return { rows: subjects.map((id) => ({ id })), nextCursor };
  }

  async getMemory(subject: string, signal?: AbortSignal): Promise<ProjectMemory> {
    const { memory } = await this.request<{ memory: ProjectMemory }>(
      `${projectPath(this.connection)}/memory/${encodeURIComponent(subject)}`,
      undefined,
      signal,
      "GET",
      undefined,
      "no-store",
    );
    return memory;
  }

  listTeams(cursor?: string, signal?: AbortSignal) {
    return this.page<BoardTeam, string, "teams">(
      `${projectPath(this.connection)}/teams`,
      "teams",
      cursor,
      signal,
    );
  }

  renameTeamStatus(teamId: string, statusId: string, name: string) {
    return this.request<{ status: BoardStatus }>(
      `/api/teams/${encodeURIComponent(teamId)}/statuses/${encodeURIComponent(statusId)}`,
      { name },
      undefined,
      "PATCH",
    );
  }

  reorderTeamStatuses(teamId: string, statusIds: readonly string[]) {
    return this.request<{ statuses: BoardStatus[] }>(
      `/api/teams/${encodeURIComponent(teamId)}/statuses`,
      { statusIds },
      undefined,
      "PUT",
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

  listIssues({ teamId, labelIds }: IssueFilters, cursor?: Cursor, signal?: AbortSignal) {
    const query = new URLSearchParams();
    if (teamId !== undefined) query.set("teamId", teamId);
    for (const labelId of labelIds ?? []) query.append("labelIds", labelId);
    return this.page<BoardIssue, Cursor, "issues">(
      `${projectPath(this.connection)}/issues`,
      "issues",
      cursor,
      signal,
      query,
    );
  }

  createIssue(
    input: { teamId: string; title: string; description: string; statusId: string },
    idempotencyKey: string,
  ) {
    return this.request<BoardIssueWriteResponse>(
      `${projectPath(this.connection)}/issues`,
      input,
      undefined,
      "POST",
      idempotencyKey,
    );
  }

  async getIssue(id: string, signal?: AbortSignal) {
    const result = await this.request<BoardIssueResponse>(issuePath(id), undefined, signal);
    return result.issue;
  }

  listIssueLabels(id: string, cursor?: string, signal?: AbortSignal) {
    return this.page<BoardLabel, string, "labels">(
      `${issuePath(id)}/labels`,
      "labels",
      cursor,
      signal,
    );
  }

  setIssueLabels(id: string, labelIds: readonly string[], signal?: AbortSignal) {
    return this.request<{ labels: BoardLabel[] }>(
      `${issuePath(id)}/labels`,
      { labelIds },
      signal,
      "PUT",
    );
  }

  async listIssueRelations(id: string, cursor?: string, signal?: AbortSignal) {
    const page = await this.page<BoardRelation, string, "relations">(
      `${issuePath(id)}/relations`,
      "relations",
      cursor,
      signal,
    );
    return {
      rows: page.rows.map((relation) => ({
        ...relation,
        id: JSON.stringify([relation.issueId, relation.relatedId, relation.type]),
      })),
      nextCursor: page.nextCursor,
    };
  }

  addIssueRelation(id: string, relatedId: string, type: BoardRelationType, signal?: AbortSignal) {
    return this.request<{ relation: BoardRelation }>(
      `${issuePath(id)}/relations`,
      { relatedId, type },
      signal,
      "POST",
    );
  }

  removeIssueRelation(
    id: string,
    relatedId: string,
    type: BoardRelationType,
    signal?: AbortSignal,
  ) {
    return this.request<void>(
      `${issuePath(id)}/relations/${encodeURIComponent(relatedId)}/${encodeURIComponent(type)}`,
      undefined,
      signal,
      "DELETE",
    );
  }

  async editIssue(
    id: string,
    input: Partial<Pick<BoardIssue, "title" | "description">>,
    signal?: AbortSignal,
  ) {
    const { issue } = await this.request<BoardIssueResponse>(
      issuePath(id),
      { title: input.title, description: input.description },
      signal,
      "PATCH",
    );
    return issue;
  }

  async setIssueStatus(id: string, statusId: string, signal?: AbortSignal) {
    const { issue } = await this.request<BoardIssueResponse>(
      `${issuePath(id)}/status`,
      { statusId },
      signal,
      "PATCH",
    );
    return issue;
  }

  async listPreservedRefs(id: string, signal?: AbortSignal) {
    const result = await this.request<{ refs: PreservedRef[] }>(
      `${issuePath(id)}/preserved-refs`,
      undefined,
      signal,
    );
    return result.refs;
  }

  requestPreservedRefDiscard(id: string, ref: string, sha: string) {
    return this.request<{ decisionId: string }>(`${issuePath(id)}/preserved-refs/decisions`, {
      ref,
      sha,
    });
  }

  answerPreservedRefDiscard(id: string, decisionId: string, chosen: 0 | 1) {
    return this.request<{ decisionId: string }>(
      `${issuePath(id)}/preserved-refs/decisions/${encodeURIComponent(decisionId)}/answer`,
      { chosen },
    );
  }

  executePreservedRefDiscard(id: string, decisionId: string) {
    return this.request<{ discarded: true } | { discarded: false; alreadyCleared: true }>(
      `${issuePath(id)}/preserved-refs/decisions/${encodeURIComponent(decisionId)}/execute`,
      {},
    );
  }

  retirePreservedRefDiscard(id: string, decisionId: string) {
    return this.request<{ retired: true }>(
      `${issuePath(id)}/preserved-refs/decisions/${encodeURIComponent(decisionId)}/retire`,
      {},
    );
  }

  listComments(id: string, cursor?: string, signal?: AbortSignal) {
    return this.page<BoardComment, string, "comments">(
      `${issuePath(id)}/comments`,
      "comments",
      cursor,
      signal,
    );
  }

  postComment(id: string, body: string, idempotencyKey: string) {
    return this.request<BoardCommentWriteResponse>(
      `${issuePath(id)}/comments`,
      { body },
      undefined,
      "POST",
      idempotencyKey,
    );
  }

  listSessions(id: string, cursor?: string, signal?: AbortSignal) {
    return this.page<BoardSession, string, "sessions">(
      `${issuePath(id)}/sessions`,
      "sessions",
      cursor,
      signal,
    );
  }

  listSessionUsage(id: string, cursor?: string, signal?: AbortSignal) {
    return this.page<SessionModelUsage, string, "rows">(
      `/api/sessions/${encodeURIComponent(id)}/usage`,
      "rows",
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

  refreshIssuePulls(id: string, signal?: AbortSignal) {
    return this.request<{ checkedAt: string | null }>(
      `${projectPath(this.connection)}/issues/${encodeURIComponent(id)}/links/refresh`,
      undefined,
      signal,
      "POST",
    );
  }

  async listReadRecovery(signal?: AbortSignal): Promise<ReadRecoveryBatch[]> {
    const { batches } = await this.request<{ batches: ReadRecoveryBatch[] }>(
      `${projectPath(this.connection)}/read-recovery`,
      undefined,
      signal,
      "GET",
      undefined,
      "no-store",
    );
    return batches;
  }

  chooseReadRecovery(
    { sessionId, generation, checkpoint, choice }: ReadRecoverySelection,
    signal?: AbortSignal,
  ): Promise<ReadRecoveryReceipt> {
    return this.request(
      `${projectPath(this.connection)}/read-recovery/choice`,
      { sessionId, generation, checkpoint, choice },
      signal,
      "POST",
    );
  }

  async listInbox(cursor?: string, signal?: AbortSignal): Promise<BoardPage<InboxEntry, string>> {
    const query = new URLSearchParams({ view: "all" });
    if (cursor !== undefined) query.set("cursor", cursor);
    const { items, mentions, nextCursor } = await this.request<{
      items?: InboxEntry[];
      mentions?: BoardMention[];
      nextCursor: string | null;
    }>(`${projectPath(this.connection)}/inbox?${query}`, undefined, signal);
    const rows =
      items ??
      mentions?.map(
        (mention): InboxEntry => ({
          id: mention.id,
          kind: "mention",
          createdAt: mention.createdAt,
          issue: { id: mention.issueId, key: null, title: null },
          threadId: null,
          commentId: mention.commentId,
        }),
      ) ??
      [];
    return { rows, nextCursor };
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
