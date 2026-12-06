import { type EventLogLine, MessageEnvelope } from "@cow-harness/protocol";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { BoardClient } from "./api/board";
import { type BoardScope, boardScopes } from "./api/board-events";
import { type ApiClient, ApiError, type Connection } from "./api/client";
import {
  clearStoredConnection,
  persistConnection,
  restoreConnection,
  type TokenStorageMode,
  writeStorageMode,
} from "./api/connection-storage";
import { DocumentsClient } from "./api/documents";
import { openEventStream, type StreamStatus } from "./api/events";
import { createRefreshQueue } from "./api/refresh";
import type { SetupStatus } from "./api/setup";
import type { ThreadDetail, ThreadView as ThreadSummary } from "./api/types";
import { addTurn, type ModelUsage, recentTurnIds } from "./api/usage";
import { BoardView, useBoardViewState } from "./components/BoardView";
import { ConnectForm } from "./components/ConnectForm";
import { DocumentsView } from "./components/DocumentsView";
import { MemoryView } from "./components/MemoryView";
import { createMessageSubmissionStore, errorMessage } from "./components/MessageForm";
import { ModelsPanel } from "./components/models/ModelsPanel";
import { type ChatMessage, ProjectChat } from "./components/ProjectChat";
import {
  RepositoryDeferredNotice,
  RepositoryProtectionNotice,
  SetupGate,
} from "./components/Setup";
import { ThreadView } from "./components/ThreadView";

const MODEL_SETTINGS_FRAGMENT = "#model-settings";

export function App({ fetchImpl }: { fetchImpl?: typeof fetch }) {
  const [{ connection, error, mode, memoryNotice }, setConnection] = useState(restoreConnection);
  const currentMode = useRef(mode);
  const [connectionEpoch, setConnectionEpoch] = useState(0);

  function selectMode(next: TokenStorageMode) {
    currentMode.current = next;
    writeStorageMode(next);
    setConnection((previous) => ({ ...previous, mode: next, memoryNotice: false }));
  }

  function connect(value: Connection) {
    const chosen = currentMode.current;
    persistConnection(value, chosen);
    setConnectionEpoch((epoch) => epoch + 1);
    setConnection({ connection: value, mode: chosen });
  }

  function disconnect() {
    clearStoredConnection();
    setConnection({ connection: null, mode: currentMode.current });
  }

  return connection ? (
    <ConnectedWorkspace
      key={connectionEpoch}
      connection={connection}
      fetchImpl={fetchImpl}
      onDisconnect={disconnect}
    />
  ) : (
    <ConnectForm
      onConnect={connect}
      initialError={error}
      fetchImpl={fetchImpl}
      storageMode={mode}
      onStorageMode={selectMode}
      memoryNotice={memoryNotice}
    />
  );
}

interface WorkspaceProps {
  connection: Connection;
  fetchImpl?: typeof fetch;
  onDisconnect: () => void;
}

function ConnectedWorkspace(props: WorkspaceProps) {
  const { connection, fetchImpl, onDisconnect } = props;
  const api = useMemo(() => new BoardClient(connection, fetchImpl), [connection, fetchImpl]);
  return (
    <SetupGate api={api} onDisconnect={onDisconnect}>
      {(setup) => <Workspace {...props} api={api} initialSetup={setup} />}
    </SetupGate>
  );
}

function readChatReady(setup: SetupStatus | null) {
  const assignments = setup?.steps.assignments === true;
  return setup?.chatReady ?? { coordinator: assignments, orchestrator: assignments };
}

function Workspace({
  connection,
  fetchImpl,
  onDisconnect,
  api,
  initialSetup,
}: WorkspaceProps & {
  api: BoardClient;
  initialSetup: SetupStatus | null;
}) {
  const [status, setStatus] = useState<{
    state: StreamStatus;
    detail?: string;
    reconnect?: () => void;
  }>({
    state: "connecting",
  });
  const documentsApi = useMemo(
    () => new DocumentsClient(connection, fetchImpl),
    [connection, fetchImpl],
  );
  const [threads, setThreads] = useState<ThreadSummary[]>([]);
  const [threadsError, setThreadsError] = useState("");
  const [hiddenThreads, setHiddenThreads] = useState(false);
  const hiddenFilter = useRef(false);
  const refreshThreads = useRef<(() => void) | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const boardView = useBoardViewState(api);
  const [showModels, setShowModels] = useState(
    () => window.location.hash === MODEL_SETTINGS_FRAGMENT,
  );
  const [assignmentRevision, setAssignmentRevision] = useState(0);
  const [setup, setSetup] = useState(initialSetup);
  const [setupRevision, setSetupRevision] = useState(0);
  useEffect(() => {
    setSetup(initialSetup);
  }, [initialSetup]);
  const chatReady = readChatReady(setup);
  const [usage, setUsage] = useState<ReadonlyMap<string, ModelUsage>>(() => new Map());
  const [usagePartial, setUsagePartial] = useState(false);
  const [streamRevision, setStreamRevision] = useState(0);
  const [memoryRevision, setMemoryRevision] = useState(0);
  const [boardRevisions, setBoardRevisions] = useState<Partial<Record<BoardScope, number>>>({});
  const [threadRevisions, setThreadRevisions] = useState<Record<string, number>>({});
  const [chat, setChat] = useState<ChatMessage[]>([]);

  useEffect(() => {
    const controller = new AbortController();
    const seen = new Set<string>();
    let acceptTurn = recentTurnIds();
    let replayStarted = false;
    function countTurn(line: EventLogLine) {
      if (line.type === "model.turn" && acceptTurn(line.id)) {
        setUsage((previous) => addTurn(previous, line.payload));
      }
    }
    const assignments = createRefreshQueue(async () => {
      if (!controller.signal.aborted) setAssignmentRevision((revision) => revision + 1);
    });
    let opened = false;
    let listVersion = 0;
    const list = createRefreshQueue(async () => {
      const version = ++listVersion;
      const hidden = hiddenFilter.current;
      try {
        const next = await api.listThreads(hidden ? "hidden" : undefined, controller.signal);
        if (
          !controller.signal.aborted &&
          version === listVersion &&
          hiddenFilter.current === hidden
        ) {
          setThreads(next);
          setThreadsError("");
        }
      } catch (error) {
        if (
          !controller.signal.aborted &&
          version === listVersion &&
          hiddenFilter.current === hidden
        ) {
          setThreadsError(errorMessage(error));
        }
      }
    });

    refreshThreads.current = list.refresh;
    list.refresh();
    openEventStream({
      connection,
      signal: controller.signal,
      fetchImpl,
      onStatus: (state, detail) => {
        setStatus({ state, detail });
        // Reopening transport does not prove the usage replay has finished.
        // The stream has no end-of-backlog marker; a full reload starts a new count.
        if (state === "closed" && replayStarted) setUsagePartial(true);
        if (state !== "open") return;
        if (opened) {
          list.refresh();
          assignments.refresh();
          setStreamRevision((revision) => revision + 1);
        }
        opened = true;
      },
      onRecoverableClose: (reconnect) => setStatus((closed) => ({ ...closed, reconnect })),
      onReplayStart: () => {
        replayStarted = true;
        acceptTurn = recentTurnIds();
        setUsage(new Map());
      },
      onReplayDuplicate: countTurn,
      onEvent: (line) => {
        const scopes = line.project === connection.projectId ? boardScopes(line) : [];
        if (scopes.length > 0) {
          setBoardRevisions((previous) => {
            const revised = { ...previous };
            for (const scope of scopes) revised[scope] = (revised[scope] ?? 0) + 1;
            return revised;
          });
        }
        if (line.project === connection.projectId && line.type === "memory.updated")
          setMemoryRevision((revision) => revision + 1);
        if (line.type === "model.assignment") assignments.schedule();
        countTurn(line);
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
      refreshThreads.current = null;
      list.dispose();
      assignments.dispose();
    };
  }, [api, connection, fetchImpl]);

  useEffect(() => {
    const handleFragment = () => setShowModels(window.location.hash === MODEL_SETTINGS_FRAGMENT);
    window.addEventListener("hashchange", handleFragment);
    return () => window.removeEventListener("hashchange", handleFragment);
  }, []);

  function selectWorkspaceView(view: string | null) {
    setShowModels(false);
    setSelected(view);
    if (window.location.hash === MODEL_SETTINGS_FRAGMENT) {
      const { pathname, search } = window.location;
      window.history.replaceState(window.history.state, "", pathname + search);
    }
  }

  useEffect(() => {
    if (assignmentRevision === 0 && setupRevision === 0) return;
    const controller = new AbortController();
    void api
      .setupStatus(controller.signal)
      .then((status) => {
        if (!controller.signal.aborted) setSetup(status);
      })
      .catch(() => {
        // A refresh failure does not close the workspace or erase the last known status.
      });
    return () => controller.abort();
  }, [api, assignmentRevision, setupRevision]);

  return (
    <>
      <header>
        <h1>COW Harness</h1>
        <p role="status">
          Event stream: {status.state}
          {status.detail ? ` (${status.detail})` : null}
        </p>
        {status.state === "closed" && status.reconnect && (
          <button type="button" onClick={status.reconnect}>
            다시 연결
          </button>
        )}
        <button type="button" onClick={onDisconnect}>
          Disconnect
        </button>
      </header>
      {setup?.repositoryDeferred && <RepositoryDeferredNotice />}
      <RepositoryProtectionNotice api={api} setup={setup} />
      {(!chatReady.coordinator || !chatReady.orchestrator) && (
        <p role="note" lang="ko">
          모델이 준비되지 않은 채팅은 사용할 수 없습니다.{" "}
          <a href={MODEL_SETTINGS_FRAGMENT}>모델 배정 확인</a>{" "}
          <button type="button" onClick={() => setSetupRevision((revision) => revision + 1)}>
            모델 상태 다시 확인
          </button>
        </p>
      )}
      {setup?.exploreRoleConfigured && setup.exploreAssignmentReady === false && (
        <p role="note" lang="ko">
          explore 모델 지정 필요. <a href={MODEL_SETTINGS_FRAGMENT}>모델 배정 확인</a>
        </p>
      )}
      {setup?.workerAssignmentReady === false &&
        (setup.exploreRoleConfigured === undefined || setup.workerRoleConfigured) && (
          <p role="note" lang="ko">
            사용 가능한 Worker 모델이 배정되지 않았습니다.{" "}
            <a href={MODEL_SETTINGS_FRAGMENT}>Models 설정으로 이동</a>
          </p>
        )}
      <div className="workspace">
        <nav aria-label="Threads">
          <button
            type="button"
            aria-pressed={!showModels && selected === null}
            onClick={() => selectWorkspaceView(null)}
          >
            Project chat
          </button>
          <button
            type="button"
            aria-pressed={!showModels && selected === "board"}
            onClick={() => selectWorkspaceView("board")}
          >
            Board
          </button>
          <button
            type="button"
            aria-pressed={!showModels && selected === "documents"}
            onClick={() => selectWorkspaceView("documents")}
          >
            Documents
          </button>
          <button
            type="button"
            aria-pressed={!showModels && selected === "memory"}
            onClick={() => selectWorkspaceView("memory")}
          >
            Memory
          </button>
          <button type="button" aria-pressed={showModels} onClick={() => setShowModels(true)}>
            Models
          </button>
          <h2>Threads</h2>
          <label>
            <input
              type="checkbox"
              checked={hiddenThreads}
              onChange={(event) => {
                setThreads([]);
                setThreadsError("");
                hiddenFilter.current = event.currentTarget.checked;
                setHiddenThreads(hiddenFilter.current);
                refreshThreads.current?.();
              }}
            />
            Show hidden threads only
          </label>
          {threadsError && <p role="alert">{threadsError}</p>}
          <ul>
            {threads.map((thread) => (
              <li key={thread.id}>
                <button
                  type="button"
                  aria-pressed={!showModels && selected === thread.id}
                  onClick={() => selectWorkspaceView(thread.id)}
                >
                  {thread.title} ({thread.status})
                </button>
              </li>
            ))}
          </ul>
        </nav>
        <main id="model-settings">
          {showModels ? (
            <ModelsPanel
              api={api}
              revision={assignmentRevision}
              usage={usage}
              usagePartial={usagePartial}
            />
          ) : selected === null ? (
            <ProjectChat api={api} messages={chat} chatDisabled={!chatReady.coordinator} />
          ) : selected === "board" ? (
            <BoardView
              api={api}
              viewState={boardView}
              setupReady={setup?.nextStep === null}
              onThread={selectWorkspaceView}
              revisionFor={(scope) => (boardRevisions[scope] ?? 0) + streamRevision}
            />
          ) : selected === "documents" ? (
            <DocumentsView key={connection.projectId} api={documentsApi} />
          ) : selected === "memory" ? (
            <MemoryView api={api} revision={memoryRevision + streamRevision} />
          ) : (
            <ThreadPanel
              key={selected}
              api={api}
              id={selected}
              revision={threadRevisions[selected] ?? 0}
              streamRevision={streamRevision}
              chatDisabled={!chatReady.orchestrator}
            />
          )}
        </main>
      </div>
    </>
  );
}

// Allow only one extra rolling head beyond the last explicit history load.
const THREAD_HEAD_SIZE = 100;

type ThreadTimeline = {
  detail: ThreadDetail;
  historyLimit?: number;
  pending?: {
    controller: AbortController;
    bridge: MessageEnvelope[];
    bridgeLimit: number;
  };
};

function appendThreadMessages(older: MessageEnvelope[], newer: MessageEnvelope[]) {
  const known = new Set(older.map(({ id }) => id));
  return [...older, ...newer.filter(({ id }) => !known.has(id))];
}

function mergeThreadHead(previous: ThreadTimeline | null, next: ThreadDetail): ThreadTimeline {
  const known = new Set(previous?.detail.messages.map(({ id }) => id));
  if (previous === null || !next.messages.some(({ id }) => known.has(id))) {
    // Disjoint heads cannot be stitched without missing messages. The new head
    // and its own cursor let the user read the gap normally, newest first.
    return { detail: next };
  }

  const pending =
    previous.pending === undefined
      ? undefined
      : {
          ...previous.pending,
          bridge: appendThreadMessages(previous.pending.bridge, next.messages),
        };
  // A stalled older read cannot accumulate an unbounded bridge. The current
  // cursor stays usable: retry from that boundary instead of stitching a gap.
  const reachablePending =
    pending !== undefined && pending.bridge.length <= pending.bridgeLimit ? { pending } : {};
  if (previous.historyLimit === undefined) return { detail: next, ...reachablePending };

  const { nextCursor: _newHeadCursor, ...head } = next;
  const combined = appendThreadMessages(previous.detail.messages, next.messages);
  const messages = combined.slice(-previous.historyLimit);
  // Keep the retained range contiguous and let the same older-page API recover
  // evicted rows from its new oldest message, even if history once reached EOF.
  const nextCursor =
    messages.length < combined.length ? messages[0]?.id : previous.detail.nextCursor;
  return {
    detail: { ...head, messages, ...(nextCursor === undefined ? {} : { nextCursor }) },
    historyLimit: previous.historyLimit,
    ...reachablePending,
  };
}

function threadAccessDenied(failure: unknown): boolean {
  return failure instanceof ApiError && (failure.status === 401 || failure.status === 403);
}

function ThreadPanel({
  api,
  id,
  revision,
  streamRevision,
  chatDisabled,
}: {
  api: ApiClient;
  id: string;
  revision: number;
  streamRevision: number;
  chatDisabled: boolean;
}) {
  // This panel is keyed by thread inside the keyed connection workspace.
  // The store survives form remounts, not thread or connection changes.
  const submissionStore = useState(createMessageSubmissionStore)[0];
  const [timeline, setTimeline] = useState<ThreadTimeline | null>(null);
  const [pinnedDetail, setPinnedDetail] = useState<ThreadDetail | null>(null);
  const detail = pinnedDetail ?? timeline?.detail ?? null;
  const [error, setError] = useState("");
  const [olderError, setOlderError] = useState<{ cursor: string; error: string }>();
  const [recording, setRecording] = useState(0);
  const recordingNow = useRef(0);
  const recordingEpoch = useRef(0);
  const olderRequest = useRef<{ controller: AbortController; cursor: string } | null>(null);
  const latest = useRef(0);
  const queue = useRef<ReturnType<typeof createRefreshQueue> | null>(null);
  const previousRevision = useRef(revision);
  const previousStreamRevision = useRef(streamRevision);

  const hideRestrictedThread = useCallback(() => {
    submissionStore.hide();
    latest.current += 1;
    olderRequest.current?.controller.abort();
    olderRequest.current = null;
    setTimeline(null);
    setPinnedDetail(null);
    setOlderError(undefined);
    setError("You no longer have access to this thread.");
  }, [submissionStore]);

  useEffect(() => {
    const controller = new AbortController();
    const current = createRefreshQueue(async () => {
      const version = ++latest.current;
      const hostOutcomeEpoch = recordingEpoch.current;
      try {
        const next = await api.getThread(id, controller.signal);
        if (!controller.signal.aborted && version === latest.current) {
          setTimeline((previous) => mergeThreadHead(previous, next));
          // Only a fresh read started after recording ended may move the
          // mounted card. A racing SSE reply may still contain the old result.
          if (recordingNow.current === 0 && recordingEpoch.current === hostOutcomeEpoch)
            setPinnedDetail(null);
          setError("");
        }
      } catch (failure) {
        if (!controller.signal.aborted && version === latest.current) {
          if (threadAccessDenied(failure)) hideRestrictedThread();
          else setError(errorMessage(failure));
        }
      }
    });
    queue.current = current;
    current.refresh();
    return () => {
      controller.abort();
      olderRequest.current?.controller.abort();
      olderRequest.current = null;
      latest.current += 1;
      current.dispose();
      queue.current = null;
    };
  }, [api, id, hideRestrictedThread]);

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

  const pendingController = timeline?.pending?.controller;
  useEffect(() => {
    if (olderRequest.current !== null && olderRequest.current.controller !== pendingController) {
      olderRequest.current.controller.abort();
      olderRequest.current = null;
    }
  }, [pendingController]);

  function recordHostOutcomePending(pending: boolean) {
    recordingNow.current += pending ? 1 : -1;
    recordingEpoch.current += 1;
    setRecording(recordingNow.current);
    if (pending) {
      // Pin the rendered view, not the state updater's latest view: an older
      // response can have queued a placement change that React has not rendered.
      if (recordingNow.current === 1) setPinnedDetail(detail);
      // A click in the opposite order must not allow a late history response
      // to move the card while the outcome request is active either.
      olderRequest.current?.controller.abort();
      olderRequest.current = null;
      setTimeline((current) => {
        if (current?.pending === undefined) return current;
        const { pending: _cancelled, ...thread } = current;
        return thread;
      });
    }
  }

  async function loadOlder() {
    const cursor = detail?.nextCursor;
    if (
      cursor === undefined ||
      pinnedDetail !== null ||
      recordingNow.current > 0 ||
      olderRequest.current?.cursor === cursor
    )
      return;
    olderRequest.current?.controller.abort();
    const controller = new AbortController();
    olderRequest.current = { controller, cursor };
    setOlderError(undefined);
    setTimeline((current) =>
      current?.detail.nextCursor === cursor
        ? {
            ...current,
            pending: {
              controller,
              bridge: current.detail.messages,
              bridgeLimit: current.detail.messages.length + THREAD_HEAD_SIZE,
            },
          }
        : current,
    );
    try {
      const page = await api.getOlderThreadMessages(id, cursor, controller.signal);
      if (controller.signal.aborted) return;
      setTimeline((current) => {
        if (current?.pending?.controller !== controller || controller.signal.aborted)
          return current;
        const { nextCursor: _usedCursor, ...head } = current.detail;
        const messages = appendThreadMessages(page.messages, current.pending.bridge);
        return {
          detail: {
            ...head,
            messages,
            ...(page.nextCursor === undefined ? {} : { nextCursor: page.nextCursor }),
          },
          historyLimit: messages.length + THREAD_HEAD_SIZE,
        };
      });
    } catch (failure) {
      if (!controller.signal.aborted) {
        if (threadAccessDenied(failure)) hideRestrictedThread();
        else setOlderError({ cursor, error: errorMessage(failure) });
      }
    } finally {
      if (olderRequest.current?.controller === controller) olderRequest.current = null;
      if (!controller.signal.aborted) {
        setTimeline((current) => {
          if (current?.pending?.controller !== controller) return current;
          const { pending: _settled, ...thread } = current;
          return thread;
        });
      }
    }
  }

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
          submissionStore={submissionStore}
          detail={detail}
          stale={error !== ""}
          chatDisabled={chatDisabled}
          revision={revision + streamRevision}
          reload={() => queue.current?.refresh()}
          onHostOutcomeRecording={recordHostOutcomePending}
          onSendFailure={(failure) => {
            if (threadAccessDenied(failure)) hideRestrictedThread();
          }}
          olderMessages={{
            load: () => void loadOlder(),
            disabled: pinnedDetail !== null || recording > 0 || timeline?.pending !== undefined,
            error:
              olderError !== undefined && olderError.cursor === detail.nextCursor
                ? olderError.error
                : "",
          }}
        />
      ) : (
        !error && <p>Loading thread…</p>
      )}
    </>
  );
}
