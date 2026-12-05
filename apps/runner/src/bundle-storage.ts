import { constants } from "node:fs";
import { lstat, open, readdir, rm } from "node:fs/promises";
import path from "node:path";
import { errorCode, RunnerError } from "./errors.js";
import { isGeneration } from "./generation.js";

export const bundlePrefix = ".runner-bundle-v2-";
const legacy = (name: string) => /^\.runner-bundle-[A-Za-z0-9]{6}$/u.test(name);
const scoped = (name: string) => /^\.runner-bundle-v2-[A-Za-z0-9]{6}$/u.test(name);
export const isPrivateBundleDirectory = (name: string) => scoped(name) || legacy(name);
const markerName = /^unpack-(quarantine|destination)-(.+)$/u;
const cleanupWarning = () =>
  console.warn("The runner could not remove temporary Git bundle storage.");

async function syncDirectory(dir: string) {
  if (process.platform !== "linux") return;
  const fd = await open(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    await fd.sync();
  } finally {
    await fd.close();
  }
}

export async function markBundleUnpack(
  dir: string,
  scope: "quarantine" | "destination",
  intent?: string,
) {
  if (!scoped(path.basename(dir))) return async () => {};
  if (intent !== undefined && !isGeneration(intent))
    throw new RunnerError("upstream", "The runner could not scope temporary Git bundle storage.");
  // Publish and sync the directory entry before launching the unpacker. No
  // journal schema changes: the file name links the storage to an existing ID.
  const marker = path.join(dir, `unpack-${scope}-${intent ?? "untracked"}`);
  const fd = await open(marker, "wx", 0o600);
  await fd.close();
  await syncDirectory(dir);
  await syncDirectory(path.dirname(dir));
  return async () => {
    await rm(marker, { force: true });
    await syncDirectory(dir);
  };
}

async function readStorage(root: string) {
  const entries = await readdir(root, { withFileTypes: true }).catch((error: unknown) => {
    if (errorCode(error) === "ENOENT") return [];
    throw error;
  });
  return Promise.all(
    entries
      .filter((entry) => entry.isDirectory() && isPrivateBundleDirectory(entry.name))
      .map(async ({ name }) => {
        const dir = path.join(root, name);
        try {
          const identity = await lstat(dir, { bigint: true });
          if (!identity.isDirectory()) return { dir, legacy: legacy(name) };
          const markers = legacy(name)
            ? []
            : (await readdir(dir)).flatMap((name) => {
                const match = markerName.exec(name);
                if (!name.startsWith("unpack-")) return [];
                if (!match || (match[2] !== "untracked" && !isGeneration(match[2])))
                  throw new Error("Unrecognized unpack marker.");
                return [{ scope: match[1], intent: match[2] }];
              });
          return { dir, legacy: legacy(name), identity, markers };
        } catch {
          return { dir, legacy: legacy(name) };
        }
      }),
  );
}

/** No destination pack cleanup can be reconstructed after restart. */
export async function canRecoverBundleCoverage(root: string, uncertain: boolean) {
  return !(await readStorage(root)).some(
    (item) =>
      item.markers === undefined ||
      (uncertain && item.legacy) ||
      item.markers.some((marker) => marker.scope === "destination"),
  );
}

/** Snapshot only pre-existing directories: later sweeps cannot touch new uploads. */
export async function bundleStartupSweep(
  root: string,
  state: () => { covered: boolean; intents: ReadonlySet<string> },
) {
  const candidates = await readStorage(root).catch(() => {
    cleanupWarning();
    return [];
  });
  const scopedIntents = new Set(
    candidates.flatMap((item) => item.markers?.map((m) => m.intent) ?? []),
  );
  const pending = new Set(candidates);
  return async () => {
    const { covered, intents } = state();
    const legacyUnknown = !covered || [...intents].some((id) => !scopedIntents.has(id));
    for (const item of pending) {
      if (item.identity === undefined || item.markers === undefined) continue;
      if (
        item.legacy
          ? legacyUnknown
          : item.markers.some(
              (m) =>
                !covered ||
                m.intent === "untracked" ||
                (m.intent !== undefined && intents.has(m.intent)),
            )
      )
        continue;
      try {
        const identity = await lstat(item.dir, { bigint: true });
        if (
          identity.isDirectory() &&
          identity.ino === item.identity.ino &&
          identity.dev === item.identity.dev
        )
          await rm(item.dir, { recursive: true, force: true });
        pending.delete(item);
      } catch (error) {
        if (errorCode(error) === "ENOENT") pending.delete(item);
        else cleanupWarning();
      }
    }
  };
}
