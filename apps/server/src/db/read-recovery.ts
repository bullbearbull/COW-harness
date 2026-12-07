import { randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import type { Engine } from "../engine.js";
import { notFound, ToolFailure } from "../tools/errors.js";

export type RecoveredRead = {
  projectId: string;
  roleId: string;
  sessionId: string;
  generation: number;
  checkpoint: number;
  expiresAt: number;
};
type Choice = "continue" | "do_not_send";
type TicketKey = Pick<RecoveredRead, "sessionId" | "generation" | "checkpoint">;
type Ticket = TicketKey & {
  roleId: string;
  expiresAt: number;
  bootId: string;
  issueId: string;
  threadId: string | null;
  sameOwner: number;
  stopConfirmed: number;
  choice: Choice | null;
  chosenAt: number | null;
};
type Batch = { id: string; bootId: string; createdAt: number };

/** Called inside the ownership transfer transaction, for newly transferred rows only. */
export function recordReadRecovery(
  db: Database.Database,
  bootId: string,
  now: number,
  reads: readonly RecoveredRead[],
): void {
  if (reads.length === 0) return;
  const eligible = db.prepare(`SELECT 1 FROM agent_session s WHERE s.id = ?
    AND (s.state IN ('pending', 'active', 'awaitingInput') OR
      (s.state = 'error' AND EXISTS (SELECT 1 FROM read_recovery_ticket t
        WHERE t.project_id = ? AND t.session_id = s.id)))
    AND NOT EXISTS (SELECT 1 FROM read_recovery_ticket t
      WHERE t.project_id = ? AND t.session_id = s.id AND t.choice = 'do_not_send')`);
  const batch = db.prepare(`INSERT INTO read_recovery_batch VALUES (?, ?, ?, ?)
    ON CONFLICT (project_id, boot_id) DO NOTHING`);
  const ticket = db.prepare(`INSERT INTO read_recovery_ticket
    (project_id, boot_id, role_id, session_id, generation, checkpoint, expires_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)`);
  const recorded = new Set<string>();
  for (const read of reads) {
    const { projectId, roleId, sessionId, generation, checkpoint, expiresAt } = read;
    if (!eligible.get(sessionId, projectId, projectId)) continue;
    if (!recorded.has(projectId)) {
      batch.run(projectId, bootId, randomUUID(), now);
      recorded.add(projectId);
    }
    ticket.run(projectId, bootId, roleId, sessionId, generation, checkpoint, expiresAt);
  }
}

const keyWhere = "t.project_id = ? AND t.session_id = ? AND t.generation = ? AND t.checkpoint = ?";
const args = (project: string, key: TicketKey) => [
  project,
  key.sessionId,
  key.generation,
  key.checkpoint,
];
// Only the latest trusted, causally linked stop proof can clear the Runner gate.
const select = `SELECT t.session_id AS sessionId, t.role_id AS roleId, t.generation, t.checkpoint,
  t.expires_at AS expiresAt, t.boot_id AS bootId, s.issue_id AS issueId, i.thread_id AS threadId,
  o.generation = t.generation AND o.checkpoint = t.checkpoint AND o.boot_id = t.boot_id
    AND o.phase = 'awaiting_approval' AND o.expires_at = t.expires_at AS sameOwner,
  t.choice, t.chosen_at AS chosenAt,
  COALESCE((SELECT e.type = 'session.read_runtime_lost' AND e.actor_id = ?
    AND e.actor_kind = 'system' AND e.trust = 'relay'
    AND json_extract(e.payload, '$.confirmedBy') IN ('runner_stop', 'workspace_not_entered')
    AND s.state NOT IN ('complete', 'canceled')
    AND EXISTS (SELECT 1 FROM event source WHERE source.id = e.caused_by AND source.seq < e.seq
      AND source.project_id = t.project_id AND source.thread_id IS i.thread_id
      AND source.type = 'session.read_runtime_owned' AND source.actor_kind = 'worker'
      AND source.actor_id = s.worker_id AND source.trust = 'relay'
      AND json_extract(source.payload, '$.sessionId') = s.id
      AND json_extract(source.payload, '$.issueId') = s.issue_id)
    FROM event e WHERE e.project_id = t.project_id AND e.thread_id IS i.thread_id
      AND json_extract(e.payload, '$.sessionId') = s.id
      AND json_extract(e.payload, '$.issueId') = s.issue_id
      AND e.type IN ('session.read_runtime_lost', 'session.read_stop_pending', 'session.cleanup_failed',
        'session.read_runtime_owned', 'session.started', 'session.preparing', 'session.prepared')
    ORDER BY e.seq DESC LIMIT 1), 0) AS stopConfirmed
  FROM read_recovery_ticket t JOIN read_worker_owner o USING (project_id, role_id, session_id)
  JOIN agent_session s ON s.id = t.session_id
  JOIN issue i ON i.id = s.issue_id AND i.project_id = t.project_id`;

function status(ticket: Ticket, now: number) {
  if (ticket.choice === "do_not_send") return "declined";
  if (!ticket.sameOwner) return "superseded";
  if (ticket.choice === "continue") return "approved_waiting";
  return ticket.expiresAt <= now ? "expired" : "awaiting_approval";
}

export function listReadRecovery(engine: Engine, project: string) {
  const db = engine.database.sqlite;
  const now = engine.clock.now();
  const batches = db
    .prepare(`SELECT notice_id AS id, boot_id AS bootId, created_at AS createdAt
    FROM read_recovery_batch WHERE project_id = ? ORDER BY created_at DESC, boot_id DESC`)
    .all(project) as Batch[];
  const rows = db
    .prepare(`${select} WHERE t.project_id = ? ORDER BY t.session_id`)
    .all(engine.system.id, project) as Ticket[];
  const grouped = new Map<string, Ticket[]>();
  for (const row of rows) {
    const group = grouped.get(row.bootId);
    if (group) group.push(row);
    else grouped.set(row.bootId, [row]);
  }
  return batches.map(({ id, bootId, createdAt }) => ({
    id,
    createdAt,
    tickets: (grouped.get(bootId) ?? []).map((ticket) => {
      const { bootId: _boot, sameOwner: _owner, stopConfirmed, ...row } = ticket;
      return { ...row, status: status(ticket, now), stopConfirmed: stopConfirmed === 1 };
    }),
  }));
}

export function chooseReadRecovery(
  engine: Engine,
  project: string,
  person: string,
  input: TicketKey & { choice: Choice },
) {
  const db = engine.database.sqlite;
  return db.transaction(() => {
    const now = engine.clock.now();
    const key = args(project, input);
    const row = db.prepare(`${select} WHERE ${keyWhere}`).get(engine.system.id, ...key) as
      | Ticket
      | undefined;
    if (!row) throw notFound("The read recovery ticket");
    if (
      !row.sameOwner ||
      row.expiresAt <= now ||
      (row.choice !== null && row.choice !== input.choice)
    )
      throw new ToolFailure("conflict", "The read recovery ticket is no longer actionable.");
    if (row.choice === null) {
      if (input.choice === "continue" && !row.stopConfirmed)
        throw new ToolFailure("conflict", "Runner stop is not confirmed.");
      db.prepare(`UPDATE read_recovery_ticket AS t SET choice = ?, chosen_by = ?, chosen_at = ?
        WHERE ${keyWhere} AND t.choice IS NULL`).run(input.choice, person, now, ...key);
    }
    return {
      sessionId: row.sessionId,
      generation: row.generation,
      checkpoint: row.checkpoint,
      choice: input.choice,
      chosenAt: row.chosenAt ?? now,
    };
  })();
}
