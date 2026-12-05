import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { constants } from "node:fs";
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { setTimeout as realDelay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { expect, it, vi } from "vitest";
import { markBundleUnpack } from "../src/bundle-storage.js";
import { createRunnerHandler, RunnerClient, Workspaces } from "../src/index.js";
import { runRunner } from "../src/main.js";
import { type LinuxProcess, ProcessTracker } from "../src/processes.js";
import { TrackedProcessJournal } from "../src/tracked-processes.js";
import { git, temp } from "./fixture.js";

const failHandoff = vi.hoisted(() => ({
  bind: false,
  publish: false,
  clear: false,
  relatch: false,
  cleared: false,
  readFailure: false,
  bundleReadPath: undefined as string | undefined,
  pauseBundleRead: undefined as
    | { path: string; method: "lstat" | "readdir"; wait: () => Promise<void> }
    | undefined,
  beforeUnlink: undefined as (() => Promise<void>) | undefined,
  beforeRead: undefined as (() => void) | undefined,
}));
const failDirectorySync = vi.hoisted(() => ({ remaining: 0 }));
const pauseDirectorySync = vi.hoisted(() => ({
  wait: undefined as (() => Promise<void>) | undefined,
}));
const pauseFileSync = vi.hoisted(() => ({ wait: undefined as (() => Promise<void>) | undefined }));

function latch() {
  let resolve = () => {};
  const promise = new Promise<void>((finish) => {
    resolve = finish;
  });
  return { promise, resolve };
}

async function waitForSync(entered: Promise<void>, work: Promise<unknown>) {
  const stop = new AbortController();
  try {
    await Promise.race([
      entered,
      work.then(() => {
        throw new Error("Fixture write finished before the expected sync barrier.");
      }),
      realDelay(3_000, undefined, { signal: stop.signal }).then(() => {
        throw new Error("Fixture did not reach the expected sync barrier.");
      }),
    ]);
  } finally {
    stop.abort();
  }
}

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    lstat: (...args: Parameters<typeof actual.lstat>) => {
      const pause = failHandoff.pauseBundleRead;
      if (pause?.method !== "lstat" || String(args[0]) !== pause.path) return actual.lstat(...args);
      failHandoff.pauseBundleRead = undefined;
      return pause.wait().then(() => actual.lstat(...args));
    },
    readdir: (...args: Parameters<typeof actual.readdir>) => {
      if (String(args[0]) === failHandoff.bundleReadPath)
        return Promise.reject(
          Object.assign(new Error("Synthetic bundle read error"), {
            code: "EMFILE",
          }),
        );
      const pause = failHandoff.pauseBundleRead;
      if (pause?.method !== "readdir" || String(args[0]) !== pause.path)
        return actual.readdir(...args);
      failHandoff.pauseBundleRead = undefined;
      return pause.wait().then(() => actual.readdir(...args));
    },
    unlink: async (...args: Parameters<typeof actual.unlink>) => {
      if (path.basename(String(args[0])) === "coverage-recovery.handoff")
        await failHandoff.beforeUnlink?.();
      await actual.unlink(...args);
      if (failHandoff.clear && path.basename(String(args[0])) === "coverage-recovery.pending") {
        failHandoff.cleared = true;
        failDirectorySync.remaining = 1;
      }
    },
    rename: async (...args: Parameters<typeof actual.rename>) => {
      const dest = path.basename(String(args[1]));
      if (failHandoff.bind && dest === "tracked.json")
        throw new Error("Fixture interruption before journal rebinding.");
      if (failHandoff.publish && dest === "coverage-recovery.handoff")
        throw new Error("Fixture interruption before handoff publication.");
      return actual.rename(...args);
    },
    open: async (...args: Parameters<typeof actual.open>) => {
      if (
        failHandoff.relatch &&
        failHandoff.cleared &&
        args[1] === "wx" &&
        path.basename(String(args[0])) === "coverage-recovery.pending"
      )
        throw new Error("Fixture pending marker relatch failed.");
      if (path.basename(String(args[0])) === "tracked.json" && typeof args[1] === "number") {
        failHandoff.beforeRead?.();
        if (failHandoff.readFailure)
          throw Object.assign(new Error("Synthetic journal read error"), { code: "EACCES" });
      }
      const fd = await actual.open(...args);
      if (
        typeof args[1] === "number" &&
        (args[1] & constants.O_DIRECTORY) !== 0 &&
        failDirectorySync.remaining > 0
      ) {
        fd.sync = async () => {
          failDirectorySync.remaining -= 1;
          throw new Error("Fixture directory sync failed.");
        };
      }
      const waitDirectory = pauseDirectorySync.wait;
      if (
        typeof args[1] === "number" &&
        (args[1] & constants.O_DIRECTORY) !== 0 &&
        waitDirectory !== undefined
      ) {
        pauseDirectorySync.wait = undefined;
        const sync = fd.sync.bind(fd);
        fd.sync = async () => {
          await waitDirectory();
          await sync();
        };
      }
      const wait = pauseFileSync.wait;
      if (args[1] === "wx" && wait !== undefined) {
        pauseFileSync.wait = undefined;
        const sync = fd.sync.bind(fd);
        fd.sync = async () => {
          await wait();
          await sync();
        };
      }
      return fd;
    },
  };
});

async function fixture(fresh = false, groupExists?: (pid: number) => boolean) {
  const { root } = await temp({ freshRoot: fresh });
  const session = "ses_fixture";
  const generation = "87654321-4321-4321-8765-876543218765";
  const warn = vi.fn();
  const open = (writeTimeoutMs?: number, now?: () => number) =>
    new TrackedProcessJournal(
      root,
      "fixture-boot",
      "fixture-namespace",
      warn,
      undefined,
      writeTimeoutMs,
      now,
    );
  const workspace = open().workspace("iss_fixture");
  if (fresh) await open().restore(() => "gone");
  await mkdir(workspace, { recursive: true });
  let live: LinuxProcess | undefined = {
    pid: 1297023,
    ppid: 1,
    pgrp: 1297023,
    state: "S",
    start: "4001",
  };
  let survivingMember: LinuxProcess | undefined;
  let secondLeader: LinuxProcess | undefined;
  const deliver = vi.fn(() => false);
  let unknown = false;
  let exitOnMarker = false;
  let unmarkedOutside = false;
  let verifyMarker = false;
  let cwdUnreadable = false;
  let envUnreadable = false;
  let tableUnreadable = false;
  let afterEnvironment: (() => void) | undefined;
  let afterSnapshot: (() => void) | undefined;
  const inspection = {
    table: async () => {
      if (tableUnreadable) throw Object.assign(new Error("fixture"), { code: "EACCES" });
      const table = new Map(
        [live, survivingMember, secondLeader].flatMap((item) =>
          item ? [[item.pid, item] as const] : [],
        ),
      );
      const hook = afterSnapshot;
      afterSnapshot = undefined;
      hook?.();
      return table;
    },
    readEnvironment: async () => {
      const hook = afterEnvironment;
      afterEnvironment = undefined;
      hook?.();
      if (envUnreadable) throw Object.assign(new Error("fixture"), { code: "EACCES" });
      if (unmarkedOutside) return "";
      if (verifyMarker) return `COW_SESSION=${session}\0COW_WORKSPACE=${workspace}\0`;
      if (exitOnMarker) {
        live = undefined;
        return "COW_SESSION=ses_Other";
      }
      throw Object.assign(new Error("fixture"), { code: "EACCES" });
    },
    readCwd: async () => {
      if (cwdUnreadable) throw Object.assign(new Error("fixture"), { code: "EACCES" });
      return unmarkedOutside
        ? { directory: root, identity: undefined, outsideByPath: true as const }
        : { directory: workspace, identity: await stat(workspace, { bigint: true }) };
    },
    readUid: async () => process.geteuid?.() ?? 1000,
    readIdentity: async (pid: number) => {
      if (unknown) throw Object.assign(new Error("fixture"), { code: "EACCES" });
      const item = [live, survivingMember, secondLeader].find(
        (candidate) => candidate?.pid === pid,
      );
      if (!item) throw Object.assign(new Error("fixture"), { code: "ENOENT" });
      return item;
    },
  };
  const operations = {
    signal: deliver,
    ...(groupExists ? { groupExists } : {}),
    readIdentity: (pid: number) => {
      if (unknown) throw Object.assign(new Error("fixture"), { code: "EACCES" });
      return [live, survivingMember, secondLeader].find((candidate) => candidate?.pid === pid);
    },
  };
  const journal = path.join(root, ".runner-processes", "tracked.json");
  const withJournal = (journal: TrackedProcessJournal) =>
    new ProcessTracker(inspection, operations, journal);
  const tracker = (writeTimeoutMs?: number) => withJournal(open(writeTimeoutMs));
  const register = async (initial = tracker()) => {
    await initial.ready;
    initial.bindWorkspace(session, workspace);
    const item = initial.track(session, 1297023, generation);
    if (!item) throw new Error("Fixture registration is missing.");
    await item.saved;
    return item;
  };
  return {
    root,
    journal,
    open,
    snapshot: inspection.table,
    markVerified() {
      verifyMarker = true;
    },
    leaveMember(outside = false) {
      unmarkedOutside = outside;
      survivingMember = { pid: 1297024, ppid: 1, pgrp: 1297023, state: "S", start: "8812" };
    },
    leaveIndependentProcess(outside: boolean, unreadable: boolean, unreadableEnv = false) {
      unmarkedOutside = outside;
      cwdUnreadable = unreadable;
      envUnreadable = unreadableEnv;
      secondLeader = { pid: 1297025, ppid: 1, pgrp: 1297025, state: "S", start: "4002" };
    },
    afterEnvironment(hook: () => void) {
      afterEnvironment = hook;
    },
    afterSnapshot(hook: () => void) {
      afterSnapshot = hook;
    },
    keepSecondGroup() {
      secondLeader = { pid: 1297025, ppid: 1, pgrp: 1297025, state: "S", start: "4002" };
      return secondLeader;
    },
    session,
    warn,
    workspace,
    deliver,
    tracker,
    withJournal,
    register,
    newStart() {
      if (live !== undefined) live = { ...live, start: "9012" };
    },
    markUnknown() {
      unknown = true;
    },
    exitOnMarker() {
      exitOnMarker = true;
    },
    reapMember() {
      survivingMember = undefined;
    },
    zombie() {
      if (live) live = { ...live, state: "Z" };
    },
    unreadableSnapshot(value: boolean) {
      tableUnreadable = value;
    },
    vanished() {
      live = undefined;
      survivingMember = undefined;
    },
  };
}

it.runIf(process.platform === "linux")(
  "restores the exact identity and fences cleanup when a known live process cannot be verified",
  async () => {
    const f = await fixture();
    await f.register();
    const snapshot = JSON.parse(await readFile(f.journal, "utf8"));
    expect(snapshot.entries).toEqual([
      {
        pid: 1297023,
        start: "4001",
        session: f.session,
        issue: "iss_fixture",
        generation: "87654321-4321-4321-8765-876543218765",
      },
    ]);
    const restarted = f.tracker();
    await expect(
      restarted.requireStoppedWorkspaceGroups(
        f.workspace,
        async () => new Map(),
        () => true,
      ),
    ).rejects.toMatchObject({ error: { code: "conflict" } });
    await expect(restarted.stopWorkspace(f.workspace)).rejects.toMatchObject({
      error: { code: "upstream" },
    });
    expect(f.deliver).not.toHaveBeenCalled();
    expect((await stat(f.workspace)).isDirectory()).toBe(true);
    f.vanished();
    await expect(restarted.stopWorkspace(f.workspace)).resolves.toMatchObject({
      skippedOutsideWorkspace: 0,
    });
    expect(JSON.parse(await readFile(f.journal, "utf8")).entries).toEqual([]);
  },
);

it.runIf(process.platform === "linux")(
  "discards a reused PID whose start tick changed before runner restart",
  async () => {
    const f = await fixture();
    await f.register();
    f.newStart();
    const restarted = f.tracker();
    const liveness = vi.fn(() => true);
    await expect(
      restarted.requireStoppedWorkspaceGroups(f.workspace, async () => new Map(), liveness),
    ).resolves.toBeUndefined();
    expect(liveness).not.toHaveBeenCalled();
    expect(f.deliver).not.toHaveBeenCalled();
    expect(f.warn).toHaveBeenCalledWith(expect.stringContaining("discarded"));
    await vi.waitFor(async () => {
      expect(JSON.parse(await readFile(f.journal, "utf8")).entries).toEqual([]);
    });
  },
);

it("starts empty with a safe warning when the journal is corrupt", async () => {
  const f = await fixture();
  await mkdir(path.dirname(f.journal), { mode: 0o700 });
  await writeFile(f.journal, "{ corrupted fixture\n", { mode: 0o600 });
  const restarted = f.tracker();
  await restarted.ready;
  expect(f.warn).toHaveBeenCalledWith(expect.stringContaining("could not be read"));
  await expect(
    restarted.requireStoppedWorkspaceGroups(
      f.workspace,
      async () => new Map(),
      () => true,
    ),
  ).resolves.toBeUndefined();
  expect(f.deliver).not.toHaveBeenCalled();
});

it("preserves and archives unreadable contents before writing the replacement journal", async () => {
  const f = await fixture();
  const unreadable = "{ incomplete JSON\n";
  const dir = path.dirname(f.journal);
  await mkdir(dir, { mode: 0o700 });
  await writeFile(f.journal, unreadable, { mode: 0o600 });
  const journal = f.open();
  await journal.restore(() => "unknown");
  await journal.record(f.session, f.workspace, 1297023, "4001", null, () => "unknown");
  const preserved = (await readdir(dir)).find((name) => name.startsWith("tracked.unreadable-"));
  expect(preserved).toBeDefined();
  expect(await readFile(path.join(dir, preserved ?? ""), "utf8")).toBe(unreadable);
  expect(JSON.parse(await readFile(f.journal, "utf8")).entries).toHaveLength(1);
});

it.runIf(process.platform === "linux")(
  "retains unknown identities across restart without allowing them to authorize signals",
  async () => {
    const f = await fixture();
    await f.register();
    f.markUnknown();
    const restarted = f.tracker();
    await restarted.ready;
    expect(JSON.parse(await readFile(f.journal, "utf8")).entries).toHaveLength(1);
    await expect(restarted.requireStoppedWorkspaceGroups(f.workspace)).rejects.toMatchObject({
      error: { code: "conflict" },
    });
    expect(f.deliver).not.toHaveBeenCalled();
  },
);

it.runIf(process.platform === "linux")(
  "accepts recovered identities that exited during marker verification",
  async () => {
    const f = await fixture();
    await f.register();
    const restarted = f.tracker();
    await restarted.ready;
    f.exitOnMarker();
    await expect(restarted.stopAll(f.session, f.workspace, { graceMs: 0 })).resolves.toEqual({
      stopped: 0,
    });
    expect(f.deliver).not.toHaveBeenCalled();
  },
);

it.runIf(process.platform === "linux")(
  "removes only the matching durable row on confirmed close",
  async () => {
    const f = await fixture();
    const tracker = f.tracker();
    const child = await f.register(tracker);
    const second = f.keepSecondGroup();
    const registration = tracker.track(f.session, second.pid);
    if (registration === undefined) throw new Error("Fixture registration is missing.");
    await registration.saved;
    const initial = JSON.parse(await readFile(f.journal, "utf8")).entries;
    expect(initial).toHaveLength(2);
    expect(initial).toContainEqual(
      expect.objectContaining({ pid: second.pid, start: second.start, session: f.session }),
    );
    f.vanished();
    await child.closed();
    expect(JSON.parse(await readFile(f.journal, "utf8")).entries).toEqual(
      initial.filter((row: { pid: number }) => row.pid === second.pid),
    );
  },
);

it("retries a failed removal and never keeps an uncommitted registration", async () => {
  const f = await fixture();
  const journal = f.open();
  const existing = 1297023;
  const rejected = 1297024;
  const observe = () => "live" as const;
  await journal.restore(observe);
  await journal.record(f.session, f.workspace, existing, "51", null, observe);
  const directory = path.dirname(f.journal);
  await rename(directory, `${directory}.saved`);
  await writeFile(directory, "fixture obstruction");
  await expect(
    journal.record(f.session, f.workspace, rejected, "52", null, observe),
  ).rejects.toMatchObject({ error: { code: "upstream" } });
  await expect(journal.remove(f.session, { pid: existing, start: "51" })).rejects.toMatchObject({
    error: { code: "upstream" },
  });
  await rm(directory);
  await rename(`${directory}.saved`, directory);
  await journal.remove(f.session, { pid: existing, start: "51" });
  expect(JSON.parse(await readFile(f.journal, "utf8")).entries).toEqual([]);
});

it("tries confirmed stale pruning before capacity rejection but keeps unknown identities", async () => {
  const { root } = await temp();
  const journal = new TrackedProcessJournal(root, "fixture-boot", "fixture-ns", vi.fn(), 255);
  const workspace = journal.workspace("iss_fixture");
  const live = () => "live" as const;
  await journal.restore(live);
  await journal.record("ses_first", workspace, 1297023, "123", null, live);
  await expect(
    journal.record("ses_second", workspace, 1297024, "124", null, () => "unknown"),
  ).rejects.toMatchObject({ error: { code: "upstream" } });
  await journal.record("ses_third", workspace, 1297025, "125", null, () => "gone");
  const saved = JSON.parse(
    await readFile(path.join(root, ".runner-processes", "tracked.json"), "utf8"),
  );
  expect(saved.entries.map((row: { pid: number }) => row.pid)).toEqual([1297025]);
});

it.runIf(process.platform === "linux")(
  "keeps a surviving group fenced after its leader closes and across restart",
  async () => {
    const f = await fixture();
    const child = await f.register();
    f.vanished();
    f.leaveMember();
    await child.closed();
    expect(JSON.parse(await readFile(f.journal, "utf8")).entries).toHaveLength(1);
    const restart = f.tracker();
    await restart.ready;
    expect(JSON.parse(await readFile(f.journal, "utf8")).entries).toHaveLength(1);
    await expect(
      restart.requireStoppedWorkspaceGroups(f.workspace, f.snapshot, () => true),
    ).rejects.toMatchObject({ error: { code: "conflict" } });
    expect(f.deliver).not.toHaveBeenCalled();
    f.vanished();
    await expect(
      restart.requireStoppedWorkspaceGroups(f.workspace, f.snapshot, () => false),
    ).resolves.toBeUndefined();
    const again = f.tracker();
    await again.ready;
    await vi.waitFor(async () => {
      expect(JSON.parse(await readFile(f.journal, "utf8")).entries).toEqual([]);
    });
  },
);

it("does not queue an unrelated no-op removal behind journal activity", async () => {
  const { root } = await temp();
  const journal = new TrackedProcessJournal(root, "fixture-boot", "fixture-ns", vi.fn(), 220);
  const workspace = journal.workspace("iss_fixture");
  await journal.record("ses_first", workspace, 1297023, "123", null, () => "live");
  const latch = () => {
    let resolve = () => {};
    const promise = new Promise<void>((done) => {
      resolve = done;
    });
    return { promise, resolve };
  };
  const entered = latch();
  const release = latch();
  let observed = false;
  const registration = journal.record("ses_next", workspace, 1297024, "124", null, async () => {
    observed = true;
    entered.resolve();
    await release.promise;
    return "gone" as const;
  });
  try {
    await waitForSync(entered.promise, registration);
    expect(observed).toBe(true);
    await expect(
      Promise.race([
        journal.remove("ses_unrelated").then(() => "done"),
        new Promise((resolve) => setImmediate(() => resolve("blocked"))),
      ]),
    ).resolves.toBe("done");
  } finally {
    release.resolve();
    await registration;
  }
});

it("persists start intent before launch and the next runner fences only the unresolved workspace", async () => {
  const f = await fixture();
  const journal = f.open();
  const intent = await journal.begin(f.session, f.workspace, null, () => "unknown");
  expect(JSON.parse(await readFile(f.journal, "utf8")).intents).toHaveLength(1);
  const restarted = f.tracker();
  await restarted.ready;
  await expect(
    restarted.requireStoppedWorkspaceGroups(
      f.workspace,
      async () => new Map(),
      () => false,
    ),
  ).rejects.toMatchObject({ error: { code: "conflict" } });
  expect(() => restarted.commandAdmission(f.session, f.workspace)).toThrow(
    /operator reconciliation/,
  );
  expect(() =>
    restarted.commandAdmission("ses_other", journal.workspace("iss_other")),
  ).not.toThrow();
  expect(f.deliver).not.toHaveBeenCalled();
  await journal.record(f.session, f.workspace, 1297023, "4001", null, () => "live", intent);
  const done = JSON.parse(await readFile(f.journal, "utf8"));
  expect(done.intents).toBeUndefined();
  expect(done.entries).toHaveLength(1);
});

it.runIf(process.platform === "linux")(
  "fails a recovered alive query if an omitted identity remains unreadable",
  async () => {
    const f = await fixture();
    await f.register();
    const restart = f.tracker();
    await restart.ready;
    f.markUnknown();
    await expect(restart.alive(f.session, f.workspace)).rejects.toMatchObject({
      error: { code: "upstream" },
    });
    expect(f.deliver).not.toHaveBeenCalled();
  },
);

it.runIf(process.platform === "linux")(
  "clears an unmatched intent on a later verified stop if initial writes both failed",
  async () => {
    const f = await fixture();
    const tracker = f.tracker();
    await tracker.ready;
    tracker.bindWorkspace(f.session, f.workspace);
    const intent = await tracker.beginCommand(f.session, f.workspace, null);
    const directory = path.dirname(f.journal);
    await rename(directory, `${directory}.saved`);
    await writeFile(directory, "fixture obstruction");
    const registration = tracker.track(f.session, 1297023, null, intent);
    if (registration === undefined) throw new Error("Fixture registration is missing.");
    await expect(registration.saved).rejects.toMatchObject({ error: { code: "upstream" } });
    f.vanished();
    f.leaveMember(true);
    await expect(tracker.stopAll(f.session, f.workspace, { graceMs: 0 })).rejects.toMatchObject({
      error: { code: "upstream" },
    });
    f.vanished();
    f.deliver.mockClear();
    await expect(registration.closed()).rejects.toMatchObject({ error: { code: "upstream" } });
    await rm(directory);
    await rename(`${directory}.saved`, directory);
    expect(JSON.parse(await readFile(f.journal, "utf8")).intents).toHaveLength(1);
    await expect(tracker.stopAll(f.session, f.workspace, { graceMs: 0 })).resolves.toEqual({
      stopped: 0,
    });
    expect(JSON.parse(await readFile(f.journal, "utf8")).intents).toBeUndefined();
    await expect(f.tracker().requireReconciledWorkspace(f.workspace)).resolves.toBeUndefined();
    expect(f.deliver).not.toHaveBeenCalled();
  },
);

it.runIf(process.platform === "linux")(
  "never reports an empty recovered session while an unmarked group member survives",
  async () => {
    const f = await fixture();
    await f.register();
    f.vanished();
    f.leaveMember(true);
    const restarted = f.tracker();
    await expect(restarted.alive(f.session, f.workspace)).rejects.toMatchObject({
      error: { code: "upstream" },
    });
    f.vanished();
    await expect(restarted.alive(f.session, f.workspace)).resolves.toEqual([]);
    expect(f.deliver).not.toHaveBeenCalled();
  },
);

it.runIf(process.platform === "linux")(
  "clears a never-executed intent after a post-rename directory sync failure",
  async () => {
    const f = await fixture();
    const journal = f.open();
    const beginLaunch = vi.fn();
    const prior = await journal.begin("ses_other", f.workspace, null, () => "unknown");
    try {
      failDirectorySync.remaining = 1;
      await expect(
        journal.begin(f.session, f.workspace, null, () => "unknown").then(beginLaunch),
      ).rejects.toMatchObject({ error: { code: "upstream" } });
      expect(failDirectorySync.remaining).toBe(0);
      // Recovery removes only the rejected intent; an independently
      // outstanding intent remains a restart fence.
      expect(JSON.parse(await readFile(f.journal, "utf8")).intents).toEqual([
        expect.objectContaining({ id: prior, session: "ses_other" }),
      ]);
      await journal.cancelIntent(prior);
      await expect(f.tracker().requireReconciledWorkspace(f.workspace)).resolves.toBeUndefined();
      expect(beginLaunch).not.toHaveBeenCalled();
    } finally {
      failDirectorySync.remaining = 0;
    }
  },
);

it.runIf(process.platform === "linux")(
  "keeps an unknown-start group fenced until absent without signaling the unmarked survivor",
  async () => {
    const f = await fixture();
    const tracker = f.tracker();
    await tracker.ready;
    tracker.bindWorkspace(f.session, f.workspace);
    const intent = await tracker.beginCommand(f.session, f.workspace, null);
    f.vanished();
    f.leaveMember(true);
    const registration = tracker.track(f.session, 1297023, null, intent);
    if (registration === undefined) throw new Error("Fixture registration is missing.");
    await expect(registration.saved).rejects.toMatchObject({ error: { code: "upstream" } });
    await expect(tracker.stopWorkspace(f.workspace)).rejects.toMatchObject({
      error: { code: "conflict" },
    });
    expect(() => tracker.commandAdmission(f.session, f.workspace)).toThrow(/could not be verified/);
    expect(JSON.parse(await readFile(f.journal, "utf8")).intents).toHaveLength(1);
    f.vanished();
    await expect(tracker.stopWorkspace(f.workspace)).resolves.toEqual({
      skippedOutsideWorkspace: 0,
    });
    expect(JSON.parse(await readFile(f.journal, "utf8")).intents).toBeUndefined();
    expect(f.deliver).not.toHaveBeenCalled();
  },
);

it.runIf(process.platform === "linux")(
  "checks a stopped workspace without touching its journal, including a pending dirty rewrite",
  async () => {
    const f = await fixture();
    const tracker = f.tracker();
    const child = await f.register(tracker);
    const directory = path.dirname(f.journal);
    const prior = await readFile(f.journal, "utf8");
    f.vanished();
    await rename(directory, `${directory}.saved`);
    await writeFile(directory, "fixture obstruction");
    await expect(child.closed()).rejects.toMatchObject({ error: { code: "upstream" } });
    try {
      await expect(
        tracker.requireStoppedWorkspaceGroups(f.workspace, f.snapshot, () => false),
      ).resolves.toBeUndefined();
      expect(await readFile(path.join(`${directory}.saved`, "tracked.json"), "utf8")).toBe(prior);
    } finally {
      await rm(directory);
      await rename(`${directory}.saved`, directory);
    }
    await tracker.stopWorkspace(f.workspace);
    expect(JSON.parse(await readFile(f.journal, "utf8")).entries).toEqual([]);
    expect(f.deliver).not.toHaveBeenCalled();
  },
);

it.runIf(process.platform === "linux")(
  "applies the classified startup fences without waiting for a pruned journal write",
  async () => {
    const f = await fixture();
    const original = f.tracker();
    await f.register(original);
    const independent = f.open().workspace("iss_independent");
    await original.beginCommand("ses_retained", f.workspace, null);
    f.newStart();
    const entered = latch();
    const release = latch();
    pauseFileSync.wait = () => {
      entered.resolve();
      return release.promise;
    };
    let clock = 0;
    const journal = f.open(5_000, () => clock);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const restarted = f.withJournal(journal);
    try {
      await waitForSync(
        entered.promise,
        restarted.ready.then(() => journal.afterWritesDrain(async () => {})),
      );
      await restarted.ready;
      expect(restarted.journalHealth()).toEqual({ write: "pending", cleanup: "pending" });
      await expect(restarted.requireReconciledWorkspace(f.workspace)).rejects.toMatchObject({
        error: { code: "conflict" },
      });
      await expect(
        restarted.requireStoppedWorkspaceGroups(
          independent,
          async () => new Map(),
          () => false,
        ),
      ).resolves.toBeUndefined();
      await expect(restarted.stopWorkspace(independent)).resolves.toEqual({
        skippedOutsideWorkspace: 0,
      });
      clock = 5_001;
      await vi.advanceTimersByTimeAsync(clock);
      expect(restarted.journalHealth()).toEqual({ write: "failed", cleanup: "failed" });
    } finally {
      vi.useRealTimers();
      release.resolve();
      pauseFileSync.wait = undefined;
      await vi.waitFor(async () => {
        expect((await readdir(path.dirname(f.journal))).some((name) => name.endsWith(".tmp"))).toBe(
          false,
        );
      });
    }
  },
);

it("times out stalled writes and never lets a late staged write replace the journal", async () => {
  const f = await fixture();
  let clock = 0;
  const journal = f.open(5_000, () => clock);
  const entered = latch();
  const release = latch();
  const existing = await journal.begin(f.session, f.workspace, null, () => "unknown");
  pauseFileSync.wait = () => {
    entered.resolve();
    return release.promise;
  };
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const pending = journal.begin("ses_stalled", f.workspace, null, () => "unknown");
  void pending.catch(() => {});
  try {
    await waitForSync(entered.promise, pending);
    expect(journal.health()).toEqual({ write: "pending", cleanup: "idle" });
    clock = 5_001;
    await vi.advanceTimersByTimeAsync(clock);
    await expect(pending).rejects.toMatchObject({ error: { code: "timeout" } });
    expect(journal.health()).toEqual({ write: "failed", cleanup: "idle" });
    await expect(
      journal.begin("ses_skipped", f.workspace, null, () => "unknown"),
    ).rejects.toMatchObject({
      error: { code: "timeout" },
    });
  } finally {
    vi.useRealTimers();
    release.resolve();
    pauseFileSync.wait = undefined;
    await vi.waitFor(async () => {
      expect((await readdir(path.dirname(f.journal))).some((name) => name.endsWith(".tmp"))).toBe(
        false,
      );
    });
  }
  expect(JSON.parse(await readFile(f.journal, "utf8")).intents).toEqual([
    expect.objectContaining({ id: existing, session: f.session }),
  ]);
  await journal.cancelIntent(existing);
  expect(journal.health()).toBeUndefined();
});

it.runIf(process.platform === "linux")(
  "fences a failed registration on the running runner until its group is confirmed absent",
  async () => {
    const f = await fixture();
    const tracker = f.tracker();
    await tracker.ready;
    tracker.bindWorkspace(f.session, f.workspace);
    const recheck = tracker.commandAdmission(f.session, f.workspace);
    const intent = await tracker.beginCommand(f.session, f.workspace, null);
    const token = "fixture-token-for-local-runner";
    const workspaces = new Workspaces({ root: f.root });
    const server = createServer(createRunnerHandler({ workspaces, tracker, token }));
    try {
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      const address = server.address();
      if (address === null || typeof address === "string") throw new Error("Missing fixture port.");
      const client = new RunnerClient({ baseUrl: `http://127.0.0.1:${address.port}`, token });
      failDirectorySync.remaining = 1;
      const registration = tracker.track(f.session, 1297023, null, intent);
      if (registration === undefined) throw new Error("Missing fixture registration.");
      await expect(registration.saved).rejects.toMatchObject({ error: { code: "upstream" } });
      expect(recheck).toThrow(/could not be verified/);
      for (const operation of [
        () => client.reset("iss_fixture", "1".repeat(40)),
        () => client.discard("iss_fixture"),
      ]) {
        await expect(operation()).rejects.toMatchObject({
          error: { code: "conflict", message: expect.stringContaining("could not be verified") },
        });
      }
      expect(() => tracker.commandAdmission("ses_other", f.workspace)).toThrow(
        /could not be verified/,
      );
      await expect(tracker.requireReconciledWorkspace(f.workspace)).rejects.toMatchObject({
        error: { code: "conflict" },
      });
      await expect(
        tracker.requireReconciledWorkspace(f.open().workspace("iss_independent")),
      ).resolves.toBeUndefined();
      f.vanished();
      f.leaveMember();
      await expect(tracker.requireReconciledWorkspace(f.workspace)).rejects.toMatchObject({
        error: { code: "conflict" },
      });
      f.vanished();
      await expect(tracker.requireReconciledWorkspace(f.workspace)).resolves.toBeUndefined();
      expect(() => tracker.commandAdmission("ses_other", f.workspace)).not.toThrow();
      expect(JSON.parse(await readFile(f.journal, "utf8")).intents).toBeUndefined();
      expect(f.deliver).not.toHaveBeenCalled();
    } finally {
      failDirectorySync.remaining = 0;
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    }
  },
);

it.runIf(process.platform === "linux")(
  "rewrites a never-launched intent after a post-rename deadline and physical drain",
  async () => {
    const f = await fixture();
    let clock = 0;
    const journal = f.open(5_000, () => clock);
    const entered = latch();
    const release = latch();
    const launch = vi.fn();
    pauseDirectorySync.wait = () => {
      entered.resolve();
      return release.promise;
    };
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const request = journal.begin(f.session, f.workspace, null, () => "unknown").then(launch);
    void request.catch(() => {});
    try {
      await waitForSync(entered.promise, request);
      expect(JSON.parse(await readFile(f.journal, "utf8")).intents).toEqual([
        expect.objectContaining({ session: f.session }),
      ]);
      clock = 5_001;
      await vi.advanceTimersByTimeAsync(clock);
      await expect(request).rejects.toMatchObject({ error: { code: "timeout" } });
      expect(launch).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
      pauseDirectorySync.wait = undefined;
      release.resolve();
    }
    await vi.waitFor(async () => {
      expect(JSON.parse(await readFile(f.journal, "utf8")).intents).toBeUndefined();
    });
    await expect(f.tracker().requireReconciledWorkspace(f.workspace)).resolves.toBeUndefined();
  },
);

it.runIf(process.platform === "linux").each(["session", "workspace"] as const)(
  "lets a verified %s stop drain an active failed-start fence",
  async (scope) => {
    const f = await fixture();
    f.markVerified();
    const tracker = f.tracker();
    await tracker.ready;
    tracker.bindWorkspace(f.session, f.workspace);
    const intent = await tracker.beginCommand(f.session, f.workspace, null);
    failDirectorySync.remaining = 1;
    try {
      const registration = tracker.track(f.session, 1297023, null, intent);
      if (!registration) throw new Error("Missing fixture registration.");
      await expect(registration.saved).rejects.toMatchObject({ error: { code: "upstream" } });
      expect(() => tracker.commandAdmission(f.session, f.workspace)).toThrow(
        /could not be verified/,
      );
      f.deliver.mockImplementation(() => {
        f.vanished();
        return true;
      });
      await expect(
        scope === "workspace"
          ? tracker.stopWorkspace(f.workspace)
          : tracker.stopAll(f.session, f.workspace, { graceMs: 0 }),
      ).resolves.toBeDefined();
      expect(f.deliver.mock.calls).toEqual(
        expect.arrayContaining([expect.arrayContaining(["SIGTERM"])]),
      );
      await expect(tracker.requireReconciledWorkspace(f.workspace)).resolves.toBeUndefined();
      expect(JSON.parse(await readFile(f.journal, "utf8")).intents).toBeUndefined();
    } finally {
      failDirectorySync.remaining = 0;
    }
  },
);

it.runIf(process.platform === "linux")(
  "does not cancel again after a successful registration consumes the intent",
  async () => {
    const f = await fixture();
    const journal = f.open();
    const tracker = f.withJournal(journal);
    await tracker.ready;
    tracker.bindWorkspace(f.session, f.workspace);
    const intent = await tracker.beginCommand(f.session, f.workspace, null);
    const cancel = vi
      .spyOn(journal, "cancelIntent")
      .mockRejectedValue(new Error("Unexpected requeue."));
    const registration = tracker.track(f.session, 1297023, null, intent);
    if (!registration) throw new Error("Missing fixture registration.");
    await expect(registration.saved).resolves.toBeUndefined();
    expect(cancel).not.toHaveBeenCalled();
    expect(JSON.parse(await readFile(f.journal, "utf8")).intents).toBeUndefined();
    expect(() => tracker.commandAdmission(f.session, f.workspace)).not.toThrow();
  },
);

it("does not rename after the clock expires when the timer callback has not run", async () => {
  const f = await fixture();
  let clock = 0;
  const journal = f.open(5_000, () => clock);
  const existing = await journal.begin("ses_existing", f.workspace, null, () => "unknown");
  const before = await readFile(f.journal, "utf8");
  const entered = latch();
  const release = latch();
  pauseFileSync.wait = () => {
    entered.resolve();
    return release.promise;
  };
  const request = journal.begin(f.session, f.workspace, null, () => "unknown");
  void request.catch(() => {});
  try {
    await waitForSync(entered.promise, request);
    clock = 5_001; // Only the monotonic time moves; the scheduled timer has not run.
    release.resolve();
    await expect(request).rejects.toMatchObject({ error: { code: "timeout" } });
    expect(await readFile(f.journal, "utf8")).toBe(before);
  } finally {
    pauseFileSync.wait = undefined;
    release.resolve();
    await vi.waitFor(() => expect(journal.health()).toBeUndefined());
  }
  expect(JSON.parse(await readFile(f.journal, "utf8")).intents).toEqual([
    expect.objectContaining({ id: existing }),
  ]);
});

it.runIf(process.platform === "linux")(
  "reconciles a closed group after its registration write drains without another workspace request",
  async () => {
    const f = await fixture();
    let clock = 0;
    const journal = f.open(5_000, () => clock);
    const tracker = f.withJournal(journal);
    await tracker.ready;
    tracker.bindWorkspace(f.session, f.workspace);
    const intent = await tracker.beginCommand(f.session, f.workspace, null);
    if (intent === undefined) throw new Error("Missing fixture intent.");
    {
      const entered = latch();
      const release = latch();
      pauseDirectorySync.wait = () => {
        entered.resolve();
        return release.promise;
      };
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const registration = tracker.track(f.session, 1297023, null, intent);
      if (!registration) throw new Error("Missing fixture registration.");
      void registration.saved.catch(() => {});
      try {
        await waitForSync(entered.promise, registration.saved);
        clock = 5_001;
        await vi.advanceTimersByTimeAsync(clock);
        await expect(registration.saved).rejects.toMatchObject({ error: { code: "timeout" } });
        expect(() => tracker.commandAdmission(f.session, f.workspace)).toThrow(
          /could not be verified/,
        );
        await expect(
          tracker.requireStoppedWorkspaceGroups(f.workspace, f.snapshot, () => true),
        ).rejects.toMatchObject({ error: { code: "conflict" } });
        f.vanished();
        const before = await readFile(f.journal, "utf8");
        await expect(
          tracker.requireStoppedWorkspaceGroups(f.workspace, f.snapshot, () => false),
        ).resolves.toBeUndefined();
        expect(await readFile(f.journal, "utf8")).toBe(before);
        expect(() => tracker.commandAdmission(f.session, f.workspace)).toThrow(
          /could not be verified/,
        );
        await expect(registration.closed()).rejects.toMatchObject({ error: { code: "timeout" } });
      } finally {
        vi.useRealTimers();
        pauseDirectorySync.wait = undefined;
        release.resolve();
      }
      await vi.waitFor(() => {
        expect(() => tracker.commandAdmission(f.session, f.workspace)).not.toThrow();
      });
      const persisted = JSON.parse(await readFile(f.journal, "utf8"));
      expect(persisted.intents).toBeUndefined();
      expect(persisted.entries).toEqual([]);
      expect(f.deliver).not.toHaveBeenCalled();
    }
  },
);

it.runIf(process.platform === "linux")(
  "reports only an exactly scoped verified group live and never guesses unknown as gone",
  async () => {
    const f = await fixture();
    const generation = "87654321-4321-4321-8765-876543218765";
    await f.register();
    const restored = f.tracker();
    await expect(restored.terminationState(f.session, f.workspace, generation)).resolves.toBe(
      "live",
    );
    await expect(restored.terminationState(f.session, f.workspace, "old-generation")).resolves.toBe(
      "unknown",
    );
    f.markUnknown();
    await expect(restored.terminationState(f.session, f.workspace, generation)).resolves.toBe(
      "unknown",
    );
    const reloadWhileUnknown = f.tracker();
    await expect(
      reloadWhileUnknown.terminationState(f.session, f.workspace, generation),
    ).resolves.toBe("unknown");
    expect(f.deliver).not.toHaveBeenCalled();
  },
);

it.runIf(process.platform !== "win32")(
  "does not turn a published journal result into a deadline rejection",
  async () => {
    const f = await fixture();
    let syncing = false;
    let publicationCheck = false;
    const journal = f.open(5_000, () => {
      if (!syncing) return 0;
      if (publicationCheck) return 5_001;
      publicationCheck = true;
      return 0;
    });
    try {
      pauseDirectorySync.wait = async () => {
        syncing = true;
      };
      const intent = await journal.begin(f.session, f.workspace, null, () => "gone");
      expect(publicationCheck).toBe(true);
      expect(intent).toEqual(expect.any(String));
      expect(journal.recoveredIntents()).toEqual([expect.objectContaining({ id: intent })]);
      expect(journal.health()).toBeUndefined();
    } finally {
      pauseDirectorySync.wait = undefined;
    }
  },
);

it.runIf(process.platform === "linux")(
  "restores the failed-start mutation fence after a timeout between rename and directory sync",
  async () => {
    const f = await fixture();
    let clock = 0;
    const journal = f.open(5_000, () => clock);
    const tracker = f.withJournal(journal);
    await tracker.ready;
    tracker.bindWorkspace(f.session, f.workspace);
    const intent = await tracker.beginCommand(f.session, f.workspace, null);
    const entered = latch();
    const release = latch();
    pauseDirectorySync.wait = () => {
      entered.resolve();
      return release.promise;
    };
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const registration = tracker.track(f.session, 1297023, null, intent);
    if (registration === undefined) throw new Error("Missing fixture registration.");
    void registration.saved.catch(() => {});
    let restarted: ProcessTracker;
    try {
      await waitForSync(entered.promise, registration.saved);
      clock = 5_001;
      await vi.advanceTimersByTimeAsync(clock);
      await expect(registration.saved).rejects.toMatchObject({ error: { code: "timeout" } });
      const renamed = JSON.parse(await readFile(f.journal, "utf8"));
      expect(renamed.intents).toBeUndefined();
      expect(renamed.entries).toEqual([expect.objectContaining({ registrationPending: true })]);
      restarted = f.tracker();
      await restarted.ready;
      expect(() => restarted.commandAdmission(f.session, f.workspace)).toThrow(
        /could not be verified/,
      );
      await expect(restarted.requireReconciledWorkspace(f.workspace)).rejects.toMatchObject({
        error: { code: "conflict" },
      });
    } finally {
      vi.useRealTimers();
      pauseDirectorySync.wait = undefined;
      release.resolve();
      await journal.afterWritesDrain(async () => {});
    }
    const token = "fixture-runner-restart-token";
    const server = createServer(
      createRunnerHandler({
        workspaces: new Workspaces({ root: f.root }),
        tracker: restarted,
        token,
      }),
    );
    try {
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      const address = server.address();
      if (address === null || typeof address === "string") throw new Error("Missing fixture port.");
      const client = new RunnerClient({ baseUrl: `http://127.0.0.1:${address.port}`, token });
      for (const mutation of [
        client.reset("iss_fixture", "1".repeat(40)),
        client.discard("iss_fixture"),
      ])
        await expect(mutation).rejects.toMatchObject({ error: { code: "conflict" } });
      f.vanished();
      await expect(restarted.requireReconciledWorkspace(f.workspace)).resolves.toBeUndefined();
      expect(() => restarted.commandAdmission(f.session, f.workspace)).not.toThrow();
      expect(f.deliver).not.toHaveBeenCalled();
    } finally {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    }
  },
);

it.runIf(process.platform === "linux")(
  "does not certify termination with an unobservable candidate outside its tracked process group",
  async () => {
    const f = await fixture(true);
    const generation = "87654321-4321-4321-8765-876543218765";
    const tracker = f.tracker();
    await f.register(tracker);
    f.vanished();
    f.leaveIndependentProcess(false, true);
    await expect(tracker.terminationState(f.session, f.workspace, generation)).resolves.toBe(
      "unknown",
    );
    f.leaveIndependentProcess(true, false);
    await expect(tracker.terminationState(f.session, f.workspace, generation)).resolves.toBe(
      "gone",
    );
    expect(f.deliver).not.toHaveBeenCalled();
  },
);

it.runIf(process.platform === "linux")(
  "requires readable ownership evidence and a second observation to certify termination",
  async () => {
    const f = await fixture(true);
    const generation = "87654321-4321-4321-8765-876543218765";
    const tracker = f.tracker();
    await f.register(tracker);
    f.vanished();
    f.leaveIndependentProcess(true, false, true);
    await expect(tracker.terminationState(f.session, f.workspace, generation)).resolves.toBe(
      "unknown",
    );

    f.leaveIndependentProcess(true, false);
    await expect(tracker.terminationState(f.session, f.workspace, generation)).resolves.toBe(
      "gone",
    );

    f.leaveIndependentProcess(false, false);
    f.markVerified();
    f.afterEnvironment(() => f.vanished());
    await expect(tracker.terminationState(f.session, f.workspace, generation)).resolves.toBe(
      "unknown",
    );

    f.afterSnapshot(() => f.leaveIndependentProcess(false, false));
    await expect(tracker.terminationState(f.session, f.workspace, generation)).resolves.toBe(
      "unknown",
    );
  },
);

it.runIf(process.platform === "linux")(
  "does not establish journal coverage from a pre-existing empty root or later writes",
  async () => {
    const { root } = await temp({ freshRoot: true });
    await mkdir(root, { mode: 0o700 });
    const open = () => new TrackedProcessJournal(root, "fixture", "fixture", vi.fn());
    const journal = open();
    await journal.restore(() => "gone");
    expect(journal.canConfirmRuntimeAbsence()).toBe(false);
    const workspace = journal.workspace("iss_fixture");
    const intent = await journal.begin("ses_fixture", workspace, null, () => "gone");
    await journal.cancelIntent(intent);
    const restarted = open();
    await restarted.restore(() => "gone");
    expect(restarted.canConfirmRuntimeAbsence()).toBe(false);
  },
);

it.runIf(process.platform === "linux")(
  "requires operator approval and namespace evidence before recovering incomplete coverage, preserving the old journal",
  async () => {
    const { root } = await temp();
    const directory = path.join(root, ".runner-processes");
    const file = path.join(directory, "tracked.json");
    await mkdir(directory, { mode: 0o700 });
    const previous = JSON.stringify({ version: 1, boot: "old", namespace: "old", entries: [] });
    await writeFile(file, previous, { mode: 0o600 });
    const warn = vi.fn();
    const journal = new TrackedProcessJournal(root, "new-boot", "new-namespace", warn);
    await journal.restore(() => "gone");
    const verify = vi.fn(async () => true);
    expect(journal.canConfirmRuntimeAbsence()).toBe(false);
    await expect(journal.recoverCoverage(false, verify)).rejects.toMatchObject({
      error: { code: "conflict" },
    });
    expect(verify).not.toHaveBeenCalled();
    verify.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    await expect(journal.recoverCoverage(true, verify)).rejects.toMatchObject({
      error: { code: "conflict" },
    });
    expect(journal.canConfirmRuntimeAbsence()).toBe(false);
    expect(await readFile(file, "utf8")).toBe(previous);
    await journal.recoverCoverage(true, verify);
    expect(journal.canConfirmRuntimeAbsence()).toBe(true);
    const archived = (await readdir(directory)).find((name) =>
      name.startsWith("tracked.unreadable-"),
    );
    if (!archived) throw new Error("The original journal was not preserved.");
    expect(await readFile(path.join(directory, archived), "utf8")).toBe(previous);
    expect(await readdir(directory)).not.toContain("coverage-recovery.pending");
    const restored = new TrackedProcessJournal(root, "new-boot", "new-namespace", warn);
    await restored.restore(() => "gone");
    expect(restored.canConfirmRuntimeAbsence()).toBe(true);
  },
);

async function handoffFixture() {
  const { root } = await temp();
  const directory = path.join(root, ".runner-processes");
  await mkdir(directory, { mode: 0o700 });
  const file = path.join(directory, "tracked.json");
  const handoff = path.join(directory, "coverage-recovery.handoff");
  const boot = "fixture-same-boot";
  const journal = (namespace: string, kernelBoot = boot) =>
    new TrackedProcessJournal(root, kernelBoot, namespace, vi.fn());
  await writeFile(
    file,
    JSON.stringify({
      version: 1,
      boot,
      namespace: "previous-namespace",
      entries: [
        {
          pid: 123,
          start: "456",
          session: "ses_stale",
          issue: "iss_stale",
          generation: null,
        },
      ],
    }),
    { mode: 0o600 },
  );
  const recovering = journal("one-shot-namespace");
  const observe = vi.fn(() => "gone" as const);
  await recovering.restore(observe);
  expect(observe).not.toHaveBeenCalled();
  const prepare = async (verify = async () => true) =>
    recovering.recoverCoverage(true, verify, true);
  return { root, file, handoff, journal, prepare };
}

it("the one-shot CLI recovery writes a handoff and never calls the listener", async () => {
  const f = await handoffFixture();
  const tracker = new ProcessTracker();
  vi.spyOn(tracker, "recoverProcessCoverage").mockImplementation(() => f.prepare());
  const listen = vi.fn();
  const report = vi.fn();
  const cfg = { root: f.root, token: "synthetic-recovery-token", host: "127.0.0.1", port: 0 };
  const trackerFor = vi.fn(() => tracker);
  await runRunner(cfg, ["--confirm-stopped-runtime-journal-recovery"], {
    trackerFor,
    listen,
    report,
  });
  expect(trackerFor).toHaveBeenCalledWith(f.root, false);
  expect(listen).not.toHaveBeenCalled();
  expect(report).toHaveBeenCalledOnce();
  const record = JSON.parse(await readFile(f.handoff, "utf8"));
  expect(record).toEqual({
    version: 1,
    nonce: expect.stringMatching(/^[0-9a-f-]{36}$/u),
    boot: "fixture-same-boot",
    namespace: "one-shot-namespace",
    hash: expect.stringMatching(/^[0-9a-f]{64}$/u),
    identity: expect.any(String),
  });
  expect(JSON.parse(await readFile(f.file, "utf8")).entries).toEqual([]);
});

it("failed one-shot recovery does not leave a handoff or open HTTP", async () => {
  const f = await handoffFixture();
  const tracker = new ProcessTracker();
  const verify = vi
    .fn(async () => true)
    .mockResolvedValueOnce(true)
    .mockResolvedValueOnce(false);
  vi.spyOn(tracker, "recoverProcessCoverage").mockImplementation(() => f.prepare(verify));
  const listen = vi.fn();
  const report = vi.fn();
  const cfg = { root: f.root, token: "synthetic-recovery-token", host: "127.0.0.1", port: 0 };
  await expect(
    runRunner(cfg, ["--confirm-stopped-runtime-journal-recovery"], {
      trackerFor: () => tracker,
      listen,
      report,
    }),
  ).rejects.toMatchObject({ error: { code: "conflict" } });
  expect(listen).not.toHaveBeenCalled();
  expect(report).not.toHaveBeenCalled();
  await expect(readFile(f.handoff)).rejects.toMatchObject({ code: "ENOENT" });
});

it("an interrupted handoff publication leaves no usable receipt", async () => {
  const f = await handoffFixture();
  try {
    failHandoff.publish = true;
    await expect(f.prepare()).rejects.toThrow("Fixture interruption before handoff publication.");
  } finally {
    failHandoff.publish = false;
  }
  await expect(readFile(f.handoff)).rejects.toMatchObject({ code: "ENOENT" });
  expect(
    (await readdir(path.dirname(f.handoff))).some((name) => name.endsWith(".handoff.tmp")),
  ).toBe(false);
  const reader = f.journal("normal-namespace");
  await reader.restore(() => "gone");
  await reader.consumeRecoveryHandoff();
  expect(reader.canConfirmRuntimeAbsence()).toBe(false);
});

it("normal initialized startup consumes the proof before opening HTTP and only one claimant can win", async () => {
  const f = await handoffFixture();
  await f.prepare();
  const current = f.journal("normal-namespace");
  const competitor = f.journal("other-normal-namespace");
  const first = new ProcessTracker(undefined, undefined, current, true);
  const second = new ProcessTracker(undefined, undefined, competitor, true);
  await Promise.all([first.ready, second.ready]);
  const winner = first.canConfirmRuntimeAbsence() ? first : second;
  expect([first, second].filter((tracker) => tracker.canConfirmRuntimeAbsence())).toEqual([winner]);
  const cfg = { root: f.root, token: "synthetic-recovery-token", host: "127.0.0.1", port: 0 };
  const listen = vi.fn(() => {
    expect(winner.canConfirmRuntimeAbsence()).toBe(true);
    return createServer(
      createRunnerHandler({
        token: cfg.token,
        workspaces: new Workspaces({ root: cfg.root }),
        tracker: winner,
        runtimePid: 2,
      }),
    ).listen(0, cfg.host);
  });
  await runRunner(cfg, [], {
    trackerFor: (_, accept) => {
      expect(accept).toBe(true);
      return winner;
    },
    listen,
  });
  const server = listen.mock.results[0]?.value;
  if (!server) throw new Error("Missing server.");
  try {
    if (!server.listening) await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing listener.");
    const client = new RunnerClient({
      baseUrl: `http://127.0.0.1:${address.port}`,
      token: cfg.token,
    });
    await expect(client.writeHealth()).resolves.toEqual({ ready: true });
    const persisted = JSON.parse(await readFile(f.file, "utf8"));
    expect(persisted.entries).toEqual([]);
    expect(persisted.namespace).toBe(
      winner === first ? "normal-namespace" : "other-normal-namespace",
    );
    const origin = path.join(f.root, "synthetic-origin");
    await mkdir(origin);
    git(origin, "init", "--quiet", "--initial-branch=cow/fixture");
    git(origin, "config", "user.name", "Synthetic Fixture");
    git(origin, "config", "user.email", "fixture@example.invalid");
    await writeFile(path.join(origin, "fixture.txt"), "Synthetic seed.\n");
    git(origin, "add", "fixture.txt");
    git(origin, "commit", "--quiet", "--message=Seed fixture");
    const head = git(origin, "rev-parse", "HEAD");
    const archive = path.join(f.root, "fixture.bundle");
    git(origin, "update-ref", "refs/cow/seed", head);
    git(origin, "bundle", "create", archive, "refs/cow/seed");
    await expect(
      client.prepareBundle(
        {
          issueId: "iss_fixture",
          sessionId: "ses_fixture",
          branch: "cow/fixture",
          head,
        },
        await readFile(archive),
      ),
    ).resolves.toMatchObject({ head });
  } finally {
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
  }
  await expect(readFile(f.handoff)).rejects.toMatchObject({ code: "ENOENT" });
  const script = fileURLToPath(
    new URL("../../../scripts/check-runner-journal-rollback.mjs", import.meta.url),
  );
  expect(spawnSync(process.execPath, [script, f.root], { encoding: "utf8" }).status).toBe(0);
});

it.each(["missing", "malformed", "changed", "wrong-boot", "reused"] as const)(
  "keeps coverage closed when the recovery handoff is %s",
  async (state) => {
    const f = await handoffFixture();
    await f.prepare();
    if (state === "missing") await rm(f.handoff);
    if (state === "malformed") await writeFile(f.handoff, "{not-json");
    if (state === "changed") {
      const previous = await readFile(f.file, "utf8");
      await writeFile(f.file, `${previous}\n`);
    }
    if (state === "reused") {
      const receipt = await readFile(f.handoff);
      const accepted = f.journal("first-normal");
      await accepted.restore(() => "unknown");
      await accepted.consumeRecoveryHandoff();
      expect(accepted.canConfirmRuntimeAbsence()).toBe(true);
      await writeFile(f.handoff, receipt, { mode: 0o600 });
    }
    const current = f.journal("next-normal", state === "wrong-boot" ? "other-boot" : undefined);
    const observe = vi.fn(() => "gone" as const);
    await current.restore(observe);
    await current.consumeRecoveryHandoff();
    expect(observe).not.toHaveBeenCalled();
    expect(current.canConfirmRuntimeAbsence()).toBe(false);
  },
);

it("advises a normal retry when verification times out before claiming the receipt", async () => {
  const f = await handoffFixture();
  await f.prepare();
  const before = await readFile(f.handoff);
  const journal = await readFile(f.file);
  let now = 0;
  const current = new TrackedProcessJournal(
    f.root,
    "fixture-same-boot",
    "normal-start",
    vi.fn(),
    undefined,
    5_000,
    () => now,
  );
  await current.restore(() => "gone");
  try {
    failHandoff.beforeRead = () => {
      now = 5_001;
    };
    await current.consumeRecoveryHandoff();
    await current.afterWritesDrain(async () => {});
  } finally {
    failHandoff.beforeRead = undefined;
  }
  expect(current.health()).toMatchObject({ recovery: "recovery_startup_retry" });
  expect(current.canConfirmRuntimeAbsence()).toBe(false);
  await expect(readFile(f.handoff)).resolves.toEqual(before);
  await expect(readFile(f.file)).resolves.toEqual(journal);
  const retry = f.journal("retry-normal");
  await retry.restore(() => "gone");
  await retry.consumeRecoveryHandoff();
  expect(retry.canConfirmRuntimeAbsence()).toBe(true);
});

it("guides operators to check the receipt when unlink is still pending at timeout", async () => {
  const f = await handoffFixture();
  await f.prepare();
  const receipt = await readFile(f.handoff);
  const beforeJournal = await readFile(f.file);
  const current = f.journal("normal-start");
  await current.restore(() => "gone");
  const entered = latch();
  const release = latch();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  failHandoff.beforeUnlink = async () => {
    entered.resolve();
    await release.promise;
  };
  try {
    const consumed = current.consumeRecoveryHandoff();
    await waitForSync(entered.promise, consumed);
    await vi.advanceTimersByTimeAsync(5_001);
    await consumed;
    expect(current.health()).toMatchObject({ recovery: "recovery_receipt_check_required" });
    expect(current.canConfirmRuntimeAbsence()).toBe(false);
    await expect(readFile(f.handoff)).resolves.toEqual(receipt);
  } finally {
    failHandoff.beforeUnlink = undefined;
    release.resolve();
    await current.afterWritesDrain(async () => {});
    vi.useRealTimers();
  }
  await expect(readFile(f.handoff)).rejects.toMatchObject({ code: "ENOENT" });
  await expect(readFile(f.file)).resolves.toEqual(beforeJournal);
  expect(current.health()).toMatchObject({ recovery: "recovery_receipt_check_required" });
});

it.each([
  { withReceipt: true, nested: false },
  { withReceipt: false, nested: false },
  { withReceipt: true, nested: true },
])(
  "requires a storage check on bundle read failure (receipt: $withReceipt, nested: $nested)",
  async ({ withReceipt, nested }) => {
    const f = await handoffFixture();
    await f.prepare();
    if (!withReceipt) await rm(f.handoff);
    const current = f.journal("normal-start");
    await current.restore(() => "gone");
    try {
      const storage = path.join(f.root, ".runner-bundle-v2-Abc123");
      await mkdir(storage);
      failHandoff.bundleReadPath = nested ? storage : f.root;
      await current.consumeRecoveryHandoff();
    } finally {
      failHandoff.bundleReadPath = undefined;
    }
    expect(current.health()).toMatchObject({ recovery: "recovery_storage_check_required" });
    expect(current.canConfirmRuntimeAbsence()).toBe(false);
    if (withReceipt) await expect(readFile(f.handoff)).resolves.toBeInstanceOf(Buffer);
  },
);

it.each([true, false])(
  "classifies verifyJournal storage errors regardless of restore success (%s)",
  async (restoreReadable) => {
    const f = await handoffFixture();
    await f.prepare();
    const current = f.journal("normal-start");
    const receipt = await readFile(f.handoff);
    try {
      failHandoff.readFailure = !restoreReadable;
      await current.restore(() => "gone");
      failHandoff.readFailure = true;
      await current.consumeRecoveryHandoff();
    } finally {
      failHandoff.readFailure = false;
    }
    expect(current.health()).toMatchObject({ recovery: "recovery_storage_check_required" });
    expect(current.canConfirmRuntimeAbsence()).toBe(false);
    await expect(readFile(f.handoff)).resolves.toEqual(receipt);
  },
);

it("rejects a non-regular receipt before writing the offline pending marker", async () => {
  const f = await handoffFixture();
  await f.prepare();
  await rm(f.handoff);
  await mkdir(f.handoff);
  const journal = await readFile(f.file);
  const current = f.journal("normal-start");
  await current.restore(() => "gone");
  await current.consumeRecoveryHandoff();
  expect(current.health()).toMatchObject({ recovery: "recovery_receipt_not_regular" });
  const verify = vi.fn(async () => true);
  await expect(current.recoverCoverage(true, verify, true)).rejects.toThrow(
    "recovery_receipt_not_regular",
  );
  expect(verify).not.toHaveBeenCalled();
  await expect(readFile(f.file)).resolves.toEqual(journal);
  await expect(stat(f.handoff)).resolves.toMatchObject({ mode: expect.any(Number) });
  await expect(
    readFile(path.join(path.dirname(f.handoff), "coverage-recovery.pending")),
  ).rejects.toMatchObject({ code: "ENOENT" });
});

it.each([true, false])(
  "prioritizes destination bundle cleanup on incomplete startup (receipt exists: %s)",
  async (withReceipt) => {
    const f = await handoffFixture();
    await f.prepare();
    if (!withReceipt) await rm(f.handoff);
    const dir = path.join(f.root, ".runner-bundle-v2-Abc123");
    await mkdir(dir);
    await markBundleUnpack(dir, "destination");
    const current = f.journal("normal-start");
    await current.restore(() => "gone");
    await current.consumeRecoveryHandoff();
    await expect
      .poll(() => current.health())
      .toMatchObject({
        recovery: "recovery_bundle_cleanup_required",
      });
    expect(current.canConfirmRuntimeAbsence()).toBe(false);
    if (withReceipt) await expect(readFile(f.handoff)).resolves.toBeInstanceOf(Buffer);
  },
);

it.each([
  { scenario: "lstat race", recovery: "offline_recovery_required" },
  { scenario: "readdir race", recovery: "offline_recovery_required" },
  { scenario: "destination marker", recovery: "recovery_bundle_cleanup_required" },
  { scenario: "EIO", recovery: "recovery_storage_check_required" },
  { scenario: "missing root", recovery: "recovery_storage_check_required" },
  { scenario: "missing journal directory", recovery: "recovery_storage_check_required" },
])(
  "opens HTTP with bundles blocked and reports $recovery for $scenario",
  async ({ scenario, recovery }) => {
    const f = await handoffFixture();
    await f.prepare();
    await rm(f.handoff);
    const bundle = path.join(f.root, ".runner-bundle-v2-Abc123");
    await mkdir(bundle);
    const swept = scenario === "lstat race" || scenario === "readdir race";
    if (!swept) await markBundleUnpack(bundle, "destination");
    const entered = latch();
    const release = latch();
    const sweepFinished = latch();
    failHandoff.pauseBundleRead = {
      path: bundle,
      method: scenario === "lstat race" ? "lstat" : "readdir",
      wait: async () => {
        entered.resolve();
        await release.promise;
        if (scenario === "EIO")
          throw Object.assign(new Error("Synthetic diagnostic I/O failure"), { code: "EIO" });
      },
    };
    const journal = f.journal("normal-start");
    const tracker = new ProcessTracker(undefined, undefined, journal, true);
    const token = "synthetic-recovery-token";
    const config = { root: f.root, token, host: "127.0.0.1", port: 0 };
    let server: ReturnType<typeof createServer> | undefined;
    const started = runRunner(config, [], {
      trackerFor: () => tracker,
      listen: () => {
        const workspaces = new Workspaces({ root: f.root });
        const withStorage = workspaces.withBundleStorage.bind(workspaces);
        vi.spyOn(workspaces, "withBundleStorage").mockImplementation((use) =>
          withStorage(async (...args) => {
            // Let the diagnostic list the child first, then run the real sweep.
            await entered.promise;
            try {
              return await use(...args);
            } finally {
              sweepFinished.resolve();
            }
          }),
        );
        server = createServer(
          createRunnerHandler({ token, workspaces, tracker, runtimePid: 2 }),
        ).listen(0, config.host);
        return server;
      },
    });
    try {
      await vi.waitFor(() => expect(server?.listening).toBe(true), { timeout: 2_000 });
      await started;
      await entered.promise;
      const address = server?.address();
      if (!address || typeof address === "string") throw new Error("Missing listener.");
      const origin = `http://127.0.0.1:${address.port}`;
      const health = async (full: boolean) => {
        const res = await fetch(`${origin}/v1/health`, {
          headers: full ? { authorization: `Bearer ${token}` } : {},
        });
        expect(res.status).toBe(200);
        return res.json();
      };
      expect(await health(true)).toMatchObject({
        processJournal: { recovery: "recovery_storage_check_required" },
      });
      expect(await health(false)).not.toHaveProperty("processJournal.recovery");
      const client = new RunnerClient({ baseUrl: origin, token, timeoutMs: 2_000 });
      const bundleInput = {
        issueId: "iss_fixture",
        sessionId: "ses_fixture",
        branch: "cow/fixture",
        head: "a".repeat(40),
      };
      const expectSeedBlocked = () =>
        expect(client.prepareBundle(bundleInput, Buffer.from("fixture"))).rejects.toMatchObject({
          error: {
            code: "conflict",
            message: "The runner cannot verify workspace process coverage.",
          },
        });
      await expectSeedBlocked();
      await expect(
        client.exportBundle({
          ...bundleInput,
          generation: "12345678-1234-4234-8234-123456789abc",
          base: "b".repeat(40),
        }),
      ).rejects.toMatchObject({ error: { code: "absence_unverified" } });
      await sweepFinished.promise;
      if (swept) await expect(stat(bundle)).rejects.toMatchObject({ code: "ENOENT" });
      const removedDirectory =
        scenario === "missing root"
          ? f.root
          : scenario === "missing journal directory"
            ? path.dirname(f.file)
            : undefined;
      const movedDirectory =
        removedDirectory === undefined ? undefined : `${removedDirectory}-moved`;
      if (removedDirectory !== undefined && movedDirectory !== undefined)
        await rename(removedDirectory, movedDirectory);
      try {
        const check = journal["missingReceiptStorageCheck"];
        expect(check).toBeDefined();
        release.resolve();
        await check;
        expect(await health(true)).toMatchObject({ processJournal: { recovery } });
        expect(tracker.canConfirmRuntimeAbsence()).toBe(false);
        await expectSeedBlocked();
        await expect(
          client.exportBundle({
            ...bundleInput,
            generation: "12345678-1234-4234-8234-123456789abc",
            base: "b".repeat(40),
          }),
        ).rejects.toMatchObject({ error: { code: "absence_unverified" } });
      } finally {
        if (removedDirectory !== undefined && movedDirectory !== undefined)
          await rename(movedDirectory, removedDirectory);
      }
    } finally {
      failHandoff.pauseBundleRead = undefined;
      release.resolve();
      entered.resolve();
      await started.catch(() => {});
      if (server !== undefined) {
        const listening = server;
        listening.closeAllConnections();
        await new Promise<void>((resolve) => listening.close(() => resolve()));
      }
    }
  },
);

it("durable claim followed by interrupted binding cannot be used after restart", async () => {
  const f = await handoffFixture();
  await f.prepare();
  const previous = await readFile(f.file, "utf8");
  const current = f.journal("first-normal");
  await current.restore(() => "gone");
  try {
    failHandoff.bind = true;
    await current.consumeRecoveryHandoff();
  } finally {
    failHandoff.bind = false;
  }
  expect(current.canConfirmRuntimeAbsence()).toBe(false);
  await expect(readFile(f.handoff)).rejects.toMatchObject({ code: "ENOENT" });
  await expect(readFile(f.file, "utf8")).resolves.toBe(previous);
  const script = fileURLToPath(
    new URL("../../../scripts/check-runner-journal-rollback.mjs", import.meta.url),
  );
  const check = spawnSync(process.execPath, [script, f.root], { encoding: "utf8" });
  expect(check.status).toBe(1);
  expect(check.stderr).toContain("offline_recovery_required");
  expect(check.stderr).toContain("Repeat the documented offline runner recovery");
  expect(check.stderr).not.toContain("Complete recovery by starting");
  expect(check.stderr).not.toContain(f.root);
  expect(current.health()).toMatchObject({ recovery: "recovery_storage_check_required" });
  const warn = vi.fn();
  const restarted = new TrackedProcessJournal(f.root, "fixture-same-boot", "next-normal", warn);
  const tracker = new ProcessTracker(undefined, undefined, restarted, true);
  await tracker.ready;
  expect(tracker.canConfirmRuntimeAbsence()).toBe(false);
  await vi.waitFor(() =>
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("offline_recovery_required")),
  );
  const token = "synthetic-recovery-token";
  const server = createServer(
    createRunnerHandler({
      token,
      workspaces: new Workspaces({ root: f.root }),
      tracker,
      runtimePid: 2,
    }),
  ).listen(0, "127.0.0.1");
  try {
    if (!server.listening) await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing listener.");
    const origin = `http://127.0.0.1:${address.port}`;
    const response = await fetch(`${origin}/v1/health`);
    const health = await response.json();
    expect(response.status).toBe(200);
    expect(health).not.toHaveProperty("processJournal.recovery");
    const invalid = await fetch(`${origin}/v1/health`, {
      headers: { authorization: "Bearer synthetic-invalid-token" },
    });
    expect(await invalid.json()).not.toHaveProperty("processJournal.recovery");
    const authenticated = await fetch(`${origin}/v1/health`, {
      headers: { authorization: `Bearer ${token}` },
    });
    const detail = await authenticated.json();
    expect(detail).toMatchObject({ processJournal: { recovery: "offline_recovery_required" } });
    expect(JSON.stringify(detail)).not.toContain(f.root);
    expect(JSON.stringify(detail)).not.toContain("fixture-same-boot");
    expect(health).not.toHaveProperty("writeWorkspaces");
    expect(JSON.stringify(health)).not.toContain(f.root);
    expect(JSON.stringify(health)).not.toContain("fixture-same-boot");
    const client = new RunnerClient({ baseUrl: origin, token });
    await expect(
      client.prepareBundle(
        {
          issueId: "iss_fixture",
          sessionId: "ses_fixture",
          branch: "cow/fixture",
          head: "a".repeat(40),
        },
        Buffer.from("fixture"),
      ),
    ).rejects.toMatchObject({
      error: { code: "conflict", message: "The runner cannot verify workspace process coverage." },
    });
  } finally {
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
  }
});

it.runIf(process.platform === "linux")(
  "does not admit termination while an unverified started group still exists",
  async () => {
    const groupExists = vi.fn(() => true);
    const f = await fixture(true, groupExists);
    const generation = "87654321-4321-4321-8765-876543218765";
    const tracker = f.tracker();
    await tracker.ready;
    f.leaveIndependentProcess(true, false);
    await expect(tracker.terminationState(f.session, f.workspace, generation)).resolves.toBe(
      "gone",
    );
    const intent = await tracker.beginCommand(f.session, f.workspace, generation);
    tracker.fenceUnverifiedBundleGroup(f.workspace, f.session, 1297023, intent);
    expect(await tracker.terminationState(f.session, f.workspace, generation)).toBe("unknown");
    f.vanished();
    groupExists.mockReturnValue(false);
    expect(await tracker.terminationState(f.session, f.workspace, generation)).toBe("gone");
    expect(f.deliver).not.toHaveBeenCalled();
    const restarted = f.open();
    await restarted.restore(() => "gone");
    expect(restarted.recoveredIntents()).toEqual([]);
  },
);

it.runIf(process.platform === "linux")(
  "retains bundle fences on empty snapshots without atomic group absence and sanitizes cleanup failures",
  async () => {
    const groupExists = vi.fn(() => true);
    const f = await fixture(true, groupExists);
    const tracker = f.tracker();
    await tracker.ready;
    const cleanup = vi.fn(async () => {});
    const intent = await tracker.beginCommand(f.session, f.workspace, null);
    tracker.fenceUnverifiedBundleGroup(f.workspace, f.session, 1297023, intent, cleanup);
    f.zombie();
    f.leaveMember();
    await expect(tracker.requireReconciledWorkspace(f.workspace)).rejects.toThrow(
      /could not be verified/,
    );
    expect(cleanup).not.toHaveBeenCalled();
    f.reapMember();
    f.unreadableSnapshot(true);
    await expect(tracker.requireReconciledWorkspace(f.workspace)).rejects.toThrow(
      /could not be verified/,
    );
    expect(cleanup).not.toHaveBeenCalled();
    f.unreadableSnapshot(false);
    f.vanished();
    expect(await f.snapshot()).toEqual(new Map());
    expect(await f.snapshot()).toEqual(new Map());
    await expect(tracker.terminationResult(f.session, f.workspace, undefined)).resolves.toEqual({
      state: "unknown",
      reason: "absence_unverified",
    });
    groupExists.mockImplementationOnce(() => {
      throw new Error("probe unavailable");
    });
    await expect(tracker.requireReconciledWorkspace(f.workspace)).rejects.toMatchObject({
      error: { code: "absence_unverified" },
    });
    expect(cleanup).not.toHaveBeenCalled();
    const before = JSON.parse(await readFile(f.journal, "utf8"));
    expect(before.intents).toEqual([expect.objectContaining({ id: intent })]);
    groupExists.mockReturnValue(false);
    cleanup.mockRejectedValueOnce(new Error("Fixture cleanup failure at private path"));
    await expect(tracker.requireReconciledWorkspace(f.workspace)).rejects.toMatchObject({
      error: {
        code: "cleanup_failed",
        message: "The runner could not finish temporary Git bundle cleanup.",
      },
    });
    const saved = JSON.parse(await readFile(f.journal, "utf8"));
    expect(saved.intents).toEqual([expect.objectContaining({ id: intent })]);
    await expect(tracker.requireReconciledWorkspace(f.workspace)).resolves.toBeUndefined();
    expect(cleanup).toHaveBeenCalledTimes(2);
    expect(groupExists).toHaveBeenCalledWith(1297023);
    expect(f.deliver).not.toHaveBeenCalled();
  },
);

it.runIf(process.platform === "linux")(
  "retains bundle storage and the workspace fence across restart until offline absence is proven",
  async () => {
    const f = await fixture(true);
    const before = f.tracker();
    await before.ready;
    const active = await before.beginCommand(f.session, f.workspace, null);
    expect(active).toEqual(expect.any(String));
    if (active === undefined) throw new Error("Missing test intent");
    const dir = path.join(f.root, ".runner-bundle-v2-fixt01");
    await mkdir(dir);
    const file = path.join(dir, "transfer.bundle");
    await writeFile(file, "fixture");
    await markBundleUnpack(dir, "quarantine", active);
    const unrelated = path.join(f.root, ".runner-bundle-v2-stale1");
    await mkdir(unrelated);
    const callStartup = async (tracker: ProcessTracker) => {
      const workspaces = new Workspaces({ root: f.root });
      const original = workspaces.withBundleStorage.bind(workspaces);
      let started: Promise<unknown> | undefined;
      vi.spyOn(workspaces, "withBundleStorage").mockImplementation((run) => {
        const result = original(run);
        started = result;
        return result;
      });
      createRunnerHandler({ workspaces, tracker, token: "synthetic-fixture-token" });
      if (started === undefined) throw new Error("Missing startup sweep.");
      await started;
    };
    const restarted = f.tracker();
    await callStartup(restarted);
    expect(await readdir(f.root)).not.toContain(path.basename(unrelated));
    await expect(readFile(file, "utf8")).resolves.toBe("fixture");
    await expect(restarted.requireReconciledWorkspace(f.workspace)).rejects.toThrow(
      /could not be verified/,
    );
    const journal = f.open();
    await journal.restore(() => "gone");
    expect(journal.recoveredIntents()).toEqual([expect.objectContaining({ id: active })]);
    await expect(journal.recoverCoverage(true, async () => false)).rejects.toMatchObject({
      error: { code: "conflict" },
    });
    await journal.recoverCoverage(true, async () => true);
    await callStartup(f.tracker());
    await expect(readFile(file, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
  },
);

it.runIf(process.platform === "linux")(
  "refuses offline recovery of destination unpack cleanup even across PID namespace replacement",
  async () => {
    const f = await fixture(true);
    const tracker = f.tracker();
    await tracker.ready;
    const intent = await tracker.beginCommand(f.session, f.workspace, null);
    const dir = path.join(f.root, ".runner-bundle-v2-fixt01");
    await mkdir(dir);
    await markBundleUnpack(dir, "destination", intent);
    const before = await readFile(f.journal, "utf8");
    const replacement = new TrackedProcessJournal(f.root, "new-boot", "new-namespace", f.warn);
    for (const journal of [f.open(), replacement]) {
      await journal.restore(() => "gone");
      await expect(journal.recoverCoverage(true, async () => true)).rejects.toMatchObject({
        error: { code: "conflict", message: expect.stringContaining("bundle storage") },
      });
      expect(await readFile(f.journal, "utf8")).toBe(before);
    }
  },
);

it.runIf(process.platform === "linux")(
  "reruns startup cleanup after the last relevant fence clears without sweeping fresh uploads",
  async () => {
    let exists = true;
    const f = await fixture(true, () => exists);
    const tracker = f.tracker();
    await tracker.ready;
    const intent = await tracker.beginCommand(f.session, f.workspace, null);
    const held = path.join(f.root, ".runner-bundle-v2-held01");
    const stale = path.join(f.root, ".runner-bundle-v2-stale1");
    const fresh = path.join(f.root, ".runner-bundle-v2-fresh1");
    await mkdir(held);
    await markBundleUnpack(held, "quarantine", intent);
    await mkdir(stale);
    tracker.fenceUnverifiedBundleGroup(f.workspace, f.session, 1297023, intent);
    const ws = new Workspaces({ root: f.root });
    const original = ws.withBundleStorage.bind(ws);
    let started: Promise<unknown> | undefined;
    vi.spyOn(ws, "withBundleStorage").mockImplementation((use) => {
      const result = original(use);
      started = result;
      return result;
    });
    createRunnerHandler({ workspaces: ws, tracker, token: "synthetic-fixture-token" });
    await started;
    expect(await readdir(f.root)).toContain(path.basename(held));
    expect(await readdir(f.root)).not.toContain(path.basename(stale));
    await mkdir(fresh);
    exists = false;
    await tracker.requireReconciledWorkspace(f.workspace);
    expect(await readdir(f.root)).not.toContain(path.basename(held));
    expect(await readdir(f.root)).toContain(path.basename(fresh));
  },
);

it("persists the lock on repeated bad recovery and preserves the prior receipt until replacement", async () => {
  const f = await handoffFixture();
  const pending = path.join(path.dirname(f.handoff), "coverage-recovery.pending");
  await f.prepare();
  const oldReceipt = await readFile(f.handoff, "utf8");
  const oldJournal = await readFile(f.file, "utf8");
  const retry = f.journal("replacement-recovery");
  await retry.restore(() => "gone");
  for (let attempt = 0; attempt < 2; attempt++) {
    await expect(retry.recoverCoverage(true, async () => false, true)).rejects.toMatchObject({
      error: { code: "conflict" },
    });
    expect(await readFile(f.handoff, "utf8")).toBe(oldReceipt);
    expect(await readFile(f.file, "utf8")).toBe(oldJournal);
    expect(await readFile(pending, "utf8")).toBe("");
    const normal = f.journal("normal-start");
    await normal.restore(() => "gone");
    await normal.consumeRecoveryHandoff();
    expect(normal.canConfirmRuntimeAbsence()).toBe(false);
  }
  failHandoff.publish = true;
  try {
    await expect(retry.recoverCoverage(true, async () => true, true)).rejects.toThrow(
      "Fixture interruption before handoff publication.",
    );
    expect(await readFile(f.handoff, "utf8")).toBe(oldReceipt);
    expect(await readFile(pending, "utf8")).toBe("");
  } finally {
    failHandoff.publish = false;
  }
  await retry.recoverCoverage(true, async () => true, true);
  expect(await readFile(f.handoff, "utf8")).not.toBe(oldReceipt);
  await expect(readFile(pending)).rejects.toMatchObject({ code: "ENOENT" });
  const normal = f.journal("normal-start");
  await normal.restore(() => "gone");
  await normal.consumeRecoveryHandoff();
  expect(normal.canConfirmRuntimeAbsence()).toBe(true);
  await expect(readFile(f.handoff)).rejects.toMatchObject({ code: "ENOENT" });
});

it.each([false, true])(
  "retires the failed receipt even when re-latching the pending fence fails (%s)",
  async (failRelatch) => {
    const f = await handoffFixture();
    const pending = path.join(path.dirname(f.handoff), "coverage-recovery.pending");
    failHandoff.clear = true;
    failHandoff.relatch = failRelatch;
    try {
      await expect(f.prepare()).rejects.toThrow("Fixture directory sync failed.");
    } finally {
      failHandoff.clear = false;
      failHandoff.relatch = false;
      failHandoff.cleared = false;
      failDirectorySync.remaining = 0;
    }
    if (failRelatch) await expect(readFile(pending)).rejects.toMatchObject({ code: "ENOENT" });
    else expect(await readFile(pending, "utf8")).toBe("");
    await expect(readFile(f.handoff)).rejects.toMatchObject({ code: "ENOENT" });
    for (const namespace of ["normal-start", "one-shot-namespace"]) {
      const normal = f.journal(namespace);
      await normal.restore(() => "gone");
      await normal.consumeRecoveryHandoff();
      expect(normal.canConfirmRuntimeAbsence()).toBe(false);
    }
  },
);
