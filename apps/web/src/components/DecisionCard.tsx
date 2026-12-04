import { useState } from "react";
import type { DecisionView } from "../api/types";
import { errorMessage } from "./MessageForm";

interface Props {
  decision: DecisionView;
  onChoose: (index: number) => Promise<unknown>;
}

export function DecisionCard({ decision, onChoose }: Props) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const { request, status, chosen, execution } = decision;

  async function choose(index: number) {
    if (busy || status !== "open") return;
    setBusy(true);
    setError("");
    try {
      await onChoose(index);
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="decision" aria-label={request.question}>
      <h3>{request.question}</h3>
      {request.reason && <p>{request.reason}</p>}
      {status === "answered" && <p>Answered</p>}
      {status === "withdrawn" && <p>Withdrawn</p>}
      <ol>
        {request.options.map((option, index) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: option identity is its position in this immutable request.
          <li key={`${index}:${option.label}`}>
            <strong>{option.label}</strong>
            {request.recommended === index && <span> (Recommended)</span>}
            {status === "answered" && chosen === index && <span> (Chosen)</span>}
            <p>{option.consequence}</p>
            {status === "open" && (
              <button
                type="button"
                aria-label={`Choose ${option.label}`}
                disabled={busy}
                onClick={() => void choose(index)}
              >
                Choose
              </button>
            )}
          </li>
        ))}
      </ol>
      {execution && (
        <p>
          {execution.ok
            ? "Done"
            : `Failed: ${typeof execution.detail.message === "string" ? execution.detail.message : "Unknown error."}`}
        </p>
      )}
      {error && <p role="alert">{error}</p>}
    </section>
  );
}
