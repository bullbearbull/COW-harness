import { constants, type Dirent } from "node:fs";
import { type FileHandle, lstat, open, opendir, readdir, stat, unlink } from "node:fs/promises";
import path from "node:path";
import { createContext, Script } from "node:vm";
import { errorCode, RunnerError } from "./errors.js";
import {
  NO_FOLLOW,
  resolveWorkspacePath,
  verifyWorkspaceHandle,
  type WorkspacePath,
  withWorkspaceDirectory,
  withWorkspaceEntry,
  workspaceRelative,
} from "./paths.js";

const READ_LIMIT = 256 * 1024;
const WRITE_LIMIT = 1024 * 1024;
const BINARY_PROBE = 8 * 1024;
export const SEARCH_TIMEOUT_MS = 2_000;
export const SEARCH_MAX_RESULTS = 500;
export const SEARCH_MAX_BYTES = 64 * 1024;

function translate(error: unknown): never {
  if (error instanceof RunnerError) throw error;
  const code = errorCode(error);
  if (code === "ENOENT") throw new RunnerError("not_found", "The workspace entry was not found.");
  if (code === "ENOTDIR" || code === "EISDIR") {
    throw new RunnerError("invalid_input", "The workspace entry has the wrong type.");
  }
  if (code === "ELOOP" || code === "EACCES" || code === "EPERM") {
    throw new RunnerError("forbidden", "The workspace entry could not be accessed safely.");
  }
  throw new RunnerError("upstream", "The workspace filesystem operation failed.");
}

function textContents(buffer: Buffer, truncated: boolean, editing = false): string {
  if (buffer.subarray(0, BINARY_PROBE).includes(0)) {
    throw new RunnerError("invalid_input", "The file looks binary.");
  }
  try {
    return new TextDecoder("utf-8", { fatal: editing, ignoreBOM: editing }).decode(buffer, {
      stream: truncated,
    });
  } catch {
    throw new RunnerError("invalid_input", "The file is not valid UTF-8.");
  }
}

async function readPrefix(
  target: WorkspacePath,
  max: number,
  checkTime: () => unknown = () => {},
): Promise<{ buffer: Buffer; truncated: boolean }> {
  if (target.physical === target.root) {
    throw new RunnerError("invalid_input", "The workspace entry is not a file.");
  }
  try {
    return await withWorkspaceEntry(target, false, async (entry) => {
      checkTime();
      const handle = await open(entry, constants.O_RDONLY | constants.O_NONBLOCK | NO_FOLLOW);
      try {
        checkTime();
        if (!(await handle.stat()).isFile()) {
          throw new RunnerError("invalid_input", "The workspace entry is not a file.");
        }
        checkTime();
        await verifyWorkspaceHandle(target.root, handle, target.physical);
        return await readFrom(handle, max, checkTime);
      } finally {
        await handle.close();
      }
    });
  } catch (error) {
    return translate(error);
  }
}

async function readFrom(handle: FileHandle, max: number, checkTime: () => unknown = () => {}) {
  const data = Buffer.allocUnsafe(max + 1);
  let offset = 0;
  while (offset < data.length) {
    checkTime();
    const { bytesRead } = await handle.read(data, offset, data.length - offset, offset);
    if (bytesRead === 0) break;
    offset += bytesRead;
  }
  return { buffer: data.subarray(0, Math.min(offset, max)), truncated: offset > max };
}

function lines(text: string): string[] {
  if (text.length === 0) return [];
  const result = text.split(/\r\n|\n|\r/u);
  if (result.at(-1) === "") result.pop();
  return result;
}

export interface ReadFileInput {
  path: string;
  startLine?: number;
  endLine?: number;
}

export interface ReadFileResult {
  path: string;
  content: string;
  /** Number of lines in the bytes read, when truncated. */
  totalLines: number;
  truncated: boolean;
}

export async function readFile(worktree: string, input: ReadFileInput): Promise<ReadFileResult> {
  const { startLine, endLine } = input;
  if (
    (startLine !== undefined && (!Number.isSafeInteger(startLine) || startLine < 1)) ||
    (endLine !== undefined && (!Number.isSafeInteger(endLine) || endLine < (startLine ?? 1)))
  ) {
    throw new RunnerError("invalid_input", "The line range is invalid.");
  }
  const target = await resolveWorkspacePath(worktree, input.path);
  const { buffer, truncated } = await readPrefix(target, READ_LIMIT);
  const text = textContents(buffer, truncated);
  const fileLines = lines(text);
  return {
    path: workspaceRelative(worktree, target.candidate),
    content:
      startLine === undefined && endLine === undefined
        ? text
        : fileLines.slice((startLine ?? 1) - 1, endLine).join("\n"),
    totalLines: fileLines.length,
    truncated,
  };
}

export interface WriteFileInput {
  path: string;
  content: string;
}

export async function writeFile(
  worktree: string,
  input: WriteFileInput,
): Promise<{ path: string; bytes: number }> {
  const bytes = Buffer.byteLength(input.content);
  if (bytes > WRITE_LIMIT) throw new RunnerError("limit", "The file content exceeds 1 MiB.");
  const target = await resolveWorkspacePath(worktree, input.path);
  if (target.physical === target.root) {
    throw new RunnerError("invalid_input", "The workspace entry is not a file.");
  }
  try {
    await withWorkspaceEntry(target, true, async (entry) => {
      // Opening without O_TRUNC keeps an existing file unchanged until its
      // descriptor has been verified. Parent traversal is descriptor-bound on Linux.
      const handle = await open(
        entry,
        constants.O_WRONLY | constants.O_CREAT | constants.O_NONBLOCK | NO_FOLLOW,
      );
      try {
        if (!(await handle.stat()).isFile()) {
          throw new RunnerError("invalid_input", "The workspace entry is not a file.");
        }
        await verifyWorkspaceHandle(target.root, handle, target.physical);
        await handle.truncate(0);
        await handle.writeFile(input.content);
      } finally {
        await handle.close();
      }
    });
  } catch (error) {
    translate(error);
  }
  return { path: workspaceRelative(worktree, target.candidate), bytes };
}

export interface EditFileInput {
  path: string;
  oldText: string;
  newText: string;
}

export async function editFile(worktree: string, input: EditFileInput): Promise<{ path: string }> {
  if (!input.oldText) throw new RunnerError("invalid_input", "The old text must not be empty.");
  const target = await resolveWorkspacePath(worktree, input.path);
  if (target.physical === target.root) {
    throw new RunnerError("invalid_input", "The workspace entry is not a file.");
  }
  try {
    await withWorkspaceEntry(target, false, async (entry) => {
      const handle = await open(entry, constants.O_RDWR | constants.O_NONBLOCK | NO_FOLLOW);
      try {
        if (!(await handle.stat()).isFile()) {
          throw new RunnerError("invalid_input", "The workspace entry is not a file.");
        }
        await verifyWorkspaceHandle(target.root, handle, target.physical);
        const { buffer, truncated } = await readFrom(handle, WRITE_LIMIT);
        if (truncated) throw new RunnerError("limit", "The file content exceeds 1 MiB.");
        const text = textContents(buffer, false, true);
        const first = text.indexOf(input.oldText);
        if (first < 0) throw new RunnerError("not_found", "The text was not found.");
        let count = 1;
        for (
          let next = text.indexOf(input.oldText, first + 1);
          next !== -1;
          next = text.indexOf(input.oldText, next + 1)
        ) {
          count++;
        }
        if (count > 1) {
          throw new RunnerError(
            "conflict",
            `The text occurs ${count} times; include more context.`,
          );
        }
        const content =
          text.slice(0, first) + input.newText + text.slice(first + input.oldText.length);
        if (Buffer.byteLength(content) > WRITE_LIMIT) {
          throw new RunnerError("limit", "The file content exceeds 1 MiB.");
        }
        // Read and update the same verified file rather than reopening the path.
        await verifyWorkspaceHandle(target.root, handle, target.physical);
        await handle.truncate(0);
        await handle.writeFile(content);
      } finally {
        await handle.close();
      }
    });
  } catch (error) {
    translate(error);
  }
  return { path: workspaceRelative(worktree, target.candidate) };
}

export async function deleteFile(worktree: string, input: { path: string }): Promise<void> {
  // Unlink the named entry, not the target of a stable internal link.
  const validated = await resolveWorkspacePath(worktree, input.path);
  if (validated.physical === validated.root) {
    throw new RunnerError("invalid_input", "The workspace entry is not a file.");
  }
  const parent = await resolveWorkspacePath(
    worktree,
    path.dirname(workspaceRelative(worktree, validated.candidate)),
  );
  try {
    await withWorkspaceEntry(validated, false, async (entry) => {
      if (!(await lstat(entry)).isFile()) {
        throw new RunnerError("invalid_input", "The workspace entry is not a file.");
      }
    });
    await withWorkspaceDirectory(parent.root, parent.physical, false, async (directory) => {
      await unlink(path.join(directory, path.basename(validated.candidate)));
    });
  } catch (error) {
    translate(error);
  }
}

export interface DirectoryEntry {
  name: string;
  type: "file" | "dir" | "symlink" | "other";
  size?: number;
}

function byName(a: { name: string }, b: { name: string }) {
  return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
}

export async function listDir(
  worktree: string,
  input: { path?: string } = {},
): Promise<{ entries: DirectoryEntry[]; truncated: boolean }> {
  const target = await resolveWorkspacePath(worktree, input.path ?? ".");
  try {
    return await withWorkspaceDirectory(target.root, target.physical, false, async (entry) => {
      const candidates = (await readdir(entry, { withFileTypes: true }))
        .filter((entry) => entry.name.toLowerCase() !== ".git")
        .sort(byName);
      const entries: DirectoryEntry[] = [];
      for (const item of candidates.slice(0, 1000)) {
        if (item.isFile()) {
          const info = await lstat(path.join(entry, item.name));
          entries.push({ name: item.name, type: "file", size: info.size });
        } else {
          const type = item.isDirectory() ? "dir" : item.isSymbolicLink() ? "symlink" : "other";
          entries.push({ name: item.name, type });
        }
      }
      return { entries, truncated: candidates.length > 1000 };
    });
  } catch (error) {
    return translate(error);
  }
}

export interface SearchCodeInput {
  query: string;
  regex?: boolean;
  caseSensitive?: boolean;
  path?: string;
  maxResults?: number;
}

export interface CodeMatch {
  path: string;
  line: number;
  text: string;
}

export function isMissingSearchDescendant(isRoot: boolean, error: unknown): boolean {
  if (isRoot) return false;
  return error instanceof RunnerError
    ? error.error.code === "not_found"
    : errorCode(error) === "ENOENT";
}

/** Bound the caller's wait even when a filesystem operation has not returned yet. */
export async function withinSearchDeadline<T>(
  run: (checkTime: () => number) => Promise<T>,
): Promise<T> {
  const deadline = performance.now() + SEARCH_TIMEOUT_MS;
  let expired = false;
  const timeoutError = () =>
    new RunnerError("timeout", "The workspace search exceeded its time limit.");
  const checkTime = () => {
    const remaining = deadline - performance.now();
    if (expired || remaining <= 0) throw timeoutError();
    return remaining;
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        expired = true;
        reject(timeoutError());
      }, SEARCH_TIMEOUT_MS);
    });
    return await Promise.race([timeout, run(checkTime)]);
  } finally {
    clearTimeout(timer);
  }
}

export function searchCode(
  worktree: string,
  input: SearchCodeInput,
  checkTime?: () => number,
): Promise<{ matches: CodeMatch[]; truncated: boolean }> {
  if (checkTime !== undefined) return searchCodeWithin(worktree, input, checkTime);
  return withinSearchDeadline((check) => searchCodeWithin(worktree, input, check));
}

async function searchCodeWithin(
  worktree: string,
  input: SearchCodeInput,
  checkTime: () => number,
): Promise<{ matches: CodeMatch[]; truncated: boolean }> {
  const requested = input.maxResults ?? 200;
  if (
    !input.query ||
    input.query.length > 500 ||
    !Number.isSafeInteger(requested) ||
    requested < 1
  ) {
    throw new RunnerError("invalid_input", "The search query or result limit is invalid.");
  }
  const max = Math.min(requested, SEARCH_MAX_RESULTS);
  const caseSensitive = input.caseSensitive ?? true;
  let match: (value: string) => boolean;
  if (input.regex) {
    let pattern: RegExp;
    try {
      pattern = new RegExp(input.query, caseSensitive ? "" : "i");
    } catch {
      throw new RunnerError("invalid_input", "The search regular expression is invalid.");
    }
    // The script text is fixed. A VM deadline prevents expensive user patterns
    // from tying up the runner on a single line.
    const scope = { pattern, value: "" };
    const context = createContext(scope);
    const check = new Script("pattern.test(value)");
    match = (value) => {
      if (value.length > 10_000) return false;
      scope.value = value;
      const timeout = Math.max(1, Math.min(100, Math.floor(checkTime())));
      try {
        return check.runInContext(context, { timeout }) === true;
      } catch {
        throw new RunnerError("timeout", "The search regular expression exceeded its time limit.");
      }
    };
  } else {
    const needle = caseSensitive ? input.query : input.query.toLowerCase();
    match = (value) => (caseSensitive ? value : value.toLowerCase()).includes(needle);
  }

  checkTime();
  const { candidate: root } = await resolveWorkspacePath(worktree, input.path ?? ".", false);
  checkTime();
  // Explicit search roots follow the same no-links policy as the traversal.
  let rootComponent = path.resolve(worktree);
  for (const name of path.relative(worktree, root).split(path.sep).filter(Boolean)) {
    rootComponent = path.join(rootComponent, name);
    try {
      checkTime();
      if ((await lstat(rootComponent)).isSymbolicLink()) return { matches: [], truncated: false };
    } catch (error) {
      return translate(error);
    }
  }
  const matches: CodeMatch[] = [];
  let truncated = false;
  let bytes = Buffer.byteLength(JSON.stringify({ matches: [], truncated: false }));
  const stack = [root];
  while (stack.length > 0 && !truncated) {
    checkTime();
    const target = stack.pop();
    if (target === undefined) break;
    const rel = workspaceRelative(worktree, target);
    if (rel.split("/").some((part) => part === "node_modules" || part.toLowerCase() === ".git")) {
      continue;
    }
    try {
      // Search must not follow links, even those that remain inside the worktree.
      const entry = await resolveWorkspacePath(worktree, rel, false);
      checkTime();
      const info = await withWorkspaceEntry(entry, false, (bound) => {
        checkTime();
        return entry.physical === entry.root ? stat(bound) : lstat(bound);
      });
      checkTime();
      if (info.isSymbolicLink()) continue;
      if (info.isDirectory()) {
        const entries = await withWorkspaceDirectory(
          entry.root,
          entry.physical,
          false,
          async (bound) => {
            checkTime();
            const names: Dirent[] = [];
            for await (const item of await opendir(bound)) {
              checkTime();
              if (item.isDirectory() || item.isFile()) names.push(item);
            }
            return names.sort(byName);
          },
        );
        for (const entry of entries.reverse()) {
          if (entry.isDirectory() || entry.isFile()) stack.push(path.join(target, entry.name));
        }
        continue;
      }
      if (!info.isFile() || info.size > WRITE_LIMIT) continue;
      const { buffer, truncated: fileTruncated } = await readPrefix(entry, WRITE_LIMIT, checkTime);
      checkTime();
      if (fileTruncated || buffer.subarray(0, BINARY_PROBE).includes(0)) continue;
      const fileLines = lines(Buffer.from(buffer).toString("utf8"));
      for (const [index, value] of fileLines.entries()) {
        checkTime();
        if (!match(value)) continue;
        const result = { path: rel, line: index + 1, text: value.slice(0, 300) };
        const resultBytes =
          Buffer.byteLength(JSON.stringify(result)) + (matches.length > 0 ? 1 : 0);
        if (matches.length === max || bytes + resultBytes > SEARCH_MAX_BYTES) {
          truncated = true;
          break;
        }
        bytes += resultBytes;
        matches.push(result);
      }
    } catch (error) {
      if (!isMissingSearchDescendant(target === root, error)) translate(error);
    }
  }

  checkTime();
  return { matches, truncated };
}
