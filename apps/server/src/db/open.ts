import { existsSync, realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import Database from "better-sqlite3";
import { type BetterSQLite3Database, drizzle } from "drizzle-orm/better-sqlite3";
import { migrate } from "./migrations.js";
import * as schema from "./schema.js";

export type Db = BetterSQLite3Database<typeof schema> & { $client: Database.Database };

export interface OpenedDatabase {
  sqlite: Database.Database;
  db: Db;
  close(): void;
}

/** Keep the OS-backed SQLite write reservation on a sidecar, not the data DB. */
function acquireEngineLease(path: string): Database.Database {
  const canonical = existsSync(path)
    ? realpathSync(path)
    : join(realpathSync(dirname(path)), basename(path));
  const lease = new Database(`${canonical}.engine-lock.sqlite`, { timeout: 0 });
  try {
    // The file stays in place; SQLite releases the lock on close or process exit.
    lease.exec("BEGIN IMMEDIATE");
    return lease;
  } catch (error) {
    lease.close();
    if (error instanceof Database.SqliteError && error.code === "SQLITE_BUSY") {
      throw new Error("This database is already open by another COW Engine.", { cause: error });
    }
    throw error;
  }
}

/**
 * Opens (or creates) the engine database and brings its schema up to date.
 * Pass `":memory:"` for a throwaway database in tests.
 */
export function openDatabase(path: string, options?: { engineLease?: boolean }): OpenedDatabase {
  const lease =
    options?.engineLease === true && path !== ":memory:" ? acquireEngineLease(path) : undefined;
  let sqlite: Database.Database | undefined;
  try {
    const client = new Database(path);
    sqlite = client;
    client.pragma("journal_mode = WAL");
    client.pragma("foreign_keys = ON");
    client.pragma("busy_timeout = 5000");
    migrate(client);
    return {
      sqlite: client,
      db: drizzle({ client, schema }),
      close() {
        try {
          if (client.open) client.close();
        } finally {
          if (lease?.open) lease.close();
        }
      },
    };
  } catch (error) {
    try {
      sqlite?.close();
    } finally {
      lease?.close();
    }
    throw error;
  }
}
