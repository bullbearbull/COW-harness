import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { lstat, open, realpath, stat } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { promisify } from "node:util";
import { DiffPreview, MAX_DIFF_FILES, MAX_PATCH_BYTES } from "./diff.js";
import { MergeNoEffectError, PullOpenNoEffectError, RepoHostError } from "./errors.js";
import { validateBranch, validatePullRequestNumber, validateRepo, validateSha } from "./names.js";
import type {
  BranchComparison,
  BranchProtectionStatus,
  PullRequestDiff,
  PullRequestFile,
  PullRequestOpened,
  PullRequestStatus,
  RepoHost,
} from "./types.js";

export interface LocalGitOptions {
  repos: Record<string, string>;
  git?: string;
  identity?: { name: string; email: string };
  /** Limit pull snapshots further for a constrained host. */
  maxPullSnapshotBytes?: number;
}

interface PullRequest {
  head: string;
  base: string;
  title: string;
  body: string;
  state: PullRequestStatus["state"];
  headSha: string;
  mergeSha?: string;
  draft?: true;
}

interface PullSnapshot {
  oid: string | null;
  pulls: PullRequest[];
}

type GitOutput = { stdout: string; code: number; truncated?: boolean };
type FileStatus = BranchComparison["files"][number]["status"];

const invoke = promisify(execFile);
// This ref points to a JSON blob, not a branch or a tracked file.
const PULLS_REF = "refs/cow/pull-requests";
const GIT_OUTPUT_LIMIT = 64 * 1024 * 1024;
const MAX_PATCH_PATHSPEC_BYTES = 64 * 1024;
const REREADS = 8;
const HEAD_CHANGED = "The pull request head changed; nothing was merged.";
const BRANCH_CHANGED = "The branch head is not the approved head; nothing was deleted.";
const LANDED_RECORD_UNFINALIZED =
  "The local merge landed, but its pull request could not be finalized.";
const FILE_STATUS: Readonly<Record<string, FileStatus>> = {
  A: "added",
  D: "removed",
  M: "modified",
  R: "renamed",
  C: "copied",
  T: "changed",
};

function upstream(): RepoHostError {
  return new RepoHostError("upstream", "The local git command failed.");
}

function ref(branch: string): string {
  return `refs/heads/${branch}`;
}

function pullUrl(repo: string, pr: number): string {
  return `local://${repo}/pull/${pr}`;
}

function validPull(value: unknown): value is PullRequest {
  if (
    !value ||
    typeof value !== "object" ||
    !("head" in value) ||
    typeof value.head !== "string" ||
    !("base" in value) ||
    typeof value.base !== "string" ||
    !("title" in value) ||
    typeof value.title !== "string" ||
    !("body" in value) ||
    typeof value.body !== "string" ||
    !("headSha" in value) ||
    typeof value.headSha !== "string" ||
    !("state" in value) ||
    (value.state !== "open" && value.state !== "merged" && value.state !== "closed")
  )
    return false;
  validateBranch(value.head);
  validateBranch(value.base);
  validateSha(value.headSha);
  if ("draft" in value && value.draft !== true) return false;
  if ("mergeSha" in value) {
    if (typeof value.mergeSha !== "string") return false;
    validateSha(value.mergeSha);
  }
  return true;
}

function parseFiles(output: string): BranchComparison["files"] {
  const entries = output.split("\0");
  const files: BranchComparison["files"] = [];
  for (let i = 0; i < entries.length - 1; ) {
    const code = entries[i++]?.[0];
    const status = code ? FILE_STATUS[code] : undefined;
    const name = entries[i++];
    if (!status || name === undefined) throw upstream();
    if (status === "renamed" || status === "copied") {
      const path = entries[i++];
      if (path === undefined) throw upstream();
      files.push({ path, previousPath: name, status });
    } else {
      files.push({ path: name, status });
    }
  }
  return files;
}

function exactPatchPaths(paths: string[], changed: ReadonlySet<string>): string[] | null {
  const overlaps = paths.filter((path) => paths.some((other) => other.startsWith(`${path}/`)));
  const spec = [
    ...paths.map((path) => `:(top,literal)${path}`),
    ...paths
      .filter((path) => !overlaps.includes(path))
      .map((path) => `:(top,exclude,glob)${path.replace(/[\\*?[\]]/g, "\\$&")}/**`),
  ];
  if (overlaps.length === 0) return spec;

  // A flat file that becomes a directory (or the reverse) includes its
  // descendants even with a literal pathspec. Keep the selected descendant
  // but remove any competing changed files before Git looks for renames.
  let bytes = spec.reduce((sum, arg) => sum + Buffer.byteLength(arg) + 1, 0);
  for (const path of changed) {
    if (paths.includes(path) || !overlaps.some((parent) => path.startsWith(`${parent}/`))) continue;
    const exclude = `:(top,exclude,literal)${path}`;
    bytes += Buffer.byteLength(exclude) + 1;
    if (bytes > MAX_PATCH_PATHSPEC_BYTES) return null;
    spec.push(exclude);
  }
  return spec;
}

function diffKey(path: string, previousPath?: string): string {
  return JSON.stringify([previousPath ?? null, path]);
}

function parseCounts(output: string) {
  const counts = new Map<string, { additions: number; deletions: number; binary: boolean }>();
  const records = output.split("\0");
  for (let i = 0; i < records.length - 1; ) {
    const entry = records[i++] ?? "";
    const first = entry.indexOf("\t");
    const second = entry.indexOf("\t", first + 1);
    if (first < 0 || second < 0) throw upstream();
    const left = entry.slice(0, first);
    const right = entry.slice(first + 1, second);
    const binary = left === "-" && right === "-";
    const additions = binary ? 0 : Number(left);
    const deletions = binary ? 0 : Number(right);
    if (!Number.isSafeInteger(additions) || !Number.isSafeInteger(deletions)) throw upstream();
    const name = entry.slice(second + 1);
    const previousPath = name === "" ? records[i++] : undefined;
    const path = name === "" ? records[i++] : name;
    if (!path || (name === "" && !previousPath)) throw upstream();
    counts.set(diffKey(path, previousPath), { additions, deletions, binary });
  }
  return counts;
}

function reviewStatus(status: FileStatus): PullRequestFile["status"] {
  switch (status) {
    case "copied":
      return "added";
    case "changed":
      return "modified";
    default:
      return status;
  }
}

function parseCommits(output: string): BranchComparison["commits"] {
  const commits: BranchComparison["commits"] = [];
  const delimiter = "\x1e\n";
  const chunks = output.split(delimiter);
  if (chunks.pop() !== "") throw upstream();
  for (const chunk of chunks) {
    const separator = chunk.indexOf("\0");
    if (separator >= 0) {
      commits.push({ sha: chunk.slice(0, separator), message: chunk.slice(separator + 1) });
    } else {
      // Git messages can contain the record separator; only a NUL starts a new record.
      const previous = commits.at(-1);
      if (!previous) throw upstream();
      previous.message += delimiter + chunk;
    }
  }
  return commits;
}

const MAX_GIT_POINTER_BYTES = 1024n * 1024n;

function missing(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

function unresolvedGitFile(): RepoHostError {
  return new RepoHostError("invalid_input", "The configured local Git file could not be resolved.");
}

async function readGitPointer(path: string): Promise<string> {
  const before = await lstat(path, { bigint: true });
  if (!before.isFile() || before.size > MAX_GIT_POINTER_BYTES) throw unresolvedGitFile();
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat({ bigint: true });
    if (
      !info.isFile() ||
      info.size > MAX_GIT_POINTER_BYTES ||
      before.dev !== info.dev ||
      before.ino !== info.ino
    )
      throw unresolvedGitFile();
    // Bound the read even if the file grows between checking and reading it.
    const size = Number(info.size);
    const bytes = Buffer.alloc(size + 1);
    let length = 0;
    while (length < bytes.length) {
      const { bytesRead } = await file.read(bytes, length, bytes.length - length, length);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    if (length !== size) throw unresolvedGitFile();
    return bytes.toString("utf8", 0, length);
  } finally {
    await file.close();
  }
}

async function canonicalGitDirectory(directory: string): Promise<string> {
  let canonical: string;
  try {
    canonical = await realpath(directory);
  } catch (error) {
    // Retain normalized identity for a not-yet-provisioned path, but reject
    // an existing dangling symlink (or another unresolvable configured path).
    if (!missing(error)) throw unresolvedGitFile();
    const exists = await lstat(directory).then(
      () => true,
      (failure: unknown) => {
        if (missing(failure)) return false;
        throw unresolvedGitFile();
      },
    );
    if (exists) throw unresolvedGitFile();
    return resolve(directory);
  }
  try {
    if ((await stat(canonical)).isDirectory()) return canonical;
    const match = /^gitdir: ([^\0\r\n]+)\r?\n?$/.exec(await readGitPointer(canonical));
    if (match?.[1]) {
      // Git interprets a relative pointer from the supplied gitfile's
      // location, not from the resolved final symlink or process cwd.
      const target = await realpath(resolve(dirname(resolve(directory)), match[1]));
      const commonFile = resolve(target, "commondir");
      const commonPointer = await readGitPointer(commonFile).catch((error: unknown) => {
        if (missing(error)) return undefined;
        throw error;
      });
      const common =
        commonPointer === undefined
          ? target
          : resolve(target, commonPointer.replace(/[\r\n]+$/, ""));
      if (
        (await stat(resolve(target, "HEAD"))).isFile() &&
        (await stat(resolve(common, "objects"))).isDirectory() &&
        (await stat(resolve(common, "refs"))).isDirectory()
      )
        return target;
    }
  } catch {
    // Collapse file read and resolution failures without exposing host paths.
  }
  throw unresolvedGitFile();
}

export class LocalGitRepoHost implements RepoHost {
  readonly supportsDraftPullRequests = true;
  private readonly paths: Readonly<Record<string, string>>;
  private readonly git: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly maxPullSnapshotBytes: number;
  private versionCheck?: Promise<void>;

  constructor(options: LocalGitOptions) {
    this.paths = { ...options.repos };
    this.git = options.git ?? "git";
    this.maxPullSnapshotBytes = options.maxPullSnapshotBytes ?? GIT_OUTPUT_LIMIT;
    if (
      !Number.isSafeInteger(this.maxPullSnapshotBytes) ||
      this.maxPullSnapshotBytes < 1 ||
      this.maxPullSnapshotBytes > GIT_OUTPUT_LIMIT
    ) {
      throw new RepoHostError("invalid_input", "The local pull request snapshot limit is invalid.");
    }
    const identity = options.identity ?? {
      name: "COW Local Host",
      email: "local-host@cow.invalid",
    };
    this.env = {
      PATH: process.env.PATH,
      LANG: "C",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_TERMINAL_PROMPT: "0",
      GIT_AUTHOR_NAME: identity.name,
      GIT_AUTHOR_EMAIL: identity.email,
      GIT_COMMITTER_NAME: identity.name,
      GIT_COMMITTER_EMAIL: identity.email,
    };
  }

  private async path(repo: string): Promise<string> {
    validateRepo(repo);
    if (!Object.hasOwn(this.paths, repo)) {
      throw new RepoHostError("not_found", "The local repository was not found.");
    }
    const path = this.paths[repo];
    if (!path) throw new RepoHostError("not_found", "The local repository was not found.");
    const aliases = Object.entries(this.paths).filter(
      ([name, directory]) => name !== repo && directory,
    );
    const canonical = await canonicalGitDirectory(path);
    // Re-read on every lookup so a repaired alias cannot evade duplicate detection.
    const resolvedAliases = await Promise.all(
      aliases.map(([, directory]) => canonicalGitDirectory(directory).catch(() => undefined)),
    );
    if (resolvedAliases.includes(canonical))
      throw new RepoHostError(
        "invalid_input",
        "Local repository names must use distinct Git directories.",
      );
    return canonical;
  }

  private async command(
    path: string,
    args: string[],
    input?: string,
    maxBuffer = GIT_OUTPUT_LIMIT,
    allowTruncated = false,
  ): Promise<GitOutput> {
    try {
      const child = invoke(this.git, ["--git-dir", path, ...args], {
        env: this.env,
        encoding: "utf8",
        maxBuffer,
      });
      if (input !== undefined) {
        child.child.stdin?.on("error", () => {
          // An early pipe close is reported by the Git command's exit.
        });
        child.child.stdin?.end(input);
      }
      const { stdout } = await child;
      return { stdout, code: 0 };
    } catch (error) {
      if (
        allowTruncated &&
        error instanceof Error &&
        "code" in error &&
        error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" &&
        "stdout" in error &&
        typeof error.stdout === "string"
      ) {
        return { stdout: error.stdout, code: 0, truncated: true };
      }
      if (
        error instanceof Error &&
        "code" in error &&
        typeof error.code === "number" &&
        "stdout" in error &&
        typeof error.stdout === "string"
      ) {
        return { stdout: error.stdout, code: error.code };
      }
      throw upstream();
    }
  }

  private async requireOutput(
    path: string,
    args: string[],
    input?: string,
    maxBuffer?: number,
  ): Promise<string> {
    const result = await this.command(path, args, input, maxBuffer);
    if (result.code !== 0) throw upstream();
    return result.stdout;
  }

  private async requireVersion(path: string): Promise<void> {
    this.versionCheck ??= (async () => {
      const version = /^git version (\d+)\.(\d+)/.exec(
        await this.requireOutput(path, ["--version"]),
      );
      if (
        !version ||
        Number(version[1]) < 2 ||
        (Number(version[1]) === 2 && Number(version[2]) < 38)
      ) {
        throw new RepoHostError("upstream", "git 2.38 or later is required.");
      }
    })();
    await this.versionCheck;
  }

  private async branchSha(path: string, branch: string): Promise<string | null> {
    const result = await this.command(path, [
      "rev-parse",
      "--verify",
      "--quiet",
      `${ref(branch)}^{commit}`,
    ]);
    if (result.code === 1) return null;
    if (result.code !== 0) throw upstream();
    return result.stdout.trim();
  }

  private async requireBranch(path: string, branch: string): Promise<string> {
    const sha = await this.branchSha(path, branch);
    if (sha === null) throw new RepoHostError("not_found", `Branch ${branch} was not found.`);
    return sha;
  }

  private async pullOid(path: string): Promise<string | null> {
    const result = await this.command(path, ["rev-parse", "--verify", "--quiet", PULLS_REF]);
    if (result.code === 1) return null;
    if (result.code !== 0) throw upstream();
    return result.stdout.trim();
  }

  private async readPulls(path: string): Promise<PullSnapshot> {
    const oid = await this.pullOid(path);
    if (oid === null) return { oid, pulls: [] };
    const raw = await this.requireOutput(
      path,
      ["cat-file", "blob", oid],
      undefined,
      this.maxPullSnapshotBytes,
    );
    try {
      const data: unknown = JSON.parse(raw);
      if (Array.isArray(data) && data.every(validPull)) return { oid, pulls: data };
    } catch {
      // Keep parse errors and contents of local PR records out of the error.
    }
    throw new RepoHostError("upstream", "The local pull request records are invalid.");
  }

  private pull(pulls: PullRequest[], pr: number): PullRequest {
    validatePullRequestNumber(pr);
    const pull = pulls[pr - 1];
    if (!pull) throw new RepoHostError("not_found", "The pull request was not found.");
    return pull;
  }

  private async storePulls(
    path: string,
    before: PullSnapshot,
    commands: readonly string[] = [],
    reconcileUncertainResult = false,
  ): Promise<boolean> {
    const encoded = JSON.stringify(before.pulls);
    if (Buffer.byteLength(encoded, "utf8") > this.maxPullSnapshotBytes) {
      throw new RepoHostError(
        "limit",
        "The local pull request records exceed the snapshot size limit.",
      );
    }
    const oid = (await this.requireOutput(path, ["hash-object", "-w", "--stdin"], encoded)).trim();
    const oldOid = before.oid ?? "0".repeat(oid.length);
    const updates = [
      "start",
      ...commands,
      `update ${PULLS_REF} ${oid} ${oldOid}`,
      "prepare",
      "commit",
      "",
    ];
    try {
      return (await this.command(path, ["update-ref", "--stdin"], updates.join("\n"))).code === 0;
    } catch (error) {
      // Only merges have enough information to reconcile an ambiguous transaction result.
      if (reconcileUncertainResult && error instanceof RepoHostError) return false;
      throw error;
    }
  }

  private async containsMerge(path: string, tip: string | null, sha: string): Promise<boolean> {
    if (tip === null) return false;
    if (tip === sha) return true;
    const result = await this.command(path, ["merge-base", "--is-ancestor", sha, tip]);
    if (result.code === 0) return true;
    if (result.code === 1) return false;
    throw upstream();
  }

  private async finalizeLandedMerge(
    path: string,
    pr: number,
    original: PullRequest,
    sha: string,
    approvedHead: string,
  ): Promise<boolean> {
    for (let attempt = 0; attempt < REREADS; attempt++) {
      const snapshot = await this.readPulls(path);
      const pull = this.pull(snapshot.pulls, pr);
      if (pull.head !== original.head || pull.base !== original.base) return false;
      if (pull.state === "merged" && pull.mergeSha === sha) return true;
      if (pull.state !== "open") return false;

      const tip = await this.branchSha(path, pull.base);
      if (tip === null || !(await this.containsMerge(path, tip, sha))) return false;

      snapshot.pulls[pr - 1] = {
        ...pull,
        state: "merged",
        mergeSha: sha,
        headSha: approvedHead,
      };
      // The merge is reachable. Verify the exact observed tip, then update only the record.
      if (await this.storePulls(path, snapshot, [`verify ${ref(pull.base)} ${tip}`], true))
        return true;
      if (
        (await this.branchSha(path, pull.base)) === tip &&
        (await this.pullOid(path)) === snapshot.oid
      ) {
        return false;
      }
    }
    return false;
  }

  private async currentPull(
    path: string,
    pr: number,
  ): Promise<{ pull: PullRequest; head: string | null }> {
    const snapshot = await this.readPulls(path);
    const pull = this.pull(snapshot.pulls, pr);
    return { pull, head: await this.branchSha(path, pull.head) };
  }

  private async mergeTree(path: string, base: string, head: string): Promise<string | null> {
    await this.requireVersion(path);
    const result = await this.command(path, ["merge-tree", "--write-tree", base, head]);
    if (result.code === 1) return null;
    const tree = result.stdout.split("\n")[0]?.trim();
    if (result.code !== 0 || !tree) throw upstream();
    return tree;
  }

  async defaultBranchProtection(): Promise<BranchProtectionStatus> {
    // A Git directory has no reliable read view of a remote branch policy.
    return { status: "unknown", reason: "unsupported" };
  }

  async branchHead(repo: string, branch: string): Promise<string | null> {
    validateBranch(branch);
    return this.branchSha(await this.path(repo), branch);
  }

  async deleteBranch(input: Parameters<RepoHost["deleteBranch"]>[0]): Promise<void> {
    validateBranch(input.branch);
    validateSha(input.sha);
    const path = await this.path(input.repo);
    const result = await this.command(path, ["update-ref", "-d", ref(input.branch), input.sha]);
    if (result.code !== 0) {
      if ((await this.branchSha(path, input.branch)) !== input.sha) {
        throw new RepoHostError("conflict", BRANCH_CHANGED);
      }
      throw upstream();
    }
  }

  async openPullRequest(
    input: Parameters<RepoHost["openPullRequest"]>[0],
  ): Promise<PullRequestOpened> {
    validateBranch(input.base);
    validateBranch(input.head);
    const path = await this.path(input.repo);
    const baseSha = await this.branchSha(path, input.base);
    const headSha = await this.branchSha(path, input.head);
    if (baseSha === null || headSha === null) {
      throw new PullOpenNoEffectError("not_found", "A pull request branch was not found.", true);
    }
    for (let attempt = 0; attempt < REREADS; attempt++) {
      const snapshot = await this.readPulls(path);
      const number = snapshot.pulls.push({
        head: input.head,
        base: input.base,
        title: input.title,
        body: input.body,
        state: "open",
        headSha,
        ...(input.draft ? { draft: true } : {}),
      });
      if (await this.storePulls(path, snapshot)) {
        return {
          number,
          url: pullUrl(input.repo, number),
          headSha,
          ...(input.draft ? { draft: true } : {}),
        };
      }
      if ((await this.pullOid(path)) === snapshot.oid) throw upstream();
    }
    throw new RepoHostError("conflict", "The local pull request records changed; try again.");
  }

  async findOpenPullRequest(input: Parameters<RepoHost["openPullRequest"]>[0]) {
    validateBranch(input.base);
    validateBranch(input.head);
    const path = await this.path(input.repo);
    const candidates = (await this.readPulls(path)).pulls.flatMap((pull, index) =>
      pull.state === "open" &&
      pull.head === input.head &&
      pull.base === input.base &&
      pull.title === input.title &&
      pull.body === input.body &&
      (!input.draft || pull.draft === true)
        ? [
            {
              number: index + 1,
              url: pullUrl(input.repo, index + 1),
              headSha: pull.headSha,
              ...(pull.draft ? { draft: true as const } : {}),
            },
          ]
        : [],
    );
    return candidates.length === 1 ? (candidates[0] ?? null) : null;
  }

  async pullRequestHead(repo: string, pr: number): Promise<string> {
    const path = await this.path(repo);
    const { pull, head } = await this.currentPull(path, pr);
    if (head === null) throw new RepoHostError("not_found", `Branch ${pull.head} was not found.`);
    return head;
  }

  async pullRequestMergeResult(
    repo: string,
    pr: number,
  ): ReturnType<RepoHost["pullRequestMergeResult"]> {
    const path = await this.path(repo);
    const pull = this.pull((await this.readPulls(path)).pulls, pr);
    return pull.state === "merged" && pull.mergeSha !== undefined
      ? { mergeSha: pull.mergeSha, mergedHeadSha: pull.headSha }
      : null;
  }

  async mergePullRequest(
    input: Parameters<RepoHost["mergePullRequest"]>[0],
  ): Promise<{ sha: string }> {
    validateSha(input.headSha);
    const path = await this.path(input.repo);
    const snapshot = await this.readPulls(path);
    const pull = this.pull(snapshot.pulls, input.pr);
    if (pull.state !== "open")
      throw new MergeNoEffectError("conflict", "The pull request is not open.");
    if ((await this.requireBranch(path, pull.head)) !== input.headSha) {
      throw new MergeNoEffectError("conflict", HEAD_CHANGED, false, "head_changed");
    }
    const base = await this.requireBranch(path, pull.base);
    if (pull.head === pull.base && base !== input.headSha) {
      throw new MergeNoEffectError("conflict", HEAD_CHANGED, false, "head_changed");
    }
    if (input.method === "rebase") {
      throw new MergeNoEffectError("upstream", "The local host does not support rebase merges.");
    }
    const tree = await this.mergeTree(path, base, input.headSha);
    if (tree === null)
      throw new MergeNoEffectError("conflict", "The pull request has merge conflicts.", true);
    const args =
      input.method === "squash"
        ? ["commit-tree", tree, "-p", base, "-m", `${pull.title} (#${input.pr})`]
        : [
            "commit-tree",
            tree,
            "-p",
            base,
            "-p",
            input.headSha,
            "-m",
            `Merge pull request #${input.pr}`,
          ];
    const sha = (await this.requireOutput(path, args)).trim();
    snapshot.pulls[input.pr - 1] = {
      ...pull,
      state: "merged",
      mergeSha: sha,
      headSha: input.headSha,
    };
    // The verification and both writes commit together. A moving head cannot land stale work.
    const commands = [
      ...(pull.head === pull.base ? [] : [`verify ${ref(pull.head)} ${input.headSha}`]),
      `update ${ref(pull.base)} ${sha} ${base}`,
    ];
    if (await this.storePulls(path, snapshot, commands, true)) return { sha };
    const observedBase = await this.branchSha(path, pull.base);
    if (observedBase !== base && (await this.containsMerge(path, observedBase, sha))) {
      try {
        if (await this.finalizeLandedMerge(path, input.pr, pull, sha, input.headSha))
          return { sha };
      } catch (error) {
        if (!(error instanceof RepoHostError)) throw error;
      }
      throw new RepoHostError("conflict", LANDED_RECORD_UNFINALIZED);
    }
    if ((await this.branchSha(path, pull.head)) !== input.headSha) {
      throw new RepoHostError(
        "conflict",
        "The pull request head changed during the merge attempt; its outcome could not be confirmed.",
      );
    }
    if (observedBase !== base) {
      throw new RepoHostError("conflict", "The base branch moved; try again.");
    }
    if ((await this.pullOid(path)) !== snapshot.oid) {
      throw new RepoHostError("conflict", "The local pull request records changed; try again.");
    }
    throw upstream();
  }

  async compareBranches(repo: string, base: string, head: string): Promise<BranchComparison> {
    validateBranch(base);
    validateBranch(head);
    const path = await this.path(repo);
    const baseSha = await this.requireBranch(path, base);
    const headSha = await this.requireBranch(path, head);
    const mergeBaseSha = (await this.requireOutput(path, ["merge-base", baseSha, headSha])).trim();
    const commits = parseCommits(
      await this.requireOutput(path, [
        "log",
        "--reverse",
        "--format=%H%x00%B%x1e",
        `${baseSha}..${headSha}`,
      ]),
    );
    const behindBy = Number(
      (await this.requireOutput(path, ["rev-list", "--count", `${headSha}..${baseSha}`])).trim(),
    );
    const files = parseFiles(
      await this.requireOutput(path, ["diff", "--name-status", "-M", "-z", mergeBaseSha, headSha]),
    );
    return {
      baseSha,
      headSha,
      mergeBaseSha,
      aheadBy: commits.length,
      behindBy,
      commits,
      commitsTruncated: false,
      files,
      filesTruncated: false,
    };
  }

  async pullRequestDiff(repo: string, pr: number): Promise<PullRequestDiff> {
    const path = await this.path(repo);
    const pull = this.pull((await this.readPulls(path)).pulls, pr);
    const baseSha = await this.requireBranch(path, pull.base);
    const headSha = await this.requireBranch(path, pull.head);
    const mergeBase = (await this.requireOutput(path, ["merge-base", baseSha, headSha])).trim();
    const diff = [
      "diff",
      "--no-ext-diff",
      "--no-textconv",
      "--no-color",
      "--submodule=short",
      "-M",
    ];
    const range = [mergeBase, headSha];
    const names = parseFiles(
      await this.requireOutput(path, [...diff, "--name-status", "-z", ...range]),
    );
    const counts = parseCounts(
      await this.requireOutput(path, [...diff, "--numstat", "-z", ...range]),
    );
    const changed = new Set(
      names.flatMap(({ path, previousPath }) =>
        previousPath === undefined ? [path] : [path, previousPath],
      ),
    );
    const preview = new DiffPreview();
    preview.truncated = names.length > MAX_DIFF_FILES;
    for (const row of names.slice(0, MAX_DIFF_FILES)) {
      const lines = counts.get(diffKey(row.path, row.previousPath));
      if (!lines) throw upstream();
      const common = {
        path: row.path,
        status: reviewStatus(row.status),
        ...(row.status === "renamed" && row.previousPath !== undefined
          ? { previousPath: row.previousPath }
          : {}),
        additions: lines.additions,
        deletions: lines.deletions,
      };
      if (lines.binary || preview.patchBudget === 0) {
        preview.add({ ...common, patch: null }, !lines.binary);
        continue;
      }
      const paths = row.previousPath === undefined ? [row.path] : [row.previousPath, row.path];
      const spec = exactPatchPaths(paths, changed);
      if (spec === null) {
        preview.add({ ...common, patch: null }, true);
        continue;
      }
      const patch = await this.command(
        path,
        [
          ...diff,
          "--patch",
          "--unified=3",
          // A rename preview contains only the selected pair.
          ...(row.status === "renamed" ? ["--diff-filter=R"] : []),
          ...range,
          "--",
          ...spec,
        ],
        undefined,
        MAX_PATCH_BYTES,
        true,
      );
      if (patch.code !== 0) throw upstream();
      preview.add({ ...common, patch: patch.stdout }, patch.truncated);
    }
    if (
      (await this.branchSha(path, pull.head)) !== headSha ||
      (await this.branchSha(path, pull.base)) !== baseSha
    ) {
      throw new RepoHostError(
        "conflict",
        "The pull request changed while its diff was being read.",
        true,
      );
    }
    return { headSha, baseSha, files: preview.files, truncated: preview.truncated };
  }

  async pullRequestIdentity(repo: string, pr: number): ReturnType<RepoHost["pullRequestIdentity"]> {
    const { pull, head } = await this.currentPull(await this.path(repo), pr);
    return {
      number: pr,
      url: pullUrl(repo, pr),
      state: pull.state,
      headRef: pull.head,
      headRepo: repo,
      baseRef: pull.base,
      headSha: head ?? pull.headSha,
    };
  }

  async pullRequestStatus(repo: string, pr: number): Promise<PullRequestStatus> {
    const path = await this.path(repo);
    const { pull, head } = await this.currentPull(path, pr);
    const base = pull.state === "open" ? await this.branchSha(path, pull.base) : null;
    const mergeable =
      pull.state === "open" && head !== null && base !== null
        ? (await this.mergeTree(path, base, head)) !== null
        : null;
    return {
      number: pr,
      url: pullUrl(repo, pr),
      state: pull.state,
      headRef: pull.head,
      headRepo: repo,
      baseRef: pull.base,
      headSha: head ?? pull.headSha,
      ...(pull.state === "merged" && pull.mergeSha !== undefined
        ? { mergeSha: pull.mergeSha }
        : {}),
      mergeable,
      checks: [],
      reviews: [],
      reviewComments: [],
    };
  }
}
