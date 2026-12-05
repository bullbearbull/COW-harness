import { pathToFileURL } from "node:url";
import Database from "better-sqlite3";

/** Run against the stopped upgraded database before restoring an older backup. */
export function assertPreservedDiscardRollbackReady(databasePath: string): void {
  const db = new Database(databasePath, { readonly: true, fileMustExist: true });
  try {
    const pending = db
      .prepare(
        `SELECT 1 FROM external_effect
         WHERE key LIKE 'preserved-ref-discard:%'
           AND (result IS NULL OR json_extract(result, '$.phase') IN ('git_deleted', 'workspace_removed'))
         UNION ALL
         SELECT 1 FROM decision
         WHERE status = 'answered' AND chosen = 1 AND answer_trust = 'principal'
           AND executed_at IS NULL AND json_extract(request, '$.action.type') = 'preserved_ref.discard'
         LIMIT 1`,
      )
      .get();
    if (pending !== undefined) {
      throw new Error("Preserved discard is unresolved. Retry or retire it before rollback.");
    }
    const pendingReplacements = db
      .prepare(
        `SELECT 1 FROM decision
         WHERE status = 'answered' AND executed_at IS NULL
           AND json_extract(request, '$.action.type') = 'pr.merge'
           AND json_extract(execution, '$.outcome') = 'no_effect'
           AND json_extract(execution, '$.detail.reason') = 'replacement_review_pending'
         LIMIT 1`,
      )
      .get();
    if (pendingReplacements !== undefined) {
      throw new Error(
        "A replacement review is still pending. Resolve or retire it before rollback.",
      );
    }
  } finally {
    db.close();
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const filename = process.argv[2] ?? process.env.COW_DATABASE;
    if (filename === undefined || filename === "") throw new Error("Missing database path.");
    assertPreservedDiscardRollbackReady(filename);
    console.log("Preserved discard rollback preflight passed.");
  } catch {
    console.error(
      "Rollback preflight failed. Verify the upgraded DB and resolve or retire pending discards and replacement reviews before rollback.",
    );
    process.exitCode = 1;
  }
}
