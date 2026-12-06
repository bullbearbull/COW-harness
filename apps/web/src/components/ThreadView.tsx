import { EventId, isClosedThread, type MessageEnvelope } from "@cow-harness/protocol";
import type { ApiClient } from "../api/client";
import type { ThreadDetail } from "../api/types";
import { WorkspaceDecisionCard } from "./MergeDecisionCard";
import { MessageForm, type MessageSubmissionStore } from "./MessageForm";
import { MessageOutputs } from "./MessageOutputs";
import { ACTOR_LABELS } from "./ProjectChat";
import { ThreadLifecycleControls } from "./ThreadLifecycleControls";

interface Props {
  detail: ThreadDetail;
  api: ApiClient;
  reload: () => void;
  stale: boolean;
  revision: number;
  chatDisabled: boolean;
  olderMessages?: { load: () => void; disabled: boolean; error: string };
  onSendFailure?: (failure: unknown) => void;
  submissionStore?: MessageSubmissionStore | undefined;
  onHostOutcomeRecording?: ((pending: boolean) => void) | undefined;
}

const CHECKLIST_MARK = { done: "✓", doing: "✱", todo: "○" };

function messageText(message: MessageEnvelope): string {
  switch (message.kind) {
    case "chat.message":
    case "thread.message":
    case "thread.note":
    case "thread.request":
      return message.body.text;
    case "thread.open":
      return message.body.goal;
    case "thread.report":
      return `${message.body.outcome}: ${message.body.summary}`;
    case "checklist.update":
      return "Checklist updated";
    case "decision.request":
      return message.body.question;
    case "decision.answer":
      return `Chose option ${message.body.chosen + 1}`;
    case "decision.close":
      return `Card withdrawn: ${message.body.reason}`;
    case "session.event":
      return `Session activity: ${message.body.activity.type}`;
  }
}

export function ThreadView({
  detail,
  api,
  reload,
  stale,
  revision,
  chatDisabled,
  olderMessages,
  onHostOutcomeRecording,
  onSendFailure,
  submissionStore,
}: Props) {
  const { thread, decisions, messages } = detail;
  const cards = new Map(decisions.map((decision) => [decision.requestMessageId, decision]));
  const requestIds = new Set(
    messages.filter((message) => message.kind === "decision.request").map(({ id }) => id),
  );
  const visibleDecisionIds = new Set(Array.from(requestIds, (id) => cards.get(id)?.id));
  const earlierOpenDecisions = decisions.filter(
    (decision) =>
      decision.status === "open" &&
      !visibleDecisionIds.has(decision.id) &&
      (decision.request.action?.type !== "pr.merge" ||
        (decision.chosen === null && decision.canRecordMergeHostOutcome !== true)),
  );
  const earlierMergeDecisions = decisions.filter(
    (decision) =>
      decision.request.action?.type === "pr.merge" &&
      decision.canRecordMergeHostOutcome === true &&
      !requestIds.has(decision.requestMessageId),
  );

  return (
    <section aria-label={thread.title}>
      <h2>{thread.title}</h2>
      <p>Status: {thread.status}</p>
      <ThreadLifecycleControls api={api} thread={thread} reload={reload} stale={stale} />
      <p>{thread.goal}</p>
      {thread.checklist && (
        <section aria-label="Checklist">
          <h3>{thread.checklist.title}</h3>
          <ul>
            {thread.checklist.steps.map((step, index) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: duplicate step text is valid and list items have no component state.
              <li key={`${index}:${step.text}`}>
                <span role="img" aria-label={step.state}>
                  {CHECKLIST_MARK[step.state]}
                </span>{" "}
                {step.text}
              </li>
            ))}
          </ul>
        </section>
      )}
      {earlierOpenDecisions.length > 0 && (
        <section aria-label="Earlier open decisions">
          <h3>Earlier open decisions</h3>
          {earlierOpenDecisions.map((decision) => (
            <WorkspaceDecisionCard
              key={decision.id}
              api={api}
              decision={decision}
              threadId={thread.id}
              revision={revision}
              stale={stale}
              onAccepted={reload}
              onHostOutcomeRecording={onHostOutcomeRecording}
            />
          ))}
        </section>
      )}
      {earlierMergeDecisions.length > 0 && (
        <section aria-label="Earlier merge decisions needing confirmation">
          <h3>Earlier merge decisions needing confirmation</h3>
          {earlierMergeDecisions.map((decision) => (
            <WorkspaceDecisionCard
              key={decision.id}
              api={api}
              decision={decision}
              threadId={thread.id}
              revision={revision}
              stale={stale}
              onAccepted={reload}
              onHostOutcomeRecording={onHostOutcomeRecording}
            />
          ))}
        </section>
      )}
      {detail.nextCursor !== undefined && olderMessages !== undefined && (
        <>
          <button type="button" disabled={olderMessages.disabled} onClick={olderMessages.load}>
            이전 메시지 보기
          </button>
          {olderMessages.error !== "" && <p role="alert">{olderMessages.error}</p>}
        </>
      )}
      <ol className="messages">
        {messages.map((message) => {
          const decision = message.kind === "decision.request" ? cards.get(message.id) : undefined;
          return (
            <li key={message.id}>
              <strong>{ACTOR_LABELS[message.from.kind]}</strong>{" "}
              <time dateTime={message.ts}>{message.ts}</time>
              {decision ? (
                <WorkspaceDecisionCard
                  api={api}
                  decision={decision}
                  threadId={thread.id}
                  revision={revision}
                  stale={stale}
                  onAccepted={reload}
                  onHostOutcomeRecording={onHostOutcomeRecording}
                />
              ) : (
                <>
                  <p>{messageText(message)}</p>
                  {(message.kind === "chat.message" ||
                    message.kind === "thread.message" ||
                    message.kind === "thread.report") && (
                    <MessageOutputs outputs={message.body.outputs} />
                  )}
                </>
              )}
            </li>
          );
        })}
      </ol>
      <MessageForm
        label="Thread message"
        submissionStore={submissionStore}
        disabled={chatDisabled || isClosedThread(thread.status)}
        useSubmissionKey
        allowUnconfirmedRetry
        onSend={async (text, key, signal) => {
          try {
            const receipt = await api.postThreadMessage(thread.id, text, key, signal);
            if (!EventId.safeParse(receipt?.messageId).success)
              throw new Error("Missing thread message delivery receipt.");
          } catch (failure) {
            if (!signal?.aborted) onSendFailure?.(failure);
            throw failure;
          }
          reload();
        }}
      />
    </section>
  );
}
