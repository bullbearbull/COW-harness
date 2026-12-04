import { z } from "zod";
import { ActorId, IssueId, SessionId } from "./ids.js";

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

/**
 * 05 §2. Shape of an agent session (`agent_session`). The docs give columns,
 * not a TypeScript interface, so fields the docs do not shape are loose.
 */
export const AgentSession = z.strictObject({
  id: SessionId,
  issueId: IssueId,
  workerId: ActorId,
  trigger: z.string(), // how the session was opened; not shaped by the docs
  directiveCommentId: z.string().optional(),
  state: SessionState,
  plan: z.array(z.string()).optional(),
  externalUrls: z.array(z.string()).optional(),
  branch: z.string().optional(),
  headSha: z.string().optional(),
  result: z.string().optional(), // JSON-encoded WorkerResult; loose until the engine decides
  usage: z.string().optional(),
});
export type AgentSession = z.infer<typeof AgentSession>;

/**
 * 05 §2. Shape of an activity (`agent_activity`). Activities are immutable.
 * Whether `body` holds a WorkerResult for `response` is not expressed here;
 * the board decides when it validates it.
 */
export const Activity = z.strictObject({
  id: z.string(),
  sessionId: SessionId,
  type: ActivityKind,
  body: z.string(),
  action: z.string().optional(),
  parameter: z.string().optional(),
  result: z.string().optional(),
  ephemeral: z.boolean().optional(),
  authorId: ActorId,
});
export type Activity = z.infer<typeof Activity>;
