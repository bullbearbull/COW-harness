import { DecisionRequestShape, DiffLineComment } from "@cow-harness/protocol";
import type { DecisionRow, ThreadRow } from "./board.js";
import type { EventLog } from "./events/log.js";
import { notFound, ToolFailure } from "./tools/errors.js";

export const DIFF_COMMENT_CREATED = "decision.diff_comment_created";
const PAGE_SIZE = 25;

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
