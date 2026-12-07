import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const script = fileURLToPath(
  new URL("../../../scripts/check-server-redaction-rollback.mjs", import.meta.url),
);

it.each([
  ["result_redacted", "redaction"],
  ["interrupted_result_unknown", "unknown interruption"],
])(
  "blocks downgrade on a pending %s hold without writing or printing the database",
  (reason, label) => {
    const root = mkdtempSync(join(tmpdir(), "cow-redaction-rollback-"));
    const file = join(root, "stop.sqlite");
    const db = new DatabaseSync(file);
    try {
      db.exec(`
      CREATE TABLE agent_session (id TEXT PRIMARY KEY, state TEXT, finalized_at TEXT);
      CREATE TABLE worker_finish (
        session_id TEXT, retain_only INTEGER, proposal TEXT, checkpoints_pending INTEGER
      );
      INSERT INTO agent_session VALUES ('fixture', 'error', 'done');
      INSERT INTO worker_finish VALUES ('fixture', 1, '{"holdReason":"${reason}"}', 0);
    `);
      const run = () => spawnSync(process.execPath, [script, file], { encoding: "utf8" });
      expect(run().status).toBe(0);
      db.exec("UPDATE agent_session SET finalized_at = NULL;");
      const before = readFileSync(file);
      const pending = run();
      expect(pending.status).toBe(1);
      expect(pending.stderr).toContain(`a Worker ${label} hold is pending`);
      expect(pending.stderr).not.toContain("fixture");
      expect(readFileSync(file)).toEqual(before);
      db.exec(
        "UPDATE agent_session SET finalized_at = 'done'; UPDATE worker_finish SET checkpoints_pending = 1;",
      );
      expect(run().status).toBe(1);
      db.exec(
        "UPDATE worker_finish SET checkpoints_pending = 0, proposal = '{'; UPDATE agent_session SET finalized_at = NULL;",
      );
      expect(run().stderr).toContain("could not verify Worker redaction holds");
    } finally {
      db.close();
      rmSync(root, { recursive: true, force: true });
    }
  },
);
