import type { ModelAssignmentChange } from "@cow-harness/protocol";
import { useCallback, useEffect, useRef, useState } from "react";
import type { ApiClient } from "../../api/client";
import type {
  AssignmentSettings,
  CatalogModel,
  ModelGroup,
  ProviderAccount,
} from "../../api/models";
import type { ModelUsage } from "../../api/usage";
import { errorMessage } from "../MessageForm";
import { Accounts } from "./Accounts";
import { Assignments, BulkAssignments } from "./Assignments";
import { CoordinatorMode, ProviderAdapters } from "./CoordinatorMode";
import { Groups } from "./Groups";
import { PlanNotice } from "./PlanNotice";
import { ProjectBudgetPanel } from "./ProjectBudget";
import { RoleBudgets } from "./RoleBudgets";
import { Usage } from "./Usage";
import {
  defaultUsageHistorySelection,
  UsageHistory,
  type UsageHistorySelection,
} from "./UsageHistory";

/** Each section owns its read and revision, including retries and mutations. */
function useModelResource<T>(read: () => Promise<T>) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState("");
  const latest = useRef(0);

  const load = useCallback(
    async (reportFailure = true): Promise<T> => {
      const version = ++latest.current;
      if (reportFailure) setError("");
      try {
        const result = await read();
        if (version !== latest.current) throw new Error("Model settings read was superseded.");
        setData(result);
        setError("");
        return result;
      } catch (failure) {
        if (reportFailure && version === latest.current) setError(errorMessage(failure));
        throw failure;
      }
    },
    [read],
  );

  const refresh = useCallback(() => {
    void load().catch(() => {});
  }, [load]);

  useEffect(() => {
    setData(null);
    refresh();
    return () => {
      latest.current++;
    };
  }, [refresh]);

  function update(change: (previous: T) => T) {
    // A read started before a successful write must not undo its result.
    latest.current++;
    setData((previous) => (previous === null ? null : change(previous)));
  }

  return { data, error, refresh, load, update };
}

function ResourceStatus({
  label,
  error,
  retry,
}: {
  label: string;
  error: string;
  retry: () => void;
}) {
  return (
    <section aria-label={label}>
      {error ? (
        <>
          <p role="alert">
            {label} could not be loaded. {error}
          </p>
          <button type="button" onClick={retry}>
            Retry {label.toLowerCase()}
          </button>
        </>
      ) : (
        <p>Loading {label.toLowerCase()}…</p>
      )}
    </section>
  );
}

export function ModelsPanel({
  api,
  revision,
  usage,
  usagePartial = false,
}: {
  api: ApiClient;
  revision: number;
  usage: ReadonlyMap<string, ModelUsage>;
  usagePartial?: boolean;
}) {
  const [historyOpen, setHistoryOpen] = useState(false);
  const [history, setHistory] = useState<{
    api: ApiClient;
    generation: number;
    selection?: UsageHistorySelection;
  }>({ api, generation: 0 });
  // The workspace creates a new client for a new project connection. Drop the
  // old selection before rendering so it cannot start a read for that project.
  if (history.api !== api) {
    setHistory({
      api,
      generation: history.generation + 1,
      ...(historyOpen ? { selection: defaultUsageHistorySelection() } : {}),
    });
  }
  const catalog = useModelResource(useCallback(() => api.modelCatalog(), [api]));
  const groups = useModelResource(useCallback(() => api.listGroups(), [api]));
  const accounts = useModelResource(useCallback(() => api.listAccounts(), [api]));
  const data = catalog.data;
  const [assignmentSettings, setAssignmentSettings] = useState<AssignmentSettings | null>(null);
  const [assignmentsError, setAssignmentsError] = useState("");
  const latest = useRef(0);
  const initialRevision = useRef(revision);

  const reload = useCallback(async (): Promise<boolean> => {
    const version = ++latest.current;
    try {
      const next = await api.modelAssignments();
      if (version !== latest.current) return false;
      setAssignmentSettings(next);
      setAssignmentsError("");
      return true;
    } catch (failure) {
      if (version === latest.current) setAssignmentsError(errorMessage(failure));
      return false;
    }
  }, [api]);

  useEffect(() => {
    void reload();
    return () => {
      latest.current += 1;
    };
  }, [reload]);

  useEffect(() => {
    if (initialRevision.current === revision) return;
    initialRevision.current = revision;
    void reload();
  }, [revision, reload]);

  function reloadGroups(): Promise<ModelGroup[]> {
    // With no group data, this read supersedes the initial load and owns
    // the section's error state. With data, the action reports its own failure.
    return groups.load(groups.data === null);
  }

  async function save(change: ModelAssignmentChange) {
    await api.changeAssignments(change);
    await reload();
  }

  function replaceGroup(group: ModelGroup) {
    groups.update((previous) =>
      previous.some(({ id }) => id === group.id)
        ? previous.map((old) => (old.id === group.id ? group : old))
        : [...previous, group],
    );
  }

  function deleteGroup(id: string) {
    groups.update((previous) => previous.filter((group) => group.id !== id));
  }

  function replaceAccount(account: ProviderAccount) {
    accounts.update((previous) =>
      previous.some((old) => old.provider === account.provider)
        ? previous.map((old) => (old.provider === account.provider ? account : old))
        : [...previous, account],
    );
  }

  return (
    <>
      <h1>Models</h1>
      {assignmentsError && <p role="alert">{assignmentsError}</p>}
      {data === null ? (
        <ResourceStatus label="Model catalog" error={catalog.error} retry={catalog.refresh} />
      ) : (
        <>
          <UnavailableModels models={data.models} />
          {assignmentSettings === null ? (
            !assignmentsError && <p>Loading assignments…</p>
          ) : (
            <>
              {assignmentSettings.mode === "pure_harness" ||
              assignmentSettings.mode === "small_coordinator" ? (
                <CoordinatorMode
                  mode={assignmentSettings.mode}
                  coordinatorModel={
                    assignmentSettings.assignments.find(({ target }) => target === "coordinator")
                      ?.model
                  }
                  models={data.models}
                  saveCoordinator={(model) => save({ scope: "one", target: "coordinator", model })}
                />
              ) : (
                <p>Harness mode settings are not available on this server.</p>
              )}
              <Assignments
                assignments={assignmentSettings.assignments}
                models={data.models}
                save={save}
              />
              <BulkAssignments
                assignments={assignmentSettings.assignments}
                models={data.models}
                groups={groups.data ?? []}
                api={api}
                reload={reload}
                reloadGroups={reloadGroups}
              />
            </>
          )}
          {data.models.some(({ plan }) => plan !== undefined) && (
            <section aria-labelledby="model-plans-title">
              <h2 id="model-plans-title">Subscription presets</h2>
              <p>Use pay-as-you-go for unattended workloads.</p>
              <ul>
                {data.models
                  .filter(({ plan }) => plan !== undefined)
                  .map((model) => (
                    <li key={model.name}>
                      {model.name} <PlanNotice model={model} />
                    </li>
                  ))}
              </ul>
            </section>
          )}
          {data.providerAdapters !== undefined && (
            <ProviderAdapters adapters={data.providerAdapters} />
          )}
        </>
      )}
      {groups.data === null ? (
        <ResourceStatus label="Groups" error={groups.error} retry={groups.refresh} />
      ) : (
        <Groups
          groups={groups.data}
          api={api}
          reloadGroups={reloadGroups}
          onSave={replaceGroup}
          onDelete={deleteGroup}
        />
      )}
      {accounts.data === null ? (
        <ResourceStatus label="Provider accounts" error={accounts.error} retry={accounts.refresh} />
      ) : (
        <Accounts
          accounts={accounts.data}
          catalogModels={catalog.error === "" ? (data?.models ?? []) : []}
          api={api}
          onSave={replaceAccount}
        />
      )}
      <ProjectBudgetPanel
        key={history.generation}
        api={api}
        revision={[...usage.values()].reduce((total, row) => total + row.calls, 0)}
      />
      <RoleBudgets
        api={api}
        revision={[...usage.values()].reduce((revision, row) => revision + row.calls, 0)}
      />
      <Usage models={usage} partial={usagePartial} />
      <button
        type="button"
        aria-expanded={historyOpen}
        onClick={() => {
          if (!historyOpen && history.selection === undefined) {
            setHistory({ ...history, selection: defaultUsageHistorySelection() });
          }
          setHistoryOpen(!historyOpen);
        }}
      >
        {historyOpen ? "Hide usage history" : "Show usage history"}
      </button>
      {historyOpen && (
        <UsageHistory
          key={history.generation}
          api={api}
          selection={history.selection}
          onSelectionChange={(selection) => setHistory({ ...history, selection })}
        />
      )}
    </>
  );
}

function UnavailableModels({ models }: { models: readonly CatalogModel[] }) {
  const unavailable = models.filter(({ available }) => available === false);
  if (unavailable.length === 0) return null;
  return (
    <section aria-labelledby="unavailable-models-title">
      <h2 id="unavailable-models-title">Unavailable models</h2>
      <ul>
        {unavailable.map(({ name, unavailableReason }) => (
          <li key={name}>
            {name}:{" "}
            {unavailableReason === "missing_api_key" ? "Provider key missing" : "Unavailable"}
          </li>
        ))}
      </ul>
    </section>
  );
}
