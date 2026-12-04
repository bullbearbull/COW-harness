import { lstat, realpath } from "node:fs/promises";
import path from "node:path";
import { errorCode, RunnerError } from "./errors.js";

export function isInside(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

export function workspaceRelative(worktree: string, absolute: string): string {
  return path.relative(worktree, absolute).split(path.sep).join("/") || ".";
}

function checkBoundary(root: string, candidate: string) {
  if (!isInside(root, candidate)) {
    throw new RunnerError("forbidden", "The path is outside the workspace.");
  }
  const first = path.relative(root, candidate).split(path.sep)[0];
  if (first?.toLowerCase() === ".git") {
    throw new RunnerError("forbidden", "The .git entry is not available to tools.");
  }
}

export async function resolveInside(worktree: string, input: string): Promise<string> {
  if (!input || input.length > 4096 || input.includes("\0")) {
    throw new RunnerError("invalid_input", "The workspace path is invalid.");
  }
  if (path.isAbsolute(input) || path.win32.isAbsolute(input)) {
    throw new RunnerError("forbidden", "Paths must be relative to the workspace.");
  }
  const root = path.resolve(worktree);
  const candidate = path.resolve(root, input);
  checkBoundary(root, candidate);

  let realRoot: string;
  try {
    realRoot = await realpath(root);
  } catch (error) {
    if (errorCode(error) === "ENOENT") {
      throw new RunnerError("not_found", "The workspace does not exist.");
    }
    throw new RunnerError("upstream", "The workspace path could not be resolved.");
  }

  // Walk existing components, including dangling links. Looking only for the
  // first existing ancestor with stat would miss a link with a missing target.
  let cursor = root;
  for (const name of path.relative(root, candidate).split(path.sep).filter(Boolean)) {
    cursor = path.join(cursor, name);
    try {
      await lstat(cursor);
    } catch (error) {
      const code = errorCode(error);
      if (code === "ENOENT" || code === "ENOTDIR") break;
      throw new RunnerError("upstream", "The workspace path could not be inspected.");
    }
    let resolved: string;
    try {
      resolved = await realpath(cursor);
    } catch {
      throw new RunnerError("forbidden", "The workspace link cannot be resolved safely.");
    }
    checkBoundary(realRoot, resolved);
  }

  return candidate;
}
