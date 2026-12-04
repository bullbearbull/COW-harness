import {
  type ActorRef,
  type BodyOf,
  type Cite,
  MessageEnvelope,
  type MessageKind,
  type Trust,
} from "@cow-harness/protocol";
import type { Clock } from "./clock.js";
import type { EventLog } from "./events/log.js";
import type { IdGenerator } from "./ids.js";
import { forbidden, notFound, ToolFailure } from "./tools/errors.js";

/** Message kinds whose body is a person's text and so can be cited (03 §2). */
const CITABLE = new Set(["message.chat.message", "message.thread.message"]);

export interface PostInput<K extends MessageKind> {
  projectId: string;
  threadId?: string | null | undefined;
  from: ActorRef;
  to: ActorRef;
  kind: K;
  body: BodyOf<K>;
  /**
   * 02 §4. Set by the engine from the channel the message came through: a
   * person's authenticated request is `principal`, an agent's tool call is
   * `relay`. Never taken from the sender's input.
   */
  trust: Trust;
  citeMessageIds?: string[] | undefined;
  replyTo?: string | undefined;
  causedBy?: string | undefined;
}

/**
 * Writes messages between layers as `message.<kind>` events (03 §2, 06 §1).
 * Agents pass only the ids of messages to cite; the engine copies the person's
 * original text in.
 */
export class Messages {
  readonly #log: EventLog;
  readonly #ids: IdGenerator;
  readonly #clock: Clock;

  constructor(log: EventLog, ids: IdGenerator, clock: Clock) {
    this.#log = log;
    this.#ids = ids;
    this.#clock = clock;
  }

  post<K extends MessageKind>(input: PostInput<K>): MessageEnvelope {
    const cites =
      input.citeMessageIds === undefined || input.citeMessageIds.length === 0
        ? undefined
        : input.citeMessageIds.map((id) => this.cite(id, input.projectId));
    const envelope = MessageEnvelope.parse({
      id: this.#ids.next("evt"),
      ts: this.#clock.iso(),
      projectId: input.projectId,
      ...(input.threadId ? { threadId: input.threadId } : {}),
      from: input.from,
      to: input.to,
      kind: input.kind,
      body: input.body,
      trust: input.trust,
      ...(cites === undefined ? {} : { cites }),
      ...(input.replyTo === undefined ? {} : { replyTo: input.replyTo }),
      ...(input.causedBy === undefined ? {} : { causedBy: input.causedBy }),
    });
    this.#log.append({
      id: envelope.id,
      ts: envelope.ts,
      projectId: envelope.projectId,
      threadId: envelope.threadId ?? null,
      type: `message.${envelope.kind}`,
      actor: envelope.from,
      trust: envelope.trust,
      payload: envelope,
      causedBy: envelope.causedBy,
    });
    return envelope;
  }

  /**
   * 03 §2, 02 P7. A cite must name a message a person wrote with their own
   * account in the same project; anything else would let an agent pass its own
   * words off as the person's.
   */
  cite(messageId: string, projectId: string): Cite {
    const stored = this.#log.get(messageId);
    if (stored === undefined || stored.line.project !== projectId) {
      throw notFound(`Message ${messageId}`);
    }
    const { line } = stored;
    if (!CITABLE.has(line.type) || line.actor.kind !== "human" || line.trust !== "principal") {
      throw forbidden("P7", "only a person's own message can be cited.");
    }
    const body = (line.payload as { body?: { text?: unknown } }).body;
    if (typeof body?.text !== "string") {
      throw new ToolFailure("invalid_input", "The cited message has no text.");
    }
    return { messageId: line.id, author: line.actor, ts: line.ts, text: body.text };
  }
}
