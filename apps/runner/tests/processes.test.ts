import { spawn } from "node:child_process";
import { once } from "node:events";
import path from "node:path";
import { expect, it } from "vitest";
import { ProcessTracker, runCommand } from "../src/index.js";
import {
  currentStat,
  hasVerifiedGroupLeader,
  type LinuxProcess,
  matchesSessionOrCwd,
  matchesWorkspaceDirectory,
  readLinuxProcessTable,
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

it("never uses a cwd match to override a different explicit session owner", async () => {
  const sameCwd = async () => true;
  expect(await matchesSessionOrCwd("ses_one", "ses_other", sameCwd)).toBe(false);
  expect(await matchesSessionOrCwd("ses_one", "ses_one", async () => false)).toBe(true);
  expect(await matchesSessionOrCwd("ses_one", undefined, sameCwd)).toBe(true);
});
