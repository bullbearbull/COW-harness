import * as fs from "node:fs";
import path from "node:path";
import { RunnerError } from "./errors.js";
import { isGeneration, isRunnerSessionId } from "./generation.js";

const MAX_RECORD = 4096;
const MAX_JOBS = 4096;
const issuePattern = /^iss_[0-9A-Za-z]{1,64}$/u;
const shaPattern = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;
const digestPattern = /^[0-9a-f]{64}$/u;
const phases = {
  create_intent: ["created", "cancel_intent"],
  created: ["upload_intent", "start_intent", "cancel_intent"],
  upload_intent: ["uploaded", "cancel_intent"],
  uploaded: ["start_intent", "cancel_intent"],
  start_intent: ["running", "cancel_intent"],
  running: ["result_intent", "cancel_intent"],
  result_intent: ["inspected", "cleanup_intent", "cancel_intent"],
  inspected: ["apply_intent", "cleanup_intent", "cancel_intent"],
  apply_intent: ["applied", "cancel_intent"],
  applied: ["cleanup_intent", "cancel_intent"],
  cancel_intent: ["cancel_intent", "cleanup_intent"],
  cleanup_intent: ["settled"],
  settled: [],
} as const;
type Phase = keyof typeof phases;

export interface SandboxJobRecord {
  version: 1;
  requestId: string;
  issueId: string;
  sessionId: string;
  generation: string;
  baselineHead: string;
  argvDigest: string;
  cwdDigest: string;
  timeoutMs: number;
  phase: Phase;
  evidence: "unknown" | "never_started" | "stopped" | "removed";
  applyJournalId: string | null;
  applyState: "none" | "pending" | "applied" | "rolled_back";
}
const immutable = [
  ...(["version", "requestId", "issueId", "sessionId", "generation"] as const),
  ...(["baselineHead", "argvDigest", "cwdDigest", "timeoutMs"] as const),
] as const;
const keys = [...immutable, "phase", "evidence", "applyJournalId", "applyState"] as const;

function fail(): never {
  throw new RunnerError("conflict", "Sandbox job records could not be verified.");
}
function matches(value: unknown, pattern: RegExp): value is string {
  return typeof value === "string" && value.trim() === value && pattern.test(value);
}
function encode(input: unknown): string {
  if (!input || typeof input !== "object" || Array.isArray(input)) fail();
  const r = input as SandboxJobRecord;
  if (
    Object.keys(r).length !== keys.length ||
    !keys.every((key) => Object.hasOwn(r, key)) ||
    r.version !== 1 ||
    !isGeneration(r.requestId) ||
    !matches(r.issueId, issuePattern) ||
    !isRunnerSessionId(r.sessionId) ||
    !isGeneration(r.generation) ||
    !matches(r.baselineHead, shaPattern) ||
    !matches(r.argvDigest, digestPattern) ||
    !matches(r.cwdDigest, digestPattern) ||
    !Number.isSafeInteger(r.timeoutMs) ||
    r.timeoutMs < 1 ||
    r.timeoutMs > 600_000 ||
    typeof r.phase !== "string" ||
    !Object.hasOwn(phases, r.phase) ||
    !["unknown", "never_started", "stopped", "removed"].includes(r.evidence) ||
    !["none", "pending", "applied", "rolled_back"].includes(r.applyState) ||
    (r.applyState === "none" ? r.applyJournalId !== null : !isGeneration(r.applyJournalId))
  )
    fail();
  const result = ["result_intent", "inspected", "apply_intent", "applied"].includes(r.phase);
  const terminal = ["cleanup_intent", "settled"].includes(r.phase);
  if (
    (result && r.evidence !== "stopped") ||
    (!result &&
      !terminal &&
      r.phase !== "cancel_intent" &&
      (r.evidence !== "unknown" || r.applyState !== "none")) ||
    (r.phase === "apply_intent" && r.applyState !== "pending") ||
    (r.phase === "applied" && r.applyState !== "applied") ||
    (["result_intent", "inspected"].includes(r.phase) && r.applyState !== "none") ||
    (r.applyState !== "none" && r.evidence !== "stopped") ||
    (terminal && (r.evidence === "unknown" || r.applyState === "pending"))
  )
    fail();
  const data = `${JSON.stringify(Object.fromEntries(keys.map((key) => [key, r[key]])))}\n`;
  if (Buffer.byteLength(data) > MAX_RECORD) fail();
  return data;
}
function transition(old: SandboxJobRecord, next: SandboxJobRecord) {
  encode(next);
  if (
    !immutable.every((key) => old[key] === next[key]) ||
    !(phases[old.phase] as readonly Phase[]).includes(next.phase) ||
    (old.evidence !== "unknown" && next.evidence !== old.evidence) ||
    (old.applyJournalId !== null && next.applyJournalId !== old.applyJournalId)
  )
    fail();
  const state = old.applyState;
  if (
    (state === "none" && next.applyState !== "none" && next.phase !== "apply_intent") ||
    (state === "pending" &&
      next.applyState !== "pending" &&
      !(next.phase === "applied" && next.applyState === "applied") &&
      !(next.phase === "cleanup_intent" && ["applied", "rolled_back"].includes(next.applyState))) ||
    (["applied", "rolled_back"].includes(state) && next.applyState !== state)
  )
    fail();
}
function checked(fn: () => void) {
  try {
    fn();
  } catch {
    fail();
  }
}
const info = (file: string) => fs.lstatSync(file, { throwIfNoEntry: false });
function owned(s: fs.Stats, dev: number, mode: number, directory: boolean) {
  if (
    s.uid !== process.geteuid?.() ||
    s.dev !== dev ||
    (s.mode & 0o7777) !== mode ||
    (directory ? !s.isDirectory() : !s.isFile() || s.nlink !== 1 || s.size > MAX_RECORD)
  )
    fail();
}
function directory(dir: string, dev: number) {
  const stat = fs.lstatSync(dir);
  owned(stat, dev, 0o700, true);
  if (fs.realpathSync(dir) !== dir) fail();
}
function syncDir(dir: string, dev: number) {
  const fd = fs.openSync(
    dir,
    fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW,
  );
  try {
    const s = fs.fstatSync(fd);
    if (!s.isDirectory() || s.dev !== dev || s.uid !== process.geteuid?.()) fail();
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}
function ensureDir(dir: string, dev: number, create: boolean): boolean {
  if (!info(dir)) {
    if (!create) return false;
    fs.mkdirSync(dir, { mode: 0o700 });
    syncDir(path.dirname(dir), dev);
  }
  directory(dir, dev);
  return true;
}
function names(dir: string, limit: number): string[] {
  const cursor = fs.opendirSync(dir);
  try {
    const result: string[] = [];
    for (let entry = cursor.readSync(); entry; entry = cursor.readSync()) {
      if (result.length >= limit) fail();
      result.push(entry.name);
    }
    return result;
  } finally {
    cursor.closeSync();
  }
}
function read(dir: string, dev: number): SandboxJobRecord {
  directory(dir, dev);
  const entries = names(dir, 2);
  if (
    !entries.includes("record.json") ||
    entries.some((n) => n !== "record.json" && n !== ".pending")
  )
    fail();
  const pending = info(path.join(dir, ".pending"));
  if (pending) owned(pending, dev, 0o600, false);
  const target = path.join(dir, "record.json");
  const before = fs.lstatSync(target);
  owned(before, dev, 0o600, false);
  const fd = fs.openSync(
    target,
    fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
  );
  try {
    const opened = fs.fstatSync(fd);
    owned(opened, dev, 0o600, false);
    if (before.ino !== opened.ino || opened.size === 0) fail();
    const buffer = Buffer.alloc(MAX_RECORD + 1);
    const count = fs.readSync(fd, buffer, 0, buffer.length, 0);
    if (count !== opened.size || fs.fstatSync(fd).size !== count) fail();
    const raw = new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, count));
    const record = JSON.parse(raw) as SandboxJobRecord;
    if (encode(record) !== raw || record.issueId !== path.basename(dir)) fail();
    return record;
  } finally {
    fs.closeSync(fd);
  }
}
function write(dir: string, dev: number, raw: string) {
  directory(dir, dev);
  const temp = path.join(dir, ".pending");
  const pending = info(temp);
  if (pending) {
    owned(pending, dev, 0o600, false);
    fs.unlinkSync(temp);
  }
  const fd = fs.openSync(
    temp,
    fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW,
    0o600,
  );
  try {
    fs.writeFileSync(fd, raw);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(temp, path.join(dir, "record.json"));
  syncDir(dir, dev);
}
/** Dormant store for a single Runner process; no launcher calls or recovery side effects. */
export class SandboxJobStore {
  constructor(private readonly root: string) {}
  private location(create: boolean): { jobs: string; dev: number; exists: boolean } {
    const root = this.root;
    const base = path.join(root, ".runner-sandbox");
    const jobs = path.join(base, "jobs");
    if (!create && !info(base)) return { jobs, dev: 0, exists: false };
    const s = fs.lstatSync(root);
    if (
      !s.isDirectory() ||
      s.uid !== process.geteuid?.() ||
      (s.mode & 0o022) !== 0 ||
      fs.realpathSync(root) !== root
    )
      fail();
    const exists = ensureDir(base, s.dev, create) && ensureDir(jobs, s.dev, create);
    return { jobs, dev: s.dev, exists };
  }
  private issueNames(jobs: string) {
    const entries = names(jobs, MAX_JOBS);
    if (entries.some((name) => !matches(name, issuePattern))) fail();
    return entries;
  }
  scan() {
    const records: SandboxJobRecord[] = [];
    const issues = new Set<string>();
    let blockedAll = false;
    try {
      const { jobs, dev, exists } = this.location(false);
      if (exists) {
        for (const name of this.issueNames(jobs)) {
          issues.add(name);
          try {
            records.push(read(path.join(jobs, name), dev));
          } catch {
            /* Block only this issue. */
          }
        }
      }
    } catch {
      blockedAll = true;
    }
    return {
      records: records.sort((a, b) => a.requestId.localeCompare(b.requestId)),
      blockedIssues: [...issues].sort(),
      blockedAll,
    };
  }
  // Startup only: missing record means no create was acknowledged or settled was removed.
  cleanupIncomplete(): void {
    try {
      const { jobs, dev, exists } = this.location(false);
      if (!exists) return;
      for (const name of this.issueNames(jobs)) {
        const dir = path.join(jobs, name);
        try {
          directory(dir, dev);
          const entries = names(dir, 2);
          if (entries.some((entry) => entry !== ".pending")) continue;
          const pending = path.join(dir, ".pending");
          if (info(pending)) {
            owned(fs.lstatSync(pending), dev, 0o600, false);
            fs.unlinkSync(pending);
          }
          fs.rmdirSync(dir);
          syncDir(jobs, dev);
        } catch {
          /* Preserve unsafe entries; scan will report the issue. */
        }
      }
    } catch {
      /* Preserve unsafe root/names; scan will block all. */
    }
  }
  create(record: SandboxJobRecord): void {
    checked(() => {
      const raw = encode(record);
      if (record.phase !== "create_intent") fail();
      const { jobs, dev } = this.location(true);
      if (this.issueNames(jobs).length >= MAX_JOBS) fail();
      const dir = path.join(jobs, record.issueId);
      fs.mkdirSync(dir, { mode: 0o700 });
      syncDir(jobs, dev);
      write(dir, dev, raw);
    });
  }
  private existing(expected: SandboxJobRecord) {
    const raw = encode(expected);
    const { jobs, dev, exists } = this.location(false);
    if (!exists) fail();
    const dir = path.join(jobs, expected.issueId);
    const old = read(dir, dev);
    if (encode(old) !== raw) fail();
    return { old, dir, jobs, dev };
  }
  advance(expected: SandboxJobRecord, next: SandboxJobRecord): void {
    checked(() => {
      const { old, dir, dev } = this.existing(expected);
      transition(old, next);
      write(dir, dev, encode(next));
    });
  }
  remove(expected: SandboxJobRecord): void {
    checked(() => {
      const { old, dir, jobs, dev } = this.existing(expected);
      if (old.phase !== "settled") fail();
      const pending = path.join(dir, ".pending");
      if (info(pending)) fs.unlinkSync(pending);
      fs.unlinkSync(path.join(dir, "record.json"));
      fs.rmdirSync(dir);
      syncDir(jobs, dev);
    });
  }
}
export type SandboxJobScan = ReturnType<SandboxJobStore["scan"]>;
