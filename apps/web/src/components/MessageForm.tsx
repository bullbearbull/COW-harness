import { type FormEvent, useRef, useState, useSyncExternalStore } from "react";
import { ApiError } from "../api/client";
import { WriteDeadlineError, withWriteDeadline } from "../api/write-deadline";

type SubmissionAttempt = { text: string; key: string; unconfirmed: boolean };
type ActiveSubmission = SubmissionAttempt & {
  request: number;
  sending: boolean;
  deadlineElapsed?: true;
};
type SubmissionSnapshot = { text: string; attempt?: ActiveSubmission; error: string };
const emptySubmission: SubmissionSnapshot = { text: "", error: "" };
const readEmptySubmission = () => emptySubmission;
const subscribeToNothing = () => () => {};

export function createMessageSubmissionStore() {
  const listeners = new Set<() => void>();
  let state = emptySubmission;
  let nextRequest = 0;
  function set(next: SubmissionSnapshot) {
    if (state === next) return;
    state = next;
    for (const listener of listeners) listener();
  }
  function matches(sent: ActiveSubmission) {
    return state.attempt?.key === sent.key && state.attempt.request === sent.request;
  }
  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getSnapshot: () => state,
    hide() {
      const { attempt, text } = state;
      if (!attempt) set(emptySubmission);
      else if (!attempt.sending && text !== attempt.text) {
        // Discard an unsent edit on access loss, but keep the unconfirmed send.
        set({ ...state, text: attempt.text });
      }
    },
    edit(text: string) {
      const { attempt, error } = state;
      if (attempt?.sending) return;
      set(attempt?.unconfirmed ? { text, attempt, error } : { text, error });
    },
    begin(disabled: boolean, allowUnconfirmedRetry: boolean): ActiveSubmission | undefined {
      const { text, attempt } = state;
      if (
        attempt?.sending ||
        !text.trim() ||
        (disabled && !(allowUnconfirmedRetry && attempt?.unconfirmed && attempt.text === text))
      )
        return undefined;
      const reusable = attempt?.text === text ? attempt : undefined;
      const sent = {
        text,
        key: reusable?.key ?? globalThis.crypto.randomUUID(),
        unconfirmed: reusable?.unconfirmed ?? false,
        request: ++nextRequest,
        sending: true,
      };
      set({ text, attempt: sent, error: "" });
      return sent;
    },
    confirm(sent: ActiveSubmission) {
      if (matches(sent) && (state.attempt?.sending || state.attempt?.deadlineElapsed)) {
        // A receipt clears its send, not a different draft typed after the deadline.
        set(state.text === sent.text ? emptySubmission : { text: state.text, error: state.error });
      }
    },
    expire(sent: ActiveSubmission) {
      if (!matches(sent) || !state.attempt?.sending) return;
      set({
        text: sent.text,
        attempt: { ...sent, sending: false, unconfirmed: true, deadlineElapsed: true },
        error: "",
      });
    },
    fail(sent: ActiveSubmission, failure: unknown) {
      if (!matches(sent) || !state.attempt?.sending) return;
      const denied =
        failure instanceof ApiError && (failure.status === 401 || failure.status === 403);
      if (definitivelyRejected(failure) && !(denied && sent.unconfirmed)) {
        set(denied ? emptySubmission : { text: sent.text, error: errorMessage(failure) });
      } else {
        set({
          text: sent.text,
          attempt: { ...sent, sending: false, unconfirmed: true },
          error: "",
        });
      }
    },
  };
}

export type MessageSubmissionStore = ReturnType<typeof createMessageSubmissionStore>;

function definitivelyRejected(failure: unknown): boolean {
  return (
    failure instanceof ApiError &&
    failure.status >= 400 &&
    failure.status < 500 &&
    failure.status !== 408
  );
}

interface Props {
  label: string;
  onSend: (text: string, submissionKey: string, signal?: AbortSignal) => Promise<unknown>;
  useSubmissionKey?: boolean;
  disabled?: boolean;
  allowUnconfirmedRetry?: boolean;
  submissionStore?: MessageSubmissionStore | undefined;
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
  submissionStore,
}: Props) {
  const snapshot = useSyncExternalStore(
    submissionStore?.subscribe ?? subscribeToNothing,
    submissionStore?.getSnapshot ?? readEmptySubmission,
  );
  const [localText, setText] = useState("");
  const [localSending, setSending] = useState(false);
  const [localError, setError] = useState("");
  const [localOutcomeUnknown, setOutcomeUnknown] = useState(false);
  const active = useRef(false);
  const attempt = useRef<SubmissionAttempt | undefined>(undefined);
  const text = submissionStore ? snapshot.text : localText;
  const sending = submissionStore ? snapshot.attempt?.sending === true : localSending;
  const error = submissionStore ? snapshot.error : localError;
  const outcomeUnknown = submissionStore
    ? snapshot.attempt?.unconfirmed === true && snapshot.attempt.text === snapshot.text
    : localOutcomeUnknown;
  const retryAvailable = allowUnconfirmedRetry && useSubmissionKey && outcomeUnknown;

  async function send(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submissionStore) {
      const sent = submissionStore.begin(disabled, allowUnconfirmedRetry && useSubmissionKey);
      if (!sent) return;
      try {
        // A temporary form remount must not end the attempt or restart its deadline.
        await withWriteDeadline(new AbortController().signal, async (signal) => {
          await onSend(sent.text, sent.key, signal);
          // A receipt that still matches can settle even if the timer already fired.
          submissionStore.confirm(sent);
        });
      } catch (failure) {
        if (failure instanceof WriteDeadlineError) submissionStore.expire(sent);
        else submissionStore.fail(sent, failure);
      }
      return;
    }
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
      if (definitivelyRejected(failure)) {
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
            if (submissionStore) {
              submissionStore.edit(event.target.value);
              return;
            }
            if (useSubmissionKey) {
              attempt.current = undefined;
              setOutcomeUnknown(false);
            }
            setText(event.target.value);
          }}
        />
      </label>
      <button type="submit" disabled={sending || !text.trim() || (disabled && !retryAvailable)}>
        {submissionStore && sending ? "Sending…" : outcomeUnknown ? "Send again" : "Send"}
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
