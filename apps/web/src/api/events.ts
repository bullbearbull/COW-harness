import { EventId, EventLogLine } from "@cow-harness/protocol";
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
    onStatus?.("connecting");
    while (!signal.aborted) {
      try {
        const headers = new Headers({
          Authorization: `Bearer ${connection.token}`,
          Accept: "text/event-stream",
        });
        if (lastId !== undefined) headers.set("Last-Event-ID", lastId);
        const response = await fetchImpl(apiUrl(connection, `${projectPath(connection)}/events`), {
          headers,
          signal,
        });
        if (signal.aborted) return;
        if (response.status === 401 || response.status === 403 || response.status === 404) {
          onStatus?.("closed", `Event stream unavailable (${response.status}).`);
          return;
        }
        if (!response.ok || response.body === null) throw new Error("No event stream");

        attempt = 0;
        onStatus?.("open");
        const decoder = new TextDecoder();
        const parser = createSseParser(({ id, data }) => {
          if (signal.aborted) return;
          if (id !== undefined) lastId = id;
          let value: unknown;
          try {
            value = JSON.parse(data);
          } catch {
            value = undefined;
          }
          const line = parseEventLine(value);
          if (line !== undefined) {
            if (id === undefined) lastId = line.id;
            onEvent(line);
          } else {
            console.warn(EventId.safeParse(id).success ? id : undefined);
          }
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
          reader.releaseLock();
        }
      } catch {
        // Retry network errors and unexpected end of the response alike.
      }
      if (signal.aborted) return;
      onStatus?.("retrying");
      const delay = delays[Math.min(attempt++, delays.length - 1)] ?? RETRY_DELAYS_MS[0];
      await abortableDelay(delay ?? 1000, signal);
    }
  }

  void connect();
}

function parseEventLine(value: unknown): EventLogLine | undefined {
  const parsed = EventLogLine.safeParse(value);
  if (parsed.success) return parsed.data;

  // The server can send assignment notifications before the web build's protocol includes them.
  // Validate the same opaque event envelope, keeping the original type for the subscriber.
  if (
    typeof value === "object" &&
    value !== null &&
    "type" in value &&
    value.type === "model.assignment"
  ) {
    const compatible = EventLogLine.safeParse({ ...value, type: "model.turn" });
    if (compatible.success) return { ...compatible.data, type: "model.assignment" };
  }
  return undefined;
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
