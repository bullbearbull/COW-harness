import { useState } from "react";
import type { DecisionView } from "../api/types";
import { errorMessage } from "./MessageForm";

interface Props {
  decision: DecisionView;
  onChoose: (index: number) => Promise<unknown>;
  onAccepted: () => void;
  stale: boolean;
}

export function DecisionCard({ decision, onChoose, onAccepted, stale }: Props) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [accepted, setAccepted] = useState<number | null>(null);
  const { request, status, chosen, execution } = decision;

  const open = status === "open" && accepted === null;
  const answered = status === "answered" || (status === "open" && accepted !== null);
  const choice = status === "answered" ? chosen : accepted;

  async function choose(index: number) {
    if (busy || stale || !open) return;
    setBusy(true);
    setError("");
    try {
      await onChoose(index);
      setAccepted(index);
    } catch (failure) {
      setError(errorMessage(failure));
      return;
    } finally {
      setBusy(false);
    }
    onAccepted();
  }

  return (
    <section className="decision" aria-label={request.question}>
      <h3>{request.question}</h3>
      {request.reason && <p>{request.reason}</p>}
      {answered && <p>Answered</p>}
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
                aria-label={`Choose ${option.label}`}
                disabled={busy || stale}
                onClick={() => void choose(index)}
              >
                Choose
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
      {error && <p role="alert">{error}</p>}
    </section>
  );
}
