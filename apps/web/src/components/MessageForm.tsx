import { type FormEvent, useState } from "react";
import { ApiError } from "../api/client";

interface Props {
  label: string;
  onSend: (text: string) => Promise<unknown>;
}

export function errorMessage(error: unknown): string {
  return error instanceof ApiError ? error.message : "The request could not be completed.";
}

export function MessageForm({ label, onSend }: Props) {
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");
  const [outcomeUnknown, setOutcomeUnknown] = useState(false);

  async function send(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (sending || !text.trim()) return;
    setSending(true);
    setError("");
    try {
      await onSend(text);
      setOutcomeUnknown(false);
      setText((current) => (current === text ? "" : current));
    } catch (failure) {
      const rejected =
        failure instanceof ApiError &&
        failure.status >= 400 &&
        failure.status < 500 &&
        failure.status !== 408;
      if (rejected) {
        setError(errorMessage(failure));
      } else {
        setOutcomeUnknown(true);
      }
    } finally {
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
          onChange={(event) => setText(event.target.value)}
        />
      </label>
      <button type="submit" disabled={sending || !text.trim()}>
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
