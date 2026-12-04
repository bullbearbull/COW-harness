import { z } from "zod";
import { ActorRef, OutputRef, Text, Timestamp, Trust } from "./common.js";
import { DecisionAnswer, DecisionClose, DecisionRequest } from "./decisions.js";
import { EventId, IssueId, ProjectId, SessionId, ThreadId } from "./ids.js";
import { Activity } from "./session.js";

/** 03 §2. A person's original text, attached by the engine on the sender's behalf. */
export const Cite = z.strictObject({
  messageId: EventId,
  author: ActorRef,
  ts: Timestamp,
  text: Text,
});
export type Cite = z.infer<typeof Cite>;

/** 03 §3. */
export const ThreadOpen = z.strictObject({
  title: Text,
  goal: Text,
  constraints: z.array(Text).optional(),
});
export type ThreadOpen = z.infer<typeof ThreadOpen>;

/** 03 §3. */
export const ThreadReport = z.strictObject({
  outcome: z.enum(["result", "blocked", "question"]),
  summary: Text, // short text the Coordinator can pass along as is
  outputs: z.array(OutputRef),
});
export type ThreadReport = z.infer<typeof ThreadReport>;

/** 03 §3. */
export const ChecklistStep = z.strictObject({
  text: Text,
  state: z.enum(["done", "doing", "todo"]),
});
export type ChecklistStep = z.infer<typeof ChecklistStep>;

/** 03 §3. */
export const ChecklistUpdate = z.strictObject({
  title: Text,
  steps: z.array(ChecklistStep),
});
export type ChecklistUpdate = z.infer<typeof ChecklistUpdate>;

/** 03 §3. `thread.note` and `thread.request`. Cites travel in the envelope. */
export const TextBody = z.strictObject({ text: Text });
export type TextBody = z.infer<typeof TextBody>;

/** 03 §3. `chat.message` and `thread.message`. */
export const TextWithOutputsBody = z.strictObject({
  text: Text,
  outputs: z.array(OutputRef).optional(),
});
export type TextWithOutputsBody = z.infer<typeof TextWithOutputsBody>;

/** 03 §3. `session.event`. */
export const SessionEventBody = z.strictObject({
  sessionId: SessionId,
  issueId: IssueId,
  activity: Activity,
});
export type SessionEventBody = z.infer<typeof SessionEventBody>;

/** 03 §3. Every message kind. */
export const MessageKind = z.enum([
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
]);
export type MessageKind = z.infer<typeof MessageKind>;

/** 03 §3. The body of each message kind. Cites stay in the envelope. */
export const MessageBodies = z.strictObject({
  "chat.message": TextWithOutputsBody,
  "thread.open": ThreadOpen,
  "thread.note": TextBody,
  "thread.report": ThreadReport,
  "thread.request": TextBody,
  "thread.message": TextWithOutputsBody,
  "checklist.update": ChecklistUpdate,
  "decision.request": DecisionRequest,
  "decision.answer": DecisionAnswer,
  "decision.close": DecisionClose,
  "session.event": SessionEventBody,
});
export type MessageBodies = z.infer<typeof MessageBodies>;

/** 03 §2. Message body for a message kind. */
export type BodyOf<K extends MessageKind> = MessageBodies[K];

/**
 * 03 §2. The envelope fields shared by every message. The kind and body are
 * added by each `MessageEnvelope` branch so that they are checked as a pair.
 */
export const MessageEnvelopeShape = z.strictObject({
  id: EventId, // evt_…
  ts: Timestamp, // ISO-8601, UTC
  projectId: ProjectId,
  threadId: ThreadId.optional(),
  from: ActorRef,
  to: ActorRef,
  trust: Trust, // attached by the engine
  cites: z.array(Cite).optional(), // attached person originals
  replyTo: EventId.optional(),
  causedBy: EventId.optional(), // the event that produced this message
});

/**
 * 03 §2-3. Envelope plus kind and body. Each branch narrows `body` by `kind`, so
 * JSON Schema exposes a body per kind and TS narrows on `kind`. Every kind
 * treats `cites` as optional (attached person originals) except `thread.open`,
 * which requires them.
 */
export const MessageEnvelope = z.discriminatedUnion("kind", [
  MessageEnvelopeShape.extend({
    kind: z.literal("chat.message"),
    body: TextWithOutputsBody,
  }),
  MessageEnvelopeShape.extend({
    kind: z.literal("thread.open"),
    body: ThreadOpen,
    cites: z.array(Cite).min(1),
  }),
  MessageEnvelopeShape.extend({
    kind: z.literal("thread.note"),
    body: TextBody,
  }),
  MessageEnvelopeShape.extend({
    kind: z.literal("thread.report"),
    body: ThreadReport,
  }),
  MessageEnvelopeShape.extend({
    kind: z.literal("thread.request"),
    body: TextBody,
  }),
  MessageEnvelopeShape.extend({
    kind: z.literal("thread.message"),
    body: TextWithOutputsBody,
  }),
  MessageEnvelopeShape.extend({
    kind: z.literal("checklist.update"),
    body: ChecklistUpdate,
  }),
  MessageEnvelopeShape.extend({
    kind: z.literal("decision.request"),
    body: DecisionRequest,
  }),
  MessageEnvelopeShape.extend({
    kind: z.literal("decision.answer"),
    body: DecisionAnswer,
  }),
  MessageEnvelopeShape.extend({
    kind: z.literal("decision.close"),
    body: DecisionClose,
  }),
  MessageEnvelopeShape.extend({
    kind: z.literal("session.event"),
    body: SessionEventBody,
  }),
]);
export type MessageEnvelope = z.infer<typeof MessageEnvelope>;
