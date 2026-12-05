import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, open, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import { devNull } from "node:os";
import path from "node:path";
import { RunnerError } from "./errors.js";
import { validateGeneration } from "./generation.js";
import { validateBranch, validateSha, type Workspaces } from "./workspaces.js";

export const BUNDLE_LIMIT = 64 * 1024 * 1024;
export const IMPORT_BUNDLE = "/v1/workspaces/bundle-import";
export const EXPORT_BUNDLE = "/v1/workspaces/bundle-export";
export const BUNDLE_TYPE = "application/octet-stream";

export type BundleTarget = {
  issueId: string;
  sessionId: string;
  generation: string;
  branch: string;
  base: string;
  head: string;
};

const invalid = () => new RunnerError("invalid_input", "The Git bundle is invalid.");
const conflict = () =>
  new RunnerError("conflict", "The Git bundle does not match the prepared workspace.");
const limit = () => new RunnerError("limit", "The Git bundle exceeds 64 MiB.");
const upstream = () => new RunnerError("upstream", "The Git bundle operation did not complete.");

function git(cwd: string, home: string, program: string, ...args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      program,
      [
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
      ],
      {
        cwd,
        env: {
          PATH: process.env.PATH ?? "",
          LANG: "C",
          HOME: home,
          GIT_CONFIG_GLOBAL: devNull,
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_TERMINAL_PROMPT: "0",
          GIT_ALLOW_PROTOCOL: "",
        },
        timeout: 30_000,
        maxBuffer: 64 * 1024,
        encoding: "utf8",
      },
      (error, output) => (error ? reject(upstream()) : resolve(output.trim())),
    );
  });
}

export async function receiveBundle(req: IncomingMessage, file: string): Promise<void> {
  if (req.headers["content-type"] !== BUNDLE_TYPE) throw invalid();
  const header = req.headers["content-length"];
  if (header !== undefined && Number(header) > BUNDLE_LIMIT) throw limit();
  const fd = await open(file, "wx", 0o600);
  try {
    let size = 0;
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
      const value = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += value.length;
      if (size > BUNDLE_LIMIT) throw limit();
      await fd.writeFile(value);
    }
    if (!req.complete || size === 0 || (header !== undefined && Number(header) !== size))
      throw invalid();
  } catch (error) {
    if (error instanceof RunnerError) throw error;
    throw invalid();
  } finally {
    await fd.close();
  }
}

const bundlePrefix = ".runner-bundle-";
const cleanupWarning = () =>
  console.warn("The runner could not remove temporary Git bundle storage.");

export async function tidyBundles(root: string): Promise<void> {
  try {
    const folders = await readdir(root, { withFileTypes: true });
    await Promise.all(
      folders
        .filter((dir) => dir.isDirectory() && /^\.runner-bundle-[A-Za-z0-9]{6}$/u.test(dir.name))
        .map((dir) =>
          rm(path.join(root, dir.name), { recursive: true, force: true }).catch(cleanupWarning),
        ),
    );
  } catch (error) {
    if (
      typeof error !== "object" ||
      error === null ||
      !("code" in error) ||
      error.code !== "ENOENT"
    )
      cleanupWarning();
  }
}

export async function verifyBundleWorkspace(
  workspaces: Workspaces,
  input: BundleTarget,
  expected: string,
) {
  const { issueId, sessionId, generation, branch, base, head } = input;
  validateGeneration(generation);
  validateBranch(branch);
  validateSha(base);
  validateSha(head);
  if (base.length !== head.length || base === head) throw invalid();
  await workspaces.requireBundleOwner(issueId, generation, sessionId);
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
  try {
    return await callback(dir, path.join(dir, "transfer.bundle"));
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(cleanupWarning);
  }
}

export async function workspaceBundle(
  workspaces: Workspaces,
  input: BundleTarget,
  dir: string,
  file: string,
  mode: "import" | "export",
  program = "git",
): Promise<Buffer | undefined> {
  const { issueId, sessionId, generation, branch, base, head } = input;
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
    await destination("bundle", "create", file, ref, `^${base}`);
    await verifyHeads(destination);
    await verifyWorkspace(head);
    const size = (await stat(file)).size;
    if (size > BUNDLE_LIMIT) throw limit();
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
  await isolated("bundle", "verify", file).catch(() => {
    throw invalid();
  });
  await isolated("bundle", "unbundle", file).catch(() => {
    throw invalid();
  });
  if ((await isolated("cat-file", "-t", head)) !== "commit") throw conflict();
  await isolated("merge-base", "--is-ancestor", base, head).catch(() => {
    throw conflict();
  });
  const gitlinks = await isolated("diff-tree", "-r", "--raw", "-z", "--no-renames", base, head);
  if (
    gitlinks
      .split("\0")
      .some(
        (entry, index) => index % 2 === 0 && /^:(?:160000 [0-9]{6}|[0-9]{6} 160000) /u.test(entry),
      )
  )
    throw new RunnerError("conflict", "A Git bundle may not change a workspace submodule.");
  await isolated("update-ref", `refs/cow/bundle/${randomUUID()}`, head);
  await verifyWorkspace(base);
  // Only verified objects enter the real repository; unbundle does not move refs.
  await destination("bundle", "unbundle", file);
  await verifyWorkspace(base);
  const checkout = (...args: string[]) => git(worktree, dir, program, ...args);
  let advanced = false;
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
    await destination("update-ref", "--no-deref", ref, head, base);
    advanced = true;
    await verifyWorkspace(head);
  } catch {
    try {
      await workspaces.requireBundleOwner(issueId, generation, sessionId);
      if ((await checkout("symbolic-ref", "HEAD")) !== ref) throw conflict();
      if (advanced) await destination("update-ref", "--no-deref", ref, base, head);
      if ((await destination("rev-parse", "--verify", ref)) !== base) throw conflict();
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
