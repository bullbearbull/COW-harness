import { type FormEvent, useEffect, useState } from "react";
import type { ApiClient, ProjectBudgetConfig, ProjectBudgetView } from "../../api/client";
import { errorMessage } from "../MessageForm";

const schedules = { "0 0 * * *": "Daily", "0 0 * * 1": "Weekly", "0 0 1 * *": "Monthly" };
const statusText = {
  unconfigured: "Not configured",
  tracking: "Tracking",
  stop_requested: "Stop requested",
  invalid_settings: "Invalid settings",
  threshold_reached_unrecorded: "Stop threshold reached",
};

function signature(config: ProjectBudgetConfig | null): string {
  return JSON.stringify(Object.entries(config ?? {}).sort(([a], [b]) => a.localeCompare(b)));
}

function StopPolicy({ config }: { config: ProjectBudgetConfig | null }) {
  if (!config)
    return <p>Save a budget and Worker work will pause automatically as usage nears the limit.</p>;
  return (
    <p>
      {config.mode === "soft"
        ? `Soft stop: New Worker work is blocked at ${config.maxPercent}%. Active work has up to ${config.graceMinutes} minutes to finish. Cancellation is requested at 100% or when that time expires.`
        : "Hard stop: Cancellation is requested at 100% of the budget."}
    </p>
  );
}

export function ProjectBudgetPanel({ api, revision }: { api: ApiClient; revision: number }) {
  const [view, setView] = useState<ProjectBudgetView | null>(null);
  const [draft, setDraft] = useState<{
    previous: ProjectBudgetConfig | null;
    unit?: ProjectBudgetConfig["unit"];
    allowance?: string;
    resetCron?: string;
  } | null>(null);
  const [loadError, setLoadError] = useState("");
  const [saveError, setSaveError] = useState("");
  const [busy, setBusy] = useState(false);
  const [reload, setReload] = useState(0);
  // biome-ignore lint/correctness/useExhaustiveDependencies: refresh on usage revision and retry
  useEffect(() => {
    if (busy) return;
    const abort = new AbortController();
    void api.projectBudget(abort.signal).then(
      (next) => {
        if (abort.signal.aborted) return;
        setView(next);
        setLoadError("");
      },
      (failure) => {
        if (!abort.signal.aborted) setLoadError(errorMessage(failure));
      },
    );
    return () => abort.abort();
  }, [api, revision, reload, busy]);
  const previous = draft ? draft.previous : (view?.config ?? null);
  const unit = draft?.unit ?? previous?.unit ?? "usd";
  const allowance = draft?.allowance ?? previous?.allowance.toString() ?? "";
  const resetCron = draft?.resetCron ?? previous?.resetCron ?? "0 0 * * *";
  function edit(change: Omit<NonNullable<typeof draft>, "previous">) {
    setDraft({ previous, ...draft, ...change });
  }
  async function save(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setSaveError("");
    try {
      const config = { ...previous, unit, allowance: Number(allowance), resetCron };
      setView(await api.saveProjectBudget(previous, config));
      setDraft(null);
    } catch (failure) {
      setSaveError(errorMessage(failure));
    } finally {
      setBusy(false);
    }
  }
  return (
    <section aria-labelledby="project-budget-title">
      <h2 id="project-budget-title">Project budget</h2>
      {loadError && (
        <p role="alert">
          {loadError}{" "}
          <button type="button" onClick={() => setReload(reload + 1)}>
            Retry
          </button>
        </p>
      )}
      {!view && !loadError && <p>Loading project budget…</p>}
      {view && (
        <>
          <p>{statusText[view.status]}</p>
          {(view.config || view.status === "unconfigured") && <StopPolicy config={view.config} />}
          {view.usage && (
            <p>
              Confirmed usage: {view.usage.knownUsed} / {view.config?.allowance}{" "}
              {view.config?.unit === "usd" ? "USD" : "tokens"}. Unknown usage calls:{" "}
              {view.usage.unknownCalls}.
            </p>
          )}
          {view.stop && <p>Raising the budget does not automatically restart work.</p>}
          {(view.status !== "invalid_settings" || view.config !== null) && (
            <form onSubmit={(event) => void save(event)}>
              <fieldset disabled={busy} aria-describedby={saveError ? "budget-error" : undefined}>
                <label>
                  Unit
                  <select
                    value={unit}
                    onChange={(event) =>
                      edit({ unit: event.target.value === "usd" ? "usd" : "tokens" })
                    }
                  >
                    <option value="usd">USD</option>
                    <option value="tokens">Tokens</option>
                  </select>
                </label>
                <label>
                  Allowance per cycle
                  <input
                    required
                    type="number"
                    min="0"
                    step="any"
                    value={allowance}
                    onChange={(event) => edit({ allowance: event.target.value })}
                  />
                </label>
                <label>
                  Reset schedule (UTC)
                  <select
                    value={resetCron}
                    onChange={(event) => edit({ resetCron: event.target.value })}
                  >
                    {!Object.hasOwn(schedules, resetCron) && (
                      <option value={resetCron}>Custom: {resetCron}</option>
                    )}
                    {Object.entries(schedules).map(([cron, label]) => (
                      <option key={cron} value={cron}>
                        {label}
                      </option>
                    ))}
                  </select>
                </label>
                <button type="submit">Save project budget</button>
              </fieldset>
              {saveError && (
                <p id="budget-error" role="alert">
                  {saveError}
                </p>
              )}
              {saveError && draft && signature(draft.previous) !== signature(view.config) && (
                <button type="button" onClick={() => setDraft({ ...draft, previous: view.config })}>
                  Use latest settings with my edits
                </button>
              )}
            </form>
          )}
        </>
      )}
    </section>
  );
}
