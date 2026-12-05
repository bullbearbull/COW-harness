import { ErrorCode } from "@cow-harness/protocol";
import type { Board, ChangeMeta } from "../board.js";
import type { EventLog, StoredEvent } from "../events/log.js";
import type { Messages } from "../messages.js";
import { ToolFailure } from "../tools/errors.js";

export const REPEATED_WORKER_FAILURES = 3;
const IDENTITY = "session.call_identity";
const SAMPLE = "session.failure_sample";
const CLEAR = "session.failure_clear";
const NOTICE = "session.failure_notice";
const TOOL = "session.tool_failure_observed";
const MODEL_ERRORS = new Set([
  "auth",
  "rate_limit",
  "timeout",
  "provider",
  "request",
  "plan_quota",
  "plan_preset_disabled",
  "other",
]);
export const REPEATED_WORKER_FAILURE_MESSAGE =
  "The same Worker call has repeatedly failed. Defer the task or choose a different allowed model.";
type ProjectMeta = ChangeMeta & { projectId: string };

function field(value: unknown, name: string): unknown {
  return value !== null && typeof value === "object" && Object.hasOwn(value, name)
    ? (value as Record<string, unknown>)[name]
    : undefined;
}

export function callFingerprint(
  log: EventLog,
  projectId: string,
  issueId: string,
  role: string,
  model: string | null,
  effort: string | null,
  directive: string,
): string | undefined {
  return log.workerMonitorDigest([projectId, issueId, role, model, effort, directive.trim()]);
}

export function recordCallIdentity(
  log: EventLog,
  meta: ProjectMeta,
  issueId: string,
  sessionId: string,
  fingerprint: string | undefined | null,
) {
  if (fingerprint === undefined) return;
  log.append({ ...meta, type: IDENTITY, payload: { issueId, sessionId, fingerprint } });
}

function identical(
  last: Array<{ line: Pick<StoredEvent["line"], "type" | "payload"> }>,
  fingerprint: string,
): boolean {
  const newest = last.at(-1)?.line.payload;
  const tail = last.slice(-REPEATED_WORKER_FAILURES);
  return (
    newest?.fingerprint === fingerprint &&
    typeof newest.key === "string" &&
    tail.length === REPEATED_WORKER_FAILURES &&
    tail.every(
      ({ line }) =>
        line.type === SAMPLE &&
        line.payload.fingerprint === fingerprint &&
        line.payload.key === newest.key,
    )
  );
}

export function assertWorkerCallNotRepeated(
  log: EventLog,
  projectId: string,
  issueId: string,
  fingerprint: string | undefined,
) {
  if (fingerprint === undefined) return;
  const recent = log.list({
    projectId,
    issueId,
    types: [SAMPLE, CLEAR],
    latest: REPEATED_WORKER_FAILURES,
  });
  if (identical(recent, fingerprint))
    throw new ToolFailure("conflict", REPEATED_WORKER_FAILURE_MESSAGE);
}

export function workerToolObservation(
  log: EventLog,
  meta: ProjectMeta,
  issueId: string,
  sessionId: string,
  tool: string,
  input: unknown,
  result: unknown,
  fingerprint?: string | null,
) {
  try {
    const error = ErrorCode.safeParse(field(field(result, "error"), "code"));
    const exit = field(result, "exitCode");
    const command = field(input, "argv");
    const signal = field(result, "signal");
    const failedCheck =
      tool === "run_command" &&
      (field(result, "timedOut") === true ||
        typeof signal === "string" ||
        (typeof exit === "number" && exit !== 0));
    const passedCheck = tool === "run_command" && !failedCheck && !error.success && exit === 0;
    if (!error.success && !failedCheck && !passedCheck) return;
    const key =
      failedCheck || passedCheck
        ? log.workerMonitorDigest([
            "check",
            command,
            field(input, "cwd"),
            field(result, "timedOut") === true ? "timeout" : "failed",
          ])
        : log.workerMonitorDigest(["tool", tool, error.data]);
    if (key === undefined) return;
    const timeoutKey = passedCheck
      ? log.workerMonitorDigest(["check", command, field(input, "cwd"), "timeout"])
      : undefined;
    log.append({
      ...meta,
      type: TOOL,
      payload: {
        issueId,
        sessionId,
        key,
        passed: passedCheck,
        ...(timeoutKey === undefined ? {} : { timeoutKey }),
        ...(fingerprint === undefined ? {} : { fingerprint }),
      },
    });
  } catch {
    // An observation cannot change the result of a tool that already ran.
  }
}

/** Before notice receipts existed, the note named the threshold sample's
 * source event. Preserve that delivery without treating an absent note as sent. */
function previousNotice(
  log: EventLog,
  scope: { projectId: string; issueId: string; threadId: string },
  latest: StoredEvent[],
  fingerprint: string,
  key: string | undefined,
  systemId: string,
): string | undefined {
  const earliest = [...latest];
  let before = earliest[0]?.seq;
  while (before !== undefined) {
    const page = log
      .list({
        projectId: scope.projectId,
        issueId: scope.issueId,
        types: [SAMPLE, CLEAR],
        beforeSeq: before,
        latest: 128,
      })
      .reverse();
    for (const sample of page) {
      if (
        sample.line.type !== SAMPLE ||
        sample.line.payload.fingerprint !== fingerprint ||
        sample.line.payload.key !== key
      ) {
        before = undefined;
        break;
      }
      earliest.unshift(sample);
      earliest.pop();
      before = sample.seq;
    }
    if (page.length < 128) break;
  }
  const cause = earliest[REPEATED_WORKER_FAILURES - 1]?.line.causedBy;
  if (cause === undefined) return undefined;
  return log
    .list({
      projectId: scope.projectId,
      threadId: scope.threadId,
      types: ["message.thread.note"],
      causedBy: cause,
    })
    .find(
      ({ line }) =>
        line.actor.kind === "system" &&
        line.actor.id === systemId &&
        field(line.payload.body, "text") === REPEATED_WORKER_FAILURE_MESSAGE,
    )?.line.id;
}

export function attachRepeatedFailureMonitoring({
  log,
  board,
  messages,
  systemId,
}: {
  log: EventLog;
  board: Board;
  messages: Messages;
  systemId: string;
}) {
  return log.subscribeBeforeCommit(({ line }: StoredEvent) => {
    try {
      const alert = log.savepoint(() => {
        let sessionId: unknown;
        let issueId: unknown;
        let key: string | undefined;
        let clear = false;
        let alternateClearKey: unknown;
        let modelSuccess = false;
        let activeFingerprint: unknown;
        if (line.type === "model.turn" && line.actor.kind === "worker") {
          sessionId = field(line.payload.refs, "sessionId");
          issueId = field(line.payload.refs, "issueId");
          activeFingerprint = line.payload.callFingerprint;
          const kind = line.payload.errorKind;
          if (
            typeof line.payload.error === "string" &&
            typeof kind === "string" &&
            MODEL_ERRORS.has(kind)
          )
            key = `model:${kind}`;
          modelSuccess = line.payload.error === undefined;
          clear = modelSuccess;
        } else if (
          line.type === TOOL ||
          line.type === "session.commit_rejected" ||
          line.type === "session.verification_rejected" ||
          line.type === "session.updated"
        ) {
          ({ sessionId, issueId } = line.payload);
          if (line.type === TOOL && line.actor.kind === "worker") {
            activeFingerprint = line.payload.fingerprint;
            const observed = line.payload.key;
            key =
              typeof observed === "string" && /^[0-9a-f]{64}$/u.test(observed)
                ? observed
                : undefined;
            clear = key !== undefined && line.payload.passed === true;
            if (clear) alternateClearKey = line.payload.timeoutKey;
          }
          if (line.type === "session.commit_rejected" && typeof line.payload.rule === "string")
            key = log.workerMonitorDigest(["commit_check", line.payload.rule]);
          if (line.type === "session.verification_rejected") key = "verification:limit";
          if (line.type === "session.updated")
            clear = field(line.payload.state, "to") === "complete";
        }
        if (
          typeof sessionId !== "string" ||
          typeof issueId !== "string" ||
          (key === undefined && !clear)
        )
          return;
        // Calls without an installation key have no trustworthy equality evidence.
        if (log.workerMonitorDigest([]) === undefined) return;
        const session = board.getSession(sessionId);
        const issue = board.getIssue(issueId);
        if (
          session?.issueId !== issueId ||
          issue?.projectId !== line.project ||
          (line.actor.kind === "worker" && line.actor.id !== session.workerId)
        )
          return;
        const fingerprint =
          activeFingerprint === undefined
            ? log.list({
                projectId: line.project,
                sessionId,
                issueId,
                types: [IDENTITY],
                latest: 1,
              })[0]?.line.payload.fingerprint
            : activeFingerprint;
        if (typeof fingerprint !== "string") return;
        const from = { kind: "system" as const, id: systemId };
        const meta = {
          projectId: line.project,
          threadId: issue.threadId,
          trust: "relay" as const,
          actor: from,
          causedBy: line.id,
        };
        const previous = log.list({
          projectId: line.project,
          issueId,
          types: [SAMPLE, CLEAR],
          latest: REPEATED_WORKER_FAILURES,
        });
        if (clear) {
          const last = previous.at(-1)?.line;
          if (
            last?.type !== SAMPLE ||
            last.payload.fingerprint !== fingerprint ||
            (key !== undefined &&
              last.payload.key !== key &&
              last.payload.key !== alternateClearKey) ||
            (modelSuccess &&
              (typeof last.payload.key !== "string" || !last.payload.key.startsWith("model:")))
          )
            return;
          log.append({ ...meta, type: CLEAR, payload: { issueId, sessionId } });
          return;
        }
        const last = previous.at(-1)?.line;
        const lastStreak = last?.payload.streak;
        const sameStreak =
          last?.type === SAMPLE &&
          last.payload.fingerprint === fingerprint &&
          last.payload.key === key;
        const streak = sameStreak && typeof lastStreak === "string" ? lastStreak : line.id;
        const inheritedNotice = sameStreak ? last?.payload.legacyNoticeId : undefined;
        const legacyNotice =
          typeof inheritedNotice === "string"
            ? inheritedNotice
            : lastStreak === undefined &&
                sameStreak &&
                issue.threadId !== null &&
                identical(previous, fingerprint)
              ? previousNotice(
                  log,
                  { projectId: line.project, issueId, threadId: issue.threadId },
                  previous,
                  fingerprint,
                  key,
                  systemId,
                )
              : undefined;
        // Record the old delivery with the evidence, not the receipt. A
        // failed receipt write must not forget that the legacy note exists.
        const sample = log.append({
          ...meta,
          type: SAMPLE,
          payload: {
            issueId,
            sessionId,
            fingerprint,
            key,
            streak,
            ...(legacyNotice === undefined ? {} : { legacyNoticeId: legacyNotice }),
          },
        });
        if (!identical([...previous, { line: sample }], fingerprint)) return;
        if (issue.threadId === null) return;
        return { from, threadId: issue.threadId, issueId, sessionId, streak, legacyNotice };
      });
      if (alert === undefined) return;
      // Failed notices must not roll back the already recorded evidence.
      log.savepoint(() => {
        const thread = board.getThread(alert.threadId);
        if (thread?.projectId !== line.project) return;
        const lastNotice = log.list({
          projectId: line.project,
          issueId: alert.issueId,
          types: [NOTICE],
          latest: 1,
        })[0]?.line;
        if (lastNotice?.payload.streak === alert.streak) return;
        const noteId =
          alert.legacyNotice ??
          messages.post({
            projectId: line.project,
            threadId: alert.threadId,
            trust: "relay",
            from: alert.from,
            to: { kind: "orchestrator", id: thread.orchestratorId },
            kind: "thread.note",
            body: { text: REPEATED_WORKER_FAILURE_MESSAGE },
            causedBy: line.id,
          }).id;
        log.append({
          projectId: line.project,
          threadId: alert.threadId,
          actor: alert.from,
          trust: "relay",
          type: NOTICE,
          causedBy: noteId,
          payload: { issueId: alert.issueId, sessionId: alert.sessionId, streak: alert.streak },
        });
      });
    } catch {
      // Do not fail the source event because monitoring or notification failed.
    }
  });
}
