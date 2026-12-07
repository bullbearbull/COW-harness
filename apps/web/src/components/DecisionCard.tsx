import { useCallback, useEffect, useRef, useSyncExternalStore } from "react";
import { ApiError } from "../api/client";
import type { DecisionView } from "../api/types";
import { withWriteDeadline } from "../api/write-deadline";
import { errorMessage } from "./MessageForm";

type AnswerAttempt =
  | { index: number; key: string; state: "sending" | "unconfirmed" | "interrupted" }
  | { index: number; key: string; state: "rejected"; error: string }
  | { index: number; state: "accepted" };

// A card can remount when its message page loads. Retain attempts only in this client.
const attempts = new WeakMap<object, Map<string, AnswerAttempt>>();
const observers = new WeakMap<object, Set<() => void>>();

function setAttempt(scope: object, id: string, next: AnswerAttempt) {
  let cards = attempts.get(scope);
  if (!cards) {
    cards = new Map();
    attempts.set(scope, cards);
  }
  cards.set(id, next);
  for (const changed of observers.get(scope) ?? []) changed();
}

interface Props {
  decision: DecisionView;
  attemptScope?: object;
  onChoose: (index: number, key: string, signal: AbortSignal) => Promise<unknown>;
  onAccepted: () => void;
  stale: boolean;
}

export function DecisionCard({ decision, attemptScope, onChoose, onAccepted, stale }: Props) {
  const localScope = useRef({});
  const scope = attemptScope ?? localScope.current;
  const { id, request, status, chosen, execution } = decision;
  const activeWrite = useRef<AbortController | undefined>(undefined);
  // biome-ignore lint/correctness/useExhaustiveDependencies: a different card or client ends this view's write.
  useEffect(() => () => activeWrite.current?.abort(), [scope, id]);
  const readAttempt = useCallback(() => attempts.get(scope)?.get(id), [scope, id]);
  const subscribe = useCallback(
    (changed: () => void) => {
      let listeners = observers.get(scope);
      if (!listeners) {
        listeners = new Set();
        observers.set(scope, listeners);
      }
      listeners.add(changed);
      return () => {
        listeners.delete(changed);
      };
    },
    [scope],
  );
  const attempt = useSyncExternalStore(subscribe, readAttempt, readAttempt);
  const pendingChoice =
    attempt?.state === "unconfirmed" || attempt?.state === "interrupted"
      ? attempt.index
      : undefined;
  const open = status === "open" && attempt?.state !== "accepted";
  const answered = status === "answered" || (status === "open" && attempt?.state === "accepted");
  const choice = status === "answered" ? chosen : attempt?.index;

  async function choose(index: number) {
    const previous = readAttempt();
    if (
      stale ||
      status !== "open" ||
      previous?.state === "sending" ||
      previous?.state === "accepted" ||
      ((previous?.state === "unconfirmed" || previous?.state === "interrupted") &&
        previous.index !== index)
    )
      return;
    const key = previous?.index === index ? previous.key : globalThis.crypto.randomUUID();
    const controller = new AbortController();
    activeWrite.current = controller;
    setAttempt(scope, id, { key, index, state: "sending" });
    try {
      await withWriteDeadline(controller.signal, (signal) => onChoose(index, key, signal));
      controller.signal.throwIfAborted();
    } catch (failure) {
      if (controller.signal.aborted) {
        // Navigation is quiet, but a later view must still reuse the same key.
        setAttempt(scope, id, { key, index, state: "interrupted" });
        return;
      }
      const rejected =
        failure instanceof ApiError &&
        failure.status >= 400 &&
        failure.status < 500 &&
        failure.status !== 408;
      setAttempt(
        scope,
        id,
        rejected
          ? { key, index, state: "rejected", error: errorMessage(failure) }
          : { key, index, state: "unconfirmed" },
      );
      return;
    } finally {
      if (activeWrite.current === controller) activeWrite.current = undefined;
    }
    setAttempt(scope, id, { index, state: "accepted" });
    onAccepted();
  }

  return (
    <section className="decision" aria-label={request.question}>
      <h3>{request.question}</h3>
      {request.reason && <p>{request.reason}</p>}
      {answered && <p>Answered</p>}
      {answered && attempt?.state === "accepted" && (
        <p role="status">답변을 저장했어요. 현재 작업이 끝나면 처리합니다</p>
      )}
      {status === "withdrawn" && <p>Withdrawn</p>}
      <ol>
        {request.options.map((option, index) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: option identity is its position in this immutable request.
          <li key={`${index}:${option.label}`}>
            <strong>{option.label}</strong>
            {request.recommended === index && <span> (Recommended)</span>}
            {answered && choice === index && <span> (Chosen)</span>}
            <p>{option.consequence}</p>
            {open && (
              <button
                type="button"
                aria-label={`${pendingChoice === index ? "Retry" : "Choose"} ${option.label}`}
                disabled={
                  stale ||
                  attempt?.state === "sending" ||
                  (pendingChoice !== undefined && pendingChoice !== index)
                }
                onClick={() => void choose(index)}
              >
                {pendingChoice === index ? "Retry" : "Choose"}
              </button>
            )}
          </li>
        ))}
      </ol>
      {execution?.ok && <p>Done</p>}
      {execution && !execution.ok && (
        <p>
          {execution.outcome === "result_unknown"
            ? "Result unknown"
            : execution.outcome === "no_effect"
              ? "No change applied"
              : "Failed"}
          {": "}
          {typeof execution.detail.message === "string"
            ? execution.detail.message
            : "Unknown error."}
        </p>
      )}
      {open && attempt?.state === "unconfirmed" && (
        <p role="alert">The answer could not be confirmed. Retry the same choice.</p>
      )}
      {open && attempt?.state === "rejected" && <p role="alert">{attempt.error}</p>}
    </section>
  );
}
