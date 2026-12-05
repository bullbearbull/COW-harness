import { type FormEvent, useId, useRef, useState } from "react";
import type { BoardClient, BoardIssue, BoardStatus, BoardTeam } from "../api/board";
import { ApiError } from "../api/client";
import { errorMessage } from "./MessageForm";
import { compareStatuses } from "./TeamStatusEditor";

interface Props {
  api: BoardClient;
  teams: BoardTeam[];
  selectedTeamId: string;
  disabledReason: string;
  onCreated: (issue: BoardIssue) => void;
}

function firstStatus(statuses: BoardStatus[]): string {
  const sorted = [...statuses].sort(compareStatuses);
  return (sorted.find(({ type }) => type === "backlog") ?? sorted[0])?.id ?? "";
}

export function CreateBoardIssue({ api, teams, selectedTeamId, disabledReason, onCreated }: Props) {
  const [open, setOpen] = useState(false);
  const [teamId, setTeamId] = useState("");
  const [statusId, setStatusId] = useState("");
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [sending, setSending] = useState(false);
  const [ambiguous, setAmbiguous] = useState(false);
  const [error, setError] = useState("");
  const [denied, setDenied] = useState(false);
  const reasonId = useId();
  const active = useRef(false);
  const attempt = useRef<{ payload: string; key: string } | undefined>(undefined);
  const team = teams.find(({ id }) => id === teamId);
  const reason = denied ? "You do not have permission to create an issue." : disabledReason;
  const canSubmit =
    !reason && !!title.trim() && team?.statuses.some(({ id }) => id === statusId) === true;

  function clearAttempt() {
    attempt.current = undefined;
    setError("");
    setAmbiguous(false);
  }

  function start() {
    const initial = teams.find(({ id }) => id === selectedTeamId) ?? teams[0];
    if (reason || initial === undefined) return;
    setTeamId(initial.id);
    setStatusId(firstStatus(initial.statuses));
    setTitle("");
    setDescription("");
    clearAttempt();
    setOpen(true);
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canSubmit || active.current) return;
    active.current = true;
    setSending(true);
    setError("");
    try {
      const input = { teamId, title: title.trim(), description, statusId };
      const payload = JSON.stringify(input);
      if (attempt.current?.payload !== payload) {
        attempt.current = { payload, key: globalThis.crypto.randomUUID() };
      }
      const result = await api.createIssue(input, attempt.current.key);
      const issue = result?.issue;
      if (
        !issue?.id ||
        !issue.key ||
        typeof issue.title !== "string" ||
        !issue.statusId ||
        issue.teamId !== teamId
      )
        throw new Error("Missing issue creation receipt.");
      clearAttempt();
      setOpen(false);
      onCreated(issue);
    } catch (failure) {
      if (
        failure instanceof ApiError &&
        failure.status >= 400 &&
        failure.status < 500 &&
        failure.status !== 408
      ) {
        attempt.current = undefined;
        setAmbiguous(false);
        setError(errorMessage(failure));
        if (failure.status === 401 || failure.status === 403) setDenied(true);
      } else {
        setAmbiguous(true);
        setError("Issue creation could not be confirmed. Retry with the same details.");
      }
    } finally {
      active.current = false;
      setSending(false);
    }
  }

  return (
    <div>
      {!open && (
        <button
          type="button"
          onClick={start}
          disabled={!!reason}
          aria-describedby={reason ? reasonId : undefined}
        >
          New issue
        </button>
      )}
      {reason && (
        <p id={reasonId} role="note">
          {reason}
        </p>
      )}
      {open && (
        <form aria-label="New issue" onSubmit={(event) => void submit(event)}>
          <fieldset disabled={sending || !!reason}>
            <legend>New issue</legend>
            <label>
              Issue team
              <select
                required
                value={teamId}
                onChange={(event) => {
                  const id = event.target.value;
                  setTeamId(id);
                  setStatusId(firstStatus(teams.find((entry) => entry.id === id)?.statuses ?? []));
                  clearAttempt();
                }}
              >
                {teams.map((entry) => (
                  <option key={entry.id} value={entry.id}>
                    {entry.name}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Issue title
              <input
                required
                maxLength={250}
                value={title}
                onChange={(event) => {
                  setTitle(event.target.value);
                  clearAttempt();
                }}
              />
            </label>
            <label>
              Issue description
              <textarea
                maxLength={100_000}
                value={description}
                onChange={(event) => {
                  setDescription(event.target.value);
                  clearAttempt();
                }}
              />
            </label>
            <label>
              Initial status
              <select
                required
                value={statusId}
                onChange={(event) => {
                  setStatusId(event.target.value);
                  clearAttempt();
                }}
              >
                {[...(team?.statuses ?? [])].sort(compareStatuses).map((status) => (
                  <option key={status.id} value={status.id}>
                    {status.name}
                  </option>
                ))}
              </select>
            </label>
            <button type="submit" disabled={!canSubmit}>
              {ambiguous ? "Retry issue creation" : "Create issue"}
            </button>
          </fieldset>
          <button type="button" disabled={sending} onClick={() => setOpen(false)}>
            Cancel
          </button>
          {error && <p role="alert">{error}</p>}
        </form>
      )}
    </div>
  );
}
