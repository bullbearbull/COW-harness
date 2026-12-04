import { createHash } from "node:crypto";
import type Database from "better-sqlite3";
import { maskValue } from "../tools/redact.js";

// Historically keys are at most 128 UTF-16 code units. This storage-only
// namespace exceeds that length, distinguishing receipts from legacy keys.
const PREFIX = "cow-harness:tool-idempotency:storage-only:version-1:sha256-utf16le-hex:";

export function idempotencyDigest(key: string): string {
  return PREFIX + createHash("sha256").update(key, "utf16le").digest("hex");
}

function isDigest(key: string): boolean {
  return key.startsWith(PREFIX) && /^[0-9a-f]{64}$/.test(key.slice(PREFIX.length));
}

/** Run inside the upgrade transaction; existing canonical receipts win as on replay. */
export function migrateAuditReceipts(sqlite: Database.Database): void {
  const rows = sqlite.prepare(
    "SELECT rowid AS id, actor_id AS actor, tool, key, result FROM idempotency WHERE rowid > ? ORDER BY rowid LIMIT 256",
  );
  const existing = sqlite.prepare(
    "SELECT 1 FROM idempotency WHERE actor_id = ? AND tool = ? AND key = ?",
  );
  const update = sqlite.prepare("UPDATE idempotency SET key = ?, result = ? WHERE rowid = ?");
  const remove = sqlite.prepare("DELETE FROM idempotency WHERE rowid = ?");
  let cursor = Number.MIN_SAFE_INTEGER;
  for (;;) {
    const batch = rows.all(cursor) as {
      id: number;
      actor: string;
      tool: string;
      key: string;
      result: string;
    }[];
    if (batch.length === 0) return;
    for (const { id, actor, tool, key, result } of batch) {
      if (!isDigest(key)) {
        const digest = idempotencyDigest(key);
        if (existing.get(actor, tool, digest) !== undefined) remove.run(id);
        else update.run(digest, JSON.stringify(maskValue(JSON.parse(result))), id);
      }
      cursor = id;
    }
  }
}
