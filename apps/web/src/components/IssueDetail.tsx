import { ErrorCode } from "@cow-harness/protocol";
import { type FormEvent, useCallback, useEffect, useRef, useState } from "react";
import type {
  BoardClient,
  BoardCommentWriteResponse,
  BoardIssue,
  BoardLink,
  BoardRelation,
  BoardRelationType,
  BoardSession,
  Cursor,
} from "../api/board";
import type { BoardRevision } from "../api/board-events";
import { useBoardPages, useBoardRead } from "../api/board-read";
import { ApiError } from "../api/client";
import { WriteDeadlineError, withWriteDeadline } from "../api/write-deadline";
import { BoardReadStatus, LoadMore } from "./BoardReadStatus";
import { WorkspaceDecisionCard } from "./MergeDecisionCard";
import { errorMessage, MessageForm } from "./MessageForm";
import { PreservedWork } from "./PreservedWork";
import { SessionUsage } from "./SessionUsage";
import { compareStatuses } from "./TeamStatusEditor";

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

const UNCONFIRMED_WRITE = "저장을 확인하지 못했어요. 다시 읽은 뒤 확인해 주세요.";

type IssueEditFields = Pick<BoardIssue, "title" | "description">;
type IssueReceiptFields = Partial<Pick<BoardIssue, "title" | "description" | "statusId">>;
type IssueSnapshot = { issue: BoardIssue; generation: number };

interface IssueWriteControls {
  disabled: boolean;
  beginWrite: () => boolean;
  endWrite: () => void;
  onChanged: (fields: IssueReceiptFields) => void;
  onUnconfirmed: () => void;
  onAccessLost: () => void;
}

export function IssueDetail({ api, revisionFor, id, commentId }: IssueDetailProps) {
  const generation = useRef(0);
  const [confirmed, setConfirmed] = useState<IssueSnapshot>();
  const latestRead = useRef<IssueSnapshot | undefined>(undefined);
  const writeInFlight = useRef(false);
  const [writing, setWriting] = useState(false);
  const [accessLostAt, setAccessLostAt] = useState<number>();
  const [commentsAccessLost, setCommentsAccessLost] = useState(false);
  const [refreshAfterLoss, setRefreshAfterLoss] = useState<number>();
  const reloadedAfterLoss = useRef<number | undefined>(undefined);
  const onAccessLost = useCallback((fromCommentsRead = false) => {
    const lostAt = ++generation.current;
    setAccessLostAt(lostAt);
    setRefreshAfterLoss(lostAt);
    if (fromCommentsRead) setCommentsAccessLost(true);
  }, []);
  const onCommentsAccessRestored = useCallback(() => setCommentsAccessLost(false), []);
  const load = useCallback(
    async (signal: AbortSignal) => {
      const started = generation.current;
      try {
        const snapshot = { issue: await api.getIssue(id, signal), generation: started };
        if (!signal.aborted) latestRead.current = snapshot;
        return snapshot;
      } catch (error) {
        // A refusal of the read itself fences writes but must not trigger another read.
        if (!signal.aborted && accessRejected(error)) setAccessLostAt(++generation.current);
        throw error;
      }
    },
    [api, id],
  );
  const read = useBoardRead(load, revisionFor(`issue:${id}`));
  // In-flight pre-write GETs cannot replace the authoritative PATCH receipt.
  const issue =
    confirmed && (read.data?.generation ?? -1) < confirmed.generation
      ? confirmed.issue
      : read.data?.issue;
  // A pre-denial read may complete before the queued refresh; it cannot restore writes.
  // An issue read also cannot establish that the separate comments read is allowed.
  const writeDisabled =
    commentsAccessLost ||
    (accessLostAt !== undefined && (read.data?.generation ?? -1) < accessLostAt);
  const reloadIssue = read.reload;
  useEffect(() => {
    if (refreshAfterLoss === undefined || refreshAfterLoss === reloadedAfterLoss.current) return;
    reloadedAfterLoss.current = refreshAfterLoss;
    reloadIssue();
  }, [refreshAfterLoss, reloadIssue]);
  const refreshEditBaseline = () => {
    // Let an already pending GET finish, but only use a post-timeout read as the baseline.
    const requested = ++generation.current;
    reloadIssue();
    return requested;
  };
  const beginWrite = () => {
    if (writeDisabled || writeInFlight.current) return false;
    writeInFlight.current = true;
    setWriting(true);
    return true;
  };
  const endWrite = () => {
    writeInFlight.current = false;
    setWriting(false);
  };
  const confirmIssue = (fields: IssueReceiptFields) => {
    const next = ++generation.current;
    const snapshot = latestRead.current;
    setConfirmed((previous) => {
      const latest =
        previous && (snapshot?.generation ?? -1) < previous.generation ? previous : snapshot;
      // A PATCH may carry stale unrelated fields. Apply only its confirmed changes.
      return latest ? { issue: { ...latest.issue, ...fields }, generation: next } : previous;
    });
    read.reload();
  };
  const controls: IssueWriteControls = {
    disabled: writeDisabled || writing,
    beginWrite,
    endWrite,
    onChanged: confirmIssue,
    onUnconfirmed: reloadIssue,
    onAccessLost,
  };

  return (
    <section aria-label="Issue details">
      <BoardReadStatus read={read} label="issue" />
      {issue && (
        <>
          <h2>
            {issue.key}: {issue.title}
          </h2>
          <IssueStatus
            key={id}
            api={api}
            issue={issue}
            revision={revisionFor("teams")}
            {...controls}
          />
          <IssueDescription
            api={api}
            issue={issue}
            refreshEditBaseline={refreshEditBaseline}
            issueRead={read.data}
            {...controls}
          />
          <IssueLabels
            key={JSON.stringify([id, issue.teamId])}
            api={api}
            issue={issue}
            revisionFor={revisionFor}
            {...controls}
          />
          <IssueRelations
            key={id}
            api={api}
            issue={issue}
            revisionFor={revisionFor}
            {...controls}
          />
          <IssueComments
            api={api}
            revision={revisionFor(`comments:${id}`)}
            id={id}
            commentId={commentId}
            disabled={writeDisabled}
            onAccessLost={onAccessLost}
            onCommentsAccessRestored={onCommentsAccessRestored}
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

function accessRejected(error: unknown): boolean {
  return error instanceof ApiError && [401, 403, 404].includes(error.status);
}

function IssueDescription({
  api,
  issue,
  disabled,
  beginWrite,
  endWrite,
  onChanged,
  refreshEditBaseline,
  issueRead,
  onAccessLost,
}: {
  api: BoardClient;
  issue: BoardIssue;
  refreshEditBaseline: () => number;
  issueRead: IssueSnapshot | undefined;
} & IssueWriteControls) {
  const [draft, setDraft] = useState<
    IssueEditFields & {
      original: IssueEditFields;
      baseline: IssueEditFields;
      timedOut: Partial<Record<keyof IssueEditFields, true>>;
      refreshAt?: number;
    }
  >();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();
  const inFlight = useRef<AbortController | undefined>(undefined);
  useEffect(() => () => inFlight.current?.abort(), []);
  // Keep the last accepted comparison baseline even when a later timeout moves the fence.
  if (
    draft?.refreshAt !== undefined &&
    issueRead &&
    issueRead.generation >= draft.refreshAt &&
    draft.baseline !== issueRead.issue
  ) {
    setDraft({ ...draft, baseline: issueRead.issue });
  }
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const title = draft?.title.trim();
    if (disabled || inFlight.current || !draft || !title) return;

    const fields: Partial<IssueEditFields> = {};
    // An undo can still be a write if this edit already attempted that field without a receipt.
    if (
      (title !== draft.original.title.trim() || draft.timedOut.title) &&
      title !== draft.baseline.title.trim()
    )
      fields.title = title;
    if (
      (draft.description !== draft.original.description || draft.timedOut.description) &&
      draft.description !== draft.baseline.description
    )
      fields.description = draft.description;
    if (Object.keys(fields).length === 0) {
      setDraft(undefined);
      setError(undefined);
      return;
    }
    if (!beginWrite()) return;
    const controller = new AbortController();
    inFlight.current = controller;
    setSaving(true);
    setError(undefined);
    try {
      const changed = await withWriteDeadline(controller.signal, (signal) =>
        api.editIssue(issue.id, fields, signal),
      );
      if (controller.signal.aborted) return;
      if (
        changed?.id !== issue.id ||
        (fields.title !== undefined && typeof changed.title !== "string") ||
        (fields.description !== undefined && typeof changed.description !== "string")
      )
        throw new Error("Missing issue edit receipt.");
      onChanged({
        ...(fields.title === undefined ? {} : { title: changed.title }),
        ...(fields.description === undefined ? {} : { description: changed.description }),
      });
      setDraft(undefined);
    } catch (failure) {
      if (controller.signal.aborted) return;
      if (!(failure instanceof ApiError)) {
        // A deadline, lost response, or unreadable receipt may follow an applied PATCH.
        setError(UNCONFIRMED_WRITE);
        const refreshAt = refreshEditBaseline();
        setDraft((current) =>
          current
            ? {
                ...current,
                refreshAt,
                timedOut: {
                  ...current.timedOut,
                  ...(fields.title !== undefined ? { title: true } : {}),
                  ...(fields.description !== undefined ? { description: true } : {}),
                },
              }
            : current,
        );
      } else {
        setError(errorMessage(failure));
        if (accessRejected(failure)) onAccessLost();
      }
    } finally {
      if (inFlight.current === controller) inFlight.current = undefined;
      if (!controller.signal.aborted) {
        endWrite();
        setSaving(false);
      }
    }
  }

  return (
    <section aria-label="Description">
      <h3>Description</h3>
      <p className="board-content">{issue.description || "No description."}</p>
      {draft ? (
        <form aria-label="Edit issue" onSubmit={(event) => void save(event)}>
          <fieldset disabled={disabled || saving}>
            <label>
              Title
              <input
                value={draft.title}
                onChange={(event) => setDraft({ ...draft, title: event.currentTarget.value })}
              />
            </label>
            <label>
              Description
              <textarea
                value={draft.description}
                onChange={(event) => setDraft({ ...draft, description: event.currentTarget.value })}
              />
            </label>
            <button type="submit" disabled={draft.title.trim() === ""}>
              Save changes
            </button>
          </fieldset>
          <button
            type="button"
            disabled={saving}
            onClick={() => {
              setDraft(undefined);
              setError(undefined);
            }}
          >
            Cancel
          </button>
          {saving && <p role="status">Saving issue…</p>}
          {error && <p role="alert">{error}</p>}
        </form>
      ) : (
        <button
          type="button"
          disabled={disabled}
          onClick={() => {
            const original = { title: issue.title, description: issue.description };
            setDraft({ ...original, original, baseline: original, timedOut: {} });
          }}
        >
          Edit issue
        </button>
      )}
    </section>
  );
}

function IssueStatus({
  api,
  issue,
  revision,
  disabled,
  beginWrite,
  endWrite,
  onChanged,
  onUnconfirmed,
  onAccessLost,
}: {
  api: BoardClient;
  issue: BoardIssue;
  revision: number;
} & IssueWriteControls) {
  const load = useCallback(
    (cursor: string | undefined, signal: AbortSignal) =>
      issue.teamId === null
        ? Promise.resolve({ rows: [], nextCursor: null })
        : api.listTeams(cursor, signal),
    [api, issue.teamId],
  );
  const teams = useBoardPages(load, revision, { all: true });
  const team = teams.data?.rows.find(({ id }) => id === issue.teamId);
  const statuses = [...(team?.statuses ?? [])].sort(compareStatuses);
  const inFlight = useRef<AbortController | undefined>(undefined);
  const [pendingStatus, setPendingStatus] = useState<string>();
  const [error, setError] = useState<string>();
  useEffect(() => () => inFlight.current?.abort(), []);

  const hasCurrent = statuses.some(({ id }) => id === issue.statusId);
  const unavailable = disabled || teams.error !== undefined || !hasCurrent;
  async function change(statusId: string) {
    if (
      unavailable ||
      inFlight.current !== undefined ||
      statusId === issue.statusId ||
      !statuses.some(({ id }) => id === statusId)
    )
      return;
    if (!beginWrite()) return;
    const controller = new AbortController();
    inFlight.current = controller;
    setPendingStatus(statusId);
    setError(undefined);
    try {
      const changed = await withWriteDeadline(controller.signal, (signal) =>
        api.setIssueStatus(issue.id, statusId, signal),
      );
      if (!controller.signal.aborted) {
        if (changed?.id !== issue.id || typeof changed.statusId !== "string")
          throw new Error("Missing issue status receipt.");
        onChanged({ statusId: changed.statusId });
      }
    } catch (failure) {
      if (!controller.signal.aborted) {
        if (failure instanceof WriteDeadlineError) {
          setError(UNCONFIRMED_WRITE);
          onUnconfirmed();
        } else {
          setError("Issue status could not be changed.");
          if (accessRejected(failure)) onAccessLost();
        }
      }
    } finally {
      if (inFlight.current === controller) inFlight.current = undefined;
      if (!controller.signal.aborted) {
        endWrite();
        setPendingStatus(undefined);
      }
    }
  }

  return (
    <section aria-label="Status">
      <label>
        Issue status
        <select
          value={pendingStatus ?? issue.statusId}
          disabled={unavailable || pendingStatus !== undefined}
          onChange={(event) => void change(event.currentTarget.value)}
        >
          {!hasCurrent && <option value={issue.statusId}>{issue.statusId}</option>}
          {statuses.map((status) => (
            <option key={status.id} value={status.id}>
              {status.name}
            </option>
          ))}
        </select>
      </label>
      {pendingStatus !== undefined && <p role="status">Saving issue status…</p>}
      {error && <p role="alert">{error}</p>}
    </section>
  );
}

function mentionOutcomes(value: BoardCommentWriteResponse["mentionDispatches"]): string[] {
  if (!Array.isArray(value)) return [];
  return value.map((dispatch) => {
    const code = ErrorCode.safeParse(dispatch?.error?.code);
    const suffix = code.success ? ` (${code.data})` : "";
    const prefix = typeof dispatch?.role === "string" ? `${dispatch.role}: ` : "";
    switch (dispatch?.status) {
      case "started":
        return `${prefix}Worker call started.`;
      case "prompted":
        return `${prefix}Worker received the prompt.`;
      case "denied":
        return `${prefix}Worker call was denied${suffix}.`;
      case "failed":
        return `${prefix}Worker call failed${suffix}.`;
      case "pending":
        return `${prefix}Worker call is pending.`;
      default:
        return `${prefix}Worker call delivery could not be confirmed${dispatch?.status === "unknown" ? suffix : ""}.`;
    }
  });
}

function IssueLabels({
  api,
  issue,
  revisionFor,
  disabled,
  beginWrite,
  endWrite,
  onAccessLost,
}: {
  api: BoardClient;
  issue: BoardIssue;
  revisionFor: BoardRevision;
} & Pick<IssueWriteControls, "disabled" | "beginWrite" | "endWrite" | "onAccessLost">) {
  const { id, teamId } = issue;
  const [editing, setEditing] = useState(false);
  const [intent, setIntent] = useState(new Map<string, boolean>());
  const [error, setError] = useState<string>();
  const [saving, setSaving] = useState(false);
  const inFlight = useRef<AbortController | undefined>(undefined);
  useEffect(() => () => inFlight.current?.abort(), []);

  const loadIssueLabels = useCallback(
    (cursor: string | undefined, signal: AbortSignal) => api.listIssueLabels(id, cursor, signal),
    [api, id],
  );
  const attached = useBoardPages(loadIssueLabels, revisionFor(`issue:${id}`), { all: true });
  const loadTeamLabels = useCallback(
    (cursor: string | undefined, signal: AbortSignal) =>
      !editing || teamId === null
        ? Promise.resolve({ rows: [], nextCursor: null })
        : api.listLabels(teamId, cursor, signal),
    [api, editing, teamId],
  );
  const options = useBoardPages(loadTeamLabels, revisionFor(`labels:${teamId}`), { all: true });
  const labelIds = new Set(attached.data?.rows.map(({ id: labelId }) => labelId));
  const selected = new Set(labelIds);
  for (const [labelId, include] of intent) {
    if (include) selected.add(labelId);
    else selected.delete(labelId);
  }

  function close() {
    setEditing(false);
    setIntent(new Map());
    setError(undefined);
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (
      disabled ||
      !editing ||
      teamId === null ||
      inFlight.current ||
      attached.loading ||
      attached.error !== undefined ||
      !attached.data ||
      options.loading ||
      options.error !== undefined ||
      !options.data
    )
      return;
    if (
      selected.size === labelIds.size &&
      [...selected].every((labelId) => labelIds.has(labelId))
    ) {
      close();
      return;
    }
    if (!beginWrite()) return;
    const controller = new AbortController();
    inFlight.current = controller;
    setSaving(true);
    setError(undefined);
    try {
      await withWriteDeadline(controller.signal, (signal) =>
        api.setIssueLabels(id, [...selected], signal),
      );
      if (!controller.signal.aborted) {
        close();
        attached.reload();
      }
    } catch (failure) {
      if (controller.signal.aborted) return;
      if (failure instanceof WriteDeadlineError) {
        setError(UNCONFIRMED_WRITE);
        attached.reload();
      } else {
        setError(errorMessage(failure));
        if (accessRejected(failure)) onAccessLost();
      }
    } finally {
      if (inFlight.current === controller) inFlight.current = undefined;
      endWrite();
      if (!controller.signal.aborted) setSaving(false);
    }
  }

  return (
    <section aria-label="Labels">
      <h3>Labels</h3>
      {attached.error !== undefined ? (
        <div>
          <p role="status">
            {attached.error}
            {attached.data !== undefined && " The displayed issue labels may be out of date."}
          </p>
          <button type="button" onClick={attached.reload}>
            Refresh issue labels
          </button>
        </div>
      ) : (
        <BoardReadStatus read={attached} label="issue labels" />
      )}
      {attached.data &&
        (attached.data.rows.length === 0 ? (
          <p>No labels.</p>
        ) : (
          <ul>
            {attached.data.rows.map((label) => (
              <li key={label.id}>{label.name}</li>
            ))}
          </ul>
        ))}
      {teamId !== null &&
        (editing ? (
          <form aria-label="Edit labels" onSubmit={(event) => void save(event)}>
            <BoardReadStatus read={options} label="team labels" />
            <fieldset
              disabled={disabled || saving || options.loading || options.error !== undefined}
            >
              <legend>Team labels</legend>
              {options.data?.rows
                .filter((label) => label.teamId === teamId)
                .map((label) => (
                  <label key={label.id}>
                    <input
                      type="checkbox"
                      checked={selected.has(label.id)}
                      onChange={(event) => {
                        const include = event.currentTarget.checked;
                        setIntent((current) => {
                          const next = new Map(current);
                          if (include === labelIds.has(label.id)) next.delete(label.id);
                          else next.set(label.id, include);
                          return next;
                        });
                      }}
                    />
                    {label.name}
                  </label>
                ))}
              <button
                type="submit"
                disabled={attached.loading || attached.error !== undefined || !attached.data}
              >
                Save labels
              </button>
            </fieldset>
            <button type="button" disabled={saving} onClick={close}>
              Cancel
            </button>
            {saving && <p role="status">Saving labels…</p>}
            {error && <p role="alert">{error}</p>}
          </form>
        ) : (
          <button
            type="button"
            onClick={() => setEditing(true)}
            disabled={disabled || !attached.data || attached.error !== undefined}
          >
            Edit labels
          </button>
        ))}
    </section>
  );
}

const relationDirections = {
  blocks: ["Blocks", "Blocked by"],
  related: ["Related to", "Related to"],
  duplicate: ["Duplicate of", "Duplicated by"],
} satisfies Record<BoardRelationType, [string, string]>;

function IssueRelationTarget({
  api,
  id,
  revision,
  onLabel,
}: IssueProps & { onLabel: (id: string, label: string | undefined) => void }) {
  const load = useCallback((signal: AbortSignal) => api.getIssue(id, signal), [api, id]);
  const related = useBoardRead(load, revision);
  const label =
    !related.error && related.data ? `${related.data.key}: ${related.data.title}` : undefined;
  useEffect(() => {
    onLabel(id, label);
  }, [id, label, onLabel]);
  useEffect(() => () => onLabel(id, undefined), [id, onLabel]);
  return null;
}

function IssueRelations({
  api,
  issue,
  revisionFor,
  disabled,
  beginWrite,
  endWrite,
  onAccessLost,
}: {
  api: BoardClient;
  issue: BoardIssue;
  revisionFor: BoardRevision;
} & Pick<IssueWriteControls, "disabled" | "beginWrite" | "endWrite" | "onAccessLost">) {
  const { id } = issue;
  const [key, setKey] = useState("");
  const [type, setType] = useState<BoardRelationType>("blocks");
  const [error, setError] = useState<string>();
  const inFlight = useRef<AbortController | undefined>(undefined);
  useEffect(() => () => inFlight.current?.abort(), []);

  const load = useCallback(
    (cursor: string | undefined, signal: AbortSignal) => api.listIssueRelations(id, cursor, signal),
    [api, id],
  );
  const relations = useBoardPages(load, revisionFor(`relations:${id}`), {
    all: true,
    restartOnInvalidCursor: true,
  });
  const [labels, setLabels] = useState(() => new Map<string, string>());
  const onLabel = useCallback((targetId: string, label: string | undefined) => {
    setLabels((previous) => {
      if (previous.get(targetId) === label) return previous;
      const next = new Map(previous);
      if (label === undefined) next.delete(targetId);
      else next.set(targetId, label);
      return next;
    });
  }, []);
  const targetIds = new Set(
    relations.data?.rows.map((relation) =>
      relation.issueId === id ? relation.relatedId : relation.issueId,
    ),
  );

  async function findIssue(key: string, signal: AbortSignal) {
    const visited = new Set<Cursor>();
    let cursor: Cursor | undefined;
    for (;;) {
      const page = await api.listIssues({}, cursor, signal);
      signal.throwIfAborted();
      const match = page.rows.find((candidate) => candidate.key.toUpperCase() === key);
      if (match !== undefined || page.nextCursor === null) return match;
      cursor = page.nextCursor;
      if (visited.has(cursor)) throw new Error("The server repeated a page cursor.");
      visited.add(cursor);
    }
  }

  async function write(
    action: (signal: AbortSignal, sent: () => void) => Promise<boolean>,
    afterSuccess?: () => void,
  ) {
    if (disabled || inFlight.current || !beginWrite()) return;
    const controller = new AbortController();
    inFlight.current = controller;
    setError(undefined);
    let sent = false;
    try {
      const changed = await withWriteDeadline(controller.signal, (signal) =>
        action(signal, () => {
          sent = true;
        }),
      );
      if (changed && !controller.signal.aborted) {
        afterSuccess?.();
        relations.reload();
      }
    } catch (failure) {
      if (controller.signal.aborted) return;
      if (
        sent &&
        (!(failure instanceof ApiError) || failure.status === 408 || failure.status >= 500)
      ) {
        setError(UNCONFIRMED_WRITE);
        relations.reload();
      } else if (sent && failure instanceof ApiError && failure.status === 409) {
        setError("That relation already exists.");
      } else {
        setError(errorMessage(failure));
        if (accessRejected(failure)) onAccessLost();
      }
    } finally {
      if (inFlight.current === controller) inFlight.current = undefined;
      endWrite();
    }
  }

  function add(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (disabled || inFlight.current) return;
    const requested = key.trim().toUpperCase();
    if (requested === "") return;
    if (requested === issue.key.toUpperCase()) {
      setError("An issue can't relate to itself.");
      return;
    }
    void write(
      async (signal, sent) => {
        const candidate = await findIssue(requested, signal);
        if (candidate === undefined) {
          setError("No issue with that key in this project.");
          return false;
        }
        if (candidate.id === id) {
          setError("An issue can't relate to itself.");
          return false;
        }
        signal.throwIfAborted();
        sent();
        const { relation } = await api.addIssueRelation(id, candidate.id, type, signal);
        if (
          relation?.issueId !== id ||
          relation.relatedId !== candidate.id ||
          relation.type !== type
        )
          throw new Error("Missing issue relation receipt.");
        return true;
      },
      () => setKey(""),
    );
  }

  function remove(relation: BoardRelation) {
    void write(async (signal, sent) => {
      sent();
      await api.removeIssueRelation(relation.issueId, relation.relatedId, relation.type, signal);
      return true;
    });
  }

  return (
    <section aria-label="Relations">
      <h3>Relations</h3>
      {Array.from(targetIds, (targetId) => (
        <IssueRelationTarget
          key={targetId}
          api={api}
          id={targetId}
          revision={revisionFor(`issue:${targetId}`)}
          onLabel={onLabel}
        />
      ))}
      {relations.error !== undefined ? (
        <div>
          <p role="status">{relations.error}</p>
          <button type="button" onClick={relations.reload}>
            Reload relations
          </button>
        </div>
      ) : (
        <BoardReadStatus read={relations} label="issue relations" />
      )}
      {relations.data &&
        (relations.data.rows.length === 0 ? (
          <p>No relations yet.</p>
        ) : (
          <ul>
            {relations.data.rows.map((relation) => {
              const outgoing = relation.issueId === id;
              const other = outgoing ? relation.relatedId : relation.issueId;
              return (
                <li key={relation.id}>
                  <strong>{relationDirections[relation.type][outgoing ? 0 : 1]}</strong>{" "}
                  {labels.get(other) ?? other}{" "}
                  <button
                    type="button"
                    disabled={disabled || relations.loading || relations.error !== undefined}
                    onClick={() => remove(relation)}
                  >
                    Remove
                  </button>
                </li>
              );
            })}
          </ul>
        ))}
      <form aria-label="Add relation" onSubmit={add}>
        <fieldset
          disabled={
            disabled || !relations.data || relations.loading || relations.error !== undefined
          }
        >
          <legend>Add relation</legend>
          <label>
            Issue key
            <input value={key} onChange={(event) => setKey(event.target.value)} required />
          </label>
          <label>
            Relation type
            <select
              value={type}
              onChange={(event) => setType(event.target.value as BoardRelationType)}
            >
              <option value="blocks">Blocks</option>
              <option value="related">Related to</option>
              <option value="duplicate">Duplicate of</option>
            </select>
          </label>
          <button type="submit" disabled={key.trim() === ""}>
            Add relation
          </button>
        </fieldset>
      </form>
      {error && <p role="alert">{error}</p>}
    </section>
  );
}

function IssueComments({
  api,
  revision,
  id,
  commentId,
  disabled,
  onAccessLost,
  onCommentsAccessRestored,
}: IssueProps & {
  commentId?: string | undefined;
  disabled: boolean;
  onAccessLost: (fromCommentsRead?: boolean) => void;
  onCommentsAccessRestored: () => void;
}) {
  const load = useCallback(
    async (cursor: string | undefined, signal: AbortSignal) => {
      try {
        return await api.listComments(id, cursor, signal);
      } catch (error) {
        if (!signal.aborted && accessRejected(error)) onAccessLost(true);
        throw error;
      }
    },
    [api, id, onAccessLost],
  );
  const [savedId, setSavedId] = useState<string>();
  const [dispatch, setDispatch] = useState<string[]>([]);
  const targetId = savedId ?? commentId;
  const target = useRef<HTMLLIElement | null>(null);
  const focused = useRef<string | undefined>(undefined);
  const comments = useBoardPages(load, revision, targetId === undefined ? {} : { seek: targetId });
  const commentsReadOk =
    comments.data !== undefined && !comments.loading && comments.error === undefined;
  useEffect(() => {
    if (commentsReadOk) onCommentsAccessRestored();
  }, [commentsReadOk, onCommentsAccessRestored]);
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
      {dispatch.length > 0 && <p role="status">Comment saved. {dispatch.join(" ")}</p>}
      <MessageForm
        label="Issue comment"
        disabled={disabled}
        useSubmissionKey
        onSend={async (text, key) => {
          setDispatch([]);
          try {
            const { comment, mentionDispatches } = await api.postComment(id, text, key);
            if (typeof comment?.id !== "string" || comment.id === "")
              throw new Error("Missing receipt.");
            setDispatch(mentionOutcomes(mentionDispatches));
            if (comment.id === targetId) {
              setSavedId(comment.id);
              comments.reload();
            } else {
              setSavedId(comment.id);
            }
          } catch (failure) {
            if (accessRejected(failure)) onAccessLost();
            throw failure;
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
            {session.selectionReason && <SelectionReason reason={session.selectionReason} />}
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

function SelectionReason({ reason }: { reason: string }) {
  const [expanded, setExpanded] = useState(false);
  const characters = Array.from(reason);
  const isLong = characters.length > 120;
  return (
    <div>
      <p className="board-content">
        <strong>고른 이유:</strong>{" "}
        <span>{isLong && !expanded ? `${characters.slice(0, 120).join("")}…` : reason}</span>
      </p>
      {isLong && (
        <button type="button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
          {expanded ? "고른 이유 접기" : "고른 이유 더 보기"}
        </button>
      )}
    </div>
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
      {link.kind === "pull_request" && link.legacyNonDraft === true && (
        <p>Non-draft PR (pre-upgrade request).</p>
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
