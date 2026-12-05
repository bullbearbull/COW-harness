import { ErrorCode } from "@cow-harness/protocol";
import type { Board, ChangeMeta } from "../board.js";
import type { EventLog, StoredEvent } from "../events/log.js";
import type { Messages } from "../messages.js";
import { ToolFailure } from "../tools/errors.js";

export const REPEATED_WORKER_FAILURES = 3;
const IDENTITY = "session.call_identity";
const SAMPLE = "session.failure_sample";
const CLEAR = "session.failure_clear";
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
const BLOCKED =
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
): string {
  return log.workerMonitorDigest([projectId, issueId, role, model, effort, directive.trim()]);
}

export function recordCallIdentity(
  log: EventLog,
  meta: ProjectMeta,
  issueId: string,
  sessionId: string,
  fingerprint: string,
) {
  log.append({ ...meta, type: IDENTITY, payload: { issueId, sessionId, fingerprint } });
}

function identical(last: StoredEvent[], fingerprint: string): boolean {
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
  fingerprint: string,
) {
  const recent = log.list({
    projectId,
    issueId,
    types: [SAMPLE, CLEAR],
    latest: REPEATED_WORKER_FAILURES,
  });
  if (identical(recent, fingerprint)) throw new ToolFailure("conflict", BLOCKED);
}

export function workerToolObservation(
  log: EventLog,
  meta: ProjectMeta,
  issueId: string,
  sessionId: string,
  tool: string,
  input: unknown,
  result: unknown,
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
    if (!error.success && !failedCheck) return;
    const key = failedCheck
      ? log.workerMonitorDigest([
          "check",
          command,
          field(input, "cwd"),
          field(result, "timedOut") === true ? "timeout" : "failed",
        ])
      : log.workerMonitorDigest(["tool", tool, error.data]);
    log.append({ ...meta, type: TOOL, payload: { issueId, sessionId, key } });
  } catch {
    // An observation cannot change the result of a tool that already ran.
  }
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
    let sessionId: unknown;
    let issueId: unknown;
    let key: string | undefined;
    let clear = false;
    if (line.type === "model.turn" && line.actor.kind === "worker") {
      sessionId = field(line.payload.refs, "sessionId");
      issueId = field(line.payload.refs, "issueId");
      const kind = line.payload.errorKind;
      if (
        typeof line.payload.error === "string" &&
        typeof kind === "string" &&
        MODEL_ERRORS.has(kind)
      )
        key = `model:${kind}`;
    } else if (
      line.type === TOOL ||
      line.type === "session.commit_rejected" ||
      line.type === "session.verification_rejected" ||
      line.type === "session.updated"
    ) {
      ({ sessionId, issueId } = line.payload);
      if (
        line.type === TOOL &&
        line.actor.kind === "worker" &&
        typeof line.payload.key === "string"
      )
        key = /^[0-9a-f]{64}$/u.test(line.payload.key) ? line.payload.key : undefined;
      if (line.type === "session.commit_rejected" && typeof line.payload.rule === "string")
        key = log.workerMonitorDigest(["commit_check", line.payload.rule]);
      if (line.type === "session.verification_rejected") key = "verification:limit";
      clear = line.type === "session.updated" && field(line.payload.state, "to") === "complete";
    }
    if (
      typeof sessionId !== "string" ||
      typeof issueId !== "string" ||
      (key === undefined && !clear)
    )
      return;
    try {
      log.savepoint(() => {
        const session = board.getSession(sessionId);
        const issue = board.getIssue(issueId);
        if (
          session?.issueId !== issueId ||
          issue?.projectId !== line.project ||
          (line.actor.kind === "worker" && line.actor.id !== session.workerId)
        )
          return;
        const from = { kind: "system" as const, id: systemId };
        const meta = {
          projectId: line.project,
          threadId: issue.threadId,
          trust: "relay" as const,
          actor: from,
          causedBy: line.id,
        };
        if (clear) {
          if (
            log.list({ projectId: line.project, issueId, types: [SAMPLE, CLEAR], latest: 1 })[0]
              ?.line.type !== SAMPLE
          )
            return;
          log.append({ ...meta, type: CLEAR, payload: { issueId, sessionId } });
          return;
        }
        const recorded = log.list({
          projectId: line.project,
          sessionId,
          issueId,
          types: [IDENTITY],
          latest: 1,
        })[0];
        const fingerprint = recorded?.line.payload.fingerprint;
        if (typeof fingerprint !== "string") return;
        const previous = log.list({
          projectId: line.project,
          issueId,
          types: [SAMPLE, CLEAR],
          latest: REPEATED_WORKER_FAILURES,
        });
        log.append({ ...meta, type: SAMPLE, payload: { issueId, sessionId, fingerprint, key } });
        if (identical(previous, fingerprint)) return;
        const resolved = log.list({
          projectId: line.project,
          issueId,
          types: [SAMPLE, CLEAR],
          latest: REPEATED_WORKER_FAILURES,
        });
        if (!identical(resolved, fingerprint) || issue.threadId === null) return;
        const thread = board.getThread(issue.threadId);
        if (thread?.projectId !== line.project) return;
        messages.post({
          projectId: line.project,
          threadId: issue.threadId,
          trust: "relay",
          from,
          to: { kind: "orchestrator", id: thread.orchestratorId },
          kind: "thread.note",
          body: { text: BLOCKED },
          causedBy: line.id,
        });
      });
    } catch {
      // Do not fail the model, tool, or state change because monitoring failed.
    }
  });
}
