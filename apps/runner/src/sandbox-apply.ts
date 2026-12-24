import { createHash } from "node:crypto";
import { constants } from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  open,
  readdir,
  readlink,
  realpath,
  rename,
  rmdir,
} from "node:fs/promises";
import path from "node:path";
import { errorCode, RunnerError } from "./errors.js";
import {
  NO_FOLLOW,
  resolveWorkspacePath,
  verifyWorkspaceHandle,
  withWorkspaceEntry,
} from "./paths.js";
import { type ArchiveDiff, type ArchiveEntry, checkName } from "./sandbox-archive.js";
import type { Workspaces } from "./workspaces.js";

type Identity = string;
interface Plan {
  generation: string;
  workIdentity: Identity;
  directory: string;
  directoryIdentity: Identity;
  removed: ArchiveEntry[];
  removedDirs: ArchiveEntry[];
  addedDirs: string[];
  installed: ArchiveEntry[];
  modes: { old: ArchiveEntry; mode: number }[];
}
function conflict(message: string): never {
  throw new RunnerError("conflict", message);
}
export function sandboxApplyDirectory(ws: Workspaces, issueId: string) {
  return path.resolve(ws.repoPath(issueId), "../../..", ".runner-sandbox-apply", issueId);
}
async function info(file: string) {
  try {
    return await lstat(file, { bigint: true });
  } catch (e) {
    if (errorCode(e) === "ENOENT" || errorCode(e) === "ENOTDIR") return undefined;
    throw e;
  }
}
function identity(entry: NonNullable<Awaited<ReturnType<typeof info>>>) {
  return `${entry.dev}:${entry.ino}:${entry.birthtimeNs}`;
}
async function directoryIdentity(directory: string, privateDirectory = false) {
  const entry = await info(directory);
  if (
    !entry?.isDirectory() ||
    (await realpath(directory)) !== directory ||
    (privateDirectory &&
      ((entry.mode & 0o077n) !== 0n ||
        (process.geteuid && entry.uid !== BigInt(process.geteuid()))))
  )
    conflict("Unsafe archive directory");
  return { id: identity(entry), dev: entry.dev };
}
async function inPath<T>(
  root: string,
  name: string,
  fn: (entry: string, physical: string) => Promise<T>,
) {
  checkName(name);
  const target = await resolveWorkspacePath(root, name, false);
  return withWorkspaceEntry(target, false, async (entry) => {
    if ((await realpath(path.dirname(entry))) !== path.dirname(target.physical))
      conflict("Archive parent moved");
    return fn(entry, target.physical);
  });
}
async function fingerprint(
  root: string,
  name: string,
  dev: bigint,
  sync = false,
): Promise<ArchiveEntry | undefined> {
  try {
    return await inPath(root, name, async (file, physical) => {
      const entry = await info(file);
      if (!entry) return undefined;
      if (entry.dev !== dev) conflict("Archive file system changed");
      const mode = Number(entry.mode & 0o7777n);
      if (entry.isDirectory()) return { path: name, kind: "directory", mode, size: 0 };
      if (entry.isSymbolicLink())
        return { path: name, kind: "symlink", mode, size: 0, target: await readlink(file) };
      if (!entry.isFile()) conflict("Unexpected special file");
      const handle = await open(file, constants.O_RDONLY | constants.O_NONBLOCK | NO_FOLLOW);
      try {
        await verifyWorkspaceHandle(root, handle, physical);
        const start = await handle.stat({ bigint: true });
        if (identity(start) !== identity(entry) || !start.isFile())
          conflict("Archive source changed");
        const sha = createHash("sha256");
        for await (const chunk of handle.createReadStream({ autoClose: false })) sha.update(chunk);
        const end = await handle.stat({ bigint: true });
        const current = await info(file);
        if (
          !current ||
          identity(end) !== identity(current) ||
          start.mtimeNs !== end.mtimeNs ||
          start.ctimeNs !== end.ctimeNs ||
          start.size !== end.size
        )
          conflict("Archive source changed");
        if (sync) await handle.sync();
        return {
          path: name,
          kind: "file",
          mode,
          size: Number(end.size),
          sha256: sha.digest("hex"),
        };
      } finally {
        await handle.close();
      }
    });
  } catch (e) {
    if (errorCode(e) === "ENOENT" || errorCode(e) === "ENOTDIR") return undefined;
    throw e;
  }
}
function equivalent(a: ArchiveEntry | undefined, b: ArchiveEntry, raw = false) {
  return (
    a?.kind === b.kind &&
    a.size === b.size &&
    a.sha256 === b.sha256 &&
    a.target === b.target &&
    (raw ? a.mode === b.mode : a.kind !== "file" || (a.mode & 0o111 ? 0o755 : 0o644) === b.mode)
  );
}
function mapEntries<T extends { path: string }>(entries: readonly T[]) {
  const map = new Map<string, T>();
  for (const e of entries) {
    checkName(e.path);
    if (map.has(e.path)) conflict("Duplicate archive path");
    map.set(e.path, e);
  }
  return map;
}
function ancestors(name: string) {
  const parts = name.split("/");
  return parts.slice(0, -1).map((_, i) => parts.slice(0, i + 1).join("/"));
}
const deeper = (a: string, b: string) =>
  b.split("/").length - a.split("/").length || a.localeCompare(b, "en");
async function workOwner(ws: Workspaces, issueId: string, generation: string) {
  const owner = await ws.compatibilityCleanupOwner(issueId);
  if (owner?.generation !== generation) conflict("Archive generation changed");
  const root = await realpath(await ws.requireWorktree(issueId));
  return { root, ...(await directoryIdentity(root)) };
}

// The caller holds the issue mutation lease for planning, application and recovery.
export async function planSandboxApply(
  ws: Workspaces,
  issueId: string,
  generation: string,
  baseline: readonly ArchiveEntry[],
  diff: ArchiveDiff,
): Promise<Plan> {
  const work = await workOwner(ws, issueId, generation);
  const storage = sandboxApplyDirectory(ws, issueId);
  await directoryIdentity(path.dirname(storage), true);
  const privateInfo = await directoryIdentity(storage, true);
  if (await info(path.join(storage, "journal.json"))) conflict("Unfinished archive application");
  if (
    path.dirname(diff.directory) !== storage ||
    !/^sandbox-result-[A-Za-z0-9]+$/u.test(path.basename(diff.directory))
  )
    conflict("Archive quarantine is outside private storage");
  const staging = await directoryIdentity(diff.directory, true);
  if (work.dev !== privateInfo.dev || work.dev !== staging.dev)
    conflict("Archive storage is on another file system");
  const original = mapEntries(baseline);
  const additions = mapEntries(diff.changed);
  const modes = mapEntries(diff.modes);
  const deleted = mapEntries(diff.deleted.map((name) => ({ path: name })));
  const removed: ArchiveEntry[] = [],
    removedDirs: ArchiveEntry[] = [],
    installed: ArchiveEntry[] = [];
  const addedDirs = new Set<string>();
  const modeChanges: Plan["modes"] = [];
  const affected = new Set([...deleted.keys(), ...additions.keys(), ...modes.keys()]);
  for (const name of affected) {
    const old = original.get(name);
    const update = additions.get(name);
    const mode = modes.get(name);
    if (
      mode &&
      (update || deleted.has(name) || old?.kind !== "file" || ![0o644, 0o755].includes(mode.mode))
    )
      conflict("Invalid archive mode change");
    if (deleted.has(name) && !old) conflict("Unknown deleted archive path");
    if (old) {
      const current = await fingerprint(work.root, name, work.dev);
      if (!current || !equivalent(current, old)) conflict("Archive baseline changed");
      if (mode) modeChanges.push({ old: current, mode: mode.mode });
      else if (old.kind === "directory") {
        if (!deleted.has(name)) conflict("Directory replacement is missing deletion");
        removedDirs.push(current);
      } else removed.push(current);
    } else if (await fingerprint(work.root, name, work.dev))
      conflict("Archive destination already exists");
    if (update) {
      if (
        update.kind !== "file" ||
        ![0o644, 0o755].includes(update.mode) ||
        update.source !== path.join(diff.directory, name)
      )
        conflict("Invalid archive source");
      const staged = await fingerprint(diff.directory, name, work.dev);
      if (!equivalent(staged, update, true)) conflict("Archive source changed");
      if (old?.kind === "symlink") conflict("Symbolic link replacement");
      const { source: _, ...entry } = update;
      installed.push(entry);
    }
  }
  for (const item of installed)
    for (const parent of ancestors(item.path)) {
      if (additions.has(parent)) conflict("Archive file is also a parent");
      if (original.get(parent)?.kind === "file" && deleted.has(parent)) {
        addedDirs.add(parent);
        continue;
      }
      const current = await fingerprint(work.root, parent, work.dev);
      if (!current) addedDirs.add(parent);
      else if (current.kind !== "directory") conflict("Archive has an unsafe parent");
    }
  for (const dir of removedDirs) {
    if (!ancestors(dir.path).some((p) => additions.has(p)) && !additions.has(dir.path)) continue;
    const children = await inPath(work.root, dir.path, (entry) => readdir(entry));
    if (children.some((name) => !deleted.has(`${dir.path}/${name}`)))
      conflict("Directory contains unlisted entries");
  }
  if ([...addedDirs].some((name) => deleted.has(name) && original.get(name)?.kind === "directory"))
    conflict("Archive directory deletion conflicts with creation");
  return {
    generation,
    workIdentity: work.id,
    directory: diff.directory,
    directoryIdentity: staging.id,
    removed,
    removedDirs: removedDirs.sort((a, b) => deeper(a.path, b.path)),
    addedDirs: [...addedDirs].sort((a, b) => deeper(b, a)),
    installed,
    modes: modeChanges,
  };
}

async function syncDirectory(directory: string) {
  const handle = await open(directory, constants.O_RDONLY | constants.O_DIRECTORY);
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}
function backupDirectory(plan: Plan) {
  return `${plan.directory}.backup`;
}
async function move(fromRoot: string, from: string, toRoot: string, to: string) {
  await inPath(fromRoot, from, async (source) =>
    inPath(toRoot, to, async (destination) => {
      if (await info(destination)) conflict("Archive destination occupied");
      await rename(source, destination);
      await syncDirectory(path.dirname(source));
      await syncDirectory(path.dirname(destination));
    }),
  );
}
async function chmodFile(root: string, name: string, mode: number) {
  await inPath(root, name, async (entry, physical) => {
    const fd = await open(entry, constants.O_RDONLY | constants.O_NONBLOCK | NO_FOLLOW);
    try {
      await verifyWorkspaceHandle(root, fd, physical);
      if (!(await fd.stat()).isFile()) conflict("Archive mode target is not a file");
      await fd.chmod(mode);
      await fd.sync();
    } finally {
      await fd.close();
    }
  });
}
async function makeDirectory(root: string, name: string, mode: number) {
  await inPath(root, name, async (entry) => {
    await mkdir(entry, { mode });
    await syncDirectory(path.dirname(entry));
  });
}
async function removeDirectory(root: string, name: string, allowNonempty: boolean) {
  await inPath(root, name, async (entry) => {
    try {
      await rmdir(entry);
    } catch (e) {
      if (allowNonempty && errorCode(e) === "ENOTEMPTY") return;
      throw e;
    }
    await syncDirectory(path.dirname(entry));
  });
}
function requireEntry(actual: ArchiveEntry | undefined, expected: ArchiveEntry) {
  if (!equivalent(actual, expected, true)) conflict("Archive entry differs from recorded content");
}

// Reversals infer progress from the original, backup and quarantined file locations.
export async function executeArchivePlan(root: string, plan: Plan, reverse: boolean) {
  const { dev } = await directoryIdentity(root);
  const backup = backupDirectory(plan);
  const inspect = (base: string, name: string) => fingerprint(base, name, dev);
  const oldPaths = new Set(plan.removed.map((x) => x.path));
  if (!reverse) {
    await mkdir(backup, { mode: 0o700 });
    await syncDirectory(path.dirname(backup));
    for (const [i, item] of plan.removed.entries()) {
      requireEntry(await inspect(root, item.path), item);
      await move(root, item.path, backup, String(i));
    }
    for (const item of plan.removedDirs) {
      requireEntry(await inspect(root, item.path), item);
      await removeDirectory(root, item.path, true);
    }
    for (const name of plan.addedDirs) await makeDirectory(root, name, 0o755);
    for (const item of plan.installed) {
      requireEntry(await fingerprint(plan.directory, item.path, dev, true), item);
      await move(plan.directory, item.path, root, item.path);
    }
    for (const { old, mode } of plan.modes) {
      requireEntry(await inspect(root, old.path), old);
      await chmodFile(root, old.path, mode);
    }
    return;
  }
  if (await info(backup)) await directoryIdentity(backup, true);
  for (const { old, mode } of [...plan.modes].reverse()) {
    const current = await inspect(root, old.path);
    if (equivalent(current, old, true)) continue;
    requireEntry(current, { ...old, mode });
    await chmodFile(root, old.path, old.mode);
  }
  for (const item of [...plan.installed].reverse()) {
    const source = await inspect(plan.directory, item.path);
    if (source) {
      requireEntry(source, item);
      continue;
    }
    requireEntry(await inspect(root, item.path), item);
    await move(root, item.path, plan.directory, item.path);
  }
  for (const name of [...plan.addedDirs].reverse()) {
    const current = await inspect(root, name);
    if (!current || (current.kind !== "directory" && oldPaths.has(name))) continue;
    if (current.kind !== "directory") conflict("Unexpected archive directory replacement");
    await removeDirectory(root, name, false);
  }
  for (const item of [...plan.removedDirs].reverse()) {
    const current = await inspect(root, item.path);
    if (current) {
      requireEntry(current, item);
      continue;
    }
    if (!(await info(backup))) conflict("Missing archive backup");
    const temporary = `directory-${plan.removedDirs.indexOf(item)}`;
    const target = path.join(backup, temporary);
    if (!(await info(target))) await mkdir(target, { mode: 0o700 });
    await directoryIdentity(target);
    await chmod(target, item.mode);
    await syncDirectory(target);
    await syncDirectory(backup);
    await move(backup, temporary, root, item.path);
  }
  for (const [i, item] of [...plan.removed.entries()].reverse()) {
    const saved = (await info(backup)) ? await inspect(backup, String(i)) : undefined;
    if (saved) {
      requireEntry(saved, item);
      await move(backup, String(i), root, item.path);
    } else requireEntry(await inspect(root, item.path), item);
  }
  for (const item of plan.installed)
    if (!oldPaths.has(item.path) && !plan.removedDirs.some((d) => d.path === item.path)) {
      if (await inspect(root, item.path)) conflict("Unexpected file during archive reversal");
    }
}
