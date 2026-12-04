import type { ActorKind, MessageEnvelope } from "@cow-harness/protocol";
import type { ApiClient } from "../api/client";
import { MessageForm } from "./MessageForm";

export const ACTOR_LABELS: Record<ActorKind, string> = {
  human: "Person",
  coordinator: "Coordinator",
  orchestrator: "Orchestrator",
  worker: "Worker",
  system: "System",
};

export type ChatMessage = Extract<MessageEnvelope, { kind: "chat.message" }>;

interface Props {
  messages: ChatMessage[];
  api: ApiClient;
}

export function ProjectChat({ messages, api }: Props) {
  return (
    <section aria-label="Project chat">
      <h2>Project chat</h2>
      <ol className="messages">
        {messages.map((message) => (
          <li key={message.id}>
            <strong>{ACTOR_LABELS[message.from.kind]}</strong>{" "}
            <time dateTime={message.ts}>{message.ts}</time>
            <p>{message.body.text}</p>
          </li>
        ))}
      </ol>
      <MessageForm label="Project message" onSend={(text) => api.postChat(text)} />
    </section>
  );
}
