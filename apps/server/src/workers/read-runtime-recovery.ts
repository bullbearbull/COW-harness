import { OPEN_SESSION_STATES } from "@cow-harness/policy";
import type { Board } from "../board.js";
import type { EventLog } from "../events/log.js";

/** Restore capacity without touching unproven, external, or write runtimes. */
export function recoverEphemeralReads(board: Board, log: EventLog, systemActorId: string): void {
  let afterSeq = 0;
  for (;;) {
    const batch = log.list({ types: ["session.created"], afterSeq, limit: 256 });
    if (batch.length === 0) break;
    for (const { seq, line } of batch) {
      afterSeq = seq;
      const { sessionId, issueId, workerId, runtime } = line.payload;
      if (
        runtime !== "ephemeral_read" ||
        typeof sessionId !== "string" ||
        line.payload.writes !== false ||
        line.payload.branch !== null
      )
        continue;
      log.transaction(() => {
        const row = board.getSession(sessionId);
        if (
          row === undefined ||
          row.writes ||
          row.branch !== null ||
          row.headSha !== null ||
          !OPEN_SESSION_STATES.some((state) => state === row.state) ||
          row.issueId !== issueId ||
          row.workerId !== workerId
        )
          return;
        const issue = board.getIssue(row.issueId);
        if (
          issue === undefined ||
          issue.projectId !== line.project ||
          issue.threadId !== line.thread
        )
          return;
        const meta = {
          projectId: line.project,
          threadId: line.thread,
          actor: { kind: "system" as const, id: systemActorId },
          trust: "relay" as const,
          causedBy: line.id,
        };
        board.setSessionState(sessionId, "error", meta);
        board.addActivity(
          {
            sessionId,
            authorId: systemActorId,
            type: "error",
            body: "The local read-only Worker was interrupted by an engine restart.",
          },
          meta,
        );
        log.append({
          ...meta,
          type: "session.read_runtime_interrupted",
          payload: { sessionId, issueId: row.issueId, previousState: row.state },
        });
      });
    }
  }
}
