import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { type FileHandle, lstat, open, readlink, realpath, rm } from "node:fs/promises";
import path from "node:path";
import { errorCode, RunnerError } from "./errors.js";
import {
  NO_FOLLOW,
  resolveWorkspacePath,
  verifyWorkspaceHandle,
  withWorkspaceEntry,
} from "./paths.js";
import type { Workspaces } from "./workspaces.js";

const BLOCK = 512;
const MAX_PATH = 1024;
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
export interface ArchiveEntry {
  path: string;
  kind: "file" | "directory" | "symlink";
  mode: number;
  size: number;
  sha256?: string;
  target?: string;
}
interface ArchiveLimits {
  bytes?: number;
  entries?: number;
}
function fail(reason: string, name = ""): never {
  const safe = Buffer.from(name)
    .subarray(0, 256)
    .toString("utf8")
    .replace(/\p{Cc}/gu, "?");
  throw new RunnerError("invalid_input", `${reason}${safe ? ": " + safe : ""}`);
}
function decode(bytes: Buffer): string {
  try {
    return decoder.decode(bytes);
  } catch {
    return fail("Invalid UTF-8 archive name");
  }
}
function checkName(name: string) {
  if (
    Buffer.byteLength(name) > MAX_PATH ||
    path.posix.isAbsolute(name) ||
    path.win32.isAbsolute(name) ||
    name.includes("\0") ||
    name
      .split("/")
      .some(
        (x) =>
          !x || x === "." || x === ".." || x.toLowerCase() === ".git" || Buffer.byteLength(x) > 255,
      )
  )
    fail("Unsafe archive path", name);
}
function checkTarget(name: string, target: string) {
  if (
    !target ||
    path.posix.isAbsolute(target) ||
    path.win32.isAbsolute(target) ||
    target.includes("\0") ||
    Buffer.byteLength(target) > MAX_PATH
  )
    fail("Unsafe symbolic link", name);
  const stack = name.split("/").slice(0, -1);
  for (const part of target.split("/")) {
    if (part === ".." && stack.pop() === undefined) fail("Link escapes workspace", name);
    if (part.toLowerCase() === ".git") fail("Link enters Git metadata", name);
    if (part && part !== "." && part !== "..") stack.push(part);
  }
}
function records(bytes: Buffer): Buffer[] {
  const result: Buffer[] = [];
  let offset = 0;
  while (offset < bytes.length) {
    const end = bytes.indexOf(0, offset);
    if (end < 0 || end === offset) fail("Invalid Git listing");
    result.push(bytes.subarray(offset, end));
    offset = end + 1;
  }
  return result;
}
function field(header: Buffer, offset: number, length: number, value: string) {
  const data = Buffer.from(value);
  if (data.length > length) fail("Tar field overflow");
  data.copy(header, offset);
}
function octal(header: Buffer, offset: number, length: number, value: number) {
  field(header, offset, length, value.toString(8).padStart(length - 1, "0") + "\0");
}
function header(name: string, mode: number, size: number, type: string, target = ""): Buffer {
  const result = Buffer.alloc(BLOCK);
  const split = name.lastIndexOf("/");
  if (Buffer.byteLength(name) > 100 && split > 0) {
    field(result, 0, 100, name.slice(split + 1));
    field(result, 345, 155, name.slice(0, split));
  } else field(result, 0, 100, name);
  octal(result, 100, 8, mode);
  octal(result, 108, 8, 1000);
  octal(result, 116, 8, 1000);
  octal(result, 124, 12, size);
  octal(result, 136, 12, 0);
  result.fill(32, 148, 156);
  field(result, 156, 1, type);
  field(result, 157, 100, target);
  field(result, 257, 8, "ustar\x0000");
  octal(result, 329, 8, 0);
  octal(result, 337, 8, 0);
  field(
    result,
    148,
    8,
    result
      .reduce((sum, b) => sum + b, 0)
      .toString(8)
      .padStart(6, "0") + "\0 ",
  );
  return result;
}
function pax(key: string, value: string): Buffer {
  const rest = Buffer.from(` ${key}=${value}\n`);
  let len = rest.length + 1;
  while (rest.length + String(len).length !== len) len = rest.length + String(len).length;
  return Buffer.concat([Buffer.from(String(len)), rest]);
}
const padding = (size: number) => Buffer.alloc((BLOCK - (size % BLOCK)) % BLOCK);
class ArchiveWriter {
  total = 0;
  count = 0;
  constructor(
    readonly file: FileHandle,
    readonly limit: number,
    readonly maxEntries: number,
  ) {}
  async write(data: Buffer) {
    if (this.total + data.length > this.limit)
      throw new RunnerError("limit", "Archive byte limit exceeded.");
    for (let offset = 0; offset < data.length; ) {
      const { bytesWritten } = await this.file.write(
        data,
        offset,
        data.length - offset,
        this.total + offset,
      );
      if (!bytesWritten) fail("Archive write failed");
      offset += bytesWritten;
    }
    this.total += data.length;
  }
  async entry(name: string, mode: number, size: number, type: string, target = "") {
    const extensions: Buffer[] = [];
    const split = name.lastIndexOf("/");
    if (
      Buffer.byteLength(name) > 100 &&
      (split < 1 ||
        Buffer.byteLength(name.slice(0, split)) > 155 ||
        Buffer.byteLength(name.slice(split + 1)) > 100)
    ) {
      extensions.push(pax("path", name));
      name = "PaxPath";
    }
    if (Buffer.byteLength(target) > 100) {
      extensions.push(pax("linkpath", target));
      target = "PaxLink";
    }
    if (extensions.length) {
      this.increment();
      const content = Buffer.concat(extensions);
      await this.write(header("PaxHeader", 0o644, content.length, "x"));
      await this.write(content);
      await this.write(padding(content.length));
    }
    this.increment();
    await this.write(header(name, mode, size, type, target));
  }
  increment() {
    if (++this.count > this.maxEntries)
      throw new RunnerError("limit", "Archive entry limit exceeded.");
  }
}
function same(a: Awaited<ReturnType<typeof lstat>>, b: Awaited<ReturnType<typeof lstat>>) {
  return (
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.size === b.size &&
    a.mtimeMs === b.mtimeMs &&
    a.ctimeMs === b.ctimeMs &&
    a.mode === b.mode
  );
}
async function verifyParent(entry: string, physical: string) {
  if ((await realpath(path.dirname(entry))) !== path.dirname(physical))
    fail("Workspace parent moved", physical);
}
async function archiveFile(
  writer: ArchiveWriter,
  entry: string,
  root: string,
  physical: string,
  name: string,
  before: Awaited<ReturnType<typeof lstat>>,
): Promise<ArchiveEntry> {
  const fd = await open(entry, constants.O_RDONLY | constants.O_NONBLOCK | NO_FOLLOW);
  try {
    await verifyWorkspaceHandle(root, fd, physical);
    const opened = await fd.stat();
    if (!opened.isFile() || !same(before, opened)) fail("File changed before read", name);
    const size = opened.size;
    const mode = opened.mode & 0o111 ? 0o755 : 0o644;
    if (!Number.isSafeInteger(size) || size < 0 || size + writer.total > writer.limit)
      throw new RunnerError("limit", "Archive byte limit exceeded.");
    await writer.entry(name, mode, size, "0");
    const sha = createHash("sha256");
    const buffer = Buffer.alloc(64 * 1024);
    for (let offset = 0; offset < size; ) {
      const { bytesRead } = await fd.read(
        buffer,
        0,
        Math.min(size - offset, buffer.length),
        offset,
      );
      if (!bytesRead) fail("File changed during read", name);
      const data = buffer.subarray(0, bytesRead);
      sha.update(data);
      await writer.write(data);
      offset += bytesRead;
    }
    if (!same(opened, await fd.stat()) || !same(opened, await lstat(entry)))
      fail("File changed during read", name);
    await verifyWorkspaceHandle(root, fd, physical);
    await writer.write(padding(size));
    return { path: name, kind: "file", mode, size, sha256: sha.digest("hex") };
  } finally {
    await fd.close();
  }
}
// Untracked special files omitted by Git are intentionally not enumerated.
async function listedPaths(ws: Workspaces, issueId: string) {
  const opts = { guarded: true, maxBuffer: 256 * 1024 * 1024 };
  const stage = await ws.runWorktreeGit(issueId, ["ls-files", "--stage", "-z", "--cached"], opts);
  const tracked = new Set<string>();
  for (const item of records(stage.stdout)) {
    tracked.add(decode(item.subarray(item.indexOf(9) + 1)));
    if (item.subarray(0, 7).toString() === "160000 ")
      fail("Submodule cannot be archived", decode(item.subarray(item.indexOf(9) + 1)));
  }
  const listed = await ws.runWorktreeGit(
    issueId,
    ["ls-files", "-z", "--cached", "--others", "--exclude-standard"],
    opts,
  );
  return { names: [...new Set(records(listed.stdout).map(decode))].sort(), tracked };
}
async function parents(
  writer: ArchiveWriter,
  work: string,
  name: string,
  seen: Map<string, ArchiveEntry>,
) {
  const components = name.split("/");
  for (let i = 1; i < components.length; i++) {
    const parent = components.slice(0, i).join("/");
    const target = await resolveWorkspacePath(work, parent, false);
    await withWorkspaceEntry(target, false, async (entry) => {
      await verifyParent(entry, target.physical);
      const info = await lstat(entry);
      if (!info.isDirectory() || info.isSymbolicLink()) fail("Unsafe parent directory", parent);
      try {
        await lstat(path.join(entry, ".git"));
        fail("Nested Git repository", parent);
      } catch (e) {
        if (errorCode(e) !== "ENOENT") throw e;
      }
      if (!seen.has(parent)) {
        await writer.entry(parent, 0o755, 0, "5");
        seen.set(parent, { path: parent, kind: "directory", mode: 0o755, size: 0 });
      }
      await verifyParent(entry, target.physical);
    });
  }
}
export async function createSandboxArchive(
  ws: Workspaces,
  issueId: string,
  output: string,
  limits: ArchiveLimits = {},
): Promise<ArchiveEntry[]> {
  const work = await ws.requireWorktree(issueId);
  const { names, tracked } = await listedPaths(ws, issueId);
  const seen = new Map<string, ArchiveEntry>();
  if (
    !Number.isSafeInteger(limits.bytes ?? 0) ||
    !Number.isSafeInteger(limits.entries ?? 0) ||
    (limits.bytes ?? 0) < 0 ||
    (limits.entries ?? 0) < 0
  )
    fail("Invalid archive limits");
  const fd = await open(output, "wx", 0o600).catch(() => fail("Cannot create archive output"));
  let complete = false;
  try {
    const writer = new ArchiveWriter(
      fd,
      Math.min(limits.bytes ?? 256 * 1024 * 1024, 256 * 1024 * 1024),
      Math.min(limits.entries ?? 100000, 100000),
    );
    for (const name of names) {
      checkName(name);
      const target = await resolveWorkspacePath(work, name, false);
      let observed = false;
      try {
        await withWorkspaceEntry(target, false, async (entry) => {
          await verifyParent(entry, target.physical);
          const info = await lstat(entry);
          observed = true;
          if (info.isDirectory()) fail("Nested repository or directory in Git listing", name);
          if (!info.isFile() && !info.isSymbolicLink())
            fail("Special file cannot be archived", name);
          await parents(writer, work, name, seen);
          await verifyParent(entry, target.physical);
          if (info.isSymbolicLink()) {
            const link = decode(await readlink(entry, { encoding: "buffer" }));
            checkTarget(name, link);
            if (!same(info, await lstat(entry))) fail("Symbolic link changed", name);
            await writer.entry(name, 0o755, 0, "2", link);
            seen.set(name, { path: name, kind: "symlink", mode: 0o755, size: 0, target: link });
          } else {
            seen.set(
              name,
              await archiveFile(writer, entry, target.root, target.physical, name, info),
            );
          }
          await verifyParent(entry, target.physical);
        });
      } catch (e) {
        if (errorCode(e) !== "ENOENT") throw e; // Only deleted tracked paths can be omitted; disappearance after a header is fatal.
        if (observed || !tracked.has(name)) fail("File disappeared", name);
        try {
          await lstat(target.physical);
          fail("Workspace path changed", name);
        } catch (err) {
          if (errorCode(err) !== "ENOENT") throw err;
        }
      }
    }
    await writer.write(Buffer.alloc(BLOCK * 2));
    await fd.close();
    complete = true;
    return [...seen.values()];
  } catch (e) {
    if (e instanceof RunnerError) throw e;
    return fail("Workspace archive could not be created");
  } finally {
    if (!complete) {
      try {
        await fd.close();
      } finally {
        await rm(output, { force: true });
      }
    }
  }
}
