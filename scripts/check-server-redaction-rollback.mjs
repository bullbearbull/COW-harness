import { DatabaseSync } from "node:sqlite";

function check(file) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return db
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
    const hold = check(file);
    if (hold !== undefined) {
      console.error(
        (hold.reason === "result_redacted"
          ? "Rollback blocked: a Worker redaction hold is pending."
          : "Rollback blocked: a Worker unknown interruption hold is pending.") +
          " Reconcile with the upgraded server or restore a matching pre-upgrade database and image.",
      );
      process.exitCode = 1;
    } else {
      console.log(
        "No pending Worker redaction or unknown interruption holds found. Complete the remaining rollback checks.",
      );
    }
  } catch {
    console.error(
      "Rollback blocked: could not verify Worker redaction holds in the stopped database.",
    );
    process.exitCode = 1;
  }
}
