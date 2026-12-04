import { readFileSync } from "node:fs";
import { lstat, readdir, readFile, readlink, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { errorCode, RunnerError } from "./errors.js";
import { isInside } from "./paths.js";

export interface LinuxProcess {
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

export function currentStat(pid: number): LinuxProcess | undefined {
  try {
    return fromStat(pid, readFileSync(`/proc/${pid}/stat`, "utf8"));
  } catch {
    return undefined;
  }
}

async function processTable(verify = false): Promise<Map<number, LinuxProcess>> {
  const table = new Map<number, LinuxProcess>();
  for (const name of await readdir("/proc")) {
    if (!/^\d+$/u.test(name)) continue;
    const pid = Number(name);
    try {
      const item = fromStat(pid, await readFile(`/proc/${pid}/stat`, "utf8"));
      if (item) table.set(pid, item);
      else if (verify)
        throw new RunnerError("upstream", "Workspace processes could not be verified.");
    } catch (error) {
      // A process can exit while walking /proc. Do not infer exit if inspection failed.
      if (verify && errorCode(error) !== "ENOENT" && errorCode(error) !== "ESRCH") {
        throw new RunnerError("upstream", "Workspace processes could not be verified.");
      }
    }
  }
  return table;
}

export function stillRunning(item: LinuxProcess) {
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

function parseMarkers(environment: string): { session?: string; workspace?: string } {
  const variables = environment.split("\0");
  return {
    session: variables
      .find((part) => part.startsWith("COW_SESSION="))
      ?.slice("COW_SESSION=".length),
    workspace: variables
      .find((part) => part.startsWith("COW_WORKSPACE="))
      ?.slice("COW_WORKSPACE=".length),
  };
}

function readEnvironment(pid: number): Promise<string> {
  return readFile(`/proc/${pid}/environ`, "utf8");
}

async function processMarkers(pid: number) {
  try {
    return parseMarkers(await readEnvironment(pid));
  } catch {
    return {};
  }
}

export function workspaceKey(worktree: string): string {
  return path.resolve(worktree);
}

type DirectoryIdentity = { dev: bigint; ino: bigint };

interface ObservedCwd {
  directory: string;
  identity: DirectoryIdentity;
}

interface WorkspaceInspection {
  table(): Promise<Map<number, LinuxProcess>>;
  readEnvironment(pid: number): Promise<string>;
  readCwd(pid: number): Promise<ObservedCwd>;
  readIdentity(pid: number): Promise<LinuxProcess | undefined>;
}

async function readCwd(pid: number): Promise<ObservedCwd> {
  const procCwd = `/proc/${pid}/cwd`;
  return { directory: await readlink(procCwd), identity: await stat(procCwd, { bigint: true }) };
}

const workspaceInspection: WorkspaceInspection = {
  table: () => processTable(true),
  readEnvironment,
  readCwd,
  readIdentity: async (pid) => fromStat(pid, await readFile(`/proc/${pid}/stat`, "utf8")),
};

function sameDirectory(a: DirectoryIdentity, b: DirectoryIdentity): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

/** An ambiguous procfs suffix is only meaningful after checking the inode. */
export async function matchesWorkspaceDirectory(
  worktree: string,
  observed: string,
  identity: DirectoryIdentity,
  lookup: (candidate: string) => Promise<DirectoryIdentity>,
  verifyLookup = false,
): Promise<boolean> {
  if (!path.isAbsolute(observed)) return false;
  const suffix = " (deleted)";
  const stripped = observed.endsWith(suffix) ? observed.slice(0, -suffix.length) : undefined;
  const inside = isInside(worktree, observed);
  if (!inside && (stripped === undefined || !isInside(worktree, stripped))) return false;
  const candidates = stripped !== undefined && !verifyLookup ? [observed, stripped] : [observed];
  for (const candidate of candidates) {
    const candidateInside = isInside(worktree, candidate);
    // A real sibling ending in the same text is not a deleted cwd in this workspace.
    if (!candidateInside && !verifyLookup) continue;
    try {
      if (sameDirectory(await lookup(candidate), identity)) return candidateInside;
    } catch (error) {
      if (verifyLookup && errorCode(error) !== "ENOENT" && errorCode(error) !== "ENOTDIR") {
        throw error;
      }
    }
  }
  // For removal, a deleted cwd inside the worktree is still evidence of occupancy
  // even when the stripped name cannot be statted or has been reused.
  return verifyLookup && stripped !== undefined && isInside(worktree, stripped);
}

async function observedCwdInside(
  worktree: string | undefined,
  observed: ObservedCwd,
  verifyLookup = false,
): Promise<boolean> {
  if (!worktree) return false;
  return matchesWorkspaceDirectory(
    worktree,
    observed.directory,
    observed.identity,
    (candidate) => stat(candidate, { bigint: true }),
    verifyLookup,
  );
}

async function cwdInside(pid: number, worktree: string | undefined) {
  if (!worktree) return false;
  try {
    return await observedCwdInside(worktree, await readCwd(pid));
  } catch {
    return false;
  }
}

export async function matchesSessionOrCwd(
  sessionId: string,
  marker: string | undefined,
  cwdMatches: () => Promise<boolean>,
): Promise<boolean> {
  return marker === undefined ? cwdMatches() : marker === sessionId;
}

interface Selection {
  pids: number[];
  groups: number[];
  starts: Map<number, string>;
}

export function retainProcessIdentities(
  confirmed: Map<number, string>,
  discovered: ReadonlyMap<number, string>,
  read: (pid: number) => LinuxProcess | undefined,
): LinuxProcess[] {
  for (const [pid, start] of discovered) confirmed.set(pid, start);
  const live: LinuxProcess[] = [];
  for (const [pid, start] of confirmed) {
    const item = read(pid);
    if (item !== undefined && item.start === start && stillRunning(item)) live.push(item);
    else confirmed.delete(pid);
  }
  return live;
}

/** Once a process group is signaled, skips same-group PIDs in this delivery. */
export function sendLinuxSelection(
  selected: readonly LinuxProcess[],
  groups: ReadonlySet<number>,
  read: (pid: number) => LinuxProcess | undefined,
  deliver: (target: number) => boolean,
): number[] {
  const sentGroups = new Set<number>();
  for (const group of groups) {
    if (
      selected.some((entry) => {
        const current = read(entry.pid);
        return current?.start === entry.start && current.pgrp === group && stillRunning(current);
      }) &&
      deliver(-group)
    )
      sentGroups.add(group);
  }
  const stopped: number[] = [];
  for (const entry of selected) {
    const current = read(entry.pid);
    if (current?.start !== entry.start || !stillRunning(current)) continue;
    if (sentGroups.has(current.pgrp) || deliver(entry.pid)) stopped.push(entry.pid);
  }
  return stopped;
}

/** An unreadable original leader never authorizes group-wide delivery. */
export function hasVerifiedGroupLeader(
  start: string | undefined,
  leader: LinuxProcess | undefined,
) {
  return start !== undefined && (leader === undefined || leader.start === start);
}

interface Admission {
  closed: boolean;
  cleaning: Promise<{ stopped: number }> | undefined;
}

export function checkSessionId(sessionId: string): void {
  if (!sessionId.trim() || sessionId.includes("\0")) {
    throw new RunnerError("invalid_input", "The session ID is invalid.");
  }
}

export class ProcessTracker {
  private readonly tracked = new Map<string, Map<number, string | undefined>>();
  private readonly workspaceOwners = new Map<string, string>();
  private readonly admissions = new Map<string, Admission>();

  constructor(private readonly inspection: WorkspaceInspection = workspaceInspection) {}

  private async inspectLive<T>(item: LinuxProcess, read: () => Promise<T>): Promise<T | undefined> {
    try {
      return await read();
    } catch {
      // Missing proc data is not proof of exit: check the process identity again.
      try {
        const current = await this.inspection.readIdentity(item.pid);
        if (current && (current.start !== item.start || !stillRunning(current))) return undefined;
      } catch (error) {
        if (errorCode(error) === "ENOENT" || errorCode(error) === "ESRCH") return undefined;
      }
      throw new RunnerError("upstream", "Workspace processes could not be verified.");
    }
  }

  /** Validate again immediately before synchronous spawn/track. */
  commandAdmission(sessionId: string): () => void {
    checkSessionId(sessionId);
    const admission = this.admissions.get(sessionId) ?? { closed: false, cleaning: undefined };
    this.admissions.set(sessionId, admission);
    const check = () => {
      if (admission.closed || this.admissions.get(sessionId) !== admission) {
        throw new RunnerError("conflict", "The session is stopping its commands.");
      }
    };
    check();
    return check;
  }

  bindWorkspace(sessionId: string, worktree: string): void {
    checkSessionId(sessionId);
    const workspace = workspaceKey(worktree);
    const owner = this.workspaceOwners.get(sessionId);
    if (owner !== undefined && owner !== workspace) {
      throw new RunnerError("conflict", "The session belongs to another workspace.");
    }
    this.workspaceOwners.set(sessionId, workspace);
  }

  track(sessionId: string, pgid: number): void {
    checkSessionId(sessionId);
    if (!Number.isSafeInteger(pgid) || pgid <= 1 || pgid === process.pid) {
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
    if (leader && start !== undefined && !hasVerifiedGroupLeader(start, leader)) return false;
    const protectedIds = protectedPids(table);
    if ([...protectedIds].some((pid) => table.get(pid)?.pgrp === pgid)) return false;
    const live = [...table.values()].filter((item) => item.pgrp === pgid && stillRunning(item));
    if (hasVerifiedGroupLeader(start, leader)) return live.length > 0 && signal(-pgid, value);

    // With no original leader identity, require individual session evidence
    // and recheck each PID before delivery instead of signaling the group.
    const selected: LinuxProcess[] = [];
    for (const item of live) {
      if (!protectedIds.has(item.pid) && (await processMarkers(item.pid)).session === sessionId)
        selected.push(item);
    }
    return (
      sendLinuxSelection(selected, new Set(), currentStat, (pid) => signal(pid, value)).length > 0
    );
  }

  private async find(sessionId: string | undefined, worktree: string): Promise<Selection> {
    const workspace = workspaceKey(worktree);
    const workspaceWide = sessionId === undefined;
    const owns = (session: string) =>
      workspaceWide ? this.workspaceOwners.get(session) === workspace : session === sessionId;
    const tracked = new Map<number, string | undefined>();
    for (const [session, groups] of this.tracked) {
      if (owns(session)) for (const [group, start] of groups) tracked.set(group, start);
    }
    if (process.platform !== "linux") {
      if (workspaceWide) {
        throw new RunnerError(
          "upstream",
          "The runner cannot verify workspace processes on this operating system.",
        );
      }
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
    let inspected: (DirectoryIdentity & { isDirectory(): boolean }) | undefined;
    try {
      inspected = workspaceWide ? await lstat(worktree, { bigint: true }) : undefined;
      if (inspected !== undefined && !inspected.isDirectory()) {
        throw new RunnerError(
          "forbidden",
          "The workspace process directory could not be verified.",
        );
      }
      resolved = await realpath(worktree);
      if (
        inspected !== undefined &&
        !sameDirectory(inspected, await stat(resolved, { bigint: true }))
      ) {
        throw new RunnerError(
          "forbidden",
          "The workspace process directory could not be verified.",
        );
      }
      if (path.parse(resolved).root === resolved) {
        throw new RunnerError("forbidden", "A filesystem root is not a workspace.");
      }
    } catch (error) {
      if (errorCode(error) !== "ENOENT") throw error;
      if (inspected !== undefined) {
        throw new RunnerError("upstream", "The workspace process directory could not be verified.");
      }
    }
    const table = workspaceWide ? await this.inspection.table() : await processTable();
    const protect = protectedPids(table);
    const forbiddenGroups = new Set(
      [...protect].map((pid) => table.get(pid)?.pgrp).filter((gid) => gid !== undefined),
    );
    const candidateGroups = new Set<number>();
    for (const [gid, original] of tracked) {
      const leader = table.get(gid);
      if (!forbiddenGroups.has(gid) && hasVerifiedGroupLeader(original, leader)) {
        candidateGroups.add(gid);
      }
    }

    const otherGroups = new Set<number>();
    for (const [session, identities] of this.tracked) {
      if (owns(session)) continue;
      for (const [group, original] of identities) {
        const leader = table.get(group);
        if (!leader || original === undefined || leader.start === original) otherGroups.add(group);
      }
    }
    const pids: number[] = [];
    const groups = new Set<number>();
    const starts = new Map<number, string>();
    for (const item of table.values()) {
      if (protect.has(item.pid) || otherGroups.has(item.pgrp) || !stillRunning(item)) continue;
      if (candidateGroups.has(item.pgrp)) {
        groups.add(item.pgrp);
      } else if (workspaceWide) {
        const environment = await this.inspectLive(item, () =>
          this.inspection.readEnvironment(item.pid),
        );
        if (environment === undefined) continue;
        const marker = parseMarkers(environment);
        if (marker.workspace !== undefined) {
          if (marker.workspace !== workspace) continue;
        } else if (marker.session !== undefined) {
          if (!owns(marker.session)) continue;
        } else {
          const matches = await this.inspectLive(item, async () =>
            observedCwdInside(resolved, await this.inspection.readCwd(item.pid), true),
          );
          if (matches !== true) continue;
        }
      } else {
        const marker = await processMarkers(item.pid);
        // Only unmarked children may be matched by their isolated worktree.
        if (
          !(await matchesSessionOrCwd(sessionId, marker.session, () =>
            cwdInside(item.pid, resolved),
          ))
        )
          continue;
      }
      // Do not select a different process that reused this PID during the scan.
      // During workspace cleanup, an unreadable identity is not proof of exit.
      const current = workspaceWide
        ? await this.inspectLive(item, async () => {
            const identity = await this.inspection.readIdentity(item.pid);
            if (identity === undefined)
              throw new RunnerError("upstream", "Workspace processes could not be verified.");
            return identity;
          })
        : currentStat(item.pid);
      if (current?.start !== item.start || !stillRunning(current)) continue;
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
    checkSessionId(sessionId);
    const owner = this.workspaceOwners.get(sessionId);
    if (owner !== undefined && owner !== workspaceKey(worktree)) {
      throw new RunnerError("conflict", "The session belongs to another workspace.");
    }
    const grace = options.graceMs ?? 5000;
    if (!Number.isSafeInteger(grace) || grace < 0) {
      throw new RunnerError("invalid_input", "The process grace period is invalid.");
    }
    const admission = this.admissions.get(sessionId) ?? { closed: false, cleaning: undefined };
    if (admission.cleaning !== undefined) return admission.cleaning;
    this.admissions.set(sessionId, admission);
    admission.closed = true;
    admission.cleaning = (async () => {
      const result = await this.stopSelection(() => this.find(sessionId, worktree), grace);
      this.tracked.delete(sessionId);
      return result;
    })();
    try {
      const result = await admission.cleaning;
      // Old admissions stay closed. An explicitly new command after successful
      // cleanup gets a new generation; workspace reuse must prevent those calls.
      this.admissions.delete(sessionId);
      return result;
    } finally {
      admission.cleaning = undefined;
    }
  }

  /** Stop and verify all commands for a workspace before its queued removal. */
  async stopWorkspace(worktree: string): Promise<void> {
    const workspace = workspaceKey(worktree);
    const observe = () => this.find(undefined, worktree);
    await this.stopSelection(observe, 5000);
    if ((await observe()).pids.length > 0) {
      throw new RunnerError("upstream", "Some processes of the workspace did not stop.");
    }
    for (const [session, owner] of this.workspaceOwners) {
      if (owner === workspace) {
        this.tracked.delete(session);
        this.admissions.delete(session);
        this.workspaceOwners.delete(session);
      }
    }
  }

  private async stopSelection(
    inspect: () => Promise<Selection>,
    grace: number,
  ): Promise<{ stopped: number }> {
    const stopped = new Set<number>();
    const terms = new Set<string>();
    const signaledGroups = new Set<number>();
    const confirmed = new Map<number, string>();
    const observe = async () => {
      const found = await inspect();
      const live = retainProcessIdentities(confirmed, found.starts, currentStat);
      return {
        ...found,
        live,
        count: process.platform === "linux" ? live.length : found.pids.length,
      };
    };
    const send = (found: Awaited<ReturnType<typeof observe>>, value: NodeJS.Signals) => {
      if (process.platform !== "linux") {
        for (const gid of found.groups) {
          if (value === "SIGTERM" && signaledGroups.has(gid)) continue;
          if (signal(process.platform === "win32" ? gid : -gid, value)) {
            if (value === "SIGTERM") signaledGroups.add(gid);
            stopped.add(gid);
          }
        }
        return;
      }
      const identity = (item: LinuxProcess) => `${item.pid}:${item.start}`;
      const selected = found.live.filter(
        (item) => value !== "SIGTERM" || !terms.has(identity(item)),
      );
      const groups = new Set(
        found.groups.filter((gid) => value !== "SIGTERM" || !signaledGroups.has(gid)),
      );
      const sent = sendLinuxSelection(selected, groups, currentStat, (target) => {
        const delivered = signal(target, value);
        if (delivered && target < 0 && value === "SIGTERM") signaledGroups.add(-target);
        return delivered;
      });
      for (const item of selected) {
        if (sent.includes(item.pid)) {
          stopped.add(item.pid);
          if (value === "SIGTERM") terms.add(identity(item));
        }
      }
    };

    let found = await observe();
    const deadline = Date.now() + grace;
    while (found.count > 0) {
      send(found, "SIGTERM");
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      await delay(Math.min(100, remaining));
      found = await observe();
    }
    if (found.count > 0) {
      send(found, "SIGKILL");
      // Recheck retained identities as well as newly discovered processes.
      await delay(100);
      found = await observe();
      if (found.count > 0) {
        throw new RunnerError("upstream", "Some processes of the session did not stop.");
      }
    }
    return { stopped: stopped.size };
  }
}
