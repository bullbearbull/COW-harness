import { z } from "zod";
import type { Board, IssueFilter, IssueRow } from "../board.js";
import { ToolFailure } from "../tools/errors.js";
import { parse } from "./input.js";

const PositiveInteger = z
  .string()
  .regex(/^[1-9]\d*$/)
  .transform(Number)
  .pipe(z.number().int());
const Cursor = z.string().min(1).max(530);

export function pageLimit(value: string | undefined): number {
  return value === undefined ? 50 : Math.min(200, parse(PositiveInteger, value));
}

/** Uses a stable row key rather than a position that can change between requests. */
export function pageRows<T>(
  rows: readonly T[],
  parameters: { cursor?: string; limit?: string },
  key: (row: T) => string,
): { rows: T[]; nextCursor: string | null } {
  const limit = pageLimit(parameters.limit);
  let start = 0;
  if (parameters.cursor !== undefined) {
    const cursor = parse(Cursor, parameters.cursor);
    const index = rows.findIndex((row) => key(row) === cursor);
    if (index === -1) throw new ToolFailure("invalid_input", "The cursor is not in this list.");
    start = index + 1;
  }
  const end = start + limit;
  const last = rows[end - 1];
  return {
    rows: rows.slice(start, end),
    nextCursor: end < rows.length && last !== undefined ? key(last) : null,
  };
}

export function pageIssues(
  board: Board,
  projectId: string,
  parameters: { cursor?: string; limit?: string },
  filter: IssueFilter,
): { rows: IssueRow[]; nextCursor: number | null } {
  const limit = pageLimit(parameters.limit);
  const cursor =
    parameters.cursor === undefined ? undefined : parse(PositiveInteger, parameters.cursor);
  const rows = board.listIssues(projectId, { ...filter, limit, cursor });
  const last = rows.at(-1);
  const more =
    last !== undefined &&
    rows.length === limit &&
    board.listIssues(projectId, { ...filter, limit: 1, cursor: last.number }).length > 0;
  return { rows, nextCursor: more ? last.number : null };
}
