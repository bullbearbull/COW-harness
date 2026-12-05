import { and, eq, lt, lte, or, type SQLWrapper } from "drizzle-orm";

export const INBOX_KINDS = ["mention", "decision", "blocked_session"] as const;
export type InboxKind = (typeof INBOX_KINDS)[number];

export interface InboxSortKey {
  createdAt: string;
  kind: InboxKind;
  id: string;
}

export interface InboxPageQuery {
  boundary: InboxSortKey | undefined;
  take: number;
}

/** Timestamp, kind and ID are all descending, as in the public v1 cursor. */
export function compareInbox(a: InboxSortKey, b: InboxSortKey): number {
  return (
    b.createdAt.localeCompare(a.createdAt) ||
    INBOX_KINDS.indexOf(a.kind) - INBOX_KINDS.indexOf(b.kind) ||
    b.id.localeCompare(a.id)
  );
}

/** Restrict a source whose kind is constant to rows after the global boundary. */
export function afterInboxBoundary(
  kind: InboxKind,
  createdAt: SQLWrapper,
  id: SQLWrapper,
  boundary: InboxSortKey | undefined,
) {
  if (boundary === undefined) return undefined;
  const kindOrder = INBOX_KINDS.indexOf(kind) - INBOX_KINDS.indexOf(boundary.kind);
  if (kindOrder < 0) return lt(createdAt, boundary.createdAt);
  if (kindOrder > 0) return lte(createdAt, boundary.createdAt);
  return or(
    lt(createdAt, boundary.createdAt),
    and(eq(createdAt, boundary.createdAt), lt(id, boundary.id)),
  );
}

/** Merge independently ordered sources without enriching lookahead or unreturned rows. */
export function mergeInbox<Row extends InboxSortKey>(
  sources: readonly (readonly Row[])[],
  take: number,
): Row[] {
  const heads = sources.map(() => 0);
  const rows: Row[] = [];
  while (rows.length < take) {
    let best: Row | undefined;
    let index = -1;
    for (const [i, source] of sources.entries()) {
      const candidate = source[heads[i] ?? 0];
      if (candidate !== undefined && (best === undefined || compareInbox(candidate, best) < 0)) {
        best = candidate;
        index = i;
      }
    }
    if (best === undefined) break;
    rows.push(best);
    heads[index] = (heads[index] ?? 0) + 1;
  }
  return rows;
}
