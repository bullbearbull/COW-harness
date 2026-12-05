import { useCallback, useState } from "react";
import type { BoardClient, PreservedRef } from "../api/board";
import { useBoardRead } from "../api/board-read";
import { BoardReadStatus } from "./BoardReadStatus";
import { PreservedRetirementDetails } from "./PreservedRetirementDetails";

const labels: Record<PreservedRef["reason"], string> = {
  push_not_confirmed: "The push was not confirmed.",
  model_failed: "The Worker failed after making checked changes.",
  repository_mismatch: "The repository did not match the configured connection.",
  publication_disabled: "Publication is disabled for this session.",
  retained_without_publication: "Retained locally without confirmed publication.",
};

export function PreservedWork({
  api,
  id,
  revision,
}: {
  api: BoardClient;
  id: string;
  revision: number;
}) {
  const load = useCallback((signal: AbortSignal) => api.listPreservedRefs(id, signal), [api, id]);
  const read = useBoardRead(load, revision);
  if (read.data?.length === 0 && read.error === undefined) return null;
  return (
    <section aria-label="Preserved work">
      <h3>Preserved work</h3>
      <BoardReadStatus read={read} label="preserved work" />
      <ul>
        {read.data?.map((entry) => (
          <PreservedEntry api={api} entry={entry} key={entry.ref} reload={read.reload} />
        ))}
      </ul>
    </section>
  );
}

function PreservedEntry({
  api,
  entry,
  reload,
}: {
  api: BoardClient;
  entry: PreservedRef;
  reload: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const { issueId, ref, sha, branch, reason, decision } = entry;

  async function run(work: () => Promise<unknown>) {
    setBusy(true);
    setError("");
    try {
      await work();
    } catch (failure) {
      setError(
        failure instanceof Error ? failure.message : "The preserved work was not discarded.",
      );
    } finally {
      reload();
      setBusy(false);
    }
  }

  return (
    <li>
      <p>
        <strong>{branch ?? "Unknown branch"}</strong> <code>{sha}</code>
      </p>
      <p>{labels[reason]}</p>
      {entry.canDiscard &&
        (decision === null ? (
          <button
            type="button"
            disabled={busy}
            onClick={() => void run(() => api.requestPreservedRefDiscard(issueId, ref, sha))}
          >
            Review discard
          </button>
        ) : (
          <section className="decision" aria-label="Discard preserved work">
            <p>Discard this local copy of the commit? No remote branch will be deleted.</p>
            <p>
              Ref <code>{ref}</code>, commit <code>{sha}</code>
            </p>
            {decision.status === "open" && (
              <button
                type="button"
                disabled={busy}
                onClick={() =>
                  void run(() => api.answerPreservedRefDiscard(issueId, decision.id, 0))
                }
              >
                Keep
              </button>
            )}
            <button
              type="button"
              disabled={busy}
              onClick={() =>
                void run(async () => {
                  if (decision.status === "open")
                    await api.answerPreservedRefDiscard(issueId, decision.id, 1);
                  await api.executePreservedRefDiscard(issueId, decision.id);
                })
              }
            >
              {decision.status === "open" ? "Discard local copy" : "Retry approved discard"}
            </button>
          </section>
        ))}
      {decision?.status === "answered" && (
        <button
          type="button"
          disabled={busy}
          onClick={() => void run(() => api.retirePreservedRefDiscard(issueId, decision.id))}
        >
          Retire discard without deleting anything
        </button>
      )}
      {entry.retired && (
        <p>
          Discard retired. Listed for manual recovery
          {entry.retirement === undefined ? "; local availability is unverified." : "."}
        </p>
      )}
      {entry.retirement && <PreservedRetirementDetails retirement={entry.retirement} />}
      {error && <p role="alert">{error}</p>}
    </li>
  );
}
