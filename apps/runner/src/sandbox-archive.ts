import { createHash } from "node:crypto";
import { constants } from "node:fs";
import {
  type FileHandle,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readlink,
  realpath,
  rm,
} from "node:fs/promises";
import path from "node:path";
import { errorCode, RunnerError } from "./errors.js";
import {
  isInside,
  NO_FOLLOW,
  resolveWorkspacePath,
  verifyWorkspaceHandle,
  withWorkspaceDirectory,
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
function checkName(name: string, allowGit = false) {
  if (
    Buffer.byteLength(name) > MAX_PATH ||
    path.posix.isAbsolute(name) ||
    path.win32.isAbsolute(name) ||
    name.includes("\0") ||
    name
      .split("/")
      .some(
        (x) =>
          !x ||
          x === "." ||
          x === ".." ||
          (!allowGit && x.toLowerCase() === ".git") ||
          Buffer.byteLength(x) > 255,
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
  let named = false;
  for (const part of target.split("/")) {
    if (part === ".." && (named || stack.pop() === undefined)) fail("Link escapes workspace", name);
    if (part.toLowerCase() === ".git") fail("Link enters Git metadata", name);
    if (part && part !== "." && part !== "..") named = true;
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
function checkListLimit(stdout: Buffer, truncated: boolean, maxEntries: number) {
  const exceeded = () => {
    throw new RunnerError("limit", "Workspace file list limit exceeded.");
  };
  if (truncated || stdout.length > 32 * 1024 * 1024) exceeded();
  let count = 0;
  for (let offset = stdout.indexOf(0); offset >= 0; offset = stdout.indexOf(0, offset + 1)) {
    if (++count > maxEntries) exceeded();
  }
}
// Untracked special files omitted by Git are intentionally not enumerated.
async function listedPaths(ws: Workspaces, issueId: string, maxEntries: number) {
  const opts = { guarded: true, maxBuffer: 32 * 1024 * 1024, allowTruncated: true };
  const stage = await ws.runWorktreeGit(issueId, ["ls-files", "--stage", "-z", "--cached"], opts);
  checkListLimit(stage.stdout, stage.truncated, maxEntries);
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
  checkListLimit(listed.stdout, listed.truncated, maxEntries);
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
    const previous = seen.get(parent);
    if (previous && previous.kind !== "directory")
      fail("Archive parent is not a directory", parent);
    if (previous) continue;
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
      await writer.entry(parent, 0o755, 0, "5");
      seen.set(parent, { path: parent, kind: "directory", mode: 0o755, size: 0 });
      await verifyParent(entry, target.physical);
    });
  }
}
async function statNoFollow(work: string, name: string) {
  const target = await resolveWorkspacePath(work, name, false);
  return withWorkspaceEntry(target, false, async (entry) => {
    await verifyParent(entry, target.physical);
    const info = await lstat(entry);
    await verifyParent(entry, target.physical);
    return info;
  });
}
async function deletedParent(work: string, parent: string, leaf = false) {
  const parts = parent.split("/");
  for (let i = 1; i <= parts.length; i++) {
    const name = parts.slice(0, i).join("/");
    try {
      const info = await statNoFollow(work, name);
      if (info.isSymbolicLink()) fail("Unsafe parent symbolic link", name);
      if (info.isFile()) return !leaf || i < parts.length;
      if (!info.isDirectory()) fail("Unsafe parent directory", name);
    } catch (e) {
      if (errorCode(e) === "ENOENT") return true;
      throw e;
    }
  }
  return false;
}
export async function createSandboxArchive(
  ws: Workspaces,
  issueId: string,
  output: string,
  limits: ArchiveLimits = {},
): Promise<ArchiveEntry[]> {
  const work = await ws.requireWorktree(issueId);
  const seen = new Map<string, ArchiveEntry>();
  if (
    !Number.isSafeInteger(limits.bytes ?? 0) ||
    !Number.isSafeInteger(limits.entries ?? 0) ||
    (limits.bytes ?? 0) < 0 ||
    (limits.entries ?? 0) < 0
  )
    fail("Invalid archive limits");
  const { names, tracked } = await listedPaths(
    ws,
    issueId,
    Math.min(limits.entries ?? 100000, 100000),
  );
  const fd = await open(output, "wx", 0o600).catch((e) => {
    throw new RunnerError(
      errorCode(e) === "EEXIST" ? "invalid_input" : "upstream",
      "Cannot create archive output",
    );
  });
  let complete = false;
  try {
    const writer = new ArchiveWriter(
      fd,
      Math.min(limits.bytes ?? 256 * 1024 * 1024, 256 * 1024 * 1024),
      Math.min(limits.entries ?? 100000, 100000),
    );
    const root = await realpath(work);
    for (const name of names) checkName(name);
    for (let i = 0; i < names.length; ) {
      const parent = path.dirname(names[i] ?? "");
      const physicalParent = path.join(root, parent);
      let j = i + 1;
      while (path.dirname(names[j] ?? "") === parent && j < names.length) j++;
      const batch = names.slice(i, j);
      i = j;
      let entered = false;
      try {
        await withWorkspaceDirectory(root, physicalParent, false, async (directory) => {
          entered = true;
          for (const name of batch) {
            const entry = path.join(directory, path.basename(name));
            const physical = path.join(root, name);
            await verifyParent(entry, physical);
            const info = await lstat(entry).catch(async (e) => {
              if (errorCode(e) !== "ENOENT" || !tracked.has(name)) throw e;
              await verifyParent(entry, physical);
              if (!(await deletedParent(work, name, true))) fail("Workspace path changed", name);
              return null;
            });
            if (!info) continue;
            if (info.isDirectory() && tracked.has(name)) {
              await withWorkspaceDirectory(root, physical, false, async (directory) => {
                const metadata = path.join(directory, ".git");
                const expected = path.join(physical, ".git");
                await verifyParent(metadata, expected);
                try {
                  await lstat(metadata);
                  fail("Nested Git repository", name);
                } catch (e) {
                  if (errorCode(e) !== "ENOENT") throw e;
                }
                await verifyParent(metadata, expected);
              });
              continue;
            }
            if (info.isDirectory()) fail("Nested repository or directory in Git listing", name);
            if (!info.isFile() && !info.isSymbolicLink())
              fail("Special file cannot be archived", name);
            await parents(writer, work, name, seen);
            await verifyParent(entry, physical);
            if (info.isSymbolicLink()) {
              const link = decode(await readlink(entry, { encoding: "buffer" }));
              checkTarget(name, link);
              if (!same(info, await lstat(entry))) fail("Symbolic link changed", name);
              await writer.entry(name, 0o755, 0, "2", link);
              seen.set(name, { path: name, kind: "symlink", mode: 0o755, size: 0, target: link });
            } else seen.set(name, await archiveFile(writer, entry, root, physical, name, info));
            await verifyParent(entry, physical);
          }
        });
      } catch (e) {
        if (entered || !["ENOENT", "ENOTDIR"].includes(errorCode(e) ?? "")) throw e;
        if (!batch.every((name) => tracked.has(name)) || !(await deletedParent(work, parent)))
          throw e;
      }
    }
    await writer.write(Buffer.alloc(BLOCK * 2));
    await fd.close();
    complete = true;
    return [...seen.values()];
  } catch (e) {
    if (e instanceof RunnerError) throw e;
    throw new RunnerError("upstream", "Workspace archive could not be created");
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
interface ReceivedEntry {
  path: string;
  type: string;
  target: string;
  size: number;
  mode: number;
  offset: number;
  xattr: boolean;
}
interface PaxFields {
  path?: string;
  linkpath?: string;
  xattr: boolean;
}
async function readAt(file: FileHandle, position: number, length: number): Promise<Buffer> {
  const bytes = Buffer.alloc(length);
  for (let i = 0; i < length; ) {
    const { bytesRead } = await file.read(bytes, i, length - i, position + i);
    if (!bytesRead) fail("Truncated archive");
    i += bytesRead;
  }
  return bytes;
}
function zero(bytes: Buffer): boolean {
  return bytes.every((x) => x === 0);
}
function tarText(bytes: Buffer): string {
  const end = bytes.indexOf(0);
  if (end < 0) return decode(bytes);
  if (!zero(bytes.subarray(end))) fail("Invalid tar string padding");
  return decode(bytes.subarray(0, end));
}
function tarNumber(bytes: Buffer, empty = false): number {
  const raw = bytes.toString("latin1");
  if (empty && /^[\0 ]+$/.test(raw)) return 0;
  if (!/^ *[0-7]+[\0 ]*$/.test(raw)) fail("Invalid tar numeric field");
  const result = Number.parseInt(raw.trimStart(), 8);
  if (!Number.isSafeInteger(result)) fail("Invalid tar numeric field");
  return result;
}
function tarHeader(bytes: Buffer) {
  if (!bytes.subarray(257, 265).equals(Buffer.from("ustar\0" + "00")))
    fail("Unsupported tar format");
  const checksum = tarNumber(bytes.subarray(148, 156));
  const computed = bytes.reduce((sum, b, i) => sum + (i >= 148 && i < 156 ? 32 : b), 0);
  if (checksum !== computed) fail("Invalid tar checksum");
  const name = tarText(bytes.subarray(0, 100));
  const prefix = tarText(bytes.subarray(345, 500));
  const mode = tarNumber(bytes.subarray(100, 108));
  for (const [start, end] of [
    [108, 116],
    [116, 124],
    [136, 148],
    [329, 337],
    [337, 345],
  ] as const)
    tarNumber(bytes.subarray(start, end), true);
  const size = tarNumber(bytes.subarray(124, 136));
  const type = String.fromCharCode(bytes[156] || 48);
  if (!["0", "1", "2", "3", "4", "5", "6", "7", "x"].includes(type))
    fail("Unsupported tar type", name);
  return {
    name: prefix ? prefix + "/" + name : name,
    type,
    size,
    mode: mode & 0o111 ? 0o755 : 0o644,
    target: tarText(bytes.subarray(157, 257)),
  };
}
// PAX body is metadata, not a file. Scan by bounded record prefix/key, skip xattr value.
async function parsePax(file: FileHandle, start: number, size: number): Promise<PaxFields> {
  const result: PaxFields = { xattr: false };
  const keys = new Set<string>();
  for (let cursor = 0; cursor < size; ) {
    const prefix = await readAt(file, start + cursor, Math.min(12, size - cursor));
    const space = prefix.indexOf(32);
    if (space < 1 || !/^[1-9][0-9]*$/.test(prefix.subarray(0, space).toString("latin1")))
      fail("Invalid PAX record length");
    const length = Number(prefix.subarray(0, space).toString("latin1"));
    if (length <= space + 2 || length > size - cursor) fail("Invalid PAX record length");
    const valueStart = cursor + space + 1;
    const last = cursor + length - 1;
    if ((await readAt(file, start + last, 1))[0] !== 10) fail("Invalid PAX record end");
    const keyBytes = await readAt(file, start + valueStart, Math.min(1024, last - valueStart));
    const equal = keyBytes.indexOf(61);
    if (equal < 1) fail("Invalid PAX key");
    const key = decode(keyBytes.subarray(0, equal));
    if (/[\0\n=]/.test(key) || keys.has(key) || keys.size >= 1024)
      fail("Invalid or duplicate PAX key");
    keys.add(key);
    const valueOffset = valueStart + equal + 1;
    const valueLength = last - valueOffset;
    if (key === "path" || key === "linkpath") {
      if (valueLength > MAX_PATH + 11) fail("PAX path limit exceeded");
      result[key] = decode(await readAt(file, start + valueOffset, valueLength));
    } else if (key === "mtime") {
      if (
        valueLength > 64 ||
        !/^-?[0-9]+(?:\.[0-9]+)?$/.test(
          decode(await readAt(file, start + valueOffset, valueLength)),
        )
      )
        fail("Invalid PAX time");
    } else if (key.startsWith("SCHILY.xattr.") && key.length > 13) result.xattr = true;
    else fail("Unsupported PAX key");
    cursor += length;
  }
  return result;
}
function receivedName(raw: string, type: string): string {
  const name = type === "5" && raw.endsWith("/") ? raw.slice(0, -1) : raw;
  if (!name.startsWith("workspace/")) fail("Archive path is outside workspace", raw);
  const relative = name.slice("workspace/".length);
  checkName(relative, true);
  if (process.platform === "win32" && relative.includes("\\"))
    fail("Invalid workspace path", relative);
  return relative;
}
async function readReceived(
  file: FileHandle,
  total: number,
  maxEntries: number,
): Promise<Map<string, ReceivedEntry>> {
  const entries = new Map<string, ReceivedEntry>();
  let pending: PaxFields | undefined;
  let root = false;
  let count = 0;
  for (let position = 0; position < total; ) {
    const block = await readAt(file, position, BLOCK);
    if (zero(block)) {
      if (!root || pending || total - position < 2 * BLOCK || (total - position) % BLOCK)
        fail("Invalid archive end");
      for (let offset = position; offset < total; offset += 64 * 1024) {
        if (!zero(await readAt(file, offset, Math.min(64 * 1024, total - offset))))
          fail("Nonzero archive trailing bytes");
      }
      for (const name of entries.keys()) {
        const parts = name.split("/");
        for (let i = 1; i < parts.length; i++) {
          const parent = entries.get(parts.slice(0, i).join("/"));
          if (parent && parent.type !== "5") fail("Archive parent is not a directory", name);
        }
      }
      return entries;
    }
    if (++count > maxEntries) throw new RunnerError("limit", "Archive entry limit exceeded.");
    const h = tarHeader(block);
    const offset = position + BLOCK;
    const padded = Math.ceil(h.size / BLOCK) * BLOCK;
    if (h.size > total - offset || padded > total - offset) fail("Truncated archive entry", h.name);
    if (padded > h.size && !zero(await readAt(file, offset + h.size, padded - h.size)))
      fail("Nonzero archive padding", h.name);
    position = offset + padded;
    if (h.type === "x") {
      if (!root || pending) fail("Unexpected PAX header", h.name);
      pending = await parsePax(file, offset, h.size);
      continue;
    }
    if (h.type !== "0" && h.type !== "7" && h.size !== 0)
      fail("Invalid archive entry size", h.name);
    const name = pending?.path ?? h.name;
    const target = pending?.linkpath ?? h.target;
    if (h.type !== "1" && h.type !== "2" && target) fail("Unexpected link target", name);
    if (!root) {
      if (h.type !== "5" || name !== "workspace/") fail("Missing workspace root");
      root = true;
      continue;
    }
    const relative = receivedName(name, h.type);
    if (entries.has(relative)) fail("Duplicate archive path", relative);
    entries.set(relative, {
      path: relative,
      type: h.type,
      target,
      size: h.size,
      mode: h.mode,
      offset,
      xattr: pending?.xattr ?? false,
    });
    pending = undefined;
  }
  return fail("Missing archive terminator");
}
export interface ArchiveDiff {
  directory: string;
  changed: Array<ArchiveEntry & { source: string }>;
  modes: Array<{ path: string; mode: number }>;
  deleted: string[];
  ignored: number;
}
async function archiveHash(
  file: FileHandle,
  entry: ReceivedEntry,
  output?: ArchiveWriter,
): Promise<string> {
  const sha = createHash("sha256");
  for (let i = 0; i < entry.size; i += 64 * 1024) {
    const chunk = await readAt(file, entry.offset + i, Math.min(64 * 1024, entry.size - i));
    sha.update(chunk);
    if (output) await output.write(chunk);
  }
  return sha.digest("hex");
}
async function ignoredPaths(
  ws: Workspaces,
  issueId: string,
  entries: Map<string, ReceivedEntry>,
  baseline: Map<string, ArchiveEntry>,
) {
  const work = await realpath(await ws.requireWorktree(issueId));
  const candidates = new Map<string, { names: string[]; link?: string }>();
  const links = new Map<string, string | null>();
  const missing = new Set<string>();
  for (const entry of entries.values()) {
    if (baseline.has(entry.path)) continue;
    const parts = entry.path.split("/");
    let link: string | undefined;
    // Never inspect root Git metadata; only the original ignore rule may discard it.
    for (let i = 1; i <= parts.length && parts[0]?.toLowerCase() !== ".git"; i++) {
      const prefix = parts.slice(0, i).join("/");
      if (missing.has(prefix)) break;
      if (!links.has(prefix)) {
        try {
          links.set(prefix, (await statNoFollow(work, prefix)).isSymbolicLink() ? prefix : null);
        } catch (e) {
          if (!["ENOENT", "ENOTDIR"].includes(errorCode(e) ?? "")) throw e;
          if (errorCode(e) === "ENOENT") missing.add(prefix);
          links.set(prefix, null);
        }
      }
      if (missing.has(prefix)) break;
      link = links.get(prefix) ?? undefined;
      if (link) break;
    }
    const key = "./" + (link ?? entry.path) + (link === undefined && entry.type === "5" ? "/" : "");
    const group = candidates.get(key) ?? { names: [], link };
    group.names.push(entry.path);
    candidates.set(key, group);
  }
  const result = new Set<string>();
  const ignored = await ws.checkArchiveIgnores(issueId, [...candidates.keys()]);
  for (const bytes of records(ignored)) {
    const group = candidates.get(decode(bytes));
    if (!group || group.names.some((name) => result.has(name))) fail("Invalid Git ignore result");
    for (const name of group.names) result.add(name);
  }
  for (const group of candidates.values())
    if (group.link && !group.names.every((name) => result.has(name)))
      fail("Result crosses nonignored symbolic link", group.link);
  return result;
}
function validateReceived(
  entries: Map<string, ReceivedEntry>,
  baseline: Map<string, ArchiveEntry>,
  ignored: Set<string>,
) {
  for (const entry of entries.values()) {
    if (ignored.has(entry.path)) continue;
    if (entry.path.split("/").some((x) => x.toLowerCase() === ".git"))
      fail("Git metadata in archive", entry.path);
    if (entry.xattr || !["0", "2", "5"].includes(entry.type))
      fail("Unsupported archive entry", entry.path);
    const old = baseline.get(entry.path);
    if (entry.type === "2") {
      checkTarget(entry.path, entry.target);
      if (old?.kind !== "symlink" || old.target !== entry.target)
        fail("Symbolic link changed", entry.path);
    } else if (old?.kind === "symlink") fail("Symbolic link replaced", entry.path);
  }
}
export async function inspectSandboxArchive(
  ws: Workspaces,
  issueId: string,
  input: string,
  baselineEntries: readonly ArchiveEntry[],
  tempRoot: string,
  limits: ArchiveLimits = {},
): Promise<ArchiveDiff> {
  const maxBytes = Math.min(limits.bytes ?? 256 * 1024 * 1024, 256 * 1024 * 1024);
  const maxEntries = Math.min(limits.entries ?? 100000, 100000);
  if (
    !Number.isSafeInteger(maxBytes) ||
    maxBytes < 0 ||
    !Number.isSafeInteger(maxEntries) ||
    maxEntries < 0
  )
    fail("Invalid archive limits");
  const baseline = new Map(baselineEntries.map((x) => [x.path, x]));
  if (baseline.size !== baselineEntries.length) fail("Duplicate baseline entry");
  for (const name of baseline.keys()) checkName(name);
  let file: FileHandle | undefined;
  let directory: string | undefined;
  let complete = false;
  try {
    const expected = await lstat(input);
    if (!expected.isFile()) fail("Archive input is not a file");
    file = await open(input, constants.O_RDONLY | constants.O_NONBLOCK | NO_FOLLOW);
    const initial = await file.stat();
    if (!same(expected, initial) || !initial.isFile()) fail("Archive input changed");
    if (initial.size > maxBytes) throw new RunnerError("limit", "Archive byte limit exceeded.");
    const entries = await readReceived(file, initial.size, maxEntries);
    const ignored = await ignoredPaths(ws, issueId, entries, baseline);
    validateReceived(entries, baseline, ignored);
    const physical = await realpath(tempRoot);
    if (isInside(await realpath(await ws.requireWorktree(issueId)), physical))
      fail("Quarantine is inside workspace");
    directory = await mkdtemp(path.join(physical, "sandbox-result-"));
    const result: ArchiveDiff = {
      directory,
      changed: [],
      modes: [],
      deleted: [],
      ignored: ignored.size,
    };
    for (const name of [...entries.keys()].sort()) {
      const entry = entries.get(name);
      if (!entry || ignored.has(name) || entry.type !== "0") continue;
      const old = baseline.get(name);
      const sha256 = await archiveHash(file, entry);
      if (old?.kind === "file" && old.size === entry.size && old.sha256 === sha256) {
        if (old.mode !== entry.mode) result.modes.push({ path: name, mode: entry.mode });
        continue;
      }
      const source = path.join(directory, name);
      await mkdir(path.dirname(source), { recursive: true, mode: 0o700 });
      const target = await open(source, "wx", 0o600);
      try {
        if (
          (await archiveHash(file, entry, new ArchiveWriter(target, maxBytes, maxEntries))) !==
          sha256
        )
          fail("Archive contents changed", name);
        await target.chmod(entry.mode);
      } finally {
        await target.close();
      }
      result.changed.push({
        path: name,
        kind: "file",
        mode: entry.mode,
        size: entry.size,
        sha256,
        source,
      });
    }
    for (const name of [...baseline.keys()].sort()) {
      const old = baseline.get(name);
      const entry = entries.get(name);
      const kind =
        entry?.type === "0"
          ? "file"
          : entry?.type === "2"
            ? "symlink"
            : entry?.type === "5"
              ? "directory"
              : undefined;
      if (old?.kind !== kind) result.deleted.push(name);
    }
    if (!same(initial, await file.stat()) || !same(initial, await lstat(input)))
      fail("Archive input changed");
    await file.close();
    file = undefined;
    complete = true;
    return result;
  } catch (e) {
    if (e instanceof RunnerError) throw e;
    throw new RunnerError("upstream", "Archive inspection failed");
  } finally {
    try {
      await file?.close();
    } finally {
      if (directory && !complete) await rm(directory, { recursive: true, force: true });
    }
  }
}
