import { type FormEvent, useEffect, useRef, useState } from "react";
import type { ApiClient } from "../../api/client";
import type { HistoricalUsageRow, UsageError, UsagePeriod } from "../../api/usage";

const DAY_MS = 24 * 60 * 60 * 1000;
const PRESETS = { "24h": 1, "7d": 7, "30d": 30 } as const;
type Preset = keyof typeof PRESETS | "custom";

function relative(days: number): UsagePeriod {
  const now = Date.now();
  return { from: new Date(now - days * DAY_MS).toISOString(), to: new Date(now).toISOString() };
}

interface Results {
  period: UsagePeriod;
  rows: HistoricalUsageRow[];
  truncated: boolean;
  errors: UsageError[];
  cursor: string | null;
}

// Multiple event rows can have identical timestamps and display fields.
function withKeys<T>(rows: T[], identity: (row: T) => string) {
  const occurrences = new Map<string, number>();
  return rows.map((row) => {
    const value = identity(row);
    const count = (occurrences.get(value) ?? 0) + 1;
    occurrences.set(value, count);
    return { row, key: `${value}#${count}` };
  });
}

export function UsageHistory({ api }: { api: Pick<ApiClient, "usageHistory" | "usageErrors"> }) {
  const [preset, setPreset] = useState<Preset>("7d");
  const [period, setPeriod] = useState<UsagePeriod>(() => relative(7));
  const [from, setFrom] = useState(() => period.from.slice(0, 16));
  const [to, setTo] = useState(() => period.to.slice(0, 16));
  const [results, setResults] = useState<Results>();
  const [state, setState] = useState<"loading" | "ready" | "failed">("loading");
  const [moreState, setMoreState] = useState<"idle" | "loading" | "failed">("idle");
  const [invalid, setInvalid] = useState(false);
  const pageRequest = useRef<AbortController | null>(null);

  useEffect(() => {
    const abort = new AbortController();
    setState("loading");
    setMoreState("idle");
    setResults(undefined);
    Promise.all([
      api.usageHistory(period, abort.signal),
      api.usageErrors(period, undefined, abort.signal),
    ]).then(
      ([summary, errors]) => {
        if (abort.signal.aborted) return;
        setResults({
          period,
          rows: summary.rows,
          truncated: summary.truncated,
          errors: errors.errors,
          cursor: errors.nextCursor,
        });
        setState("ready");
      },
      () => {
        if (!abort.signal.aborted) setState("failed");
      },
    );
    return () => {
      abort.abort();
      pageRequest.current?.abort();
      pageRequest.current = null;
    };
  }, [api, period]);

  function rangeChange(value: Preset) {
    setPreset(value);
    setInvalid(false);
    if (value !== "custom") setPeriod(relative(PRESETS[value]));
    else {
      setFrom(period.from.slice(0, 16));
      setTo(period.to.slice(0, 16));
    }
  }

  function apply(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const start = Date.parse(`${from}Z`);
    const end = Date.parse(`${to}Z`);
    if (!(end > start) || end - start > 90 * DAY_MS) {
      setInvalid(true);
      return;
    }
    setInvalid(false);
    setPeriod({ from: new Date(start).toISOString(), to: new Date(end).toISOString() });
  }

  async function loadMore() {
    if (results?.cursor == null || pageRequest.current !== null) return;
    const abort = new AbortController();
    pageRequest.current = abort;
    setMoreState("loading");
    const requested = results;
    try {
      const page = await api.usageErrors(
        requested.period,
        requested.cursor ?? undefined,
        abort.signal,
      );
      if (abort.signal.aborted) return;
      setResults((current) =>
        current !== requested
          ? current
          : { ...current, errors: [...current.errors, ...page.errors], cursor: page.nextCursor },
      );
      setMoreState("idle");
    } catch {
      if (!abort.signal.aborted) setMoreState("failed");
    } finally {
      if (pageRequest.current === abort) pageRequest.current = null;
    }
  }

  return (
    <section aria-labelledby="usage-history-title">
      <h2 id="usage-history-title">Usage history</h2>
      <label>
        Usage period{" "}
        <select value={preset} onChange={(event) => rangeChange(event.target.value as Preset)}>
          <option value="24h">Last 24 hours</option>
          <option value="7d">Last 7 days</option>
          <option value="30d">Last 30 days</option>
          <option value="custom">Custom (UTC)</option>
        </select>
      </label>
      {preset === "custom" && (
        <form onSubmit={apply}>
          <label>
            From (UTC){" "}
            <input
              type="datetime-local"
              value={from}
              onChange={(e) => setFrom(e.target.value)}
              required
            />
          </label>
          <label>
            To (UTC){" "}
            <input
              type="datetime-local"
              value={to}
              onChange={(e) => setTo(e.target.value)}
              required
            />
          </label>
          <button type="submit">Apply period</button>
        </form>
      )}
      {invalid && <p role="status">Choose a positive period of at most 90 days.</p>}
      {state === "loading" && <p role="status">Loading usage history…</p>}
      {state === "failed" && (
        <p role="status">
          Usage history could not be loaded.{" "}
          <button type="button" onClick={() => setPeriod({ ...period })}>
            Retry usage history
          </button>
        </p>
      )}
      {results !== undefined && (
        <>
          <p>
            {results.period.from} to {results.period.to} (end excluded).
          </p>
          {results.truncated && (
            <p role="status">
              Partial usage totals. Narrow the date range to see a complete result.
            </p>
          )}
          <HistoryTable rows={results.rows} />
          <h3>Model errors</h3>
          {results.errors.length === 0 ? (
            <p>No model errors in this period.</p>
          ) : (
            <div className="table-scroll">
              <table aria-label="Model errors">
                <thead>
                  <tr>
                    <th scope="col">Time (UTC)</th>
                    <th scope="col">Model</th>
                    <th scope="col">Provider</th>
                    <th scope="col">Code</th>
                    <th scope="col">Message</th>
                  </tr>
                </thead>
                <tbody>
                  {withKeys(results.errors, (error) =>
                    JSON.stringify([error.ts, error.model, error.provider, error.code]),
                  ).map(({ row: error, key }) => (
                    <tr key={key}>
                      <td>{error.ts}</td>
                      <td>{error.model}</td>
                      <td>{error.provider}</td>
                      <td>{error.code}</td>
                      <td>{error.message}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {results.cursor !== null && (
            <button
              type="button"
              disabled={moreState === "loading"}
              onClick={() => void loadMore()}
            >
              Load more errors
            </button>
          )}
          {moreState === "failed" && <p role="status">More model errors could not be loaded.</p>}
        </>
      )}
    </section>
  );
}

function HistoryTable({ rows }: { rows: HistoricalUsageRow[] }) {
  if (rows.length === 0) return <p>No model usage in this period.</p>;
  return (
    <div className="table-scroll">
      <table aria-label="Historical model usage">
        <thead>
          <tr>
            <th scope="col">Model</th>
            <th scope="col">Provider</th>
            <th scope="col">Calls</th>
            <th scope="col">Input tokens</th>
            <th scope="col">Output tokens</th>
            <th scope="col">Cost (USD)</th>
            <th scope="col">Errors</th>
          </tr>
        </thead>
        <tbody>
          {withKeys(rows, (row) => JSON.stringify([row.model, row.provider])).map(
            ({ row, key }) => (
              <tr key={key}>
                <th scope="row">{row.model}</th>
                <td>{row.provider}</td>
                <td>{row.calls}</td>
                <td>{row.inputTokens ?? "—"}</td>
                <td>{row.outputTokens ?? "—"}</td>
                <td>
                  {row.costUsd === null
                    ? "—"
                    : `$${row.costUsd.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 6 })}`}
                </td>
                <td>{row.errors}</td>
              </tr>
            ),
          )}
        </tbody>
      </table>
    </div>
  );
}
