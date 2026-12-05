import { ErrorCode } from "@cow-harness/protocol";
import { type SQL, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import { z } from "zod";
import { event } from "../db/schema.js";
import { maskValue } from "../tools/redact.js";

export const UsageErrorSource = z.enum(["model", "worker_tool", "repository_host", "board_engine"]);
type NonModelSource = Exclude<z.infer<typeof UsageErrorSource>, "model">;

const BOARD_FAILURES = [
  "thread.work_rejected",
  "thread.lifecycle_rejected",
  "session.start_rejected",
  "session.start_unknown",
  "session.prompt_rejected",
  "session.prompt_unknown",
  "issue.recovery_cleanup_failed",
  "session.finalize_failed",
  "session.terminal_record_failed",
];
const DECISION_FAILURES = ["decision.no_effect", "decision.result_unknown", "decision.refused"];
const PULL_FAILURES = ["issue.pull_open_refused", "issue.pull_open_unknown"];
const sqlList = (types: readonly string[]) =>
  sql.join(
    types.map((type) => sql`${type}`),
    sql`, `,
  );
export const NON_MODEL_ERROR_EVENTS = [
  ...DECISION_FAILURES,
  ...PULL_FAILURES,
  ...BOARD_FAILURES,
  "tool.result",
  "session.tool_failure_observed",
  "session.push_deferred",
  "issue.mention_dispatched",
];
const typedCode = sql<string | null>`json_extract(${event.payload}, '$.result.error.code')`;
const kind = sql`json_extract(${event.payload}, '$.reason')`;
const mentionStatus = sql`json_extract(${event.payload}, '$.status')`;
const tool = sql`json_extract(${event.payload}, '$.tool')`;
const receipt = alias(event, "error_receipt");
// A durable failure and the tool result can describe the same call. Suppress
// only that exact causal duplicate, never infer a match from timestamps.
const priorReceipt = sql`(${event.causedBy} IS NOT NULL
  AND COALESCE(${tool}, '') IN ('decision_execute','pr_open')
  AND EXISTS (
    SELECT 1 FROM ${event} AS "error_receipt"
    WHERE ${receipt.projectId} = ${event.projectId}
      AND ${receipt.causedBy} = ${event.causedBy}
      AND ${receipt.type} IN (${sqlList([...DECISION_FAILURES, ...PULL_FAILURES])})
  ))`;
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
export const nonModelSource: SQL<NonModelSource | null> = sql`CASE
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
export const nonModelErrorCode: SQL<string | null> = sql`CASE WHEN ${suggestedCode} IN
  (${sqlList(ErrorCode.options)}) THEN ${suggestedCode} ELSE NULL END`;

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
