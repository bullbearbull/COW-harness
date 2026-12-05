import { randomUUID } from "node:crypto";
import { constants, readFileSync, statSync } from "node:fs";
import { lstat, mkdir, open, rename, rm } from "node:fs/promises";
import path from "node:path";
import { errorCode, RunnerError } from "./errors.js";
import { isGeneration } from "./generation.js";

export interface TrackedProcess {
  pid: number;
  start: string;
  session: string;
  issue: string;
  generation: string | null;
}

export type IdentityState = "live" | "gone" | "unknown";
type Observe = (pid: number, start: string) => IdentityState | Promise<IdentityState>;

const JOURNAL_LIMIT = 4 * 1024 * 1024;
const ISSUE = /^iss_[0-9A-Za-z]{1,64}$/u;
const SESSION = /^ses_[0-9A-Za-z_]{1,128}$/u;

function validEntry(value: unknown): value is TrackedProcess {
  if (value === null || typeof value !== "object") return false;
  const row = value as Partial<TrackedProcess>;
  return (
    Object.keys(row).length === 5 &&
    typeof row.pid === "number" &&
    Number.isSafeInteger(row.pid) &&
    row.pid > 1 &&
    typeof row.start === "string" &&
    /^\d{1,24}$/u.test(row.start) &&
    typeof row.session === "string" &&
    SESSION.test(row.session) &&
    typeof row.issue === "string" &&
    ISSUE.test(row.issue) &&
    (row.generation === null || isGeneration(row.generation))
  );
}

/** The runner's private journal is outside issue worktrees. It contains process IDs only. */
export class TrackedProcessJournal {
  private readonly root: string;
  private readonly directory: string;
  private readonly file: string;
  private rows = new Map<number, TrackedProcess>();
  private tail: Promise<unknown> = Promise.resolve();
  private needsArchive = false;
  private dirty = false;

  constructor(
    root: string,
    private readonly boot = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim(),
    private readonly namespace = String(statSync("/proc/self/ns/pid", { bigint: true }).ino),
    private readonly warn = (message: string) => console.warn(message),
    private readonly limit = JOURNAL_LIMIT,
  ) {
    this.root = path.resolve(root);
    this.directory = path.join(this.root, ".runner-processes");
    this.file = path.join(this.directory, "tracked.json");
  }

  workspace(issue: string) {
    return path.join(this.root, "issues", issue, "work");
  }

  private serial<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.tail.then(operation);
    this.tail = next.catch(() => {});
    return next;
  }

  private async checkDirectory(create: boolean) {
    if (create) {
      await mkdir(this.root, { recursive: true, mode: 0o700 });
      await mkdir(this.directory, { mode: 0o700 }).catch((error: unknown) => {
        if (errorCode(error) !== "EEXIST") throw error;
      });
    }
    const directory = await lstat(this.directory);
    const uid = process.geteuid?.();
    if (
      !directory.isDirectory() ||
      (directory.mode & 0o077) !== 0 ||
      (uid !== undefined && directory.uid !== uid)
    )
      throw new Error("Unsafe journal directory.");
  }

  restore(observe: Observe): Promise<TrackedProcess[]> {
    return this.serial(async () => {
      let entries: unknown[];
      try {
        await this.checkDirectory(false);
        const file = await open(
          this.file,
          constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
        );
        try {
          const info = await file.stat();
          const uid = process.geteuid?.();
          if (
            !info.isFile() ||
            info.size > this.limit ||
            (info.mode & 0o077) !== 0 ||
            (uid !== undefined && info.uid !== uid)
          )
            throw new Error("Unsafe journal file.");
          const content = Buffer.alloc(info.size + 1);
          let offset = 0;
          while (offset < content.length) {
            const { bytesRead } = await file.read(content, offset, content.length - offset, offset);
            if (!bytesRead) break;
            offset += bytesRead;
          }
          if (offset !== info.size) throw new Error("Process journal changed while reading.");
          const document: unknown = JSON.parse(content.subarray(0, offset).toString("utf8"));
          if (document === null || typeof document !== "object")
            throw new Error("Invalid journal.");
          const body = document as {
            version?: unknown;
            boot?: unknown;
            namespace?: unknown;
            entries?: unknown;
          };
          if (
            body.version !== 1 ||
            typeof body.boot !== "string" ||
            typeof body.namespace !== "string" ||
            !Array.isArray(body.entries)
          )
            throw new Error("Invalid journal.");
          if (body.boot !== this.boot || body.namespace !== this.namespace) {
            this.warn(
              "The runner process journal belongs to another boot or PID namespace; its entries were discarded.",
            );
            return [];
          }
          entries = body.entries;
        } finally {
          await file.close();
        }
      } catch (error) {
        if (errorCode(error) !== "ENOENT") {
          this.needsArchive = true;
          this.warn(
            "The runner process journal could not be read; starting with no restored entries.",
          );
        }
        return [];
      }
      const owners = new Map<string, string>();
      const keep = new Map<number, TrackedProcess>();
      const live: TrackedProcess[] = [];
      let discarded = false;
      let unknown = false;
      for (const entry of entries) {
        if (
          !validEntry(entry) ||
          this.rows.has(entry.pid) ||
          (owners.has(entry.session) && owners.get(entry.session) !== entry.issue)
        ) {
          this.needsArchive = true;
          this.warn(
            "The runner found a malformed process journal entry; the original file will be preserved.",
          );
          continue;
        }
        owners.set(entry.session, entry.issue);
        this.rows.set(entry.pid, entry);
        const state = await observe(entry.pid, entry.start);
        if (state === "gone") {
          discarded = true;
          continue;
        }
        keep.set(entry.pid, entry);
        // Unknown entries remain as no-signal verification fences until
        // their exact identity can be established (or absence confirmed).
        if (state === "unknown") unknown = true;
        live.push(entry);
      }
      if (unknown)
        this.warn("The runner retained process journal entries with unknown identities.");
      if (discarded) {
        this.warn("The runner discarded stale process journal entries.");
        try {
          await this.commit(keep);
        } catch {
          this.warn("The runner could not rewrite its pruned process journal.");
        }
      }
      return live;
    });
  }

  record(
    session: string,
    workspace: string,
    pid: number,
    start: string,
    generation: string | null,
    observe: Observe,
  ): Promise<void> {
    return this.serial(async () => {
      const issue = path.relative(this.root, workspace).split(path.sep)[1];
      const entry = { pid, start, session, issue, generation };
      if (!validEntry(entry) || workspace !== this.workspace(entry.issue))
        throw new RunnerError("upstream", "The runner could not scope the process journal entry.");
      const next = new Map(this.rows);
      next.set(pid, entry);
      if (Buffer.byteLength(this.serialize(next)) > this.limit) {
        for (const [key, row] of next) {
          if (key !== pid && (await observe(row.pid, row.start)) === "gone") next.delete(key);
        }
      }
      await this.commit(next);
    });
  }

  remove(session: string, closed?: { pid: number; start: string }): Promise<void> {
    return this.serial(async () => {
      const next = new Map(this.rows);
      for (const [pid, row] of next) {
        if (
          row.session === session &&
          (closed === undefined || (row.pid === closed.pid && row.start === closed.start))
        )
          next.delete(pid);
      }
      if (next.size !== this.rows.size || this.dirty) await this.commit(next);
    });
  }

  private serialize(rows: ReadonlyMap<number, TrackedProcess>) {
    return JSON.stringify({
      version: 1,
      boot: this.boot,
      namespace: this.namespace,
      entries: [...rows.values()],
    });
  }

  private async commit(next: Map<number, TrackedProcess>) {
    let temporary: string | undefined;
    try {
      const contents = this.serialize(next);
      if (Buffer.byteLength(contents) > this.limit) throw new Error("Runner journal is full.");
      await this.checkDirectory(true);
      if (this.needsArchive) {
        await rename(
          this.file,
          path.join(this.directory, `tracked.unreadable-${randomUUID()}.json`),
        ).catch((error: unknown) => {
          if (errorCode(error) !== "ENOENT") throw error;
        });
        this.needsArchive = false;
        this.warn(
          "The runner preserved the unreadable process journal before writing new entries.",
        );
      }
      const candidate = path.join(this.directory, `${randomUUID()}.tmp`);
      const fd = await open(candidate, "wx", 0o600);
      temporary = candidate;
      try {
        await fd.writeFile(contents);
        await fd.sync();
      } finally {
        await fd.close();
      }
      await rename(temporary, this.file);
      temporary = undefined;
      const directory = await open(
        this.directory,
        constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
      );
      try {
        await directory.sync();
      } finally {
        await directory.close();
      }
      this.rows = next;
      this.dirty = false;
    } catch {
      // Keep prior rows until a complete commit. If rename succeeded but
      // directory sync failed, the next write must reconcile the disk.
      this.dirty = true;
      throw new RunnerError("upstream", "The runner could not persist its process journal.");
    } finally {
      if (temporary !== undefined) {
        await rm(temporary, { force: true }).catch(() => {
          this.warn("The runner could not clear a temporary process journal file.");
        });
      }
    }
  }
}
