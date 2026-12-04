import { MessageEnvelope } from "@cow-harness/protocol";
import { useEffect, useMemo, useRef, useState } from "react";
import { normalizeApiAddress } from "./api/address";
import { BoardClient } from "./api/board";
import { type BoardScope, boardScopes } from "./api/board-events";
import type { ApiClient, Connection } from "./api/client";
import { openEventStream, type StreamStatus } from "./api/events";
import { createRefreshQueue } from "./api/refresh";
import type { ThreadDetail, ThreadView as ThreadSummary } from "./api/types";
import { addTurn, type ModelUsage, recentTurnIds } from "./api/usage";
import { BoardView } from "./components/BoardView";
import { ConnectForm } from "./components/ConnectForm";
import { errorMessage } from "./components/MessageForm";
import { ModelsPanel } from "./components/models/ModelsPanel";
import { type ChatMessage, ProjectChat } from "./components/ProjectChat";
import { ThreadView } from "./components/ThreadView";

const CONNECTION_KEY = "cow.connection";

interface ConnectionState {
  connection: Connection | null;
  error?: string;
}

function storedConnection(): ConnectionState {
  try {
    const raw = sessionStorage.getItem(CONNECTION_KEY);
    if (raw === null) return { connection: null };
    const value = JSON.parse(raw) as Partial<Connection> | null;
    if (
      value &&
      typeof value.baseUrl === "string" &&
      typeof value.token === "string" &&
      typeof value.projectId === "string"
    ) {
      try {
        return {
          connection: {
            baseUrl: normalizeApiAddress(value.baseUrl),
            token: value.token,
            projectId: value.projectId,
          },
        };
      } catch (failure) {
        return {
          connection: null,
          error: failure instanceof Error ? failure.message : "Invalid API address.",
        };
      }
    }
  } catch {
    // Storage can be unavailable; the connection form still works.
  }
  return { connection: null };
}

export function App({ fetchImpl }: { fetchImpl?: typeof fetch }) {
  const [{ connection, error }, setConnection] = useState(storedConnection);

  function connect(value: Connection) {
    try {
      sessionStorage.setItem(CONNECTION_KEY, JSON.stringify(value));
    } catch {
      // Use the connection in memory when storage is unavailable.
    }
    setConnection({ connection: value });
  }

  function disconnect() {
    try {
      sessionStorage.removeItem(CONNECTION_KEY);
    } catch {
      // The in-memory connection is cleared even if storage is unavailable.
    }
    setConnection({ connection: null });
  }

  return connection ? (
    <Workspace connection={connection} fetchImpl={fetchImpl} onDisconnect={disconnect} />
  ) : (
    <ConnectForm onConnect={connect} initialError={error} />
  );
}

interface WorkspaceProps {
  connection: Connection;
  fetchImpl?: typeof fetch;
  onDisconnect: () => void;
}

function Workspace({ connection, fetchImpl, onDisconnect }: WorkspaceProps) {
  const api = useMemo(() => new BoardClient(connection, fetchImpl), [connection, fetchImpl]);
  const [status, setStatus] = useState<{ state: StreamStatus; detail?: string }>({
    state: "connecting",
  });
  const [threads, setThreads] = useState<ThreadSummary[]>([]);
  const [threadsError, setThreadsError] = useState("");
  const [selected, setSelected] = useState<string | null>(null);
  const [showModels, setShowModels] = useState(false);
  const [assignmentRevision, setAssignmentRevision] = useState(0);
  const [usage, setUsage] = useState<ReadonlyMap<string, ModelUsage>>(() => new Map());
  const [streamRevision, setStreamRevision] = useState(0);
  const [boardRevisions, setBoardRevisions] = useState<Partial<Record<BoardScope, number>>>({});
  const [threadRevisions, setThreadRevisions] = useState<Record<string, number>>({});
  const [chat, setChat] = useState<ChatMessage[]>([]);

  useEffect(() => {
    const controller = new AbortController();
    const seen = new Set<string>();
    const acceptTurn = recentTurnIds();
    const assignments = createRefreshQueue(async () => {
      if (!controller.signal.aborted) setAssignmentRevision((revision) => revision + 1);
    });
    let opened = false;
    let listVersion = 0;
    const list = createRefreshQueue(async () => {
      const version = ++listVersion;
      try {
        const next = await api.listThreads(undefined, controller.signal);
        if (!controller.signal.aborted && version === listVersion) {
          setThreads(next);
          setThreadsError("");
        }
      } catch (error) {
        if (!controller.signal.aborted && version === listVersion) {
          setThreadsError(errorMessage(error));
        }
      }
    });

    list.refresh();
    openEventStream({
      connection,
      signal: controller.signal,
      fetchImpl,
      onStatus: (state, detail) => {
        setStatus({ state, detail });
        if (state !== "open") return;
        if (opened) {
          list.refresh();
          assignments.refresh();
          setStreamRevision((revision) => revision + 1);
        }
        opened = true;
      },
      onEvent: (line) => {
        const scopes = line.project === connection.projectId ? boardScopes(line) : [];
        if (scopes.length > 0) {
          setBoardRevisions((previous) => {
            const revised = { ...previous };
            for (const scope of scopes) revised[scope] = (revised[scope] ?? 0) + 1;
            return revised;
          });
        }
        if (line.type === "model.assignment") assignments.schedule();
        if (line.type === "model.turn" && acceptTurn(line.id)) {
          setUsage((previous) => addTurn(previous, line.payload));
        }
        if (
          line.type.startsWith("message.thread.") ||
          line.type.startsWith("message.decision.") ||
          line.type === "message.checklist.update" ||
          line.type.startsWith("thread.")
        )
          list.schedule();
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
      list.dispose();
      assignments.dispose();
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
          <button
            type="button"
            aria-pressed={!showModels && selected === null}
            onClick={() => {
              setShowModels(false);
              setSelected(null);
            }}
          >
            Project chat
          </button>
          <button
            type="button"
            aria-pressed={!showModels && selected === "board"}
            onClick={() => {
              setShowModels(false);
              setSelected("board");
            }}
          >
            Board
          </button>
          <button type="button" aria-pressed={showModels} onClick={() => setShowModels(true)}>
            Models
          </button>
          <h2>Threads</h2>
          {threadsError && <p role="alert">{threadsError}</p>}
          <ul>
            {threads.map((thread) => (
              <li key={thread.id}>
                <button
                  type="button"
                  aria-pressed={!showModels && selected === thread.id}
                  onClick={() => {
                    setShowModels(false);
                    setSelected(thread.id);
                  }}
                >
                  {thread.title} ({thread.status})
                </button>
              </li>
            ))}
          </ul>
        </nav>
        <main>
          {showModels ? (
            <ModelsPanel api={api} revision={assignmentRevision} usage={usage} />
          ) : selected === null ? (
            <ProjectChat api={api} messages={chat} />
          ) : selected === "board" ? (
            <BoardView
              api={api}
              revisionFor={(scope) => (boardRevisions[scope] ?? 0) + streamRevision}
            />
          ) : (
            <ThreadPanel
              key={selected}
              api={api}
              id={selected}
              revision={threadRevisions[selected] ?? 0}
              streamRevision={streamRevision}
            />
          )}
        </main>
      </div>
    </>
  );
}

function ThreadPanel({
  api,
  id,
  revision,
  streamRevision,
}: {
  api: ApiClient;
  id: string;
  revision: number;
  streamRevision: number;
}) {
  const [detail, setDetail] = useState<ThreadDetail | null>(null);
  const [error, setError] = useState("");
  const latest = useRef(0);
  const queue = useRef<ReturnType<typeof createRefreshQueue> | null>(null);
  const previousRevision = useRef(revision);
  const previousStreamRevision = useRef(streamRevision);

  useEffect(() => {
    const controller = new AbortController();
    const current = createRefreshQueue(async () => {
      const version = ++latest.current;
      try {
        const next = await api.getThread(id, controller.signal);
        if (!controller.signal.aborted && version === latest.current) {
          setDetail(next);
          setError("");
        }
      } catch (failure) {
        if (!controller.signal.aborted && version === latest.current)
          setError(errorMessage(failure));
      }
    });
    queue.current = current;
    current.refresh();
    return () => {
      controller.abort();
      latest.current += 1;
      current.dispose();
      queue.current = null;
    };
  }, [api, id]);

  useEffect(() => {
    if (previousRevision.current === revision) return;
    previousRevision.current = revision;
    queue.current?.schedule();
  }, [revision]);

  useEffect(() => {
    if (previousStreamRevision.current === streamRevision) return;
    previousStreamRevision.current = streamRevision;
    queue.current?.refresh();
  }, [streamRevision]);

  return (
    <>
      {error && (
        <>
          <p role="alert">{error}</p>
          {detail !== null && (
            <p>Thread data may be out of date. Refresh before answering a decision.</p>
          )}
          <button type="button" onClick={() => queue.current?.refresh()}>
            Refresh thread
          </button>
        </>
      )}
      {detail ? (
        <ThreadView
          api={api}
          detail={detail}
          stale={error !== ""}
          revision={revision + streamRevision}
          reload={() => queue.current?.refresh()}
        />
      ) : (
        !error && <p>Loading thread…</p>
      )}
    </>
  );
}
