import type { ModelUsage } from "../../api/usage";

function cost(value: number | null): string {
  return value === null
    ? "—"
    : `$${value.toLocaleString("en-US", { minimumFractionDigits: 2, maximumSignificantDigits: 10 })}`;
}

export function Usage({
  models,
  partial = false,
}: {
  models: ReadonlyMap<string, ModelUsage>;
  partial?: boolean;
}) {
  return (
    <section aria-labelledby="usage-title">
      <h2 id="usage-title">Usage</h2>
      {partial && <p role="status">Partial usage totals. Reload the page to recount.</p>}
      <p>
        Only events received since connecting are counted. Token and cost totals include reported
        values only.
      </p>
      {models.size === 0 ? (
        <p>No model usage received.</p>
      ) : (
        <div className="table-scroll">
          <table>
            <thead>
              <tr>
                <th scope="col">Model</th>
                <th scope="col">Calls</th>
                <th scope="col">Input tokens</th>
                <th scope="col">Output tokens</th>
                <th scope="col">Cost (USD)</th>
                <th scope="col">Errors</th>
              </tr>
            </thead>
            <tbody>
              {[...models.values()]
                .sort((first, second) => first.modelName.localeCompare(second.modelName))
                .map((item) => (
                  <tr key={item.modelName}>
                    <th scope="row">{item.modelName}</th>
                    <td>{item.calls}</td>
                    <td>{item.inputTokens ?? "—"}</td>
                    <td>{item.outputTokens ?? "—"}</td>
                    <td>{cost(item.costUsd)}</td>
                    <td>{item.errors}</td>
                  </tr>
                ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
