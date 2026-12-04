import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { errorCode, RunnerError } from "./errors.js";
import { isGeneration } from "./generation.js";

interface TrackedProcess {
  pid: number;
  start: string;
  session: string;
  issue: string;
  generation: string | null;
}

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
  private readonly rows = new Map<number, TrackedProcess>();

  constructor(
    root: string,
    private readonly boot = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim(),
    private readonly namespace = String(statSync("/proc/self/ns/pid", { bigint: true }).ino),
    private readonly warn = (message: string) => console.warn(message),
  ) {
    this.root = path.resolve(root);
    this.directory = path.join(this.root, ".runner-processes");
    this.file = path.join(this.directory, "tracked.json");
  }

  workspace(issue: string) {
    return path.join(this.root, "issues", issue, "work");
  }

  private checkDirectory(create: boolean) {
    if (create) {
      mkdirSync(this.root, { recursive: true, mode: 0o700 });
      try {
        mkdirSync(this.directory, { mode: 0o700 });
      } catch (error) {
        if (errorCode(error) !== "EEXIST") throw error;
      }
    }
    const directory = lstatSync(this.directory);
    const uid = process.geteuid?.();
    if (
      !directory.isDirectory() ||
      (directory.mode & 0o077) !== 0 ||
      (uid !== undefined && directory.uid !== uid)
    )
      throw new Error("Unsafe journal directory.");
  }

  restore(isLive: (pid: number, start: string) => boolean): TrackedProcess[] {
    let entries: unknown[];
    try {
      this.checkDirectory(false);
      const fd = openSync(
        this.file,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      );
      try {
        const info = fstatSync(fd);
        const uid = process.geteuid?.();
        if (
          !info.isFile() ||
          info.size > JOURNAL_LIMIT ||
          (info.mode & 0o077) !== 0 ||
          (uid !== undefined && info.uid !== uid)
        )
          throw new Error("Unsafe journal file.");
        const content = Buffer.alloc(info.size + 1);
        let offset = 0;
        while (offset < content.length) {
          const size = readSync(fd, content, offset, content.length - offset, offset);
          if (size === 0) break;
          offset += size;
        }
        if (offset !== info.size) throw new Error("Process journal changed while reading.");
        const document: unknown = JSON.parse(content.subarray(0, offset).toString("utf8"));
        if (document === null || typeof document !== "object") throw new Error("Invalid journal.");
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
        closeSync(fd);
      }
    } catch (error) {
      if (errorCode(error) !== "ENOENT")
        this.warn(
          "The runner process journal could not be read; starting with no restored entries.",
        );
      return [];
    }
    let discarded = 0;
    const owners = new Map<string, string>();
    for (const entry of entries) {
      if (
        !validEntry(entry) ||
        this.rows.has(entry.pid) ||
        (owners.has(entry.session) && owners.get(entry.session) !== entry.issue) ||
        !isLive(entry.pid, entry.start)
      ) {
        discarded += 1;
        continue;
      }
      owners.set(entry.session, entry.issue);
      this.rows.set(entry.pid, entry);
    }
    if (discarded) {
      this.warn("The runner discarded stale or unverifiable process journal entries.");
      try {
        this.save();
      } catch {
        this.warn("The runner could not rewrite its pruned process journal.");
      }
    }
    return [...this.rows.values()];
  }

  record(
    session: string,
    workspace: string,
    pid: number,
    start: string,
    generation: string | null,
  ) {
    const relative = path.relative(this.root, workspace).split(path.sep);
    const issue = relative[1];
    const entry = { pid, start, session, issue, generation };
    if (!validEntry(entry) || workspace !== this.workspace(entry.issue))
      throw new RunnerError("upstream", "The runner could not scope the process journal entry.");
    this.rows.set(pid, entry);
    this.save();
  }

  remove(session: string) {
    let changed = false;
    for (const [pid, row] of this.rows) {
      if (row.session === session) {
        this.rows.delete(pid);
        changed = true;
      }
    }
    if (changed) this.save();
  }

  private save() {
    let temporary: string | undefined;
    try {
      const contents = JSON.stringify({
        version: 1,
        boot: this.boot,
        namespace: this.namespace,
        entries: [...this.rows.values()],
      });
      if (Buffer.byteLength(contents) > JOURNAL_LIMIT) throw new Error("Runner journal is full.");
      this.checkDirectory(true);
      const candidate = path.join(this.directory, `${randomUUID()}.tmp`);
      const fd = openSync(candidate, "wx", 0o600);
      temporary = candidate;
      try {
        writeFileSync(fd, contents);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      renameSync(candidate, this.file);
      temporary = undefined;
      const directory = openSync(
        this.directory,
        constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
      );
      try {
        fsyncSync(directory);
      } finally {
        closeSync(directory);
      }
    } catch {
      throw new RunnerError("upstream", "The runner could not persist its process journal.");
    } finally {
      if (temporary !== undefined) {
        try {
          rmSync(temporary, { force: true });
        } catch {
          this.warn("The runner could not clear a temporary process journal file.");
        }
      }
    }
  }
}
