import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { type LinuxProcess, ProcessTracker } from "../src/processes.js";
import { TrackedProcessJournal } from "../src/tracked-processes.js";
import { temp } from "./fixture.js";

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
  const deliver = vi.fn(() => false);
  let unknown = false;
  let exitOnMarker = false;
  const inspection = {
    table: async () =>
      new Map([live, survivingMember].flatMap((item) => (item ? [[item.pid, item] as const] : []))),
    readEnvironment: async () => {
      if (exitOnMarker) {
        live = undefined;
        return "COW_SESSION=ses_Other";
      }
      throw Object.assign(new Error("fixture"), { code: "EACCES" });
    },
    readCwd: async () => ({
      directory: workspace,
      identity: await stat(workspace, { bigint: true }),
    }),
    readUid: async () => process.geteuid?.() ?? 1000,
    readIdentity: async (pid: number) => {
      if (unknown) throw Object.assign(new Error("fixture"), { code: "EACCES" });
      const item = [live, survivingMember].find((candidate) => candidate?.pid === pid);
      if (!item) throw Object.assign(new Error("fixture"), { code: "ENOENT" });
      return item;
    },
  };
  const operations = {
    signal: deliver,
    readIdentity: (pid: number) => {
      if (unknown) throw Object.assign(new Error("fixture"), { code: "EACCES" });
      return [live, survivingMember].find((candidate) => candidate?.pid === pid);
    },
  };
  const journal = path.join(root, ".runner-processes", "tracked.json");
  const tracker = () => new ProcessTracker(inspection, operations, open());
  const register = async () => {
    const initial = tracker();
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
    leaveMember() {
      survivingMember = { pid: 1297024, ppid: 1, pgrp: 1297023, state: "S", start: "8812" };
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
    const child = await f.register();
    f.vanished();
    await child.closed();
    expect(JSON.parse(await readFile(f.journal, "utf8")).entries).toEqual([]);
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
