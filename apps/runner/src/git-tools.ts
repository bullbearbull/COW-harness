import { RunnerError } from "./errors.js";
import { resolveInside, workspaceRelative } from "./paths.js";
import { parseLog, validateSha, type Workspaces, type WorktreeStatus } from "./workspaces.js";

async function normalizedPaths(ws: Workspaces, issueId: string, paths?: string[]) {
  const work = ws.worktreePath(issueId);
  return Promise.all(
    (paths ?? []).map(async (value) => workspaceRelative(work, await resolveInside(work, value))),
  );
}

export function gitStatus(
  ws: Workspaces,
  issueId: string,
  guarded = false,
): Promise<WorktreeStatus> {
  return ws.status(issueId, guarded);
}

export interface GitDiffInput {
  staged?: boolean;
  paths?: string[];
}

export async function gitDiff(
  ws: Workspaces,
  issueId: string,
  input: GitDiffInput = {},
  guarded = false,
): Promise<{ diff: string; truncated: boolean }> {
  const paths = await normalizedPaths(ws, issueId, input.paths);
  const { stdout, truncated } = await ws.runWorktreeGit(
    issueId,
    [
      "diff",
      ...(input.staged ? ["--cached"] : []),
      "--no-ext-diff",
      "--no-textconv",
      "--no-color",
      "--",
      ...paths,
    ],
    { maxBuffer: 256 * 1024, allowTruncated: true, guarded },
  );
  return { diff: new TextDecoder().decode(stdout, { stream: truncated }), truncated };
}

export interface GitCommitInput {
  message: string;
  paths?: string[];
}

const pendingCommits = new Set<string>();

export async function gitCommit(
  ws: Workspaces,
  issueId: string,
  input: GitCommitInput,
): Promise<{ sha: string; filesChanged: string[] }> {
  const { message } = input;
  if (!message.trim() || message.length > 10_000 || message.includes("\0")) {
    throw new RunnerError("invalid_input", "The commit message is invalid.");
  }
  const workspace = ws.worktreePath(issueId);
  if (pendingCommits.has(workspace)) {
    throw new RunnerError("conflict", "A Git commit is already running in the workspace.");
  }
  pendingCommits.add(workspace);
  try {
    const paths = await normalizedPaths(ws, issueId, input.paths);
    const only = paths.length > 0;
    // This is not a rollback transaction: Git may leave staging or a completed
    // commit after a failure. The owner holds the worktree lease and must
    // reconcile its index and branch before retrying a failed commit.
    await ws.runWorktreeGit(issueId, ["add", "-A", "--", ...(only ? paths : ["."])]);
    const { stdout: pending } = await ws.runWorktreeGit(issueId, [
      "diff",
      "--cached",
      "--name-only",
      "-z",
      "--no-ext-diff",
      "--no-textconv",
      "--",
      ...paths,
    ]);
    if (!pending.length) throw new RunnerError("conflict", "There is nothing to commit.");

    const { stdout: receipt } = await ws.runWorktreeGit(issueId, [
      "-c",
      "core.abbrev=no",
      "-c",
      "color.ui=false",
      "-c",
      `user.name=${ws.identity.name}`,
      "-c",
      `user.email=${ws.identity.email}`,
      "commit",
      "--no-verify",
      "-m",
      message,
      ...(only ? ["--only", "--", ...paths] : []),
    ]);
    const sha = /^\[[^\r\n]* ([0-9a-f]{40}|[0-9a-f]{64})\]/u.exec(receipt.toString())?.[1];
    if (sha === undefined) {
      throw new RunnerError(
        "upstream",
        "Git committed without a readable receipt. Check the workspace state.",
      );
    }
    validateSha(sha);
    const { stdout: names } = await ws.runWorktreeGit(issueId, [
      "show",
      "--name-only",
      "-z",
      "--format=",
      "--no-ext-diff",
      "--no-textconv",
      sha,
    ]);
    return { sha, filesChanged: names.toString().split("\0").filter(Boolean) };
  } finally {
    pendingCommits.delete(workspace);
  }
}

export async function gitLog(
  ws: Workspaces,
  issueId: string,
  input: { max?: number } = {},
  guarded = false,
): Promise<{ sha: string; subject: string }[]> {
  const max = input.max ?? 20;
  if (!Number.isSafeInteger(max) || max < 1 || max > 100) {
    throw new RunnerError("invalid_input", "The Git log limit is invalid.");
  }
  const { stdout } = await ws.runWorktreeGit(
    issueId,
    ["log", `-${max}`, "--format=%H%x00%s", "HEAD"],
    { guarded },
  );
  return parseLog(stdout);
}
