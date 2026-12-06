import { useState } from "react";
import type { ApiClient } from "../../api/client";
import type { BalanceSource, CatalogModel, ProviderAccount } from "../../api/models";
import { errorMessage } from "../MessageForm";

export function Accounts({
  accounts,
  catalogModels = [],
  api,
  onSave,
}: {
  accounts: ProviderAccount[];
  catalogModels?: readonly CatalogModel[];
  api: ApiClient;
  onSave: (account: ProviderAccount) => void;
}) {
  const saved = new Map(accounts.map((account) => [account.provider, account]));
  const providers = new Set([...saved.keys(), "stepfun"]);
  for (const model of catalogModels) {
    if (model.available !== true || model.local === true) continue;
    // The public catalog adapter ID identifies the account without SDK protocol suffixes.
    const adapter = "adapter" in model ? model.adapter : undefined;
    providers.add(typeof adapter === "string" && adapter.length > 0 ? adapter : model.provider);
  }
  const listed = [...providers].sort((a, b) => a.localeCompare(b));

  return (
    <section aria-labelledby="accounts-title">
      <h2 id="accounts-title">Provider accounts</h2>
      <div className="table-scroll">
        <table>
          <thead>
            <tr>
              <th scope="col">Provider</th>
              <th scope="col">Balance source</th>
              <th scope="col">Last balance</th>
              <th scope="col">Checked at</th>
            </tr>
          </thead>
          <tbody>
            {listed.map((provider) => {
              const account = saved.get(provider);
              return (
                <Account
                  key={provider}
                  account={
                    account ?? {
                      provider,
                      balanceSource: "counted",
                      lastBalance: null,
                      checkedAt: null,
                    }
                  }
                  unsaved={account === undefined}
                  api={api}
                  onSave={onSave}
                />
              );
            })}
          </tbody>
        </table>
      </div>
    </section>
  );
}

function Account({
  account,
  unsaved,
  api,
  onSave,
}: {
  account: ProviderAccount;
  unsaved: boolean;
  api: ApiClient;
  onSave: (account: ProviderAccount) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [pending, setPending] = useState<BalanceSource | null>(null);
  const [error, setError] = useState("");

  const supportsBalance = account.provider === "stepfun";
  const showingBalance = supportsBalance && account.balanceSource === "provider_api";

  async function refresh() {
    if (busy || !showingBalance) return;
    setBusy(true);
    setError("");
    try {
      onSave(await api.refreshAccount(account.provider));
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setBusy(false);
    }
  }

  async function save(source: string) {
    if (busy || (source !== "provider_api" && source !== "counted")) return;
    if (source === "provider_api" && !supportsBalance) return;
    setBusy(true);
    setPending(source);
    setError("");
    try {
      onSave(await api.saveAccount(account.provider, source));
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setBusy(false);
      setPending(null);
    }
  }

  return (
    <tr>
      <th scope="row">{account.provider}</th>
      <td>
        <select
          aria-label={`Balance source for ${account.provider}`}
          value={pending ?? account.balanceSource}
          disabled={busy}
          onChange={(event) => void save(event.target.value)}
        >
          <option value="provider_api" disabled={!supportsBalance}>
            Provider API
          </option>
          <option value="counted">Counted usage</option>
        </select>
        {unsaved && !supportsBalance && (
          <button
            type="button"
            disabled={busy}
            aria-label={`Save counted usage for ${account.provider}`}
            onClick={() => void save("counted")}
          >
            Save counted usage
          </button>
        )}
        {!supportsBalance && (
          <p>
            No supported official balance API for this provider or plan. Only StepFun pay-as-you-go
            is supported.
          </p>
        )}
        {showingBalance && (
          <button type="button" disabled={busy} onClick={() => void refresh()}>
            Refresh balance
          </button>
        )}
        {error && <p role="alert">{error}</p>}
      </td>
      <td>
        {showingBalance && account.lastBalance !== null
          ? `${account.lastBalance} (currency unconfirmed)`
          : "—"}
      </td>
      <td>
        {!showingBalance || account.checkedAt === null ? (
          "—"
        ) : (
          <time dateTime={account.checkedAt}>{account.checkedAt}</time>
        )}
      </td>
    </tr>
  );
}
