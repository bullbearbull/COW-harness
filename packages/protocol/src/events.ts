import { z } from "zod";
import { ActorRef, Text, Timestamp, Trust } from "./common.js";
import { AnyId } from "./ids.js";

/** 06 §1. Event kinds recorded in the `event` table. */
export const EventType = z.enum([
  "message", // message.<kind>, 03 §3
  "tool.call",
  "tool.result",
  "model.turn",
  "session", // session.*, for example session.created
  "activity.created",
  "decision", // decision.*, for example decision.request
  "issue", // issue.*
  "comment", // comment.*
  "link", // link.*
  "memory.updated",
]);
export type EventType = z.infer<typeof EventType>;

/**
 * 06 §1. The payload shape depends on `type` and the docs do not define one per
 * type, so it stays loose here.
 */
export const EventPayload = z.record(z.string(), z.unknown());
export type EventPayload = z.infer<typeof EventPayload>;

/**
 * 06 §1. One event log line (also the JSONL export format):
 * `{ id, ts, project, thread, type, schema, actor, trust, payload }`.
 */
export const EventLogLine = z.strictObject({
  id: AnyId,
  ts: Timestamp,
  project: AnyId,
  thread: AnyId.nullable(),
  type: Text,
  // Protocol schema version at the time of recording; bump on any tool change.
  schema: z.number().int().positive(),
  actor: ActorRef,
  trust: Trust,
  payload: EventPayload,
});
export type EventLogLine = z.infer<typeof EventLogLine>;
