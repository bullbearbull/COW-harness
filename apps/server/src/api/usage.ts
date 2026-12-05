import { EventId } from "@cow-harness/protocol";
import { and, desc, eq, lt, or, type SQL, sql } from "drizzle-orm";
import type { Hono } from "hono";
import { z } from "zod";
import { event } from "../db/schema.js";
import type { Engine } from "../engine.js";
import type { ModelErrorKind } from "../models/connector.js";
import { ToolFailure } from "../tools/errors.js";
import { maskValue } from "../tools/redact.js";
import type { ApiEnv } from "./app.js";
import { parse } from "./input.js";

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
// The event identifier is already public to this project. Unlike the database
// sequence, it does not expose global ordering or the volume of other projects.
const Cursor = z
  .string()
  .regex(/^v1\.[A-Za-z0-9_-]{40}$/u)
  .transform((cursor) => {
    const raw = cursor.slice(3);
    const bytes = Buffer.from(raw, "base64url");
    return bytes.toString("base64url") === raw ? bytes.toString("utf8") : "";
  })
  .pipe(EventId);

function encodeCursor(id: string): string {
  return `v1.${Buffer.from(id, "utf8").toString("base64url")}`;
}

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
function identifier(field: "modelName" | "provider" | "errorKind") {
  const jsonPath = `$.${field}`;
  const value = sql`json_extract(${event.payload}, ${jsonPath})`;
  return sql<string | null>`CASE WHEN json_type(${event.payload}, ${jsonPath}) = 'text'
    AND length(${value}) BETWEEN 1 AND 128 THEN ${value} ELSE NULL END`;
}
const model = identifier("modelName");
const provider = identifier("provider");
function total(field: "inputTokens" | "outputTokens" | "costUsd") {
  const jsonPath = `$.${field}`;
  const value = sql`json_extract(${event.payload}, ${jsonPath})`;
  return sql<number | null>`SUM(CASE WHEN NOT COALESCE(${failed}, 0)
    AND json_type(${event.payload}, ${jsonPath}) IN ('integer','real')
    AND ${value} BETWEEN 0 AND 1e15 THEN CAST(${value} AS REAL) ELSE NULL END)`;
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

export function registerUsageRoutes(app: Hono<ApiEnv>, engine: Engine): void {
  const db = engine.database.db;

  app.get("/api/projects/:projectId/usage", (c) => {
    const project = engine.requireMember(c.req.param("projectId"), c.get("personId"));
    const { from, to, start, end } = period(c.req.query(), engine.clock.now());
    const rows = db
      .select({
        model,
        provider,
        calls: sql<number>`COUNT(*)`,
        inputTokens: total("inputTokens"),
        outputTokens: total("outputTokens"),
        costUsd: total("costUsd"),
        errors: sql<number>`SUM(CASE WHEN ${failed} THEN 1 ELSE 0 END)`,
      })
      .from(event)
      .where(
        and(
          modelScope(project.id),
          timeRange(start / 1000, end / 1000),
          sql`${model} IS NOT NULL`,
          or(failed, sql`json_type(${event.payload}, '$.step') IN ('integer','real')`),
        ),
      )
      .groupBy(model, provider)
      .orderBy(model, provider)
      .all()
      .map((row) => ({
        ...row,
        model: displayIdentifier(row.model),
        provider: displayIdentifier(row.provider),
      }));
    c.header("Cache-Control", "no-store");
    return c.json({ from, to, rows });
  });

  app.get("/api/projects/:projectId/usage/errors", (c) => {
    const project = engine.requireMember(c.req.param("projectId"), c.get("personId"));
    const { from, to, start, end } = period(c.req.query(), engine.clock.now());
    const limit = parse(PageSize.optional(), c.req.query("limit")) ?? 25;
    const cursor = parse(Cursor.optional(), c.req.query("cursor"));
    const errorScope = and(modelScope(project.id), failed);
    const bounds = timeRange(start / 1000, end / 1000);
    const anchor =
      cursor === undefined
        ? undefined
        : db
            .select({ ts: timestamp, seq: event.seq })
            .from(event)
            .where(and(errorScope, bounds, eq(event.id, cursor)))
            .get();
    if (cursor !== undefined && anchor === undefined)
      throw new ToolFailure(
        "invalid_input",
        "This error cursor is not in the selected usage period.",
      );
    const readPage = (size: number, boundary: SQL | undefined, tied = false) =>
      db
        .select({ id: event.id, ts: event.ts, model, provider, kind: identifier("errorKind") })
        .from(event)
        .where(and(errorScope, boundary))
        .orderBy(...(tied ? [desc(event.seq)] : [desc(timestamp), desc(event.seq)]))
        .limit(size)
        .all();
    // Split the keyset into two index ranges rather than sorting the union
    // of an OR: tied timestamps seek by seq, then earlier timestamps by date.
    const rows =
      anchor === undefined
        ? readPage(limit + 1, bounds)
        : readPage(
            limit + 1,
            and(sql`${timestamp} = ${anchor.ts}`, lt(event.seq, anchor.seq)),
            true,
          );
    if (anchor !== undefined && rows.length <= limit) {
      rows.push(...readPage(limit + 1 - rows.length, timeRange(start / 1000, anchor.ts)));
    }
    const hasMore = rows.length > limit;
    if (hasMore) rows.pop();
    const last = rows.at(-1);
    const nextCursor = hasMore && last !== undefined ? encodeCursor(last.id) : null;
    const errors = rows.map(({ ts, model, provider, kind }) => {
      const code =
        kind !== null && Object.hasOwn(ERROR_TEXT, kind) ? (kind as ModelErrorKind) : "other";
      return {
        ts,
        model: displayIdentifier(model),
        provider: displayIdentifier(provider),
        code,
        // A fixed summary is safe even if upstream used an unknown credential
        // format or included a prompt in free-form error text.
        message: maskValue(ERROR_TEXT[code]),
      };
    });
    c.header("Cache-Control", "no-store");
    return c.json({
      from,
      to,
      errors,
      nextCursor,
    });
  });
}
