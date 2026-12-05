import type { ModelAssignmentChange } from "@cow-harness/protocol";
import { useCallback, useEffect, useRef, useState } from "react";
import type { ApiClient } from "../../api/client";
import type {
  AssignmentSettings,
  CatalogModel,
  CatalogSettings,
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
import { RoleBudgets } from "./RoleBudgets";
import { Usage } from "./Usage";
import { UsageHistory } from "./UsageHistory";

interface ModelData extends CatalogSettings {
  groups: ModelGroup[];
  accounts: ProviderAccount[];
}

export function ModelsPanel({
  api,
  revision,
  usage,
}: {
  api: ApiClient;
  revision: number;
  usage: ReadonlyMap<string, ModelUsage>;
}) {
  const [historyOpen, setHistoryOpen] = useState(false);
  const [data, setData] = useState<ModelData | null>(null);
  const [error, setError] = useState("");
  const [assignmentSettings, setAssignmentSettings] = useState<AssignmentSettings | null>(null);
  const [assignmentsError, setAssignmentsError] = useState("");
  const latest = useRef(0);
  const initialRevision = useRef(revision);

  useEffect(() => {
    let current = true;
    Promise.all([api.modelCatalog(), api.listGroups(), api.listAccounts()]).then(
      ([catalog, groups, accounts]) => {
        if (current) {
          setData({ ...catalog, groups, accounts });
          setError("");
        }
      },
      (failure: unknown) => {
        if (current) setError(errorMessage(failure));
      },
    );
    return () => {
      current = false;
    };
  }, [api]);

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

  async function reloadGroups(): Promise<ModelGroup[]> {
    const groups = await api.listGroups();
    setData((previous) => (previous === null ? null : { ...previous, groups }));
    return groups;
  }

  async function save(change: ModelAssignmentChange) {
    await api.changeAssignments(change);
    await reload();
  }

  function replaceGroup(group: ModelGroup) {
    setData((previous) => {
      if (previous === null) return previous;
      return {
        ...previous,
        groups: previous.groups.some(({ id }) => id === group.id)
          ? previous.groups.map((old) => (old.id === group.id ? group : old))
          : [...previous.groups, group],
      };
    });
  }

  function deleteGroup(id: string) {
    setData((previous) =>
      previous === null
        ? null
        : { ...previous, groups: previous.groups.filter((group) => group.id !== id) },
    );
  }

  function replaceAccount(account: ProviderAccount) {
    setData((previous) =>
      previous === null
        ? null
        : {
            ...previous,
            accounts: previous.accounts.some((old) => old.provider === account.provider)
              ? previous.accounts.map((old) => (old.provider === account.provider ? account : old))
              : [...previous.accounts, account],
          },
    );
  }

  return (
    <>
      <h1>Models</h1>
      {error && <p role="alert">{error}</p>}
      {assignmentsError && <p role="alert">{assignmentsError}</p>}
      {data === null ? (
        !error && <p>Loading models…</p>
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
                groups={data.groups}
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
          <Groups
            groups={data.groups}
            api={api}
            reloadGroups={reloadGroups}
            onSave={replaceGroup}
            onDelete={deleteGroup}
          />
          {data.providerAdapters !== undefined && (
            <ProviderAdapters adapters={data.providerAdapters} />
          )}
          <Accounts accounts={data.accounts} api={api} onSave={replaceAccount} />
        </>
      )}
      <RoleBudgets
        api={api}
        revision={[...usage.values()].reduce((revision, row) => revision + row.calls, 0)}
      />
      <Usage models={usage} />
      <button
        type="button"
        aria-expanded={historyOpen}
        onClick={() => setHistoryOpen(!historyOpen)}
      >
        {historyOpen ? "Hide usage history" : "Show usage history"}
      </button>
      {historyOpen && <UsageHistory api={api} />}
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
