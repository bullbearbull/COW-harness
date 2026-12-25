import { type FormEvent, useEffect, useRef, useState } from "react";
import {
  type ApiClient,
  ApiError,
  type ProjectBudgetConfig,
  type ProjectBudgetView,
} from "../../api/client";
import { errorMessage } from "../MessageForm";

const schedules = { "0 0 * * *": "Daily", "0 0 * * 1": "Weekly", "0 0 1 * *": "Monthly" };
const statusText = {
  unconfigured: "Not configured",
  tracking: "Tracking",
  stop_requested: "Stop requested",
  invalid_settings: "Invalid settings",
  threshold_reached_unrecorded: "Stop threshold reached",
};

const conflictText = new Map(
  Object.entries({
    stop_missing: "The project was already resumed.",
    stop_changed: "A different stop is now recorded.",
    usage_unverified: "Current usage cannot be verified.",
    threshold_reached: "Raise the budget first.",
    grace_finishing: "Workers are still finishing.",
    unknown_calls_changed: "The unknown call count changed.",
    unconfirmed_sessions_changed: "The unconfirmed session count changed.",
    storage_unconfirmed: "Could not confirm storage.",
    project_stopped: "Resume the project before canceling a held session.",
    hold_changed: "The held session changed.",
    write_cancel_unavailable: "Write sessions cannot be canceled here yet.",
    owner_unconfirmed: "Session ownership could not be verified.",
    stop_unavailable: "Proof of termination is unavailable.",
    stop_unconfirmed: "Termination could not be confirmed.",
  }),
);

const writeConflictText = new Map(
  Object.entries({
    stop_unconfirmed: "We couldn't confirm that this session is safe to cancel. It is still held.",
    uncommitted_files: "The workspace has uncommitted files.",
    workspace_changed: "The workspace changed.",
    previous_publication: "Previous publication activity must be resolved first.",
    preparation_missing: "The original preparation could not be verified.",
    rejected_tail: "The saved commits did not pass verification.",
    verification_limit: "Verification exceeded its limit.",
    retained_ref_changed: "The retained reference changed.",
    cancel_in_progress: "Cancellation is already in progress.",
  }),
);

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
  const [confirmed, setConfirmed] = useState("");
  const [actionError, setActionError] = useState("");
  const action = useRef(false);
  const [cancelingWrite, setCancelingWrite] = useState("");
  const stop = view?.stop;
  const usage = view?.usage;
  const resumeInput = stop &&
    usage && {
      causeSeq: stop.causeSeq,
      requestedAt: stop.requestedAt,
      confirmedUnknownCalls: usage.unknownCalls,
      confirmedUnconfirmedSessions: stop.unconfirmedSessions,
    };
  const confirmation = JSON.stringify(resumeInput);
  const canResume =
    resumeInput && usage && !usage.thresholdReached && !usage.truncated && !stop?.finishing;
  async function change(send: () => Promise<ProjectBudgetView>, writeSession = "") {
    if (busy || action.current) return;
    action.current = true;
    setBusy(true);
    setConfirmed("");
    setCancelingWrite(writeSession);
    setActionError("");
    try {
      setView(await send());
    } catch (failure) {
      setActionError(
        failure instanceof ApiError && failure.status === 409
          ? ((writeSession ? writeConflictText.get(failure.reason ?? "") : undefined) ??
              conflictText.get(failure.reason ?? "") ??
              "The state changed. Review it and try again.")
          : errorMessage(failure),
      );
    } finally {
      action.current = false;
      setCancelingWrite("");
      setBusy(false);
      setReload((count) => count + 1);
    }
  }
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
        if (abort.signal.aborted) return;
        if (failure instanceof ApiError && failure.status === 403) setView(null);
        setLoadError(errorMessage(failure));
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
    if (busy || action.current) return;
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
          {actionError && <p role="alert">{actionError}</p>}
          {stop && <p>Raising the budget does not automatically restart work.</p>}
          {stop && (
            <fieldset disabled={busy}>
              <legend>Project stop</legend>
              <p>
                Budget threshold reached ({stop.mode} stop requested at {stop.requestedAt}). Current
                threshold: {usage ? `${usage.thresholdPercent}% of the allowance.` : "unavailable."}
              </p>
              <p>
                Preserved sessions: {stop.preservedSessions}. Unconfirmed sessions:{" "}
                {stop.unconfirmedSessions}.
              </p>
              {stop.finishing && <p>Workers are still finishing.</p>}
              {usage?.thresholdReached && <p>Raise the budget first.</p>}
              {(!usage || usage.truncated) && <p>Current usage cannot be verified.</p>}
              <label>
                <input
                  type="checkbox"
                  checked={!!resumeInput && confirmed === confirmation}
                  onChange={(event) => setConfirmed(event.target.checked ? confirmation : "")}
                />
                Confirm the displayed counts: {usage?.unknownCalls ?? "unavailable"} unknown calls
                and {stop.unconfirmedSessions} unconfirmed sessions.
              </label>
              <button
                type="button"
                disabled={!canResume || confirmed !== confirmation}
                onClick={() =>
                  resumeInput && void change(() => api.resumeProjectBudget(resumeInput))
                }
              >
                Resume project
              </button>
            </fieldset>
          )}
          <p>
            Resume only unblocks new Worker work. Held sessions do not restart automatically. Other
            conversations continue and may incur costs.
          </p>
          {!!view.heldSessions?.length && (
            <ul aria-label="Held sessions">
              {view.heldSessions.map((held) => (
                <li key={held.sessionId}>
                  {held.roleId}: {held.sessionId} ({held.state})
                  <button
                    type="button"
                    disabled={busy || !!stop}
                    aria-label={`Cancel held ${held.writes ? "write" : "read"} session ${held.sessionId}`}
                    onClick={() => {
                      if (
                        !action.current &&
                        window.confirm(
                          held.writes
                            ? "Cancel this held write session? Its commits are kept and nothing is pushed."
                            : "Cancel this held reading session?",
                        )
                      )
                        void change(
                          () => api.cancelHeldBudgetSession(held),
                          held.writes ? held.sessionId : "",
                        );
                    }}
                  >
                    {cancelingWrite === held.sessionId ? "Canceling…" : "Cancel"}
                  </button>
                </li>
              ))}
            </ul>
          )}
          {view.heldSessionsTruncated && <p>More held sessions exist.</p>}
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
