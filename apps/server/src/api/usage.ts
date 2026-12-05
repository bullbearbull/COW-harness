import { and, asc, desc, eq, gt, inArray, or, type SQL, sql } from "drizzle-orm";
import type { Hono } from "hono";
import { z } from "zod";
import { event } from "../db/schema.js";
import type { Engine } from "../engine.js";
import type { ModelErrorKind } from "../models/connector.js";
import { PROJECT_USAGE_ROW_LIMIT } from "../models/usage-limits.js";
import { notFound, ToolFailure } from "../tools/errors.js";
import { maskValue } from "../tools/redact.js";
import type { ApiEnv } from "./app.js";
import { parse } from "./input.js";
import { usageErrorCursors } from "./usage-error-cursor.js";
import {
  displayNonModelError,
  NON_MODEL_ERROR_EVENTS,
  nonModelErrorCode,
  nonModelSource,
  UsageErrorSource,
} from "./usage-error-source.js";
import { sessionUsageCursors } from "./usage-session-cursor.js";

export { PROJECT_USAGE_ROW_LIMIT } from "../models/usage-limits.js";

const SESSION_SCAN_FACTOR = 4;
const DAY_MS = 24 * 60 * 60 * 1000;
const PERIOD = z.iso
  .datetime()
  .refine(
    (value) => /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/u.test(value),
    "Use a UTC ISO timestamp with seconds and optional milliseconds.",
  );
const PageSize = z
  .string()
  .regex(/^[1-9]\d{0,2}$/u)
  .transform(Number)
  .pipe(z.number().max(100));
const ERROR_TEXT: Record<ModelErrorKind, string> = {
  auth: "The provider rejected authentication.",
  rate_limit: "The provider rate limit was reached.",
  timeout: "The model call timed out or was canceled.",
  provider: "The model provider was unavailable or failed.",
  request: "The provider rejected the model request.",
  plan_quota: "The model plan quota was reached.",
  plan_preset_disabled: "The model plan preset is not enabled.",
  other: "The model call failed.",
};

function period(query: { from?: string; to?: string }, now: number) {
  const { from, to } = query;
  if ((from === undefined) !== (to === undefined))
    throw new ToolFailure("invalid_input", "Supply both from and to, or neither.");
  const end = to === undefined ? now : Date.parse(parse(PERIOD, to));
  const start = from === undefined ? end - 7 * DAY_MS : Date.parse(parse(PERIOD, from));
  if (!(end > start) || end - start > 90 * DAY_MS)
    throw new ToolFailure(
      "invalid_input",
      "The usage period must be positive and no longer than 90 days.",
    );
  return { from: new Date(start).toISOString(), to: new Date(end).toISOString(), start, end };
}

// Project only call metadata from SQLite. Raw event JSON, error messages,
// snapshots, request/response bodies and HTTP metadata never leave the store.
const timestamp = sql<number>`unixepoch(${event.ts}, 'subsec')`;
const failed = sql`json_type(${event.payload}, '$.error') = 'text'`;
function identifier(field: "modelName" | "provider" | "errorKind" | "role") {
  const jsonPath = `$.${field}`;
  const value = sql`json_extract(${event.payload}, ${jsonPath})`;
  return sql<string | null>`CASE WHEN json_type(${event.payload}, ${jsonPath}) = 'text'
    AND length(${value}) BETWEEN 1 AND 128 THEN ${value} ELSE NULL END`;
}
const model = identifier("modelName");
const provider = identifier("provider");
function measurement(field: "inputTokens" | "outputTokens" | "costUsd") {
  const jsonPath = `$.${field}`;
  const value = sql`json_extract(${event.payload}, ${jsonPath})`;
  return sql<number | null>`CASE WHEN NOT COALESCE(${failed}, 0)
    AND json_type(${event.payload}, ${jsonPath}) IN ('integer','real')
    AND ${value} BETWEEN 0 AND 1e15 THEN CAST(${value} AS REAL) ELSE NULL END`;
}
function displayIdentifier(value: string | null): string {
  if (value === null || /[\p{Cc}\p{Bidi_Control}\p{Zl}\p{Zp}]/u.test(value)) return "Unknown";
  return maskValue(value);
}
function modelScope(projectId: string) {
  return and(eq(event.projectId, projectId), sql`${event.type} = 'model.turn'`);
}

function timeRange(startSeconds: number, endSeconds: number): SQL {
  return sql`${timestamp} >= ${startSeconds} AND ${timestamp} < ${endSeconds}`;
}

interface UsageMetrics {
  inputTokens: number | null;
  outputTokens: number | null;
  costUsd: number | null;
}
const metrics = {
  inputTokens: measurement("inputTokens"),
  outputTokens: measurement("outputTokens"),
  costUsd: measurement("costUsd"),
};
const validCall = sql<number>`CASE WHEN ${failed}
  OR json_type(${event.payload}, '$.step') IN ('integer','real') THEN 1 ELSE 0 END`;
const failureFlag = sql<number>`COALESCE(${failed}, 0)`;

function fixedError(kind: string | null) {
  const code =
    kind !== null && Object.hasOwn(ERROR_TEXT, kind) ? (kind as ModelErrorKind) : "other";
  return { code, message: maskValue(ERROR_TEXT[code]) };
}

function sum(left: number | null, right: number | null): number | null {
  return right === null ? left : (left ?? 0) + right;
}

function compare(left: string | null, right: string | null): number {
  if (left === right) return 0;
  if (left === null) return -1;
  if (right === null) return 1;
  return left < right ? -1 : 1;
}

export function registerUsageRoutes(app: Hono<ApiEnv>, engine: Engine): void {
  const db = engine.database.db;
  const sessionCursors = sessionUsageCursors();
  const errorCursors = usageErrorCursors();

  app.get("/api/projects/:projectId/usage", (c) => {
    const project = engine.requireMember(c.req.param("projectId"), c.get("personId"));
    const { from, to, start, end } = period(c.req.query(), engine.clock.now());
    // Bound the indexed raw model.turn scan before filtering or grouping. A
    // narrower date selection can recover the omitted, older part.
    const candidates = db
      .select({ model, provider, ...metrics, failed: failureFlag, valid: validCall })
      .from(event)
      .where(and(modelScope(project.id), timeRange(start / 1000, end / 1000)))
      .orderBy(desc(timestamp), desc(event.seq))
      .limit(PROJECT_USAGE_ROW_LIMIT + 1)
      .all();
    const truncated = candidates.length > PROJECT_USAGE_ROW_LIMIT;
    if (truncated) candidates.pop();

    const grouped = new Map<
      string,
      UsageMetrics & { model: string; provider: string | null; calls: number; errors: number }
    >();
    for (const row of candidates) {
      if (row.model === null || row.valid === 0) continue;
      const key = JSON.stringify([row.model, row.provider]);
      const entry = grouped.get(key) ?? {
        model: row.model,
        provider: row.provider,
        calls: 0,
        errors: 0,
        inputTokens: null,
        outputTokens: null,
        costUsd: null,
      };
      entry.calls++;
      entry.errors += row.failed;
      entry.inputTokens = sum(entry.inputTokens, row.inputTokens);
      entry.outputTokens = sum(entry.outputTokens, row.outputTokens);
      entry.costUsd = sum(entry.costUsd, row.costUsd);
      grouped.set(key, entry);
    }
    const rows = [...grouped.values()]
      .sort((a, b) => compare(a.model, b.model) || compare(a.provider, b.provider))
      .map((row) => ({
        ...row,
        model: displayIdentifier(row.model),
        provider: displayIdentifier(row.provider),
      }));
    c.header("Cache-Control", "no-store");
    return c.json({ from, to, rows, truncated });
  });

  app.get("/api/sessions/:sessionId/usage", (c) => {
    // Same session → issue → owner check as the existing board reads.
    const session = engine.board.getSession(c.req.param("sessionId"));
    if (session === undefined) throw notFound("The session");
    const issue = engine.board.getIssue(session.issueId);
    if (issue === undefined) throw notFound("The issue");
    const project = engine.requireMember(issue.projectId, c.get("personId"));
    const limit = parse(PageSize.optional(), c.req.query("limit")) ?? 25;
    const token = c.req.query("cursor");
    const start = sql`${timestamp} >= ${Date.parse(session.createdAt) / 1000}`;
    const scope = and(
      modelScope(project.id),
      session.finalizedAt === null
        ? undefined
        : sql`${timestamp} <= ${Date.parse(session.finalizedAt) / 1000}`,
    );
    const anchor =
      token === undefined
        ? undefined
        : db
            .select({ ts: timestamp, seq: event.seq })
            .from(event)
            .where(
              and(scope, start, eq(event.id, sessionCursors.decode(token, project.id, session.id))),
            )
            .get();
    if (token !== undefined && anchor === undefined)
      throw new ToolFailure(
        "invalid_input",
        "Invalid session usage cursor. Reopen the session to refresh.",
      );

    // The existing session linkage lives in JSON, with no session index.
    // Scan only an indexed and bounded candidate prefix, which may be sparse.
    // No sibling row metadata is returned, even in an empty page's cursor.
    const matches = sql<number>`CASE WHEN ${event.actorKind} = 'worker'
      AND ${event.actorId} = ${session.workerId}
      AND json_extract(${event.payload}, '$.refs.sessionId') = ${session.id}
      AND json_extract(${event.payload}, '$.refs.issueId') = ${issue.id}
      THEN 1 ELSE 0 END`;
    const read = (size: number, boundary?: SQL, tied = false) =>
      db
        .select({
          id: event.id,
          ts: event.ts,
          model,
          role: identifier("role"),
          kind: identifier("errorKind"),
          ...metrics,
          failed: failureFlag,
          valid: validCall,
          matches,
        })
        .from(event)
        .where(and(scope, boundary))
        .orderBy(...(tied ? [asc(event.seq)] : [asc(timestamp), asc(event.seq)]))
        .limit(size)
        .all();
    const budget = limit * SESSION_SCAN_FACTOR;
    const candidates =
      anchor === undefined
        ? read(budget + 1, start)
        : read(budget + 1, and(sql`${timestamp} = ${anchor.ts}`, gt(event.seq, anchor.seq)), true);
    if (anchor !== undefined && candidates.length <= budget)
      candidates.push(...read(budget + 1 - candidates.length, sql`${timestamp} > ${anchor.ts}`));

    const rows = [];
    let consumed = 0;
    let lastId: string | undefined;
    for (const row of candidates) {
      if (consumed === budget || rows.length === limit) break;
      consumed++;
      lastId = row.id;
      if (row.matches === 0 || row.valid === 0) continue;
      rows.push({
        id: row.id,
        ts: row.ts,
        model: displayIdentifier(row.model),
        role: displayIdentifier(row.role),
        inputTokens: row.inputTokens,
        outputTokens: row.outputTokens,
        costUsd: row.costUsd,
        failed: row.failed !== 0,
        error: row.failed !== 0 ? fixedError(row.kind) : null,
      });
    }
    const nextCursor =
      consumed < candidates.length && lastId !== undefined
        ? sessionCursors.encode(lastId, project.id, session.id)
        : null;
    c.header("Cache-Control", "no-store");
    return c.json({ rows, nextCursor });
  });

  app.get("/api/projects/:projectId/usage/errors", (c) => {
    const project = engine.requireMember(c.req.param("projectId"), c.get("personId"));
    const query = c.req.query();
    const source = parse(UsageErrorSource.optional(), query.source);
    const cursor =
      query.cursor === undefined
        ? undefined
        : errorCursors.decode(query.cursor, project.id, source);
    const requested =
      cursor !== undefined && query.from === undefined && query.to === undefined ? cursor : query;
    const { from, to, start, end } = period(requested, engine.clock.now());
    const invalidCursor = () =>
      new ToolFailure("invalid_input", "This error cursor is not in the selected usage period.");
    if (cursor !== undefined && (cursor.from !== from || cursor.to !== to)) throw invalidCursor();
    const limit = parse(PageSize.optional(), query.limit) ?? 25;
    const modelErrors = and(modelScope(project.id), failed);
    const nonModelErrors = and(
      eq(event.projectId, project.id),
      inArray(event.type, NON_MODEL_ERROR_EVENTS),
      source === undefined
        ? sql`${nonModelSource} IS NOT NULL`
        : eq(nonModelSource, source === "model" ? "" : source),
    );
    const includeModel = source === undefined || source === "model";
    const includeOther = source !== "model";
    const bounds = timeRange(start / 1000, end / 1000);
    const anchor =
      cursor === undefined
        ? undefined
        : db
            .select({ ts: timestamp, seq: event.seq })
            .from(event)
            .where(
              and(
                eq(event.projectId, project.id),
                bounds,
                eq(event.id, cursor.id),
                includeModel && includeOther
                  ? or(modelErrors, nonModelErrors)
                  : includeModel
                    ? modelErrors
                    : nonModelErrors,
              ),
            )
            .get();
    if (cursor !== undefined && anchor === undefined) throw invalidCursor();

    const readModel = (size: number, boundary: SQL, tied = false) =>
      db
        .select({
          id: event.id,
          ts: event.ts,
          time: timestamp,
          seq: event.seq,
          model,
          provider,
          kind: identifier("errorKind"),
        })
        .from(event)
        .where(and(modelErrors, boundary))
        .orderBy(...(tied ? [desc(event.seq)] : [desc(timestamp), desc(event.seq)]))
        .limit(size)
        .all();
    // Keep the model-only expression index and its two range seeks. Other
    // events have no timestamp expression index. The project range and period
    // remain bounded, and only the top page of each stream leaves SQLite.
    const models = !includeModel
      ? []
      : anchor === undefined
        ? readModel(limit + 1, bounds)
        : readModel(
            limit + 1,
            sql`${timestamp} = ${anchor.ts} AND ${event.seq} < ${anchor.seq}`,
            true,
          );
    if (includeModel && anchor !== undefined && models.length <= limit) {
      models.push(...readModel(limit + 1 - models.length, timeRange(start / 1000, anchor.ts)));
    }
    const other = !includeOther
      ? []
      : db
          .select({
            id: event.id,
            ts: event.ts,
            time: timestamp,
            seq: event.seq,
            source: nonModelSource,
            code: nonModelErrorCode,
          })
          .from(event)
          .where(
            and(
              nonModelErrors,
              bounds,
              anchor === undefined
                ? undefined
                : or(
                    sql`${timestamp} < ${anchor.ts}`,
                    sql`${timestamp} = ${anchor.ts} AND ${event.seq} < ${anchor.seq}`,
                  ),
            ),
          )
          .orderBy(desc(timestamp), desc(event.seq))
          .limit(limit + 1)
          .all();
    const rows = [
      ...models.map((item) => ({
        id: item.id,
        time: item.time,
        seq: item.seq,
        error: {
          ts: item.ts,
          source: "model" as const,
          model: displayIdentifier(item.model),
          provider: displayIdentifier(item.provider),
          ...fixedError(item.kind),
        },
      })),
      ...other.flatMap((item) =>
        item.source === null
          ? []
          : [
              {
                id: item.id,
                time: item.time,
                seq: item.seq,
                error: {
                  ts: item.ts,
                  source: item.source,
                  model: null,
                  provider: null,
                  ...displayNonModelError(item.source, item.code),
                },
              },
            ],
      ),
    ].sort((left, right) => right.time - left.time || right.seq - left.seq);
    const page = rows.slice(0, limit);
    const last = page.at(-1);
    const nextCursor =
      rows.length > limit && last !== undefined
        ? errorCursors.encode(last.id, from, to, project.id, source)
        : null;
    c.header("Cache-Control", "no-store");
    return c.json({ from, to, errors: page.map(({ error }) => error), nextCursor });
  });
}
