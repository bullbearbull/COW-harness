import { readFileSync } from "node:fs";
import { readdir, readFile, readlink, realpath } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { errorCode, RunnerError } from "./errors.js";
import { isInside } from "./paths.js";

interface LinuxProcess {
  pid: number;
  ppid: number;
  pgrp: number;
  state: string;
  start: string;
}

function fromStat(pid: number, line: string): LinuxProcess | undefined {
  // comm is parenthesised and may itself contain spaces and parentheses.
  const end = line.lastIndexOf(")");
  if (end === -1) return undefined;
  const fields = line.slice(end + 2).split(" ");
  const [state, ppid, pgrp] = fields;
  const start = fields[19];
  if (!state || !start || !ppid || !pgrp) return undefined;
  return { pid, ppid: Number(ppid), pgrp: Number(pgrp), state, start };
}

function currentStat(pid: number): LinuxProcess | undefined {
  try {
    return fromStat(pid, readFileSync(`/proc/${pid}/stat`, "utf8"));
  } catch {
    return undefined;
  }
}

async function processTable(): Promise<Map<number, LinuxProcess>> {
  const table = new Map<number, LinuxProcess>();
  for (const name of await readdir("/proc")) {
    if (!/^\d+$/u.test(name)) continue;
    const pid = Number(name);
    try {
      const item = fromStat(pid, await readFile(`/proc/${pid}/stat`, "utf8"));
      if (item) table.set(pid, item);
    } catch {
      // A process can exit or become inaccessible while walking /proc.
    }
  }
  return table;
}

function stillRunning(item: LinuxProcess) {
  return item.state !== "Z" && item.state !== "X";
}

function protectedPids(table: Map<number, LinuxProcess>) {
  const ids = new Set([1, process.pid]);
  let next = table.get(process.pid)?.ppid ?? process.ppid;
  while (next > 0 && !ids.has(next)) {
    ids.add(next);
    next = table.get(next)?.ppid ?? 0;
  }
  return ids;
}

function signal(target: number, value: NodeJS.Signals | 0): boolean {
  try {
    process.kill(target, value);
    return true;
  } catch (error) {
    const code = errorCode(error);
    if (code === "ESRCH") return false;
    if (value === 0 && code === "EPERM") return true;
    throw new RunnerError("upstream", "A process of the session could not be stopped.");
  }
}

async function hasSession(pid: number, sessionId: string) {
  try {
    const env = await readFile(`/proc/${pid}/environ`, "utf8");
    return env.split("\0").includes(`COW_SESSION=${sessionId}`);
  } catch {
    return false;
  }
}

async function cwdInside(pid: number, worktree: string | undefined) {
  if (!worktree) return false;
  try {
    const cwd = (await readlink(`/proc/${pid}/cwd`)).replace(/ \(deleted\)$/u, "");
    return path.isAbsolute(cwd) && isInside(worktree, cwd);
  } catch {
    return false;
  }
}

interface Selection {
  pids: number[];
  groups: number[];
  starts: Map<number, string>;
}

export class ProcessTracker {
  private readonly tracked = new Map<string, Map<number, string | undefined>>();

  track(sessionId: string, pgid: number): void {
    if (!sessionId || !Number.isSafeInteger(pgid) || pgid <= 1 || pgid === process.pid) {
      throw new RunnerError("invalid_input", "The session process group is invalid.");
    }
    const groups = this.tracked.get(sessionId) ?? new Map<number, string | undefined>();
    groups.set(pgid, process.platform === "linux" ? currentStat(pgid)?.start : undefined);
    this.tracked.set(sessionId, groups);
  }

  async signalTrackedGroup(sessionId: string, pgid: number, value: NodeJS.Signals | 0) {
    const original = this.tracked.get(sessionId);
    if (!original?.has(pgid)) return false;
    if (process.platform !== "linux") {
      return signal(process.platform === "win32" ? pgid : -pgid, value);
    }

    const table = await processTable();
    const start = original.get(pgid);
    const leader = table.get(pgid);
    if (leader && start !== undefined && leader.start !== start) return false;
    const protectedIds = protectedPids(table);
    if ([...protectedIds].some((pid) => table.get(pid)?.pgrp === pgid)) return false;
    const live = [...table.values()].some((item) => item.pgrp === pgid && stillRunning(item));
    return live && signal(-pgid, value);
  }

  private async find(sessionId: string, worktree: string): Promise<Selection> {
    const tracked = this.tracked.get(sessionId) ?? new Map<number, string | undefined>();
    if (process.platform !== "linux") {
      // Other platforms have no /proc fallback; only tracked groups are observable.
      const groups = [...tracked.keys()].filter((gid) =>
        signal(process.platform === "win32" ? gid : -gid, 0),
      );
      return { pids: groups, groups, starts: new Map() };
    }

    if (!path.isAbsolute(worktree) || path.parse(worktree).root === worktree) {
      throw new RunnerError("invalid_input", "An isolated workspace path is required.");
    }
    let resolved: string | undefined;
    try {
      resolved = await realpath(worktree);
      if (path.parse(resolved).root === resolved) {
        throw new RunnerError("forbidden", "A filesystem root is not a workspace.");
      }
    } catch (error) {
      if (errorCode(error) !== "ENOENT") throw error;
    }
    const table = await processTable();
    const protect = protectedPids(table);
    const forbiddenGroups = new Set(
      [...protect].map((pid) => table.get(pid)?.pgrp).filter((gid) => gid !== undefined),
    );
    const candidateGroups = new Set<number>();
    for (const [gid, original] of tracked) {
      const leader = table.get(gid);
      if (
        !forbiddenGroups.has(gid) &&
        (!leader || original === undefined || leader.start === original)
      ) {
        candidateGroups.add(gid);
      }
    }

    const pids: number[] = [];
    const groups = new Set<number>();
    const starts = new Map<number, string>();
    for (const item of table.values()) {
      if (protect.has(item.pid) || !stillRunning(item)) continue;
      if (candidateGroups.has(item.pgrp)) {
        groups.add(item.pgrp);
      } else if (
        !(await hasSession(item.pid, sessionId)) &&
        !(await cwdInside(item.pid, resolved))
      ) {
        continue;
      }
      // Do not select a different process that reused this PID during the scan.
      if (currentStat(item.pid)?.start !== item.start) continue;
      pids.push(item.pid);
      starts.set(item.pid, item.start);
    }
    return { pids: pids.sort((a, b) => a - b), groups: [...groups], starts };
  }

  async alive(sessionId: string, worktree: string): Promise<number[]> {
    return (await this.find(sessionId, worktree)).pids;
  }

  async stopAll(
    sessionId: string,
    worktree: string,
    options: { graceMs?: number } = {},
  ): Promise<{ stopped: number }> {
    const grace = options.graceMs ?? 5000;
    if (!Number.isSafeInteger(grace) || grace < 0) {
      throw new RunnerError("invalid_input", "The process grace period is invalid.");
    }
    const stopped = new Set<number>();
    const send = (selection: Selection, value: NodeJS.Signals) => {
      if (process.platform !== "win32") {
        for (const gid of selection.groups) signal(-gid, value);
      }
      for (const pid of selection.pids) {
        const original = selection.starts.get(pid);
        if (original !== undefined && currentStat(pid)?.start !== original) continue;
        if (process.platform === "win32" || original !== undefined) signal(pid, value);
        stopped.add(pid);
      }
    };

    let found = await this.find(sessionId, worktree);
    const termSent = new Set<number>();
    const deadline = Date.now() + grace;
    while (found.pids.length > 0) {
      if (found.pids.some((pid) => !termSent.has(pid))) {
        send(found, "SIGTERM");
        for (const pid of found.pids) termSent.add(pid);
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      await delay(Math.min(100, remaining));
      found = await this.find(sessionId, worktree);
    }
    if (found.pids.length > 0) {
      send(found, "SIGKILL");
      // Delivery is asynchronous; allow a brief scheduling window before checking.
      await delay(100);
      found = await this.find(sessionId, worktree);
      if (found.pids.length > 0) {
        throw new RunnerError("upstream", "Some processes of the session did not stop.");
      }
    }
    this.tracked.delete(sessionId);
    return { stopped: stopped.size };
  }
}
