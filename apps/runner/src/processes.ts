import { readFileSync } from "node:fs";
import { lstat, readdir, readFile, readlink, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { errorCode, RunnerError } from "./errors.js";
import { isInside } from "./paths.js";
import { checkSessionId } from "./session-id.js";
import { type IdentityState, TrackedProcessJournal } from "./tracked-processes.js";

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
  const unsigned = (value: string | undefined) => value !== undefined && /^\d+$/u.test(value);
  if (state?.length !== 1 || !start || !unsigned(start) || !unsigned(ppid) || !unsigned(pgrp))
    return undefined;
  return { pid, ppid: Number(ppid), pgrp: Number(pgrp), state, start };
}

export function currentStat(pid: number): LinuxProcess | undefined {
  try {
    return fromStat(pid, readFileSync(`/proc/${pid}/stat`, "utf8"));
  } catch {
    return undefined;
  }
}

function verificationError() {
  return new RunnerError("upstream", "Workspace processes could not be verified.");
}

function hasExited(error: unknown) {
  const code = errorCode(error);
  return code === "ENOENT" || code === "ESRCH";
}

function verifiedCurrentStat(pid: number): LinuxProcess | undefined {
  try {
    const item = fromStat(pid, readFileSync(`/proc/${pid}/stat`, "utf8"));
    if (item !== undefined) return item;
  } catch (error) {
    if (hasExited(error)) return undefined;
  }
  throw verificationError();
}

export async function readLinuxProcessTable(
  list: () => Promise<string[]>,
  read: (pid: number) => Promise<string>,
  strict: boolean,
): Promise<Map<number, LinuxProcess>> {
  const table = new Map<number, LinuxProcess>();
  let names: string[];
  try {
    names = await list();
  } catch {
    throw verificationError();
  }
  for (const name of names) {
    if (!/^\d+$/u.test(name)) continue;
    const pid = Number(name);
    try {
      const item = fromStat(pid, await read(pid));
      if (item) table.set(pid, item);
      else if (strict) throw verificationError();
    } catch (error) {
      if (strict && !hasExited(error)) throw verificationError();
    }
  }
  return table;
}

function processTable(strict = false) {
  return readLinuxProcessTable(
    () => readdir("/proc"),
    (pid) => readFile(`/proc/${pid}/stat`, "utf8"),
    strict,
  );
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
type ProcCwdIdentity = DirectoryIdentity & { nlink?: bigint };

interface ObservedCwd {
  directory: string;
  identity: DirectoryIdentity | undefined;
  outsideByPath?: true;
}

interface WorkspaceInspection {
  table(): Promise<Map<number, LinuxProcess>>;
  readEnvironment(pid: number): Promise<string>;
  readCwd(pid: number, workspaceBoundary?: string): Promise<ObservedCwd>;
  readUid(pid: number): Promise<number>;
  readIdentity(pid: number): Promise<LinuxProcess | undefined>;
}

class CwdObservationChanged extends Error {
  constructor(
    readonly paths: ReadonlySet<string>,
    readonly identities: readonly DirectoryIdentity[],
  ) {
    super("The process cwd observations did not agree.");
  }
}

const statCwdDirectory = (directory: string): Promise<DirectoryIdentity> =>
  stat(directory, { bigint: true });

async function cwdPathMatches(
  directory: string,
  identity: ProcCwdIdentity,
  repeated: ProcCwdIdentity,
  lookup: (candidate: string) => Promise<DirectoryIdentity>,
): Promise<boolean> {
  const suffix = " (deleted)";
  const stripped = directory.endsWith(suffix) ? directory.slice(0, -suffix.length) : undefined;
  let literalExists = false;
  try {
    const literal = await lookup(directory);
    literalExists = true;
    if (sameDirectory(literal, identity)) return true;
    if (stripped === undefined) return false;
  } catch (error) {
    if (errorCode(error) !== "ENOENT" && errorCode(error) !== "ENOTDIR") return false;
    if (stripped === undefined) return false;
  }
  try {
    if (sameDirectory(await lookup(stripped), identity)) return !literalExists;
  } catch (error) {
    if (errorCode(error) !== "ENOENT" && errorCode(error) !== "ENOTDIR") return false;
  }
  // A suffix and two lookup misses are not sufficient: the repeated procfs
  // identities must also prove this directory inode was actually unlinked.
  return identity.nlink === 0n && repeated.nlink === 0n;
}

export async function readStableCwd(
  readDirectory: () => Promise<string>,
  readIdentity: () => Promise<ProcCwdIdentity | undefined>,
  lookup: (candidate: string) => Promise<DirectoryIdentity> = statCwdDirectory,
  workspaceBoundary?: string,
): Promise<ObservedCwd> {
  const paths = new Set<string>();
  const identities: DirectoryIdentity[] = [];
  const observePath = async () => {
    const directory = await readDirectory();
    paths.add(directory);
    return directory;
  };
  const observeIdentity = async () => {
    const identity = await readIdentity();
    if (identity !== undefined) identities.push(identity);
    return identity;
  };
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const directory = await observePath();
      if (
        workspaceBoundary !== undefined &&
        path.isAbsolute(directory) &&
        !inWorkspacePath(workspaceBoundary, directory)
      ) {
        // /proc exposes the physical cwd. Outside paths are only a negative
        // finding, never a basis for identifying or signaling a member.
        if ((await observePath()) === directory) {
          return { directory, identity: undefined, outsideByPath: true };
        }
        continue;
      }
      const identity = await observeIdentity();
      if ((await observePath()) !== directory) continue;
      const repeated = await observeIdentity();
      if ((await observePath()) !== directory) continue;
      if (identity === undefined && repeated === undefined) return { directory, identity };
      if (
        identity !== undefined &&
        repeated !== undefined &&
        sameDirectory(identity, repeated) &&
        (await cwdPathMatches(directory, identity, repeated, lookup)) &&
        (await observePath()) === directory
      ) {
        return { directory, identity };
      }
    } catch (error) {
      if (paths.size === 0) throw error;
      // Keep earlier evidence even when later procfs reads fail. A complete
      // subsequent observation can resolve it; failing reads alone cannot.
    }
  }
  throw new CwdObservationChanged(paths, identities);
}

async function readCwd(pid: number, workspaceBoundary?: string): Promise<ObservedCwd> {
  const procCwd = `/proc/${pid}/cwd`;
  return readStableCwd(
    () => readlink(procCwd),
    async () => {
      try {
        return await stat(procCwd, { bigint: true });
      } catch {
        // Preserve stable path evidence when inode inspection fails.
        return undefined;
      }
    },
    statCwdDirectory,
    workspaceBoundary,
  );
}

async function readEffectiveUid(pid: number): Promise<number> {
  const status = await readFile(`/proc/${pid}/status`, "utf8");
  const match = /^Uid:[ \t]+\d+[ \t]+(\d+)[ \t]+\d+[ \t]+\d+[ \t]*$/mu.exec(status);
  const uid = Number(match?.[1]);
  if (!Number.isSafeInteger(uid)) throw verificationError();
  return uid;
}

const workspaceInspection: WorkspaceInspection = {
  table: () => processTable(true),
  readEnvironment,
  readCwd,
  readUid: readEffectiveUid,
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
  if (!worktree || !observed.identity) return false;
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
  verifiedLive?: LinuxProcess[];
}

function sameLiveIdentity(item: LinuxProcess | undefined, start: string): item is LinuxProcess {
  return item !== undefined && item.start === start && stillRunning(item);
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
    if (sameLiveIdentity(item, start)) live.push(item);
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

interface SessionCleanup {
  cleaning: Promise<{ stopped: number }> | undefined;
  confirmed: Map<number, string>;
  unresolvedCwd: Map<number, string>;
}

interface Admission {
  closed: boolean;
  cleanups: Map<string, SessionCleanup>;
}

function newAdmission(): Admission {
  return { closed: false, cleanups: new Map() };
}

interface WorkspaceAdmission {
  closed: boolean;
  confirmed: Map<number, string>;
  skippedOutsideWorkspace: Set<string>;
  verifiedStops: Map<number, string>;
  unresolvedCwd: Map<number, string>;
}

function unsupportedWorkspace() {
  return new RunnerError(
    "upstream",
    "The runner cannot verify workspace processes on this operating system.",
  );
}

function foreignWorkspaceGroup() {
  return new RunnerError(
    "upstream",
    "A process belongs to another workspace's process group; the workspace was not removed.",
  );
}

interface ProcessOperations {
  readIdentity(pid: number): LinuxProcess | undefined;
  signal(pid: number, value: NodeJS.Signals): boolean;
  groupExists?(group: number): boolean;
}

const processOperations: ProcessOperations = {
  readIdentity: verifiedCurrentStat,
  signal,
  groupExists: (group) => signal(-group, 0),
};

/** Resolve the physical spelling even when the worktree and some parents are gone. */
async function physicalPathForMissing(worktree: string): Promise<string> {
  let ancestor = worktree;
  const missing: string[] = [];
  for (;;) {
    try {
      return path.join(await realpath(ancestor), ...missing.reverse());
    } catch (error) {
      const parent = path.dirname(ancestor);
      if (errorCode(error) !== "ENOENT" || parent === ancestor) throw error;
      missing.push(path.basename(ancestor));
      ancestor = parent;
    }
  }
}

function inWorkspacePath(worktree: string, observed: string): boolean {
  if (!path.isAbsolute(observed)) return false;
  const suffix = " (deleted)";
  return (
    isInside(worktree, observed) ||
    (observed.endsWith(suffix) && isInside(worktree, observed.slice(0, -suffix.length)))
  );
}

function traceDescendants(
  table: ReadonlyMap<number, LinuxProcess>,
  roots: ReadonlySet<number>,
  protectedIds: ReadonlySet<number>,
  readIdentity: (pid: number) => LinuxProcess | undefined,
): Set<number> {
  const descendants = new Set(roots);
  const children = new Map<number, LinuxProcess[]>();
  for (const item of table.values()) {
    if (protectedIds.has(item.pid)) continue;
    const siblings = children.get(item.ppid) ?? [];
    siblings.push(item);
    children.set(item.ppid, siblings);
  }
  const queue = [...roots];
  for (const pid of queue) {
    const linked = children.get(pid);
    if (!linked?.length) continue;
    const observed = table.get(pid);
    const current = readIdentity(pid);
    if (current === undefined || current.start !== observed?.start || !stillRunning(current))
      continue;
    for (const child of linked) {
      if (descendants.has(child.pid)) continue;
      descendants.add(child.pid);
      queue.push(child.pid);
    }
  }
  return descendants;
}

type FailedStart = {
  session: string;
  pid: number;
  start?: string;
  intent?: string;
  bundle?: { cleanup: () => Promise<void> };
};

export type TerminationResult = {
  state: IdentityState;
  reason?: "absence_unverified" | "cleanup_failed";
};

const bundleAbsenceUnverified = () =>
  new RunnerError("absence_unverified", "The previous bundle process group could not be verified.");
const bundleCleanupFailed = () =>
  new RunnerError(
    "cleanup_failed",
    "The runner could not finish temporary Git bundle cleanup.",
    true,
  );

export class ProcessTracker {
  private readonly tracked = new Map<string, Map<number, string | undefined>>();
  private readonly groupGenerations = new Map<string, Map<number, string | null>>();
  private readonly linkedIntents = new Map<string, Map<string, { pid: number; start?: string }>>();
  private readonly workspaceOwners = new Map<string, string>();
  private readonly admissions = new Map<string, Admission>();
  private readonly workspaceAdmissions = new Map<string, WorkspaceAdmission>();
  private readonly recovered = new Map<number, string>();
  private readonly fencedWorkspaces = new Set<string>();
  private readonly failedStarts = new Map<string, Set<FailedStart>>();

  private bundleFenceReleased?: () => Promise<void>;

  readonly ready: Promise<void>;
  private restored = false;

  constructor(
    private readonly inspection: WorkspaceInspection = workspaceInspection,
    private readonly operations: ProcessOperations = processOperations,
    private readonly journal?: TrackedProcessJournal,
    acceptRecoveryHandoff = false,
  ) {
    this.restored = journal === undefined;
    this.ready =
      journal === undefined
        ? Promise.resolve()
        : journal
            .restore((pid, start) => this.observeGroup(pid, start))
            .then(async (rows) => {
              if (acceptRecoveryHandoff) await journal.consumeRecoveryHandoff();
              for (const row of rows) {
                const groups =
                  this.tracked.get(row.session) ?? new Map<number, string | undefined>();
                groups.set(row.pid, row.start);
                this.tracked.set(row.session, groups);
                const workspace = journal.workspace(row.issue);
                this.workspaceOwners.set(row.session, workspace);
                this.rememberGeneration(row.session, row.pid, row.generation);
                this.recovered.set(row.pid, row.start);
                if (row.registrationPending)
                  this.fenceFailedStart(workspace, {
                    session: row.session,
                    pid: row.pid,
                    start: row.start,
                  });
              }
              for (const intent of journal.recoveredIntents())
                this.fencedWorkspaces.add(journal.workspace(intent.issue));
              this.restored = true;
            });
  }

  private async observeGroup(pid: number, start?: string): Promise<IdentityState> {
    if (pid === process.pid || pid === process.ppid || pid <= 1) return "unknown";
    try {
      let current: LinuxProcess | undefined;
      try {
        current = await this.inspection.readIdentity(pid);
        if (current === undefined) return "unknown";
      } catch (error) {
        if (!hasExited(error)) return "unknown";
      }
      if (current !== undefined) {
        if (start !== undefined && sameLiveIdentity(current, start)) return "live";
        if (start !== undefined && current.start !== start && current.pgrp === pid) return "gone";
      }
      // ESRCH from signal zero proves the original group is gone. A
      // missing/reused leader alone does not prove its group is empty.
      const exists = this.operations.groupExists;
      if (exists !== undefined) {
        if (!exists(pid)) return "gone";
        return "unknown";
      }
      // Injected inspection ports can prove a synthetic group empty.
      const table = await this.inspection.table();
      return [...table.values()].some((item) => item.pgrp === pid && stillRunning(item))
        ? "live"
        : "gone";
    } catch {
      return "unknown";
    }
  }

  private requireNoStartFence(worktree: string, includeFailedStarts = true) {
    const workspace = workspaceKey(worktree);
    if (
      this.fencedWorkspaces.has(workspace) ||
      (includeFailedStarts && (this.failedStarts.get(workspace)?.size ?? 0) > 0)
    )
      throw new RunnerError(
        "conflict",
        "A previous command start could not be verified. Workspace operations require operator reconciliation.",
      );
  }

  async requireReconciledWorkspace(worktree: string) {
    if (!this.restored) await this.ready;
    const workspace = workspaceKey(worktree);
    const unresolved = await this.releaseAbsentStarts(workspace);
    if (unresolved) throw bundleAbsenceUnverified();
    this.requireNoStartFence(worktree);
  }

  /** Only before the HTTP listener starts, as PID 1 in a dedicated namespace. */
  async recoverProcessCoverage() {
    await this.ready;
    if (process.platform !== "linux" || process.pid !== 1 || this.journal === undefined)
      throw new RunnerError(
        "forbidden",
        "Process journal recovery requires the stopped runner's dedicated PID namespace replacement.",
      );
    const alone = async () => {
      for (let pass = 0; pass < 2; pass++) {
        const members = await this.inspection.table();
        if (
          members.get(process.pid) === undefined ||
          [...members.values()].some((item) => item.pid !== process.pid && stillRunning(item))
        )
          return false;
      }
      return true;
    };
    await this.journal.recoverCoverage(true, alone, true);
    this.tracked.clear();
    this.groupGenerations.clear();
    this.recovered.clear();
    this.linkedIntents.clear();
    this.failedStarts.clear();
    this.workspaceOwners.clear();
    this.fencedWorkspaces.clear();
  }

  canConfirmRuntimeAbsence() {
    return this.restored && this.journal?.canConfirmRuntimeAbsence() === true;
  }

  journalHealth(includeRecovery = false) {
    return this.journal?.health(includeRecovery);
  }

  /** Keep an unverified unpacker behind the same no-signal fence as a failed command start. */
  fenceUnverifiedBundleGroup(
    worktree: string,
    session: string,
    pid: number,
    intent?: string,
    cleanup: () => Promise<void> = async () => {},
  ) {
    this.fenceFailedStart(workspaceKey(worktree), {
      session,
      pid,
      ...(intent ? { intent } : {}),
      bundle: { cleanup },
    });
  }

  bundleStorageState() {
    const intents = this.journal?.recoveredIntents() ?? [];
    return {
      covered: this.canConfirmRuntimeAbsence(),
      intents: new Set(intents.map(({ id }) => id)),
    };
  }

  onBundleFenceReleased(sweep: () => Promise<void>) {
    this.bundleFenceReleased = sweep;
  }

  private async failedStartState(failed: FailedStart): Promise<IdentityState> {
    if (failed.bundle === undefined) return this.observeGroup(failed.pid, failed.start);
    // A proc snapshot (even a strict or repeated one) is not an atomic group
    // query. Do not use the synthetic inspection fallback for bundle cleanup.
    if (
      process.platform === "linux" &&
      failed.pid > 1 &&
      failed.pid !== process.pid &&
      failed.pid !== process.ppid
    ) {
      try {
        if (this.operations.groupExists?.(failed.pid) === false) return "gone";
      } catch {
        // Unavailable kernel evidence leaves the fence in place.
      }
    }
    return "unknown";
  }

  private fenceFailedStart(workspace: string, failed: FailedStart) {
    const starts = this.failedStarts.get(workspace) ?? new Set<FailedStart>();
    starts.add(failed);
    this.failedStarts.set(workspace, starts);
  }

  private async releaseAbsentStarts(workspace: string, sessionId?: string) {
    const starts = this.failedStarts.get(workspace);
    if (starts === undefined) return false;
    let bundleReleased = false;
    let bundleUnresolved = false;
    for (const failed of starts) {
      if (sessionId !== undefined && failed.session !== sessionId) continue;
      if ((await this.failedStartState(failed)) !== "gone") {
        bundleUnresolved ||= failed.bundle !== undefined;
        continue;
      }
      // Keep the durable intent and live fence if storage cleanup fails; a
      // later reconciliation can retry only after proving absence again.
      try {
        await failed.bundle?.cleanup();
        await this.journal?.cancelIntent(failed.intent);
        if (failed.start !== undefined) {
          await this.journal?.remove(failed.session, { pid: failed.pid, start: failed.start });
        }
      } catch (error) {
        if (failed.bundle !== undefined) throw bundleCleanupFailed();
        throw error;
      }
      bundleReleased ||= failed.bundle !== undefined;
      if (failed.intent !== undefined) {
        const links = this.linkedIntents.get(failed.session);
        links?.delete(failed.intent);
        if (links?.size === 0) this.linkedIntents.delete(failed.session);
      }
      const tracked = this.tracked.get(failed.session);
      if (tracked?.get(failed.pid) === failed.start) {
        tracked?.delete(failed.pid);
        const scopes = this.groupGenerations.get(failed.session);
        scopes?.delete(failed.pid);
        if (!scopes?.size) this.groupGenerations.delete(failed.session);
      }
      if (tracked?.size === 0) this.tracked.delete(failed.session);
      if (this.recovered.get(failed.pid) === failed.start) this.recovered.delete(failed.pid);
      starts.delete(failed);
    }
    if (starts.size === 0 && this.failedStarts.get(workspace) === starts)
      this.failedStarts.delete(workspace);
    if (bundleReleased) await this.bundleFenceReleased?.();
    return bundleUnresolved;
  }

  beginCommand(session: string, worktree: string, generation: string | null) {
    this.requireNoStartFence(worktree);
    return this.journal?.begin(session, workspaceKey(worktree), generation, (pid, start) =>
      this.observeGroup(pid, start),
    );
  }

  async cancelCommandStart(intent: string | undefined) {
    await this.journal?.cancelIntent(intent);
  }

  static durable(root: string, acceptRecoveryHandoff = false) {
    if (process.platform !== "linux") return new ProcessTracker();
    return new ProcessTracker(
      undefined,
      undefined,
      new TrackedProcessJournal(root),
      acceptRecoveryHandoff && process.pid !== 1,
    );
  }

  private async inspectLive<T>(item: LinuxProcess, read: () => Promise<T>): Promise<T | undefined> {
    try {
      return await read();
    } catch {
      // Missing proc data is not proof of exit: check the process identity again.
      try {
        const current = await this.inspection.readIdentity(item.pid);
        if (current && (current.start !== item.start || !stillRunning(current))) return undefined;
      } catch (error) {
        if (hasExited(error)) return undefined;
      }
      throw verificationError();
    }
  }

  requireWorkspaceAdmission(worktree: string): void {
    this.requireNoStartFence(worktree);
    if (this.workspaceAdmissions.get(workspaceKey(worktree))?.closed) {
      throw new RunnerError("conflict", "The workspace is stopping its commands.");
    }
  }

  /** Validate again immediately before synchronous spawn/track. */
  commandAdmission(sessionId: string, worktree?: string): () => void {
    checkSessionId(sessionId);
    const admission = this.admissions.get(sessionId) ?? newAdmission();
    this.admissions.set(sessionId, admission);
    const owner = worktree ?? this.workspaceOwners.get(sessionId);
    if (owner !== undefined) this.requireNoStartFence(owner);
    const workspace = owner === undefined ? undefined : this.workspaceAdmission(owner);
    const check = () => {
      if (owner !== undefined) this.requireNoStartFence(owner);
      if (workspace?.closed) {
        throw new RunnerError("conflict", "The workspace is stopping its commands.");
      }
      if (admission.closed || this.admissions.get(sessionId) !== admission) {
        throw new RunnerError("conflict", "The session is stopping its commands.");
      }
    };
    check();
    return check;
  }

  private workspaceAdmission(worktree: string) {
    const workspace = workspaceKey(worktree);
    const admission = this.workspaceAdmissions.get(workspace) ?? {
      closed: false,
      confirmed: new Map<number, string>(),
      skippedOutsideWorkspace: new Set<string>(),
      verifiedStops: new Map<number, string>(),
      unresolvedCwd: new Map<number, string>(),
    };
    this.workspaceAdmissions.set(workspace, admission);
    return admission;
  }

  bindWorkspace(sessionId: string, worktree: string): void {
    checkSessionId(sessionId);
    const workspace = workspaceKey(worktree);
    this.requireWorkspaceAdmission(workspace);
    const owner = this.workspaceOwners.get(sessionId);
    if (owner !== undefined && owner !== workspace) {
      throw new RunnerError("conflict", "The session belongs to another workspace.");
    }
    this.workspaceOwners.set(sessionId, workspace);
  }

  private rememberGeneration(session: string, pgid: number, generation: string | null) {
    const scopes = this.groupGenerations.get(session) ?? new Map<number, string | null>();
    scopes.set(pgid, generation);
    this.groupGenerations.set(session, scopes);
  }

  track(sessionId: string, pgid: number, generation: string | null = null, intent?: string) {
    checkSessionId(sessionId);
    if (!Number.isSafeInteger(pgid) || pgid <= 1 || pgid === process.pid) {
      throw new RunnerError("invalid_input", "The session process group is invalid.");
    }
    const groups = this.tracked.get(sessionId) ?? new Map<number, string | undefined>();
    let start: string | undefined;
    let unknown = false;
    if (process.platform === "linux") {
      try {
        start = this.operations.readIdentity(pgid)?.start;
      } catch {
        unknown = true;
      }
    }
    this.recovered.delete(pgid);
    groups.set(pgid, start);
    this.tracked.set(sessionId, groups);
    this.rememberGeneration(sessionId, pgid, generation);
    const owner = this.workspaceOwners.get(sessionId);
    const journal = this.journal;
    if (journal === undefined || owner === undefined) return undefined;
    if (intent !== undefined) {
      const links = this.linkedIntents.get(sessionId) ?? new Map();
      links.set(intent, { pid: pgid, start });
      this.linkedIntents.set(sessionId, links);
    }
    const unlinkStart = () => {
      if (intent === undefined) return;
      const links = this.linkedIntents.get(sessionId);
      links?.delete(intent);
      if (links?.size === 0) this.linkedIntents.delete(sessionId);
    };
    const observe = (pid: number, ticks: string) => this.observeGroup(pid, ticks);
    const failedStart: FailedStart = {
      session: sessionId,
      pid: pgid,
      ...(start === undefined ? {} : { start }),
      ...(intent === undefined ? {} : { intent }),
    };
    const fenceFailure = (error: unknown): never => {
      this.fenceFailedStart(owner, failedStart);
      throw error;
    };
    let recoveryScheduled = false;
    const deferTimedOutCleanup = (error: unknown) => {
      if (!(error instanceof RunnerError) || error.error.code !== "timeout") return false;
      if (!recoveryScheduled) {
        recoveryScheduled = true;
        void journal
          .afterWritesDrain(async () => {
            await this.releaseAbsentStarts(owner, sessionId);
          })
          .catch(() => {
            console.warn("The runner could not reconcile a timed-out command registration.");
          });
      }
      return true;
    };
    const reconcileAfterClose = async (error: unknown) => {
      if (deferTimedOutCleanup(error)) return;
      try {
        await this.releaseAbsentStarts(owner, sessionId);
      } catch (cleanupError) {
        if (!deferTimedOutCleanup(cleanupError)) throw cleanupError;
      }
    };
    if (unknown || start === undefined) {
      const saved = (async () => {
        if (unknown || (await this.observeGroup(pgid)) !== "gone") throw verificationError();
        await journal.cancelIntent(intent);
        unlinkStart();
      })().catch(fenceFailure);
      return {
        saved,
        closed: async () => {
          try {
            await saved;
          } catch (error) {
            await reconcileAfterClose(error);
          }
        },
      };
    }
    const identity = { pid: pgid, start };
    const saved = journal
      .record(sessionId, owner, pgid, start, generation, observe, intent)
      .then(unlinkStart)
      .catch(fenceFailure);
    return {
      saved,
      closed: async () => {
        try {
          await saved;
          await journal.remove(sessionId, identity, observe);
        } catch (error) {
          await reconcileAfterClose(error);
          throw error;
        }
      },
    };
  }

  private async forgetTracked(sessionId: string, workspaceCleanup = false) {
    const verifyAbsent = async (pid: number, start?: string) => {
      if ((await this.observeGroup(pid, start)) === "gone") return;
      if (workspaceCleanup)
        throw new RunnerError(
          "conflict",
          "A tracked workspace group could not be verified stopped.",
        );
      throw verificationError();
    };
    if (process.platform === "linux") {
      for (const [pid, start] of this.tracked.get(sessionId) ?? []) {
        if (start === undefined) await verifyAbsent(pid);
      }
    }
    for (const [intent, { pid, start }] of this.linkedIntents.get(sessionId) ?? []) {
      await verifyAbsent(pid, start);
      await this.journal?.cancelIntent(intent);
      this.linkedIntents.get(sessionId)?.delete(intent);
    }
    if (this.linkedIntents.get(sessionId)?.size === 0) this.linkedIntents.delete(sessionId);
    await this.journal?.remove(sessionId, undefined, (pid, start) => this.observeGroup(pid, start));
    for (const pid of this.tracked.get(sessionId)?.keys() ?? []) this.recovered.delete(pid);
    this.tracked.delete(sessionId);
    this.groupGenerations.delete(sessionId);
  }

  /** Caller serializes this read with command admission for the issue and
   * verifies the workspace's session and generation separately. */
  async terminationState(session: string, worktree: string, generation: string | undefined) {
    return (await this.terminationResult(session, worktree, generation)).state;
  }

  async terminationResult(
    session: string,
    worktree: string,
    generation: string | undefined,
    reconcileFailedStarts = true,
  ): Promise<TerminationResult> {
    try {
      await this.ready;
      const workspace = workspaceKey(worktree);
      const owner = this.workspaceOwners.get(session);
      if (process.platform !== "linux" || (owner !== undefined && owner !== workspace))
        return { state: "unknown" };
      if (reconcileFailedStarts && (await this.releaseAbsentStarts(workspace, session)))
        return { state: "unknown", reason: "absence_unverified" };
      if (
        [...(this.failedStarts.get(workspace) ?? [])].some((failed) => failed.session === session)
      )
        return { state: "unknown" };
      let unknown = !this.canConfirmRuntimeAbsence() || this.fencedWorkspaces.has(workspace);
      for (const [pid, start] of this.tracked.get(session) ?? []) {
        if (this.groupGenerations.get(session)?.get(pid) !== generation) {
          // A stale group cannot qualify as verified live for the requested
          // generation, but an unresolved owner must not authorize cleanup.
          if ((await this.observeGroup(pid, start)) !== "gone") unknown = true;
          continue;
        }
        const state = await this.observeGroup(pid, start);
        if (state === "live" && start !== undefined) return { state: "live" };
        if (state !== "gone") unknown = true;
      }
      if (unknown) return { state: "unknown" };
      // Existing session discovery additionally detects processes owned by
      // the session but outside the original tracked process group.
      // Catch children that appeared after the first snapshot. A potentially
      // owned process that disappears during either scan is itself uncertain.
      for (let scan = 0; scan < 2; scan += 1) {
        const remaining = await this.find(
          session,
          worktree,
          undefined,
          { cleaning: undefined, confirmed: new Map(), unresolvedCwd: new Map() },
          true,
        );
        if (remaining.pids.length > 0) return { state: "unknown" };
      }
      return { state: "gone" };
    } catch (error) {
      if (error instanceof RunnerError && error.error.code === "cleanup_failed")
        return { state: "unknown", reason: "cleanup_failed" };
      return { state: "unknown" };
    }
  }

  async requirePreparationTermination(session: string, worktree: string, generation?: string) {
    const result = await this.terminationResult(session, worktree, generation);
    if (result.state === "gone") return;
    if (result.reason === "absence_unverified") throw bundleAbsenceUnverified();
    if (result.reason === "cleanup_failed") throw bundleCleanupFailed();
    throw new RunnerError("conflict", "The preparation's commands may still be running.");
  }

  async requireIdleWorkspaceForCancellation(worktree: string) {
    await this.requireReconciledWorkspace(worktree);
    await this.requireStoppedWorkspaceGroups(worktree);
    const remaining = await this.find(undefined, worktree, {
      closed: false,
      confirmed: new Map(),
      skippedOutsideWorkspace: new Set(),
      verifiedStops: new Map(),
      unresolvedCwd: new Map(),
    });
    if (remaining.pids.length !== 0) {
      throw new RunnerError("conflict", "The preparation's workspace is still in use.");
    }
  }

  /** A guarded read must not race a live or unverifiable tracked group.
   * This only reads the existing process table, never signals processes. */
  async requireStoppedWorkspaceGroups(
    worktree: string,
    snapshot: () => Promise<Map<number, LinuxProcess>> = () => processTable(true),
    groupExists: (group: number) => boolean = (group) => signal(-group, 0),
  ): Promise<void> {
    if (!this.restored) await this.ready;
    this.requireNoStartFence(worktree, false);
    const workspace = workspaceKey(worktree);
    const groups = new Map<number, Set<string | undefined>>();
    for (const [session, tracked] of this.tracked) {
      if (this.workspaceOwners.get(session) !== workspace) continue;
      for (const [pgid, start] of tracked) {
        const identities = groups.get(pgid) ?? new Set<string | undefined>();
        identities.add(start);
        groups.set(pgid, identities);
      }
    }
    if (groups.size === 0) return;
    const conflict = () =>
      new RunnerError(
        "conflict",
        "Workspace command groups are still running or could not be verified.",
      );
    if (process.platform !== "linux") throw conflict();
    try {
      for (const [group, starts] of groups) {
        const start = this.recovered.get(group);
        if (
          start !== undefined &&
          starts.has(start) &&
          sameLiveIdentity(this.operations.readIdentity(group), start)
        )
          throw conflict();
      }
      // A second snapshot catches a group member changing during initial enumeration.
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const table = await snapshot();
        for (const [group, starts] of groups) {
          const leader = table.get(group);
          // An observed replacement leader proves the original group no
          // longer exists. Without both identities (or without a leader),
          // keep fencing any surviving original members.
          if (
            leader?.pid === group &&
            leader.pgrp === group &&
            !starts.has(undefined) &&
            !starts.has(leader.start)
          ) {
            groups.delete(group);
          }
        }
        if ([...table.values()].some((item) => groups.has(item.pgrp) && stillRunning(item)))
          throw conflict();
      }
      // Signal zero is a liveness query; it does not deliver a signal.
      // It closes the race in which a short-lived process hands off to a
      // new group member between the process-table samples. A residual
      // group (including one we cannot inspect) remains a fence.
      if ([...groups.keys()].some((group) => groupExists(group))) throw conflict();
    } catch {
      throw conflict();
    }
  }

  async signalTrackedGroup(sessionId: string, pgid: number, value: NodeJS.Signals | 0) {
    const original = this.tracked.get(sessionId);
    if (!original?.has(pgid) || this.recovered.has(pgid)) return false;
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

  private async find(
    sessionId: string | undefined,
    worktree: string,
    admission?: WorkspaceAdmission,
    sessionCleanup?: SessionCleanup,
    strictAbsence = false,
  ): Promise<Selection> {
    const workspace = workspaceKey(worktree);
    const workspaceWide = sessionId === undefined;
    const owns = (session: string) =>
      workspaceWide ? this.workspaceOwners.get(session) === workspace : session === sessionId;
    const tracked = new Map<number, string | undefined>();
    for (const [session, groups] of this.tracked) {
      if (owns(session)) for (const [group, start] of groups) tracked.set(group, start);
    }
    if (process.platform !== "linux") {
      if (workspaceWide) throw unsupportedWorkspace();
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
    } catch (error) {
      if (errorCode(error) !== "ENOENT") throw error;
      if (inspected !== undefined) {
        throw new RunnerError("upstream", "The workspace process directory could not be verified.");
      }
      if (workspaceWide || sessionCleanup !== undefined)
        resolved = await physicalPathForMissing(workspace);
    }
    if (resolved !== undefined && path.parse(resolved).root === resolved) {
      throw new RunnerError("forbidden", "A filesystem root is not a workspace.");
    }
    const table =
      workspaceWide || sessionCleanup !== undefined
        ? await this.inspection.table()
        : await processTable();
    if (!workspaceWide && sessionCleanup === undefined) {
      for (const [pid, start] of tracked) {
        if (
          start === undefined ||
          this.recovered.get(pid) !== start ||
          table.get(pid)?.start === start
        )
          continue;
        const current = await this.recheckSessionIdentity(pid, start);
        if (current !== undefined) table.set(pid, current);
      }
    }
    const protect = protectedPids(table);
    if (workspaceWide) {
      // An absent worktree still has a known path and may have live deleted cwds.
      return this.findWorkspace(
        workspace,
        resolved ?? workspace,
        inspected,
        table,
        protect,
        tracked,
        admission ?? this.workspaceAdmission(workspace),
      );
    }
    const forbiddenGroups = new Set(
      [...protect].map((pid) => table.get(pid)?.pgrp).filter((gid) => gid !== undefined),
    );
    const candidateGroups = new Set<number>();
    for (const [gid, original] of tracked) {
      const leader = table.get(gid);
      if (
        !this.recovered.has(gid) &&
        !forbiddenGroups.has(gid) &&
        hasVerifiedGroupLeader(original, leader)
      ) {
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
    const verifiedLive: LinuxProcess[] = [];
    if (sessionCleanup !== undefined) {
      for (const [pid, start] of sessionCleanup.unresolvedCwd) {
        const current = await this.recheckSessionIdentity(pid, start);
        if (current === undefined) sessionCleanup.unresolvedCwd.delete(pid);
        else table.set(pid, current);
      }
      for (const [pid, start] of sessionCleanup.confirmed) {
        const current = await this.recheckSessionIdentity(pid, start);
        if (current === undefined) {
          sessionCleanup.confirmed.delete(pid);
          continue;
        }
        if (protect.has(pid) || otherGroups.has(current.pgrp)) throw verificationError();
        // Once verified, the same process remains a target even if cwd or
        // environment subsequently changes. Reuse only its exact identity.
        table.set(pid, current);
        starts.set(pid, current.start);
        pids.push(pid);
        verifiedLive.push(current);
      }
    }
    for (const item of table.values()) {
      if (
        starts.has(item.pid) ||
        protect.has(item.pid) ||
        otherGroups.has(item.pgrp) ||
        !stillRunning(item)
      )
        continue;
      if (candidateGroups.has(item.pgrp)) {
        groups.add(item.pgrp);
      } else {
        const marker =
          sessionCleanup === undefined
            ? await processMarkers(item.pid)
            : await this.inspection.readEnvironment(item.pid).then(parseMarkers, () => undefined);
        if (strictAbsence && marker === undefined) {
          // A readable outside cwd cannot exclude an escaped child whose
          // inherited ownership marker was not readable.
          await this.recheckSessionIdentity(item.pid, item.start);
          throw verificationError();
        }
        // Only unmarked children may be matched by their isolated worktree.
        if (
          !(await matchesSessionOrCwd(sessionId, marker?.session, () =>
            sessionCleanup === undefined
              ? cwdInside(item.pid, resolved)
              : this.sessionCwdInside(
                  item,
                  resolved ?? workspace,
                  tracked.get(item.pid) === item.start,
                  sessionCleanup.unresolvedCwd,
                  strictAbsence,
                ),
          ))
        ) {
          if (
            this.recovered.get(item.pid) === item.start &&
            tracked.get(item.pid) === item.start &&
            (await this.recheckSessionIdentity(item.pid, item.start)) !== undefined
          )
            throw verificationError();
          continue;
        }
      }
      // Do not select a different process that reused this PID during the scan.
      const current =
        sessionCleanup === undefined && this.recovered.get(item.pid) !== item.start
          ? currentStat(item.pid)
          : await this.recheckSessionIdentity(item.pid, item.start);
      if (current?.start !== item.start || !stillRunning(current)) {
        if (strictAbsence) throw verificationError();
        continue;
      }
      if (sessionCleanup !== undefined && otherGroups.has(current.pgrp)) throw verificationError();
      sessionCleanup?.unresolvedCwd.delete(item.pid);
      pids.push(item.pid);
      starts.set(item.pid, item.start);
      verifiedLive.push(current);
    }
    if (sessionCleanup?.unresolvedCwd.size) throw verificationError();
    return {
      pids: pids.sort((a, b) => a - b),
      groups: [...groups],
      starts,
      ...(sessionCleanup === undefined ? {} : { verifiedLive }),
    };
  }

  private async recheckSessionIdentity(
    pid: number,
    start: string,
  ): Promise<LinuxProcess | undefined> {
    try {
      const current = await this.inspection.readIdentity(pid);
      if (current !== undefined) return sameLiveIdentity(current, start) ? current : undefined;
    } catch (error) {
      if (hasExited(error)) return undefined;
    }
    throw verificationError();
  }

  private async sessionCwdInside(
    item: LinuxProcess,
    workspace: string,
    exactTracked: boolean,
    unresolved: Map<number, string>,
    strictAbsence = false,
  ): Promise<boolean> {
    const pending = unresolved.get(item.pid) === item.start;
    const uncertain = async (): Promise<false> => {
      unresolved.set(item.pid, item.start);
      if ((await this.recheckSessionIdentity(item.pid, item.start)) === undefined) {
        unresolved.delete(item.pid);
        if (!strictAbsence) return false;
      }
      throw verificationError();
    };
    let observed: ObservedCwd;
    try {
      observed = await this.inspection.readCwd(item.pid, exactTracked ? undefined : workspace);
    } catch (error) {
      const possible =
        strictAbsence ||
        pending ||
        exactTracked ||
        (error instanceof CwdObservationChanged &&
          ([...error.paths].some((directory) => inWorkspacePath(workspace, directory)) ||
            (error.identities.length > 0 &&
              (await this.cwdMayMatchWorkspaceIdentity(workspace, error.identities)))));
      return possible ? uncertain() : false;
    }
    const possible = inWorkspacePath(workspace, observed.directory);
    if (!possible && !exactTracked) {
      if (
        (pending || strictAbsence) &&
        observed.identity === undefined &&
        observed.outsideByPath !== true
      )
        return uncertain();
      if (strictAbsence && (await this.recheckSessionIdentity(item.pid, item.start)) === undefined)
        throw verificationError();
      unresolved.delete(item.pid);
      return false;
    }
    let inside: boolean;
    try {
      if (observed.identity === undefined) return uncertain();
      inside = await observedCwdInside(workspace, observed, true);
    } catch {
      return uncertain();
    }
    if (!inside && (exactTracked || isInside(workspace, observed.directory))) return uncertain();
    // The cwd made membership decisive, but delivery still needs a fresh,
    // independent PID + start check in the caller.
    unresolved.delete(item.pid);
    return inside;
  }

  private async cwdMayMatchWorkspaceIdentity(
    workspace: string,
    identities: readonly DirectoryIdentity[],
  ): Promise<boolean> {
    try {
      const root = await statCwdDirectory(workspace);
      return identities.some((identity) => sameDirectory(identity, root));
    } catch (error) {
      if (hasExited(error)) return false;
      throw verificationError();
    }
  }

  private isForeignGroup(workspace: string, gid: number): boolean {
    for (const [session, groups] of this.tracked) {
      const owner = this.workspaceOwners.get(session);
      if (owner === undefined || owner === workspace || !groups.has(gid)) continue;
      const start = groups.get(gid);
      const leader = this.operations.readIdentity(gid);
      if (leader === undefined || start === undefined || leader.start === start) return true;
    }
    return false;
  }

  private async findWorkspace(
    workspace: string,
    physical: string,
    workspaceIdentity: DirectoryIdentity | undefined,
    table: Map<number, LinuxProcess>,
    protectedIds: Set<number>,
    tracked: ReadonlyMap<number, string | undefined>,
    { confirmed, skippedOutsideWorkspace, verifiedStops, unresolvedCwd }: WorkspaceAdmission,
  ): Promise<Selection> {
    const known = new Map(tracked);
    for (const admission of this.admissions.values()) {
      const cleanup = admission.cleanups.get(workspace);
      if (cleanup) for (const [pid, start] of cleanup.confirmed) known.set(pid, start);
    }
    for (const [pid, start] of confirmed) known.set(pid, start);

    const roots = new Set<number>();
    const unverified = new Set<number>();
    const restored = new Set<number>();
    const groups = new Map<number, boolean>();
    for (const [pid, start] of known) {
      if (protectedIds.has(pid)) continue;
      // The table is assembled asynchronously; recheck roots before trusting
      // any descendant links or identifying members of a recorded group.
      const current = this.operations.readIdentity(pid);
      const original = tracked.get(pid);
      if (original !== undefined && this.recovered.get(pid) === original) {
        // A persisted PID grants no group/lineage authority; verify its
        // current workspace as an individual before considering any stop.
        if (sameLiveIdentity(current, original)) {
          table.set(pid, current);
          restored.add(pid);
        }
        continue;
      }
      if (original !== undefined && (current === undefined || current.start === original)) {
        groups.set(
          pid,
          current?.start === original && current.pgrp === pid && stillRunning(current),
        );
      }
      if (current === undefined || !stillRunning(current)) continue;
      if (start === undefined) {
        table.set(pid, current);
        unverified.add(pid);
      } else if (current.start === start) {
        table.set(pid, current);
        roots.add(pid);
      }
    }
    for (const [pid, start] of unresolvedCwd) {
      const current = this.operations.readIdentity(pid);
      if (current === undefined || current.start !== start || !stillRunning(current))
        unresolvedCwd.delete(pid);
      else table.set(pid, current);
    }
    const lineage = traceDescendants(table, roots, protectedIds, (pid) =>
      this.operations.readIdentity(pid),
    );
    const starts = new Map<number, string>();
    const foreignGroups = new Map<number, boolean>();
    for (const item of table.values()) {
      if (protectedIds.has(item.pid) || !stillRunning(item)) continue;
      if (verifiedStops.get(item.pid) === item.start) {
        // Shutdown may change cwd or environ. This identity already passed
        // full verification; keep stopping it without opening environ again.
        const current = this.operations.readIdentity(item.pid);
        if (current?.start === item.start && stillRunning(current)) {
          if (this.isForeignGroup(workspace, current.pgrp)) throw foreignWorkspaceGroup();
          starts.set(item.pid, item.start);
        }
        continue;
      }
      const trackedLineage = lineage.has(item.pid);
      const recordedGroup = groups.has(item.pgrp);
      const verifiedGroup = groups.get(item.pgrp) === true;
      const pending = unresolvedCwd.has(item.pid);
      const restoredHere = restored.has(item.pid);
      const knownHere = restoredHere || confirmed.get(item.pid) === item.start;
      const foreign = foreignGroups.get(item.pgrp) ?? this.isForeignGroup(workspace, item.pgrp);
      foreignGroups.set(item.pgrp, foreign);
      if (foreign && (recordedGroup || knownHere)) {
        if (knownHere && (await this.recheckSessionIdentity(item.pid, item.start)) === undefined)
          continue;
        throw foreignWorkspaceGroup();
      }

      let matchedCwd = false;
      let uidFallback = false;
      if (!verifiedGroup) {
        let observed: ObservedCwd | undefined;
        try {
          observed = await this.inspection.readCwd(
            item.pid,
            recordedGroup || knownHere ? undefined : physical,
          );
        } catch (error) {
          if (error instanceof CwdObservationChanged) {
            const couldBelong =
              recordedGroup ||
              pending ||
              knownHere ||
              [...error.paths].some((directory) => inWorkspacePath(physical, directory)) ||
              (workspaceIdentity !== undefined &&
                error.identities.some((identity) => sameDirectory(identity, workspaceIdentity)));
            if (!couldBelong) continue;
            // An incoherent observation is not merely an unreadable cwd: do not
            // fall back to markers or send a signal from a potentially mixed pair.
            let current: LinuxProcess | undefined;
            try {
              current = await this.inspection.readIdentity(item.pid);
            } catch (recheck) {
              if (hasExited(recheck)) continue;
              throw verificationError();
            }
            if (current !== undefined && (current.start !== item.start || !stillRunning(current)))
              continue;
            unresolvedCwd.set(item.pid, item.start);
            throw new RunnerError(
              "upstream",
              "Workspace cwd could not be verified because a possible member's path and identity disagree.",
            );
          }
          if (foreign) {
            if (pending) throw foreignWorkspaceGroup();
            continue;
          }
          if (
            !pending &&
            !restoredHere &&
            !recordedGroup &&
            !trackedLineage &&
            !unverified.has(item.pid)
          ) {
            // An unreadable cwd only brings another process into scope when
            // its effective UID matches the runner.
            const uid = await this.inspectLive(item, () => this.inspection.readUid(item.pid));
            if (uid === undefined) continue;
            const runnerUid = process.geteuid?.();
            if (runnerUid === undefined) throw verificationError();
            if (uid !== runnerUid) continue;
            uidFallback = true;
          }
        }
        if (observed && inWorkspacePath(physical, observed.directory)) {
          const cwd = observed;
          try {
            matchedCwd =
              (await this.inspectLive(item, () => {
                if (!cwd.identity) throw verificationError();
                return observedCwdInside(physical, cwd, true);
              })) === true;
          } catch (error) {
            if (foreign) throw foreignWorkspaceGroup();
            unresolvedCwd.set(item.pid, item.start);
            throw error;
          }
          if (matchedCwd && foreign) throw foreignWorkspaceGroup();
        }
        if (foreign) {
          if (pending) {
            if (observed?.identity === undefined && observed?.outsideByPath !== true)
              throw foreignWorkspaceGroup();
            // A stable outside observation resolves the specific stale cwd
            // suspicion; the other workspace's process remains untouched.
            unresolvedCwd.delete(item.pid);
          }
          continue;
        }
        // A readable cwd outside is not by itself sufficient even for
        // tracked ancestry. A recorded group can justify marker verification;
        // ancestry-only candidates are reported, not inspected or signaled.
        if (observed && !matchedCwd && !recordedGroup) {
          if (knownHere) {
            if ((await this.recheckSessionIdentity(item.pid, item.start)) === undefined) continue;
            throw verificationError();
          }
          if (pending) {
            if (observed.identity === undefined && observed.outsideByPath !== true)
              throw verificationError();
            unresolvedCwd.delete(item.pid);
          }
          if (trackedLineage || unverified.has(item.pid)) {
            skippedOutsideWorkspace.add(`${item.pid}:${item.start}`);
          }
          continue;
        }
        if (
          !matchedCwd &&
          !trackedLineage &&
          !restoredHere &&
          !unverified.has(item.pid) &&
          !uidFallback &&
          !recordedGroup &&
          !pending
        )
          continue;
      }
      const currentIdentity = () =>
        this.inspectLive(item, async () => {
          const identity = await this.inspection.readIdentity(item.pid);
          if (identity === undefined) throw verificationError();
          return identity;
        });
      // Recheck before opening environ, and again before recording membership.
      const before = await currentIdentity();
      if (before?.start !== item.start || !stillRunning(before)) {
        unresolvedCwd.delete(item.pid);
        continue;
      }
      const independentlyVerified =
        trackedLineage || matchedCwd || (verifiedGroup && before.pgrp === item.pgrp);
      if (independentlyVerified) confirmed.set(item.pid, item.start);
      const environment = await this.inspectLive(item, () =>
        this.inspection.readEnvironment(item.pid),
      );
      if (environment === undefined) {
        unresolvedCwd.delete(item.pid);
        continue;
      }
      const current = await currentIdentity();
      if (current?.start !== item.start || !stillRunning(current)) {
        unresolvedCwd.delete(item.pid);
        continue;
      }
      if (this.isForeignGroup(workspace, current.pgrp)) throw foreignWorkspaceGroup();

      const marker = parseMarkers(environment);
      const owner =
        marker.session === undefined ? undefined : this.workspaceOwners.get(marker.session);
      const hasMatchingMarker = marker.workspace === workspace || owner === workspace;
      if (uidFallback && !hasMatchingMarker) continue;
      if (
        (marker.workspace !== undefined && marker.workspace !== workspace) ||
        (owner !== undefined && owner !== workspace) ||
        (marker.workspace === undefined && marker.session !== undefined && owner === undefined) ||
        (!independentlyVerified && !hasMatchingMarker)
      )
        throw verificationError();

      unresolvedCwd.delete(item.pid);
      skippedOutsideWorkspace.delete(`${item.pid}:${item.start}`);
      verifiedStops.set(item.pid, item.start);
      confirmed.set(item.pid, item.start);
      starts.set(item.pid, item.start);
    }
    if (unresolvedCwd.size > 0) throw verificationError();
    // Workspace-wide delivery is per verified identity. A group may include
    // processes whose environments were not verified.
    return { pids: [...starts.keys()].sort((a, b) => a - b), groups: [], starts };
  }

  async alive(sessionId: string, worktree: string): Promise<number[]> {
    if (!this.restored) await this.ready;
    // An exact recovered group may be read even while it fences mutations.
    this.requireNoStartFence(worktree, false);
    const { pids } = await this.find(sessionId, worktree);
    if (pids.length === 0) {
      for (const failed of this.failedStarts.get(workspaceKey(worktree)) ?? []) {
        if (failed.session === sessionId && (await this.failedStartState(failed)) !== "gone")
          throw verificationError();
      }
      for (const [group, start] of this.tracked.get(sessionId) ?? []) {
        if (
          start !== undefined &&
          this.recovered.get(group) === start &&
          (await this.observeGroup(group, start)) !== "gone"
        )
          throw verificationError();
      }
    }
    return pids;
  }

  async stopAll(
    sessionId: string,
    worktree: string,
    options: { graceMs?: number } = {},
  ): Promise<{ stopped: number }> {
    if (!this.restored) await this.ready;
    // In-process starts still have their exact process identity available to
    // the regular verified stop. A restart-only fence has no such proof.
    this.requireNoStartFence(worktree, false);
    checkSessionId(sessionId);
    const workspace = workspaceKey(worktree);
    const owner = this.workspaceOwners.get(sessionId);
    if (owner !== undefined && owner !== workspace) {
      throw new RunnerError("conflict", "The session belongs to another workspace.");
    }
    const grace = options.graceMs ?? 5000;
    if (!Number.isSafeInteger(grace) || grace < 0) {
      throw new RunnerError("invalid_input", "The process grace period is invalid.");
    }
    const admission = this.admissions.get(sessionId) ?? newAdmission();
    const cleanup = admission.cleanups.get(workspace) ?? {
      cleaning: undefined,
      confirmed: new Map<number, string>(),
      unresolvedCwd: new Map<number, string>(),
    };
    if (cleanup.cleaning !== undefined) return cleanup.cleaning;
    admission.cleanups.set(workspace, cleanup);
    this.admissions.set(sessionId, admission);
    admission.closed = true;
    cleanup.cleaning = (async () => {
      try {
        const result = await this.stopSelection(
          () => this.find(sessionId, worktree, undefined, cleanup),
          grace,
          cleanup.confirmed,
        );
        if (this.failedStarts.has(workspace)) {
          await this.releaseAbsentStarts(workspace, sessionId);
          if (
            [...(this.failedStarts.get(workspace) ?? [])].some((item) => item.session === sessionId)
          )
            throw verificationError();
        }
        if (owner === workspace || admission.cleanups.size === 1)
          await this.forgetTracked(sessionId);
        admission.cleanups.delete(workspace);
        // A later stop for another worktree cannot reopen a failed session cleanup.
        if (admission.cleanups.size === 0) this.admissions.delete(sessionId);
        return result;
      } finally {
        cleanup.cleaning = undefined;
      }
    })();
    return cleanup.cleaning;
  }

  /** Stop and verify all commands for a workspace before its queued removal. */
  async stopWorkspace(worktree: string): Promise<{ skippedOutsideWorkspace: number }> {
    if (process.platform !== "linux") throw unsupportedWorkspace();
    if (!this.restored) await this.ready;
    const workspace = workspaceKey(worktree);
    this.requireNoStartFence(worktree, false);
    const admission = this.workspaceAdmission(workspace);
    admission.closed = true;
    const { confirmed } = admission;
    const observe = () => this.find(undefined, worktree, admission);
    let signalDelivered = false;
    try {
      await this.stopSelection(
        observe,
        5000,
        confirmed,
        (item) => {
          if (this.isForeignGroup(workspace, item.pgrp)) throw foreignWorkspaceGroup();
        },
        () => {
          signalDelivered = true;
        },
      );
      if ((await observe()).pids.length > 0) {
        throw new RunnerError("upstream", "Some processes of the workspace did not stop.");
      }
      if (this.failedStarts.has(workspace)) await this.releaseAbsentStarts(workspace);
      this.requireNoStartFence(worktree);
    } catch (error) {
      if (!signalDelivered) throw error;
      if (error instanceof RunnerError) {
        throw new RunnerError(
          error.error.code,
          `${error.error.message} Workspace commands remain blocked until cleanup is verified.`,
        );
      }
      throw new RunnerError(
        "upstream",
        "Workspace cleanup could not be verified. Workspace commands remain blocked until cleanup is verified.",
      );
    }
    for (const [session, owner] of this.workspaceOwners) {
      if (owner === workspace) {
        await this.forgetTracked(session, true);
        this.workspaceOwners.delete(session);
        const sessionAdmission = this.admissions.get(session);
        sessionAdmission?.cleanups.delete(workspace);
        if (!sessionAdmission?.cleanups.size) this.admissions.delete(session);
      }
    }
    for (const [session, sessionAdmission] of this.admissions) {
      if (sessionAdmission.cleanups.delete(workspace) && sessionAdmission.cleanups.size === 0) {
        this.admissions.delete(session);
      }
    }
    this.workspaceAdmissions.delete(workspace);
    return { skippedOutsideWorkspace: admission.skippedOutsideWorkspace.size };
  }

  private async stopSelection(
    inspect: () => Promise<Selection>,
    grace: number,
    confirmed: Map<number, string>,
    beforeSignal?: (item: LinuxProcess) => void,
    afterSignal?: () => void,
  ): Promise<{ stopped: number }> {
    const stopped = new Set<number>();
    const terms = new Set<string>();
    const signaledGroups = new Set<number>();
    const observe = async () => {
      const found = await inspect();
      const live =
        found.verifiedLive ??
        retainProcessIdentities(confirmed, found.starts, (pid) =>
          this.operations.readIdentity(pid),
        );
      if (found.verifiedLive !== undefined) {
        for (const [pid, start] of found.starts) confirmed.set(pid, start);
      }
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
      const starts = new Map(selected.map(({ pid, start }) => [pid, start]));
      const sent = sendLinuxSelection(
        selected,
        groups,
        (pid) => {
          const current = this.operations.readIdentity(pid);
          if (current && current.start === starts.get(pid)) beforeSignal?.(current);
          return current;
        },
        (target) => {
          const delivered = this.operations.signal(target, value);
          if (delivered) {
            afterSignal?.();
            if (target < 0 && value === "SIGTERM") signaledGroups.add(-target);
          }
          return delivered;
        },
      );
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
