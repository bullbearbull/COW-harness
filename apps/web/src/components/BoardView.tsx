import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { BoardClient, BoardIssue, BoardTeam, Cursor } from "../api/board";
import type { BoardRevision } from "../api/board-events";
import { useBoardPages } from "../api/board-read";
import { BoardReadStatus, LoadMore } from "./BoardReadStatus";
import { CreateBoardIssue } from "./CreateBoardIssue";
import { IssueDetail } from "./IssueDetail";
import { ReadRecoveryInbox } from "./ReadRecoveryInbox";
import { compareStatuses, TeamStatusEditor } from "./TeamStatusEditor";

interface BoardProps {
  api: BoardClient;
  revisionFor: BoardRevision;
}

type Surface =
  | { view: "issues" | "inbox" }
  | { view: "issue"; id: string; source: "issues" | "inbox"; commentId?: string };

interface BoardFilters {
  team: string;
  label: string;
}

interface BoardViewState {
  surface: Surface;
  filters: BoardFilters;
  layout: "kanban" | "list";
}

const defaultBoardView: BoardViewState = {
  surface: { view: "issues" },
  filters: { team: "", label: "" },
  layout: "kanban",
};

export function useBoardViewState(api: BoardClient) {
  const [saved, setSaved] = useState({ api, view: defaultBoardView });
  // Reset before a rendered board can send previous-project issue or filter IDs.
  if (saved.api !== api) setSaved({ api, view: defaultBoardView });
  return {
    view: saved.api === api ? saved.view : defaultBoardView,
    update: (
      change:
        | Partial<BoardViewState>
        | ((view: BoardViewState) => Partial<BoardViewState> | undefined),
    ) =>
      setSaved((current) => {
        if (current.api !== api) return current;
        const patch = typeof change === "function" ? change(current.view) : change;
        return patch === undefined ? current : { api, view: { ...current.view, ...patch } };
      }),
  };
}

export function BoardView(
  props: BoardProps & {
    onThread: (id: string) => void;
    setupReady: boolean;
    viewState?: ReturnType<typeof useBoardViewState>;
  },
) {
  const local = useBoardViewState(props.api);
  const { view, update } = props.viewState ?? local;
  const { surface, filters, layout } = view;
  const setSurface = (surface: Surface) => update({ surface });
  const setFilters = (filters: BoardFilters) => update({ filters });
  const setLayout = (layout: BoardViewState["layout"]) => update({ layout });
  return (
    <section aria-label="Project board">
      <fieldset className="board-actions">
        <legend>Board views</legend>
        <button
          type="button"
          aria-pressed={surface.view === "issues"}
          onClick={() => setSurface({ view: "issues" })}
        >
          Issues
        </button>
        <button
          type="button"
          aria-pressed={surface.view === "inbox"}
          onClick={() => setSurface({ view: "inbox" })}
        >
          Inbox
        </button>
      </fieldset>
      {surface.view === "issues" && (
        <IssueBoard
          {...props}
          filters={filters}
          setFilters={setFilters}
          replaceFiltersIfCurrent={(expected, filters) =>
            update((current) =>
              current.filters.team === expected.team && current.filters.label === expected.label
                ? { filters }
                : undefined,
            )
          }
          layout={layout}
          setLayout={setLayout}
          onIssue={(id) => setSurface({ view: "issue", id, source: "issues" })}
        />
      )}
      {surface.view === "inbox" && (
        <Inbox
          {...props}
          onIssue={(id, commentId) =>
            setSurface({
              view: "issue",
              id,
              source: "inbox",
              ...(commentId === null ? {} : { commentId }),
            })
          }
        />
      )}
      {surface.view === "issue" && (
        <>
          <button type="button" onClick={() => setSurface({ view: surface.source })}>
            {surface.source === "inbox" ? "Back to inbox" : "Back to issues"}
          </button>
          <IssueDetail key={surface.id} {...props} id={surface.id} commentId={surface.commentId} />
        </>
      )}
    </section>
  );
}

interface IssuesProps extends BoardProps {
  setupReady: boolean;
  filters: BoardFilters;
  setFilters: (filters: BoardFilters) => void;
  replaceFiltersIfCurrent: (expected: BoardFilters, next: BoardFilters) => void;
  layout: "kanban" | "list";
  setLayout: (layout: "kanban" | "list") => void;
  onIssue: (id: string) => void;
}

function IssueBoard({
  api,
  revisionFor,
  setupReady,
  filters,
  setFilters,
  replaceFiltersIfCurrent,
  layout,
  setLayout,
  onIssue,
}: IssuesProps) {
  const loadTeams = useCallback(
    (cursor: string | undefined, signal: AbortSignal) => api.listTeams(cursor, signal),
    [api],
  );
  const teams = useBoardPages(loadTeams, revisionFor("teams"), { all: true });
  const selectedTeam = teams.data?.rows.find(({ id }) => id === filters.team);
  useEffect(() => {
    if (filters.team && teams.data && !teams.loading && !teams.error && !selectedTeam)
      setFilters(defaultBoardView.filters);
  }, [filters.team, selectedTeam, setFilters, teams.data, teams.error, teams.loading]);
  const mounted = useRef(false);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const [created, setCreated] = useState<{ issue: BoardIssue | null; revision: number }>();
  const confirmedInList = useCallback((id: string) => {
    setCreated((current) => (current?.issue?.id === id ? { ...current, issue: null } : current));
  }, []);
  const creatableTeams = (teams.data?.rows ?? []).filter((team) => team.statuses.length > 0);
  const disabledReason = teams.error
    ? "Project access could not be verified."
    : !setupReady
      ? "Complete first-run setup to create an issue."
      : teams.data === undefined
        ? "Checking project access…"
        : creatableTeams.length === 0
          ? "A team with at least one issue status is required."
          : "";

  return (
    <section aria-label="Issues">
      <h2>Issues</h2>
      <CreateBoardIssue
        api={api}
        teams={creatableTeams}
        selectedTeamId={filters.team}
        disabledReason={disabledReason}
        onCreated={(issue) => {
          // The creation form retains this callback from the render that submitted the request.
          if (!mounted.current) return;
          setCreated((last) => ({ issue, revision: (last?.revision ?? 0) + 1 }));
          if (filters.label !== "" || (filters.team !== "" && filters.team !== issue.teamId)) {
            replaceFiltersIfCurrent(filters, {
              team: filters.team === "" ? "" : (issue.teamId ?? ""),
              label: "",
            });
          }
        }}
      />
      <div className="board-actions">
        <label>
          Team
          <select
            value={filters.team}
            onChange={(event) => setFilters({ team: event.target.value, label: "" })}
          >
            <option value="">All teams</option>
            {teams.data?.rows.map((team) => (
              <option key={team.id} value={team.id}>
                {team.name}
              </option>
            ))}
          </select>
        </label>
        {filters.team === "" ? (
          <p>Select a team to filter by label.</p>
        ) : (
          <LabelFilter
            key={filters.team}
            api={api}
            revisionFor={revisionFor}
            teamId={filters.team}
            value={filters.label}
            onChange={(label) => setFilters({ ...filters, label })}
          />
        )}
        <fieldset className="board-actions">
          <legend>Issue layout</legend>
          <button
            type="button"
            aria-pressed={layout === "kanban"}
            onClick={() => setLayout("kanban")}
          >
            Kanban
          </button>
          <button type="button" aria-pressed={layout === "list"} onClick={() => setLayout("list")}>
            List
          </button>
        </fieldset>
      </div>
      <BoardReadStatus read={teams} label="teams" />
      {selectedTeam && (
        <TeamStatusEditor
          key={selectedTeam.id}
          team={selectedTeam}
          api={api}
          loading={teams.loading}
          refresh={teams.reload}
        />
      )}
      <IssueResults
        key={JSON.stringify(filters)}
        api={api}
        revisionFor={revisionFor}
        filters={filters}
        teams={teams.data?.rows ?? []}
        created={created}
        confirmedInList={confirmedInList}
        layout={layout}
        onIssue={onIssue}
      />
    </section>
  );
}

function LabelFilter({
  api,
  revisionFor,
  teamId,
  value,
  onChange,
}: BoardProps & { teamId: string; value: string; onChange: (labelId: string) => void }) {
  const load = useCallback(
    (cursor: string | undefined, signal: AbortSignal) => api.listLabels(teamId, cursor, signal),
    [api, teamId],
  );
  const labels = useBoardPages(load, revisionFor(`labels:${teamId}`), { all: true });
  useEffect(() => {
    if (
      value &&
      labels.data &&
      !labels.loading &&
      !labels.error &&
      !labels.data.rows.some(({ id }) => id === value)
    )
      onChange("");
  }, [labels.data, labels.error, labels.loading, onChange, value]);
  return (
    <>
      <label>
        Label
        <select value={value} onChange={(event) => onChange(event.target.value)}>
          <option value="">All labels</option>
          {labels.data?.rows.map((label) => (
            <option key={label.id} value={label.id}>
              {label.name}
            </option>
          ))}
        </select>
      </label>
      <BoardReadStatus read={labels} label="labels" />
    </>
  );
}

function IssueResults({
  api,
  revisionFor,
  filters,
  teams,
  created,
  confirmedInList,
  layout,
  onIssue,
}: BoardProps &
  Pick<IssuesProps, "filters" | "layout" | "onIssue"> & {
    teams: BoardTeam[];
    created: { issue: BoardIssue | null; revision: number } | undefined;
    confirmedInList: (id: string) => void;
  }) {
  const { team, label } = filters;
  const load = useCallback(
    (cursor: Cursor | undefined, signal: AbortSignal) =>
      api.listIssues(
        {
          ...(team === "" ? {} : { teamId: team }),
          ...(label === "" ? {} : { labelIds: [label] }),
        },
        cursor,
        signal,
      ),
    [api, team, label],
  );
  const issues = useBoardPages(
    load,
    revisionFor("issues") + revisionFor(`issues:${team || "all"}`) + (created?.revision ?? 0),
  );
  const visibleTeams = team === "" ? teams : teams.filter((entry) => entry.id === team);
  const statusIds = new Set(visibleTeams.flatMap((entry) => entry.statuses.map(({ id }) => id)));
  const listed = issues.data?.rows ?? [];
  const latest = created?.issue;
  const confirmed = latest != null && listed.some(({ id }) => id === latest.id);
  useEffect(() => {
    if (confirmed && latest != null) confirmedInList(latest.id);
  }, [confirmed, latest, confirmedInList]);
  const entries =
    latest && label === "" && (team === "" || latest.teamId === team) && !confirmed
      ? [latest, ...listed]
      : listed;
  const unmatched = entries.filter((issue) => !statusIds.has(issue.statusId));

  return (
    <>
      <BoardReadStatus read={issues} label="issues" />
      {issues.data && entries.length === 0 && <p>No issues match the selected filters.</p>}
      {layout === "list" ? (
        <IssueList issues={entries} onIssue={onIssue} />
      ) : (
        <>
          {visibleTeams.map((entry) => (
            <section key={entry.id} aria-label={entry.name}>
              <h3>{entry.name}</h3>
              <div className="board-columns">
                {[...entry.statuses].sort(compareStatuses).map((status) => (
                  <section className="board-column" key={status.id} aria-label={status.name}>
                    <h4>{status.name}</h4>
                    <IssueList
                      issues={entries.filter((issue) => issue.statusId === status.id)}
                      onIssue={onIssue}
                    />
                  </section>
                ))}
              </div>
            </section>
          ))}
          {unmatched.length > 0 && (
            <section aria-label="Other statuses">
              <h3>Other statuses</h3>
              <IssueList issues={unmatched} onIssue={onIssue} />
            </section>
          )}
        </>
      )}
      <LoadMore read={issues} label="issues" />
    </>
  );
}

function IssueList({ issues, onIssue }: { issues: BoardIssue[]; onIssue: (id: string) => void }) {
  return (
    <ul className="board-issues">
      {issues.map((issue) => (
        <li key={issue.id}>
          <button type="button" onClick={() => onIssue(issue.id)}>
            {issue.key}: {issue.title}
          </button>
        </li>
      ))}
    </ul>
  );
}

function Inbox({
  api,
  revisionFor,
  onIssue,
  onThread,
}: BoardProps & {
  onIssue: (issueId: string, commentId: string | null) => void;
  onThread: (id: string) => void;
}) {
  const load = useCallback(
    (cursor: string | undefined, signal: AbortSignal) => api.listInbox(cursor, signal),
    [api],
  );
  const inbox = useBoardPages(load, revisionFor("inbox"), { restartOnInvalidCursor: true });

  return (
    <section aria-label="Inbox">
      <h2>Inbox</h2>
      <ReadRecoveryInbox
        api={api}
        revision={revisionFor("inbox")}
        onIssue={(id) => onIssue(id, null)}
        onThread={onThread}
      />
      <BoardReadStatus read={inbox} label="inbox items" />
      {inbox.data?.rows.length === 0 && <p>No inbox items.</p>}
      <ul className="board-issues">
        {inbox.data?.rows.map((entry) => {
          const { issue, threadId } = entry;
          return (
            <li key={`${entry.kind}:${entry.id}`}>
              <strong>
                {entry.kind === "mention"
                  ? "Mention"
                  : entry.kind === "decision"
                    ? "Pending decision"
                    : "Blocked session"}
              </strong>
              <p>
                {issue === null
                  ? "No linked issue"
                  : issue.key === null
                    ? "Mentioned issue"
                    : `${issue.key} ${issue.title}`}
              </p>
              {entry.kind === "decision" && <p>{entry.threadTitle}</p>}
              {entry.kind === "blocked_session" && <p>{entry.reason}</p>}
              <time dateTime={entry.createdAt}>{entry.createdAt}</time>{" "}
              {issue !== null && (
                <button
                  type="button"
                  onClick={() =>
                    onIssue(issue.id, entry.kind === "mention" ? entry.commentId : null)
                  }
                >
                  {entry.kind !== "mention"
                    ? "Open issue"
                    : entry.commentId === null
                      ? "Open mentioned issue"
                      : "Open mentioned comment"}
                </button>
              )}{" "}
              {threadId !== null && (
                <button type="button" onClick={() => onThread(threadId)}>
                  Open thread
                </button>
              )}
            </li>
          );
        })}
      </ul>
      <LoadMore read={inbox} label="inbox items" />
    </section>
  );
}
