import { constants } from "node:fs";
import {
  lstat,
  mkdir,
  open,
  readdir,
  stat,
  unlink,
  writeFile as writeFsFile,
} from "node:fs/promises";
import path from "node:path";
import { createContext, Script } from "node:vm";
import { errorCode, RunnerError } from "./errors.js";
import { resolveInside, workspaceRelative } from "./paths.js";

const READ_LIMIT = 256 * 1024;
const WRITE_LIMIT = 1024 * 1024;
const BINARY_PROBE = 8 * 1024;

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

function textContents(buffer: Buffer, truncated: boolean): string {
  if (buffer.subarray(0, BINARY_PROBE).includes(0)) {
    throw new RunnerError("invalid_input", "The file looks binary.");
  }
  return new TextDecoder().decode(buffer, { stream: truncated });
}

async function readPrefix(
  target: string,
  max: number,
): Promise<{
  buffer: Buffer;
  truncated: boolean;
}> {
  try {
    if (!(await stat(target)).isFile()) {
      throw new RunnerError("invalid_input", "The workspace entry is not a file.");
    }
    const handle = await open(target, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      if (!(await handle.stat()).isFile()) {
        throw new RunnerError("invalid_input", "The workspace entry is not a file.");
      }
      const data = Buffer.allocUnsafe(max + 1);
      let offset = 0;
      while (offset < data.length) {
        const { bytesRead } = await handle.read(data, offset, data.length - offset, null);
        if (bytesRead === 0) break;
        offset += bytesRead;
      }
      return { buffer: data.subarray(0, Math.min(offset, max)), truncated: offset > max };
    } finally {
      await handle.close();
    }
  } catch (error) {
    return translate(error);
  }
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
  const target = await resolveInside(worktree, input.path);
  const { buffer, truncated } = await readPrefix(target, READ_LIMIT);
  const text = textContents(buffer, truncated);
  const fileLines = lines(text);
  return {
    path: workspaceRelative(worktree, target),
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

async function createParents(worktree: string, target: string) {
  const names = path.relative(worktree, path.dirname(target)).split(path.sep).filter(Boolean);
  let rel = ".";
  for (const name of names) {
    rel = path.join(rel, name);
    const dir = await resolveInside(worktree, rel);
    try {
      await mkdir(dir);
    } catch (error) {
      if (errorCode(error) !== "EEXIST") translate(error);
    }
    try {
      const checked = await resolveInside(worktree, rel);
      if (!(await stat(checked)).isDirectory()) {
        throw new RunnerError("invalid_input", "A parent workspace entry is not a directory.");
      }
    } catch (error) {
      translate(error);
    }
  }
}

export async function writeFile(
  worktree: string,
  input: WriteFileInput,
): Promise<{ path: string; bytes: number }> {
  const bytes = Buffer.byteLength(input.content);
  if (bytes > WRITE_LIMIT) throw new RunnerError("limit", "The file content exceeds 1 MiB.");
  const target = await resolveInside(worktree, input.path);
  if (workspaceRelative(worktree, target) === ".") {
    throw new RunnerError("invalid_input", "The workspace entry is not a file.");
  }
  try {
    await createParents(worktree, target);
    const checked = await resolveInside(worktree, input.path);
    try {
      if (!(await stat(checked)).isFile()) {
        throw new RunnerError("invalid_input", "The workspace entry is not a file.");
      }
    } catch (error) {
      if (errorCode(error) !== "ENOENT") throw error;
    }
    await writeFsFile(checked, input.content, {
      flag: constants.O_WRONLY | constants.O_TRUNC | constants.O_CREAT | constants.O_NONBLOCK,
    });
  } catch (error) {
    translate(error);
  }
  return { path: workspaceRelative(worktree, target), bytes };
}

export interface EditFileInput {
  path: string;
  oldText: string;
  newText: string;
}

export async function editFile(worktree: string, input: EditFileInput): Promise<{ path: string }> {
  if (!input.oldText) throw new RunnerError("invalid_input", "The old text must not be empty.");
  const target = await resolveInside(worktree, input.path);
  const { buffer, truncated } = await readPrefix(target, WRITE_LIMIT);
  if (truncated) throw new RunnerError("limit", "The file content exceeds 1 MiB.");
  const text = textContents(buffer, false);
  let count = 0;
  let first = -1;
  let next = text.indexOf(input.oldText);
  while (next !== -1) {
    if (first === -1) first = next;
    count += 1;
    next = text.indexOf(input.oldText, next + 1);
  }
  if (count === 0) throw new RunnerError("not_found", "The text was not found.");
  if (count > 1) {
    throw new RunnerError("conflict", `The text occurs ${count} times; include more context.`);
  }
  const result = await writeFile(worktree, {
    path: input.path,
    content: text.slice(0, first) + input.newText + text.slice(first + input.oldText.length),
  });
  return { path: result.path };
}

export async function deleteFile(worktree: string, input: { path: string }): Promise<void> {
  const target = await resolveInside(worktree, input.path);
  try {
    if (!(await stat(target)).isFile()) {
      throw new RunnerError("invalid_input", "The workspace entry is not a file.");
    }
    await unlink(target);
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
  const target = await resolveInside(worktree, input.path ?? ".");
  try {
    const candidates = (await readdir(target, { withFileTypes: true }))
      .filter((entry) => entry.name.toLowerCase() !== ".git")
      .sort(byName);
    const entries: DirectoryEntry[] = [];
    for (const item of candidates.slice(0, 1000)) {
      if (item.isFile()) {
        const info = await lstat(path.join(target, item.name));
        entries.push({ name: item.name, type: "file", size: info.size });
      } else {
        const type = item.isDirectory() ? "dir" : item.isSymbolicLink() ? "symlink" : "other";
        entries.push({ name: item.name, type });
      }
    }
    return { entries, truncated: candidates.length > 1000 };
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

export async function searchCode(
  worktree: string,
  input: SearchCodeInput,
): Promise<{ matches: CodeMatch[]; truncated: boolean }> {
  const max = input.maxResults ?? 200;
  if (!input.query || input.query.length > 500 || !Number.isSafeInteger(max) || max < 1) {
    throw new RunnerError("invalid_input", "The search query or result limit is invalid.");
  }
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
      try {
        return check.runInContext(context, { timeout: 100 }) === true;
      } catch {
        throw new RunnerError("timeout", "The search regular expression exceeded its time limit.");
      }
    };
  } else {
    const needle = caseSensitive ? input.query : input.query.toLowerCase();
    match = (value) => (caseSensitive ? value : value.toLowerCase()).includes(needle);
  }

  const root = await resolveInside(worktree, input.path ?? ".");
  // Explicit search roots follow the same no-links policy as the traversal.
  let rootComponent = path.resolve(worktree);
  for (const name of path.relative(worktree, root).split(path.sep).filter(Boolean)) {
    rootComponent = path.join(rootComponent, name);
    try {
      if ((await lstat(rootComponent)).isSymbolicLink()) return { matches: [], truncated: false };
    } catch (error) {
      return translate(error);
    }
  }
  const matches: CodeMatch[] = [];
  let truncated = false;
  const stack = [root];
  while (stack.length > 0 && !truncated) {
    const target = stack.pop();
    if (target === undefined) break;
    const rel = workspaceRelative(worktree, target);
    if (rel.split("/").some((part) => part === "node_modules" || part.toLowerCase() === ".git")) {
      continue;
    }
    try {
      // Search must not follow links, even those that remain inside the worktree.
      const info = await lstat(target);
      if (info.isSymbolicLink()) continue;
      if (info.isDirectory()) {
        const entries = (await readdir(target, { withFileTypes: true })).sort(byName);
        for (const entry of entries.reverse()) {
          if (entry.isDirectory() || entry.isFile()) stack.push(path.join(target, entry.name));
        }
        continue;
      }
      if (!info.isFile() || info.size > WRITE_LIMIT) continue;
      await resolveInside(worktree, rel);
      const { buffer, truncated: fileTruncated } = await readPrefix(target, WRITE_LIMIT);
      if (fileTruncated || buffer.subarray(0, BINARY_PROBE).includes(0)) continue;
      const fileLines = lines(Buffer.from(buffer).toString("utf8"));
      for (const [index, value] of fileLines.entries()) {
        if (!match(value)) continue;
        if (matches.length === max) {
          truncated = true;
          break;
        }
        matches.push({ path: rel, line: index + 1, text: value.slice(0, 300) });
      }
    } catch (error) {
      if (target === root || error instanceof RunnerError) throw error;
      if (errorCode(error) !== "ENOENT") translate(error);
    }
  }

  return { matches, truncated };
}
