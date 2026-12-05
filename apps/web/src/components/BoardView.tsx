import { useCallback, useState } from "react";
import type { BoardClient, BoardIssue, BoardTeam, Cursor } from "../api/board";
import type { BoardRevision } from "../api/board-events";
import { useBoardPages } from "../api/board-read";
import { BoardReadStatus, LoadMore } from "./BoardReadStatus";
import { IssueDetail } from "./IssueDetail";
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

export function BoardView(props: BoardProps) {
  const [surface, setSurface] = useState<Surface>({ view: "issues" });
  const [filters, setFilters] = useState<BoardFilters>({ team: "", label: "" });
  const [layout, setLayout] = useState<"kanban" | "list">("kanban");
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
          layout={layout}
          setLayout={setLayout}
          onIssue={(id) => setSurface({ view: "issue", id, source: "issues" })}
        />
      )}
      {surface.view === "inbox" && (
        <Inbox
          {...props}
          onMention={(id, commentId) =>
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
  filters: BoardFilters;
  setFilters: (filters: BoardFilters) => void;
  layout: "kanban" | "list";
  setLayout: (layout: "kanban" | "list") => void;
  onIssue: (id: string) => void;
}

function IssueBoard({
  api,
  revisionFor,
  filters,
  setFilters,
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

  return (
    <section aria-label="Issues">
      <h2>Issues</h2>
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
  layout,
  onIssue,
}: BoardProps & Pick<IssuesProps, "filters" | "layout" | "onIssue"> & { teams: BoardTeam[] }) {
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
    revisionFor("issues") + revisionFor(`issues:${team || "all"}`),
  );
  const visibleTeams = team === "" ? teams : teams.filter((entry) => entry.id === team);
  const statusIds = new Set(visibleTeams.flatMap((entry) => entry.statuses.map(({ id }) => id)));
  const entries = issues.data?.rows ?? [];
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
  onMention,
}: BoardProps & { onMention: (issueId: string, commentId: string | null) => void }) {
  const load = useCallback(
    (cursor: string | undefined, signal: AbortSignal) => api.listInbox(cursor, signal),
    [api],
  );
  const inbox = useBoardPages(load, revisionFor("inbox"));

  return (
    <section aria-label="Inbox">
      <h2>Inbox</h2>
      <section aria-label="Mentions">
        <h3>Mentions</h3>
        <BoardReadStatus read={inbox} label="mentions" />
        {inbox.data?.rows.length === 0 && <p>No mentions.</p>}
        <ul className="board-issues">
          {inbox.data?.rows.map((mention) => (
            <li key={mention.id}>
              <button type="button" onClick={() => onMention(mention.issueId, mention.commentId)}>
                {mention.commentId === null ? "Open mentioned issue" : "Open mentioned comment"}
              </button>{" "}
              <time dateTime={mention.createdAt}>{mention.createdAt}</time>
            </li>
          ))}
        </ul>
        <LoadMore read={inbox} label="mentions" />
      </section>
      <section aria-label="Pending decisions">
        <h3>Pending decisions</h3>
        <p>Pending decisions are not available from the API.</p>
      </section>
      <section aria-label="Blocked sessions">
        <h3>Blocked sessions</h3>
        <p>Blocked sessions are not available from the API.</p>
      </section>
    </section>
  );
}
