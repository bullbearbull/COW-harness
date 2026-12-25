import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import {
  link,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  rmdir,
} from "node:fs/promises";
import { devNull } from "node:os";
import path from "node:path";
import { errorCode, RunnerError } from "./errors.js";
import {
  isGeneration,
  isRunnerSessionId,
  type PreparationState,
  type SessionGeneration,
  validateGeneration,
} from "./generation.js";
import { isInside } from "./paths.js";

export interface WorkspacesOptions {
  root: string;
  git?: string;
  guardedGitTimeoutMs?: number;
  identity?: { name: string; email: string };
}

export interface PreparedWorktree {
  path: string;
  head: string;
  created: boolean;
  generation: string;
}

export interface WorktreeStatus {
  branch: string | null;
  head: string;
  clean: boolean;
  changed: {
    path: string;
    kind: "modified" | "added" | "deleted" | "renamed" | "untracked" | "conflicted";
  }[];
}

interface GenerationRecord {
  generation: string;
  sessionId?: string;
  prepareComplete?: boolean;
  issueIdentity?: string;
  worktreeIdentity?: string;
}

interface StoredGeneration {
  record: GenerationRecord;
  source: "state" | "legacy";
}

export type InterruptedPreparation =
  | { state: "absent" | "complete" | "unknown" }
  | { state: "pending"; generation: string };

interface PreparationSeal {
  version: 1;
  issueId: string;
  sessionId: string;
  generation: string | null;
}

interface ExistingWorkspaceStatus extends WorktreeStatus {
  worktreeMissing?: never;
  generation?: string;
  sessionId?: string;
  prepareComplete?: boolean;
}

export interface PendingWorkspaceStatus {
  worktreeMissing: true;
  generation: string;
  sessionId: string;
  prepareComplete: false;
  branch?: never;
  head?: never;
  clean?: never;
  changed?: never;
}

export interface IncompleteWorkspaceStatus extends Omit<PendingWorkspaceStatus, "prepareComplete"> {
  prepareComplete: true;
  incomplete: true;
}

export type WorkspaceStatus =
  | ExistingWorkspaceStatus
  | PendingWorkspaceStatus
  | IncompleteWorkspaceStatus;

const MAX_GENERATION_BYTES = 384;
const fileIdentityPattern = /^[0-9]{1,20}:[0-9]{1,20}:-?[0-9]{1,25}$/u;

function isFileIdentity(value: unknown): value is string {
  return typeof value === "string" && fileIdentityPattern.test(value);
}

async function directoryIdentity(directory: string): Promise<string | undefined> {
  try {
    const info = await lstat(directory, { bigint: true });
    if (!info.isDirectory()) {
      throw new RunnerError("forbidden", "A workspace directory is not a real directory.");
    }
    return `${info.dev}:${info.ino}:${info.birthtimeNs}`;
  } catch (error) {
    if (errorCode(error) === "ENOENT") return undefined;
    throw error;
  }
}

function staleGeneration() {
  return new RunnerError("conflict", "The workspace generation has changed; nothing was removed.");
}

function parseGenerationRecord(raw: string): GenerationRecord {
  if (!raw.endsWith("\n")) throw new Error("Incomplete generation record.");
  const line = raw.slice(0, -1);
  // Preserve guarded removals using an original token written by an older runner.
  if (isGeneration(line)) return { generation: line };
  const data: unknown = JSON.parse(line);
  if (
    typeof data !== "object" ||
    data === null ||
    !("generation" in data) ||
    !isGeneration(data.generation) ||
    ("sessionId" in data && !isRunnerSessionId(data.sessionId)) ||
    ("issueIdentity" in data && !isFileIdentity(data.issueIdentity)) ||
    ("worktreeIdentity" in data &&
      (!isFileIdentity(data.worktreeIdentity) || !("issueIdentity" in data))) ||
    ("prepareComplete" in data &&
      (typeof data.prepareComplete !== "boolean" ||
        !("sessionId" in data) ||
        !isRunnerSessionId(data.sessionId)))
  )
    throw new Error("Invalid generation record.");
  const record: GenerationRecord = { generation: data.generation };
  if ("sessionId" in data && isRunnerSessionId(data.sessionId)) record.sessionId = data.sessionId;
  if ("prepareComplete" in data && typeof data.prepareComplete === "boolean")
    record.prepareComplete = data.prepareComplete;
  if ("issueIdentity" in data && isFileIdentity(data.issueIdentity))
    record.issueIdentity = data.issueIdentity;
  if ("worktreeIdentity" in data && isFileIdentity(data.worktreeIdentity))
    record.worktreeIdentity = data.worktreeIdentity;
  return record;
}

export interface GitExecution {
  stdout: Buffer;
  truncated: boolean;
}

const issuePattern = /^iss_[0-9A-Za-z]{1,64}$/;
const shaPattern = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const defaultIdentity = { name: "COW Worker", email: "worker@cow.invalid" };

export function validateSha(sha: string) {
  if (!shaPattern.test(sha)) {
    throw new RunnerError("invalid_input", "A full lowercase commit hash is required.");
  }
}

export function validateBranch(branch: string) {
  // Check each ref component as well as the name as a whole, before giving
  // caller-controlled text to any Git subcommand.
  const components = branch.split("/");
  if (
    !branch ||
    branch.length > 255 ||
    /[\s\p{Cc}~^:?*[\\]/u.test(branch) ||
    branch.includes("..") ||
    branch.includes("@{") ||
    branch === "@" ||
    branch.startsWith("-") ||
    branch.endsWith(".") ||
    components.some((part) => !part || part.startsWith(".") || part.endsWith(".lock"))
  ) {
    throw new RunnerError("invalid_input", "The branch name is invalid.");
  }
}

async function exists(target: string): Promise<boolean> {
  try {
    const entry = await lstat(target);
    if (!entry.isDirectory() || entry.isSymbolicLink()) {
      throw new RunnerError("forbidden", "A workspace directory is not a real directory.");
    }
    return true;
  } catch (error) {
    if (errorCode(error) === "ENOENT") return false;
    throw error;
  }
}

function execute(
  program: string,
  cwd: string,
  home: string,
  args: string[],
  opts?: {
    maxBuffer?: number;
    allowTruncated?: boolean;
    timeoutMs?: number;
    boundWorktree?: boolean;
    checkIgnoreInput?: Buffer;
  },
) {
  return new Promise<GitExecution>((resolve, reject) => {
    const child = execFile(
      program,
      [
        "-c",
        `core.hooksPath=${devNull}`,
        "-c",
        "core.fsmonitor=false",
        "-c",
        "commit.gpgsign=false",
        "--no-pager",
        ...(opts?.checkIgnoreInput === undefined ? ["--literal-pathspecs"] : []),
        ...(opts?.boundWorktree ? [`--work-tree=${cwd}`] : []),
        ...args,
      ],
      {
        cwd,
        ...(opts?.timeoutMs === undefined
          ? {}
          : { timeout: opts.timeoutMs, killSignal: "SIGKILL" as const }),
        encoding: "buffer",
        env: {
          PATH: process.env.PATH ?? "",
          LANG: "C",
          HOME: home,
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: devNull,
          GIT_TERMINAL_PROMPT: "0",
        },
        maxBuffer: opts?.maxBuffer ?? 16 * 1024 * 1024,
      },
      (error, stdout) => {
        if (!error || (opts?.checkIgnoreInput !== undefined && Number(error.code) === 1)) {
          resolve({ stdout, truncated: false });
        } else if (
          opts?.allowTruncated &&
          errorCode(error) === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER"
        ) {
          resolve({ stdout, truncated: true });
        } else if (opts?.timeoutMs !== undefined && error.killed && error.signal === "SIGKILL") {
          reject(
            new RunnerError("timeout", "The guarded workspace Git operation timed out.", true),
          );
        } else {
          reject(new RunnerError("upstream", "The workspace Git operation failed."));
        }
      },
    );
    if (opts?.checkIgnoreInput !== undefined) {
      child.stdin?.on("error", () =>
        reject(new RunnerError("upstream", "Workspace ignore check failed.")),
      );
      child.stdin?.end(opts.checkIgnoreInput);
    }
  });
}

const GUARDED_INDEX = ["ls-files", "-v", "--stage", "-z", "--cached"];
const MAX_GUARDED_SUBMODULES = 128;
const MAX_GUARDED_SUBMODULE_DEPTH = 16;

function unverifiedSubmodule() {
  return new RunnerError(
    "conflict",
    "The initialized workspace submodules could not be verified as clean.",
  );
}

function guardedSubmodulePaths(index: Buffer): string[] {
  if (index.length === 0) return [];
  if (index[index.length - 1] !== 0) throw unverifiedSubmodule();
  const submodules: string[] = [];
  for (let offset = 0; offset < index.length; ) {
    const end = index.indexOf(0, offset);
    const separator = index.indexOf(9, offset);
    if (end < 0 || separator < 0 || separator >= end - 1) throw unverifiedSubmodule();
    // Parse only the ASCII metadata; ordinary filenames need not be UTF-8.
    // -v exposes assume-unchanged as lowercase and skip-worktree as S.
    const prefix = index.subarray(offset, separator).toString("latin1");
    const entry = /^H ([0-7]{6}) (?:[a-f0-9]{40}|[a-f0-9]{64}) 0$/u.exec(prefix);
    if (!entry)
      throw new RunnerError(
        "conflict",
        "The workspace index contains a nonstandard tracked entry.",
      );
    if (entry[1] === "160000") {
      submodules.push(
        new TextDecoder("utf8", { fatal: true, ignoreBOM: true }).decode(
          index.subarray(separator + 1, end),
        ),
      );
    }
    offset = end + 1;
  }
  return submodules;
}

async function initializedWorktree(worktree: string, relative: string, issueDirectory: string) {
  if (
    relative.includes("\\") ||
    relative
      .split("/")
      .some((name) => !name || name === "." || name === ".." || name.toLowerCase() === ".git")
  ) {
    throw unverifiedSubmodule();
  }
  const candidate = path.resolve(worktree, relative);
  if (!isInside(worktree, candidate)) throw unverifiedSubmodule();
  let entry: Awaited<ReturnType<typeof lstat>>;
  try {
    entry = await lstat(candidate);
  } catch (error) {
    if (errorCode(error) === "ENOENT") return undefined;
    throw error;
  }
  if (!entry.isDirectory() || (await realpath(candidate)) !== candidate)
    throw unverifiedSubmodule();
  const gitEntry = path.join(candidate, ".git");
  let metadata: Awaited<ReturnType<typeof lstat>>;
  try {
    metadata = await lstat(gitEntry);
  } catch (error) {
    if (errorCode(error) === "ENOENT" && (await readdir(candidate)).length === 0) return undefined;
    throw error;
  }
  if (metadata.isDirectory()) return candidate;
  if (!metadata.isFile() || metadata.size > 4096) throw unverifiedSubmodule();
  const pointer = /^gitdir: ([^\r\n\0]+)\r?\n?$/u.exec(await readFile(gitEntry, "utf8"))?.[1];
  if (pointer === undefined) throw unverifiedSubmodule();
  const requested = path.resolve(candidate, pointer);
  if (!isInside(issueDirectory, requested) || requested === issueDirectory)
    throw unverifiedSubmodule();
  const actual = await realpath(requested);
  if (!isInside(issueDirectory, actual) || actual === issueDirectory) throw unverifiedSubmodule();
  return candidate;
}

function pathAfter(record: string, fieldCount: number): string {
  let end = -1;
  for (let i = 0; i < fieldCount; i += 1) {
    end = record.indexOf(" ", end + 1);
    if (end < 0) return "";
  }
  return record.slice(end + 1);
}

function parseStatus(stdout: Buffer): WorktreeStatus {
  const result: WorktreeStatus = { branch: null, head: "", clean: true, changed: [] };
  const records = stdout.toString("utf8").split("\0");
  for (let i = 0; i < records.length; i += 1) {
    const record = records[i] ?? "";
    if (record.startsWith("# branch.oid ")) {
      result.head = record.slice("# branch.oid ".length);
    } else if (record.startsWith("# branch.head ")) {
      const name = record.slice("# branch.head ".length);
      result.branch = name === "(detached)" ? null : name;
    } else if (record.startsWith("? ") || record.startsWith("! ")) {
      result.changed.push({ path: record.slice(2), kind: "untracked" });
    } else if (record.startsWith("u ")) {
      result.changed.push({ path: pathAfter(record, 10), kind: "conflicted" });
    } else if (record.startsWith("2 ")) {
      result.changed.push({ path: pathAfter(record, 9), kind: "renamed" });
      i += 1; // The next NUL-terminated record is the former path.
    } else if (record.startsWith("1 ")) {
      const state = record.slice(2, 4);
      const kind = state.includes("D") ? "deleted" : state.includes("A") ? "added" : "modified";
      result.changed.push({ path: pathAfter(record, 8), kind });
    }
  }
  result.clean = result.changed.length === 0;
  return result;
}

export class Workspaces {
  readonly identity: { name: string; email: string };
  private readonly root: string;
  private readonly program: string;
  private readonly guardedGitTimeoutMs: number;

  constructor(options: WorkspacesOptions) {
    if (!path.isAbsolute(options.root)) {
      throw new RunnerError("invalid_input", "The workspace root must be absolute.");
    }
    this.root = options.root;
    this.program = options.git ?? "git";
    this.guardedGitTimeoutMs = options.guardedGitTimeoutMs ?? 4_000;
    this.identity = options.identity ?? defaultIdentity;
  }

  private issuePath(issueId: string) {
    if (!issuePattern.test(issueId)) {
      throw new RunnerError("invalid_input", "The issue identifier is invalid.");
    }
    return path.join(this.root, "issues", issueId);
  }

  repoPath(issueId: string): string {
    return path.join(this.issuePath(issueId), "repo.git");
  }

  worktreePath(issueId: string): string {
    return path.join(this.issuePath(issueId), "work");
  }

  homePath(issueId: string): string {
    return path.join(this.issuePath(issueId), "home");
  }

  private async checkedIssue(
    issueId: string,
    create = false,
    issueCreated?: (identity: string | undefined) => void,
  ) {
    const target = this.issuePath(issueId);
    for (const entry of [this.root, path.join(this.root, "issues"), target]) {
      if (!(await exists(entry))) {
        if (!create) return false;
        try {
          await mkdir(entry, { recursive: entry === this.root });
          if (entry === target && issueCreated !== undefined)
            issueCreated(await directoryIdentity(entry));
        } catch (error) {
          if (errorCode(error) !== "EEXIST") throw error;
        }
        await exists(entry);
      }
    }
    return true;
  }

  private git(
    issueId: string,
    cwd: string,
    args: string[],
    options?: {
      maxBuffer?: number;
      allowTruncated?: boolean;
      timeoutMs?: number;
      boundWorktree?: boolean;
    },
  ) {
    return execute(this.program, cwd, this.homePath(issueId), args, options);
  }

  async runWorktreeGit(
    issueId: string,
    args: string[],
    options?: { maxBuffer?: number; allowTruncated?: boolean; guarded?: boolean },
  ): Promise<GitExecution> {
    const work = await this.requireWorktree(issueId);
    return this.git(issueId, options?.guarded ? await realpath(work) : work, args, {
      ...options,
      ...(options?.guarded ? { timeoutMs: this.guardedGitTimeoutMs, boundWorktree: true } : {}),
    });
  }

  async checkArchiveIgnores(issueId: string, names: readonly string[]): Promise<Buffer> {
    if (!names.length) return Buffer.alloc(0);
    if (names.some((name) => !name.startsWith("./") || name.includes("\0")))
      throw new RunnerError("invalid_input", "Invalid archive ignore query.");
    const work = await this.requireWorktree(issueId);
    return (
      await execute(
        this.program,
        await realpath(work),
        this.homePath(issueId),
        ["check-ignore", "-z", "--stdin"],
        {
          boundWorktree: true,
          timeoutMs: this.guardedGitTimeoutMs,
          maxBuffer: 256 * 1024 * 1024,
          checkIgnoreInput: Buffer.from(names.join("\0") + "\0"),
        },
      )
    ).stdout;
  }

  async requireWorktree(
    issueId: string,
    message = "The workspace worktree does not exist.",
  ): Promise<string> {
    const work = this.worktreePath(issueId);
    if (
      !(await this.checkedIssue(issueId)) ||
      !(await exists(work)) ||
      !(await exists(this.homePath(issueId)))
    ) {
      throw new RunnerError("not_found", message);
    }
    return work;
  }

  async ensureRepo(issueId: string, objectFormat: "sha1" | "sha256"): Promise<string> {
    if (objectFormat !== "sha1" && objectFormat !== "sha256") {
      throw new RunnerError("invalid_input", "The Git object format is invalid.");
    }
    const repo = this.repoPath(issueId);
    const stored = await this.readGeneration(issueId);
    if (
      stored?.record.prepareComplete === false &&
      (!(await this.checkedIssue(issueId)) ||
        !(await this.matchesGenerationDirectory(issueId, stored)))
    )
      throw new RunnerError("conflict", "The previous workspace preparation must be reconciled.");
    await this.checkedIssue(issueId, true);
    const home = this.homePath(issueId);
    if (!(await exists(home))) await mkdir(home, { mode: 0o700 });
    if (!(await exists(repo))) {
      await this.git(issueId, this.issuePath(issueId), [
        "init",
        "--bare",
        `--object-format=${objectFormat}`,
        repo,
      ]);
    }
    const { stdout } = await this.git(issueId, repo, ["rev-parse", "--show-object-format"]);
    if (stdout.toString().trim() !== objectFormat) {
      throw new RunnerError("conflict", "The workspace repository uses another object format.");
    }
    return repo;
  }

  private async requireCommit(issueId: string, sha: string, message: string) {
    validateSha(sha);
    const repo = this.repoPath(issueId);
    if (!(await this.checkedIssue(issueId)) || !(await exists(repo))) {
      throw new RunnerError("not_found", "The workspace repository does not exist.");
    }
    try {
      const { stdout } = await this.git(issueId, repo, ["cat-file", "-t", sha]);
      if (stdout.toString().trim() === "commit") return;
    } catch {
      // Git does not expose a commit at this object ID.
    }
    throw new RunnerError("not_found", message);
  }

  private legacyGenerationMarker(issueId: string): string {
    return path.join(this.issuePath(issueId), ".workspace-generation");
  }

  private async generationStatePath(issueId: string, create = false): Promise<string | undefined> {
    this.issuePath(issueId); // Validate the issue ID before using it in a filename.
    if (!(await exists(this.root))) return undefined;
    const directory = path.join(this.root, ".runner-generations");
    if (!(await exists(directory)) && create) {
      try {
        await mkdir(directory, { mode: 0o700 });
      } catch (error) {
        if (errorCode(error) !== "EEXIST") throw error;
      }
    }
    if (!(await exists(directory))) return undefined;
    const info = await lstat(directory);
    const uid = process.geteuid?.();
    if (!info.isDirectory() || (info.mode & 0o022) !== 0 || (uid !== undefined && info.uid !== uid))
      throw new Error("Unsafe generation state directory.");
    return path.join(directory, `${issueId}.json`);
  }

  private async readGenerationFile(file: string): Promise<GenerationRecord | undefined> {
    try {
      const marker = await open(
        file,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      );
      try {
        const info = await marker.stat();
        if (!info.isFile() || info.size <= 0 || info.size > MAX_GENERATION_BYTES)
          throw new Error("Invalid generation record size.");
        const data = Buffer.alloc(MAX_GENERATION_BYTES + 1);
        const { bytesRead } = await marker.read(data, 0, data.length, 0);
        if (bytesRead !== info.size) throw new Error("Generation record size changed.");
        return parseGenerationRecord(data.subarray(0, bytesRead).toString("utf8"));
      } finally {
        await marker.close();
      }
    } catch (error) {
      if (errorCode(error) === "ENOENT") return undefined;
      throw error;
    }
  }

  private async readGeneration(issueId: string): Promise<StoredGeneration | undefined> {
    try {
      const state = await this.generationStatePath(issueId);
      const record = state === undefined ? undefined : await this.readGenerationFile(state);
      if (record !== undefined) return { record, source: "state" };
      // A legacy marker is inside the issue directory, unlike the central record.
      // Reject non-directories at every ancestor before opening the legacy file.
      if (!(await this.checkedIssue(issueId))) return undefined;
      const legacy = await this.readGenerationFile(this.legacyGenerationMarker(issueId));
      return legacy === undefined ? undefined : { record: legacy, source: "legacy" };
    } catch {
      throw new RunnerError("conflict", "The workspace generation could not be verified.");
    }
  }

  private async saveGeneration(issueId: string, record: GenerationRecord): Promise<void> {
    let pending: string | undefined;
    try {
      const target = await this.generationStatePath(issueId, true);
      if (target === undefined) throw new Error("Missing generation state directory.");
      const temporary = `${target}.${randomUUID()}.tmp`;
      const file = await open(temporary, "wx", 0o600);
      pending = temporary;
      try {
        await file.writeFile(`${JSON.stringify(record)}\n`);
        await file.sync();
      } finally {
        await file.close();
      }
      await rename(pending, target);
      pending = undefined;
      await this.syncGenerationDirectories(target);
    } catch {
      throw new RunnerError("upstream", "The workspace generation could not be saved.");
    } finally {
      if (pending !== undefined) await rm(pending, { force: true }).catch(() => {});
    }
  }

  async requireFreshPreparation(issueId: string, sessionId: string) {
    const stored = await this.readGeneration(issueId).catch(() => {
      throw new RunnerError("upstream", "The workspace generation could not be saved.");
    });
    // External pending records survive directory loss and cannot be replaced.
    if (stored?.record.prepareComplete === false)
      throw new RunnerError("conflict", "The previous workspace preparation must be reconciled.");
    if (await this.isPreparationSealed(issueId, sessionId))
      throw new RunnerError("conflict", "The workspace preparation's session is sealed.");
  }

  private async beginGeneration(issueId: string, sessionId: string): Promise<GenerationRecord> {
    const issueIdentity = await directoryIdentity(this.issuePath(issueId));
    if (issueIdentity === undefined) throw staleGeneration();
    const worktreeIdentity = await directoryIdentity(this.worktreePath(issueId));
    const record = {
      generation: randomUUID(),
      sessionId,
      prepareComplete: false,
      issueIdentity,
      ...(worktreeIdentity === undefined ? {} : { worktreeIdentity }),
    };
    await this.saveGeneration(issueId, record);
    // Remove any predecessor so it cannot become a fallback for a new generation.
    await rm(this.legacyGenerationMarker(issueId), { force: true }).catch(() => {
      throw new RunnerError("upstream", "The previous workspace generation could not be retired.");
    });
    return record;
  }

  private async finishGeneration(issueId: string, record: GenerationRecord): Promise<void> {
    const issueIdentity = await directoryIdentity(this.issuePath(issueId));
    const worktreeIdentity = await directoryIdentity(this.worktreePath(issueId));
    if (issueIdentity !== record.issueIdentity || worktreeIdentity === undefined) {
      throw staleGeneration();
    }
    await this.saveGeneration(issueId, { ...record, prepareComplete: true, worktreeIdentity });
  }

  private async matchesGenerationDirectory(
    issueId: string,
    { record, source }: StoredGeneration,
  ): Promise<boolean> {
    // An older external record cannot prove it belongs to the current directory.
    // An in-issue marker, unlike an external record, is lost with that directory.
    if (record.issueIdentity === undefined) return source === "legacy";
    if (record.issueIdentity !== (await directoryIdentity(this.issuePath(issueId)))) return false;
    if (record.worktreeIdentity !== undefined) {
      const worktree = await directoryIdentity(this.worktreePath(issueId));
      // After an interrupted removal the worktree may already be absent.
      if (worktree !== undefined && worktree !== record.worktreeIdentity) return false;
    }
    return true;
  }

  private async verifyGeneration(
    issueId: string,
    expected: string,
    sessionId?: string,
  ): Promise<StoredGeneration> {
    const stored = await this.readGeneration(issueId);
    if (
      stored?.record.generation !== expected ||
      !(await this.matchesGenerationDirectory(issueId, stored))
    )
      throw staleGeneration();
    const { record } = stored;
    if (record.prepareComplete === false && record.sessionId !== sessionId) {
      throw new RunnerError("conflict", "Only the pending preparation's session can remove it.");
    }
    return stored;
  }

  async preparationState({
    issueId,
    sessionId,
    generation,
  }: Omit<SessionGeneration, "generation"> & { generation?: string }): Promise<PreparationState> {
    try {
      const issueExists = await this.checkedIssue(issueId);
      const stored = await this.readGeneration(issueId);
      if (!issueExists) {
        if (stored === undefined) return "absent";
        if (generation === undefined) return "unknown";
        return this.isOrphanedPreparation(stored, generation, sessionId) ? "present" : "unknown";
      }
      if (stored === undefined) return "unknown";
      if (!(await this.matchesGenerationDirectory(issueId, stored))) return "unknown";
      if (stored.record.sessionId === undefined) return "unknown";
      return stored.record.sessionId === sessionId &&
        (generation === undefined || stored.record.generation === generation)
        ? "present"
        : "absent";
    } catch {
      return "unknown";
    }
  }

  /** Read-only, queue-scoped reconciliation evidence; never reveal another session's generation. */
  async inspectInterruptedPreparation(
    issueId: string,
    sessionId: string,
  ): Promise<InterruptedPreparation> {
    this.issuePath(issueId);
    if (!isRunnerSessionId(sessionId))
      throw new RunnerError("invalid_input", "The session ID is invalid.");
    try {
      const issueExists = await this.checkedIssue(issueId);
      const stored = await this.readGeneration(issueId);
      if (stored === undefined) {
        const worktree = issueExists && (await directoryIdentity(this.worktreePath(issueId)));
        return { state: worktree ? "unknown" : "absent" };
      }
      const { record, source } = stored;
      if (
        source !== "state" ||
        record.issueIdentity === undefined ||
        record.sessionId === undefined ||
        record.prepareComplete === undefined ||
        (issueExists && !(await this.matchesGenerationDirectory(issueId, stored)))
      )
        return { state: "unknown" };
      if (record.sessionId !== sessionId) return { state: "absent" };
      return record.prepareComplete
        ? { state: "complete" }
        : { state: "pending", generation: record.generation };
    } catch {
      return { state: "unknown" };
    }
  }

  private async preparationSealPath(issueId: string, sessionId: string, create = false) {
    if (!isRunnerSessionId(sessionId))
      throw new RunnerError("invalid_input", "The session ID is invalid.");
    const state = await this.generationStatePath(issueId, create);
    return state === undefined
      ? undefined
      : path.join(path.dirname(state), `${issueId}.${sessionId}.sealed.json`);
  }

  private async readPreparationSeal(
    issueId: string,
    sessionId: string,
  ): Promise<PreparationSeal | undefined> {
    try {
      const target = await this.preparationSealPath(issueId, sessionId);
      if (target === undefined) return undefined;
      const fd = await open(
        target,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      );
      try {
        const info = await fd.stat();
        const uid = process.geteuid?.();
        if (
          !info.isFile() ||
          info.size <= 0 ||
          info.size > MAX_GENERATION_BYTES ||
          (info.mode & 0o077) !== 0 ||
          (uid !== undefined && info.uid !== uid)
        )
          throw new Error("Invalid preparation seal file.");
        const buffer = Buffer.alloc(MAX_GENERATION_BYTES + 1);
        const { bytesRead } = await fd.read(buffer, 0, buffer.length, 0);
        if (bytesRead !== info.size) throw new Error("Preparation seal changed while reading.");
        const raw = buffer.subarray(0, bytesRead).toString("utf8");
        const value: unknown = JSON.parse(raw);
        if (
          !raw.endsWith("\n") ||
          value === null ||
          typeof value !== "object" ||
          Object.keys(value).length !== 4 ||
          !("version" in value) ||
          value.version !== 1 ||
          !("issueId" in value) ||
          value.issueId !== issueId ||
          !("sessionId" in value) ||
          value.sessionId !== sessionId ||
          !("generation" in value) ||
          (value.generation !== null && !isGeneration(value.generation))
        )
          throw new Error("Invalid preparation seal.");
        return { version: 1, issueId, sessionId, generation: value.generation };
      } finally {
        await fd.close();
      }
    } catch (error) {
      if (errorCode(error) === "ENOENT") return undefined;
      if (error instanceof RunnerError && error.error.code === "invalid_input") throw error;
      throw new RunnerError("conflict", "The preparation seal could not be verified.");
    }
  }

  /** Existing evidence only; an absent or another session's marker is not a seal. */
  async retiredPreparationSeal(issueId: string, sessionId: string, generation?: string) {
    const seal = await this.readPreparationSeal(issueId, sessionId);
    if (seal === undefined || (generation !== undefined && seal.generation !== generation))
      return undefined;
    if (
      (await this.readGeneration(issueId)) !== undefined ||
      (await this.inspectInterruptedPreparation(issueId, sessionId)).state !== "absent"
    )
      return undefined;
    return seal;
  }

  async isPreparationSealed(issueId: string, sessionId: string, generation?: string) {
    if (generation !== undefined) validateGeneration(generation);
    const seal = await this.readPreparationSeal(issueId, sessionId);
    return seal !== undefined && (generation === undefined || seal.generation === generation);
  }

  async isUnstartedPreparationSealed(issueId: string, sessionId: string) {
    return (await this.readPreparationSeal(issueId, sessionId))?.generation === null;
  }

  private async syncGenerationDirectories(target: string) {
    if (process.platform === "win32") return;
    // The runner root contains the generation-directory entry.
    for (const name of [path.dirname(target), this.root]) {
      const directory = await open(
        name,
        constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
      );
      try {
        await directory.sync();
      } finally {
        await directory.close();
      }
    }
  }

  private async syncPreparationSealDirectory(target: string) {
    try {
      await this.syncGenerationDirectories(target);
    } catch {
      throw new RunnerError("upstream", "The preparation seal could not be saved.");
    }
  }

  /** A successful seal response must also cover durable marker removal. */
  async confirmPreparationRetirement(issueId: string, sessionId: string): Promise<void> {
    const seal = await this.preparationSealPath(issueId, sessionId);
    if (seal === undefined)
      throw new RunnerError("upstream", "The preparation seal could not be saved.");
    await this.syncPreparationSealDirectory(seal);
  }

  /** Caller has verified process absence and serializes all issue admissions. */
  async sealPreparation(issueId: string, sessionId: string, generation?: string): Promise<void> {
    if (generation !== undefined) validateGeneration(generation);
    const target = await this.preparationSealPath(issueId, sessionId, true);
    if (target === undefined)
      throw new RunnerError("upstream", "The preparation seal could not be saved.");
    const expected = generation ?? null;
    const existing = await this.readPreparationSeal(issueId, sessionId);
    if (existing !== undefined) {
      if (existing.generation !== expected) throw staleGeneration();
      await this.syncPreparationSealDirectory(target);
      return;
    }
    const observed = await this.inspectInterruptedPreparation(issueId, sessionId);
    if (
      generation === undefined
        ? observed.state !== "absent"
        : observed.state !== "pending" || observed.generation !== generation
    )
      throw staleGeneration();
    const temporary = `${target}.${randomUUID()}.tmp`;
    let created = false;
    try {
      const fd = await open(temporary, "wx", 0o600);
      created = true;
      try {
        const seal: PreparationSeal = { version: 1, issueId, sessionId, generation: expected };
        await fd.writeFile(`${JSON.stringify(seal)}\n`);
        await fd.sync();
      } finally {
        await fd.close();
      }
      // Atomically publish without overwriting a concurrent or older seal.
      try {
        await link(temporary, target);
      } catch (error) {
        if (errorCode(error) !== "EEXIST") throw error;
        if ((await this.readPreparationSeal(issueId, sessionId))?.generation !== expected)
          throw staleGeneration();
      }
      await this.syncPreparationSealDirectory(target);
    } catch (error) {
      if (error instanceof RunnerError) throw error;
      throw new RunnerError("upstream", "The preparation seal could not be saved.");
    } finally {
      if (created) await rm(temporary, { force: true }).catch(() => {});
    }
  }

  private isOrphanedPreparation(stored: StoredGeneration, generation: string, sessionId: string) {
    const { record, source } = stored;
    return (
      source === "state" &&
      record.issueIdentity !== undefined &&
      record.generation === generation &&
      record.sessionId === sessionId
    );
  }

  /** Retry only an exact generation marker when its issue directory is gone. */
  async isPreparationDirectoryAbsent(issueId: string) {
    return !(await this.checkedIssue(issueId));
  }

  async recoverRemovedPreparation({ issueId, generation, sessionId }: SessionGeneration) {
    if (await this.checkedIssue(issueId)) return false;
    const stored = await this.readGeneration(issueId);
    if (stored === undefined) return false;
    if (!this.isOrphanedPreparation(stored, generation, sessionId)) throw staleGeneration();
    if (await this.checkedIssue(issueId)) throw staleGeneration();
    // The issue queue prevents another request from preparing between checks.
    // This path never touches the issue directory or process state.
    await this.discardGeneration(issueId).catch(() => {
      throw new RunnerError("upstream", "The workspace generation could not be removed.");
    });
    return true;
  }

  async requirePreparationOwner(scope: SessionGeneration): Promise<void> {
    const { issueId, sessionId, generation } = scope;
    if (!(await this.checkedIssue(issueId))) throw staleGeneration();
    const { record } = await this.verifyGeneration(issueId, generation, sessionId);
    // Guarded workspace removal also supports legacy/completed worktrees;
    // cancelling a preparation never accepts an ownerless or different lease.
    if (record.sessionId !== sessionId) {
      throw new RunnerError("conflict", "Only the preparation's session can cancel it.");
    }
  }

  private async discardGeneration(issueId: string): Promise<void> {
    const state = await this.generationStatePath(issueId);
    if (state !== undefined) await rm(state, { force: true });
  }

  /** Reserve the new seed's generation before its first destination write. */
  async beginBundlePreparation(issueId: string, sessionId: string): Promise<string> {
    if (!isRunnerSessionId(sessionId))
      throw new RunnerError("invalid_input", "The session ID is invalid.");
    await this.requireFreshPreparation(issueId, sessionId);
    let createdIdentity: string | undefined;
    await this.checkedIssue(issueId, true, (identity) => {
      createdIdentity = identity;
    });
    if (await directoryIdentity(this.worktreePath(issueId))) throw staleGeneration();
    try {
      return (await this.beginGeneration(issueId, sessionId)).generation;
    } catch (error) {
      const target = this.issuePath(issueId);
      if (createdIdentity !== undefined) {
        try {
          if (
            (await directoryIdentity(target)) === createdIdentity &&
            (await this.readGeneration(issueId)) === undefined
          )
            await rmdir(target); // Never remove files or a predecessor's directory.
        } catch {
          // Keep the safe original error. A published pending generation remains recoverable.
        }
      }
      throw error;
    }
  }

  async prepareBranch(
    input: { issueId: string; sessionId: string; branch: string; start: string },
    pending?: string,
  ): Promise<PreparedWorktree> {
    const { issueId, sessionId, branch, start } = input;
    if (!isRunnerSessionId(sessionId))
      throw new RunnerError("invalid_input", "The session ID is invalid.");
    validateBranch(branch);
    if (pending === undefined) await this.requireFreshPreparation(issueId, sessionId);
    else if (await this.isPreparationSealed(issueId, sessionId)) throw staleGeneration();
    await this.requireCommit(
      issueId,
      start,
      "The start commit is not in the workspace repository.",
    );

    const repo = this.repoPath(issueId);
    const work = this.worktreePath(issueId);
    const home = this.homePath(issueId);
    if (!(await exists(home))) await mkdir(home, { mode: 0o700 });
    if (await exists(work)) {
      if (pending !== undefined) throw staleGeneration();
      const current = await this.status(issueId);
      if (current.branch !== branch) {
        throw new RunnerError("conflict", "The worktree is on another branch.");
      }
      if (!current.clean) {
        throw new RunnerError("conflict", "The worktree has uncommitted changes.");
      }
      // Invalidate stale removals before any Git mutation, even if that
      // mutation later fails or its response is lost.
      const record = await this.beginGeneration(issueId, sessionId);
      if (current.head !== start) {
        await this.runWorktreeGit(issueId, ["reset", "--hard", start]);
      }
      await this.finishGeneration(issueId, record);
      return { path: work, head: start, created: false, generation: record.generation };
    }

    const ref = `refs/heads/${branch}`;
    const { stdout: refs } = await this.git(issueId, repo, [
      "for-each-ref",
      "--format=%(refname)",
      ref,
    ]);
    const record =
      pending === undefined
        ? await this.beginGeneration(issueId, sessionId)
        : (await this.verifyGeneration(issueId, pending, sessionId)).record;
    if (
      pending !== undefined &&
      (record.prepareComplete !== false || record.worktreeIdentity !== undefined)
    )
      throw staleGeneration();
    if (refs.toString().split("\n").includes(ref)) {
      await this.git(issueId, repo, ["branch", "-f", branch, start]);
      await this.git(issueId, repo, ["worktree", "add", work, branch]);
    } else {
      await this.git(issueId, repo, ["worktree", "add", "-b", branch, work, start]);
    }
    await this.finishGeneration(issueId, record);
    return { path: work, head: start, created: true, generation: record.generation };
  }

  async status(
    issueId: string,
    includeIgnored = false,
    attestIndex = includeIgnored,
  ): Promise<WorktreeStatus> {
    return this.readWorktreeStatus(issueId, includeIgnored, attestIndex);
  }

  private async readWorktreeStatus(
    issueId: string,
    includeIgnored: boolean,
    enforceCleanIndex: boolean,
  ) {
    let submodules: string[] = [];
    if (enforceCleanIndex) {
      // A clean status alone is insufficient if Git is told not to inspect
      // some tracked paths. NUL-delimit so path content cannot forge a tag.
      const { stdout: indexed } = await this.runWorktreeGit(issueId, GUARDED_INDEX, {
        guarded: true,
      });
      try {
        submodules = guardedSubmodulePaths(indexed);
      } catch (error) {
        if (error instanceof RunnerError) throw error;
        throw unverifiedSubmodule();
      }
    }
    if (submodules.length !== 0) await this.verifyGuardedSubmodules(issueId, submodules);
    const { stdout } = await this.runWorktreeGit(
      issueId,
      [
        ...(includeIgnored ? ["--no-optional-locks"] : []),
        "status",
        ...(includeIgnored ? ["--ignored", "--ignore-submodules=none"] : []),
        "--porcelain=v2",
        "-z",
        "--untracked-files=all",
        "--branch",
      ],
      { guarded: includeIgnored },
    );
    return parseStatus(stdout);
  }

  private async verifyGuardedSubmodules(issueId: string, paths: string[]): Promise<void> {
    const deadline = performance.now() + this.guardedGitTimeoutMs;
    const timeRemaining = () => {
      const remaining = Math.floor(deadline - performance.now());
      if (remaining <= 0)
        throw new RunnerError(
          "timeout",
          "The guarded workspace submodule verification timed out.",
          true,
        );
      return remaining;
    };
    let visited = 0;
    const seen = new Set<string>();
    try {
      const root = await realpath(await this.requireWorktree(issueId));
      const issueDirectory = await realpath(this.issuePath(issueId));
      const visit = async (worktree: string, entries: string[], depth: number): Promise<void> => {
        for (const entry of entries) {
          timeRemaining();
          if (++visited > MAX_GUARDED_SUBMODULES || depth > MAX_GUARDED_SUBMODULE_DEPTH)
            throw unverifiedSubmodule();
          const child = await initializedWorktree(worktree, entry, issueDirectory);
          if (child === undefined) continue;
          if (seen.has(child)) throw unverifiedSubmodule();
          seen.add(child);
          const { stdout: index } = await this.git(issueId, child, GUARDED_INDEX, {
            timeoutMs: timeRemaining(),
            boundWorktree: true,
          });
          await visit(child, guardedSubmodulePaths(index), depth + 1);
          const { stdout: status } = await this.git(
            issueId,
            child,
            [
              "--no-optional-locks",
              "status",
              "--ignored",
              "--ignore-submodules=none",
              "--porcelain=v2",
              "-z",
              "--untracked-files=all",
            ],
            { timeoutMs: timeRemaining(), boundWorktree: true },
          );
          // Without --branch the only acceptable result is empty. Unknown or
          // malformed output cannot be mistaken for proof of a clean child.
          if (status.length !== 0) throw unverifiedSubmodule();
        }
      };
      await visit(root, paths, 1);
      timeRemaining();
    } catch (error) {
      if (error instanceof RunnerError && error.error.code === "timeout") throw error;
      throw unverifiedSubmodule();
    }
  }

  async requireBundleOwner(issueId: string, generation: string, sessionId: string) {
    await this.requireWorktree(issueId);
    const { record } = await this.verifyGeneration(issueId, generation, sessionId);
    if (record.sessionId !== sessionId || record.prepareComplete !== true) throw staleGeneration();
  }

  /** Do not turn a malformed, pending or stale generation into a legacy workspace. */
  async compatibilityCleanupOwner(
    issueId: string,
  ): Promise<{ sessionId: string; generation: string } | null> {
    await this.requireWorktree(issueId);
    const stored = await this.readGeneration(issueId);
    if (stored === undefined) return null;
    const { record, source } = stored;
    if (!(await this.matchesGenerationDirectory(issueId, stored))) throw staleGeneration();
    if (record.sessionId === undefined && source === "legacy") return null;
    if (
      record.sessionId === undefined ||
      record.prepareComplete !== true ||
      (source === "state" && record.worktreeIdentity === undefined)
    ) {
      throw staleGeneration();
    }
    return { sessionId: record.sessionId, generation: record.generation };
  }

  withBundleStorage<T>(use: (root: string, git: string) => Promise<T>): Promise<T> {
    return use(this.root, this.program);
  }

  async commandGeneration(issueId: string): Promise<string | null> {
    const recovery = () =>
      new RunnerError(
        "conflict",
        "The workspace generation could not be verified. Recover the pending preparation or clean up the workspace before running commands.",
      );
    const stored = await this.readGeneration(issueId).catch((error: unknown) => {
      if (error instanceof RunnerError && error.error.code === "conflict") throw recovery();
      throw error;
    });
    if (stored === undefined) return null; // A legacy, unguarded workspace.
    if (!(await this.matchesGenerationDirectory(issueId, stored))) throw recovery();
    if (stored.record.prepareComplete === false) throw recovery();
    return stored.record.generation;
  }

  async statusWithGeneration(
    issueId: string,
    includeIgnored = false,
    attestIndex = includeIgnored,
  ): Promise<WorkspaceStatus> {
    // Preserve checked parent directories and do not run Git when there is no worktree.
    const worktreeMissing =
      (await this.checkedIssue(issueId)) &&
      (await directoryIdentity(this.worktreePath(issueId))) === undefined;
    const status = worktreeMissing
      ? undefined
      : await this.status(issueId, includeIgnored, attestIndex);
    const stored = await this.readGeneration(issueId).catch((error: unknown) => {
      if (error instanceof RunnerError && error.error.code === "conflict") return undefined;
      throw error;
    });
    const verified =
      stored !== undefined && (await this.matchesGenerationDirectory(issueId, stored))
        ? stored.record
        : undefined;
    if (status === undefined) {
      if (
        verified?.prepareComplete === false &&
        verified.sessionId !== undefined &&
        verified.issueIdentity !== undefined &&
        verified.worktreeIdentity === undefined
      ) {
        return {
          worktreeMissing: true,
          generation: verified.generation,
          sessionId: verified.sessionId,
          prepareComplete: false,
        };
      }
      if (verified?.prepareComplete === true && verified.sessionId !== undefined) {
        return {
          worktreeMissing: true,
          incomplete: true,
          generation: verified.generation,
          sessionId: verified.sessionId,
          prepareComplete: true,
        };
      }
      throw new RunnerError("not_found", "The workspace worktree does not exist.");
    }
    if (verified === undefined) return status;
    const { generation, sessionId, prepareComplete } = verified;
    return {
      ...status,
      generation,
      ...(sessionId === undefined ? {} : { sessionId }),
      prepareComplete: prepareComplete === true,
    };
  }

  async discardChanges(issueId: string, includeIgnored = false): Promise<string[]> {
    // Before reset this is a report, not an index attestation. In particular,
    // a merge conflict has non-zero index stages that reset is meant to clear.
    const { changed } = await this.readWorktreeStatus(issueId, includeIgnored, false);
    const options = { guarded: includeIgnored };
    await this.runWorktreeGit(issueId, ["reset", "--hard", "HEAD"], options);
    await this.runWorktreeGit(issueId, ["clean", includeIgnored ? "-fdx" : "-fd"], options);
    if (includeIgnored) {
      await this.cleanNestedOutputs(issueId);
      if (!(await this.status(issueId, true)).clean)
        throw new RunnerError("conflict", "The scoped workspace still contains changes.");
    }
    return changed.map((entry) => entry.path);
  }

  private async cleanNestedOutputs(issueId: string) {
    const work = await realpath(await this.requireWorktree(issueId));
    const { changed } = await this.readWorktreeStatus(issueId, true, false);
    for (const entry of changed) {
      if (entry.kind !== "untracked") continue;
      const relative = entry.path.replace(/\/$/u, "");
      const candidate = path.resolve(work, relative);
      if (!isInside(work, candidate) || candidate === work) continue;
      const actual = await realpath(candidate);
      if (actual !== candidate || !(await lstat(candidate)).isDirectory()) continue;
      // Only remove ordinary .git directories rooted in this worktree. A
      // linked worktree/gitfile, symlink or tracked gitlink is not disposable.
      const metadata = path.join(candidate, ".git");
      try {
        if (!(await lstat(metadata)).isDirectory() || (await realpath(metadata)) !== metadata)
          continue;
      } catch (error) {
        if (errorCode(error) === "ENOENT") continue;
        throw error;
      }
      const tracked = await this.runWorktreeGit(issueId, ["ls-files", "-z", "--", relative], {
        guarded: true,
      });
      if (tracked.stdout.length !== 0) continue;
      await this.runWorktreeGit(issueId, ["clean", "-ffdx", "--", relative], { guarded: true });
    }
  }

  async resetBranch(issueId: string, sha: string): Promise<void> {
    await this.requireCommit(issueId, sha, "The commit is not in the workspace repository.");
    await this.runWorktreeGit(issueId, ["reset", "--hard", sha]);
    await this.runWorktreeGit(issueId, ["clean", "-fd"]);
  }

  async commitsSince(issueId: string, base: string): Promise<{ sha: string; subject: string }[]> {
    await this.requireCommit(issueId, base, "The base commit is not in the workspace repository.");
    const { stdout } = await this.runWorktreeGit(issueId, [
      "log",
      "--reverse",
      "--format=%H%x00%s",
      `${base}..HEAD`,
    ]);
    return parseLog(stdout);
  }

  async workspaceForRemoval(
    issueId: string,
    generation?: string,
    sessionId?: string,
  ): Promise<string> {
    const worktree = this.worktreePath(issueId);
    if (generation !== undefined) validateGeneration(generation);
    // Refuse linked issue paths before any process discovery follows a cwd.
    if (await this.checkedIssue(issueId)) {
      if (generation !== undefined) await this.verifyGeneration(issueId, generation, sessionId);
      await exists(worktree);
    }
    return worktree;
  }

  async remove(
    issueId: string,
    generation?: string,
    sessionId?: string,
  ): Promise<"checked" | "missing" | "unguarded"> {
    const target = this.issuePath(issueId);
    if (generation !== undefined) validateGeneration(generation);
    if (!(await this.checkedIssue(issueId))) {
      // An ordinary removal is not an exact interrupted-preparation seal.
      // Keep its orphan record available for scoped cancellation or sealing.
      if ((await this.readGeneration(issueId))?.record.prepareComplete === false)
        throw new RunnerError("conflict", "The previous workspace preparation must be reconciled.");
      await this.discardGeneration(issueId).catch(() => {});
      return "missing";
    }
    if (generation !== undefined) {
      const { record, source } = await this.verifyGeneration(issueId, generation, sessionId);
      // Only an in-issue marker needs moving before a partial deletion.
      if (source === "legacy") {
        const issueIdentity = await directoryIdentity(target);
        if (issueIdentity === undefined) throw staleGeneration();
        const worktreeIdentity = await directoryIdentity(this.worktreePath(issueId));
        await this.saveGeneration(issueId, {
          ...record,
          issueIdentity,
          ...(worktreeIdentity === undefined ? {} : { worktreeIdentity }),
        });
      }
    }
    const repo = this.repoPath(issueId);
    if (await exists(repo)) {
      try {
        await this.git(issueId, repo, [
          "worktree",
          "remove",
          "--force",
          this.worktreePath(issueId),
        ]);
      } catch {
        // Removing the whole issue directory also removes the Git metadata.
      }
    }
    await rm(target, { force: true, recursive: true });
    // A leftover pending record must be reconciled by its exact owner before
    // any future preparation can replace it.
    await this.discardGeneration(issueId).catch(() => {});
    return generation === undefined ? "unguarded" : "checked";
  }
}

export function parseLog(stdout: Buffer): { sha: string; subject: string }[] {
  return stdout
    .toString("utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const sep = line.indexOf("\0");
      return { sha: line.slice(0, sep), subject: line.slice(sep + 1) };
    });
}
