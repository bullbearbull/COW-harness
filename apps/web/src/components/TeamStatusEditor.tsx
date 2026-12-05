import { useState } from "react";
import type { BoardClient, BoardStatus, BoardTeam } from "../api/board";
import { ApiError } from "../api/client";

export function compareStatuses(first: BoardStatus, second: BoardStatus) {
  return first.position - second.position || first.id.localeCompare(second.id);
}

interface EditorProps {
  team: BoardTeam;
  api: BoardClient;
  loading: boolean;
  refresh: () => void;
}

export function TeamStatusEditor({ team, api, loading, refresh }: EditorProps) {
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();
  const statuses = [...team.statuses].sort(compareStatuses);
  const disabled = loading || saving;

  async function save(action: () => Promise<unknown>) {
    setError(undefined);
    setSaving(true);
    try {
      await action();
      refresh();
    } catch (error) {
      setError(error instanceof ApiError ? error.message : "The team status could not be saved.");
    } finally {
      setSaving(false);
    }
  }

  function move(index: number, offset: -1 | 1) {
    const ids = statuses.map(({ id }) => id);
    const id = ids[index];
    if (!id || !ids[index + offset]) return;
    ids.splice(index, 1);
    ids.splice(index + offset, 0, id);
    void save(() => api.reorderTeamStatuses(team.id, ids));
  }

  return (
    <details>
      <summary>Edit team statuses</summary>
      <p>Rename or move statuses for {team.name}. Issues stay in their current status.</p>
      {error && <p role="alert">{error}</p>}
      <ol aria-label="Team status order">
        {statuses.map((status, index) => (
          <li key={status.id} className="board-actions">
            <StatusNameForm
              key={status.name}
              status={status}
              disabled={disabled}
              onEdit={() => setError(undefined)}
              onSave={(name) => void save(() => api.renameTeamStatus(team.id, status.id, name))}
            />
            <button
              type="button"
              disabled={disabled || index === 0}
              aria-label={`Move ${status.name} up`}
              onClick={() => move(index, -1)}
            >
              Move up
            </button>
            <button
              type="button"
              disabled={disabled || index + 1 === statuses.length}
              aria-label={`Move ${status.name} down`}
              onClick={() => move(index, 1)}
            >
              Move down
            </button>
          </li>
        ))}
      </ol>
    </details>
  );
}

function StatusNameForm({
  status,
  disabled,
  onEdit,
  onSave,
}: {
  status: BoardStatus;
  disabled: boolean;
  onEdit: () => void;
  onSave: (name: string) => void;
}) {
  const [name, setName] = useState(status.name);
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        if (!disabled && name.trim() && name.trim() !== status.name) onSave(name.trim());
      }}
    >
      <label>
        {status.name} status name
        <input
          value={name}
          maxLength={250}
          disabled={disabled}
          onChange={(event) => {
            setName(event.target.value);
            onEdit();
          }}
        />
      </label>
      <button
        type="submit"
        disabled={disabled || !name.trim() || name.trim() === status.name}
        aria-label={`Save ${status.name} name`}
      >
        Save
      </button>
    </form>
  );
}
