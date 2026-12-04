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

  async function send(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (sending || !text.trim()) return;
    setSending(true);
    setError("");
    try {
      await onSend(text);
      setText((current) => (current === text ? "" : current));
    } catch (failure) {
      setError(errorMessage(failure));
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
        Send
      </button>
      {error && <p role="alert">{error}</p>}
    </form>
  );
}
