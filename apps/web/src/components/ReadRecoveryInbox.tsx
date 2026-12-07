import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import type {
  BoardClient,
  ReadRecoveryBatch,
  ReadRecoveryChoice,
  ReadRecoveryReceipt,
  ReadRecoveryTicket,
} from "../api/board";
import { useBoardRead } from "../api/board-read";
import { ApiError } from "../api/client";

interface Props {
  api: BoardClient;
  revision: number;
  onIssue: (id: string) => void;
  onThread: (id: string) => void;
}

const labels: Record<ReadRecoveryTicket["status"], string> = {
  awaiting_approval: "Awaiting approval",
  expired: "Expired",
  superseded: "Superseded",
  approved_waiting: "Approved · Not sent",
  declined: "Declined",
};

const recoveryLabels = {
  recovered: "Sent · Result recovered · Waiting to continue",
  unknown: "On hold · Send result unknown",
  dispatching: "Sending · Not yet confirmed",
};
const choiceLabels: Record<ReadRecoveryChoice, string> = {
  continue: "Continue",
  do_not_send: "Do not send",
};

function ticketKey({
  sessionId,
  generation,
  checkpoint,
}: ReadRecoveryTicket | ReadRecoveryReceipt) {
  return JSON.stringify([sessionId, generation, checkpoint]);
}

function Time({ value }: { value: number }) {
  const date = new Date(value);
  return <time dateTime={date.toISOString()}>{date.toLocaleString()}</time>;
}

export function ReadRecoveryInbox(props: Props) {
  const [scope, setScope] = useState({ api: props.api, epoch: 0 });
  // Never retain one connection's owner-only recovery data on another connection.
  if (scope.api !== props.api) {
    setScope({ api: props.api, epoch: scope.epoch + 1 });
    return null;
  }
  return <ScopedReadRecovery key={scope.epoch} {...props} />;
}

function ScopedReadRecovery({ api, revision, onIssue, onThread }: Props) {
  const load = useCallback((signal: AbortSignal) => api.listReadRecovery(signal), [api]);
  const read = useBoardRead(load, revision);
  const active = useRef<AbortController | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveFailed, setSaveFailed] = useState<
    "rejected" | { key: string; choice: ReadRecoveryChoice; retryReason?: string } | false
  >(false);
  const [receipts, setReceipts] = useState<ReadonlyMap<string, ReadRecoveryReceipt>>(new Map());
  const [, updateTime] = useState(0);
  useLayoutEffect(() => () => active.current?.abort(), []);

  const now = Date.now();
  let nextExpiry = Infinity;
  for (const batch of read.data ?? []) {
    for (const ticket of batch.tickets) {
      if (ticket.status !== "declined" && ticket.status !== "superseded" && ticket.expiresAt > now)
        nextExpiry = Math.min(nextExpiry, ticket.expiresAt);
    }
  }
  useEffect(() => {
    if (!Number.isFinite(nextExpiry)) return;
    // A local deadline changes the display only; it never polls the server.
    const timer = setTimeout(
      () => updateTime((tick) => tick + 1),
      Math.max(0, Math.min(nextExpiry - Date.now(), 2_147_483_647)),
    );
    return () => clearTimeout(timer);
  }, [nextExpiry]);

  const dispatching =
    read.error === undefined &&
    read.data?.some((batch) => batch.tickets.some((t) => t.recovery?.state === "dispatching"));
  useEffect(() => {
    if (!dispatching || read.loading) return;
    const timer = setTimeout(read.reload, 5_000);
    return () => clearTimeout(timer);
  }, [dispatching, read.loading, read.reload]);

  const retryUnconfirmed =
    typeof saveFailed === "object" &&
    saveFailed.retryReason !== undefined &&
    read.data?.some((batch) =>
      batch.tickets.some(
        (t) =>
          ticketKey(t) === saveFailed.key &&
          t.status === "approved_waiting" &&
          t.choice === "continue" &&
          t.recovery?.state === "held" &&
          t.recovery.reason === saveFailed.retryReason,
      ),
    );
  const unconfirmed =
    typeof saveFailed === "object" &&
    saveFailed.retryReason === undefined &&
    (read.data === undefined ||
      read.data.some((batch) =>
        batch.tickets.some(
          (t) =>
            ticketKey(t) === saveFailed.key &&
            t.status === "awaiting_approval" &&
            t.choice === null &&
            t.expiresAt > now,
        ),
      ));

  function canChoose(ticket: ReadRecoveryTicket, choice: ReadRecoveryChoice): boolean {
    const key = ticketKey(ticket);
    if (
      saving ||
      read.loading ||
      read.error !== undefined ||
      ticket.expiresAt <= Date.now() ||
      (choice === "continue" && !ticket.stopConfirmed)
    )
      return false;
    if (unconfirmed && (saveFailed.key !== key || saveFailed.choice !== choice)) return false;
    if (ticket.status === "awaiting_approval") return ticket.choice === null && !receipts.has(key);
    const recovery = ticket.recovery;
    return (
      choice === "continue" &&
      ticket.status === "approved_waiting" &&
      ticket.choice === choice &&
      recovery?.state === "held" &&
      recovery.reason !== "preflight_changed" &&
      recovery.reason !== "result_rejected"
    );
  }

  async function choose(ticket: ReadRecoveryTicket, choice: ReadRecoveryChoice) {
    if (active.current !== null || !canChoose(ticket, choice)) return;
    const controller = new AbortController();
    active.current = controller;
    setSaving(true);
    setSaveFailed(false);
    try {
      const receipt = await api.chooseReadRecovery(
        {
          sessionId: ticket.sessionId,
          generation: ticket.generation,
          checkpoint: ticket.checkpoint,
          choice,
        },
        controller.signal,
      );
      const key = ticketKey(ticket);
      if (ticketKey(receipt) !== key || receipt.choice !== choice)
        throw new Error("Unexpected read recovery receipt.");
      if (!controller.signal.aborted)
        setReceipts((previous) => new Map(previous).set(key, receipt));
    } catch (error) {
      if (!controller.signal.aborted)
        setSaveFailed(
          error instanceof ApiError &&
            error.status < 500 &&
            error.status !== 408 &&
            error.code !== "upstream"
            ? "rejected"
            : {
                key: ticketKey(ticket),
                choice,
                ...(ticket.status === "approved_waiting" && ticket.recovery?.state === "held"
                  ? { retryReason: ticket.recovery.reason }
                  : {}),
              },
        );
    } finally {
      if (!controller.signal.aborted) {
        read.reload();
        active.current = null;
        setSaving(false);
      }
    }
  }

  if (!saveFailed && read.error === undefined && !read.data?.length) return null;
  return (
    <section aria-label="Read recovery notices">
      {saveFailed === "rejected" && (
        <p role="alert">The server rejected the read recovery choice.</p>
      )}
      {unconfirmed && (
        <p role="alert">Choice not confirmed. Refresh, then retry only the same choice.</p>
      )}
      {retryUnconfirmed && (
        <p role="alert">Continue retry not confirmed. Refresh to check its status.</p>
      )}
      {(unconfirmed || Boolean(read.data?.length)) && (
        <button type="button" onClick={read.reload} disabled={read.loading}>
          Refresh
        </button>
      )}
      {read.error !== undefined ? (
        <>
          <p role="alert">Could not load read recovery notices.</p>
          <button type="button" onClick={read.reload} disabled={read.loading}>
            Retry read recovery
          </button>
        </>
      ) : (
        read.data?.map((batch) => (
          <RecoveryCard
            key={batch.id}
            batch={batch}
            now={now}
            canChoose={canChoose}
            receipts={receipts}
            onOpen={read.reload}
            onChoose={choose}
            onIssue={onIssue}
            onThread={onThread}
          />
        ))
      )}
    </section>
  );
}

function RecoveryCard({
  batch,
  now,
  canChoose,
  receipts,
  onOpen,
  onChoose,
  onIssue,
  onThread,
}: {
  batch: ReadRecoveryBatch;
  now: number;
  canChoose: (ticket: ReadRecoveryTicket, choice: ReadRecoveryChoice) => boolean;
  receipts: ReadonlyMap<string, ReadRecoveryReceipt>;
  onOpen: () => void;
  onChoose: (ticket: ReadRecoveryTicket, choice: ReadRecoveryChoice) => Promise<void>;
  onIssue: Props["onIssue"];
  onThread: Props["onThread"];
}) {
  const [expanded, setExpanded] = useState(false);
  const id = useId();
  return (
    <article className="board-issues">
      <h3>
        <button
          type="button"
          aria-expanded={expanded}
          aria-controls={id}
          onClick={() => {
            setExpanded(!expanded);
            if (!expanded) onOpen();
          }}
        >
          Restart read recovery · <Time value={batch.createdAt} /> · {batch.tickets.length}{" "}
          {batch.tickets.length === 1 ? "session" : "sessions"}
        </button>
      </h3>
      <div id={id} hidden={!expanded}>
        {expanded && (
          <>
            <p>Resend cost: unknown</p>
            <ul className="board-issues">
              {batch.tickets.map((ticket) => {
                const key = ticketKey(ticket);
                const receipt = receipts.get(key);
                const choice = ticket.choice ?? receipt?.choice ?? null;
                const chosenAt = ticket.chosenAt ?? receipt?.chosenAt ?? null;
                const status =
                  ticket.status !== "awaiting_approval"
                    ? ticket.status
                    : choice === "continue"
                      ? "approved_waiting"
                      : choice === "do_not_send"
                        ? "declined"
                        : ticket.expiresAt <= now
                          ? "expired"
                          : ticket.status;
                const { recovery } = ticket;
                return (
                  <li key={key} aria-label={`Read session ${ticket.sessionId}`}>
                    <strong>Session: {ticket.sessionId}</strong>
                    <p>Role: {ticket.roleId}</p>
                    <p>
                      Status:{" "}
                      {recovery?.state === "held"
                        ? `On hold · ${recovery.reason}`
                        : recovery
                          ? recoveryLabels[recovery.state]
                          : labels[status]}
                    </p>
                    <p>
                      {ticket.stopConfirmed ? "Runner stop confirmed" : "Runner stop not confirmed"}
                    </p>
                    <p>
                      Expires: <Time value={ticket.expiresAt} />
                    </p>
                    {choice !== null && (
                      <p>
                        Choice: {choiceLabels[choice]} · Project owner (name unavailable)
                        {chosenAt !== null && (
                          <>
                            {" "}
                            · <Time value={chosenAt} />
                          </>
                        )}
                      </p>
                    )}
                    <div className="board-actions">
                      {ticket.issueId !== "" && (
                        <button type="button" onClick={() => onIssue(ticket.issueId)}>
                          Open issue: {ticket.issueId}
                        </button>
                      )}
                      {ticket.threadId !== null && (
                        <button type="button" onClick={() => onThread(ticket.threadId ?? "")}>
                          Open thread: {ticket.threadId}
                        </button>
                      )}
                      <button
                        type="button"
                        disabled={!canChoose(ticket, "continue")}
                        onClick={() => void onChoose(ticket, "continue")}
                      >
                        Continue
                      </button>
                      <button
                        type="button"
                        disabled={!canChoose(ticket, "do_not_send")}
                        onClick={() => void onChoose(ticket, "do_not_send")}
                      >
                        Do not send
                      </button>
                    </div>
                  </li>
                );
              })}
            </ul>
          </>
        )}
      </div>
    </article>
  );
}
