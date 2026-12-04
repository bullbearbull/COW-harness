import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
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
  const deliver = vi.fn(() => false);
  const inspection = {
    table: async () => (live === undefined ? new Map() : new Map([[live.pid, live]])),
    readEnvironment: async () => {
      throw Object.assign(new Error("fixture"), { code: "EACCES" });
    },
    readCwd: async () => ({
      directory: workspace,
      identity: await stat(workspace, { bigint: true }),
    }),
    readUid: async () => process.geteuid?.() ?? 1000,
    readIdentity: async () => live,
  };
  const operations = { signal: deliver, readIdentity: () => live };
  const journal = path.join(root, ".runner-processes", "tracked.json");
  const tracker = () => new ProcessTracker(inspection, operations, open());
  const register = () => {
    const initial = tracker();
    initial.bindWorkspace(session, workspace);
    initial.track(session, 1297023, generation);
    return initial;
  };
  return {
    journal,
    session,
    warn,
    workspace,
    deliver,
    tracker,
    register,
    newStart() {
      if (live !== undefined) live = { ...live, start: "9012" };
    },
    vanished() {
      live = undefined;
    },
  };
}

it("restores the exact identity and fences cleanup when a known live process cannot be verified", async () => {
  const f = await fixture();
  f.register();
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
});

it("discards a reused PID whose start tick changed before runner restart", async () => {
  const f = await fixture();
  f.register();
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
});

it("starts empty with a safe warning when the journal is corrupt", async () => {
  const f = await fixture();
  f.register();
  await writeFile(f.journal, "{ corrupted fixture\n");
  const restarted = f.tracker();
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
