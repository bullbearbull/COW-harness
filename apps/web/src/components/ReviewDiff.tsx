import {
  type DiffLineAnchor,
  type DiffLineComment,
  type DiffSide,
  unifiedDiffRows,
} from "@cow-harness/protocol";
import { useCallback, useEffect, useRef, useState } from "react";
import { useBoardRead } from "../api/board-read";
import type { ApiClient } from "../api/client";
import { type MergeReview, type MergeReviewFile, newMergeAnswerKey } from "../api/merge-review";
import { errorMessage } from "./MessageForm";

const SIDES: DiffSide[] = ["old", "new"];
const anchorKey = ({ path, side, line }: Pick<DiffLineAnchor, "path" | "side" | "line">) =>
  JSON.stringify([path, side, line]);
const revisionOf = (comment: DiffLineComment) => JSON.stringify([comment.baseSha, comment.headSha]);

function mergeCommentPages(...pages: DiffLineComment[][]): DiffLineComment[] {
  const byId = new Map<string, DiffLineComment>();
  for (const page of pages) {
    for (const comment of page) byId.set(comment.id, comment);
  }
  return [...byId.values()].sort(
    (left, right) => Date.parse(left.ts) - Date.parse(right.ts) || left.id.localeCompare(right.id),
  );
}

export function ReviewDiff({
  api,
  decisionId,
  review,
  reviewLoading,
  reloadReview,
  revision,
  stale,
}: {
  api: ApiClient;
  decisionId: string;
  review?: MergeReview;
  reviewLoading: boolean;
  reloadReview: () => void;
  revision: number;
  stale: boolean;
}) {
  const load = useCallback(
    (signal: AbortSignal) => api.getMergeLineComments(decisionId, undefined, signal),
    [api, decisionId],
  );
  const latest = useBoardRead(load, revision);
  const reviewKey =
    review === undefined ? undefined : JSON.stringify([review.baseSha, review.currentHeadSha]);
  const observed = useRef({ reviewKey, page: latest.data });
  const [older, setOlder] = useState<DiffLineComment[]>([]);
  const [seenFirst, setSeenFirst] = useState<DiffLineComment[]>([]);
  const previousFirst = useRef<DiffLineComment[] | undefined>(undefined);
  const firstPage = latest.data?.comments;
  const firstCursor = latest.data?.nextCursor;
  const [olderCursor, setOlderCursor] = useState<string | null>();
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [historyError, setHistoryError] = useState("");
  const readOlder = useRef<AbortController | null>(null);
  useEffect(() => () => readOlder.current?.abort(), []);
  useEffect(() => {
    if (firstPage === undefined) return;
    const prior = previousFirst.current;
    previousFirst.current = firstPage;
    const first = firstPage[0];
    const priorNewest = prior?.at(-1);
    if (
      firstCursor &&
      first &&
      priorNewest &&
      Date.parse(first.ts) >= Date.parse(priorNewest.ts) &&
      !firstPage.some(({ id }) => prior?.some((seen) => seen.id === id))
    ) {
      // A disjoint newer head can hide events between the loaded pages.
      // Start at the new boundary, while retaining all already visible comments.
      readOlder.current?.abort();
      readOlder.current = null;
      setLoadingOlder(false);
      setHistoryError("");
      setOlderCursor(undefined);
    }
    setSeenFirst((existing) => mergeCommentPages(existing, firstPage));
  }, [firstPage, firstCursor]);
  const [added, setAdded] = useState<DiffLineComment[]>([]);
  const comments = mergeCommentPages(older, seenFirst, firstPage ?? [], added);
  const firstRevision = latest.data?.liveReview === "available" ? latest.data : undefined;
  const revisionMismatch =
    firstRevision !== undefined &&
    review !== undefined &&
    (firstRevision.headSha !== review.currentHeadSha || firstRevision.baseSha !== review.baseSha);
  const attemptedReviewReload = useRef<typeof firstRevision>(undefined);
  useEffect(() => {
    const prior = observed.current;
    observed.current = { reviewKey, page: latest.data };
    if (firstRevision !== undefined && attemptedReviewReload.current === firstRevision) return;
    if (
      prior.reviewKey !== undefined &&
      prior.reviewKey !== reviewKey &&
      prior.page === latest.data &&
      (firstRevision === undefined || revisionMismatch)
    ) {
      // A separately refreshed diff changed first: refresh the comments rather
      // than rereading the diff against the old page.
      if (!latest.loading) latest.reload();
      return;
    }
    if (firstRevision && revisionMismatch && !latest.loading && !reviewLoading) {
      // Retry against this page once, even if the reread returns a third revision.
      attemptedReviewReload.current = firstRevision;
      reloadReview();
    }
  }, [
    firstRevision,
    latest.data,
    latest.loading,
    latest.reload,
    reloadReview,
    reviewKey,
    reviewLoading,
    revisionMismatch,
  ]);
  const live = latest.data?.liveReview === "unavailable" || revisionMismatch ? undefined : review;
  const pageCursor = olderCursor === undefined ? firstCursor : olderCursor;
  const inline = new Map<string, DiffLineComment[]>();
  const history = new Map<string, DiffLineComment[]>();
  for (const comment of live === undefined ? [] : comments) {
    const onReview =
      comment.headSha === (firstRevision?.headSha ?? live?.currentHeadSha) &&
      comment.baseSha === (firstRevision?.baseSha ?? live?.baseSha);
    const group = onReview ? inline : history;
    const key = onReview ? anchorKey(comment) : revisionOf(comment);
    group.set(key, [...(group.get(key) ?? []), comment]);
  }

  const availableFiles = new Set(live?.files.map(({ path }) => path));
  const outside = [...inline.values()]
    .flat()
    .filter((comment) => !availableFiles.has(comment.path));

  async function more() {
    if (!pageCursor || readOlder.current) return;
    const controller = new AbortController();
    readOlder.current = controller;
    setLoadingOlder(true);
    setHistoryError("");
    try {
      const page = await api.getMergeLineComments(decisionId, pageCursor, controller.signal);
      if (!controller.signal.aborted) {
        setOlder((existing) => [...page.comments, ...existing]);
        setOlderCursor(page.nextCursor);
      }
    } catch (failure) {
      if (!controller.signal.aborted) setHistoryError(errorMessage(failure));
    } finally {
      if (readOlder.current === controller) {
        readOlder.current = null;
        if (!controller.signal.aborted) setLoadingOlder(false);
      }
    }
  }

  return (
    <div className="review-diff">
      {live !== undefined && <h5>Changed files</h5>}
      {live?.truncated && <p>Part of the diff is not available.</p>}
      {live?.files.length === 0 && <p>No changed files reported.</p>}
      {latest.error && (
        <p role="status">
          Diff comments could not be loaded.{" "}
          <button type="button" onClick={latest.reload}>
            Retry comments
          </button>
        </p>
      )}
      {revisionMismatch && comments.length === 0 && (
        <p role="status">The current review revision is unavailable.</p>
      )}
      {live === undefined && comments.length > 0 && (
        <section aria-label="Saved diff comments">
          <h5>Saved diff comments</h5>
          <p>The current review revision is unavailable.</p>
          <ul>
            {comments.map((comment) => (
              <li key={comment.id}>
                <code>
                  {api.reviewText(comment.path)}:{comment.side}:{comment.line}
                </code>{" "}
                <p>{api.reviewText(comment.body)}</p>
              </li>
            ))}
          </ul>
        </section>
      )}
      {live?.files.map((file) => (
        <DiffFile
          key={JSON.stringify([live.baseSha, live.currentHeadSha, file.path])}
          api={api}
          file={file}
          inline={inline}
          stale={stale}
          onPost={async (side, line, body, key) => {
            const { comment } = await api.postMergeLineComment(
              decisionId,
              {
                baseSha: live.baseSha,
                headSha: live.currentHeadSha,
                path: file.path,
                side,
                line,
                body,
              },
              key,
            );
            setAdded((rows) => [...rows, comment]);
            latest.reload();
          }}
        />
      ))}
      {outside.length > 0 && (
        <section aria-label="Comments outside the available files">
          <h5>Comments outside the available files</h5>
          <ul>
            {outside.map((comment) => (
              <li key={comment.id}>
                <code>
                  {api.reviewText(comment.path)}:{comment.side}:{comment.line}
                </code>{" "}
                {api.reviewText(comment.body)}
              </li>
            ))}
          </ul>
        </section>
      )}
      {history.size > 0 && (
        <section aria-label="Comments on previous revisions">
          <h5>Comments on previous revisions</h5>
          {[...history].map(([revisionKey, entries]) => (
            <section key={revisionKey}>
              <h6>
                {api.reviewText(entries[0]?.headSha ?? "")} (base{" "}
                {api.reviewText(entries[0]?.baseSha ?? "")})
              </h6>
              <ul>
                {entries.map((entry) => (
                  <li key={entry.id}>
                    <code>
                      {api.reviewText(entry.path)}:{entry.side}:{entry.line}
                    </code>
                    <p>{api.reviewText(entry.body)}</p>
                  </li>
                ))}
              </ul>
            </section>
          ))}
        </section>
      )}
      {historyError && <p role="status">{historyError}</p>}
      {pageCursor && (
        <button type="button" disabled={loadingOlder} onClick={() => void more()}>
          Load older comments
        </button>
      )}
    </div>
  );
}

function DiffFile({
  api,
  file,
  inline,
  stale,
  onPost,
}: {
  api: ApiClient;
  file: MergeReviewFile;
  inline: ReadonlyMap<string, DiffLineComment[]>;
  stale: boolean;
  onPost: (side: DiffSide, line: number, body: string, key: string) => Promise<void>;
}) {
  const [open, setOpen] = useState(false);
  const [selected, setSelected] = useState<{ side: DiffSide; line: number }>();
  const [body, setBody] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const receipt = useRef<{ input: string; key: string } | undefined>(undefined);
  const sanitized = api.reviewText(file.patch ?? "");
  const redactedRows = sanitized.split("\n");
  // A multi-line secret can collapse display rows. Retain the original safe
  // preview without offering anchors attached to misaligned display text.
  const aligned = redactedRows.length === (file.patch ?? "").split("\n").length;
  const rows =
    open && aligned && file.patch !== null ? unifiedDiffRows(file.patch, file.patchTruncated) : [];
  const fileComments = SIDES.flatMap((side) =>
    [...inline.values()]
      .flat()
      .filter((comment) => comment.path === file.path && comment.side === side),
  );
  const shown = new Set(
    rows.flatMap((row) =>
      SIDES.flatMap((side) =>
        row[side] === undefined ? [] : [anchorKey({ path: file.path, side, line: row[side] })],
      ),
    ),
  );
  const unshown = fileComments.filter((comment) => !shown.has(anchorKey(comment)));
  const path = api.reviewText(file.path);

  async function send() {
    if (!selected || !body.trim() || busy || stale) return;
    const payload = JSON.stringify([selected.side, selected.line, body.trim()]);
    if (receipt.current?.input !== payload)
      receipt.current = { input: payload, key: newMergeAnswerKey() };
    setError("");
    setBusy(true);
    try {
      await onPost(selected.side, selected.line, body.trim(), receipt.current.key);
      setBody("");
      setSelected(undefined);
      receipt.current = undefined;
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setBusy(false);
    }
  }

  return (
    <details onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>
        {path} ({api.reviewText(file.status)}, +{file.additions}/−{file.deletions})
      </summary>
      {file.previousPath !== undefined && <p>Previously: {api.reviewText(file.previousPath)}</p>}
      {file.patchTruncated && <p>Patch truncated.</p>}
      {file.patch === null ? (
        <p>No patch available.</p>
      ) : !open || !aligned ? (
        <pre>{sanitized}</pre>
      ) : (
        <section className="review-diff-patch" aria-label={`Diff for ${path}`}>
          {rows.map((row) => (
            <div className="review-diff-row" key={row.index}>
              <div className="review-diff-line">
                {SIDES.map((side) => {
                  const line = row[side];
                  if (line === undefined) return <span className="review-diff-gutter" key={side} />;
                  return (
                    <button
                      type="button"
                      className="review-diff-gutter"
                      key={side}
                      aria-label={`Comment on ${path} ${side} line ${line}`}
                      disabled={busy || stale}
                      onClick={() => {
                        setSelected({ side, line });
                        setBody("");
                        setError("");
                        receipt.current = undefined;
                      }}
                    >
                      {line}
                    </button>
                  );
                })}
                <code>{redactedRows[row.index] ?? ""}</code>
              </div>
              {SIDES.map((side) => {
                const line = row[side];
                if (line === undefined) return null;
                const entries = inline.get(anchorKey({ path: file.path, side, line })) ?? [];
                return (
                  <div key={side}>
                    {entries.length > 0 && (
                      <ul aria-label={`Comments on ${side} line ${line}`}>
                        {entries.map((entry) => (
                          <li key={entry.id}>{api.reviewText(entry.body)}</li>
                        ))}
                      </ul>
                    )}
                    {selected?.side === side && selected.line === line && (
                      <form
                        onSubmit={(event) => {
                          event.preventDefault();
                          void send();
                        }}
                      >
                        <label>
                          Comment on {side} line {line}
                          <textarea
                            value={body}
                            onChange={(event) => setBody(event.currentTarget.value)}
                            maxLength={2000}
                            disabled={busy}
                            required
                          />
                        </label>
                        <button type="submit" disabled={busy || stale || body.trim() === ""}>
                          Post comment
                        </button>
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => setSelected(undefined)}
                        >
                          Cancel
                        </button>
                        {error && <p role="alert">{error}</p>}
                      </form>
                    )}
                  </div>
                );
              })}
            </div>
          ))}
        </section>
      )}
      {unshown.length > 0 && open && (
        <ul aria-label="Comments outside the available patch">
          {unshown.map((comment) => (
            <li key={comment.id}>
              {comment.side} {comment.line}: {api.reviewText(comment.body)}
            </li>
          ))}
        </ul>
      )}
    </details>
  );
}
