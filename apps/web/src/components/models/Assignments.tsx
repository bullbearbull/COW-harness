import type { Effort, ModelAssignmentChange } from "@cow-harness/protocol";
import { useState } from "react";
import { type ApiClient, ApiError } from "../../api/client";
import type {
  AssignmentChangeRecord,
  AssignmentRow,
  CatalogModel,
  ModelGroup,
} from "../../api/models";
import { errorMessage } from "../MessageForm";
import { EffortSelect, ModelSelect, modelNames } from "./Inputs";
import { PlanNotice } from "./PlanNotice";

type Save = (change: ModelAssignmentChange) => Promise<void>;

export function Assignments({
  assignments,
  models,
  save,
}: {
  assignments: AssignmentRow[];
  models: CatalogModel[];
  save: Save;
}) {
  return (
    <section aria-labelledby="assignments-title">
      <h2 id="assignments-title">Assignments</h2>
      {assignments.length === 0 ? (
        <p>No assignments.</p>
      ) : (
        <div className="table-scroll">
          <table>
            <thead>
              <tr>
                <th scope="col">Target</th>
                <th scope="col">Model</th>
                <th scope="col">Effort</th>
                <th scope="col">Changed by</th>
                <th scope="col">Changed at</th>
                <th scope="col">Action</th>
              </tr>
            </thead>
            <tbody>
              {assignments.map((row) => (
                <Assignment key={JSON.stringify(row)} row={row} models={models} save={save} />
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

function Assignment({
  row,
  models,
  save,
}: {
  row: AssignmentRow;
  models: CatalogModel[];
  save: Save;
}) {
  const [model, setModel] = useState(row.model);
  const [effort, setEffort] = useState<Effort | null>(row.effort);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const selected = models.find(({ name }) => name === model);
  const canSetEffort =
    row.target !== "coordinator" && (model === row.model ? row.effortSupported : selected?.effort);
  const names = modelNames(models);
  if (!names.includes(row.model)) names.unshift(row.model);
  const selectedModel = selected !== undefined && model !== row.model ? model : undefined;
  const selectedEffort = canSetEffort && effort !== row.effort ? (effort ?? undefined) : undefined;

  async function submit() {
    if (busy || (selectedModel === undefined && selectedEffort === undefined)) return;
    setBusy(true);
    setError("");
    try {
      await save({
        scope: "one",
        target: row.target,
        ...(selectedModel === undefined ? {} : { model: selectedModel }),
        ...(selectedEffort === undefined ? {} : { effort: selectedEffort }),
      });
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setBusy(false);
    }
  }

  return (
    <tr>
      <th scope="row">{row.target}</th>
      <td>
        <ModelSelect
          label={`Model for ${row.target}`}
          value={model}
          options={names}
          onChange={setModel}
          disabled={busy}
        />
        {selected?.plan !== undefined && <PlanNotice model={selected} />}
        {!row.registered && <span>Not registered</span>}
        {models.find(({ name }) => name === row.model)?.unavailableReason === "missing_api_key" && (
          <span>Provider key missing</span>
        )}
      </td>
      <td>
        <EffortSelect
          label={`Effort for ${row.target}`}
          value={effort}
          empty={row.effort === null ? "None" : "Keep current effort"}
          unsupported={!canSetEffort}
          disabled={busy}
          onChange={setEffort}
        />
      </td>
      <td>{row.changedBy ?? "—"}</td>
      <td>
        {row.changedAt === null ? "—" : <time dateTime={row.changedAt}>{row.changedAt}</time>}
      </td>
      <td>
        <button
          type="button"
          aria-label={`Save ${row.target}`}
          disabled={busy || (selectedModel === undefined && selectedEffort === undefined)}
          onClick={() => void submit()}
        >
          Save
        </button>
        {error && <p role="alert">{error}</p>}
      </td>
    </tr>
  );
}

type BulkChange = Extract<ModelAssignmentChange, { scope: "all" | "group" }>;

function bulkChanges(
  assignments: readonly AssignmentRow[],
  group: ModelGroup | undefined,
  change: BulkChange,
): AssignmentChangeRecord[] {
  const targets = group === undefined ? undefined : new Set(group.targets);
  return assignments.flatMap(({ target, model, effort }) => {
    if (targets !== undefined && !targets.has(target)) return [];
    const from = { model, effort };
    const to = {
      model: change.model ?? model,
      effort: target === "coordinator" ? null : (change.effort ?? effort),
    };
    return from.model === to.model && from.effort === to.effort ? [] : [{ target, from, to }];
  });
}

function assignmentLabel({ model, effort }: AssignmentChangeRecord["from"]): string {
  return effort === null ? model : `${model} (effort: ${effort})`;
}

export function BulkAssignments({
  assignments,
  models,
  groups,
  api,
  reload,
  reloadGroups,
}: {
  assignments: AssignmentRow[];
  models: CatalogModel[];
  groups: ModelGroup[];
  api: ApiClient;
  reload: () => Promise<boolean>;
  reloadGroups: () => Promise<ModelGroup[]>;
}) {
  const [groupId, setGroupId] = useState("");
  const [model, setModel] = useState("");
  const [effort, setEffort] = useState<Effort | null>(null);
  const [preview, setPreview] = useState<{
    change: BulkChange;
    changes: AssignmentChangeRecord[];
  } | null>(null);
  const [busy, setBusy] = useState(false);
  const [needsRefresh, setNeedsRefresh] = useState(false);
  const [error, setError] = useState("");
  const selected = models.find(({ name }) => name === model);
  const canSetEffort = selected === undefined || selected.effort;
  const changedEffort = canSetEffort ? (effort ?? undefined) : undefined;
  const group = groups.find(({ id }) => id === groupId);
  const groupMissing = groupId !== "" && group === undefined;
  const fieldsSet = model !== "" || changedEffort !== undefined;
  const change: BulkChange = {
    ...(groupId === "" ? { scope: "all" } : { scope: "group", groupId }),
    ...(model ? { model } : {}),
    ...(changedEffort === undefined ? {} : { effort: changedEffort }),
  };
  const changes = groupMissing || !fieldsSet ? [] : bulkChanges(assignments, group, change);

  function resetPreview() {
    setPreview(null);
    if (!needsRefresh) setError("");
  }

  async function refreshAfterConflict() {
    const [assigned, grouped] = await Promise.allSettled([reload(), reloadGroups()]);
    const failed =
      assigned.status === "rejected" || !assigned.value || grouped.status === "rejected";
    setNeedsRefresh(failed);
    setError(
      failed ? `${PREVIEW_CONFLICT} Refresh the lists before continuing.` : PREVIEW_CONFLICT,
    );
  }

  async function confirm() {
    if (busy || preview === null || preview.changes.length === 0) return;
    setBusy(true);
    setPreview(null);
    setError("");
    try {
      await api.changeAssignments(
        preview.change,
        preview.changes.map(({ target, from }) => ({ target, from })),
      );
      await reload();
    } catch (failure) {
      if (failure instanceof ApiError && (failure.status === 409 || failure.status === 404)) {
        await refreshAfterConflict();
      } else {
        setError(errorMessage(failure));
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <section aria-labelledby="bulk-title">
      <h2 id="bulk-title">Bulk assignments</h2>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          if (!busy && !needsRefresh && changes.length > 0) {
            setPreview({ change, changes });
            setError("");
          }
        }}
      >
        <label>
          Group
          <select
            value={groupId}
            disabled={busy}
            onChange={(event) => {
              setGroupId(event.target.value);
              resetPreview();
            }}
          >
            <option value="">All</option>
            {groupMissing && <option value={groupId}>Removed group</option>}
            {groups.map(({ id, name }) => (
              <option key={id} value={id}>
                {name}
              </option>
            ))}
          </select>
        </label>
        <ModelSelect
          label="Bulk model"
          value={model}
          options={modelNames(models)}
          empty="Keep current model"
          onChange={(value) => {
            setModel(value);
            resetPreview();
          }}
          disabled={busy}
        />
        <EffortSelect
          label="Bulk effort"
          value={effort}
          empty="Keep current effort"
          onChange={(value) => {
            setEffort(value);
            resetPreview();
          }}
          disabled={busy}
          unsupported={!canSetEffort}
        />
        <button type="submit" disabled={busy || needsRefresh || changes.length === 0}>
          Preview bulk change
        </button>
        {!groupMissing && fieldsSet && changes.length === 0 && preview === null && (
          <p>No affected assignments.</p>
        )}
        {preview !== null && (
          <section aria-label="Bulk change preview">
            <p>Affected assignments:</p>
            <ul>
              {preview.changes.map(({ target, from, to }) => (
                <li key={target}>
                  {target}: {assignmentLabel(from)} → {assignmentLabel(to)}
                </li>
              ))}
            </ul>
            <button type="button" disabled={busy} onClick={() => void confirm()}>
              Confirm bulk change
            </button>
          </section>
        )}
        {needsRefresh && (
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              setBusy(true);
              void refreshAfterConflict().finally(() => setBusy(false));
            }}
          >
            Refresh assignment and group lists
          </button>
        )}
        {error && <p role="alert">{error}</p>}
      </form>
      <ReplaceModel assignments={assignments} models={models} api={api} reload={reload} />
    </section>
  );
}

const PREVIEW_CONFLICT = "The affected assignments changed since the preview; preview again.";

function ReplaceModel({
  assignments,
  models,
  api,
  reload,
}: {
  assignments: AssignmentRow[];
  models: CatalogModel[];
  api: ApiClient;
  reload: () => Promise<boolean>;
}) {
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [preview, setPreview] = useState<AssignmentChangeRecord[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const names = modelNames(models);
  // An abandoned catalog name can still have persisted assignments.
  const sources = [...new Set([...assignments.map(({ model }) => model), ...names, from])].filter(
    Boolean,
  );
  const valid = from !== "" && names.includes(to) && from !== to;

  async function submit(confirm: boolean) {
    if (!valid || busy || (confirm && !preview?.length)) return;
    const targets = confirm ? preview?.map(({ target, from }) => ({ target, from })) : undefined;
    setBusy(true);
    setPreview(null);
    setError("");
    try {
      const result = await api.changeAssignments({ scope: "model", from, to }, targets);
      if (!result.applied) setPreview(result.changes);
      else await reload();
    } catch (failure) {
      setError(
        confirm && failure instanceof ApiError && failure.status === 409
          ? PREVIEW_CONFLICT
          : errorMessage(failure),
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        void submit(false);
      }}
    >
      <h3>Replace a model</h3>
      <ModelSelect
        label="From model"
        value={from}
        onChange={(value) => {
          setFrom(value);
          setPreview(null);
          setError("");
        }}
        options={sources}
        empty="Select a model"
        disabled={busy}
      />
      <ModelSelect
        label="To model"
        value={to}
        onChange={(value) => {
          setTo(value);
          setPreview(null);
          setError("");
        }}
        options={names}
        empty="Select a model"
        disabled={busy}
      />
      <button type="submit" disabled={!valid || busy}>
        Preview
      </button>
      {preview !== null &&
        (preview.length === 0 ? (
          <p>No affected assignments.</p>
        ) : (
          <>
            <p>Affected assignments:</p>
            <ul>
              {preview.map(({ target, from: previous, to: next }) => (
                <li key={target}>
                  {target}: {previous.model} → {next.model}
                </li>
              ))}
            </ul>
            <button type="button" onClick={() => void submit(true)} disabled={busy}>
              Confirm
            </button>
          </>
        ))}
      {error && <p role="alert">{error}</p>}
    </form>
  );
}
