import { z } from "zod";
import { ActorRef, Text, Timestamp, Trust } from "./common.js";
import { EventId, ProjectId, ThreadId } from "./ids.js";
import { MessageEnvelope } from "./messages.js";
import { AnyToolResult } from "./tool-result.js";

/** 06 §1. `payload` shape for a `tool.call` event. */
const ToolCallPayload = z.strictObject({
  tool: Text,
  callId: Text,
  input: z.unknown(),
  inputHash: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .optional(),
});

/** 06 §1. `payload` shape for a `tool.result` event. */
const ToolResultPayload = z.strictObject({
  callId: Text,
  tool: Text.optional(),
  result: AnyToolResult,
});

/** Audit metadata only; never the inspected text, offsets, or matched values. */
const BoundaryCheckPayload = z.strictObject({
  kind: z.enum(["pr_title", "pr_body", "pr_comment", "commit_message", "branch_name"]),
  ok: z.boolean(),
  nameCoverage: z.enum(["list", "list_and_detector"]),
});

/**
 * 06 §1. The accepted `type` values:
 * - `message.<kind>`, one of the 03 §3 message kinds
 * - `tool.call`, `tool.result`, `policy.boundary_checked`, `model.turn`, `model.assignment`, `activity.created`, `memory.updated`
 * - `agent.wake_interrupted`, `agent.wake_completed`
 * - `session.`, `decision.`, `issue.`, `comment.`, `link.` or `thread.` and `[a-z_]+`
 */
const MESSAGE_KINDS = [
  "chat.message",
  "thread.open",
  "thread.note",
  "thread.report",
  "thread.request",
  "thread.message",
  "checklist.update",
  "decision.request",
  "decision.answer",
  "decision.close",
  "session.event",
] as const;

const EVENT_TYPE_PATTERN = new RegExp(
  `^(?:message\\.(?:${MESSAGE_KINDS.join("|")})|agent\\.wake_(?:interrupted|completed)|tool\\.call|tool\\.result|policy\\.boundary_checked|model\\.(?:turn|assignment|input_snapshot_warning)|activity\\.created|memory\\.updated|(?:session|decision|issue|comment|link|thread)\\.[a-z_]+)$`,
);

/**
 * 06 §1. One event log line (also the JSONL export format):
 * `{ id, ts, project, thread, type, schema, actor, trust, payload }`.
 *
 * The docs do not shape most per-type payloads, so `payload` stays an object.
 * Tool, message, and boundary-check payloads are checked against their schemas below.
 */
export const EventLogLine = z
  .strictObject({
    id: EventId,
    ts: Timestamp,
    project: ProjectId,
    thread: ThreadId.nullable(),
    type: z.string().regex(EVENT_TYPE_PATTERN),
    // Protocol schema version at the time of recording; bump on any tool change.
    schema: z.number().int().positive(),
    actor: ActorRef,
    trust: Trust,
    payload: z.record(z.string(), z.unknown()),
    // The event that produced this one (05 §1 `event` table `caused_by`).
    causedBy: EventId.optional(),
  })
  .superRefine((value, ctx) => {
    if (value.type.startsWith("message.")) {
      const result = MessageEnvelope.safeParse(value.payload);
      if (!result.success) {
        for (const issue of result.error.issues) {
          ctx.addIssue({
            code: "custom",
            path: ["payload", ...issue.path],
            message: issue.message,
          });
        }
        return;
      }
      const kind = value.type.slice("message.".length);
      if (result.data.kind !== kind) {
        ctx.addIssue({
          code: "custom",
          path: ["payload", "kind"],
          message: `payload.kind must be ${kind} for type ${value.type}`,
        });
      }
    } else if (value.type === "tool.call") {
      const result = ToolCallPayload.safeParse(value.payload);
      if (!result.success) {
        for (const issue of result.error.issues) {
          ctx.addIssue({
            code: "custom",
            path: ["payload", ...issue.path],
            message: issue.message,
          });
        }
      }
    } else if (value.type === "tool.result") {
      const result = ToolResultPayload.safeParse(value.payload);
      if (!result.success) {
        for (const issue of result.error.issues) {
          ctx.addIssue({
            code: "custom",
            path: ["payload", ...issue.path],
            message: issue.message,
          });
        }
      }
    } else if (value.type === "model.turn") {
      if (
        value.payload.inputSha !== undefined &&
        !z
          .string()
          .regex(/^[0-9a-f]{64}$/)
          .safeParse(value.payload.inputSha).success
      ) {
        ctx.addIssue({
          code: "custom",
          path: ["payload", "inputSha"],
          message: "inputSha must be a lowercase SHA-256 hexadecimal digest",
        });
      }
    } else if (value.type === "policy.boundary_checked") {
      const result = BoundaryCheckPayload.safeParse(value.payload);
      if (!result.success) {
        for (const issue of result.error.issues) {
          ctx.addIssue({
            code: "custom",
            path: ["payload", ...issue.path],
            message: issue.message,
          });
        }
      }
    }
  });
export type EventLogLine = z.infer<typeof EventLogLine>;
