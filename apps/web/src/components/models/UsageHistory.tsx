import { type FormEvent, useEffect, useMemo, useRef, useState } from "react";
import { type ApiClient, ApiError } from "../../api/client";
import {
  type HistoricalUsageRow,
  type UsageHistory as HistoryResult,
  USAGE_ERROR_SOURCES,
  type UsageError,
  type UsageErrorSource,
  type UsagePeriod,
} from "../../api/usage";

const READ_DEADLINE_MS = 15_000;
const DAY_MS = 24 * 60 * 60 * 1000;
const PRESETS = { "24h": 1, "7d": 7, "30d": 30 } as const;
type Preset = keyof typeof PRESETS | "custom";

export interface UsageHistorySelection {
  preset: Preset;
  period: UsagePeriod;
  source: UsageErrorSource | undefined;
}

function relative(days: number): UsagePeriod {
  const now = Date.now();
  return { from: new Date(now - days * DAY_MS).toISOString(), to: new Date(now).toISOString() };
}

export function defaultUsageHistorySelection(): UsageHistorySelection {
  return { preset: "7d", period: relative(7), source: undefined };
}

/** Settle on deadline even when the client ignores abort. */
async function readWithDeadline<T>(parent: AbortSignal, read: (signal: AbortSignal) => Promise<T>) {
  parent.throwIfAborted();
  const deadline = new AbortController();
  const signal = AbortSignal.any([parent, deadline.signal]);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  try {
    const interrupted = new Promise<never>((_resolve, reject) => {
      onAbort = () => reject(parent.reason);
      parent.addEventListener("abort", onAbort, { once: true });
      timer = setTimeout(() => {
        const failure = new Error("Usage read timed out.");
        reject(failure);
        deadline.abort(failure);
      }, READ_DEADLINE_MS);
    });
    return await Promise.race([read(signal), interrupted]);
  } finally {
    clearTimeout(timer);
    if (onAbort !== undefined) parent.removeEventListener("abort", onAbort);
  }
}

type UsageClient = Pick<ApiClient, "usageHistory" | "usageErrors">;

interface ErrorResults {
  api: UsageClient;
  period: UsagePeriod;
  source: UsageErrorSource | undefined;
  entry: object;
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

export function UsageHistory({
  api,
  selection: savedSelection,
  onSelectionChange,
}: {
  api: UsageClient;
  selection?: UsageHistorySelection | undefined;
  onSelectionChange?: (selection: UsageHistorySelection) => void;
}) {
  const [localSelection, setLocalSelection] = useState(defaultUsageHistorySelection);
  const selection = savedSelection ?? localSelection;
  const { preset, period, source } = selection;
  const setSelection = onSelectionChange ?? setLocalSelection;
  const rangeKey = JSON.stringify([preset, period.from, period.to]);
  const rangeDraft = () => ({
    key: rangeKey,
    from: period.from.slice(0, 16),
    to: period.to.slice(0, 16),
    invalid: false,
  });
  const [draft, setDraft] = useState(rangeDraft);
  // A different committed range resets the form, but changing the error
  // source or re-creating the same selection must not discard local edits.
  if (draft.key !== rangeKey) setDraft(rangeDraft());
  const [summary, setSummary] = useState<{
    api: UsageClient;
    period: UsagePeriod;
    value: HistoryResult;
  }>();
  const [reloadSummary, setReloadSummary] = useState(0);
  const [results, setResults] = useState<ErrorResults>();
  const [errorStatus, setErrorStatus] = useState<"loading" | "ready" | "failed">("loading");
  const [reloadErrors, setReloadErrors] = useState(0);
  const [cursorRestart, setCursorRestart] = useState<Pick<ErrorResults, "period" | "source">>();
  const [state, setState] = useState<"loading" | "ready" | "failed">("loading");
  const [moreState, setMoreState] = useState<"idle" | "loading" | "failed">("idle");
  const pageRequest = useRef<AbortController | null>(null);
  // Matching rows may still be displayed after re-entry, but their old cursor cannot be reused.
  const errorEntry = useMemo(
    () => ({ api, period, source, reloadErrors }),
    [api, period, source, reloadErrors],
  );

  // biome-ignore lint/correctness/useExhaustiveDependencies: Retry re-reads totals without changing the selected period or reloading errors.
  useEffect(() => {
    const abort = new AbortController();
    setState("loading");
    readWithDeadline(abort.signal, (signal) => api.usageHistory(period, signal)).then(
      (result) => {
        if (abort.signal.aborted) return;
        setSummary({ api, period, value: result });
        setState("ready");
      },
      () => {
        if (!abort.signal.aborted) setState("failed");
      },
    );
    return () => abort.abort();
  }, [api, period, reloadSummary]);

  useEffect(() => {
    const abort = new AbortController();
    setErrorStatus("loading");
    setMoreState("idle");
    const { api, period, source } = errorEntry;
    readWithDeadline(abort.signal, (signal) =>
      api.usageErrors(period, undefined, signal, source),
    ).then(
      (page) => {
        if (abort.signal.aborted) return;
        setResults({
          api,
          period,
          source,
          entry: errorEntry,
          errors: page.errors,
          cursor: page.nextCursor,
        });
        setErrorStatus("ready");
      },
      () => {
        if (!abort.signal.aborted) setErrorStatus("failed");
      },
    );
    return () => {
      abort.abort();
      pageRequest.current?.abort();
      pageRequest.current = null;
    };
  }, [errorEntry]);

  function rangeChange(value: Preset) {
    setSelection({
      ...selection,
      preset: value,
      period: value === "custom" ? period : relative(PRESETS[value]),
    });
  }

  function apply(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const start = Date.parse(`${draft.from}Z`);
    const end = Date.parse(`${draft.to}Z`);
    if (!(end > start) || end - start > 90 * DAY_MS) {
      setDraft({ ...draft, invalid: true });
      return;
    }
    if (draft.invalid) setDraft({ ...draft, invalid: false });
    setSelection({
      ...selection,
      period: { from: new Date(start).toISOString(), to: new Date(end).toISOString() },
    });
  }

  const unsupportedSource =
    source !== undefined &&
    source !== "model" &&
    results?.source === source &&
    results.errors.some((error) => !Object.hasOwn(error, "source"));

  async function loadMore() {
    if (
      unsupportedSource ||
      results?.cursor == null ||
      results.entry !== errorEntry ||
      pageRequest.current !== null
    )
      return;
    const abort = new AbortController();
    pageRequest.current = abort;
    setMoreState("loading");
    const requested = results;
    try {
      const page = await readWithDeadline(abort.signal, (signal) =>
        api.usageErrors(requested.period, requested.cursor ?? undefined, signal, requested.source),
      );
      if (abort.signal.aborted) return;
      setResults((current) =>
        current !== requested
          ? current
          : { ...current, errors: [...current.errors, ...page.errors], cursor: page.nextCursor },
      );
      setMoreState("idle");
    } catch (error) {
      if (abort.signal.aborted) return;
      if (
        error instanceof ApiError &&
        error.status === 400 &&
        error.code === "invalid_usage_error_cursor"
      ) {
        setCursorRestart({ period: requested.period, source: requested.source });
        setResults((current) => (current === requested ? { ...current, cursor: null } : current));
        setErrorStatus("loading");
        setMoreState("idle");
        setReloadErrors((current) => current + 1);
      } else setMoreState("failed");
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
              value={draft.from}
              onChange={(e) => setDraft({ ...draft, from: e.target.value })}
              required
            />
          </label>
          <label>
            To (UTC){" "}
            <input
              type="datetime-local"
              value={draft.to}
              onChange={(e) => setDraft({ ...draft, to: e.target.value })}
              required
            />
          </label>
          <button type="submit">Apply period</button>
        </form>
      )}
      {draft.invalid && <p role="status">Choose a positive period of at most 90 days.</p>}
      {state === "loading" && <p role="status">Loading usage history…</p>}
      {state === "failed" && (
        <p role="status">
          Usage history could not be loaded.{" "}
          <button type="button" onClick={() => setReloadSummary((current) => current + 1)}>
            Retry usage history
          </button>
        </p>
      )}
      {summary?.api === api && summary.period === period && (
        <>
          <p>
            {summary.value.from} to {summary.value.to} (end excluded).
          </p>
          {summary.value.truncated && (
            <p role="status">
              Partial usage totals. Narrow the date range to see a complete result.
            </p>
          )}
          <HistoryTable rows={summary.value.rows} />
        </>
      )}
      <h3>Usage errors</h3>
      <label>
        Error source{" "}
        <select
          value={source ?? ""}
          onChange={(change) => {
            const value = change.target.value;
            setCursorRestart(undefined);
            setSelection({
              ...selection,
              source: Object.hasOwn(USAGE_ERROR_SOURCES, value)
                ? (value as UsageErrorSource)
                : undefined,
            });
          }}
        >
          <option value="">All sources</option>
          {Object.entries(USAGE_ERROR_SOURCES).map(([value, label]) => (
            <option key={value} value={value}>
              {label}
            </option>
          ))}
        </select>
      </label>
      {errorStatus === "loading" && <p role="status">Loading usage errors…</p>}
      {errorStatus === "ready" &&
        cursorRestart?.period === period &&
        cursorRestart.source === source && <p role="status">The error list was refreshed.</p>}
      {errorStatus === "failed" && (
        <p role="status">
          Usage errors could not be loaded.{" "}
          <button type="button" onClick={() => setReloadErrors((current) => current + 1)}>
            Retry usage errors
          </button>
        </p>
      )}
      {results !== undefined &&
        results.api === api &&
        results.source === source &&
        results.period === period &&
        (unsupportedSource ? (
          <p role="status">This server does not support filtering by error source.</p>
        ) : (
          <>
            {results.errors.length === 0 ? (
              <p>No usage errors for this selection.</p>
            ) : (
              <div className="table-scroll">
                <table aria-label="Usage errors">
                  <thead>
                    <tr>
                      <th scope="col">Time (UTC)</th>
                      <th scope="col">Source</th>
                      <th scope="col">Model</th>
                      <th scope="col">Provider</th>
                      <th scope="col">Code</th>
                      <th scope="col">Message</th>
                    </tr>
                  </thead>
                  <tbody>
                    {withKeys(results.errors, (error) =>
                      JSON.stringify([
                        error.ts,
                        error.source,
                        error.model,
                        error.provider,
                        error.code,
                      ]),
                    ).map(({ row: error, key }) => (
                      <tr key={key}>
                        <td>{error.ts}</td>
                        <td>{USAGE_ERROR_SOURCES[error.source ?? "model"]}</td>
                        <td>{error.model ?? "—"}</td>
                        <td>{error.provider ?? "—"}</td>
                        <td>{error.code}</td>
                        <td>{error.message}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            {results.cursor !== null && results.entry === errorEntry && (
              <button
                type="button"
                disabled={moreState === "loading"}
                onClick={() => void loadMore()}
              >
                {moreState === "failed" ? "Retry loading more errors" : "Load more errors"}
              </button>
            )}
            {moreState === "failed" && <p role="status">More usage errors could not be loaded.</p>}
          </>
        ))}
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
