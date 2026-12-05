import { ErrorCode } from "@cow-harness/protocol";
import { type SQL, sql } from "drizzle-orm";
import { z } from "zod";
import { event } from "../db/schema.js";
import { maskValue } from "../tools/redact.js";

export const UsageErrorSource = z.enum(["model", "worker_tool", "repository_host", "board_engine"]);
export type NonModelSource = Exclude<z.infer<typeof UsageErrorSource>, "model">;

const BOARD_FAILURES = [
  "thread.work_rejected",
  "thread.lifecycle_rejected",
  "session.start_rejected",
  "session.start_unknown",
  "session.prompt_rejected",
  "session.prompt_unknown",
  "issue.recovery_cleanup_failed",
  "session.finalize_failed",
  "session.cleanup_failed",
  "session.terminal_record_failed",
];
const DECISION_FAILURES = ["decision.no_effect", "decision.result_unknown", "decision.refused"];
const PULL_FAILURES = ["issue.pull_open_refused", "issue.pull_open_unknown"];
const sqlList = (types: readonly string[]) =>
  sql.join(
    types.map((type) => sql`${type}`),
    sql`, `,
  );
const sourceEvents: Record<NonModelSource, readonly string[]> = {
  worker_tool: ["tool.result", "session.tool_failure_observed"],
  repository_host: [
    "tool.result",
    "session.push_deferred",
    ...PULL_FAILURES,
    "decision.result_unknown",
    "decision.no_effect",
  ],
  board_engine: [
    "tool.result",
    "issue.mention_dispatched",
    ...BOARD_FAILURES,
    ...DECISION_FAILURES,
  ],
};
const typedCode = sql<string | null>`json_extract(${event.payload}, '$.result.error.code')`;
const kind = sql`json_extract(${event.payload}, '$.reason')`;
const mentionStatus = sql`json_extract(${event.payload}, '$.status')`;
const tool = sql`json_extract(${event.payload}, '$.tool')`;
// A durable failure and the tool result can describe the same call. The join
// is against one project-scoped, indexed receipt scan shared by all streams,
// never a correlated project scan for every result row.
const priorReceipt = sql`(COALESCE("usage_receipts"."first_seq" < ${event.seq}, 0)
  AND COALESCE(${tool}, '') IN ('decision_execute','pr_open'))`;
const typedFailure = sql`${event.type} = 'tool.result'
  AND json_type(${event.payload}, '$.result.ok') = 'false'
  AND json_type(${event.payload}, '$.result.error') = 'object'
  AND NOT ${priorReceipt}`;
const decisionCode = sql<string | null>`json_extract(${event.payload}, '$.code')`;

// Only use existing structured evidence. A failed repo-facing tool may
// instead be rejected by Board policy before reaching any external service.
// Reserve that source for provider-shaped failures on known host operations;
// ambiguous internal runner errors stay under Board / engine. Untyped
// unknown decision effects also stay there: they can be remote branch
// deletes or external messages and the event alone does not distinguish.
const nonModelSource: SQL<NonModelSource | null> = sql`CASE
  WHEN ${event.actorKind} = 'worker' AND (
    (${event.type} = 'session.tool_failure_observed' AND json_type(${event.payload}, '$.passed') = 'false')
    OR (${typedFailure})
  ) OR (${typedFailure} AND ${tool} = 'checks_run' AND ${typedCode} IN ('upstream','timeout'))
  THEN 'worker_tool'
  WHEN (
    (${typedFailure}
      AND ${tool} IN ('repo_branch_verify','pr_open','pr_link_issue','pr_status')
      AND ${typedCode} IN ('upstream','timeout','limit','not_found')
      AND COALESCE(json_extract(${event.payload}, '$.result.error.message'), '') <> 'The engine could not run this tool.')
    OR (${event.type} = 'session.push_deferred' AND ${kind} = 'push_not_confirmed')
    OR ${event.type} IN (${sqlList(PULL_FAILURES)})
    OR (${event.type} = 'decision.result_unknown' AND ${kind} = 'merge_outcome_unknown'
      AND json_type(${event.payload}, '$.adapterMessage') = 'text')
    OR (${event.type} = 'decision.no_effect'
      AND json_type(${event.payload}, '$.retryable') IN ('true','false')
      AND ${decisionCode} IN (${sqlList(ErrorCode.options)}))
  ) THEN 'repository_host'
  WHEN (${typedFailure})
    OR (${event.type} = 'issue.mention_dispatched' AND ${mentionStatus} IN ('failed','denied','unknown'))
    OR ${event.type} IN (${sqlList([...BOARD_FAILURES, ...DECISION_FAILURES])})
  THEN 'board_engine'
  ELSE NULL END`;

const suggestedCode = sql<string | null>`CASE
  WHEN (${typedFailure}) THEN ${typedCode}
  WHEN ${event.type} IN (${sqlList(DECISION_FAILURES)}) THEN ${decisionCode}
  WHEN ${event.type} = 'issue.mention_dispatched' THEN json_extract(${event.payload}, '$.error.code')
  WHEN ${event.type} IN ('thread.work_rejected','thread.lifecycle_rejected','session.prompt_rejected') THEN 'conflict'
  ELSE NULL END`;

/** Only project an allowlisted code, never raw message text, input, output, or paths. */
const nonModelErrorCode: SQL<string | null> = sql`CASE WHEN ${suggestedCode} IN
  (${sqlList(ErrorCode.options)}) THEN ${suggestedCode} ELSE NULL END`;

interface NonModelUsageErrorRow {
  id: string;
  ts: string;
  time: number;
  seq: number;
  source: NonModelSource;
  code: string | null;
}

export function nonModelUsageErrorQuery({
  projectId,
  source,
  limit,
  start,
  end,
  anchor,
  anchorId,
}: {
  projectId: string;
  source: NonModelSource | undefined;
  limit: number;
  start: number;
  end: number;
  anchor?: { ts: number; seq: number };
  anchorId?: string;
}): SQL<NonModelUsageErrorRow> {
  const timestamp = sql`unixepoch(${event.ts}, 'subsec')`;
  const sources = source === undefined ? (Object.keys(sourceEvents) as NonModelSource[]) : [source];
  const branch = (value: NonModelSource) => sql`SELECT * FROM (
    SELECT ${event.id} AS id, ${event.ts} AS ts, ${timestamp} AS time,
      ${event.seq} AS seq, ${value} AS source, ${nonModelErrorCode} AS code
    FROM ${event}
    LEFT JOIN "usage_receipts" ON ${event.type} = 'tool.result'
      AND "usage_receipts"."cause" = ${event.causedBy}
    WHERE ${event.projectId} = ${projectId}
      AND ${event.type} IN (${sqlList(sourceEvents[value])})
      AND ${timestamp} >= ${start} AND ${timestamp} < ${end}
      ${anchor === undefined ? sql`` : sql`AND (${timestamp}, ${event.seq}) < (${anchor.ts}, ${anchor.seq})`}
      ${anchorId === undefined ? sql`` : sql`AND ${event.id} = ${anchorId}`}
      AND (${nonModelSource}) = ${value}
    ORDER BY ${timestamp} DESC, ${event.seq} DESC
    LIMIT ${limit}
  )`;
  return sql`WITH "usage_receipts" AS MATERIALIZED (
    SELECT ${event.causedBy} AS cause, min(${event.seq}) AS first_seq
    FROM ${event} INDEXED BY "event_decision_memory_evidence"
    WHERE ${event.projectId} = ${projectId}
      AND ${event.type} IN (${sqlList([...DECISION_FAILURES, ...PULL_FAILURES])})
      AND ${event.causedBy} IS NOT NULL
    GROUP BY ${event.causedBy}
  )
  ${sql.join(sources.map(branch), sql` UNION ALL `)}`;
}

export type { NonModelUsageErrorRow };

const genericMessages: Record<NonModelSource, string> = {
  worker_tool: "A Worker tool or check failed.",
  repository_host: "The repository host operation failed or could not be verified.",
  board_engine: "The board or engine operation failed or could not be verified.",
};

const safeCodeMessages: Partial<Record<z.infer<typeof ErrorCode>, string>> = {
  invalid_input: "The operation received invalid input.",
  not_found: "The requested resource was not found.",
  reserved_subject: "The operation tried to use a reserved memory subject.",
  forbidden: "The operation was not permitted.",
  conflict: "The operation was refused because its required state did not match.",
  limit: "The operation reached a limit.",
  timeout: "The operation timed out.",
};

export function displayNonModelError(source: NonModelSource, rawCode: string | null) {
  const code = ErrorCode.safeParse(rawCode);
  return {
    code: code.success ? code.data : "other",
    message: maskValue(
      (code.success ? safeCodeMessages[code.data] : undefined) ?? genericMessages[source],
    ),
  };
}
