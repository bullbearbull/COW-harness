import { useCallback, useEffect, useRef, useState } from "react";
import type { BoardClient, BoardLink, BoardSession } from "../api/board";
import type { BoardRevision } from "../api/board-events";
import { useBoardPages, useBoardRead } from "../api/board-read";
import { BoardReadStatus, LoadMore } from "./BoardReadStatus";
import { WorkspaceDecisionCard } from "./MergeDecisionCard";
import { MessageForm } from "./MessageForm";
import { PreservedWork } from "./PreservedWork";
import { SessionUsage } from "./SessionUsage";

interface IssueProps {
  api: BoardClient;
  revision: number;
  id: string;
}

interface IssueDetailProps {
  api: BoardClient;
  revisionFor: BoardRevision;
  id: string;
  commentId?: string | undefined;
}

export function IssueDetail({ api, revisionFor, id, commentId }: IssueDetailProps) {
  const load = useCallback((signal: AbortSignal) => api.getIssue(id, signal), [api, id]);
  const read = useBoardRead(load, revisionFor(`issue:${id}`));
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
          <IssueComments
            api={api}
            revision={revisionFor(`comments:${id}`)}
            id={id}
            commentId={commentId}
          />
          <IssueSessions
            api={api}
            revision={revisionFor(`sessions:${id}`)}
            id={id}
            revisionFor={revisionFor}
          />
          <PreservedWork
            api={api}
            id={id}
            revision={
              revisionFor(`sessions:${id}`) +
              (issue.threadId === null ? 0 : revisionFor(`decisions:${issue.threadId}`))
            }
          />
          <IssueLinks key={id} api={api} revision={revisionFor(`links:${id}`)} id={id} />
          <section aria-label="Decisions for this issue">
            <h3>Decisions for this issue</h3>
            {issue.threadId === null ? (
              <p>This issue is not in a thread.</p>
            ) : (
              <IssueDecisions
                key={issue.threadId}
                api={api}
                revision={revisionFor(`decisions:${issue.threadId}`)}
                threadId={issue.threadId}
                issueId={issue.id}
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
  const [savedId, setSavedId] = useState<string>();
  const targetId = savedId ?? commentId;
  const target = useRef<HTMLLIElement | null>(null);
  const focused = useRef<string | undefined>(undefined);
  const comments = useBoardPages(load, revision, targetId === undefined ? {} : { seek: targetId });
  const found = targetId !== undefined && comments.data?.rows.some(({ id }) => id === targetId);
  useEffect(() => {
    if (!found || focused.current === targetId || target.current === null) return;
    focused.current = targetId;
    target.current.scrollIntoView?.({ block: "nearest" });
    target.current.focus({ preventScroll: true });
  }, [found, targetId]);
  return (
    <section aria-label="Comments">
      <h3>Comments</h3>
      <BoardReadStatus read={comments} label="comments" />
      {comments.data?.rows.length === 0 && <p>No comments yet.</p>}
      {targetId !== undefined && !comments.loading && comments.data && !found && (
        <p>
          {savedId === undefined
            ? "The mentioned comment is no longer available."
            : "The saved comment is not in the current list."}
        </p>
      )}
      <ol className="messages">
        {comments.data?.rows.map((comment) => (
          <li
            key={comment.id}
            ref={comment.id === targetId ? target : undefined}
            tabIndex={comment.id === targetId ? -1 : undefined}
          >
            {comment.id === commentId && <strong>Mentioned comment. </strong>}
            {comment.id === savedId && <strong>Saved comment. </strong>}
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
        useSubmissionKey
        onSend={async (text, key) => {
          const { comment } = await api.postComment(id, text, key);
          if (typeof comment.id !== "string" || comment.id === "")
            throw new Error("Missing receipt.");
          if (comment.id === targetId) {
            setSavedId(comment.id);
            comments.reload();
          } else {
            setSavedId(comment.id);
          }
        }}
      />
    </section>
  );
}

function IssueSessions({
  api,
  revision,
  id,
  revisionFor,
}: IssueProps & { revisionFor: BoardRevision }) {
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
            {session.noticeBlocked === "agent_chain_limit" && (
              <p>
                A Worker update was recorded, but automatic delivery was blocked by the project wake
                limit.
              </p>
            )}
            <SessionActivity
              api={api}
              revision={revisionFor(`activities:${session.id}`)}
              usageRevision={revisionFor(`sessionUsage:${session.id}`)}
              session={session}
            />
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
  usageRevision,
  session,
}: Omit<IssueProps, "id"> & { session: BoardSession; usageRevision: number }) {
  const [open, setOpen] = useState(false);
  return (
    <details onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>
        {session.roleId}: {session.state}{" "}
        <time dateTime={session.createdAt}>{session.createdAt}</time>
      </summary>
      {session.model && <p>Model: {session.model}</p>}
      {session.effort && <p>Effort: {session.effort}</p>}
      <p>실행 계획 없음</p>
      {open && (
        <>
          <SessionUsage api={api} revision={revision + usageRevision} id={session.id} />
          <ActivityList api={api} revision={revision} id={session.id} />
        </>
      )}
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
  const inflight = useRef<AbortController | undefined>(undefined);
  const [state, setState] = useState<"idle" | "pending" | "error">("idle");
  useEffect(() => () => inflight.current?.abort(), []);
  const refresh = async () => {
    if (inflight.current !== undefined) return;
    const controller = new AbortController();
    inflight.current = controller;
    setState("pending");
    try {
      const result = await api.refreshIssuePulls(id, controller.signal);
      if (controller.signal.aborted) return;
      setState("idle");
      // Even an empty result can mean the PR was unlinked in another tab.
      if (result.checkedAt === null || typeof result.checkedAt === "string") links.reload();
    } catch {
      if (!controller.signal.aborted) setState("error");
    } finally {
      if (inflight.current === controller) inflight.current = undefined;
    }
  };
  return (
    <section aria-label="Links">
      <h3>Links</h3>
      {links.data?.rows.some((link) => link.refreshable) && (
        <button type="button" disabled={state === "pending"} onClick={() => void refresh()}>
          {state === "pending" ? "Checking pull request status…" : "Refresh pull request status"}
        </button>
      )}
      {state === "error" && <p role="status">Linked pull request status could not be verified.</p>}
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
  const { state, head, headSha } = link.externalState ?? {};
  const { checkedAt } = link;
  const displayedHead = headSha ?? head;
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
          Stored head: {typeof displayedHead === "string" ? displayedHead : "Not recorded"}
          {link.refreshable && typeof checkedAt === "string" && (
            <>
              <br />
              Last checked: <time dateTime={checkedAt}>{checkedAt}</time>
            </>
          )}
        </p>
      )}
      {link.completionBlocked === "issue_status_changed" && (
        <p>Automatic issue completion was blocked because the issue status changed.</p>
      )}
    </li>
  );
}

function IssueDecisions({
  api,
  revision,
  threadId,
  issueId,
}: {
  api: BoardClient;
  revision: number;
  threadId: string;
  issueId: string;
}) {
  const load = useCallback(
    (signal: AbortSignal) => api.getThread(threadId, signal),
    [api, threadId],
  );
  const thread = useBoardRead(load, revision);
  const threadDecisions = thread.data?.decisions;
  const missingIssueAssociation = threadDecisions?.some(
    (decision) => !Object.hasOwn(decision, "issueId"),
  );
  const decisions = missingIssueAssociation
    ? threadDecisions
    : threadDecisions?.filter((decision) => decision.issueId === issueId);
  return (
    <>
      <BoardReadStatus read={thread} label="decisions" />
      {missingIssueAssociation && (
        <p role="note">
          This server does not provide issue associations. Showing all thread decisions.
        </p>
      )}
      {decisions?.length === 0 && <p>No decisions for this issue.</p>}
      {decisions?.map((decision) => (
        <WorkspaceDecisionCard
          key={decision.id}
          api={api}
          decision={decision}
          threadId={threadId}
          revision={revision}
          stale={thread.error !== undefined}
          onAccepted={thread.reload}
        />
      ))}
    </>
  );
}
