import { useEffect, useRef, useState } from "react";
import type { BoardClient, BoardPage } from "../api/board";
import { ApiError } from "../api/client";
import type { SessionModelUsage } from "../api/usage";
import { BoardReadStatus, LoadMore } from "./BoardReadStatus";

function add(sum: number | null, value: number | null) {
  return value === null ? sum : (sum ?? 0) + value;
}

function cost(value: number | null): string {
  return value === null
    ? "—"
    : `$${value.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 6 })}`;
}

const READ_DEADLINE_MS = 15_000;

class UsageReadTimeout extends Error {
  constructor() {
    super("Session usage took too long to load.");
  }
}

function message(failure: unknown) {
  return failure instanceof ApiError || failure instanceof UsageReadTimeout
    ? failure.message
    : "Session usage could not be loaded.";
}

/** Settle even when the client ignores abort, and fence the abandoned request. */
async function withReadDeadline<T>(parent: AbortSignal, run: (signal: AbortSignal) => Promise<T>) {
  parent.throwIfAborted();
  const controller = new AbortController();
  const signal = AbortSignal.any([parent, controller.signal]);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  try {
    const expire = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        const failure = new UsageReadTimeout();
        reject(failure);
        controller.abort(failure);
      }, READ_DEADLINE_MS);
      onAbort = () => reject(parent.reason);
      parent.addEventListener("abort", onAbort, { once: true });
    });
    return await Promise.race([run(signal), expire]);
  } finally {
    clearTimeout(timer);
    if (onAbort !== undefined) parent.removeEventListener("abort", onAbort);
  }
}

type Page = BoardPage<SessionModelUsage, string>;
type UsageClient = Pick<BoardClient, "listSessionUsage">;

interface UsageRead {
  abort: AbortController;
  pending: boolean;
  trailing: boolean;
  visiblePages: number;
  refresh: (preserveError?: boolean) => void;
  settle: (timedOut?: boolean) => void;
}

// Like the activity pager, start refreshes at page one and follow only fresh
// cursors. Keep the old complete window visible until its replacement arrives.
async function readWindow(api: UsageClient, id: string, pages: number, signal: AbortSignal) {
  const rows = new Map<string, SessionModelUsage>();
  const seen = new Set<string>();
  let nextCursor: string | null = null;
  for (let count = 0; count < pages; count++) {
    const page: Page = await api.listSessionUsage(id, nextCursor ?? undefined, signal);
    signal.throwIfAborted();
    for (const row of page.rows) rows.set(row.id, row);
    nextCursor = page.nextCursor;
    if (nextCursor === null) break;
    if (seen.has(nextCursor)) throw new Error("The server repeated a session usage cursor.");
    seen.add(nextCursor);
  }
  return { rows: [...rows.values()], nextCursor };
}

export function SessionUsage({
  api,
  id,
  revision,
}: {
  api: UsageClient;
  id: string;
  revision: number;
}) {
  const [page, setPage] = useState<Page>();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string>();
  const lifecycle = useRef<UsageRead | null>(null);
  // Keep a revision burst in a single lifecycle for this session. Changing
  // sessions (or API clients) still invalidates every outstanding response.
  useEffect(() => {
    const abort = new AbortController();
    const read: UsageRead = {
      abort,
      pending: false,
      trailing: false,
      visiblePages: 1,
      refresh(preserveError = false) {
        if (abort.signal.aborted) return;
        if (read.pending) {
          read.trailing = true;
          return;
        }
        read.pending = true;
        setLoading(true);
        if (!preserveError) setError(undefined);
        void withReadDeadline(abort.signal, (signal) =>
          readWindow(api, id, read.visiblePages, signal),
        ).then(
          (result) => {
            if (!abort.signal.aborted) {
              setPage(result);
              setError(undefined);
            }
            read.settle();
          },
          (failure: unknown) => {
            if (!abort.signal.aborted) setError(message(failure));
            read.settle(failure instanceof UsageReadTimeout);
          },
        );
      },
      settle(timedOut = false) {
        if (abort.signal.aborted) return;
        read.pending = false;
        if (read.trailing) {
          read.trailing = false;
          read.refresh(timedOut);
        } else setLoading(false);
      },
    };
    lifecycle.current = read;
    setPage(undefined);
    return () => abort.abort();
  }, [api, id]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: refresh on initial read and every new window identity or revision
  useEffect(() => {
    lifecycle.current?.refresh();
  }, [api, id, revision]);

  async function more() {
    const read = lifecycle.current;
    if (read === null || read.abort.signal.aborted || read.pending || page?.nextCursor == null)
      return;
    const { signal } = read.abort;
    const cursor = page.nextCursor;
    let timedOut = false;
    read.pending = true;
    setLoading(true);
    setError(undefined);
    try {
      const next = await withReadDeadline(signal, (ticket) =>
        api.listSessionUsage(id, cursor, ticket),
      );
      if (!signal.aborted) {
        if (next.nextCursor === cursor)
          throw new Error("The server repeated a session usage cursor.");
        read.visiblePages++;
        const rows = new Map([...page.rows, ...next.rows].map((row) => [row.id, row]));
        setPage({ rows: [...rows.values()], nextCursor: next.nextCursor });
      }
    } catch (failure) {
      timedOut = failure instanceof UsageReadTimeout;
      if (!signal.aborted) setError(message(failure));
    } finally {
      read.settle(timedOut);
    }
  }
  const read = { data: page, loading, error, reload: () => lifecycle.current?.refresh(), more };
  const rows = read.data?.rows;
  const partial = read.data?.nextCursor != null;
  const totals = rows?.reduce(
    (total, row) => ({
      inputTokens: add(total.inputTokens, row.inputTokens),
      outputTokens: add(total.outputTokens, row.outputTokens),
      costUsd: add(total.costUsd, row.costUsd),
      errors: total.errors + Number(row.failed),
    }),
    { inputTokens: null, outputTokens: null, costUsd: null, errors: 0 } as {
      inputTokens: number | null;
      outputTokens: number | null;
      costUsd: number | null;
      errors: number;
    },
  );
  return (
    <section aria-label="Session model usage">
      <h4>Session model usage</h4>
      <BoardReadStatus read={read} label="session usage" />
      {totals !== undefined && (
        <p>
          {partial ? "Partial total (loaded calls only)" : "Session total"}: {rows?.length} calls,{" "}
          {totals.inputTokens ?? "—"} input tokens, {totals.outputTokens ?? "—"} output tokens,{" "}
          {cost(totals.costUsd)}, {totals.errors} errors.
        </p>
      )}
      {rows?.length === 0 && (
        <p>
          {partial
            ? "No session calls in the part scanned so far."
            : "No model calls for this session."}
        </p>
      )}
      {rows !== undefined && rows.length > 0 && (
        <ol>
          {rows.map((row) => (
            <li key={row.id}>
              <time dateTime={row.ts}>{row.ts}</time> {row.role} · {row.model}:{" "}
              {row.inputTokens ?? "—"} input, {row.outputTokens ?? "—"} output, {cost(row.costUsd)}
              {row.failed && row.error !== null ? ` · ${row.error.message}` : ""}
            </li>
          ))}
        </ol>
      )}
      <LoadMore read={read} label="session usage" />
    </section>
  );
}
