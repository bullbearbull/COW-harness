import { MessageEnvelope } from "@cow-harness/protocol";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ApiClient, type Connection } from "./api/client";
import { openEventStream, type StreamStatus } from "./api/events";
import type { ThreadDetail, ThreadView as ThreadSummary } from "./api/types";
import { ConnectForm } from "./components/ConnectForm";
import { errorMessage } from "./components/MessageForm";
import { type ChatMessage, ProjectChat } from "./components/ProjectChat";
import { ThreadView } from "./components/ThreadView";

const CONNECTION_KEY = "cow.connection";

function storedConnection(): Connection | null {
  try {
    const raw = sessionStorage.getItem(CONNECTION_KEY);
    if (raw === null) return null;
    const value = JSON.parse(raw) as Partial<Connection> | null;
    if (
      value &&
      typeof value.baseUrl === "string" &&
      typeof value.token === "string" &&
      typeof value.projectId === "string"
    ) {
      return { baseUrl: value.baseUrl, token: value.token, projectId: value.projectId };
    }
  } catch {
    // Storage can be unavailable; the connection form still works.
  }
  return null;
}

export function App({ fetchImpl }: { fetchImpl?: typeof fetch }) {
  const [connection, setConnection] = useState(storedConnection);

  function connect(value: Connection) {
    try {
      sessionStorage.setItem(CONNECTION_KEY, JSON.stringify(value));
    } catch {
      // Use the connection in memory when storage is unavailable.
    }
    setConnection(value);
  }

  function disconnect() {
    try {
      sessionStorage.removeItem(CONNECTION_KEY);
    } catch {
      // The in-memory connection is cleared even if storage is unavailable.
    }
    setConnection(null);
  }

  return connection ? (
    <Workspace connection={connection} fetchImpl={fetchImpl} onDisconnect={disconnect} />
  ) : (
    <ConnectForm onConnect={connect} />
  );
}

interface WorkspaceProps {
  connection: Connection;
  fetchImpl?: typeof fetch;
  onDisconnect: () => void;
}

function Workspace({ connection, fetchImpl, onDisconnect }: WorkspaceProps) {
  const api = useMemo(() => new ApiClient(connection, fetchImpl), [connection, fetchImpl]);
  const [status, setStatus] = useState<{ state: StreamStatus; detail?: string }>({
    state: "connecting",
  });
  const [threads, setThreads] = useState<ThreadSummary[]>([]);
  const [threadsError, setThreadsError] = useState("");
  const [selected, setSelected] = useState<string | null>(null);
  const [threadRevisions, setThreadRevisions] = useState<Record<string, number>>({});
  const [chat, setChat] = useState<ChatMessage[]>([]);

  useEffect(() => {
    const controller = new AbortController();
    const seen = new Set<string>();
    let listTimer: ReturnType<typeof setTimeout> | undefined;
    let listVersion = 0;

    const loadThreads = async () => {
      const version = ++listVersion;
      try {
        const list = await api.listThreads();
        if (!controller.signal.aborted && version === listVersion) {
          setThreads(list);
          setThreadsError("");
        }
      } catch (error) {
        if (!controller.signal.aborted && version === listVersion) {
          setThreadsError(errorMessage(error));
        }
      }
    };

    const scheduleThreads = () => {
      if (listTimer !== undefined) return;
      listTimer = setTimeout(() => {
        listTimer = undefined;
        void loadThreads();
      }, 300);
    };

    void loadThreads();
    openEventStream({
      connection,
      signal: controller.signal,
      fetchImpl,
      onStatus: (state, detail) => setStatus({ state, detail }),
      onEvent: (line) => {
        if (line.thread !== null || line.type === "message.thread.open") scheduleThreads();
        const thread = line.thread;
        if (thread !== null) {
          setThreadRevisions((previous) => ({
            ...previous,
            [thread]: (previous[thread] ?? 0) + 1,
          }));
        }
        if (line.type === "message.chat.message" && line.thread === null) {
          const parsed = MessageEnvelope.safeParse(line.payload);
          if (parsed.success && parsed.data.kind === "chat.message" && !seen.has(parsed.data.id)) {
            const message = parsed.data;
            seen.add(message.id);
            setChat((previous) => [...previous, message]);
          }
        }
      },
    });
    return () => {
      controller.abort();
      if (listTimer !== undefined) clearTimeout(listTimer);
    };
  }, [api, connection, fetchImpl]);

  return (
    <>
      <header>
        <h1>COW Harness</h1>
        <p role="status">
          Event stream: {status.state}
          {status.detail ? ` (${status.detail})` : null}
        </p>
        <button type="button" onClick={onDisconnect}>
          Disconnect
        </button>
      </header>
      <div className="workspace">
        <nav aria-label="Threads">
          <button type="button" aria-pressed={selected === null} onClick={() => setSelected(null)}>
            Project chat
          </button>
          <h2>Threads</h2>
          {threadsError && <p role="alert">{threadsError}</p>}
          <ul>
            {threads.map((thread) => (
              <li key={thread.id}>
                <button
                  type="button"
                  aria-pressed={selected === thread.id}
                  onClick={() => setSelected(thread.id)}
                >
                  {thread.title} ({thread.status})
                </button>
              </li>
            ))}
          </ul>
        </nav>
        <main>
          {selected === null ? (
            <ProjectChat api={api} messages={chat} />
          ) : (
            <ThreadPanel
              key={selected}
              api={api}
              id={selected}
              revision={threadRevisions[selected] ?? 0}
            />
          )}
        </main>
      </div>
    </>
  );
}

function ThreadPanel({ api, id, revision }: { api: ApiClient; id: string; revision: number }) {
  const [detail, setDetail] = useState<ThreadDetail | null>(null);
  const [error, setError] = useState("");
  const latest = useRef(0);
  const initialRevision = useRef(revision);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const reload = useCallback(async () => {
    const version = ++latest.current;
    try {
      const next = await api.getThread(id);
      if (version === latest.current) {
        setDetail(next);
        setError("");
      }
    } catch (failure) {
      if (version === latest.current) setError(errorMessage(failure));
    }
  }, [api, id]);

  useEffect(() => {
    void reload();
    return () => {
      latest.current += 1;
      if (timer.current !== undefined) clearTimeout(timer.current);
    };
  }, [reload]);

  useEffect(() => {
    if (initialRevision.current === revision || timer.current !== undefined) return;
    timer.current = setTimeout(() => {
      timer.current = undefined;
      void reload();
    }, 300);
  }, [reload, revision]);

  return (
    <>
      {error && <p role="alert">{error}</p>}
      {detail ? (
        <ThreadView api={api} detail={detail} reload={reload} />
      ) : (
        !error && <p>Loading thread…</p>
      )}
    </>
  );
}
