import { z } from "zod";
import { GitSha, Timestamp } from "./common.js";
import { ActorId, DecisionId, EventId } from "./ids.js";

export const DiffSide = z.enum(["old", "new"]);
export type DiffSide = z.infer<typeof DiffSide>;

export const DiffLineAnchor = z.strictObject({
  baseSha: GitSha,
  headSha: GitSha,
  path: z.string().min(1).max(4096),
  side: DiffSide,
  line: z.number().int().positive().max(2_147_483_647),
});
export type DiffLineAnchor = z.infer<typeof DiffLineAnchor>;

export const DiffLineComment = DiffLineAnchor.extend({
  id: EventId,
  decisionId: DecisionId,
  authorId: ActorId,
  ts: Timestamp,
  body: z.string().trim().min(1).max(2000),
});
export type DiffLineComment = z.infer<typeof DiffLineComment>;

export interface UnifiedDiffRow {
  index: number;
  text: string;
  old?: number;
  new?: number;
}

const HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(?:\s.*)?$/u;

/** Only actual lines inside a unified hunk have coordinates; a truncated tail never does. */
export function unifiedDiffRows(patch: string, truncated: boolean): UnifiedDiffRow[] {
  const lines = patch.split("\n");
  const last = lines.length - 1;
  if (lines[last] === "") lines.pop();
  let hunk: { old: number; new: number; oldLeft: number; newLeft: number } | undefined;
  return lines.map((text, index): UnifiedDiffRow => {
    const row = { index, text };
    if (index === last && truncated && !patch.endsWith("\n")) return row;
    const header = HEADER.exec(text);
    if (header) {
      const old = Number(header[1]);
      const next = Number(header[3]);
      const oldLeft = Number(header[2] ?? 1);
      const newLeft = Number(header[4] ?? 1);
      const values = [old, next, oldLeft, newLeft, old + oldLeft, next + newLeft];
      hunk =
        values.every((value) => Number.isSafeInteger(value) && value <= 2_147_483_647) &&
        (old > 0 || oldLeft === 0) &&
        (next > 0 || newLeft === 0)
          ? { old, new: next, oldLeft, newLeft }
          : undefined;
      return row;
    }
    if (hunk === undefined || text === "\\ No newline at end of file") return row;
    const onOld = text[0] === "-" || text[0] === " ";
    const onNew = text[0] === "+" || text[0] === " ";
    if ((!onOld && !onNew) || (onOld && hunk.oldLeft === 0) || (onNew && hunk.newLeft === 0)) {
      hunk = undefined;
      return row;
    }
    const anchored: UnifiedDiffRow = {
      ...row,
      ...(onOld ? { old: hunk.old++ } : {}),
      ...(onNew ? { new: hunk.new++ } : {}),
    };
    if (onOld) hunk.oldLeft--;
    if (onNew) hunk.newLeft--;
    return anchored;
  });
}
