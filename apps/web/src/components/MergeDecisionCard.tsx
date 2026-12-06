import { GitSha, MergeHostOutcome, PreservedRetirement } from "@cow-harness/protocol";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useBoardRead } from "../api/board-read";
import type { ApiClient } from "../api/client";
import type { MergeAnswerState, MergeReview } from "../api/merge-review";
import type { DecisionView } from "../api/types";
import { DecisionCard } from "./DecisionCard";
import { PreservedRetirementDetails } from "./PreservedRetirementDetails";
import { ReviewDiff, useReviewLineComments, visibleReview } from "./ReviewDiff";

interface Props {
  api: ApiClient;
  decision: DecisionView;
  threadId: string;
  onAccepted: () => void;
  stale: boolean;
  revision: number;
  onHostOutcomeRecording?: ((pending: boolean) => void) | undefined;
}

export function WorkspaceDecisionCard(props: Props) {
  const { api, decision, stale, onAccepted } = props;
  if (decision.request.action?.type === "pr.merge") return <MergeDecisionCard {...props} />;
  if (decision.request.action?.type === "preserved_ref.discard") {
    const detail = decision.execution?.detail;
    const retirement =
      detail?.reason === "preserved_discard_retired"
        ? PreservedRetirement.safeParse({
            lastConfirmedStage: detail.lastConfirmedStage,
            remainingCleanup: detail.remainingCleanup,
          })
        : undefined;
    return (
      <section className="decision" aria-label="Preserved work decision">
        <h3>{decision.request.question}</h3>
        <p>{preservedDecisionStatus(decision)}</p>
        {retirement?.success && <PreservedRetirementDetails retirement={retirement.data} />}
      </section>
    );
  }
  return (
    <DecisionCard
      decision={decision}
      stale={stale}
      attemptScope={api}
      onChoose={(index, key, signal) => api.answerDecision(decision.id, index, key, signal)}
      onAccepted={onAccepted}
    />
  );
}

function preservedDecisionStatus(decision: DecisionView): string {
  if (decision.execution?.detail.reason === "preserved_ref_already_cleared")
    return "The preserved work was already cleared; no discard was performed.";
  if (decision.execution?.detail.reason === "preserved_discard_retired")
    return "The discard was retired without deleting anything further.";
  if (decision.execution?.ok === true) return "The local copy was discarded.";
  if (decision.status === "open")
    return "Review this decision in the issue’s preserved work section.";
  if (decision.status === "answered") {
    if (decision.chosen === 0) return "The local copy was kept.";
    if (decision.chosen === 1 && decision.executedAt === null)
      return "Retry the approved discard in the issue’s preserved work section.";
  }
  return "This preserved work decision is closed.";
}

function MergeDecisionCard(props: Props) {
  const { api, decision } = props;
  const [open, setOpen] = useState(false);
  const opener = useRef<HTMLButtonElement | null>(null);
  const recorded = hostObservation(decision);
  const unknown = needsConfirmation(decision, api.mergeAnswerState(decision.id));
  return (
    <section className="decision" aria-label="Merge decision">
      <h3>{api.reviewText(decision.request.question)}</h3>
      {!open && unknown && <p role="status">Confirmation needed.</p>}
      {!open && recorded !== undefined && (
        <p role="status">{observationText(recorded, isHostCorrection(decision))}</p>
      )}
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

function hostObservation(decision: DecisionView): MergeHostOutcome | undefined {
  const detail = decision.execution?.detail;
  return detail?.reason === "merge_host_outcome_recorded" || isHostCorrection(decision)
    ? MergeHostOutcome.safeParse(detail?.hostOutcome).data
    : undefined;
}

function isHostCorrection(decision: DecisionView) {
  return decision.execution?.detail.reason === "merge_host_outcome_corrected";
}

function observationText(outcome: MergeHostOutcome, corrected = false) {
  if (corrected) return "Host confirmed the approved revision was merged. No merge was run here.";
  return outcome === "merged"
    ? "Owner checked the host: merged. Recording this did not run a merge."
    : "Owner checked the host: not merged. Recording this did not run a merge.";
}

function needsConfirmation(decision: DecisionView, state?: MergeAnswerState): boolean {
  return (
    decision.canRecordMergeHostOutcome === true ||
    (state?.status === "unconfirmed" && decision.status === "open") ||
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
  threadId,
  stale,
  revision,
  onAccepted,
  onClose,
  onHostOutcomeRecording,
}: Props & { onClose: () => void }) {
  const load = useCallback(
    (signal: AbortSignal) => api.getMergeReview(decision.id, signal),
    [api, decision.id],
  );
  const reviewRead = useBoardRead(load, revision);
  const [partialPreflight, setPartialPreflight] = useState<{
    previous: MergeReview | undefined;
    fresh: MergeReview;
  }>();
  // A later regular read supersedes the preflight snapshot.
  const review =
    partialPreflight && partialPreflight.previous === reviewRead.data
      ? partialPreflight.fresh
      : reviewRead.data;
  const comments = useReviewLineComments(api, decision.id, revision);
  const approvalReview = visibleReview(review, comments.data);
  const displayedReview = useRef({ approved: approvalReview, read: reviewRead.data });
  const currentComments = useRef(comments);
  useLayoutEffect(() => {
    displayedReview.current = { approved: approvalReview, read: reviewRead.data };
    currentComments.current = comments;
  });
  const pending = useRef(false);
  const readController = useRef<AbortController | null>(null);
  useEffect(() => () => readController.current?.abort(), []);
  const [busy, setBusy] = useState(false);
  const state = api.mergeAnswerState(decision.id);
  const [needsRead, setNeedsRead] = useState(false);
  const [preflightUnknown, setPreflightUnknown] = useState(false);
  const [error, setError] = useState("");
  const [recorded, setRecorded] = useState<MergeHostOutcome | undefined>();
  const [hostRecheck, setHostRecheck] = useState<"corrected" | "unchanged">();

  const options = decision.request.options.map((option, index) => ({ ...option, index }));
  const mergeOptions = options.filter(({ executes }) => executes === true);
  const waitOptions = options.filter(({ executes }) => executes !== true);
  const merge = mergeOptions.length === 1 ? mergeOptions[0] : undefined;
  const wait =
    waitOptions.find(({ label }) => /^(?:wait|기다리기)$/iu.test(label.trim())) ??
    (waitOptions.length === 1 ? waitOptions[0] : undefined);
  const unconfirmed =
    needsConfirmation(decision, state) ||
    preflightUnknown ||
    review?.reconciliationRequired === true;
  const locked =
    busy ||
    stale ||
    unconfirmed ||
    state?.status === "submitted" ||
    api.mergeAnswerInFlight(decision.id) ||
    decision.status !== "open";
  const revisionChanged =
    decision.execution?.detail.reason === "head_changed" ||
    (review !== undefined && !pinnedMatch(review, decision));
  const mergeDisabled =
    locked ||
    needsRead ||
    revisionChanged ||
    reviewRead.loading ||
    reviewRead.error !== undefined ||
    comments.loading ||
    comments.error !== undefined ||
    approvalReview?.mergeable !== true ||
    merge === undefined;

  async function choose(work: Work) {
    const option = work === "merge" ? merge : wait;
    const saved = api.mergeAnswerState(decision.id);
    if (
      pending.current ||
      (saved !== undefined && saved.status !== "retryable") ||
      option === undefined ||
      locked ||
      (work === "merge" && mergeDisabled)
    )
      return;

    pending.current = true;
    setBusy(true);
    setError("");
    const controller = new AbortController();
    readController.current = controller;
    let sending = false;
    try {
      if (work === "merge") {
        // Check immediately before approval, not just when the panel was opened.
        const fresh = await api.getMergeReview(decision.id, controller.signal);
        if (controller.signal.aborted) return;
        if (fresh.reconciliationRequired === true) {
          setPreflightUnknown(true);
          onAccepted();
          return;
        }
        const displayed = displayedReview.current;
        if (
          !pinnedMatch(fresh, decision) ||
          fresh.mergeable !== true ||
          fresh.baseSha !== approvalReview?.baseSha ||
          fresh.currentHeadSha !== approvalReview?.currentHeadSha ||
          fresh.baseSha !== displayed.approved?.baseSha ||
          fresh.currentHeadSha !== displayed.approved?.currentHeadSha
        ) {
          setNeedsRead(true);
          return;
        }
        const clickedPartial = approvalReview?.checksPartial === true;
        if (
          fresh.checksPartial === true &&
          (!clickedPartial || !displayed.approved?.checksPartial)
        ) {
          // Preserve newer complete evidence after a complete click. When a
          // partial click is followed by a complete display, show the warning again.
          setPartialPreflight({
            previous: clickedPartial ? displayed.read : reviewRead.data,
            fresh,
          });
          setError("Some checks are now unavailable. Review the updated checks and choose again.");
          return;
        }
        // The comments hook keeps the last page for display but marks it pending
        // from revision invalidation through any queued or in-flight refresh.
        const latest = currentComments.current;
        if (
          latest.loading ||
          latest.error !== undefined ||
          visibleReview(fresh, latest.data) === undefined
        ) {
          setError("The diff comments could not be verified. No answer was sent.");
          return;
        }
      }
      // The card and the engine pin the approved SHA. The answer sends only
      // the choice, and this client records it only as the POST is sent.
      sending = true;
      await api.sendMergeAnswer(decision.id, option.index);
    } catch {
      if (controller.signal.aborted) return;
      if (sending) {
        setError("The answer could not be confirmed. Refresh the review to check the card.");
      } else {
        setNeedsRead(true);
        setError("The review could not be checked. No answer was sent.");
      }
    } finally {
      pending.current = false;
      readController.current = null;
      if (!controller.signal.aborted) {
        setBusy(false);
        if (sending) onAccepted();
      }
    }
  }

  async function refreshReview() {
    if (pending.current || api.mergeAnswerInFlight(decision.id)) return;
    setError("");
    setNeedsRead(false);
    if (api.mergeAnswerState(decision.id)?.status !== "unconfirmed" && !preflightUnknown) {
      reviewRead.reload();
      comments.reload();
      onAccepted();
      return;
    }

    pending.current = true;
    setBusy(true);
    const controller = new AbortController();
    readController.current = controller;
    try {
      const freshReview = await api.getMergeReview(decision.id, controller.signal);
      if (controller.signal.aborted || freshReview.decisionId !== decision.id) return;
      if (freshReview.reconciliationRequired === true) {
        setPreflightUnknown(true);
        return;
      }
      await api.recoverMergeAnswer(threadId, decision.id, controller.signal);
      if (!controller.signal.aborted) setPreflightUnknown(false);
    } catch {
      if (!controller.signal.aborted)
        setError("Could not verify the current card. The answer remains locked.");
    } finally {
      pending.current = false;
      readController.current = null;
      if (!controller.signal.aborted) {
        setBusy(false);
        reviewRead.reload();
        comments.reload();
        onAccepted();
      }
    }
  }

  async function recordHostOutcome(outcome: MergeHostOutcome) {
    if (
      pending.current ||
      stale ||
      recorded !== undefined ||
      decision.canRecordMergeHostOutcome !== true
    )
      return;
    pending.current = true;
    onHostOutcomeRecording?.(true);
    setBusy(true);
    setError("");
    const controller = new AbortController();
    readController.current = controller;
    try {
      const result = await api.recordMergeHostOutcome(decision.id, outcome, controller.signal);
      if (!controller.signal.aborted) setRecorded(result.hostOutcome);
    } catch {
      if (!controller.signal.aborted)
        setError("The recording could not be confirmed. Refresh the review to check the card.");
    } finally {
      pending.current = false;
      readController.current = null;
      onHostOutcomeRecording?.(false);
      if (!controller.signal.aborted) {
        setBusy(false);
        reviewRead.reload();
        onAccepted();
      }
    }
  }

  async function recheckHostOutcome() {
    if (pending.current || stale || decision.canRecheckMergeHostOutcome !== true) return;
    pending.current = true;
    setBusy(true);
    setError("");
    setHostRecheck(undefined);
    const controller = new AbortController();
    readController.current = controller;
    try {
      const result = await api.recheckMergeHostOutcome(decision.id, controller.signal);
      if (!controller.signal.aborted) setHostRecheck(result.corrected ? "corrected" : "unchanged");
    } catch {
      if (!controller.signal.aborted) setError("The host recheck could not be confirmed.");
    } finally {
      pending.current = false;
      readController.current = null;
      if (!controller.signal.aborted) {
        setBusy(false);
        onAccepted();
      }
    }
  }

  const corrected = hostRecheck === "corrected" || isHostCorrection(decision);
  const observation = corrected ? "merged" : (hostObservation(decision) ?? recorded);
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
      {busy && <p role="status">Checking the decision…</p>}
      {observation !== undefined && <p role="status">{observationText(observation, corrected)}</p>}
      {observation === "not_merged" && decision.canRecheckMergeHostOutcome === true && (
        <button type="button" disabled={busy || stale} onClick={() => void recheckHostOutcome()}>
          Recheck host outcome
        </button>
      )}
      {hostRecheck === "unchanged" && observation === "not_merged" && (
        <p role="status">
          The host did not confirm this revision was merged. The record is unchanged.
        </p>
      )}
      {observation === undefined && unconfirmed && (
        <p role="status">Confirmation needed. Refresh the review to check the current card.</p>
      )}
      {observation === undefined && decision.canRecordMergeHostOutcome === true && (
        <fieldset disabled={busy || stale}>
          <legend>Record the outcome you verified directly at the host</legend>
          <p>This closes the approval without running or retrying a merge.</p>
          <button type="button" onClick={() => void recordHostOutcome("merged")}>
            Host checked: merged
          </button>
          <button type="button" onClick={() => void recordHostOutcome("not_merged")}>
            Host checked: not merged
          </button>
        </fieldset>
      )}
      {observation === undefined &&
        !unconfirmed &&
        (state?.status === "submitted" || decision.status === "answered") && (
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
      <ReviewDiff
        key={decision.id}
        api={api}
        decisionId={decision.id}
        review={review}
        reviewLoading={reviewRead.loading}
        reloadReview={reviewRead.reload}
        latest={comments}
        stale={stale}
      />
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
          onClick={() => void refreshReview()}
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
      {review.checksPartial && <p>Partial: Some GitHub checks could not be read.</p>}
      {review.checks.length === 0 ? (
        <p>{review.checksPartial ? "No checks were read." : "No checks reported."}</p>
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
    </>
  );
}
