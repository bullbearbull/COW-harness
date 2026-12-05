import { createHash } from "node:crypto";
import {
  DiffLineAnchor,
  DiffLineComment,
  EventId,
  IdempotencyKey,
  unifiedDiffRows,
} from "@cow-harness/protocol";
import type { Hono } from "hono";
import type { ThreadRow } from "../board.js";
import type { Engine } from "../engine.js";
import {
  DIFF_COMMENT_CREATED,
  listDiffComments,
  requireMergeDecision,
} from "../merge-line-comments.js";
import { notFound, ToolFailure } from "../tools/errors.js";
import { maskValue } from "../tools/redact.js";
import type { ApiEnv } from "./app.js";
import { parse, readJson } from "./input.js";

const CommentBody = DiffLineAnchor.extend({ body: DiffLineComment.shape.body });
const ROUTE = "/api/decisions/:decisionId/merge-review/comments";

export function registerMergeLineCommentRoutes(app: Hono<ApiEnv>, engine: Engine): void {
  function scope(decisionId: string, personId: string) {
    const card = engine.board.getDecision(decisionId);
    if (card === undefined) throw notFound("The decision card");
    const thread = engine.threadFor(card.threadId, personId);
    requireMergeDecision(card);
    return thread;
  }

  function requireWritableThread(thread: ThreadRow, personId: string) {
    // Audit outside the comment transaction so the rejection is not rolled back.
    engine.board.requireOpenThread(
      thread,
      { actor: { kind: "human", id: personId }, threadId: thread.id, trust: "principal" },
      "message",
    );
    if (thread.status === "failed" || thread.status === "stopped")
      throw new ToolFailure("conflict", "Reopen the thread before posting a review comment.");
  }

  app.get(ROUTE, async (c) => {
    const decisionId = c.req.param("decisionId");
    const personId = c.get("personId");
    scope(decisionId, personId);
    const before = parse(EventId.optional(), c.req.query("before"));
    const review = await engine.mergeReview(decisionId, personId).catch((error: unknown) => {
      if (
        error instanceof ToolFailure &&
        (error.error.code === "forbidden" || error.error.code === "not_found")
      )
        throw error;
      // Store-backed discussion does not depend on the host diff being readable.
      return null;
    });
    const thread = scope(decisionId, personId);
    const page = listDiffComments(engine.log, thread, decisionId, before);
    c.header("Cache-Control", "no-store");
    return c.json({
      ...page,
      liveReview: review === null ? "unavailable" : "available",
      baseSha: review?.baseSha ?? null,
      headSha: review?.currentHeadSha ?? null,
      comments: page.comments.map((comment) => ({
        ...comment,
        previousRevision:
          review === null
            ? null
            : comment.headSha !== review.currentHeadSha || comment.baseSha !== review.baseSha,
      })),
    });
  });

  app.post(ROUTE, async (c) => {
    const decisionId = c.req.param("decisionId");
    const personId = c.get("personId");
    scope(decisionId, personId);
    const input = parse(CommentBody, await readJson(c.req.raw));
    const key = parse(IdempotencyKey.optional(), c.req.header("Idempotency-Key"));
    const receiptScope = `review.diff-comment:${decisionId}`;
    const hash = createHash("sha256").update(JSON.stringify(input)).digest("hex");
    const replay = () => {
      const saved =
        key === undefined ? undefined : engine.board.findIdempotent(personId, receiptScope, key);
      if (saved === undefined) return undefined;
      if (saved.inputHash !== hash)
        throw new ToolFailure("conflict", "This idempotency key was used for a different comment.");
      return DiffLineComment.parse(saved.result);
    };
    c.header("Cache-Control", "no-store");
    // Same authored comment remains recoverable even if the host head moved.
    const saved = replay();
    if (saved !== undefined) return c.json({ comment: saved }, 201);
    requireWritableThread(scope(decisionId, personId), personId);
    const review = await engine.mergeReview(decisionId, personId).catch((error: unknown) => {
      requireWritableThread(scope(decisionId, personId), personId);
      throw error;
    });
    // Revalidate after the host reads before examining the diff or writing. No
    // asynchronous step follows this check; the receipt/write remain atomic.
    const thread = scope(decisionId, personId);
    const already = replay();
    if (already !== undefined) return c.json({ comment: already }, 201);
    requireWritableThread(thread, personId);
    if (review.baseSha !== input.baseSha || review.currentHeadSha !== input.headSha)
      throw new ToolFailure(
        "conflict",
        "The diff revision changed. Refresh before commenting.",
        true,
      );
    const matches = review.files.filter((file) => file.path === input.path);
    const file = matches[0];
    if (
      matches.length !== 1 ||
      file?.patch == null ||
      !unifiedDiffRows(file.patch, file.patchTruncated).some(
        (row) => row[input.side] === input.line,
      )
    ) {
      throw new ToolFailure("invalid_input", "That line is not available in this revision's diff.");
    }
    const comment = engine.log.transaction(() => {
      const line = engine.log.append({
        projectId: thread.projectId,
        threadId: thread.id,
        type: DIFF_COMMENT_CREATED,
        actor: { kind: "human", id: personId },
        trust: "principal",
        payload: { ...input, body: maskValue(input.body), decisionId },
      });
      const result = DiffLineComment.parse({
        id: line.id,
        authorId: personId,
        ts: line.ts,
        ...line.payload,
      });
      if (key !== undefined) engine.board.saveIdempotent(personId, receiptScope, key, hash, result);
      return result;
    });
    return c.json({ comment }, 201);
  });
}
