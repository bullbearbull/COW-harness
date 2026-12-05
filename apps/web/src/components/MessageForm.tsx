import { type FormEvent, useRef, useState } from "react";
import { ApiError } from "../api/client";

interface Props {
  label: string;
  onSend: (text: string, submissionKey: string) => Promise<unknown>;
  useSubmissionKey?: boolean;
  disabled?: boolean;
  allowUnconfirmedRetry?: boolean;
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
}: Props) {
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");
  const [outcomeUnknown, setOutcomeUnknown] = useState(false);
  const active = useRef(false);
  const attempt = useRef<{ text: string; key: string } | undefined>(undefined);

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
    try {
      if (useSubmissionKey && attempt.current?.text !== text) {
        attempt.current = { text, key: globalThis.crypto.randomUUID() };
      }
      await onSend(text, attempt.current?.key ?? "");
      attempt.current = undefined;
      setOutcomeUnknown(false);
      setText((current) => (current === text ? "" : current));
    } catch (failure) {
      const rejected =
        failure instanceof ApiError &&
        failure.status >= 400 &&
        failure.status < 500 &&
        failure.status !== 408;
      if (rejected) {
        attempt.current = undefined;
        setOutcomeUnknown(false);
        setError(errorMessage(failure));
      } else {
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
