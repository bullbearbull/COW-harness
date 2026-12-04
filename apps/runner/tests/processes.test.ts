import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, realpath, stat, symlink } from "node:fs/promises";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { ProcessTracker, runCommand } from "../src/index.js";
import {
  currentStat,
  hasVerifiedGroupLeader,
  type LinuxProcess,
  matchesSessionOrCwd,
  matchesWorkspaceDirectory,
  readLinuxProcessTable,
  readStableCwd,
  retainProcessIdentities,
  sendLinuxSelection,
} from "../src/processes.js";
import { temp } from "./fixture.js";

it.runIf(process.platform === "linux")(
  "finds and stops a background child outside its original group",
  async () => {
    const { work, home } = await temp();
    const tracker = new ProcessTracker();
    const sessionId = "ses_process_fixture";
    const source = [
      "const {spawn} = require('node:child_process');",
      "const child = spawn(process.execPath, ['-e','setInterval(() => {}, 1000)'], {detached: true, stdio: 'ignore', cwd: process.env.HOME});",
      "console.log(child.pid); child.unref();",
    ].join(" ");
    try {
      const child = await runCommand(
        { worktree: work, home, sessionId, tracker },
        {
          allow: [{ program: "node", argsPrefix: ["-e"] }],
        },
        { argv: ["node", "-e", source] },
      );
      const pid = Number(child.stdout.trim());
      expect(await tracker.alive(sessionId, work)).toContain(pid);
      expect(
        (await tracker.stopAll(sessionId, work, { graceMs: 200 })).stopped,
      ).toBeGreaterThanOrEqual(1);
      expect(await tracker.alive(sessionId, work)).toEqual([]);
    } finally {
      await tracker.stopAll(sessionId, work, { graceMs: 200 });
    }
  },
);

it.runIf(process.platform === "linux")(
  "uses the workspace cwd if a child lacks the session marker",
  async () => {
    const { work, home } = await temp();
    const tracker = new ProcessTracker();
    const sessionId = "ses_cwd_fixture";
    const source = [
      "const {spawn} = require('node:child_process');",
      "const child = spawn(process.execPath, ['-e','setInterval(() => {}, 1000)'], {detached: true, stdio: 'ignore', env: {}});",
      "console.log(child.pid); child.unref();",
    ].join(" ");
    try {
      const child = await runCommand(
        { worktree: work, home, sessionId, tracker },
        {
          allow: [{ program: "node" }],
        },
        { argv: ["node", "-e", source] },
      );
      expect(await tracker.alive(sessionId, work)).toContain(Number(child.stdout.trim()));
    } finally {
      await tracker.stopAll(sessionId, work, { graceMs: 200 });
      expect(await tracker.alive(sessionId, work)).toEqual([]);
    }
  },
);

it("strict process enumeration ignores only confirmed disappearance", async () => {
  const list = async () => ["status", "402", "403", "404"];
  const stat = async (pid: number) => {
    if (pid === 402)
      throw Object.assign(new Error("Fixture process disappeared"), { code: "ENOENT" });
    if (pid === 403)
      throw Object.assign(new Error("Fixture process disappeared"), { code: "ESRCH" });
    return `${pid} (quiet process) S 0 404 ${Array(16).fill("0").join(" ")} 17`;
  };
  await expect(readLinuxProcessTable(list, stat, true)).resolves.toEqual(
    new Map([[404, { pid: 404, ppid: 0, pgrp: 404, state: "S", start: "17" }]]),
  );
});

it.each(["EACCES", "EPERM", "EIO", "malformed"] as const)(
  "rejects strict process enumeration on %s",
  async (failure) => {
    const result = readLinuxProcessTable(
      async () => ["405"],
      async () => {
        if (failure !== "malformed")
          throw Object.assign(new Error("Fixture observation failed"), { code: failure });
        return "not a proc status record";
      },
      true,
    );
    await expect(result).rejects.toMatchObject({
      error: { code: "upstream", message: "Workspace processes could not be verified." },
    });
  },
);

it("treats the deleted suffix as a literal name unless directory identities match", async () => {
  const prefix = path.resolve("workspace");
  const inode = { dev: 3n, ino: 19n };
  const same = () => Promise.resolve(inode);
  const other = () => Promise.resolve({ dev: 3n, ino: 20n });
  expect(await matchesWorkspaceDirectory(prefix, `${prefix} (deleted)`, inode, other)).toBe(false);
  expect(await matchesWorkspaceDirectory(prefix, `${prefix} (deleted)`, inode, same)).toBe(true);
  const literal = path.join(prefix, "literal (deleted)");
  expect(
    await matchesWorkspaceDirectory(prefix, literal, inode, (name) =>
      name === literal ? same() : other(),
    ),
  ).toBe(true);
});

it("does not treat a deleted cwd inside the workspace as outside during cleanup", async () => {
  const work = path.resolve("workspace");
  const identity = { dev: 3n, ino: 19n };
  const disappeared = async () => {
    throw Object.assign(new Error("Directory is gone"), { code: "ENOENT" });
  };
  expect(
    await matchesWorkspaceDirectory(
      work,
      path.join(work, "gone (deleted)"),
      identity,
      disappeared,
      true,
    ),
  ).toBe(true);
  expect(
    await matchesWorkspaceDirectory(work, `${work} (deleted)`, identity, disappeared, true),
  ).toBe(true);
  expect(
    await matchesWorkspaceDirectory(
      work,
      `${work} (deleted)`,
      identity,
      async () => identity,
      true,
    ),
  ).toBe(false);
  expect(
    await matchesWorkspaceDirectory(work, `${work}-other (deleted)`, identity, disappeared, true),
  ).toBe(false);
});

function processSample(pid: number, start: string, pgrp = 400): LinuxProcess {
  return { pid, start, pgrp, ppid: 300, state: "S" };
}

it("retains confirmed live identities without rediscovery and drops recycled or exited IDs", () => {
  const first = processSample(401, "32");
  const second = processSample(402, "32");
  const gone = { ...processSample(403, "50"), state: "Z" };
  const confirmed = new Map([
    [first.pid, first.start],
    [second.pid, "11"],
    [gone.pid, gone.start],
  ]);
  const table = new Map([
    [first.pid, first],
    [second.pid, second],
    [gone.pid, gone],
  ]);
  expect(retainProcessIdentities(confirmed, new Map(), (pid) => table.get(pid))).toEqual([first]);
  expect([...confirmed]).toEqual([[first.pid, first.start]]);
});

it("uses PID delivery only when no successful group send covered the identity", () => {
  const first = processSample(401, "32");
  const second = processSample(402, "33", 402);
  const reused = processSample(403, "44");
  const table = new Map([
    [first.pid, first],
    [second.pid, second],
    [reused.pid, { ...reused, start: "55" }],
  ]);
  const delivery: number[] = [];
  expect(
    sendLinuxSelection(
      [first, second, reused],
      new Set([400]),
      (pid) => table.get(pid),
      (target) => {
        delivery.push(target);
        return true;
      },
    ),
  ).toEqual([first.pid, second.pid]);
  expect(delivery).toEqual([-400, 402]);
  delivery.length = 0;
  sendLinuxSelection(
    [first],
    new Set([400]),
    (pid) => table.get(pid),
    (target) => {
      delivery.push(target);
      return target > 0;
    },
  );
  expect(delivery).toEqual([-400, 401]);
});

it("delivers to a PID whose current group is not covered by the group signal", () => {
  const first = processSample(401, "32");
  const moved = processSample(402, "33");
  const table = new Map([
    [first.pid, first],
    [moved.pid, { ...moved, pgrp: 402 }],
  ]);
  const delivered: number[] = [];
  expect(
    sendLinuxSelection(
      [first, moved],
      new Set([400]),
      (pid) => table.get(pid),
      (target) => {
        delivered.push(target);
        return true;
      },
    ),
  ).toEqual([first.pid, moved.pid]);
  expect(delivered).toEqual([-400, moved.pid]);
});

it("uses identity-checked PIDs only when the original group leader is unverifiable", () => {
  const leader = processSample(400, "12");
  const member = processSample(401, "32");
  const reused = processSample(402, "33");
  const table = new Map([
    [member.pid, member],
    [reused.pid, { ...reused, start: "44" }],
  ]);
  expect(hasVerifiedGroupLeader(undefined, leader)).toBe(false);
  expect(hasVerifiedGroupLeader(undefined, undefined)).toBe(false);
  expect(hasVerifiedGroupLeader("11", leader)).toBe(false);
  expect(hasVerifiedGroupLeader(leader.start, leader)).toBe(true);
  const groups = new Set(hasVerifiedGroupLeader(undefined, leader) ? [400] : []);
  const delivered: number[] = [];
  expect(
    sendLinuxSelection(
      [member, reused],
      groups,
      (pid) => table.get(pid),
      (target) => {
        delivered.push(target);
        return true;
      },
    ),
  ).toEqual([member.pid]);
  expect(delivered).toEqual([member.pid]);
});

it("invalidates earlier command admissions when session cleanup begins", async () => {
  const { work } = await temp();
  const tracker = new ProcessTracker();
  const sessionId = "ses_admission";
  const original = tracker.commandAdmission(sessionId);
  const cleanup = tracker.stopAll(sessionId, work, { graceMs: 0 });
  expect(original).toThrow("The session is stopping its commands.");
  expect(() => tracker.commandAdmission(sessionId)).toThrow(
    "The session is stopping its commands.",
  );
  await cleanup;
  expect(original).toThrow("The session is stopping its commands.");
  expect(tracker.commandAdmission(sessionId)).not.toThrow();
});

it("retains an ownerless failed stop only for that worktree", async () => {
  if (process.platform !== "linux") return;
  const { work: first } = await temp();
  const { work: second } = await temp();
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
    cwd: first,
    env: {},
    stdio: "ignore",
  });
  const finished = once(child, "close");
  void finished.catch(() => {});
  const deliveries: number[] = [];
  const tracker = new ProcessTracker(undefined, {
    readIdentity: currentStat,
    signal: (pid) => {
      deliveries.push(pid);
      if (pid !== child.pid) throw new Error("Refusing to signal a process outside the fixture");
      throw new Error("Fixture first stop failed");
    },
  });
  const session = "ses_Unbound";
  try {
    await once(child, "spawn");
    const check = tracker.commandAdmission(session, first);
    await expect(tracker.stopAll(session, first, { graceMs: 0 })).rejects.toThrow(
      "Fixture first stop failed",
    );
    expect(deliveries).toEqual([child.pid]);
    await expect(tracker.stopAll(session, second, { graceMs: 0 })).resolves.toEqual({ stopped: 0 });
    expect(deliveries).toEqual([child.pid]);
    expect(check).toThrow("The session is stopping its commands.");
    expect(() => tracker.commandAdmission(session, first)).toThrow(
      "The session is stopping its commands.",
    );
  } finally {
    child.kill();
    await finished;
  }
  await expect(tracker.stopAll(session, first, { graceMs: 0 })).resolves.toEqual({ stopped: 0 });
  expect(() => tracker.commandAdmission(session, first)).not.toThrow();
});

it("rejects unsupported workspace cleanup without changing admission", async () => {
  const { work } = await temp();
  const tracker = new ProcessTracker();
  const before = tracker.commandAdmission("ses_Admitted", work);
  const platform = Object.getOwnPropertyDescriptor(process, "platform");
  if (!platform) throw new Error("Expected the Node platform property.");
  Object.defineProperty(process, "platform", { ...platform, value: "darwin" });
  try {
    await expect(tracker.stopWorkspace(work)).rejects.toMatchObject({
      error: { code: "upstream", message: expect.stringContaining("operating system") },
    });
    expect(before).not.toThrow();
    expect(() => tracker.commandAdmission("ses_New", work)).not.toThrow();
  } finally {
    Object.defineProperty(process, "platform", platform);
  }
});

function syntheticProcess(pid: number, start: string, ppid = 0, pgrp = pid): LinuxProcess {
  return { pid, start, ppid, pgrp, state: "S" };
}

const outside = { directory: process.cwd(), identity: { dev: 1n, ino: 1n } };
const unreadable = () =>
  Object.assign(new Error("Fixture observation denied."), { code: "EACCES" });
const runnerUid = () => process.geteuid?.() ?? 1000;

it("does not trace an intermediate PID after its identity changes", async () => {
  if (process.platform !== "linux") return;
  const { work } = await temp();
  const root = syntheticProcess(2_200_001, "11");
  const intermediate = syntheticProcess(2_200_002, "12", root.pid);
  const replacement = { ...intermediate, start: "13" };
  const child = syntheticProcess(2_200_003, "14", intermediate.pid);
  const live = new Map([
    [root.pid, root],
    [replacement.pid, replacement],
    [child.pid, child],
  ]);
  const identity = (pid: number) => live.get(pid);
  const readEnvironment = vi.fn(async () => "");
  const signal = vi.fn((pid: number) => live.delete(pid));
  const tracker = new ProcessTracker(
    {
      table: async () => {
        const table = new Map(live);
        if (live.has(root.pid)) table.set(intermediate.pid, intermediate);
        return table;
      },
      readEnvironment,
      readCwd: async (pid) => {
        if (pid !== root.pid) throw unreadable();
        return outside;
      },
      readUid: async () => runnerUid() + 1,
      readIdentity: async (pid) => identity(pid),
    },
    { readIdentity: identity, signal },
  );
  tracker.bindWorkspace("ses_Tracked", work);
  tracker.track("ses_Tracked", root.pid);
  await expect(tracker.stopWorkspace(work)).resolves.toEqual({ skippedOutsideWorkspace: 0 });
  expect(readEnvironment.mock.calls).toEqual([[root.pid]]);
  expect(signal.mock.calls).toEqual([[root.pid, "SIGTERM"]]);
  expect(live.get(child.pid)).toEqual(child);
});

it.each(["identity changed", "marker established"] as const)(
  "retains an unresolved cwd candidate until %s",
  async (resolution) => {
    if (process.platform !== "linux") return;
    const { work } = await temp();
    const initial = syntheticProcess(2_200_011, "11");
    let live: LinuxProcess | undefined = initial;
    let cwd = { directory: work, identity: undefined as undefined | typeof outside.identity };
    let marker = "";
    const identity = () => live;
    const readEnvironment = vi.fn(async () => marker);
    const signal = vi.fn(() => {
      live = undefined;
      return true;
    });
    const tracker = new ProcessTracker(
      {
        table: async () => (live ? new Map([[live.pid, live]]) : new Map()),
        readEnvironment,
        readCwd: async () => cwd,
        readUid: async () => runnerUid(),
        readIdentity: async () => identity(),
      },
      { readIdentity: identity, signal },
    );
    await expect(tracker.stopWorkspace(work)).rejects.toMatchObject({
      error: { code: "upstream", message: expect.stringMatching(/verif/) },
    });
    expect(readEnvironment).not.toHaveBeenCalled();
    expect(signal).not.toHaveBeenCalled();

    // An outside-looking pathname without a verified identity is still inconclusive.
    cwd = { directory: outside.directory, identity: undefined };
    await expect(tracker.stopWorkspace(work)).rejects.toMatchObject({
      error: { code: "upstream", message: expect.stringMatching(/verif/) },
    });
    expect(readEnvironment).not.toHaveBeenCalled();
    expect(signal).not.toHaveBeenCalled();
    readEnvironment.mockClear();
    if (resolution === "identity changed") {
      live = { ...initial, start: "12" };
      cwd = outside;
    } else {
      cwd = { directory: work, identity: await stat(work, { bigint: true }) };
      marker = `COW_WORKSPACE=${work}\0`;
    }
    await expect(tracker.stopWorkspace(work)).resolves.toEqual({ skippedOutsideWorkspace: 0 });
    if (resolution === "identity changed") {
      expect(signal).not.toHaveBeenCalled();
      expect(readEnvironment).not.toHaveBeenCalled();
    } else {
      expect(signal).toHaveBeenCalledExactlyOnceWith(initial.pid, "SIGTERM");
    }
  },
);

it("retains recorded group members after the leader exits without opening unrelated environments", async () => {
  if (process.platform !== "linux") return;
  const { work } = await temp();
  const leader = syntheticProcess(2_200_021, "11");
  const member = syntheticProcess(2_200_022, "12", 0, leader.pid);
  const unrelated = syntheticProcess(2_200_023, "13");
  const live = new Map([
    [leader.pid, leader],
    [member.pid, member],
    [unrelated.pid, unrelated],
  ]);
  let marker = "";
  const identity = (pid: number) => live.get(pid);
  const readEnvironment = vi.fn(async (pid: number) => {
    if (pid !== member.pid) throw new Error("Unrelated environment must not be opened.");
    return marker;
  });
  const signal = vi.fn((pid: number) => live.delete(pid));
  const tracker = new ProcessTracker(
    {
      table: async () => new Map(live),
      readEnvironment,
      readCwd: async () => outside,
      readUid: async () => runnerUid(),
      readIdentity: async (pid) => identity(pid),
    },
    { readIdentity: identity, signal },
  );
  tracker.bindWorkspace("ses_Group", work);
  tracker.track("ses_Group", leader.pid);
  live.delete(leader.pid);
  await expect(tracker.stopWorkspace(work)).rejects.toMatchObject({
    error: { code: "upstream", message: expect.stringMatching(/verif/) },
  });
  expect(readEnvironment.mock.calls).toEqual([[member.pid]]);
  expect(signal).not.toHaveBeenCalled();

  marker = `COW_LABEL=fixture\0COW_WORKSPACE=${work}\0`;
  await expect(tracker.stopWorkspace(work)).resolves.toEqual({ skippedOutsideWorkspace: 0 });
  expect(readEnvironment.mock.calls).toEqual([[member.pid], [member.pid]]);
  expect(signal).toHaveBeenCalledExactlyOnceWith(member.pid, "SIGTERM");
  expect(live.get(unrelated.pid)).toEqual(unrelated);
});

it("does not open the environment of an outside descendant lacking group or marker evidence", async () => {
  if (process.platform !== "linux") return;
  const { work } = await temp();
  const root = syntheticProcess(2_200_051, "11");
  const detached = syntheticProcess(2_200_052, "12", root.pid);
  const live = new Map([
    [root.pid, root],
    [detached.pid, detached],
  ]);
  const identity = (pid: number) => live.get(pid);
  const readEnvironment = vi.fn(async () => "");
  const signal = vi.fn((pid: number) => live.delete(pid));
  const tracker = new ProcessTracker(
    {
      table: async () => new Map(live),
      readEnvironment,
      readCwd: async () => outside,
      readUid: async () => runnerUid(),
      readIdentity: async (pid) => identity(pid),
    },
    { readIdentity: identity, signal },
  );
  tracker.bindWorkspace("ses_Parent", work);
  tracker.track("ses_Parent", root.pid);
  await expect(tracker.stopWorkspace(work)).resolves.toEqual({ skippedOutsideWorkspace: 1 });
  expect(readEnvironment.mock.calls).toEqual([[root.pid]]);
  expect(signal).toHaveBeenCalledExactlyOnceWith(root.pid, "SIGTERM");
  expect(live.get(detached.pid)).toEqual(detached);
});

it("retries cwd observations when either the path or its inode changes", async () => {
  const left = { dev: 1n, ino: 2n };
  const right = { dev: 1n, ino: 3n };
  const paths = [
    "/work/a",
    "/work/b",
    "/work/b",
    "/work/b",
    "/work/b",
    "/work/b",
    "/work/b",
    "/work/b",
    "/work/b",
  ];
  const identities = [right, left, right, right, right];
  const readDirectory = vi.fn(async () => {
    const observed = paths.shift();
    if (!observed) throw new Error("Unexpected read.");
    return observed;
  });
  const readIdentity = vi.fn(async () => identities.shift());
  await expect(readStableCwd(readDirectory, readIdentity, async () => right)).resolves.toEqual({
    directory: "/work/b",
    identity: right,
  });
  expect(readDirectory).toHaveBeenCalledTimes(9);
  expect(readIdentity).toHaveBeenCalledTimes(5);
});

it("does not count a mixed cwd sample as occupancy of a workspace", async () => {
  const literal = { dev: 1n, ino: 2n };
  const unrelated = { dev: 1n, ino: 3n };
  const lookup = vi.fn(async (_candidate: string) => literal);
  await expect(
    readStableCwd(
      async () => "/workspace (deleted)",
      async () => unrelated,
      lookup,
    ),
  ).rejects.toThrow(/observations did not agree/);
  expect(lookup.mock.calls).toEqual(
    Array.from({ length: 3 }, () => [["/workspace (deleted)"], ["/workspace"]]).flat(),
  );
});

it("uses the component boundary and skips all stat lookups for stable outside cwd paths", async () => {
  const identity = { dev: 1n, ino: 2n };
  const statProcCwd = vi.fn(async () => identity);
  const lookup = vi.fn(async () => identity);
  for (const directory of ["/workspace-other", "/workspace-out/sub (deleted)"]) {
    await expect(
      readStableCwd(async () => directory, statProcCwd, lookup, "/workspace"),
    ).resolves.toMatchObject({ directory, outsideByPath: true });
  }
  expect(statProcCwd).not.toHaveBeenCalled();
  expect(lookup).not.toHaveBeenCalled();
  await expect(
    readStableCwd(async () => "/workspace (deleted)", statProcCwd, lookup, "/workspace"),
  ).resolves.toMatchObject({ identity });
  expect(statProcCwd).toHaveBeenCalledTimes(2);
  expect(lookup).toHaveBeenCalledOnce();
});

it("clears a formerly unstable untracked cwd when a fresh observation proves it outside", async () => {
  if (process.platform !== "linux") return;
  const { work } = await temp();
  const untracked = syntheticProcess(2_200_094, "25");
  const identity = (pid: number) => (pid === untracked.pid ? untracked : undefined);
  const procDirectory = { dev: 1n, ino: 2n };
  const readEnvironment = vi.fn(async () => "");
  const signal = vi.fn(() => true);
  let outsideNow = false;
  const tracker = new ProcessTracker(
    {
      table: async () => new Map([[untracked.pid, untracked]]),
      readEnvironment,
      readCwd: async (_pid, boundary) =>
        readStableCwd(
          async () => (outsideNow ? "/outside/stable" : path.join(work, "suspected")),
          async () => procDirectory,
          async () => ({ dev: 1n, ino: 3n }),
          boundary,
        ),
      readUid: async () => runnerUid(),
      readIdentity: async (pid) => identity(pid),
    },
    { readIdentity: identity, signal },
  );
  await expect(tracker.stopWorkspace(work)).rejects.toMatchObject({
    error: { code: "upstream", message: expect.stringContaining("path and identity disagree") },
  });
  outsideNow = true;
  await expect(tracker.stopWorkspace(work)).resolves.toEqual({ skippedOutsideWorkspace: 0 });
  expect(readEnvironment).not.toHaveBeenCalled();
  expect(signal).not.toHaveBeenCalled();
});

it("keeps session admission closed when its possible member has an inconclusive cwd", async () => {
  if (process.platform !== "linux") return;
  const { work } = await temp();
  const member = syntheticProcess(2_200_095, "26");
  let live: LinuxProcess | undefined = member;
  const identity = (pid: number) => (pid === member.pid ? live : undefined);
  const signal = vi.fn(() => true);
  let sampleReads = 0;
  const tracker = new ProcessTracker(
    {
      table: async () => new Map([[member.pid, member]]),
      readEnvironment: async () => "",
      readCwd: async (_pid, boundary) =>
        readStableCwd(
          async () => {
            sampleReads += 1;
            if (sampleReads !== 1) throw unreadable();
            return path.join(work, "possible");
          },
          async () => ({ dev: 1n, ino: 2n }),
          async () => ({ dev: 1n, ino: 3n }),
          boundary,
        ),
      readUid: async () => runnerUid(),
      readIdentity: async (pid) => identity(pid),
    },
    { readIdentity: identity, signal },
  );
  const session = "ses_UncertainCwd";
  const check = tracker.commandAdmission(session, work);
  await expect(tracker.stopAll(session, work, { graceMs: 0 })).rejects.toMatchObject({
    error: { code: "upstream", message: expect.stringMatching(/could not be verified/) },
  });
  expect(check).toThrow("The session is stopping its commands.");
  expect(() => tracker.commandAdmission(session, work)).toThrow(
    "The session is stopping its commands.",
  );
  expect(sampleReads).toBeGreaterThan(0);

  // The next teardown cannot even read the first cwd observation. Retained
  // suspicion must prevent read failure from appearing to be a successful stop.
  await expect(tracker.stopAll(session, work, { graceMs: 0 })).rejects.toMatchObject({
    error: { code: "upstream", message: expect.stringMatching(/could not be verified/) },
  });
  expect(() => tracker.commandAdmission(session, work)).toThrow(
    "The session is stopping its commands.",
  );

  // The same PID is now a different identity; no signal or attribution is safe.
  live = { ...member, start: "27" };
  sampleReads = 0;
  await expect(tracker.stopAll(session, work, { graceMs: 0 })).resolves.toEqual({ stopped: 0 });
  expect(() => tracker.commandAdmission(session, work)).not.toThrow();
  expect(signal).not.toHaveBeenCalled();
});

it("does not claim a session process from a recycled group number alone", async () => {
  if (process.platform !== "linux") return;
  const { work } = await temp();
  const original = syntheticProcess(2_200_095, "25");
  const replacement = { ...original, start: "29" };
  const outsideMember = syntheticProcess(2_200_096, "30", replacement.pid, replacement.pid);
  let live = new Map([[original.pid, original]]);
  const identity = (pid: number) => live.get(pid);
  const signal = vi.fn(() => true);
  const readCwd = vi.fn(async () => outside);
  const tracker = new ProcessTracker(
    {
      table: async () => new Map(live),
      readEnvironment: async () => "",
      readCwd,
      readUid: async () => runnerUid(),
      readIdentity: async (pid) => identity(pid),
    },
    { readIdentity: identity, signal },
  );
  const session = "ses_ReusedGroup";
  tracker.bindWorkspace(session, work);
  tracker.track(session, original.pid);
  live = new Map([
    [replacement.pid, replacement],
    [outsideMember.pid, outsideMember],
  ]);
  await expect(tracker.stopAll(session, work, { graceMs: 0 })).resolves.toEqual({ stopped: 0 });
  expect(readCwd).toHaveBeenCalledWith(outsideMember.pid, await realpath(work));
  expect(signal).not.toHaveBeenCalled();
});

it("takes a confirmed session identity through escalation without rereading its cwd", async () => {
  if (process.platform !== "linux") return;
  const { work } = await temp();
  const member = syntheticProcess(2_200_097, "31");
  let phase: "working" | "moved" | "exited" = "working";
  const identity = (pid: number) => (pid === member.pid && phase !== "exited" ? member : undefined);
  const readCwd = vi.fn(async () =>
    phase === "working"
      ? { directory: work, identity: await stat(work, { bigint: true }) }
      : outside,
  );
  const signal = vi.fn((_pid: number, value: NodeJS.Signals) => {
    phase = value === "SIGTERM" ? "moved" : "exited";
    return true;
  });
  const tracker = new ProcessTracker(
    {
      table: async () => (phase === "exited" ? new Map() : new Map([[member.pid, member]])),
      readEnvironment: async () => "",
      readCwd,
      readUid: async () => runnerUid(),
      readIdentity: async (pid) => {
        if (phase === "exited") throw Object.assign(new Error("Exited."), { code: "ESRCH" });
        return identity(pid);
      },
    },
    { readIdentity: identity, signal },
  );
  await expect(tracker.stopAll("ses_ConfirmedMover", work, { graceMs: 0 })).resolves.toEqual({
    stopped: 1,
  });
  expect(readCwd).toHaveBeenCalledOnce();
  expect(signal.mock.calls).toEqual([
    [member.pid, "SIGTERM"],
    [member.pid, "SIGKILL"],
  ]);
});

it("ignores an unrelated live process with exclusively outside unstable observations", async () => {
  if (process.platform !== "linux") return;
  const { work } = await temp();
  const unrelated = syntheticProcess(2_200_076, "16");
  const identity = (pid: number) => (pid === unrelated.pid ? unrelated : undefined);
  const readEnvironment = vi.fn(async () => "");
  const signal = vi.fn(() => true);
  let reads = 0;
  const tracker = new ProcessTracker(
    {
      table: async () => new Map([[unrelated.pid, unrelated]]),
      readEnvironment,
      readCwd: async () =>
        readStableCwd(
          async () => (++reads % 2 ? "/outside/a" : "/outside/b"),
          async () => ({ dev: -1n, ino: 3n }),
        ),
      readUid: async () => runnerUid(),
      readIdentity: async (pid) => identity(pid),
    },
    { readIdentity: identity, signal },
  );
  await expect(tracker.stopWorkspace(work)).resolves.toEqual({ skippedOutsideWorkspace: 0 });
  expect(reads).toBeGreaterThanOrEqual(6);
  expect(readEnvironment).not.toHaveBeenCalled();
  expect(signal).not.toHaveBeenCalled();
});

it("refuses workspace removal before environment reads or signals when cwd never stabilizes", async () => {
  if (process.platform !== "linux") return;
  const { work } = await temp();
  const member = syntheticProcess(2_200_075, "15");
  const identity = (pid: number) => (pid === member.pid ? member : undefined);
  const readEnvironment = vi.fn(async () => "");
  const readUid = vi.fn(async () => runnerUid());
  const signal = vi.fn(() => true);
  let pathReads = 0;
  const tracker = new ProcessTracker(
    {
      table: async () => new Map([[member.pid, member]]),
      readEnvironment,
      readCwd: async () =>
        readStableCwd(
          async () => (++pathReads % 2 ? path.join(work, "a") : path.join(work, "b")),
          async () => ({ dev: 1n, ino: 2n }),
        ),
      readUid,
      readIdentity: async (pid) => identity(pid),
    },
    { readIdentity: identity, signal },
  );
  await expect(tracker.stopWorkspace(work)).rejects.toMatchObject({
    error: { code: "upstream", message: expect.stringMatching(/verif/) },
  });
  expect(pathReads).toBe(6);
  expect(readUid).not.toHaveBeenCalled();
  expect(readEnvironment).not.toHaveBeenCalled();
  expect(signal).not.toHaveBeenCalled();
});

it("explains why workspace command admission stays closed after a failed post-signal rescan", async () => {
  if (process.platform !== "linux") return;
  const { work } = await temp();
  const member = syntheticProcess(2_200_077, "17");
  const identity = (pid: number) => (pid === member.pid ? member : undefined);
  let signaled = false;
  const tracker = new ProcessTracker(
    {
      table: async () => {
        if (signaled) throw new Error("Synthetic rescan failure.");
        return new Map([[member.pid, member]]);
      },
      readEnvironment: async () => "",
      readCwd: async () => ({ directory: work, identity: await stat(work, { bigint: true }) }),
      readUid: async () => runnerUid(),
      readIdentity: async (pid) => identity(pid),
    },
    {
      readIdentity: identity,
      signal: () => {
        signaled = true;
        return true;
      },
    },
  );
  await expect(tracker.stopWorkspace(work)).rejects.toMatchObject({
    error: { code: "upstream", message: expect.stringContaining("commands remain blocked") },
  });
  expect(signaled).toBe(true);
  expect(() => tracker.requireWorkspaceAdmission(work)).toThrow("stopping its commands");
});

it("retains a verified marker identity after its cwd moves outside", async () => {
  if (process.platform !== "linux") return;
  const { work } = await temp();
  const marked = syntheticProcess(2_200_031, "11");
  const blocked = syntheticProcess(2_200_032, "12");
  const live = new Map([
    [marked.pid, marked],
    [blocked.pid, blocked],
  ]);
  let outsideCwd = false;
  const identity = (pid: number) => live.get(pid);
  const readEnvironment = vi.fn(async (pid: number) => {
    if (pid === blocked.pid) throw unreadable();
    return `COW_WORKSPACE=${work}\0`;
  });
  const signal = vi.fn((pid: number) => live.delete(pid));
  const tracker = new ProcessTracker(
    {
      table: async () => new Map(live),
      readEnvironment,
      readCwd: async () => {
        if (!outsideCwd) throw unreadable();
        return outside;
      },
      readUid: async () => runnerUid(),
      readIdentity: async (pid) => identity(pid),
    },
    { readIdentity: identity, signal },
  );
  await expect(tracker.stopWorkspace(work)).rejects.toMatchObject({
    error: { code: "upstream", message: expect.stringMatching(/verif/) },
  });
  expect(signal).not.toHaveBeenCalled();
  outsideCwd = true;
  live.delete(blocked.pid);
  await expect(tracker.stopWorkspace(work)).resolves.toEqual({ skippedOutsideWorkspace: 0 });
  expect(signal).toHaveBeenCalledExactlyOnceWith(marked.pid, "SIGTERM");
});

it("continues stopping a verified unmarked identity after it moves cwd on SIGTERM", async () => {
  if (process.platform !== "linux") return;
  const { work } = await temp();
  const processInWorkspace = syntheticProcess(2_200_061, "11");
  const unrelated = syntheticProcess(2_200_062, "12");
  const live = new Map([
    [processInWorkspace.pid, processInWorkspace],
    [unrelated.pid, unrelated],
  ]);
  const identity = (pid: number) => live.get(pid);
  const originalDirectory = { directory: work, identity: await stat(work, { bigint: true }) };
  let moved = false;
  let time = 0;
  const readEnvironment = vi.fn(async (pid: number) => {
    if (pid !== processInWorkspace.pid || moved) throw unreadable();
    return "";
  });
  const signal = vi.fn((pid: number, value: NodeJS.Signals) => {
    if (pid !== processInWorkspace.pid) throw new Error("Unexpected fixture signal.");
    if (value === "SIGTERM") {
      moved = true;
      return true;
    }
    return live.delete(pid);
  });
  const tracker = new ProcessTracker(
    {
      table: async () => {
        if (moved) time = 5001;
        return new Map(live);
      },
      readEnvironment,
      readCwd: async (pid) =>
        pid === processInWorkspace.pid && !moved ? originalDirectory : outside,
      readUid: async () => runnerUid(),
      readIdentity: async (pid) => identity(pid),
    },
    { readIdentity: identity, signal },
  );
  const clock = vi.spyOn(Date, "now").mockImplementation(() => time);
  try {
    await expect(tracker.stopWorkspace(work)).resolves.toEqual({ skippedOutsideWorkspace: 0 });
  } finally {
    clock.mockRestore();
  }
  expect(readEnvironment.mock.calls).toEqual([[processInWorkspace.pid]]);
  expect(signal.mock.calls).toEqual([
    [processInWorkspace.pid, "SIGTERM"],
    [processInWorkspace.pid, "SIGKILL"],
  ]);
  expect(live.get(unrelated.pid)).toEqual(unrelated);
});

it("ignores a foreign group's literal deleted-looking sibling after checking its inode", async () => {
  if (process.platform !== "linux") return;
  const { work } = await temp();
  const { work: foreignWork } = await temp();
  const sibling = `${work} (deleted)`;
  await mkdir(sibling);
  const leader = syntheticProcess(2_200_071, "13");
  const neighbor = syntheticProcess(2_200_072, "14", leader.pid, leader.pid);
  const live = new Map([
    [leader.pid, leader],
    [neighbor.pid, neighbor],
  ]);
  const identity = (pid: number) => live.get(pid);
  const readEnvironment = vi.fn(async () => {
    throw unreadable();
  });
  const signal = vi.fn(() => {
    throw new Error("A foreign process must not receive a signal.");
  });
  const tracker = new ProcessTracker(
    {
      table: async () => new Map(live),
      readEnvironment,
      readCwd: async (pid) =>
        pid === neighbor.pid
          ? readStableCwd(
              async () => sibling,
              async () => stat(sibling, { bigint: true }),
            )
          : outside,
      readUid: async () => runnerUid(),
      readIdentity: async (pid) => identity(pid),
    },
    { readIdentity: identity, signal },
  );
  tracker.bindWorkspace("ses_ForeignSibling", foreignWork);
  tracker.track("ses_ForeignSibling", leader.pid);
  await expect(tracker.stopWorkspace(work)).resolves.toEqual({ skippedOutsideWorkspace: 0 });
  expect(readEnvironment).not.toHaveBeenCalled();
  expect(signal).not.toHaveBeenCalled();
});

it("accepts a stably unlinked workspace subdirectory through cwd sampling", async () => {
  if (process.platform !== "linux") return;
  const { work } = await temp();
  const deleted = syntheticProcess(2_200_091, "15");
  const procDirectory = { dev: 1n, ino: 2n, nlink: 0n };
  const readDirectory = async () => path.join(work, "sub (deleted)");
  const missing = async () => {
    throw Object.assign(new Error("No path resolves to the deleted directory."), {
      code: "ENOENT",
    });
  };
  let present = true;
  const identity = (pid: number) => (present && pid === deleted.pid ? deleted : undefined);
  const signal = vi.fn(() => {
    present = false;
    return true;
  });
  const tracker = new ProcessTracker(
    {
      table: async () => (present ? new Map([[deleted.pid, deleted]]) : new Map()),
      readEnvironment: async () => `COW_WORKSPACE=${work}\0`,
      readCwd: async () => readStableCwd(readDirectory, async () => procDirectory, missing),
      readUid: async () => runnerUid(),
      readIdentity: async (pid) => identity(pid),
    },
    { readIdentity: identity, signal },
  );
  await expect(tracker.stopWorkspace(work)).resolves.toEqual({ skippedOutsideWorkspace: 0 });
  expect(signal).toHaveBeenCalledExactlyOnceWith(deleted.pid, "SIGTERM");
});

it("resamples a previously unresolved foreign member before retrying workspace removal", async () => {
  if (process.platform !== "linux") return;
  const { work } = await temp();
  const { work: foreignWork } = await temp();
  const leader = syntheticProcess(2_200_092, "20");
  const neighbor = syntheticProcess(2_200_093, "21", leader.pid, leader.pid);
  const live = new Map([
    [leader.pid, leader],
    [neighbor.pid, neighbor],
  ]);
  const identity = (pid: number) => live.get(pid);
  const readEnvironment = vi.fn(async () => "");
  const signal = vi.fn(() => true);
  let stable = false;
  let reads = 0;
  const tracker = new ProcessTracker(
    {
      table: async () => new Map(live),
      readEnvironment,
      readCwd: async (pid) => {
        if (pid !== neighbor.pid) return outside;
        reads += 1;
        const procDirectory = { dev: 1n, ino: 2n, nlink: 2n };
        return readStableCwd(
          async () => (stable ? foreignWork : path.join(work, "suspected")),
          async () => procDirectory,
          async () => (stable ? procDirectory : { dev: 1n, ino: 3n }),
        );
      },
      readUid: async () => runnerUid(),
      readIdentity: async (pid) => identity(pid),
    },
    { readIdentity: identity, signal },
  );
  tracker.bindWorkspace("ses_ForeignRetry", foreignWork);
  tracker.track("ses_ForeignRetry", leader.pid);
  await expect(tracker.stopWorkspace(work)).rejects.toMatchObject({
    error: { code: "upstream", message: expect.stringContaining("path and identity disagree") },
  });
  await expect(tracker.stopWorkspace(work)).rejects.toMatchObject({
    error: { code: "upstream", message: expect.stringContaining("path and identity disagree") },
  });
  expect(reads).toBe(2);
  stable = true;
  await expect(tracker.stopWorkspace(work)).resolves.toEqual({ skippedOutsideWorkspace: 0 });
  expect(reads).toBeGreaterThan(2);
  expect(readEnvironment).not.toHaveBeenCalled();
  expect(signal).not.toHaveBeenCalled();
});

it("finds a deleted physical cwd when the nearest existing workspace ancestor is linked", async () => {
  if (process.platform !== "linux") return;
  const { root, work } = await temp();
  const alias = path.join(root, "work-alias");
  await symlink(work, alias, "dir");
  const tail = path.join("missing", "issue", "work");
  const requested = path.join(alias, tail);
  const physical = path.join(await realpath(work), tail);
  const gone = syntheticProcess(2_200_081, "15");
  let present = true;
  const identity = () => (present ? gone : undefined);
  const readEnvironment = vi.fn(async () => `COW_WORKSPACE=${requested}\0`);
  const signal = vi.fn(() => {
    present = false;
    return true;
  });
  const tracker = new ProcessTracker(
    {
      table: async () => (present ? new Map([[gone.pid, gone]]) : new Map()),
      readEnvironment,
      readCwd: async () => ({ directory: `${physical} (deleted)`, identity: outside.identity }),
      readUid: async () => runnerUid(),
      readIdentity: async () => identity(),
    },
    { readIdentity: identity, signal },
  );
  await expect(tracker.stopWorkspace(requested)).resolves.toEqual({ skippedOutsideWorkspace: 0 });
  expect(readEnvironment).toHaveBeenCalledExactlyOnceWith(gone.pid);
  expect(signal).toHaveBeenCalledExactlyOnceWith(gone.pid, "SIGTERM");
});

it.each(["observed", "before signal"] as const)(
  "blocks cleanup when a target candidate belongs to a foreign group (%s)",
  async (when) => {
    if (process.platform !== "linux") return;
    const { work } = await temp();
    const { work: other } = await temp();
    const leader = syntheticProcess(2_200_041, "11");
    const candidate = syntheticProcess(
      2_200_042,
      "12",
      0,
      when === "observed" ? leader.pid : 2_200_042,
    );
    const identity = (pid: number) => (pid === leader.pid ? leader : candidate);
    let beforeReads = 0;
    const readForSignal = (pid: number) => {
      if (pid === candidate.pid && when === "before signal" && ++beforeReads > 1)
        return { ...candidate, pgrp: leader.pid };
      return identity(pid);
    };
    const readEnvironment = vi.fn(async () => "");
    const signal = vi.fn(() => {
      throw new Error("A foreign process must not be signaled.");
    });
    const tracker = new ProcessTracker(
      {
        table: async () =>
          new Map([
            [leader.pid, leader],
            [candidate.pid, candidate],
          ]),
        readEnvironment,
        readCwd: async (pid) =>
          pid === candidate.pid
            ? { directory: work, identity: await stat(work, { bigint: true }) }
            : outside,
        readUid: async () => runnerUid(),
        readIdentity: async (pid) => identity(pid),
      },
      { readIdentity: readForSignal, signal },
    );
    tracker.bindWorkspace("ses_Foreign", other);
    tracker.track("ses_Foreign", leader.pid);
    await expect(tracker.stopWorkspace(work)).rejects.toMatchObject({
      error: {
        code: "upstream",
        message: expect.stringContaining("another workspace's process group"),
      },
    });
    expect(signal).not.toHaveBeenCalled();
    if (when === "observed") expect(readEnvironment).not.toHaveBeenCalled();
    else expect(readEnvironment).toHaveBeenCalledExactlyOnceWith(candidate.pid);
    expect(() => tracker.requireWorkspaceAdmission(work)).toThrow("stopping its commands");
  },
);

it("never uses a cwd match to override a different explicit session owner", async () => {
  const sameCwd = async () => true;
  expect(await matchesSessionOrCwd("ses_one", "ses_other", sameCwd)).toBe(false);
  expect(await matchesSessionOrCwd("ses_one", "ses_one", async () => false)).toBe(true);
  expect(await matchesSessionOrCwd("ses_one", undefined, sameCwd)).toBe(true);
});
