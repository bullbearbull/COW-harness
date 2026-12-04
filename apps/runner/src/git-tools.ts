import { RunnerError } from "./errors.js";
import { resolveInside, workspaceRelative } from "./paths.js";
import { parseLog, type Workspaces, type WorktreeStatus } from "./workspaces.js";

async function normalizedPaths(ws: Workspaces, issueId: string, paths?: string[]) {
  const work = ws.worktreePath(issueId);
  return Promise.all(
    (paths ?? []).map(async (value) => workspaceRelative(work, await resolveInside(work, value))),
  );
}

export function gitStatus(ws: Workspaces, issueId: string): Promise<WorktreeStatus> {
  return ws.status(issueId);
}

export interface GitDiffInput {
  staged?: boolean;
  paths?: string[];
}

export async function gitDiff(
  ws: Workspaces,
  issueId: string,
  input: GitDiffInput = {},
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
    { maxBuffer: 256 * 1024, allowTruncated: true },
  );
  return { diff: new TextDecoder().decode(stdout, { stream: truncated }), truncated };
}

export interface GitCommitInput {
  message: string;
  paths?: string[];
}

export async function gitCommit(
  ws: Workspaces,
  issueId: string,
  input: GitCommitInput,
): Promise<{ sha: string; filesChanged: string[] }> {
  const { message } = input;
  if (!message.trim() || message.length > 10_000 || message.includes("\0")) {
    throw new RunnerError("invalid_input", "The commit message is invalid.");
  }
  const paths = await normalizedPaths(ws, issueId, input.paths);
  const only = paths.length > 0;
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

  await ws.runWorktreeGit(issueId, [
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
  const { stdout: head } = await ws.runWorktreeGit(issueId, ["rev-parse", "HEAD"]);
  const { stdout: names } = await ws.runWorktreeGit(issueId, [
    "show",
    "--name-only",
    "-z",
    "--format=",
    "--no-ext-diff",
    "--no-textconv",
    "HEAD",
  ]);
  return {
    sha: head.toString().trim(),
    filesChanged: names.toString().split("\0").filter(Boolean),
  };
}

export async function gitLog(
  ws: Workspaces,
  issueId: string,
  input: { max?: number } = {},
): Promise<{ sha: string; subject: string }[]> {
  const max = input.max ?? 20;
  if (!Number.isSafeInteger(max) || max < 1 || max > 100) {
    throw new RunnerError("invalid_input", "The Git log limit is invalid.");
  }
  const { stdout } = await ws.runWorktreeGit(issueId, [
    "log",
    `-${max}`,
    "--format=%H%x00%s",
    "HEAD",
  ]);
  return parseLog(stdout);
}
