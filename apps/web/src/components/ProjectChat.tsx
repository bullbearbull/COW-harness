import { type ActorKind, EventId, type MessageEnvelope } from "@cow-harness/protocol";
import type { ApiClient } from "../api/client";
import { MessageForm } from "./MessageForm";
import { MessageOutputs } from "./MessageOutputs";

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
  chatDisabled: boolean;
}

export function ProjectChat({ messages, api, chatDisabled }: Props) {
  return (
    <section aria-label="Project chat">
      <h2>Project chat</h2>
      <ol className="messages">
        {messages.map((message) => (
          <li key={message.id}>
            <strong>{ACTOR_LABELS[message.from.kind]}</strong>{" "}
            <time dateTime={message.ts}>{message.ts}</time>
            <p>{message.body.text}</p>
            <MessageOutputs outputs={message.body.outputs} />
          </li>
        ))}
      </ol>
      {chatDisabled && (
        <p role="note">New messages cannot be sent while the Coordinator is unavailable.</p>
      )}
      <MessageForm
        label="Project message"
        disabled={chatDisabled}
        useSubmissionKey
        allowUnconfirmedRetry
        onSend={async (text, key) => {
          const receipt = await api.postChat(text, key);
          if (!EventId.safeParse(receipt?.messageId).success)
            throw new Error("Missing chat delivery receipt.");
        }}
      />
    </section>
  );
}
