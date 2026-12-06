import { EventLogLine } from "@cow-harness/protocol";
import { apiUrl, type Connection, projectPath } from "./client";
import { createSseParser } from "./sse";

export type StreamStatus = "connecting" | "open" | "retrying" | "closed";

interface EventStreamOptions {
  connection: Connection;
  signal: AbortSignal;
  onEvent: (line: EventLogLine) => void;
  /** Rebuild stream-derived totals when the lost cursor requires reading from the beginning. */
  onReplayStart?: () => void;
  /** Feed the rebuild across lost-cursor recovery and its later resumptions. */
  onReplayDuplicate?: (line: EventLogLine) => void;
  onStatus?: (status: StreamStatus, detail?: string) => void;
  /** A manually retryable terminal status; the action keeps the resume cursor and applied IDs. */
  onRecoverableClose?: (reconnect: () => void) => void;
  since?: string;
  fetchImpl?: typeof fetch;
  retryDelaysMs?: number[];
}

const MAX_APPLIED_IDS = 5_000;
const RETRY_DELAYS_MS = [1000, 2000, 4000, 8000, 16000, 30000];

export function openEventStream(options: EventStreamOptions): void {
  const { connection, signal, onEvent, onStatus, fetchImpl = globalThis.fetch } = options;
  const delays = options.retryDelaysMs?.length ? options.retryDelaysMs : RETRY_DELAYS_MS;
  let lastId = options.since;
  let attempt = 0;
  let didResetCursor = false;
  let attemptedCursorReset = false;
  let openingWithoutCursor = false;
  // Remember the most recent successful applications across reconnects. Older IDs
  // may be applied again if a cursor-free replay reaches beyond this window.
  const appliedIds = new Set<string>();

  function close(detail: string, recoverable: boolean) {
    onStatus?.("closed", detail);
    if (!recoverable) return;
    let consumed = false;
    options.onRecoverableClose?.(() => {
      if (consumed || signal.aborted) return;
      consumed = true;
      attempt = 0;
      // A new user-initiated attempt may recover a newly invalid cursor. If a
      // cursor-free opening already failed, continue that recovery instead.
      attemptedCursorReset = openingWithoutCursor;
      void connect();
    });
  }

  async function connect() {
    if (signal.aborted) return;
    let url: string;
    try {
      url = apiUrl(connection, `${projectPath(connection)}/events`);
    } catch {
      close("Invalid API address.", false);
      return;
    }
    onStatus?.("connecting");
    while (!signal.aborted) {
      let retryDetail: string | undefined;
      try {
        const headers = new Headers({
          Authorization: `Bearer ${connection.token}`,
          Accept: "text/event-stream",
        });
        if (lastId !== undefined) headers.set("Last-Event-ID", lastId);
        const response = await fetchImpl(url, {
          headers,
          signal,
        });
        if (signal.aborted) return;
        const status = response.status;
        if (status === 400 && headers.has("Last-Event-ID") && !attemptedCursorReset) {
          const body = (await response.json().catch(() => null)) as {
            error?: { code?: string };
          } | null;
          if (signal.aborted) return;
          // This route uses invalid_input only when the supplied resume point is not usable.
          if (body?.error?.code === "invalid_input") {
            attemptedCursorReset = true;
            didResetCursor = true;
            openingWithoutCursor = true;
            lastId = undefined;
            onStatus?.("retrying");
            continue;
          }
        }
        const canReconnect = status !== 401 && status !== 403 && status !== 404;
        if (openingWithoutCursor && (!response.ok || response.body === null)) {
          close(`Event stream unavailable (${status}).`, canReconnect);
          return;
        }
        if (status >= 400 && status < 500 && status !== 408 && status !== 429) {
          close(`Event stream unavailable (${status}).`, canReconnect);
          return;
        }
        if (!response.ok || response.body === null) throw new Error("No event stream");

        // Keep a snapshot of at most MAX_APPLIED_IDS for this cursor-free
        // response only. Growing the bounded live window must not make a
        // previously known ID look new later in the same oldest-first replay.
        const recovering = didResetCursor && !headers.has("Last-Event-ID");
        const preRecoveryIds = recovering ? new Set(appliedIds) : undefined;
        openingWithoutCursor = false;
        if (recovering) options.onReplayStart?.();
        // Reuse the regular reopen notification so the workspace refreshes once.
        onStatus?.("open");
        const decoder = new TextDecoder();
        const parser = createSseParser(({ id, data }) => {
          if (signal.aborted) return;
          let value: unknown;
          try {
            value = JSON.parse(data);
          } catch {
            value = undefined;
          }
          const parsed = EventLogLine.safeParse(value);
          if (!parsed.success || (id !== undefined && id !== parsed.data.id)) {
            retryDetail = "Invalid event. Reconnecting from the last applied event.";
            throw new Error(retryDetail);
          }
          const alreadyApplied =
            appliedIds.has(parsed.data.id) || preRecoveryIds?.has(parsed.data.id) === true;
          // A cursor-based reconnect can resume a partial rebuild, so a frame
          // known to the original stream may still be new to the rebuild.
          if (alreadyApplied && !didResetCursor) return;
          try {
            if (alreadyApplied) options.onReplayDuplicate?.(parsed.data);
            else onEvent(parsed.data);
          } catch {
            retryDetail = "Could not apply event. Reconnecting from the last applied event.";
            throw new Error(retryDetail);
          }
          if (!alreadyApplied) {
            if (appliedIds.size === MAX_APPLIED_IDS) {
              const oldest = appliedIds.values().next();
              if (!oldest.done) appliedIds.delete(oldest.value);
            }
            appliedIds.add(parsed.data.id);
          }
          lastId = parsed.data.id;
          attempt = 0;
        });
        const reader = response.body.getReader();
        const cancel = () => void reader.cancel().catch(() => undefined);
        signal.addEventListener("abort", cancel, { once: true });
        try {
          while (!signal.aborted) {
            const { done, value } = await reader.read();
            if (done) {
              parser.push(decoder.decode());
              break;
            }
            parser.push(decoder.decode(value, { stream: true }));
          }
        } finally {
          signal.removeEventListener("abort", cancel);
          if (retryDetail !== undefined) cancel();
          reader.releaseLock();
        }
      } catch {
        // Retry network errors, rejected events and unexpected end of the response alike.
      }
      if (signal.aborted) return;
      if (openingWithoutCursor) {
        close("Event stream unavailable.", true);
        return;
      }
      if (retryDetail === undefined) onStatus?.("retrying");
      else onStatus?.("retrying", retryDetail);
      const delay = delays[Math.min(attempt++, delays.length - 1)] ?? RETRY_DELAYS_MS[0];
      await abortableDelay(delay ?? 1000, signal);
    }
  }

  void connect();
}

function abortableDelay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    signal.addEventListener("abort", finish, { once: true });
  });
}
