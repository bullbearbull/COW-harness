import type Database from "better-sqlite3";
import { type RecoveredRead, recordReadRecovery } from "./read-recovery.js";

interface Scope {
  projectId: string;
  roleId: string;
  sessionId: string;
}

interface Approval extends Scope {
  generation: number;
  checkpoint: number;
}

const scope = ({ projectId, roleId, sessionId }: Scope) => [projectId, roleId, sessionId];
const where = "project_id = ? AND role_id = ? AND session_id = ?";
const holder = `${where} AND boot_id = ? AND generation = ?`;
const approvalWindowMs = 15 * 60_000;

const reentryEligible = `AND EXISTS (SELECT 1 FROM agent_session s WHERE s.id = read_worker_owner.session_id
            AND (s.state IN ('pending', 'active', 'awaitingInput') OR (s.state = 'error' AND (
              SELECT EXISTS (SELECT 1 FROM event recovery
                WHERE recovery.project_id = terminal.project_id AND recovery.thread_id IS terminal.thread_id
                  AND recovery.actor_kind = 'system' AND terminal.actor_kind = 'system'
                  AND recovery.actor_id = terminal.actor_id
                  AND terminal.trust = 'relay' AND recovery.trust = 'relay'
                  AND recovery.caused_by = terminal.caused_by AND recovery.seq > terminal.seq
                  AND recovery.type IN ('session.read_runtime_interrupted', 'session.read_runtime_lost')
                  AND json_extract(recovery.payload, '$.sessionId') = s.id
                  AND json_extract(recovery.payload, '$.issueId') = s.issue_id
                  AND json_extract(recovery.payload, '$.previousState') = json_extract(terminal.payload, '$.state.from')
                  AND json_extract(terminal.payload, '$.state.from') IN ('pending', 'active', 'awaitingInput')
                  AND json_extract(terminal.payload, '$.state.to') = 'error')
              FROM event terminal
              WHERE terminal.project_id = read_worker_owner.project_id AND terminal.type = 'session.updated'
                AND json_extract(terminal.payload, '$.sessionId') = s.id
                AND json_extract(terminal.payload, '$.issueId') = s.issue_id
                AND json_type(terminal.payload, '$.state.to') = 'text'
              ORDER BY terminal.seq DESC LIMIT 1))))`;

export class ReadOwnershipLost extends Error {
  constructor() {
    super("This runtime no longer owns the read Worker.");
  }
}

export interface ReadOwner {
  assert(cleanup?: boolean): void;
  checkpoint(): void;
  finish(): void;
}

/** Only the Engine holding the database file lease constructs this store. */
export class ReadOwnership {
  constructor(
    private readonly db: Database.Database,
    private readonly bootId: string,
    private readonly now: () => number,
  ) {}

  generationForStop(key: Scope): number | undefined {
    const row = this.db
      .prepare(
        "SELECT project_id AS projectId, role_id AS roleId, generation FROM read_worker_owner WHERE session_id=?",
      )
      .get(key.sessionId) as { projectId: string; roleId: string; generation: number } | undefined;
    if (row && (row.projectId !== key.projectId || row.roleId !== key.roleId))
      throw new Error("Read stop ownership scope is unconfirmed.");
    return row?.generation;
  }

  recover(): void {
    // Takeover requires the existing exclusive Engine lease, never just age.
    // Approval is metadata only. Future opt-in may consider proven not-sent only.
    this.db.transaction(() => {
      const now = this.now();
      const recovered = this.db
        .prepare(`UPDATE read_worker_owner SET boot_id = ?, generation = generation + 1,
          phase = 'awaiting_approval', expires_at = ?
          WHERE boot_id <> ? AND phase <> 'finished'
          RETURNING project_id AS projectId, role_id AS roleId, session_id AS sessionId,
            generation, checkpoint, expires_at AS expiresAt`)
        .all(this.bootId, now + approvalWindowMs, this.bootId) as RecoveredRead[];
      recordReadRecovery(this.db, this.bootId, now, recovered);
    })();
  }

  claim(key: Scope): ReadOwner | undefined {
    const { changes } = this.db
      .prepare(`INSERT INTO read_worker_owner
        (project_id, role_id, session_id, boot_id, generation, checkpoint, phase, expires_at)
        SELECT i.project_id, s.role_id, s.id, ?, 1, 0, 'running', NULL
        FROM agent_session s JOIN issue i ON i.id = s.issue_id
        WHERE i.project_id = ? AND s.role_id = ? AND s.id = ?
          AND s.writes = 0 AND s.branch IS NULL AND s.state IN ('pending', 'active', 'awaitingInput')
        ON CONFLICT DO NOTHING`)
      .run(this.bootId, ...scope(key));
    return changes === 1 ? this.#owner(key, 1) : undefined;
  }

  #owner(key: Scope, generation: number): ReadOwner {
    const values = [...scope(key), this.bootId, generation];
    const change = (set: string) => {
      if (
        this.db
          .prepare(`UPDATE read_worker_owner SET ${set}
        WHERE ${holder} AND phase = 'running'`)
          .run(...values).changes !== 1
      )
        throw new ReadOwnershipLost();
    };
    return {
      assert: (cleanup = false) => {
        if (
          !this.db.open ||
          !this.db
            .prepare(`SELECT 1 FROM read_worker_owner
          WHERE ${holder} AND (phase = 'running' OR (? = 1 AND phase = 'finished'))`)
            .get(...values, Number(cleanup))
        )
          throw new ReadOwnershipLost();
      },
      checkpoint: () => change("checkpoint = checkpoint + 1"),
      finish: () => change("phase = 'finished'"),
    };
  }

  // Private transition for a future authenticated owner entry point; never starts a Worker.
  // A closed session needs recovery evidence for its latest state change, not merely a
  // previous interruption or a cleanup receipt written after an unrelated failure.
  approve(key: Approval): boolean {
    return this.#approve(key, 0);
  }

  reserveReentry(key: Approval): boolean {
    if (!this.db.inTransaction) return false;
    return this.#approve(key, 1);
  }

  hasReentryReservation(key: Approval, approvedBoot: string): boolean {
    return (
      approvedBoot === this.bootId &&
      this.db
        .prepare(`SELECT 1 FROM read_worker_owner
      WHERE ${holder} AND checkpoint = ? AND phase = 'approved' AND expires_at IS NULL`)
        .get(...scope(key), this.bootId, key.generation, key.checkpoint) !== undefined
    );
  }

  consumeReentry(key: Approval, approvedBoot: string, expiresAt: number): ReadOwner | undefined {
    if (!this.db.inTransaction || approvedBoot !== this.bootId || expiresAt <= this.now()) return;
    const changed = this.db
      .prepare(`UPDATE read_worker_owner SET phase = 'running'
        WHERE ${holder} AND checkpoint = ? AND phase = 'approved' AND expires_at IS NULL
        ${reentryEligible}`)
      .run(...scope(key), this.bootId, key.generation, key.checkpoint).changes;
    return changed === 1 ? this.#owner(key, key.generation) : undefined;
  }

  #approve(key: Approval, generationIncrement: 0 | 1): boolean {
    return (
      this.db
        .prepare(`UPDATE read_worker_owner SET phase = 'approved', expires_at = NULL, generation = generation + ?
        WHERE ${holder} AND checkpoint = ? AND phase = 'awaiting_approval' AND expires_at > ?
          ${reentryEligible}`)
        .run(
          generationIncrement,
          ...scope(key),
          this.bootId,
          key.generation,
          key.checkpoint,
          this.now(),
        ).changes === 1
    );
  }
}
