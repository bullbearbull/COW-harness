import type { AssignmentTarget } from "@cow-harness/protocol";
import { type FormEvent, useState } from "react";
import type { ApiClient } from "../../api/client";
import type { GroupInput, ModelGroup } from "../../api/models";
import { errorMessage } from "../MessageForm";
import { TARGETS } from "./Inputs";

interface UnconfirmedCreate {
  name: string;
  existing: ReadonlySet<string>;
}

function foundCreatedGroup(groups: readonly ModelGroup[], pending: UnconfirmedCreate): boolean {
  return groups.some(
    ({ builtIn, id, name }) => !builtIn && name === pending.name && !pending.existing.has(id),
  );
}

export function Groups({
  groups,
  api,
  reloadGroups,
  onSave,
  onDelete,
}: {
  groups: ModelGroup[];
  api: ApiClient;
  reloadGroups: () => Promise<ModelGroup[]>;
  onSave: (group: ModelGroup) => void;
  onDelete: (id: string) => void;
}) {
  const [edited, setEdited] = useState<ModelGroup | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [unconfirmed, setUnconfirmed] = useState<UnconfirmedCreate | null>(null);

  async function save(input: GroupInput) {
    if (busy) return false;
    setBusy(true);
    setError("");
    let currentGroups = groups;
    let sent: UnconfirmedCreate | null = null;
    try {
      if (edited === null && unconfirmed !== null) {
        // A previous response and its follow-up read failed. Do not retry the
        // write until a fresh read tells us whether it already took effect.
        currentGroups = await reloadGroups();
        setUnconfirmed(null);
        if (input.name === unconfirmed.name && foundCreatedGroup(currentGroups, unconfirmed)) {
          return true;
        }
      }
      if (edited === null) {
        sent = { name: input.name, existing: new Set(currentGroups.map(({ id }) => id)) };
        onSave(await api.createGroup(input));
      } else {
        onSave(await api.updateGroup(edited.id, input));
      }
      setEdited(null);
      return true;
    } catch (failure) {
      if (sent !== null) {
        try {
          if (foundCreatedGroup(await reloadGroups(), sent)) return true;
        } catch {
          setUnconfirmed(sent);
          setError("Group creation could not be verified. Retry will check before sending again.");
          return false;
        }
      }
      setError(errorMessage(failure));
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function remove(id: string) {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await api.deleteGroup(id);
      onDelete(id);
      if (edited?.id === id) setEdited(null);
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section aria-labelledby="groups-title">
      <h2 id="groups-title">Groups</h2>
      {groups.length === 0 ? (
        <p>No groups.</p>
      ) : (
        <ul>
          {groups.map((group) => (
            <li key={group.id}>
              {group.name}: {group.targets.join(", ") || "No targets"}
              {group.builtIn ? (
                " (built-in)"
              ) : (
                <>
                  {" "}
                  <button
                    type="button"
                    aria-label={`Edit ${group.name}`}
                    disabled={busy}
                    onClick={() => {
                      setEdited(group);
                      setError("");
                    }}
                  >
                    Edit
                  </button>{" "}
                  <button
                    type="button"
                    aria-label={`Delete ${group.name}`}
                    disabled={busy}
                    onClick={() => void remove(group.id)}
                  >
                    Delete
                  </button>
                </>
              )}
            </li>
          ))}
        </ul>
      )}
      <GroupForm
        key={edited?.id ?? "create"}
        group={edited}
        busy={busy}
        onSave={save}
        onCancel={() => {
          setEdited(null);
          setError("");
        }}
      />
      {error && <p role="alert">{error}</p>}
    </section>
  );
}

function GroupForm({
  group,
  busy,
  onSave,
  onCancel,
}: {
  group: ModelGroup | null;
  busy: boolean;
  onSave: (input: GroupInput) => Promise<boolean>;
  onCancel: () => void;
}) {
  const [name, setName] = useState(group?.name ?? "");
  const [targets, setTargets] = useState<AssignmentTarget[]>(group?.targets ?? []);
  const valid = name.trim().length > 0 && targets.length > 0;

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!valid || busy) return;
    if (await onSave({ name: name.trim(), targets })) {
      setName("");
      setTargets([]);
    }
  }

  return (
    <form onSubmit={(event) => void submit(event)}>
      <label>
        Group name
        <input
          value={name}
          maxLength={100}
          disabled={busy}
          onChange={(event) => setName(event.target.value)}
        />
      </label>
      <fieldset disabled={busy}>
        <legend>Targets</legend>
        {TARGETS.map((target) => (
          <label key={target}>
            <input
              type="checkbox"
              checked={targets.includes(target)}
              onChange={(event) => {
                const checked = event.target.checked;
                setTargets((previous) =>
                  checked ? [...previous, target] : previous.filter((item) => item !== target),
                );
              }}
            />
            {target}
          </label>
        ))}
      </fieldset>
      <button type="submit" disabled={busy || !valid}>
        {group === null ? "Create group" : "Save group"}
      </button>
      {group !== null && (
        <button type="button" onClick={onCancel} disabled={busy}>
          Cancel
        </button>
      )}
    </form>
  );
}
