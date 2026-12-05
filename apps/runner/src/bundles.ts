import { execFile, spawn } from "node:child_process";
import {
  lstat,
  mkdtemp,
  open,
  opendir,
  readdir,
  readFile,
  rm,
  stat,
  statfs,
  writeFile,
} from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import { devNull } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { bundlePrefix, isPrivateBundleDirectory, markBundleUnpack } from "./bundle-storage.js";
import { errorCode, RunnerError } from "./errors.js";
import { validateGeneration } from "./generation.js";
import { validateBranch, validateSha, type Workspaces } from "./workspaces.js";

export const BUNDLE_LIMIT = 64 * 1024 * 1024;
const CHECKOUT_LIMIT = 256n * 1024n * 1024n;
const CHECKOUT_PATH_OVERHEAD = 4096n;
const CHECKOUT_RESERVE = 32n * 1024n * 1024n;
const MAX_CHECKOUT_ENTRIES = 100_000;
const checkoutLimit = () =>
  new RunnerError("limit", "The expanded workspace exceeds its checkout budget.");
export const CHECKPOINT_BUNDLE = "/v1/workspaces/checkpoint-bundle";
export const CHECKPOINT_INSPECT = "/v1/workspaces/checkpoint-inspect";
export const CHECKPOINT_APPLY = "/v1/workspaces/checkpoint-apply";
export const PREPARE_BUNDLE = "/v1/workspaces/prepare-bundle";
export const IMPORT_BUNDLE = "/v1/workspaces/bundle-import";
export const EXPORT_BUNDLE = "/v1/workspaces/bundle-export";
export const MAX_CHECKPOINTS = 32;
export function checkpointAlias(sessionId: string, slot: number) {
  if (
    !/^ses_[0-9A-Za-z]{1,64}$/u.test(sessionId) ||
    !Number.isInteger(slot) ||
    slot < 0 ||
    slot >= MAX_CHECKPOINTS
  )
    throw invalid();
  return `refs/cow/checkpoint/${sessionId}/${slot}`;
}
export const BUNDLE_TYPE = "application/octet-stream";

export type BundleTarget = {
  issueId: string;
  sessionId: string;
  generation: string;
  branch: string;
  base: string;
  head: string;
};

export type CheckpointTarget = BundleTarget & { slot: number; reference: string };

const invalid = () => new RunnerError("invalid_input", "The Git bundle is invalid.");
const conflict = () =>
  new RunnerError("conflict", "The Git bundle does not match the prepared workspace.");
const limit = () => new RunnerError("limit", "The Git bundle exceeds 64 MiB.");
const upstream = () => new RunnerError("upstream", "The Git bundle operation did not complete.");

const GIT_TIMEOUT_MS = 30_000;
const unbundleTimeout = () => new RunnerError("timeout", "Git bundle unpacking timed out.");

const UNBUNDLE_STOP_TIMEOUT_MS = 5_000;
export type BundleUnpackOptions = {
  timeoutMs?: number;
  stopTimeoutMs?: number;
  beginUnpack?: () => Promise<string | undefined> | undefined;
  settleUnpack?: (intent: string | undefined) => Promise<void>;
  destinationUnpack?: boolean;
  unpackScope?: { session: string; workspace: string };
  fenceUnverifiedGroup?: (
    pid: number,
    intent: string | undefined,
    cleanup: () => Promise<void>,
  ) => void;
};

class UnverifiedUnbundle extends RunnerError {
  constructor() {
    super("upstream", "Git bundle import result is unknown. Workspace cleanup required.");
  }
}

/** Only the kernel group query can authorize pack and upload cleanup. */
async function waitForUnbundleGroup(pid: number, signal: AbortSignal): Promise<boolean> {
  while (!signal.aborted) {
    try {
      process.kill(-pid, 0);
    } catch (error) {
      if (errorCode(error) === "ESRCH") return true;
    }
    await delay(10, undefined, { signal }).catch(() => {});
  }
  return false;
}

async function temporaryPacks(directory: string) {
  try {
    return (await readdir(directory, { withFileTypes: true }))
      .filter((entry) => entry.isFile() && /^tmp_pack_[A-Za-z0-9]{6}$/u.test(entry.name))
      .map((entry) => entry.name);
  } catch (error) {
    if (errorCode(error) === "ENOENT") return [];
    throw upstream();
  }
}

/** For commands whose output is diagnostic, drain neither pipe; inspect the exit result. */
async function gitBundleNoOutput(
  cwd: string,
  home: string,
  program: string,
  args: string[],
  {
    isolatedGroup = false,
    timeoutMs = GIT_TIMEOUT_MS,
    rejectInput = false,
    stopTimeoutMs = UNBUNDLE_STOP_TIMEOUT_MS,
    beginUnpack,
    settleUnpack,
    unpackScope,
    destinationUnpack,
    fenceUnverifiedGroup,
  }: BundleUnpackOptions & { isolatedGroup?: boolean; rejectInput?: boolean } = {},
): Promise<void> {
  const detached = isolatedGroup && process.platform !== "win32";
  const packs = path.join(cwd, "objects", "pack");
  // The caller holds the issue queue and admits only a stopped workspace.
  // Quarantine has its own pack directory, isolated from other imports.
  const before = isolatedGroup ? new Set(await temporaryPacks(packs)) : undefined;
  const cleanupPacks = async () => {
    if (before === undefined) return;
    for (const name of await temporaryPacks(packs)) {
      if (!before.has(name)) await rm(path.join(packs, name), { force: true });
    }
  };
  const cleanupFencedBundle = async () => {
    await cleanupPacks();
    if (isPrivateBundleDirectory(path.basename(home))) {
      await rm(home, { recursive: true, force: true });
    }
  };
  const intent = isolatedGroup ? await beginUnpack?.() : undefined;
  const clearMarker = isolatedGroup
    ? await markBundleUnpack(home, destinationUnpack ? "destination" : "quarantine", intent).catch(
        async () => {
          await settleUnpack?.(intent);
          throw upstream();
        },
      )
    : undefined;
  const child = (() => {
    try {
      return spawn(program, gitArgs(...args), {
        cwd,
        env: {
          ...gitEnv(home),
          ...(unpackScope === undefined
            ? {}
            : { COW_SESSION: unpackScope.session, COW_WORKSPACE: unpackScope.workspace }),
        },
        detached,
        stdio: "ignore",
      });
    } catch (error) {
      return { error };
    }
  })();
  if ("error" in child) {
    if (isolatedGroup) await settleUnpack?.(intent);
    await clearMarker?.().catch(cleanupWarning);
    throw upstream();
  }
  let failedToStart = false;
  child.once("error", () => {
    failedToStart = true;
  });
  const closed = new Promise<number | null>((resolve) => child.once("close", resolve));
  const deadline = new AbortController();
  try {
    const expired = Symbol("expired");
    const code = await Promise.race([
      closed,
      delay(timeoutMs, expired, { signal: deadline.signal }),
    ]);
    const pid = child.pid;
    if (code === expired) {
      if (detached && pid !== undefined) {
        try {
          process.kill(-pid, "SIGKILL");
        } catch {
          child.kill("SIGKILL");
        }
      } else child.kill("SIGKILL");
    }
    if (detached && pid !== undefined) {
      const stop = new AbortController();
      const confirmed = await Promise.race([
        closed.then(() => waitForUnbundleGroup(pid, stop.signal)),
        delay(stopTimeoutMs, false, { signal: stop.signal }),
      ]).finally(() => stop.abort());
      if (!confirmed) {
        fenceUnverifiedGroup?.(pid, intent, cleanupFencedBundle);
        throw new UnverifiedUnbundle();
      }
    } else if (code === expired && isolatedGroup) {
      await closed;
    }
    try {
      if (isolatedGroup && code !== 0) await cleanupPacks();
      if (isolatedGroup) await settleUnpack?.(intent);
    } catch {
      if (pid !== undefined) fenceUnverifiedGroup?.(pid, intent, cleanupFencedBundle);
      throw new UnverifiedUnbundle();
    }
    await clearMarker?.().catch(cleanupWarning);
    if (code === expired) {
      throw isolatedGroup ? unbundleTimeout() : upstream();
    }
    if (failedToStart || code === null) throw upstream();
    if (code !== 0) throw rejectInput ? invalid() : upstream();
  } finally {
    deadline.abort();
  }
}

const UPLOAD_TIMEOUT_MS = 30_000;
const gitArgs = (...args: string[]) => [
  "-c",
  `core.hooksPath=${devNull}`,
  "-c",
  "core.fsmonitor=false",
  "-c",
  "protocol.allow=never",
  "-c",
  "core.useReplaceRefs=false",
  "--no-replace-objects",
  ...args,
];
const gitEnv = (home: string) => ({
  PATH: process.env.PATH ?? "",
  LANG: "C",
  HOME: home,
  GIT_CONFIG_GLOBAL: devNull,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_TERMINAL_PROMPT: "0",
  GIT_ALLOW_PROTOCOL: "",
  GIT_NO_LAZY_FETCH: "1",
});

function git(cwd: string, home: string, program: string, ...args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      program,
      gitArgs(...args),
      {
        cwd,
        env: gitEnv(home),
        timeout: GIT_TIMEOUT_MS,
        maxBuffer: 64 * 1024,
        encoding: "utf8",
      },
      (error, output, stderr) => {
        if (!error) resolve(output.trim());
        // With the fixed C locale, classify only Git's explicit header diagnostics.
        // A spawn/timeout/I/O error must not be blamed on request content.
        else if (
          args[0] === "bundle" &&
          args[1] === "list-heads" &&
          !error.killed &&
          ((error.code === 1 &&
            /(?:does not look like a v2 or v3 bundle file|unrecognized header:|unrecognized bundle hash algorithm:|unknown capability)/iu.test(
              stderr,
            )) ||
            (error.code === 128 &&
              /(?:^|\n)(?:fatal: )?invalid filter-spec(?:[ :]|$)/iu.test(stderr)))
        )
          reject(invalid());
        else reject(upstream());
      },
    );
  });
}

/** Consume bounded output incrementally. Wait for pipe/child close before temp cleanup. */
async function streamGit(
  cwd: string,
  home: string,
  program: string,
  args: string[],
  consume: (chunk: Buffer) => void | Promise<void>,
  options: { index?: string; input?: Buffer } = {},
) {
  const child = spawn(program, gitArgs(...args), {
    cwd,
    env: { ...gitEnv(home), ...(options.index ? { GIT_INDEX_FILE: options.index } : {}) },
    stdio: [options.input ? "pipe" : "ignore", "pipe", "ignore"],
  });
  child.on("error", () => {});
  child.stdin?.on("error", () => {});
  child.stdin?.end(options.input);
  const closed = new Promise<number | null>((resolve) => child.once("close", resolve));
  let expired = false;
  const timer = setTimeout(() => {
    expired = true;
    child.stdout?.destroy();
    child.kill("SIGKILL");
  }, GIT_TIMEOUT_MS);
  try {
    for await (const chunk of child.stdout ?? []) await consume(chunk);
    const status = await closed;
    if (status !== 0 || expired) throw upstream();
  } catch (error) {
    child.kill("SIGKILL");
    await closed;
    throw error instanceof RunnerError ? error : upstream();
  } finally {
    clearTimeout(timer);
  }
}

function scanRecords(
  delimiter: number,
  inspect: (prefix: string, index: number) => void,
  length = 16,
) {
  let index = 0;
  let prefix = "";
  return (chunk: Buffer) => {
    let offset = 0;
    while (offset < chunk.length) {
      const boundary = chunk.indexOf(delimiter, offset);
      const end = boundary < 0 ? chunk.length : boundary;
      // Only fixed-size metadata prefixes are needed; file names can be arbitrary bytes.
      prefix += chunk.toString("latin1", offset, Math.min(end, offset + length - prefix.length));
      if (boundary < 0) break;
      inspect(prefix, index++);
      prefix = "";
      offset = boundary + 1;
    }
  };
}

const MAX_CHECKOUT_PATH_BYTES = 4096;
const MAX_CHECKOUT_PATH_SET = 32 * 1024 * 1024;
const ATTRIBUTE_BATCH = 512;
const TRAILER = Buffer.from([0]);
const attributes = ["ident", "working-tree-encoding", "filter", "text", "eol", "crlf"];

function nulRecords(
  inspect: (record: Buffer, index: number) => void,
  max = MAX_CHECKOUT_PATH_BYTES + 160,
) {
  let index = 0;
  let rest = Buffer.alloc(0);
  return (chunk: Buffer) => {
    for (let start = 0; start < chunk.length; ) {
      const boundary = chunk.indexOf(0, start);
      const part = chunk.subarray(start, boundary === -1 ? chunk.length : boundary);
      if (rest.length + part.length > max) throw checkoutLimit();
      const record = rest.length ? Buffer.concat([rest, part]) : part;
      if (boundary === -1) {
        rest = Buffer.from(record);
        return;
      }
      rest = Buffer.alloc(0);
      inspect(record, index++);
      start = boundary + 1;
    }
  };
}

type CheckoutSide = "base" | "head";
type CheckoutConversion = { crlf: boolean; ident: boolean };
type CheckoutEntry = {
  path: Buffer;
  size: bigint;
  mode: string;
  base: CheckoutConversion;
  head: CheckoutConversion;
};

async function measureAttributes(
  cwd: string,
  home: string,
  program: string,
  tree: string,
  index: string,
  entries: CheckoutEntry[],
  side: CheckoutSide,
) {
  // Debian Bookworm's Git does not have check-attr --source. Populate an
  // isolated index (never the real worktree's) and read attributes from it.
  await streamGit(cwd, home, program, ["read-tree", tree], () => {}, { index });
  for (let offset = 0; offset < entries.length; offset += ATTRIBUTE_BATCH) {
    const batch = entries.slice(offset, offset + ATTRIBUTE_BATCH);
    const input = Buffer.concat(batch.flatMap((entry) => [entry.path, TRAILER]));
    let count = 0;
    let textStatus = "unspecified";
    let endOfLine = "unspecified";
    await streamGit(
      cwd,
      home,
      program,
      ["check-attr", "--cached", "-z", "--stdin", ...attributes],
      nulRecords((data, position) => {
        count++;
        const field = Math.floor(position / 3);
        const entry = batch[Math.floor(field / attributes.length)];
        const attr = attributes[field % attributes.length];
        if (entry === undefined || attr === undefined) throw invalid();
        if (position % 3 === 0) {
          if (!entry.path.equals(data)) throw invalid();
          return;
        }
        const value = data.toString("latin1");
        if (position % 3 === 1) {
          if (value !== attr) throw invalid();
          return;
        }
        if (entry.mode === "120000") return;
        if (attr === "text") textStatus = value;
        if (attr === "eol") endOfLine = value;
        if (attr === "crlf") {
          // Match Git's legacy crlf fallback only when text is unspecified.
          const text = textStatus === "unspecified" ? value : textStatus;
          entry[side].crlf =
            endOfLine !== "lf" &&
            text !== "unset" &&
            (text !== "unspecified" || endOfLine === "crlf");
          textStatus = "unspecified";
          endOfLine = "unspecified";
        }
        if (value === "unspecified" || value === "unset") return;
        if (attr === "working-tree-encoding" || attr === "filter") {
          throw new RunnerError(
            "conflict",
            "The workspace checkout uses an unsupported path conversion.",
          );
        }
        if (attr === "ident" && value === "set") entry[side].ident = true;
      }),
      { index, input },
    );
    if (count !== batch.length * attributes.length * 3) throw invalid();
  }
}

function expandedCheckoutSize(size: bigint, { crlf, ident }: CheckoutConversion) {
  // Replacing "$Id$" with the expanded SHA-256 form grows by less than 20x.
  return size * (ident ? 20n : 1n) * (crlf ? 2n : 1n);
}

function eitherCheckoutSize(entry: CheckoutEntry) {
  return expandedCheckoutSize(entry.size, {
    ident: entry.base.ident || entry.head.ident,
    crlf: entry.base.crlf || entry.head.crlf,
  });
}

/** Measure expanded checkout by path, not by object: one blob can have many attributes. */
async function checkoutFootprint(
  cwd: string,
  home: string,
  program: string,
  base: string | null,
  head: string,
  budget = CHECKOUT_LIMIT,
) {
  let remaining = budget;
  let retainedDirectories = 0;
  const directories = new Set<string>();
  const charge = (bytes: bigint) => {
    remaining -= bytes;
    if (remaining < 0n) throw checkoutLimit();
  };
  const chargePath = (name: string, bytes: bigint) => {
    charge(bytes + CHECKOUT_PATH_OVERHEAD);
    // Walk the raw path prefixes; latin1 keeps Git's arbitrary bytes reversible.
    // Once a prefix exists, all its shorter ancestors have already been priced.
    for (let end = name.lastIndexOf("/"); end > 0; end = name.lastIndexOf("/", end - 1)) {
      const prefix = name.slice(0, end);
      if (directories.has(prefix)) break;
      retainedDirectories += prefix.length;
      if (retainedDirectories > MAX_CHECKOUT_PATH_SET) throw checkoutLimit();
      directories.add(prefix);
      charge(CHECKOUT_PATH_OVERHEAD);
    }
  };
  const selected = { base: new Set<string>(), head: new Set<string>() };
  if (base !== null) {
    let retainedPaths = 0;
    let existsOnBase = false;
    let existsOnHead = false;
    await streamGit(
      cwd,
      home,
      program,
      ["diff-tree", "-r", "--raw", "--no-abbrev", "-z", "--no-renames", base, head],
      nulRecords((entry, index) => {
        if (index >= MAX_CHECKOUT_ENTRIES * 2) throw checkoutLimit();
        if (index % 2 !== 0) {
          const name = entry.toString("latin1");
          retainedPaths += entry.length;
          if (retainedPaths > MAX_CHECKOUT_PATH_SET) throw checkoutLimit();
          if (existsOnBase) selected.base.add(name);
          if (existsOnHead) selected.head.add(name);
          return;
        }
        const fields = /^:([0-9]{6}) ([0-9]{6}) [0-9a-f]+ [0-9a-f]+ [A-Z]/u.exec(
          entry.toString("latin1"),
        );
        if (!fields) throw invalid();
        if (fields[1] === "160000" || fields[2] === "160000")
          throw new RunnerError("conflict", "A Git bundle may not change a workspace submodule.");
        existsOnBase = fields[1] !== "000000";
        existsOnHead = fields[2] !== "000000";
      }),
    );
  }
  const scan = async (tree: string, side: CheckoutSide) => {
    const entries = new Map<string, CheckoutEntry>();
    let retainedPaths = 0;
    await streamGit(
      cwd,
      home,
      program,
      ["ls-tree", "-r", "-l", "-z", tree],
      nulRecords((entry, index) => {
        if (index >= MAX_CHECKOUT_ENTRIES) throw checkoutLimit();
        const tab = entry.indexOf(9);
        const fields = /^([0-9]{6}) (blob|commit) [0-9a-f]+ +([0-9]+|-)$/u.exec(
          entry.toString("latin1", 0, tab),
        );
        if (tab < 0 || !fields) throw invalid();
        if (fields[2] !== "blob") return;
        const name = entry.subarray(tab + 1);
        const key = name.toString("latin1");
        if (base !== null && !selected[side].delete(key)) return;
        const [mode, size] = [fields[1], fields[3]];
        if (!mode || !size || size === "-") throw invalid();
        const bytes = BigInt(size);
        retainedPaths += name.length;
        if (retainedPaths > MAX_CHECKOUT_PATH_SET) throw checkoutLimit();
        if (side === "head") chargePath(key, bytes);
        entries.set(key, {
          path: Buffer.from(name),
          mode,
          size: bytes,
          base: { crlf: false, ident: false },
          head: { crlf: false, ident: false },
        });
      }),
    );
    if (selected[side].size !== 0) throw invalid();
    return entries;
  };
  const next = await scan(head, "head");
  const previous = base === null ? new Map<string, CheckoutEntry>() : await scan(base, "base");
  if (next.size === 0 && previous.size === 0) return 0n;
  const entries = [...next.values(), ...previous.values()];
  const temp = await mkdtemp(path.join(home, "checkout-index-"));
  try {
    await measureAttributes(cwd, home, program, head, path.join(temp, "head"), entries, "head");
    // The checkout or rollback may begin with the other tree's index.
    if (base !== null)
      await measureAttributes(cwd, home, program, base, path.join(temp, "base"), entries, "base");
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
  for (const entry of next.values()) charge(eitherCheckoutSize(entry) - entry.size);
  for (const [name, before] of previous) {
    const after = next.get(name);
    if (
      after === undefined ||
      before.size > after.size ||
      expandedCheckoutSize(before.size, before.base) > expandedCheckoutSize(after.size, after.head)
    )
      chargePath(name, eitherCheckoutSize(before));
  }
  return budget - remaining;
}

const checkoutReservations = new Map<bigint, bigint>();
const checkoutAdmission = new Map<bigint, Promise<void>>();

export async function reserveCheckoutVolume(home: string, bytes: bigint) {
  const { dev } = await stat(home, { bigint: true });
  const ahead = checkoutAdmission.get(dev);
  let unlock = () => {};
  const turn = new Promise<void>((resolve) => {
    unlock = resolve;
  });
  checkoutAdmission.set(dev, turn);
  try {
    await ahead;
    // Serialize probes/admissions. Snapshot before statfs so a checkout
    // finishing while the sample is in flight cannot invalidate that sample.
    const alreadyReserved = checkoutReservations.get(dev) ?? 0n;
    const free = await statfs(home, { bigint: true });
    if (bytes > free.bavail * free.bsize - CHECKOUT_RESERVE - alreadyReserved)
      throw checkoutLimit();
    checkoutReservations.set(dev, (checkoutReservations.get(dev) ?? 0n) + bytes);
  } finally {
    unlock();
    if (checkoutAdmission.get(dev) === turn) checkoutAdmission.delete(dev);
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const remaining = (checkoutReservations.get(dev) ?? 0n) - bytes;
    if (remaining === 0n) checkoutReservations.delete(dev);
    else checkoutReservations.set(dev, remaining);
  };
}

export async function checkCheckoutBudget(
  cwd: string,
  home: string,
  program: string,
  base: string | null,
  head: string,
  budget = CHECKOUT_LIMIT,
) {
  const release = await reserveCheckoutVolume(
    home,
    await checkoutFootprint(cwd, home, program, base, head, budget),
  );
  release();
}

export async function receiveBundle(req: IncomingMessage, file: string): Promise<void> {
  if (req.headers["content-type"] !== BUNDLE_TYPE) throw invalid();
  const header = req.headers["content-length"];
  if (header !== undefined && Number(header) > BUNDLE_LIMIT) throw limit();
  const fd = await open(file, "wx", 0o600).catch(() => {
    throw upstream();
  });
  const expired = new AbortController();
  const timeout = new RunnerError("timeout", "Git bundle upload timed out.");
  const expire = setTimeout(() => expired.abort(timeout), UPLOAD_TIMEOUT_MS);
  const iterator = req.iterator({ destroyOnReturn: false });
  const nextChunk = () =>
    new Promise<IteratorResult<Buffer>>((resolve, reject) => {
      if (expired.signal.aborted) {
        reject(timeout);
        return;
      }
      const stop = () => reject(timeout);
      expired.signal.addEventListener("abort", stop, { once: true });
      void iterator.next().then(
        (next) => {
          expired.signal.removeEventListener("abort", stop);
          resolve(next);
        },
        (error) => {
          expired.signal.removeEventListener("abort", stop);
          reject(error);
        },
      );
    });
  try {
    let size = 0;
    while (true) {
      const { done, value: chunk } = await nextChunk();
      if (done) break;
      const value = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += value.length;
      if (size > BUNDLE_LIMIT) throw limit();
      await fd.writeFile(value).catch(() => {
        throw upstream();
      });
    }
    if (!req.complete || size === 0 || (header !== undefined && Number(header) !== size))
      throw invalid();
  } catch (error) {
    if (error instanceof RunnerError) throw error;
    throw invalid();
  } finally {
    clearTimeout(expire);
    void iterator.return?.().catch(() => {});
    await fd.close().catch(() => {
      throw upstream();
    });
  }
}

const cleanupWarning = () =>
  console.warn("The runner could not remove temporary Git bundle storage.");

export async function verifyBundleWorkspace(
  workspaces: Workspaces,
  input: BundleTarget,
  expected: string,
  reconcile?: () => Promise<void>,
  allowSameCommit = false,
) {
  const { issueId, sessionId, generation, branch, base, head } = input;
  validateGeneration(generation);
  validateBranch(branch);
  validateSha(base);
  validateSha(head);
  if (base.length !== head.length || (!allowSameCommit && base === head)) throw invalid();
  await workspaces.requireBundleOwner(issueId, generation, sessionId);
  await reconcile?.();
  const state = await workspaces.status(issueId, true);
  if (state.branch !== branch || state.head !== expected || !state.clean) throw conflict();
}

export async function privateBundle<T>(
  root: string,
  callback: (dir: string, file: string) => Promise<T>,
) {
  const dir = await mkdtemp(path.join(root, bundlePrefix)).catch(() => {
    throw upstream();
  });
  let verified = true;
  try {
    return await callback(dir, path.join(dir, "transfer.bundle"));
  } catch (error) {
    if (error instanceof UnverifiedUnbundle) verified = false;
    throw error;
  } finally {
    if (verified) await rm(dir, { recursive: true, force: true }).catch(cleanupWarning);
  }
}

export async function workspaceBundle(
  workspaces: Workspaces,
  input: BundleTarget,
  dir: string,
  file: string,
  mode: "import" | "export",
  program = "git",
  unbundleOptions: BundleUnpackOptions & { selfContained?: boolean } = {},
): Promise<Buffer | undefined> {
  const { issueId, branch, base, head } = input;
  const ref = `refs/heads/${branch}`;
  const verifyWorkspace = (expected: string) => verifyBundleWorkspace(workspaces, input, expected);
  await verifyWorkspace(mode === "import" ? base : head);
  const repo = workspaces.repoPath(issueId);
  const worktree = workspaces.worktreePath(issueId);
  const destination = (...args: string[]) => git(repo, dir, program, ...args);
  const format = await destination("rev-parse", "--show-object-format");
  if (format !== (base.length === 40 ? "sha1" : "sha256")) throw conflict();
  if ((await destination("cat-file", "-t", base)) !== "commit") throw conflict();

  const verifyHeads = async (run: typeof destination) => {
    if ((await run("bundle", "list-heads", file)) !== `${head} ${ref}`) throw conflict();
  };
  if (mode === "export") {
    await destination("merge-base", "--is-ancestor", base, head).catch(() => {
      throw conflict();
    });
    const output = await open(file, "wx", 0o600);
    try {
      let size = 0;
      await streamGit(
        repo,
        dir,
        program,
        [
          "bundle",
          "create",
          "-",
          ref,
          ...(unbundleOptions.selfContained === true ? [] : [`^${base}`]),
        ],
        async (chunk) => {
          size += chunk.length;
          if (size > BUNDLE_LIMIT) throw limit();
          await output.writeFile(chunk);
        },
      );
    } finally {
      await output.close();
    }
    await verifyHeads(destination).catch((error: unknown) => {
      if (error instanceof RunnerError && error.error.code === "invalid_input") throw upstream();
      throw error;
    });
    await verifyWorkspace(head);
    return readFile(file);
  }

  const quarantine = path.join(dir, "quarantine");
  await git(
    dir,
    dir,
    program,
    "init",
    "--bare",
    "--template=",
    `--object-format=${format}`,
    quarantine,
  );
  const objects = path.join(repo, "objects");
  if (/[\r\n]/u.test(objects)) throw upstream();
  await writeFile(path.join(quarantine, "objects", "info", "alternates"), `${objects}\n`, {
    mode: 0o600,
  });
  const isolated = (...args: string[]) => git(quarantine, dir, program, ...args);
  await verifyHeads(isolated);
  await gitBundleNoOutput(quarantine, dir, program, ["bundle", "verify", "--quiet", file], {
    rejectInput: true,
  });
  await gitBundleNoOutput(quarantine, dir, program, ["bundle", "unbundle", file], {
    isolatedGroup: true,
    ...unbundleOptions,
    rejectInput: true,
  });
  if ((await isolated("cat-file", "-t", head)) !== "commit") throw conflict();
  await isolated("merge-base", "--is-ancestor", base, head).catch(() => {
    throw conflict();
  });
  await streamGit(
    quarantine,
    dir,
    program,
    ["rev-list", "--objects", "--no-object-names", "--missing=print", head],
    scanRecords(10, (entry) => {
      if (entry.startsWith("?")) throw invalid();
    }),
  ).catch(() => {
    throw invalid();
  });
  const footprint = await checkoutFootprint(quarantine, dir, program, base, head);
  await verifyWorkspace(base);
  // Import the pack first: statfs must account for the real objects already
  // written to disk before the shared volume grants a checkout reservation.
  await gitBundleNoOutput(repo, dir, program, ["bundle", "unbundle", file], {
    isolatedGroup: true,
    ...unbundleOptions,
    destinationUnpack: true,
  });
  const release = await reserveCheckoutVolume(worktree, footprint);
  try {
    await applyExactCheckout(workspaces, input, dir, program);
    return undefined;
  } finally {
    release();
  }
}

async function applyExactCheckout(
  workspaces: Workspaces,
  input: BundleTarget,
  dir: string,
  program: string,
  verifySource?: () => Promise<void>,
): Promise<void> {
  const { issueId, sessionId, generation, branch, base, head } = input;
  const worktree = workspaces.worktreePath(issueId);
  const repo = workspaces.repoPath(issueId);
  const ref = `refs/heads/${branch}`;
  const destination = (...args: string[]) => git(repo, dir, program, ...args);
  const verifyWorkspace = (expected: string) => verifyBundleWorkspace(workspaces, input, expected);
  await verifyWorkspace(base);
  const checkout = (...args: string[]) => git(worktree, dir, program, ...args);
  try {
    await checkout("read-tree", "-m", "-u", base, head);
    const expectedTree = await destination("rev-parse", `${head}^{tree}`);
    if (
      (await checkout("write-tree")) !== expectedTree ||
      (await checkout("ls-files", "--others", "-z")) !== ""
    )
      throw upstream();
    await checkout("diff-files", "--quiet", "--ignore-submodules=none");
    await workspaces.requireBundleOwner(issueId, generation, sessionId);
    await verifySource?.();
    await destination("update-ref", "--no-deref", ref, head, base);
    await verifyWorkspace(head);
  } catch {
    try {
      await workspaces.requireBundleOwner(issueId, generation, sessionId);
      if ((await checkout("symbolic-ref", "HEAD")) !== ref) throw conflict();
      const current = await destination("rev-parse", "--verify", ref);
      if (current === head) {
        // A failed command acknowledgment does not establish whether the CAS moved the ref.
        try {
          await destination("update-ref", "--no-deref", ref, base, head);
        } catch {
          // A rollback acknowledgment could also fail after its update. Re-read below.
        }
      } else if (current !== base) throw conflict();
      const observed = await destination("rev-parse", "--verify", ref);
      if (current === head && observed === head) {
        // The ref could not be rolled back, but the exact clean checkout may
        // already be the requested outcome. Do not request needless cleanup.
        await verifyWorkspace(head);
        return undefined;
      }
      if (observed !== base) throw conflict();
      await checkout("read-tree", "--reset", "-u", base);
      await verifyWorkspace(base);
    } catch {
      throw new RunnerError(
        "upstream",
        "Git bundle import could not be rolled back. Workspace cleanup required.",
      );
    }
    throw new RunnerError(
      "upstream",
      "Git bundle import failed. The branch, index, and worktree were restored.",
    );
  }
}

/** Use only the authorized session's exact local checkpoint ref. Never fetch or publish. */
export async function useWorkspaceCheckpoint(
  workspaces: Workspaces,
  input: CheckpointTarget,
  dir: string,
  program: string,
  mode: "inspect" | "apply",
): Promise<{ base: string; head: string; summary: string } | { head: string }> {
  const { issueId, sessionId, generation, reference, slot, base, head } = input;
  if (reference !== checkpointAlias(sessionId, slot)) throw invalid();
  validateSha(base);
  validateSha(head);
  if (base.length !== head.length) throw invalid();
  await workspaces.requireBundleOwner(issueId, generation, sessionId);
  const repo = workspaces.repoPath(issueId);
  const destination = (...args: string[]) => git(repo, dir, program, ...args);
  const verifySource = async () => {
    await workspaces.requireBundleOwner(issueId, generation, sessionId);
    const ref = await destination("for-each-ref", "--format=%(objectname) %(refname)", reference);
    if (ref !== `${head} ${reference}` || (await destination("cat-file", "-t", head)) !== "commit")
      throw conflict();
  };
  await verifySource();
  const current = await workspaces.status(issueId, true);
  const sameCommit = base === head;
  if (
    (sameCommit && current.head !== base) ||
    (mode === "apply" && current.head !== base && current.head !== head)
  )
    throw conflict();
  const verifyCurrent = () =>
    verifyBundleWorkspace(workspaces, input, current.head, undefined, sameCommit);
  await verifyCurrent();
  if (mode === "inspect") {
    const summary = await destination(
      "diff",
      "--no-ext-diff",
      "--no-textconv",
      "--no-renames",
      "--stat=80,48,50",
      base,
      head,
      "--",
    );
    await verifySource();
    await verifyCurrent();
    return { base, head, summary };
  }
  await destination("merge-base", "--is-ancestor", base, head).catch(() => {
    throw conflict();
  });
  if (current.head === head) {
    await verifySource();
    await verifyCurrent();
    return { head };
  }
  const footprint = await checkoutFootprint(repo, dir, program, base, head);
  const release = await reserveCheckoutVolume(workspaces.worktreePath(issueId), footprint);
  try {
    await verifySource();
    await applyExactCheckout(workspaces, input, dir, program, verifySource);
    return { head };
  } finally {
    release();
  }
}

async function verifySeedBundle(
  head: string,
  dir: string,
  file: string,
  program: string,
  unbundleOptions: BundleUnpackOptions,
  exactCheckpoint?: string,
) {
  validateSha(head);
  const format = head.length === 40 ? ("sha1" as const) : ("sha256" as const);
  const quarantine = path.join(dir, "seed.git");
  await git(
    dir,
    dir,
    program,
    "init",
    "--bare",
    "--template=",
    `--object-format=${format}`,
    quarantine,
  );
  const isolated = (...args: string[]) => git(quarantine, dir, program, ...args);
  const listed = await isolated("bundle", "list-heads", file);
  const [observed, reference, extra] = listed.split(" ");
  if (
    observed !== head ||
    extra !== undefined ||
    reference === undefined ||
    (exactCheckpoint === undefined
      ? !/^refs\/cow\/(?:seed|(?:reset|candidate|unpushed)\/ses_[0-9A-Za-z]{1,64})$/u.test(
          reference,
        )
      : reference !== exactCheckpoint)
  )
    throw conflict();
  await gitBundleNoOutput(quarantine, dir, program, ["bundle", "verify", "--quiet", file], {
    rejectInput: true,
  });
  await gitBundleNoOutput(quarantine, dir, program, ["bundle", "unbundle", file], {
    isolatedGroup: true,
    ...unbundleOptions,
    rejectInput: true,
  });
  if ((await isolated("cat-file", "-t", head)) !== "commit") throw conflict();
  await streamGit(
    quarantine,
    dir,
    program,
    ["rev-list", "--objects", "--no-object-names", "--missing=print", head],
    scanRecords(10, (entry) => {
      if (entry.startsWith("?")) throw invalid();
    }),
  );
  return { format, quarantine };
}

/** Seed a guarded preparation from a single, exact, self-contained checked bundle. */
export async function prepareWorkspaceBundle(
  workspaces: Workspaces,
  input: { issueId: string; sessionId: string; branch: string; head: string },
  dir: string,
  file: string,
  program: string,
  unbundleOptions: BundleUnpackOptions = {},
) {
  const { issueId, branch, head } = input;
  validateBranch(branch);
  await workspaces.requireFreshPreparation(issueId, input.sessionId);
  const { format, quarantine } = await verifySeedBundle(head, dir, file, program, unbundleOptions);
  const footprint = await checkoutFootprint(quarantine, dir, program, null, head);
  let release: (() => void) | undefined;
  try {
    // If an earlier import was interrupted after writing the index or files
    // but before moving the ref, never overwrite its residual changes.
    const existing = await workspaces.statusWithGeneration(issueId).catch((error: unknown) => {
      if (error instanceof RunnerError && error.error.code === "not_found") return undefined;
      throw error;
    });
    if (existing?.worktreeMissing === true || (existing !== undefined && !existing.clean))
      throw new RunnerError(
        "conflict",
        "The previous workspace is incomplete or dirty. Inspect and reconcile it before starting another Worker.",
      );
    if (
      existing !== undefined &&
      (existing.branch !== branch || !(await workspaces.status(issueId, true)).clean)
    )
      throw conflict();
    const pending =
      existing === undefined
        ? await workspaces.beginBundlePreparation(issueId, input.sessionId)
        : undefined;
    await workspaces.ensureRepo(issueId, format);
    await gitBundleNoOutput(
      workspaces.repoPath(issueId),
      dir,
      program,
      ["bundle", "unbundle", file],
      {
        isolatedGroup: true,
        ...unbundleOptions,
        destinationUnpack: true,
      },
    );
    release = await reserveCheckoutVolume(workspaces.repoPath(issueId), footprint);
    const prepared = await workspaces.prepareBranch(
      { issueId, sessionId: input.sessionId, branch, start: head },
      pending,
    );
    try {
      const refs = await git(
        workspaces.repoPath(issueId),
        dir,
        program,
        "for-each-ref",
        "--format=%(objectname) %(refname)",
        "refs/cow/checkpoint/",
      );
      for (const row of refs.split("\n").filter(Boolean)) {
        const [sha, ref] = row.split(" ");
        if (
          sha === undefined ||
          ref === undefined ||
          !/^refs\/cow\/checkpoint\/ses_[0-9A-Za-z]{1,64}\/(?:[0-9]|[12][0-9]|3[01])$/u.test(ref) ||
          ref.startsWith(`refs/cow/checkpoint/${input.sessionId}/`)
        )
          continue;
        await workspaces.requireBundleOwner(issueId, prepared.generation, input.sessionId);
        await git(
          workspaces.repoPath(issueId),
          dir,
          program,
          "update-ref",
          "--no-deref",
          "-d",
          ref,
          sha,
        );
      }
    } catch {
      // A fully prepared generation must still get its receipt. Stale refs
      // can be handled separately without hiding the completed workspace.
      console.warn("The runner could not retire previous checkout checkpoint refs.");
    }
    return prepared;
  } finally {
    release?.();
  }
}

/** Price the exact verified object storage Git will unpack again, including index
 * metadata, loose objects and per-entry overhead. Never walk links. */
async function checkpointPackFootprint(quarantine: string) {
  let remaining = CHECKOUT_LIMIT;
  let count = 0;
  const walk = async (directory: string): Promise<void> => {
    for await (const entry of await opendir(directory)) {
      if (++count > MAX_CHECKOUT_ENTRIES) throw checkoutLimit();
      const file = path.join(directory, entry.name);
      const info = await lstat(file, { bigint: true });
      const allocated = info.blocks * 512n;
      remaining -= CHECKOUT_PATH_OVERHEAD + (allocated > info.size ? allocated : info.size);
      if (remaining < 0n) throw checkoutLimit();
      if (info.isDirectory()) await walk(file);
      else if (!info.isFile()) throw invalid();
    }
  };
  await walk(path.join(quarantine, "objects"));
  return CHECKOUT_LIMIT - remaining;
}

export async function importWorkspaceCheckpoint(
  workspaces: Workspaces,
  input: {
    issueId: string;
    sessionId: string;
    generation: string;
    head: string;
    reference: string;
    slot: number;
  },
  dir: string,
  file: string,
  program: string,
  unbundleOptions: BundleUnpackOptions = {},
) {
  const { issueId, sessionId, generation, head, reference } = input;
  await workspaces.requireBundleOwner(issueId, generation, sessionId);
  if (reference !== checkpointAlias(sessionId, input.slot)) throw invalid();
  const { quarantine } = await verifySeedBundle(
    head,
    dir,
    file,
    program,
    unbundleOptions,
    reference,
  );
  const repo = workspaces.repoPath(issueId);
  const destination = (...args: string[]) => git(repo, dir, program, ...args);
  const existingRef = await destination(
    "for-each-ref",
    "--format=%(objectname) %(refname)",
    reference,
  );
  if (existingRef === `${head} ${reference}`) return;
  if (existingRef !== "") throw conflict();
  const release = await reserveCheckoutVolume(repo, await checkpointPackFootprint(quarantine));
  let retained = false;
  try {
    await gitBundleNoOutput(repo, dir, program, ["bundle", "unbundle", file], {
      isolatedGroup: true,
      ...unbundleOptions,
      destinationUnpack: true,
      fenceUnverifiedGroup(pid, intent, cleanup) {
        retained = true;
        // The process tracker invokes cleanup only after confirming the group
        // is absent. Until then admission on this device must count its bytes.
        unbundleOptions.fenceUnverifiedGroup?.(pid, intent, async () => {
          await cleanup();
          release();
        });
      },
    });
    await workspaces.requireBundleOwner(issueId, generation, sessionId);
    await destination("update-ref", "--no-deref", reference, head, "0".repeat(head.length));
  } finally {
    if (!retained) release();
  }
}
