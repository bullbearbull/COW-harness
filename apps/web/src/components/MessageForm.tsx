import { type FormEvent, useRef, useState } from "react";
import { ApiError } from "../api/client";

type SubmissionAttempt = { text: string; key: string; unconfirmed: boolean };
export type MessageSubmissionRef = { current: SubmissionAttempt | undefined };

interface Props {
  label: string;
  onSend: (text: string, submissionKey: string) => Promise<unknown>;
  useSubmissionKey?: boolean;
  disabled?: boolean;
  allowUnconfirmedRetry?: boolean;
  submissionRef?: MessageSubmissionRef | undefined;
}

export function errorMessage(error: unknown): string {
  return error instanceof ApiError ? error.message : "The request could not be completed.";
}

export function MessageForm({
  label,
  onSend,
  useSubmissionKey = false,
  disabled = false,
  allowUnconfirmedRetry = false,
  submissionRef,
}: Props) {
  const restored = submissionRef?.current?.unconfirmed ? submissionRef.current : undefined;
  const [text, setText] = useState(() => restored?.text ?? "");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");
  const [outcomeUnknown, setOutcomeUnknown] = useState(() => restored !== undefined);
  const active = useRef(false);
  const localAttempt = useRef<SubmissionAttempt | undefined>(undefined);
  const attempt = submissionRef ?? localAttempt;

  const retryAvailable = allowUnconfirmedRetry && useSubmissionKey && outcomeUnknown;

  async function send(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (
      active.current ||
      !text.trim() ||
      (disabled && !(retryAvailable && attempt.current?.text === text))
    )
      return;
    active.current = true;
    setSending(true);
    setError("");
    let submitted: SubmissionAttempt | undefined;
    try {
      if (useSubmissionKey && attempt.current?.text !== text) {
        attempt.current = { text, key: globalThis.crypto.randomUUID(), unconfirmed: false };
      }
      submitted = attempt.current;
      await onSend(text, submitted?.key ?? "");
      if (attempt.current === submitted) attempt.current = undefined;
      setOutcomeUnknown(false);
      setText((current) => (current === text ? "" : current));
    } catch (failure) {
      const rejected =
        failure instanceof ApiError &&
        failure.status >= 400 &&
        failure.status < 500 &&
        failure.status !== 408;
      const deniedAfterUnconfirmed =
        submissionRef !== undefined &&
        submitted?.unconfirmed === true &&
        failure instanceof ApiError &&
        (failure.status === 401 || failure.status === 403);
      if (rejected && !deniedAfterUnconfirmed) {
        if (attempt.current === submitted) attempt.current = undefined;
        setOutcomeUnknown(false);
        setError(errorMessage(failure));
      } else {
        if (attempt.current === submitted && submitted !== undefined)
          attempt.current = { ...submitted, unconfirmed: true };
        setOutcomeUnknown(true);
      }
    } finally {
      active.current = false;
      setSending(false);
    }
  }

  return (
    <form onSubmit={(event) => void send(event)}>
      <label>
        {label}
        <textarea
          value={text}
          maxLength={20_000}
          disabled={disabled || (useSubmissionKey && sending)}
          onChange={(event) => {
            if (useSubmissionKey) {
              attempt.current = undefined;
              setOutcomeUnknown(false);
            }
            setText(event.target.value);
          }}
        />
      </label>
      <button type="submit" disabled={sending || !text.trim() || (disabled && !retryAvailable)}>
        {outcomeUnknown ? "Send again" : "Send"}
      </button>
      {outcomeUnknown && (
        <p role="alert">
          Delivery could not be confirmed. Check the conversation before sending again to avoid a
          duplicate.
        </p>
      )}
      {error && <p role="alert">{error}</p>}
    </form>
  );
}
