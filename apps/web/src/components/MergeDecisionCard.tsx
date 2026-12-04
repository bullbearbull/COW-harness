import { GitSha } from "@cow-harness/protocol";
import { useCallback, useRef, useState } from "react";
import { useBoardRead } from "../api/board-read";
import { type ApiClient, ApiError } from "../api/client";
import type { MergeAnswerState, MergeReview } from "../api/merge-review";
import type { DecisionView } from "../api/types";
import { DecisionCard } from "./DecisionCard";

interface Props {
  api: ApiClient;
  decision: DecisionView;
  onAccepted: () => void;
  stale: boolean;
  revision: number;
}

export function WorkspaceDecisionCard(props: Props) {
  const { api, decision, stale, onAccepted } = props;
  if (decision.request.action?.type === "pr.merge") return <MergeDecisionCard {...props} />;
  return (
    <DecisionCard
      decision={decision}
      stale={stale}
      onChoose={(index) => api.answerDecision(decision.id, index)}
      onAccepted={onAccepted}
    />
  );
}

function MergeDecisionCard(props: Props) {
  const { api, decision } = props;
  const [open, setOpen] = useState(false);
  const opener = useRef<HTMLButtonElement | null>(null);
  const unknown = needsConfirmation(decision, api.mergeAnswerState(decision.id));
  return (
    <section className="decision" aria-label="Merge decision">
      <h3>{api.reviewText(decision.request.question)}</h3>
      {!open && unknown && <p role="status">Confirmation needed.</p>}
      {!open && (
        <button ref={opener} type="button" onClick={() => setOpen(true)}>
          Review merge
        </button>
      )}
      {open && (
        <MergeReviewPanel
          {...props}
          onClose={() => {
            setOpen(false);
            requestAnimationFrame(() => opener.current?.focus());
          }}
        />
      )}
    </section>
  );
}

function needsConfirmation(decision: DecisionView, state?: MergeAnswerState): boolean {
  return (
    (state === "unconfirmed" && decision.status === "open") ||
    decision.execution?.outcome === "result_unknown" ||
    decision.execution?.detail.reason === "merge_outcome_unknown"
  );
}

function pinnedMatch(review: MergeReview, decision: DecisionView): boolean {
  const action = decision.request.action;
  return (
    action?.type === "pr.merge" &&
    review.decisionId === decision.id &&
    GitSha.safeParse(review.baseSha).success &&
    GitSha.safeParse(action.headSha).success &&
    review.pinnedHeadSha === action.headSha &&
    review.currentHeadSha === action.headSha &&
    !review.headChanged
  );
}

type Work = "merge" | "wait";

function MergeReviewPanel({
  api,
  decision,
  stale,
  revision,
  onAccepted,
  onClose,
}: Props & { onClose: () => void }) {
  const load = useCallback(
    (signal: AbortSignal) => api.getMergeReview(decision.id, signal),
    [api, decision.id],
  );
  const reviewRead = useBoardRead(load, revision);
  const review = reviewRead.data;
  const pending = useRef(false);
  const [busy, setBusy] = useState(false);
  const [state, setState] = useState(() => api.mergeAnswerState(decision.id));
  const [needsRead, setNeedsRead] = useState(false);
  const [error, setError] = useState("");

  function answerState(next?: MergeAnswerState) {
    api.setMergeAnswerState(decision.id, next);
    setState(next);
  }

  const options = decision.request.options.map((option, index) => ({ ...option, index }));
  const mergeOptions = options.filter(({ executes }) => executes === true);
  const waitOptions = options.filter(({ executes }) => executes !== true);
  const merge = mergeOptions.length === 1 ? mergeOptions[0] : undefined;
  const wait =
    waitOptions.find(({ label }) => /^(?:wait|기다리기)$/iu.test(label.trim())) ??
    (waitOptions.length === 1 ? waitOptions[0] : undefined);
  const unconfirmed = needsConfirmation(decision, state) || review?.reconciliationRequired === true;
  const locked = busy || stale || unconfirmed || state !== undefined || decision.status !== "open";
  const revisionChanged =
    decision.execution?.detail.reason === "head_changed" ||
    (review !== undefined && !pinnedMatch(review, decision));
  const mergeDisabled =
    locked ||
    needsRead ||
    revisionChanged ||
    reviewRead.loading ||
    reviewRead.error !== undefined ||
    review?.mergeable !== true ||
    merge === undefined;

  async function choose(work: Work) {
    const option = work === "merge" ? merge : wait;
    if (
      pending.current ||
      api.mergeAnswerState(decision.id) !== undefined ||
      option === undefined ||
      locked ||
      (work === "merge" && mergeDisabled)
    )
      return;

    pending.current = true;
    setBusy(true);
    setError("");
    answerState("pending");
    let dispatched = false;
    try {
      if (work === "merge") {
        // Check immediately before approval, not just when the panel was opened.
        const fresh = await api.getMergeReview(decision.id);
        if (fresh.reconciliationRequired === true) {
          answerState("unconfirmed");
          onAccepted();
          return;
        }
        if (
          !pinnedMatch(fresh, decision) ||
          fresh.mergeable !== true ||
          fresh.baseSha !== review?.baseSha
        ) {
          setNeedsRead(true);
          answerState(undefined);
          return;
        }
      }
      dispatched = true;
      // This endpoint only accepts the choice. The decision already holds the approved SHA;
      // the engine's execution gate and the Git host enforce it, not a client-supplied SHA.
      await api.answerDecision(decision.id, option.index);
      answerState("submitted");
      onAccepted();
    } catch (failure) {
      if (failure instanceof ApiError && failure.status === 409) {
        setNeedsRead(true);
        answerState(undefined);
        onAccepted();
      } else if (
        dispatched &&
        (!(failure instanceof ApiError) || failure.status === 408 || failure.status >= 500)
      ) {
        answerState("unconfirmed");
        onAccepted();
      } else {
        answerState(undefined);
        setError("The request was not completed. Refresh the review before merging.");
        if (work === "merge") setNeedsRead(true);
      }
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }

  const execution = decision.execution;
  return (
    <section
      aria-label="Merge review"
      className="merge-review"
      aria-busy={busy || reviewRead.loading}
    >
      <h4>Merge review</h4>
      <p>Card status: {decision.status}</p>
      {decision.request.reason && <p>{api.reviewText(decision.request.reason)}</p>}
      {busy && <p role="status">Checking and submitting the decision…</p>}
      {unconfirmed && (
        <p role="status">Confirmation needed. Do not submit again until the outcome is known.</p>
      )}
      {!unconfirmed && (state === "submitted" || decision.status === "answered") && (
        <p role="status">
          {execution?.ok
            ? "Decision completed."
            : execution
              ? "The action did not complete."
              : "Decision received. No merge is confirmed yet."}
        </p>
      )}
      {(needsRead || revisionChanged) && (
        <p role="alert">
          Read the review again. The previous diff cannot be used to merge a changed revision.
        </p>
      )}
      {reviewRead.error !== undefined && (
        <p role="alert">
          The review is unavailable or the pull request changed. Read the review again.
        </p>
      )}
      {error && <p role="alert">{error}</p>}
      {review && <ReviewEvidence api={api} review={review} />}
      <div className="board-actions">
        <button type="button" disabled={mergeDisabled} onClick={() => void choose("merge")}>
          Merge
        </button>
        <button
          type="button"
          disabled={locked || wait === undefined}
          onClick={() => void choose("wait")}
        >
          Wait
        </button>
        <button
          type="button"
          disabled={busy || reviewRead.loading}
          onClick={() => {
            setNeedsRead(false);
            setError("");
            reviewRead.reload();
            onAccepted();
          }}
        >
          Refresh review
        </button>
        <button type="button" disabled={busy} onClick={onClose}>
          Close
        </button>
      </div>
    </section>
  );
}

function ReviewEvidence({ api, review }: { api: ApiClient; review: MergeReview }) {
  return (
    <>
      <dl>
        <dt>Base SHA</dt>
        <dd>
          <code>{api.reviewText(review.baseSha)}</code>
        </dd>
        <dt>Pinned head SHA</dt>
        <dd>
          <code>{api.reviewText(review.pinnedHeadSha)}</code>
        </dd>
        <dt>Current head SHA</dt>
        <dd>
          <code>{api.reviewText(review.currentHeadSha)}</code>
        </dd>
      </dl>
      <h5>Checks</h5>
      {review.checks.length === 0 ? (
        <p>No checks reported.</p>
      ) : (
        <ul>
          {review.checks.map(({ name, state }, index) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: check names can repeat across integrations.
            <li key={index}>
              {api.reviewText(name)}: {api.reviewText(state)}
            </li>
          ))}
        </ul>
      )}
      <h5>Changed files</h5>
      {review.truncated && <p>Part of the diff is not available.</p>}
      {review.files.length === 0 && <p>No changed files reported.</p>}
      {review.files.map((file) => (
        <details key={file.path}>
          <summary>
            {api.reviewText(file.path)} ({api.reviewText(file.status)}, +{file.additions}/−
            {file.deletions})
          </summary>
          {file.previousPath !== undefined && (
            <p>Previously: {api.reviewText(file.previousPath)}</p>
          )}
          {file.patchTruncated && <p>Patch truncated.</p>}
          {file.patch === null ? (
            <p>No patch available.</p>
          ) : (
            <pre>{api.reviewText(file.patch)}</pre>
          )}
        </details>
      ))}
    </>
  );
}
