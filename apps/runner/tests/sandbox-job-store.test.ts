import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { type SandboxJobRecord, SandboxJobStore } from "../src/sandbox-job-store.js";

vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return {
    ...fs,
    writeFileSync: vi.fn(fs.writeFileSync),
    fsyncSync: vi.fn(fs.fsyncSync),
    renameSync: vi.fn(fs.renameSync),
    unlinkSync: vi.fn(fs.unlinkSync),
    lstatSync: vi.fn(fs.lstatSync),
  };
});
const dirs: string[] = [];
afterEach(() => {
  vi.resetAllMocks();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});
function fresh() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sandbox-store-")));
  dirs.push(root);
  return { root, store: new SandboxJobStore(root) };
}
function record(overrides: Partial<SandboxJobRecord> = {}): SandboxJobRecord {
  return {
    version: 1,
    requestId: randomUUID(),
    issueId: "iss_fixture",
    sessionId: "ses_fixture",
    generation: randomUUID(),
    baselineHead: "a".repeat(64),
    argvDigest: "b".repeat(64),
    cwdDigest: "c".repeat(64),
    timeoutMs: 600_000,
    phase: "create_intent",
    evidence: "unknown",
    applyJournalId: null,
    applyState: "none",
    ...overrides,
  };
}
function jobDir(root: string, job: SandboxJobRecord) {
  return path.join(root, ".runner-sandbox", "jobs", job.issueId);
}
function primary(root: string, job: SandboxJobRecord) {
  return path.join(jobDir(root, job), "record.json");
}
function settled(store: SandboxJobStore, job: SandboxJobRecord) {
  const cancel = { ...job, phase: "cancel_intent" } as const;
  store.advance(job, cancel);
  const cleanup = { ...cancel, phase: "cleanup_intent", evidence: "never_started" } as const;
  store.advance(cancel, cleanup);
  const done = { ...cleanup, phase: "settled" } as const;
  store.advance(cleanup, done);
  return done;
}
it("retains an exact versioned record with private modes and only one unfinished job per issue", () => {
  const { root, store } = fresh();
  const first = record();
  store.create(first);
  const second = record({ issueId: "iss_other" });
  store.create(second);
  expect(new SandboxJobStore(root).scan()).toEqual({
    records: expect.arrayContaining([first, second]),
    blockedIssues: ["iss_fixture", "iss_other"],
    blockedAll: false,
  });
  expect(fs.statSync(jobDir(root, first)).mode & 0o777).toBe(0o700);
  expect(fs.statSync(primary(root, first)).mode & 0o777).toBe(0o600);
  expect(() => store.create(record())).toThrow();
  expect(() => store.create(first)).toThrow();
  expect(new SandboxJobStore(root).scan().records).toHaveLength(2);
});
it("rejects unknown or raw fields and unsafe identities without saving them", () => {
  const { store } = fresh();
  for (const bad of [
    { ...record(), argv: ["secret-fixture"] },
    { ...record(), output: "fixture" },
    record({ issueId: "../outside" }),
    record({ requestId: "../outside" }),
    { ...record(), launcherGeneration: 1 },
    record({ argvDigest: "raw fixture" }),
    record({ timeoutMs: 600001 }),
    record({ phase: "settled" }),
  ])
    expect(() => store.create(bad)).toThrow();
  expect(store.scan().records).toHaveLength(0);
});
it("fences stale expected records, immutable generation and invalid phase jumps", () => {
  const { root, store } = fresh();
  const first = record();
  store.create(first);
  const created = { ...first, phase: "created" } as const;
  expect(() => store.advance(first, { ...created, generation: randomUUID() })).toThrow();
  expect(() => store.advance(first, { ...first, phase: "running" })).toThrow();
  store.advance(first, created);
  expect(() => store.advance(first, created)).toThrow();
  expect(new SandboxJobStore(root).scan().records).toEqual([created]);
  expect(() => store.remove(created)).toThrow();
});
it("requires proven stop and terminal apply state before removing a settled job", () => {
  const { root, store } = fresh();
  const first = record();
  store.create(first);
  expect(() => store.advance(first, { ...first, phase: "cleanup_intent" })).toThrow();
  const done = settled(store, first);
  expect(() => store.remove(first)).toThrow();
  store.remove(done);
  expect(fs.existsSync(jobDir(root, first))).toBe(false);
  expect(new SandboxJobStore(root).scan()).toEqual({
    records: [],
    blockedIssues: [],
    blockedAll: false,
  });
  store.create(record());
});
it("preserves apply journal identity and cannot clean up while application is pending", () => {
  const { store } = fresh();
  let current = record();
  store.create(current);
  for (const phase of [
    "created",
    "start_intent",
    "running",
    "result_intent",
    "inspected",
  ] as const) {
    const next = {
      ...current,
      phase,
      evidence:
        phase === "result_intent" || phase === "inspected"
          ? ("stopped" as const)
          : current.evidence,
    };
    store.advance(current, next);
    current = next;
  }
  const applying = {
    ...current,
    phase: "apply_intent",
    applyState: "pending",
    applyJournalId: randomUUID(),
  } as const;
  store.advance(current, applying);
  expect(() => store.advance(applying, { ...applying, phase: "cleanup_intent" })).toThrow();
  const cancel = { ...applying, phase: "cancel_intent" } as const;
  store.advance(applying, cancel);
  expect(() =>
    store.advance(cancel, {
      ...cancel,
      phase: "cleanup_intent",
      applyState: "rolled_back",
      applyJournalId: randomUUID(),
    }),
  ).toThrow();
  const cleanup = { ...cancel, phase: "cleanup_intent", applyState: "rolled_back" } as const;
  store.advance(cancel, cleanup);
  const done = { ...cleanup, phase: "settled" } as const;
  store.advance(cleanup, done);
  store.remove(done);
});
it.each(["broken JSON", "unknown version", "extra field", "wrong issue", "oversize"] as const)(
  "fails closed on %s and retains the unreadable record",
  (kind) => {
    const { root, store } = fresh();
    const first = record();
    store.create(first);
    const damaged = {
      "broken JSON": "{",
      "unknown version": `${JSON.stringify({ ...first, version: 2 })}\n`,
      "extra field": `${JSON.stringify({ ...first, argv: ["fixture"] })}\n`,
      "wrong issue": `${JSON.stringify({ ...first, issueId: "iss_wrong" })}\n`,
      oversize: "x".repeat(100_000),
    }[kind];
    fs.writeFileSync(primary(root, first), damaged, { mode: 0o600 });
    const reopened = new SandboxJobStore(root);
    expect(reopened.scan()).toMatchObject({
      blockedAll: false,
      blockedIssues: [first.issueId],
      records: [],
    });
    const other = record({ issueId: "iss_other" });
    reopened.create(other);
    reopened.advance(other, { ...other, phase: "created" });
    expect(() => reopened.remove(first)).toThrow();
    expect(fs.readFileSync(primary(root, first), "utf8")).toBe(damaged);
  },
);
it.each([
  "root alias",
  "private parent mode",
  "job mode",
  "file mode",
  "job link",
  "file link",
  "hard link",
] as const)("blocks unsafe store entries (%s)", (kind) => {
  const { root, store } = fresh();
  const first = record();
  store.create(first);
  let target = root;
  if (kind === "root alias") {
    target = path.join(root, "alias");
    fs.symlinkSync(root, target);
  } else if (kind === "private parent mode") {
    fs.chmodSync(path.join(root, ".runner-sandbox"), 0o755);
  } else if (kind === "job mode") {
    fs.chmodSync(jobDir(root, first), 0o770);
  } else if (kind === "file mode") {
    fs.chmodSync(primary(root, first), 0o644);
  } else if (kind === "job link") {
    const dir = jobDir(root, first);
    fs.renameSync(dir, path.join(root, "outside"));
    fs.symlinkSync(path.join(root, "outside"), dir);
  } else {
    const file = primary(root, first);
    fs.renameSync(file, path.join(root, "outside"));
    if (kind === "file link") fs.symlinkSync(path.join(root, "outside"), file);
    else fs.linkSync(path.join(root, "outside"), file);
  }
  expect(new SandboxJobStore(target).scan().blockedAll).toBe(
    kind === "root alias" || kind === "private parent mode",
  );
});
it("cleans only safe incomplete creation on startup", () => {
  const { root, store } = fresh();
  const first = record();
  vi.mocked(fs.writeFileSync).mockImplementationOnce(() => {
    throw new Error("crash");
  });
  expect(() => store.create(first)).toThrow();
  expect(store.scan().blockedIssues).toEqual([first.issueId]);
  expect(fs.existsSync(jobDir(root, first))).toBe(true);
  store.cleanupIncomplete();
  expect(store.scan()).toEqual({ records: [], blockedIssues: [], blockedAll: false });
  store.create(first);
});
it.each(["write", "file fsync", "rename", "directory fsync"] as const)(
  "on interrupted update at %s recovers old or new record without releasing issue",
  (boundary) => {
    const { root, store } = fresh();
    const first = record();
    store.create(first);
    const created = { ...first, phase: "created" } as const;
    const actualSync = fs.fsyncSync;
    if (boundary === "write")
      vi.mocked(fs.writeFileSync).mockImplementationOnce(() => {
        throw new Error("crash");
      });
    if (boundary === "file fsync")
      vi.mocked(fs.fsyncSync).mockImplementationOnce(() => {
        throw new Error("crash");
      });
    if (boundary === "rename")
      vi.mocked(fs.renameSync).mockImplementationOnce(() => {
        throw new Error("crash");
      });
    if (boundary === "directory fsync") {
      const original = vi.mocked(actualSync).getMockImplementation();
      vi.mocked(fs.fsyncSync)
        .mockImplementationOnce((fd) => original?.(fd))
        .mockImplementationOnce(() => {
          throw new Error("crash");
        });
    }
    expect(() => store.advance(first, created)).toThrow();
    const reopened = new SandboxJobStore(root);
    const expected = boundary === "directory fsync" ? created : first;
    expect(reopened.scan()).toEqual({
      records: [expected],
      blockedIssues: [first.issueId],
      blockedAll: false,
    });
    expect(() => reopened.create(record())).toThrow();
    const cancel = { ...expected, phase: "cancel_intent" } as const;
    reopened.advance(expected, cancel);
    expect(reopened.scan().records).toEqual([cancel]);
  },
);

it("recognizes a different folder owner as untrusted without deleting it", async () => {
  const { root, store } = fresh();
  const first = record();
  store.create(first);
  const actual = await vi.importActual<typeof import("node:fs")>("node:fs");
  const dir = jobDir(root, first);
  const s = actual.lstatSync(dir);
  s.uid = s.uid + 1;
  vi.mocked(fs.lstatSync).mockImplementation(((file: fs.PathLike, options?: unknown) =>
    file === dir ? s : actual.lstatSync(file, options as never)) as typeof fs.lstatSync);
  expect(new SandboxJobStore(root).scan()).toMatchObject({
    blockedAll: false,
    blockedIssues: [first.issueId],
  });
  expect(actual.existsSync(primary(root, first))).toBe(true);
});

it("blocks all on invalid folder name, preserves unknown content", () => {
  const { root, store } = fresh();
  const first = record();
  store.create(first);
  const bad = path.join(path.dirname(jobDir(root, first)), "bad");
  fs.mkdirSync(bad, { mode: 0o700 });
  expect(store.scan().blockedAll).toBe(true);
  expect(() => store.create(record({ issueId: "iss_other" }))).toThrow();
  store.cleanupIncomplete();
  expect(fs.existsSync(bad)).toBe(true);
});
it("clears only empty or owned pending-only directories on startup, with no side effects in scan", () => {
  const { root, store } = fresh();
  const first = record();
  store.create(first);
  const base = path.dirname(jobDir(root, first));
  for (const name of ["iss_empty", "iss_pending", "iss_unknown", "iss_link"])
    fs.mkdirSync(path.join(base, name), { mode: 0o700 });
  fs.writeFileSync(path.join(base, "iss_pending/.pending"), "partial", { mode: 0o600 });
  fs.writeFileSync(path.join(base, "iss_unknown/other"), "keep", { mode: 0o600 });
  fs.symlinkSync(primary(root, first), path.join(base, "iss_link/.pending"));
  expect(store.scan().blockedIssues).toContain("iss_empty");
  expect(fs.existsSync(path.join(base, "iss_empty"))).toBe(true);
  store.cleanupIncomplete();
  expect(store.scan()).toEqual({
    records: [first],
    blockedAll: false,
    blockedIssues: ["iss_fixture", "iss_link", "iss_unknown"],
  });
});
it("empty disabled store accepts 0775 root but create rejects it", () => {
  const { root, store } = fresh();
  fs.chmodSync(root, 0o775);
  expect(store.scan()).toEqual({ records: [], blockedIssues: [], blockedAll: false });
  expect(() => store.create(record())).toThrow();
});
it("bounds the number of job entries before reading them and rejects over-cap admission", () => {
  const { root, store } = fresh();
  const first = record();
  store.create(first);
  for (let i = 0; i < 4095; i++) {
    const job = record({ issueId: `iss_fixture${i}` });
    fs.mkdirSync(jobDir(root, job), { mode: 0o700 });
    fs.writeFileSync(primary(root, job), `${JSON.stringify(job)}\n`, { mode: 0o600 });
  }
  expect(store.scan().records).toHaveLength(4096);
  expect(() => store.create(record({ issueId: "iss_extra" }))).toThrow();
  const extra = record({ issueId: "iss_extra" });
  fs.mkdirSync(jobDir(root, extra), { mode: 0o700 });
  fs.writeFileSync(primary(root, extra), `${JSON.stringify(extra)}\n`, { mode: 0o600 });
  expect(store.scan()).toEqual({ records: [], blockedIssues: [], blockedAll: true });
  expect(fs.existsSync(primary(root, extra))).toBe(true);
});

it("retains a settled record on deletion failure and allows a later exact retry", () => {
  const { root, store } = fresh();
  const first = record();
  store.create(first);
  const done = settled(store, first);
  vi.mocked(fs.unlinkSync).mockImplementationOnce(() => {
    throw new Error("crash");
  });
  expect(() => store.remove(done)).toThrow();
  expect(new SandboxJobStore(root).scan().records).toEqual([done]);
  new SandboxJobStore(root).remove(done);
  expect(store.scan().records).toEqual([]);
});

const child = `
import fs from "node:fs";
import { registerHooks, syncBuiltinESMExports } from "node:module";
registerHooks({ resolve(specifier, context, next) {
  return next(specifier.startsWith(".") && specifier.endsWith(".js")
    ? specifier.slice(0, -3) + ".ts" : specifier, context);
}});
const [source, root, serialized, method, ordinal, when] = process.argv.slice(1);
let calls = 0;
const original = fs[method];
fs[method] = (...args) => {
  const target = ++calls === Number(ordinal);
  if (target && when === "before") process.kill(process.pid, "SIGKILL");
  const result = original(...args);
  if (target && when === "after") process.kill(process.pid, "SIGKILL");
  return result;
};
syncBuiltinESMExports();
const { SandboxJobStore } = await import(source);
const job = JSON.parse(serialized);
new SandboxJobStore(root).advance(job, { ...job, phase: "created" });
process.exitCode = 55;
`;

it.each([
  ["writeFileSync", 1, "before", "create_intent"],
  ["writeFileSync", 1, "after", "create_intent"],
  ["fsyncSync", 1, "before", "create_intent"],
  ["fsyncSync", 1, "after", "create_intent"],
  ["renameSync", 1, "before", "create_intent"],
  ["renameSync", 1, "after", "created"],
  ["fsyncSync", 2, "before", "created"],
  ["fsyncSync", 2, "after", "created"],
] as const)(
  "SIGKILL at %s #%s %s leaves durable blocked record",
  (method, ordinal, when, phase) => {
    const { root, store } = fresh();
    const first = record();
    store.create(first);
    const result = spawnSync(
      process.execPath,
      [
        "--experimental-transform-types",
        "--input-type=module",
        "-e",
        child,
        new URL("../src/sandbox-job-store.ts", import.meta.url).href,
        root,
        JSON.stringify(first),
        method,
        String(ordinal),
        when,
      ],
      { encoding: "utf8", timeout: 5000 },
    );
    expect(result.signal, result.stderr).toBe("SIGKILL");
    const reopened = new SandboxJobStore(root);
    const expected = { ...first, phase } as SandboxJobRecord;
    expect(reopened.scan()).toEqual({
      records: [expected],
      blockedIssues: [first.issueId],
      blockedAll: false,
    });
    reopened.advance(expected, { ...expected, phase: "cancel_intent" });
    expect(reopened.scan().records[0]?.phase).toBe("cancel_intent");
  },
);

it("accepts removed evidence only along cancellation and cleanup, never result or apply", () => {
  const { store } = fresh();
  const first = record();
  store.create(first);
  const created = { ...first, phase: "created" } as const;
  store.advance(first, created);
  const start = { ...created, phase: "start_intent" } as const;
  store.advance(created, start);
  const removed = { ...start, phase: "cancel_intent", evidence: "removed" } as const;
  store.advance(start, removed);
  for (const phase of ["result_intent", "inspected", "apply_intent", "applied", "running"] as const)
    expect(() => store.advance(removed, { ...removed, phase })).toThrow();
  const cleanup = { ...removed, phase: "cleanup_intent" } as const;
  store.advance(removed, cleanup);
  const done = { ...cleanup, phase: "settled" } as const;
  store.advance(cleanup, done);
  store.remove(done);
  expect(store.scan().records).toEqual([]);
});
it("pre-start journal cancellation can prove no start even when launcher never admitted the job", () => {
  const { store } = fresh();
  for (const phase of ["create_intent", "created", "upload_intent", "uploaded"] as const) {
    let r = record();
    store.create(r);
    for (const next of ["created", "upload_intent", "uploaded"] as const) {
      if (r.phase === phase) break;
      const n = { ...r, phase: next };
      store.advance(r, n);
      r = n;
    }
    const cancel = { ...r, phase: "cancel_intent", evidence: "never_started" } as const;
    store.advance(r, cancel);
    const cleanup = { ...cancel, phase: "cleanup_intent" } as const;
    store.advance(cancel, cleanup);
    const done = { ...cleanup, phase: "settled" } as const;
    store.advance(cleanup, done);
    store.remove(done);
  }
});

it("running work cannot use removed to receive result and a removed record cannot carry apply state", async () => {
  const { store } = fresh();
  const first = record();
  store.create(first);
  const created = { ...first, phase: "created" } as const;
  store.advance(first, created);
  const starting = { ...created, phase: "start_intent" } as const;
  store.advance(created, starting);
  const running = { ...starting, phase: "running" } as const;
  store.advance(starting, running);
  expect(() =>
    store.advance(running, { ...running, phase: "result_intent", evidence: "removed" }),
  ).toThrow();
  expect(() =>
    store.advance(running, {
      ...running,
      phase: "cancel_intent",
      evidence: "removed",
      applyState: "pending",
      applyJournalId: randomUUID(),
    }),
  ).toThrow();
});
