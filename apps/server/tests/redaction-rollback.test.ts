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

function rollbackSchema(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE agent_session (
      id TEXT PRIMARY KEY, state TEXT, finalized_at TEXT, writes INTEGER,
      issue_id TEXT, worker_id TEXT
    );
    CREATE TABLE worker_finish (
      session_id TEXT, retain_only INTEGER, proposal TEXT, checkpoints_pending INTEGER
    );
    CREATE TABLE issue (id TEXT PRIMARY KEY, project_id TEXT);
    CREATE TABLE external_effect (key TEXT PRIMARY KEY, project_id TEXT, result TEXT);
    CREATE TABLE event (
      seq INTEGER PRIMARY KEY, project_id TEXT, type TEXT,
      actor_kind TEXT, actor_id TEXT, trust TEXT, payload TEXT
    );
  `);
}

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
      rollbackSchema(db);
      db.exec(`
        INSERT INTO agent_session (id, state, finalized_at) VALUES ('fixture', 'error', 'done');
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

it.each(["session.prepare_discarded", "session.finalized"])(
  "blocks an ownership-bound preparation until later scoped %s evidence",
  (resolved) => {
    const dir = mkdtempSync(join(tmpdir(), "cow-write-rollback-"));
    const file = join(dir, "stopped-private-fixture.sqlite");
    const db = new DatabaseSync(file);
    try {
      rollbackSchema(db);
      const session = "scoped-session-fixture";
      const issue = "scoped-issue-fixture";
      const project = "scoped-project-fixture";
      const worker = "scoped-worker-fixture";
      const fingerprint = "private-owner-fingerprint-fixture";
      const token = "not-a-real-secret-token-fixture";
      db.prepare("INSERT INTO issue VALUES (?, ?)").run(issue, project);
      db.prepare("INSERT INTO agent_session VALUES (?, 'canceled', NULL, 1, ?, ?)").run(
        session,
        issue,
        worker,
      );
      const insert = db.prepare("INSERT INTO event VALUES (?, ?, ?, 'worker', ?, 'relay', ?)");
      const record = (seq: number, type: string, body: object = {}, projectId = project) =>
        insert.run(
          seq,
          projectId,
          type,
          worker,
          JSON.stringify({ sessionId: session, issueId: issue, ...body }),
        );
      const check = (status: number, expected?: string) => {
        const before = readFileSync(file);
        const result = spawnSync(process.execPath, [script, file], { encoding: "utf8" });
        expect(result.status).toBe(status);
        if (expected !== undefined) expect(result.stderr).toContain(expected);
        const output = result.stdout + result.stderr;
        for (const privateValue of [session, issue, project, worker, fingerprint, token, file])
          expect(output).not.toContain(privateValue);
        expect(readFileSync(file)).toEqual(before);
      };
      // An old preparation without an owner mark is not new rollback evidence.
      record(1, "session.preparing");
      check(0);
      record(2, "session.preparing", { runnerOwnerFingerprint: fingerprint, token });
      record(3, "session.prepared");
      record(4, "session.prepare_retirement_selected");
      record(5, resolved, {}, "unrelated-project-fixture");
      check(1, "an ownership-bound Worker write preparation is unresolved");
      record(6, resolved);
      if (resolved === "session.finalized") {
        // An event alone is insufficient without the matching release on the row.
        check(1, "an ownership-bound Worker write preparation is unresolved");
        db.prepare("UPDATE agent_session SET finalized_at = 'confirmed' WHERE id = ?").run(session);
        check(1, "an ownership-bound Worker write preparation is unresolved");
        db.prepare("INSERT INTO external_effect VALUES (?, ?, ?)").run(
          `worker-runner-quiet:${session}:2`,
          project,
          JSON.stringify({
            disposition: "runner_owner_matched",
            sessionId: session,
            issueId: "unrelated-issue",
            preparingSeq: 2,
          }),
        );
        check(1, "an ownership-bound Worker write preparation is unresolved");
        db.prepare("UPDATE external_effect SET result = json_set(result, '$.issueId', ?)").run(
          issue,
        );
      }
      check(0);
      record(7, "session.preparing", { runnerOwnerFingerprint: fingerprint });
      check(1, "an ownership-bound Worker write preparation is unresolved");
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

it("fails closed without printing a stopped database it cannot verify", () => {
  const dir = mkdtempSync(join(tmpdir(), "cow-incomplete-rollback-"));
  const file = join(dir, "missing-private-fixture.sqlite");
  try {
    const missing = spawnSync(process.execPath, [script, file], { encoding: "utf8" });
    expect(missing.status).toBe(1);
    expect(missing.stderr).toContain("could not verify");
    expect(missing.stdout + missing.stderr).not.toContain(file);

    const db = new DatabaseSync(file);
    try {
      rollbackSchema(db);
      db.exec(`INSERT INTO event VALUES
        (1, 'private-scope-fixture', 'session.preparing', 'worker', 'private-actor-fixture', 'relay', '{invalid fixture payload');`);
      const before = readFileSync(file);
      const unverifiable = spawnSync(process.execPath, [script, file], { encoding: "utf8" });
      expect(unverifiable.status).toBe(1);
      expect(unverifiable.stderr).toContain("could not verify");
      expect(unverifiable.stdout + unverifiable.stderr).not.toMatch(
        /private-|invalid fixture payload/,
      );
      expect(readFileSync(file)).toEqual(before);
    } finally {
      db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
