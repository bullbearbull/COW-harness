import { execFile } from "node:child_process";
import { lstat, mkdir, rm } from "node:fs/promises";
import { devNull } from "node:os";
import path from "node:path";
import { errorCode, RunnerError } from "./errors.js";

export interface WorkspacesOptions {
  root: string;
  git?: string;
  identity?: { name: string; email: string };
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

function validateBranch(branch: string) {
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
  opts?: { maxBuffer?: number; allowTruncated?: boolean },
) {
  return new Promise<GitExecution>((resolve, reject) => {
    execFile(
      program,
      [
        "-c",
        `core.hooksPath=${devNull}`,
        "-c",
        "core.fsmonitor=false",
        "-c",
        "commit.gpgsign=false",
        "--no-pager",
        "--literal-pathspecs",
        ...args,
      ],
      {
        cwd,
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
        if (!error) {
          resolve({ stdout, truncated: false });
        } else if (
          opts?.allowTruncated &&
          errorCode(error) === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER"
        ) {
          resolve({ stdout, truncated: true });
        } else {
          reject(new RunnerError("upstream", "The workspace Git operation failed."));
        }
      },
    );
  });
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

  constructor(options: WorkspacesOptions) {
    if (!path.isAbsolute(options.root)) {
      throw new RunnerError("invalid_input", "The workspace root must be absolute.");
    }
    this.root = options.root;
    this.program = options.git ?? "git";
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

  private async checkedIssue(issueId: string, create = false) {
    const target = this.issuePath(issueId);
    for (const entry of [this.root, path.join(this.root, "issues"), target]) {
      if (!(await exists(entry))) {
        if (!create) return false;
        try {
          await mkdir(entry, { recursive: entry === this.root });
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
    },
  ) {
    return execute(this.program, cwd, this.homePath(issueId), args, options);
  }

  async runWorktreeGit(
    issueId: string,
    args: string[],
    options?: { maxBuffer?: number; allowTruncated?: boolean },
  ): Promise<GitExecution> {
    return this.git(issueId, await this.requireWorktree(issueId), args, options);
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

  async prepareBranch(input: { issueId: string; branch: string; start: string }): Promise<{
    path: string;
    head: string;
    created: boolean;
  }> {
    const { issueId, branch, start } = input;
    validateBranch(branch);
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
      const current = await this.status(issueId);
      if (current.branch !== branch) {
        throw new RunnerError("conflict", "The worktree is on another branch.");
      }
      if (!current.clean) {
        throw new RunnerError("conflict", "The worktree has uncommitted changes.");
      }
      if (current.head !== start) {
        await this.runWorktreeGit(issueId, ["reset", "--hard", start]);
      }
      return { path: work, head: start, created: false };
    }

    const ref = `refs/heads/${branch}`;
    const { stdout: refs } = await this.git(issueId, repo, [
      "for-each-ref",
      "--format=%(refname)",
      ref,
    ]);
    if (refs.toString().split("\n").includes(ref)) {
      await this.git(issueId, repo, ["branch", "-f", branch, start]);
      await this.git(issueId, repo, ["worktree", "add", work, branch]);
    } else {
      await this.git(issueId, repo, ["worktree", "add", "-b", branch, work, start]);
    }
    return { path: work, head: start, created: true };
  }

  async status(issueId: string, includeIgnored = false): Promise<WorktreeStatus> {
    const { stdout } = await this.runWorktreeGit(issueId, [
      ...(includeIgnored ? ["--no-optional-locks"] : []),
      "status",
      ...(includeIgnored ? ["--ignored"] : []),
      "--porcelain=v2",
      "-z",
      "--untracked-files=all",
      "--branch",
    ]);
    return parseStatus(stdout);
  }

  async discardChanges(issueId: string): Promise<string[]> {
    const { changed } = await this.status(issueId);
    await this.runWorktreeGit(issueId, ["reset", "--hard", "HEAD"]);
    await this.runWorktreeGit(issueId, ["clean", "-fd"]);
    return changed.map((entry) => entry.path);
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

  async workspaceForRemoval(issueId: string): Promise<string> {
    const worktree = this.worktreePath(issueId);
    // Refuse linked issue paths before any process discovery follows a cwd.
    if (await this.checkedIssue(issueId)) await exists(worktree);
    return worktree;
  }

  async remove(issueId: string): Promise<void> {
    const target = this.issuePath(issueId);
    if (!(await this.checkedIssue(issueId))) return;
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
