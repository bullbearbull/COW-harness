import { DatabaseSync } from "node:sqlite";

function check(file) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const hold = db
      .prepare(
        `SELECT json_extract(f.proposal, '$.holdReason') AS reason FROM worker_finish AS f
         LEFT JOIN agent_session AS s ON s.id = f.session_id
         WHERE f.retain_only = 1
           AND json_extract(f.proposal, '$.holdReason') IN ('result_redacted', 'interrupted_result_unknown')
           AND (
             s.finalized_at IS NULL
             OR s.state IN ('active', 'pending', 'awaitingInput', 'stale')
             OR f.checkpoints_pending = 1
           )
         LIMIT 1`,
      )
      .get();
    if (hold !== undefined) return hold.reason;

    // A prepared or terminal-looking session is not cleanup evidence. Require a
    // later, scoped discard or a finalized release with a private Runner receipt.
    const preparation = db
      .prepare(
        `SELECT 1 FROM event AS p
         LEFT JOIN agent_session AS s ON s.id = json_extract(p.payload, '$.sessionId')
         LEFT JOIN issue AS i ON i.id = s.issue_id
         LEFT JOIN external_effect AS r
           ON r.key = 'worker-runner-quiet:' || s.id || ':' || p.seq
           AND r.project_id = p.project_id
         WHERE p.type = 'session.preparing'
           AND json_type(p.payload, '$.runnerOwnerFingerprint') IS NOT NULL
           AND (
             s.id IS NULL OR s.writes IS NOT 1 OR i.project_id IS NOT p.project_id
             OR s.issue_id IS NOT json_extract(p.payload, '$.issueId')
             OR p.trust IS NOT 'relay' OR p.actor_kind IS NOT 'worker'
             OR p.actor_id IS NOT s.worker_id
             OR NOT EXISTS (
               SELECT 1 FROM event AS e
               WHERE e.seq > p.seq AND e.project_id = p.project_id
                 AND json_extract(e.payload, '$.sessionId') = s.id
                 AND json_extract(e.payload, '$.issueId') = s.issue_id
                 AND e.trust = 'relay'
                 AND (e.actor_kind = 'system' OR (e.actor_kind = 'worker' AND e.actor_id = s.worker_id))
                 AND (
                   (e.type = 'session.prepare_discarded' AND NOT EXISTS (
                     SELECT 1 FROM event AS next
                     WHERE next.seq > p.seq AND next.seq < e.seq
                       AND next.type = 'session.preparing' AND next.project_id = p.project_id
                       AND json_extract(next.payload, '$.sessionId') = s.id
                       AND json_extract(next.payload, '$.issueId') = s.issue_id
                   ))
                   OR (
                     e.type = 'session.finalized' AND s.finalized_at IS NOT NULL
                     AND json_extract(r.result, '$.disposition') = 'runner_owner_matched'
                     AND json_extract(r.result, '$.sessionId') = s.id
                     AND json_extract(r.result, '$.issueId') = s.issue_id
                     AND json_extract(r.result, '$.preparingSeq') = p.seq
                   )
                 )
             )
           )
         LIMIT 1`,
      )
      .get();
    return preparation === undefined ? undefined : "write_preparation";
  } finally {
    db.close();
  }
}

const file = process.argv[2];
if (file === undefined || file.length === 0 || file === ":memory:" || process.argv.length !== 3) {
  console.error("Usage: node scripts/check-server-redaction-rollback.mjs /path/to/stopped/cow.db");
  process.exitCode = 1;
} else {
  try {
    const reason = check(file);
    if (reason !== undefined) {
      console.error(
        (reason === "write_preparation"
          ? "Rollback blocked: an ownership-bound Worker write preparation is unresolved."
          : reason === "result_redacted"
            ? "Rollback blocked: a Worker redaction hold is pending."
            : "Rollback blocked: a Worker unknown interruption hold is pending.") +
          " Reconcile with the upgraded server or restore a matching pre-upgrade database and image.",
      );
      process.exitCode = 1;
    } else {
      console.log(
        "No unresolved Worker write preparations or pending result holds found. Complete the remaining rollback checks.",
      );
    }
  } catch {
    console.error(
      "Rollback blocked: could not verify Worker redaction holds or write preparations in the stopped database.",
    );
    process.exitCode = 1;
  }
}
