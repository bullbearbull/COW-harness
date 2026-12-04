import { type FormEvent, useState } from "react";
import type { CatalogModel, HarnessMode, ProviderAdapterSummary } from "../../api/models";
import { errorMessage } from "../MessageForm";
import { PlanNotice } from "./PlanNotice";

const MODES = ["pure_harness", "small_coordinator"] as const;
const LABELS: Record<HarnessMode, string> = {
  pure_harness: "Pure harness",
  small_coordinator: "Small Coordinator model",
};

export function CoordinatorMode({
  mode,
  coordinatorModel,
  models,
  saveCoordinator,
}: {
  mode: HarnessMode;
  coordinatorModel: string | undefined;
  models: readonly CatalogModel[];
  saveCoordinator: (model: string) => Promise<void>;
}) {
  const [draftMode, setDraftMode] = useState<HarnessMode | null>(null);
  const [draftModel, setDraftModel] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const options: Record<HarnessMode, CatalogModel[]> = {
    pure_harness: models.filter(({ local, available }) => local === false && available !== false),
    small_coordinator: models.filter(
      ({ local, available }) => local === true && available !== false,
    ),
  };
  const selectedMode = draftMode ?? mode;
  const candidates = options[selectedMode];
  const preferred = draftMode === null ? (coordinatorModel ?? "") : draftModel;
  const selection = candidates.some(({ name }) => name === preferred) ? preferred : "";
  const valid = selection !== "" && selection !== coordinatorModel;

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!valid || busy) return;
    setBusy(true);
    setError("");
    try {
      await saveCoordinator(selection);
      setDraftMode(null);
      setDraftModel("");
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section aria-labelledby="coordinator-mode-title">
      <h2 id="coordinator-mode-title">Harness mode</h2>
      <p>Current mode: {LABELS[mode]}</p>
      <p>Current Coordinator model: {coordinatorModel ?? "Not assigned"}</p>
      <p>
        Only the Coordinator assignment changes. Orchestrator and Worker assignments stay as they
        are.
      </p>
      <form onSubmit={(event) => void submit(event)}>
        <fieldset disabled={busy}>
          <legend>Choose a mode</legend>
          {MODES.map((option) => (
            <label key={option}>
              <input
                type="radio"
                name="harnessMode"
                value={option}
                checked={selectedMode === option}
                disabled={options[option].length === 0}
                onChange={() => {
                  setDraftMode(option);
                  setDraftModel(option === mode ? (coordinatorModel ?? "") : "");
                  setError("");
                }}
              />
              {LABELS[option]}
            </label>
          ))}
        </fieldset>
        {options.small_coordinator.length === 0 && (
          <p>No available local serving model is configured.</p>
        )}
        <label>
          Coordinator model for this mode
          <select
            value={selection}
            onChange={(event) => {
              setDraftMode(selectedMode);
              setDraftModel(event.target.value);
              setError("");
            }}
            disabled={busy || candidates.length === 0}
          >
            <option value="">Select a model</option>
            {candidates.map(({ name }) => (
              <option key={name} value={name}>
                {name}
              </option>
            ))}
          </select>
        </label>
        <button type="submit" disabled={!valid || busy}>
          Save Coordinator mode
        </button>
        {error && <p role="alert">{error}</p>}
      </form>
    </section>
  );
}

export function ProviderAdapters({ adapters }: { adapters: readonly ProviderAdapterSummary[] }) {
  return (
    <section aria-labelledby="provider-adapters-title">
      <h2 id="provider-adapters-title">Provider adapters</h2>
      <p>
        Add providers and change serving addresses in the server's <code>COW_MODELS</code>{" "}
        environment variable, then restart the server. The legacy Anthropic address can also use{" "}
        <code>ANTHROPIC_BASE_URL</code>. Provider keys are set on the server, not here.
      </p>
      <p>Local serving addresses show origins only, without request paths or credentials.</p>
      <div className="table-scroll">
        <table>
          <thead>
            <tr>
              <th scope="col">Adapter</th>
              <th scope="col">Type</th>
              <th scope="col">Local serving address</th>
              <th scope="col">Credential environment variables</th>
            </tr>
          </thead>
          <tbody>
            {adapters.map(
              ({ id, kind, localOrigins, defaultLocalOrigin, credentialEnvNames, plan }) => (
                <tr key={id}>
                  <th scope="row">{id}</th>
                  <td>
                    {kind === "local"
                      ? "Local serving"
                      : kind === "subscription_plan"
                        ? "Subscription plan"
                        : "Pay-as-you-go API"}
                    {plan === undefined ? null : (
                      <div>
                        <p>{plan.enabled ? "Preset enabled" : "Preset disabled"}</p>
                        <PlanNotice
                          model={{
                            plan,
                            ...(plan.enabled
                              ? {}
                              : { unavailableReason: "plan_preset_disabled" as const }),
                          }}
                        />
                      </div>
                    )}
                  </td>
                  <td>
                    {localOrigins.map((origin) => (
                      <div key={origin}>
                        <code>{origin}</code>
                      </div>
                    ))}
                    {localOrigins.length === 0 &&
                      (defaultLocalOrigin === undefined ? (
                        "—"
                      ) : (
                        <>
                          Default: <code>{defaultLocalOrigin}</code>
                        </>
                      ))}
                  </td>
                  <td>
                    {credentialEnvNames.map((name) => (
                      <div key={name}>
                        <code>{name}</code>
                      </div>
                    ))}
                    {credentialEnvNames.length === 0 && "—"}
                  </td>
                </tr>
              ),
            )}
          </tbody>
        </table>
      </div>
    </section>
  );
}
