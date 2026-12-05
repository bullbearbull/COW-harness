import { constants } from "node:fs";
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { type LinuxProcess, ProcessTracker } from "../src/processes.js";
import { TrackedProcessJournal } from "../src/tracked-processes.js";
import { temp } from "./fixture.js";

const failDirectorySync = vi.hoisted(() => ({ remaining: 0 }));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    open: async (...args: Parameters<typeof actual.open>) => {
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
      return fd;
    },
  };
});

async function fixture() {
  const { root } = await temp();
  const session = "ses_fixture";
  const generation = "87654321-4321-4321-8765-876543218765";
  const warn = vi.fn();
  const open = () => new TrackedProcessJournal(root, "fixture-boot", "fixture-namespace", warn);
  const workspace = open().workspace("iss_fixture");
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
  const inspection = {
    table: async () =>
      new Map(
        [live, survivingMember, secondLeader].flatMap((item) =>
          item ? [[item.pid, item] as const] : [],
        ),
      ),
    readEnvironment: async () => {
      if (unmarkedOutside) return "";
      if (exitOnMarker) {
        live = undefined;
        return "COW_SESSION=ses_Other";
      }
      throw Object.assign(new Error("fixture"), { code: "EACCES" });
    },
    readCwd: async () =>
      unmarkedOutside
        ? { directory: root, identity: undefined, outsideByPath: true as const }
        : { directory: workspace, identity: await stat(workspace, { bigint: true }) },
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
    readIdentity: (pid: number) => {
      if (unknown) throw Object.assign(new Error("fixture"), { code: "EACCES" });
      return [live, survivingMember, secondLeader].find((candidate) => candidate?.pid === pid);
    },
  };
  const journal = path.join(root, ".runner-processes", "tracked.json");
  const tracker = () => new ProcessTracker(inspection, operations, open());
  const register = async (initial = tracker()) => {
    await initial.ready;
    initial.bindWorkspace(session, workspace);
    const item = initial.track(session, 1297023, generation);
    if (!item) throw new Error("Fixture registration is missing.");
    await item.saved;
    return item;
  };
  return {
    journal,
    open,
    snapshot: inspection.table,
    leaveMember(outside = false) {
      unmarkedOutside = outside;
      survivingMember = { pid: 1297024, ppid: 1, pgrp: 1297023, state: "S", start: "8812" };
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
    expect(JSON.parse(await readFile(f.journal, "utf8")).entries).toEqual([]);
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
    expect(JSON.parse(await readFile(f.journal, "utf8")).entries).toEqual([]);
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
  await Promise.race([entered.promise, registration]);
  try {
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
    expect(() => tracker.commandAdmission(f.session, f.workspace)).toThrow(/stopping/);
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
