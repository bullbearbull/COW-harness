import { DecisionRequestShape, DiffLineComment } from "@cow-harness/protocol";
import type { DecisionRow, ThreadRow } from "./board.js";
import type { EventLog } from "./events/log.js";
import { notFound, ToolFailure } from "./tools/errors.js";
import { maskValue } from "./tools/redact.js";

export const DIFF_COMMENT_CREATED = "decision.diff_comment_created";
const PAGE_SIZE = 25;
// Git paths are relative. A leading slash reserves a display-only namespace
// in the existing path field, without risking an inline path collision.
export const UNATTACHED_PATH_PREFIX = "/<SECRET>/";
const MAX_COMMENT_PATH = DiffLineComment.shape.path.maxLength ?? 4096;

export function maskDiffCommentPath(path: string, alreadyRedacted = false): string {
  const marked = path.startsWith(UNATTACHED_PATH_PREFIX);
  const label = marked ? path.slice(UNATTACHED_PATH_PREFIX.length) : path;
  const visible = maskValue(label);
  if (!marked && !alreadyRedacted && visible === path) return path;
  return (
    UNATTACHED_PATH_PREFIX +
    (visible.length + UNATTACHED_PATH_PREFIX.length <= MAX_COMMENT_PATH ? visible : "<SECRET>")
  );
}

export function requireMergeDecision(card: DecisionRow | undefined) {
  if (card === undefined) throw notFound("The decision card");
  const request = DecisionRequestShape.safeParse(card.request);
  if (!request.success || request.data.action?.type !== "pr.merge")
    throw notFound("The merge review");
  return request.data.action;
}

/** The thread and decision must already have been checked against the caller. */
export function listDiffComments(
  log: EventLog,
  thread: Pick<ThreadRow, "id" | "projectId">,
  decisionId: string,
  before?: string,
) {
  const anchor = before === undefined ? undefined : log.get(before);
  if (
    before !== undefined &&
    (anchor === undefined ||
      anchor.line.project !== thread.projectId ||
      anchor.line.thread !== thread.id ||
      anchor.line.type !== DIFF_COMMENT_CREATED ||
      anchor.line.payload.decisionId !== decisionId)
  ) {
    throw new ToolFailure("invalid_input", "The cursor is not in this decision's comments.");
  }
  const rows = log.list({
    projectId: thread.projectId,
    threadId: thread.id,
    decisionId,
    types: [DIFF_COMMENT_CREATED],
    ...(anchor === undefined ? {} : { beforeSeq: anchor.seq }),
    latest: PAGE_SIZE + 1,
  });
  const shown = rows.slice(-PAGE_SIZE);
  return {
    comments: shown.map(({ line }) =>
      DiffLineComment.parse({
        id: line.id,
        authorId: line.actor.id,
        ts: line.ts,
        ...line.payload,
      }),
    ),
    nextCursor: rows.length > PAGE_SIZE ? (shown[0]?.line.id ?? null) : null,
  };
}
