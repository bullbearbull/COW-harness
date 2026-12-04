import { useCallback, useState } from "react";
import type { BoardClient, BoardLink, BoardSession } from "../api/board";
import { useBoardPages, useBoardRead } from "../api/board-read";
import { BoardReadStatus, LoadMore } from "./BoardReadStatus";
import { DecisionCard } from "./DecisionCard";
import { MessageForm } from "./MessageForm";

interface IssueProps {
  api: BoardClient;
  revision: number;
  id: string;
}

export function IssueDetail({
  api,
  revision,
  id,
  commentId,
}: IssueProps & { commentId?: string | undefined }) {
  const load = useCallback((signal: AbortSignal) => api.getIssue(id, signal), [api, id]);
  const read = useBoardRead(load, revision);
  const issue = read.data;

  return (
    <section aria-label="Issue details">
      <BoardReadStatus read={read} label="issue" />
      {issue && (
        <>
          <h2>
            {issue.key}: {issue.title}
          </h2>
          <section aria-label="Description">
            <h3>Description</h3>
            <p className="board-content">{issue.description || "No description."}</p>
          </section>
          <IssueComments api={api} revision={revision} id={id} commentId={commentId} />
          <IssueSessions api={api} revision={revision} id={id} />
          <IssueLinks api={api} revision={revision} id={id} />
          <section aria-label="Decisions in this issue’s thread">
            <h3>Decisions in this issue’s thread</h3>
            {issue.threadId === null ? (
              <p>This issue is not in a thread.</p>
            ) : (
              <ThreadDecisions
                key={issue.threadId}
                api={api}
                revision={revision}
                id={issue.threadId}
              />
            )}
          </section>
        </>
      )}
    </section>
  );
}

function IssueComments({
  api,
  revision,
  id,
  commentId,
}: IssueProps & { commentId?: string | undefined }) {
  const load = useCallback(
    (cursor: string | undefined, signal: AbortSignal) => api.listComments(id, cursor, signal),
    [api, id],
  );
  const comments = useBoardPages(
    load,
    revision,
    commentId === undefined ? {} : { seek: commentId },
  );
  return (
    <section aria-label="Comments">
      <h3>Comments</h3>
      <BoardReadStatus read={comments} label="comments" />
      {comments.data?.rows.length === 0 && <p>No comments yet.</p>}
      {commentId !== undefined &&
        comments.data &&
        !comments.data.rows.some((entry) => entry.id === commentId) && (
          <p>The mentioned comment is no longer available.</p>
        )}
      <ol className="messages">
        {comments.data?.rows.map((comment) => (
          <li key={comment.id}>
            {comment.id === commentId && <strong>Mentioned comment. </strong>}
            <time dateTime={comment.createdAt}>{comment.createdAt}</time>
            {comment.parentId !== null && <span> (Reply)</span>}
            {comment.editedAt !== null && <span> (Edited)</span>}
            <p>{comment.body}</p>
          </li>
        ))}
      </ol>
      <LoadMore read={comments} label="comments" />
      <MessageForm
        label="Issue comment"
        onSend={async (text) => {
          await api.postComment(id, text);
          comments.reload();
        }}
      />
    </section>
  );
}

function IssueSessions({ api, revision, id }: IssueProps) {
  const load = useCallback(
    (cursor: string | undefined, signal: AbortSignal) => api.listSessions(id, cursor, signal),
    [api, id],
  );
  const sessions = useBoardPages(load, revision);
  return (
    <section aria-label="Session timeline">
      <h3>Session timeline</h3>
      <BoardReadStatus read={sessions} label="sessions" />
      {sessions.data?.rows.length === 0 && <p>No sessions yet.</p>}
      <ol className="board-issues">
        {sessions.data?.rows.map((session) => (
          <li key={session.id}>
            <SessionActivity api={api} revision={revision} session={session} />
          </li>
        ))}
      </ol>
      <LoadMore read={sessions} label="sessions" />
    </section>
  );
}

function SessionActivity({
  api,
  revision,
  session,
}: Omit<IssueProps, "id"> & { session: BoardSession }) {
  const [open, setOpen] = useState(false);
  return (
    <details onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>
        {session.roleId}: {session.state}{" "}
        <time dateTime={session.createdAt}>{session.createdAt}</time>
      </summary>
      {session.model && <p>Model: {session.model}</p>}
      {session.effort && <p>Effort: {session.effort}</p>}
      <p>Plan: Not available from the API.</p>
      <p>Usage: Not available from the API.</p>
      {open && <ActivityList api={api} revision={revision} id={session.id} />}
    </details>
  );
}

function ActivityList({ api, revision, id }: IssueProps) {
  const load = useCallback(
    (cursor: string | undefined, signal: AbortSignal) => api.listActivities(id, cursor, signal),
    [api, id],
  );
  const activities = useBoardPages(load, revision);
  return (
    <>
      <BoardReadStatus read={activities} label="activities" />
      {activities.data?.rows.length === 0 && <p>No activity yet.</p>}
      <ol className="messages">
        {activities.data?.rows.map((row) => (
          <li key={row.id}>
            <strong>{row.type}</strong>
            {row.type === "action" ? (
              <>
                <p>{row.action}</p>
                {row.parameter && <p>{row.parameter}</p>}
                {row.result && <p>{row.result}</p>}
              </>
            ) : row.type === "response" ? (
              <p>{JSON.stringify(row.body)}</p>
            ) : (
              // Render the prompt as supplied by the server; never substitute the issue body.
              typeof row.body === "string" && <p>{row.body}</p>
            )}
          </li>
        ))}
      </ol>
      <LoadMore read={activities} label="activities" />
    </>
  );
}

function IssueLinks({ api, revision, id }: IssueProps) {
  const load = useCallback(
    (cursor: string | undefined, signal: AbortSignal) => api.listLinks(id, cursor, signal),
    [api, id],
  );
  const links = useBoardPages(load, revision);
  return (
    <section aria-label="Links">
      <h3>Links</h3>
      <BoardReadStatus read={links} label="links" />
      {links.data?.rows.length === 0 && <p>No links yet.</p>}
      <ul className="board-issues">
        {links.data?.rows.map((link) => (
          <StoredLink key={link.id} link={link} />
        ))}
      </ul>
      <LoadMore read={links} label="links" />
    </section>
  );
}

function externalLink(value: string): string | undefined {
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:" ? url.href : undefined;
  } catch {
    return undefined;
  }
}

function StoredLink({ link }: { link: BoardLink }) {
  const url = externalLink(link.url);
  const { state, head } = link.externalState ?? {};
  return (
    <li>
      {url ? (
        <a href={url} target="_blank" rel="noreferrer">
          {link.url}
        </a>
      ) : (
        <span>{link.url}</span>
      )}{" "}
      ({link.relation})
      {link.kind === "pull_request" && (
        <p className="board-content">
          Stored PR state: {typeof state === "string" ? state : "Not recorded"}
          <br />
          Stored head: {typeof head === "string" ? head : "Not recorded"}
        </p>
      )}
    </li>
  );
}

function ThreadDecisions({ api, revision, id }: IssueProps) {
  const load = useCallback((signal: AbortSignal) => api.getThread(id, signal), [api, id]);
  const thread = useBoardRead(load, revision);
  return (
    <>
      <BoardReadStatus read={thread} label="decisions" />
      {thread.data?.decisions.length === 0 && <p>No decisions in this thread.</p>}
      {thread.data?.decisions.map((decision) => (
        <DecisionCard
          key={decision.id}
          decision={decision}
          stale={thread.error !== undefined}
          onChoose={(index) => api.answerDecision(decision.id, index)}
          onAccepted={thread.reload}
        />
      ))}
    </>
  );
}
