import { EventLogLine } from "@cow-harness/protocol";
import { apiUrl, type Connection, projectPath } from "./client";
import { createSseParser } from "./sse";

export type StreamStatus = "connecting" | "open" | "retrying" | "closed";

interface EventStreamOptions {
  connection: Connection;
  signal: AbortSignal;
  onEvent: (line: EventLogLine) => void;
  onStatus?: (status: StreamStatus, detail?: string) => void;
  since?: string;
  fetchImpl?: typeof fetch;
  retryDelaysMs?: number[];
}

const RETRY_DELAYS_MS = [1000, 2000, 4000, 8000, 16000, 30000];

export function openEventStream(options: EventStreamOptions): void {
  const { connection, signal, onEvent, onStatus, fetchImpl = globalThis.fetch } = options;
  const delays = options.retryDelaysMs?.length ? options.retryDelaysMs : RETRY_DELAYS_MS;
  let lastId = options.since;
  let attempt = 0;

  async function connect() {
    if (signal.aborted) return;
    let url: string;
    try {
      url = apiUrl(connection, `${projectPath(connection)}/events`);
    } catch {
      onStatus?.("closed", "Invalid API address.");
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
        if (status >= 400 && status < 500 && status !== 408 && status !== 429) {
          onStatus?.("closed", `Event stream unavailable (${status}).`);
          return;
        }
        if (!response.ok || response.body === null) throw new Error("No event stream");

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
          try {
            onEvent(parsed.data);
          } catch {
            retryDetail = "Could not apply event. Reconnecting from the last applied event.";
            throw new Error(retryDetail);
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
