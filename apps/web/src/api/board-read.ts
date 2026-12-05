import { useCallback, useEffect, useRef, useState } from "react";
import type { BoardPage, Cursor } from "./board";
import { ApiError } from "./client";
import { createRefreshQueue } from "./refresh";

type Loader<Data> = (signal: AbortSignal) => Promise<Data>;
type PageLoader<Row, C extends Cursor> = (
  cursor: C | undefined,
  signal: AbortSignal,
) => Promise<BoardPage<Row, C>>;

interface ReadState<Data> {
  data?: Data;
  error?: string;
  loading: boolean;
}

export function useBoardRead<Data>(load: Loader<Data>, revision: number) {
  const [state, setState] = useState<ReadState<Data>>({ loading: true });
  const queue = useRef<ReturnType<typeof createRefreshQueue> | null>(null);
  const previous = useRef(revision);

  useEffect(() => {
    const controller = new AbortController();
    const current = createRefreshQueue(async () => {
      setState((prev) => ({ ...prev, loading: true }));
      try {
        const data = await load(controller.signal);
        if (!controller.signal.aborted) setState({ data, loading: false });
      } catch (error) {
        if (!controller.signal.aborted) {
          const message =
            error instanceof ApiError ? error.message : "The request could not be completed.";
          setState((prev) => ({ ...prev, error: message, loading: false }));
        }
      }
    });
    queue.current = current;
    current.refresh();
    return () => {
      current.dispose();
      controller.abort();
    };
  }, [load]);

  useEffect(() => {
    if (previous.current === revision) return;
    previous.current = revision;
    queue.current?.schedule();
  }, [revision]);

  return { ...state, reload: () => queue.current?.refresh() };
}

interface PagingOptions {
  all?: boolean;
  seek?: string;
  restartOnInvalidCursor?: boolean;
}

async function readPages<Row extends { id: string }, C extends Cursor>(
  load: PageLoader<Row, C>,
  signal: AbortSignal,
  minimum: number,
  seek: string | undefined,
  restartOnInvalidCursor: boolean,
) {
  // Inbox cursors can expire across server changes. Discard the partial
  // traversal and retry the requested window just once with fresh cursors.
  restart: for (;;) {
    const rows = new Map<string, Row>();
    const cursors = new Set<C>();
    let cursor: C | null = null;
    let pages = 0;
    do {
      let result: BoardPage<Row, C>;
      try {
        result = await load(cursor ?? undefined, signal);
      } catch (error) {
        signal.throwIfAborted();
        if (
          restartOnInvalidCursor &&
          cursor !== null &&
          error instanceof ApiError &&
          error.status === 400
        ) {
          restartOnInvalidCursor = false;
          continue restart;
        }
        throw error;
      }
      signal.throwIfAborted();
      pages++;
      for (const row of result.rows) rows.set(row.id, row);
      cursor = result.nextCursor;
      if (cursor === null) break;
      if (cursors.has(cursor)) throw new Error("The server repeated a page cursor.");
      cursors.add(cursor);
    } while (pages < minimum || (seek !== undefined && !rows.has(seek)));
    return { rows: [...rows.values()], nextCursor: cursor, pages };
  }
}

/** A refresh reloads as many pages as are visible, using fresh cursor values. */
export function useBoardPages<Row extends { id: string }, C extends Cursor>(
  loadPage: PageLoader<Row, C>,
  revision: number,
  { all = false, seek, restartOnInvalidCursor = false }: PagingOptions = {},
) {
  const minimum = useRef(1);
  const load = useCallback(
    async (signal: AbortSignal) => {
      const page = await readPages(
        loadPage,
        signal,
        all ? Infinity : minimum.current,
        seek,
        restartOnInvalidCursor,
      );
      signal.throwIfAborted();
      // Seeking a comment can also expand the visible window before the user presses Load more.
      minimum.current = Math.max(minimum.current, page.pages);
      return page;
    },
    [all, loadPage, seek, restartOnInvalidCursor],
  );
  const read = useBoardRead(load, revision);
  return {
    ...read,
    more() {
      if (read.loading || !read.data || read.data.nextCursor === null) return;
      minimum.current = Math.max(minimum.current, read.data.pages + 1);
      read.reload();
    },
  };
}
