import {
  isClosedThread,
  type ThreadBlocker,
  type ThreadLifecycleAction,
} from "@cow-harness/protocol";
import { useState } from "react";
import { type ApiClient, ApiError } from "../api/client";
import type { ThreadView } from "../api/types";
import { errorMessage } from "./MessageForm";

const LABELS = {
  decision: "Open decision",
  worker_session: "Worker session",
  wake: "Pending wake",
  merge: "Merge execution",
};

export function ThreadLifecycleControls({
  api,
  thread,
  reload,
  stale,
}: {
  api: ApiClient;
  thread: ThreadView;
  reload: () => void;
  stale: boolean;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [blockers, setBlockers] = useState<ThreadBlocker[]>([]);
  const { status } = thread;
  async function change(action: ThreadLifecycleAction) {
    setError("");
    setBlockers([]);
    setBusy(true);
    try {
      await api.changeThreadLifecycle(thread.id, action);
      reload();
    } catch (failure) {
      setError(errorMessage(failure));
      if (failure instanceof ApiError) setBlockers(failure.blockers);
    } finally {
      setBusy(false);
    }
  }
  const props = { type: "button" as const, disabled: busy || stale };
  return (
    <div>
      {isClosedThread(status) ? (
        <>
          <button {...props} onClick={() => void change("reopen")}>
            Reopen thread
          </button>
          {status === "done" && (
            <button {...props} onClick={() => void change("hide")}>
              Hide thread
            </button>
          )}
        </>
      ) : (
        <button {...props} onClick={() => void change("complete")}>
          Complete thread
        </button>
      )}
      {error && (
        <div role="alert">
          <p>{error}</p>
          {blockers.length > 0 && (
            <ul>
              {blockers.map((blocker) => (
                <li key={`${blocker.kind}:${blocker.id}`}>
                  {LABELS[blocker.kind]}: {blocker.id}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}
