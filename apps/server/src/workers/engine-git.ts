import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { devNull } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { RepositoryIdentity } from "../../../../packages/repo-host/src/types.js";
import type { ProjectRow } from "../board.js";
import { projectRepo } from "../repositories/tools.js";
import { projectSettings } from "../settings.js";
import { ToolFailure } from "../tools/errors.js";
import {
  CheckpointMissing,
  type CommitScan,
  type FinalizationGit,
  type Quarantine,
  RepositoryIdentityMismatch,
} from "./finalization-ports.js";

const exec = promisify(execFile);
const HASH = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u;
const SESSION = /^ses_[\da-z]{26}$/iu;
const PROJECT = /^prj_[\da-z]{26}$/iu;
const REF = /^refs\/cow\/(?:candidate|reset|unpushed)\/ses_[\da-z]{26}$/iu;
const MAX_BUNDLE = 64 * 1024 * 1024;
const MAX_BLOB = 4 * 1024 * 1024;
const MAX_COMMITS = 2_000;

export interface EngineGitOptions {
  dataRoot: string;
  git?: string;
  /** The engine selects the credential for the validated origin. Only the push uses it. */
  credential?(
    projectId: string,
    origin: string,
  ): Promise<{ username: string; token: string } | undefined>;
}

/** Only the configured repository address can be handed to a network transport. */
export function trustedRemote(
  project: ProjectRow,
  repository: RepositoryIdentity | undefined,
): URL {
  const repo = projectRepo(project);
  const target = projectSettings(project).repoUrl;
  let url: URL;
  try {
    url = new URL(target ?? "");
  } catch {
    throw new RepositoryIdentityMismatch();
  }
  const validUser = url.username === "" || (url.protocol === "ssh:" && url.username === "git");
  if (
    (url.protocol !== "https:" && url.protocol !== "ssh:") ||
    !url.hostname ||
    repository === undefined ||
    repository.name !== repo ||
    repository.host.toLowerCase() !== url.host ||
    !validUser ||
    url.password ||
    url.search ||
    url.hash ||
    (url.pathname !== `/${repo}` && url.pathname !== `/${repo}.git`)
  ) {
    throw new RepositoryIdentityMismatch();
  }
  return url;
}

function sha(value: string): string {
  if (!HASH.test(value))
    throw new ToolFailure("invalid_input", "A full Git object hash is required.");
  return value;
}

function ref(value: string): string {
  if (!REF.test(value))
    throw new ToolFailure("invalid_input", "The recovery reference is invalid.");
  return value;
}

function branchRef(value: string): string {
  if (
    value.length > 250 ||
    !/^[a-z0-9][a-z0-9/._-]*$/iu.test(value) ||
    value.includes("..") ||
    value.endsWith(".") ||
    value.split("/").some((part) => !part || part.startsWith(".") || part.endsWith(".lock"))
  )
    throw new ToolFailure("invalid_input", "The Git branch is invalid.");
  return `refs/heads/${value}`;
}

type RunOptions = {
  file?: boolean;
  remote?: boolean;
  credential?: { origin: string; username: string; token: string };
  allowFailure?: boolean;
  maxBuffer?: number;
  input?: string;
};

export class EngineGit implements FinalizationGit {
  readonly #options: EngineGitOptions;
  readonly #vaultInit = new Map<string, Promise<string>>();

  constructor(options: EngineGitOptions) {
    if (!path.isAbsolute(options.dataRoot)) {
      throw new ToolFailure("invalid_input", "The engine Git data directory must be absolute.");
    }
    this.#options = options;
  }

  async #run(gitDir: string, args: string[], options: RunOptions = {}): Promise<Buffer | null> {
    const configs: [string, string][] = [
      ["core.hooksPath", devNull],
      ["core.fsmonitor", "false"],
      ["credential.helper", ""],
      ["http.followRedirects", "false"],
      ["protocol.allow", "never"],
      ["fetch.writeCommitGraph", "false"],
      ["gc.auto", "0"],
      ["push.followTags", "false"],
      ["transfer.fsckObjects", "true"],
    ];
    if (options.file) configs.push(["protocol.file.allow", "always"]);
    if (options.remote)
      configs.push(["protocol.https.allow", "always"], ["protocol.ssh.allow", "always"]);
    if (options.credential !== undefined) {
      const { origin, username, token } = options.credential;
      if (!username || !token || /[\r\n\0:]/u.test(username) || /[\r\n\0]/u.test(token)) {
        throw new ToolFailure("invalid_input", "The configured Git credential is invalid.");
      }
      const header = Buffer.from(`${username}:${token}`, "utf8").toString("base64");
      configs.push([`http.${origin}/.extraHeader`, `Authorization: Basic ${header}`]);
    }
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH ?? "",
      LANG: "C",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: devNull,
      GIT_CONFIG_SYSTEM: devNull,
      GIT_CONFIG_COUNT: String(configs.length),
      GIT_TERMINAL_PROMPT: "0",
      GIT_SSH_COMMAND: "ssh -oBatchMode=yes -oStrictHostKeyChecking=yes",
    };
    for (const [i, [key, value]] of configs.entries()) {
      env[`GIT_CONFIG_KEY_${i}`] = key;
      env[`GIT_CONFIG_VALUE_${i}`] = value;
    }
    // Engine Git never runs in the Worker directory or reads its config, URLs
    // or hooks. Do not attach command environment, logs or stderr to errors.
    try {
      const operation = exec(
        this.#options.git ?? "git",
        ["--git-dir", gitDir, "--no-pager", ...args],
        {
          encoding: "buffer",
          timeout: 60_000,
          maxBuffer: options.maxBuffer ?? 16 * 1024 * 1024,
          env,
        },
      );
      if (options.input !== undefined) {
        operation.child.stdin?.on("error", () => {});
        operation.child.stdin?.end(options.input);
      }
      return (await operation).stdout;
    } catch (error) {
      if (options.allowFailure && error instanceof Error && "code" in error && error.code === 1) {
        return null;
      }
      throw new ToolFailure("upstream", "The isolated Git operation failed.", true);
    }
  }

  async #init(gitDir: string, hash: string): Promise<void> {
    await this.#run(gitDir, [
      "init",
      "--bare",
      "--template=",
      `--object-format=${sha(hash).length === 64 ? "sha256" : "sha1"}`,
    ]);
  }

  #vault(project: string): string {
    if (!PROJECT.test(project))
      throw new ToolFailure("invalid_input", "The Git project identifier is invalid.");
    return path.join(this.#options.dataRoot, "vault", project);
  }

  async #vaultReady(project: string, hash: string): Promise<string> {
    const vault = this.#vault(project);
    let pending = this.#vaultInit.get(project);
    if (pending === undefined) {
      pending = (async () => {
        await mkdir(vault, { recursive: true, mode: 0o700 });
        await this.#init(vault, hash);
        return vault;
      })().finally(() => this.#vaultInit.delete(project));
      this.#vaultInit.set(project, pending);
    }
    const initialized = await pending;
    const format = (await this.#run(initialized, ["rev-parse", "--show-object-format"]))
      ?.toString()
      .trim();
    if (format !== (sha(hash).length === 64 ? "sha256" : "sha1")) {
      throw new ToolFailure("conflict", "The project's Git vault uses a different object format.");
    }
    return initialized;
  }

  async #file(root: string, input: Uint8Array): Promise<string> {
    if (input.byteLength === 0 || input.byteLength > MAX_BUNDLE) {
      throw new ToolFailure("limit", "The Git transfer is missing or exceeds the bundle limit.");
    }
    const file = path.join(root, "incoming.bundle");
    await writeFile(file, input, { flag: "wx", mode: 0o600 });
    return file;
  }

  async #temp(): Promise<string> {
    await mkdir(this.#options.dataRoot, { recursive: true, mode: 0o700 });
    return mkdtemp(path.join(this.#options.dataRoot, "quarantine-"));
  }

  async inspect(input: Parameters<FinalizationGit["inspect"]>[0]): Promise<Quarantine> {
    return this.#inspect(input, false);
  }

  async inspectTemporary(input: Parameters<FinalizationGit["inspect"]>[0]) {
    return this.#inspect(input, true);
  }

  async #inspect(
    input: Parameters<FinalizationGit["inspect"]>[0],
    temporary: boolean,
  ): Promise<Quarantine> {
    const from = sha(input.from);
    const head = sha(input.head);
    const branch = branchRef(input.branch);
    const root = temporary ? await this.#temp() : this.#sessionPath(input.sessionId);
    if (!temporary) {
      await this.purge(input.sessionId);
      await mkdir(root, { recursive: true, mode: 0o700 });
    }
    const dir = path.join(root, "objects.git");
    try {
      const file = await this.#file(root, input.bundle);
      await this.#init(dir, head);
      await this.#run(
        dir,
        [
          "fetch",
          "--no-tags",
          "--no-recurse-submodules",
          "--no-write-fetch-head",
          "--no-auto-maintenance",
          "--",
          file,
          `${branch}:refs/cow/import`,
        ],
        { file: true },
      );
      const actual = await this.#run(dir, ["rev-parse", "--verify", "refs/cow/import^{commit}"]);
      if (
        actual?.toString().trim() !== head ||
        (await this.#run(dir, ["merge-base", "--is-ancestor", from, head], {
          allowFailure: true,
        })) === null
      ) {
        throw new ToolFailure(
          "conflict",
          "The worktree history is not based on the approved Git head.",
        );
      }
    } catch (error) {
      await rm(root, { recursive: true, force: true });
      throw error;
    }
    return {
      commits: async () => {
        const output = await this.#run(dir, [
          "rev-list",
          "--topo-order",
          "--reverse",
          `${from}..${head}`,
          "--",
        ]);
        const list = output?.toString().split("\n").filter(Boolean) ?? [];
        if (list.length > MAX_COMMITS)
          throw new ToolFailure("limit", "There are too many commits to verify.");
        return list.map(sha);
      },
      scan: (commit) => this.#scan(dir, from, sha(commit)),
      files: async (base, last) => {
        const output = await this.#run(dir, [
          "diff",
          "--no-ext-diff",
          "--no-textconv",
          "--name-only",
          "-z",
          sha(base),
          sha(last),
          "--",
        ]);
        return new TextDecoder("utf-8", { fatal: true })
          .decode(output ?? undefined)
          .split("\0")
          .filter(Boolean);
      },
      validatePush: (project, repository) => {
        trustedRemote(project, repository);
      },
      push: async (project, expectedBranch, hash, expected, repository) => {
        if (project.id !== input.projectId || branchRef(expectedBranch) !== branch) {
          throw new ToolFailure(
            "forbidden",
            "The push does not belong to the quarantined project and branch.",
          );
        }
        const url = trustedRemote(project, repository);
        const candidate = sha(hash);
        const observed = expected === null ? "" : sha(expected);
        if (
          observed &&
          (await this.#run(dir, ["merge-base", "--is-ancestor", observed, candidate], {
            allowFailure: true,
          })) === null
        ) {
          throw new ToolFailure("conflict", "The checked Git update is not a fast-forward.");
        }
        const origin = `${url.protocol}//${url.host}`;
        const credential =
          url.protocol === "https:"
            ? await this.#options.credential?.(project.id, origin)
            : undefined;
        await this.#run(
          dir,
          [
            "push",
            "--no-verify",
            "--no-follow-tags",
            "--porcelain",
            `--force-with-lease=${branch}:${observed}`,
            "--",
            url.href,
            `${candidate}:${branch}`,
          ],
          {
            remote: true,
            ...(credential === undefined ? {} : { credential: { origin, ...credential } }),
          },
        );
      },
      keep: async (name, hash, createOnly = false) => {
        const known = ref(name);
        await this.#run(dir, ["update-ref", known, sha(hash)]);
        const transfer = path.join(root, "clean.bundle");
        await rm(transfer, { force: true });
        await this.#run(dir, ["bundle", "create", transfer, known]);
        const vault = await this.#vaultReady(input.projectId, hash);
        await this.#run(
          vault,
          [
            "fetch",
            "--no-tags",
            "--no-recurse-submodules",
            "--no-write-fetch-head",
            "--no-auto-maintenance",
            "--",
            transfer,
            createOnly ? known : `${known}:${known}`,
          ],
          { file: true },
        );
        if (createOnly) {
          await this.#run(vault, ["update-ref", known, sha(hash), "0".repeat(hash.length)]);
        }
      },
      close: () => rm(root, { recursive: true, force: true }),
    };
  }

  async #scan(dir: string, from: string, commit: string): Promise<CommitScan> {
    const message =
      (
        await this.#run(dir, [
          "show",
          "--no-ext-diff",
          "--no-textconv",
          "-s",
          "--format=%B",
          commit,
          "--",
        ])
      )?.toString() ?? "";
    const raw = (await this.#run(dir, ["cat-file", "commit", commit]))?.toString("utf8") ?? "";
    const out = await this.#run(dir, [
      "diff-tree",
      "--no-commit-id",
      "--root",
      "-m",
      "-r",
      "--raw",
      "--no-abbrev",
      "--no-renames",
      "-z",
      commit,
      "--",
    ]);
    let records: string[];
    try {
      records = new TextDecoder("utf-8", { fatal: true }).decode(out ?? undefined).split("\0");
    } catch {
      // This commit must not publish. Do not reconstruct or log path bytes.
      return {
        sha: commit,
        message,
        raw,
        descendsFromBase: false,
        files: [],
        invalidPathEncoding: true,
      };
    }
    const files = new Map<string, Set<string>>();
    const blobs = new Map<string, string>();
    let bytes = 0;
    let oversizedPath: string | undefined;
    for (let i = 0; i < records.length - 1; i += 2) {
      const header = /^:(\d+) (\d+) ([a-f0-9]+) ([a-f0-9]+) [A-Z]$/u.exec(records[i] ?? "");
      const name = records[i + 1];
      if (!header || !name)
        throw new ToolFailure("upstream", "A Git change could not be verified.");
      const contents = files.get(name) ?? new Set<string>();
      files.set(name, contents);
      const target = header[4];
      if (target === undefined || header[2] === "160000" || /^0+$/u.test(target)) continue;
      sha(target);
      if (!blobs.has(target)) {
        const reported = (await this.#run(dir, ["cat-file", "-s", target]))?.toString().trim();
        if (reported === undefined || !/^\d+$/.test(reported)) {
          throw new ToolFailure("upstream", "Git did not report the changed blob size.", true);
        }
        const size = Number(reported);
        bytes += size;
        if (size > MAX_BLOB || bytes > 16 * 1024 * 1024) {
          oversizedPath = name;
          break;
        }
        const buffer = await this.#run(dir, ["cat-file", "blob", target], { maxBuffer: MAX_BLOB });
        blobs.set(target, buffer?.toString("utf8") ?? "");
      }
      const text = blobs.get(target);
      if (text !== undefined) contents.add(text);
    }
    return {
      sha: commit,
      message,
      raw,
      ...(oversizedPath === undefined ? {} : { oversizedPath }),
      descendsFromBase:
        (await this.#run(dir, ["merge-base", "--is-ancestor", from, commit], {
          allowFailure: true,
        })) !== null,
      files: [...files].map(([name, contents]) => ({ path: name, contents: [...contents] })),
    };
  }

  #sessionPath(id: string): string {
    if (!SESSION.test(id))
      throw new ToolFailure("invalid_input", "The Git session identifier is invalid.");
    return path.join(this.#options.dataRoot, "quarantine", id);
  }

  async purge(sessionId: string): Promise<void> {
    await rm(this.#sessionPath(sessionId), { recursive: true, force: true });
  }

  async retained(
    project: string,
    reference: string,
    options: { requireVault?: boolean } = {},
  ): Promise<string | null> {
    const name = ref(reference);
    const vault = this.#vault(project);
    try {
      await readFile(path.join(vault, "HEAD"));
    } catch (error) {
      if (
        !options.requireVault &&
        error instanceof Error &&
        "code" in error &&
        error.code === "ENOENT"
      )
        return null;
      throw new ToolFailure("upstream", "The engine recovery vault is not accessible.");
    }
    const result = await this.#run(vault, ["rev-parse", "--verify", "--quiet", name], {
      allowFailure: true,
    });
    return result === null ? null : sha(result.toString().trim());
  }

  /** Build a self-contained seed from an exact trusted branch, without publishing. */
  async checkoutSeed(input: {
    branch: string;
    head: string;
    source: string | URL;
    credential?: { origin: string; username: string; token: string };
  }): Promise<Uint8Array> {
    const expected = sha(input.head);
    const branch = branchRef(input.branch);
    const root = await this.#temp();
    const repository = path.join(root, "objects.git");
    const output = path.join(root, "checkout.bundle");
    try {
      const isLocal = typeof input.source === "string";
      if (
        isLocal
          ? !path.isAbsolute(input.source as string)
          : (input.source as URL).protocol !== "https:"
      )
        throw new RepositoryIdentityMismatch();
      await this.#init(repository, expected);
      await this.#run(
        repository,
        [
          "fetch",
          "--no-tags",
          "--no-recurse-submodules",
          "--no-write-fetch-head",
          "--no-auto-maintenance",
          "--",
          String(input.source),
          `${branch}:refs/cow/seed`,
        ],
        { ...(isLocal ? { file: true } : { remote: true }), credential: input.credential },
      );
      const actual = await this.#run(repository, [
        "rev-parse",
        "--verify",
        "refs/cow/seed^{commit}",
      ]);
      if (actual?.toString().trim() !== expected)
        throw new ToolFailure(
          "conflict",
          "The seed branch moved before the Worker checkout was prepared.",
        );
      await this.#run(repository, ["bundle", "create", output, "refs/cow/seed"]);
      if ((await stat(output)).size > MAX_BUNDLE)
        throw new ToolFailure("limit", "The workspace seed exceeds the bundle limit.");
      return await readFile(output);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }

  async seed(
    project: string,
    reference: string,
    expected: string,
    alias?: string,
  ): Promise<Uint8Array> {
    const name = ref(reference);
    if ((await this.retained(project, name)) !== sha(expected)) {
      throw new CheckpointMissing();
    }
    const root = await this.#temp();
    try {
      const file = path.join(root, "seed.bundle");
      try {
        await this.#run(this.#vault(project), ["bundle", "create", file, name]);
      } catch (error) {
        if ((await this.retained(project, name)) !== expected) throw new CheckpointMissing();
        throw error;
      }
      const result = await this.#run(this.#vault(project), ["bundle", "list-heads", file]);
      const heads = result?.toString().trim().split("\n");
      if (heads?.length !== 1 || heads[0] !== `${expected} ${name}`) throw new CheckpointMissing();
      if ((await stat(file)).size > MAX_BUNDLE)
        throw new ToolFailure("limit", "The workspace seed exceeds the bundle limit.");
      const bundle = await readFile(file);
      if (alias === undefined) return bundle;
      if (!/^refs\/cow\/checkpoint\/ses_[0-9A-Za-z]{26}\/(?:[0-9]|[12][0-9]|3[01])$/u.test(alias))
        throw new ToolFailure("invalid_input", "The checkpoint alias is invalid.");
      // A full seed has one header ref and no prerequisites. Only rename that
      // verified ASCII header line; the independently verified pack is unchanged.
      const end = bundle.indexOf("\n\n");
      const start = bundle.lastIndexOf(10, end - 1) + 1;
      if (end < 0 || bundle.toString("ascii", start, end) !== `${expected} ${name}`)
        throw new CheckpointMissing();
      const aliased = Buffer.concat([
        bundle.subarray(0, start),
        Buffer.from(`${expected} ${alias}`),
        bundle.subarray(end),
      ]);
      if (aliased.length > MAX_BUNDLE)
        throw new ToolFailure("limit", "The workspace seed exceeds the bundle limit.");
      return aliased;
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }

  async retainCheckpoint(
    project: string,
    source: string,
    target: string,
    expected: string,
  ): Promise<void> {
    if ((await this.retained(project, source)) !== sha(expected)) {
      throw new ToolFailure("conflict", "The checked Git recovery checkpoint is unavailable.");
    }
    const existing = await this.retained(project, target);
    if (existing === expected) return;
    if (existing !== null) {
      throw new ToolFailure("conflict", "The retained Git ref does not match its checkpoint.");
    }
    await this.#run(this.#vault(project), [
      "update-ref",
      ref(target),
      expected,
      "0".repeat(expected.length),
    ]);
  }

  async isAncestor(project: string, ancestor: string, descendant: string): Promise<boolean> {
    return (
      (await this.#run(
        this.#vault(project),
        ["merge-base", "--is-ancestor", sha(ancestor), sha(descendant)],
        { allowFailure: true },
      )) !== null
    );
  }

  async dropExpected(project: string, reference: string, expected: string): Promise<void> {
    const changed = await this.#run(
      this.#vault(project),
      ["update-ref", "--no-deref", "-d", ref(reference), sha(expected)],
      { allowFailure: true },
    );
    if (changed === null)
      throw new ToolFailure(
        "conflict",
        "The preserved Git ref could not be deleted at the approved commit.",
      );
  }

  #deletionReceipt(reference: string): string {
    const digest = createHash("sha256").update(reference).digest("hex");
    return `refs/cow/discard-receipts/${digest}`;
  }

  async #receiptSha(vault: string, marker: string): Promise<string | null> {
    const actual = await this.#run(vault, ["rev-parse", "--verify", "--quiet", marker], {
      allowFailure: true,
    });
    return actual === null ? null : sha(actual.toString().trim());
  }

  async dropExpectedWithReceipt(
    project: string,
    reference: string,
    expected: string,
    receipt: string,
    verifyOnly: boolean,
  ): Promise<void> {
    const name = ref(reference);
    const head = sha(expected);
    const marker = this.#deletionReceipt(receipt);
    const vault = this.#vault(project);
    const live = await this.retained(project, name, { requireVault: true });
    const prior = await this.#receiptSha(vault, marker);
    if (live === null && prior === head) return;
    if (verifyOnly || prior !== null || live !== head)
      throw new ToolFailure("conflict", "The exact preserved Git deletion could not be confirmed.");
    // The exact-CAS deletion and its receipt share one Git ref transaction.
    // An absent ref with no receipt never proves success on a retry.
    await this.#run(vault, ["update-ref", "--stdin"], {
      input: `start\noption no-deref\ndelete ${name} ${head}\noption no-deref\ncreate ${marker} ${head}\nprepare\ncommit\n`,
    });
  }

  async clearDeletionReceipt(project: string, receipt: string, expected: string): Promise<void> {
    const vault = this.#vault(project);
    const marker = this.#deletionReceipt(receipt);
    const head = sha(expected);
    const current = await this.#receiptSha(vault, marker);
    if (current === null) return;
    if (current !== head)
      throw new ToolFailure("conflict", "The preserved Git deletion receipt changed.");
    await this.#run(vault, ["update-ref", "--no-deref", "-d", marker, head]);
  }

  async drop(project: string, reference: string): Promise<void> {
    if ((await this.retained(project, reference)) !== null) {
      await this.#run(this.#vault(project), ["update-ref", "-d", ref(reference)]);
    }
  }
}
