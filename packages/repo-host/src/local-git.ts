import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { RepoHostError } from "./errors.js";
import { validateBranch, validatePullRequestNumber, validateRepo, validateSha } from "./names.js";
import type { BranchComparison, PullRequestOpened, PullRequestStatus, RepoHost } from "./types.js";

export interface LocalGitOptions {
  repos: Record<string, string>;
  git?: string;
  identity?: { name: string; email: string };
}

interface PullRequest {
  head: string;
  base: string;
  title: string;
  body: string;
  state: PullRequestStatus["state"];
  headSha: string;
  mergeSha?: string;
}

type GitOutput = { stdout: string; code: number };
type FileStatus = BranchComparison["files"][number]["status"];

const invoke = promisify(execFile);
const HEAD_CHANGED = "The pull request head changed; nothing was merged.";
const BRANCH_CHANGED = "The branch head is not the approved head; nothing was deleted.";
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

export class LocalGitRepoHost implements RepoHost {
  private readonly paths: Readonly<Record<string, string>>;
  private readonly git: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly pulls = new Map<string, PullRequest[]>();
  private versionCheck?: Promise<void>;

  constructor(options: LocalGitOptions) {
    this.paths = { ...options.repos };
    this.git = options.git ?? "git";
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

  private path(repo: string): string {
    validateRepo(repo);
    if (!Object.hasOwn(this.paths, repo)) {
      throw new RepoHostError("not_found", "The local repository was not found.");
    }
    const path = this.paths[repo];
    if (!path) throw new RepoHostError("not_found", "The local repository was not found.");
    return path;
  }

  private async command(path: string, args: string[]): Promise<GitOutput> {
    try {
      const { stdout } = await invoke(this.git, ["--git-dir", path, ...args], {
        env: this.env,
        encoding: "utf8",
        maxBuffer: 64 * 1024 * 1024,
      });
      return { stdout, code: 0 };
    } catch (error) {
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

  private async requireOutput(path: string, args: string[]): Promise<string> {
    const result = await this.command(path, args);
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

  private pull(repo: string, pr: number): PullRequest {
    validatePullRequestNumber(pr);
    const pull = this.pulls.get(repo)?.[pr - 1];
    if (!pull) throw new RepoHostError("not_found", "The pull request was not found.");
    return pull;
  }

  private async mergeTree(path: string, base: string, head: string): Promise<string | null> {
    await this.requireVersion(path);
    const result = await this.command(path, ["merge-tree", "--write-tree", base, head]);
    if (result.code === 1) return null;
    const tree = result.stdout.split("\n")[0]?.trim();
    if (result.code !== 0 || !tree) throw upstream();
    return tree;
  }

  async branchHead(repo: string, branch: string): Promise<string | null> {
    validateBranch(branch);
    return this.branchSha(this.path(repo), branch);
  }

  async deleteBranch(input: Parameters<RepoHost["deleteBranch"]>[0]): Promise<void> {
    validateBranch(input.branch);
    validateSha(input.sha);
    const path = this.path(input.repo);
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
    const path = this.path(input.repo);
    await this.requireBranch(path, input.base);
    const headSha = await this.requireBranch(path, input.head);
    const collection = this.pulls.get(input.repo) ?? [];
    this.pulls.set(input.repo, collection);
    const number = collection.push({
      head: input.head,
      base: input.base,
      title: input.title,
      body: input.body,
      state: "open",
      headSha,
    });
    return { number, url: pullUrl(input.repo, number), headSha };
  }

  async pullRequestHead(repo: string, pr: number): Promise<string> {
    const path = this.path(repo);
    const pull = this.pull(repo, pr);
    pull.headSha = await this.requireBranch(path, pull.head);
    return pull.headSha;
  }

  async mergePullRequest(
    input: Parameters<RepoHost["mergePullRequest"]>[0],
  ): Promise<{ sha: string }> {
    validateSha(input.headSha);
    const path = this.path(input.repo);
    const pull = this.pull(input.repo, input.pr);
    if (pull.state !== "open") throw new RepoHostError("conflict", "The pull request is not open.");
    pull.headSha = await this.requireBranch(path, pull.head);
    if (pull.headSha !== input.headSha) throw new RepoHostError("conflict", HEAD_CHANGED);
    const base = await this.requireBranch(path, pull.base);
    if (input.method === "rebase") {
      throw new RepoHostError("upstream", "The local host does not support rebase merges.");
    }
    const tree = await this.mergeTree(path, base, input.headSha);
    if (tree === null) throw new RepoHostError("conflict", "The pull request has merge conflicts.");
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
    const result = await this.command(path, ["update-ref", ref(pull.base), sha, base]);
    if (result.code !== 0) throw new RepoHostError("conflict", "The base branch moved; try again.");
    pull.state = "merged";
    pull.mergeSha = sha;
    return { sha };
  }

  async compareBranches(repo: string, base: string, head: string): Promise<BranchComparison> {
    validateBranch(base);
    validateBranch(head);
    const path = this.path(repo);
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

  async pullRequestStatus(repo: string, pr: number): Promise<PullRequestStatus> {
    const path = this.path(repo);
    const pull = this.pull(repo, pr);
    const head = await this.branchSha(path, pull.head);
    if (head !== null) pull.headSha = head;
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
      baseRef: pull.base,
      headSha: pull.headSha,
      mergeable,
      checks: [],
      reviews: [],
      reviewComments: [],
    };
  }
}
