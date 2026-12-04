import { z } from "zod";
import { Text } from "./common.js";
import { ActivityId, ActorId, SessionId } from "./ids.js";
import { Effort, RoleId } from "./roles.js";
import { WorkerResult } from "./worker-result.js";

/**
 * 05 §1 `agent_session`. The role, the model and the effort the session
 * actually used (05 §1 `role_id`, `model`, `effort`).
 */
export const SessionRun = z.strictObject({
  roleId: RoleId,
  model: Text,
  effort: Effort.optional(),
});
export type SessionRun = z.infer<typeof SessionRun>;

/** 05 §2. The engine sets state from the last activity and time; Workers never set it. */
export const SessionState = z.enum([
  "pending",
  "active",
  "awaitingInput",
  "complete",
  "error",
  "stale",
  "canceled",
]);
export type SessionState = z.infer<typeof SessionState>;

/**
 * 05 §2. Activity kinds. Only Workers send thought/action/elicitation/response/
 * error; `prompt` comes from a person or the Orchestrator.
 */
export const ActivityKind = z.enum([
  "thought",
  "action",
  "elicitation",
  "response",
  "error",
  "prompt",
]);
export type ActivityKind = z.infer<typeof ActivityKind>;

/** Fields every activity carries (05 §2 `agent_activity`). */
const ActivityBase = z.strictObject({
  id: ActivityId,
  sessionId: SessionId,
  authorId: ActorId,
});

/**
 * 05 §2. Shape of an activity (`agent_activity`), keyed by `type` so that the
 * body is checked against the kind. Activities are immutable.
 */
export const Activity = z.discriminatedUnion("type", [
  // A thought or progress note; may be sent as an ephemeral, interim update.
  ActivityBase.extend({
    type: z.literal("thought"),
    body: Text,
    ephemeral: z.boolean().optional(),
  }),
  // A tool run: `action` (what), `parameter` (target) and, when done, `result`.
  ActivityBase.extend({
    type: z.literal("action"),
    action: Text,
    parameter: z.string().optional(),
    result: z.string().optional(),
    ephemeral: z.boolean().optional(),
  }),
  // A question or permission request.
  ActivityBase.extend({
    type: z.literal("elicitation"),
    body: Text,
  }),
  // The Worker's final result.
  ActivityBase.extend({
    type: z.literal("response"),
    body: WorkerResult,
  }),
  // A failure, from the Worker or the engine.
  ActivityBase.extend({
    type: z.literal("error"),
    body: Text,
  }),
  // An initial directive snapshot or a later prompt from a person or Orchestrator.
  // The initial issue description may be empty; follow-up input rejects blanks.
  ActivityBase.extend({
    type: z.literal("prompt"),
    body: z.string(),
  }),
]);
export type Activity = z.infer<typeof Activity>;
