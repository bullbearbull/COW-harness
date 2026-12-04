import { constants } from "node:fs";
import { type FileHandle, lstat, mkdir, open, realpath } from "node:fs/promises";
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

export interface WorkspacePath {
  candidate: string;
  root: string;
  physical: string;
}

export async function resolveWorkspacePath(
  worktree: string,
  input: string,
  followInternalLinks = true,
): Promise<WorkspacePath> {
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
  let physical = realRoot;
  const names = path.relative(root, candidate).split(path.sep).filter(Boolean);
  if (!followInternalLinks)
    return { candidate, root: realRoot, physical: path.join(realRoot, ...names) };
  for (const [i, name] of names.entries()) {
    cursor = path.join(cursor, name);
    try {
      await lstat(cursor);
    } catch (error) {
      const code = errorCode(error);
      if (code === "ENOENT" || code === "ENOTDIR") {
        physical = path.join(physical, ...names.slice(i));
        break;
      }
      throw new RunnerError("upstream", "The workspace path could not be inspected.");
    }
    let resolved: string;
    try {
      resolved = await realpath(cursor);
    } catch {
      throw new RunnerError("forbidden", "The workspace link cannot be resolved safely.");
    }
    checkBoundary(realRoot, resolved);
    physical = resolved;
  }

  return { candidate, root: realRoot, physical };
}

export async function resolveInside(worktree: string, input: string): Promise<string> {
  return (await resolveWorkspacePath(worktree, input)).candidate;
}

export const NO_FOLLOW = constants.O_NOFOLLOW ?? 0;
const DIRECTORY_FLAGS = constants.O_RDONLY | constants.O_DIRECTORY | NO_FOLLOW;

export function fdReference(handle: FileHandle): string {
  return `/proc/${process.pid}/fd/${handle.fd}`;
}

/** Trust the opened descriptor, not a second lookup of the input pathname. */
export async function verifyWorkspaceHandle(
  root: string,
  handle: FileHandle,
  expected?: string,
): Promise<void> {
  if (process.platform !== "linux") return;
  let actual: string;
  try {
    actual = await realpath(fdReference(handle));
  } catch {
    throw new RunnerError("forbidden", "The opened workspace entry could not be verified.");
  }
  checkBoundary(root, actual);
  if (expected !== undefined && actual !== expected) {
    throw new RunnerError("forbidden", "The opened workspace entry moved.");
  }
}

/**
 * Linux can walk canonical components relative to held directory descriptors.
 * A stable in-workspace alias was resolved before this walk, not followed by
 * these opens. Node does not provide openat2 containment or a mount boundary:
 * the worktree and these operations still require OS isolation. Other systems
 * have no proc fd paths and use canonical paths plus final no-follow flags.
 */
export async function withWorkspaceDirectory<T>(
  root: string,
  target: string,
  create: boolean,
  callback: (entry: string) => Promise<T>,
): Promise<T> {
  checkBoundary(root, target);
  const components = path.relative(root, target).split(path.sep).filter(Boolean);
  if (process.platform !== "linux") {
    if (create) {
      let current = root;
      for (const component of components) {
        checkBoundary(root, await realpath(current));
        current = path.join(current, component);
        try {
          await mkdir(current);
        } catch (error) {
          if (errorCode(error) !== "EEXIST") throw error;
        }
        checkBoundary(root, await realpath(current));
      }
    }
    const handle = await open(target, DIRECTORY_FLAGS);
    try {
      if (!(await handle.stat()).isDirectory()) {
        throw new RunnerError("invalid_input", "The workspace entry is not a directory.");
      }
      return await callback(target);
    } finally {
      await handle.close();
    }
  }
  let directory = await open(root, DIRECTORY_FLAGS);
  let expected = root;
  try {
    await verifyWorkspaceHandle(root, directory, expected);
    for (const component of components) {
      const next = path.join(fdReference(directory), component);
      if (create) {
        try {
          await mkdir(next);
        } catch (error) {
          if (errorCode(error) !== "EEXIST") throw error;
        }
      }
      const opened = await open(next, DIRECTORY_FLAGS);
      const previous = directory;
      directory = opened;
      expected = path.join(expected, component);
      await previous.close();
      await verifyWorkspaceHandle(root, directory, expected);
    }
    return await callback(fdReference(directory));
  } finally {
    await directory.close();
  }
}

export async function withWorkspaceEntry<T>(
  target: WorkspacePath,
  createParents: boolean,
  callback: (entry: string) => Promise<T>,
): Promise<T> {
  if (target.physical === target.root) {
    return withWorkspaceDirectory(target.root, target.root, false, callback);
  }
  return withWorkspaceDirectory(
    target.root,
    path.dirname(target.physical),
    createParents,
    (parent) => callback(path.join(parent, path.basename(target.physical))),
  );
}
