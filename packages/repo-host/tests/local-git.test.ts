import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  LocalGitRepoHost,
  MergeNoEffectError,
  PullOpenNoEffectError,
  RepoHostError,
} from "../src/index.js";

const invoke = promisify(execFile);
const REPO = "owner/repository";
const PULLS_REF = "refs/cow/pull-requests";
const directories: string[] = [];

const env = {
  PATH: process.env.PATH,
  LANG: "C",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_TERMINAL_PROMPT: "0",
  GIT_AUTHOR_NAME: "Local Test",
  GIT_AUTHOR_EMAIL: "local-test@example.invalid",
  GIT_COMMITTER_NAME: "Local Test",
  GIT_COMMITTER_EMAIL: "local-test@example.invalid",
};
async function git(cwd: string, ...args: string[]): Promise<string> {
  return (await invoke("git", args, { cwd, env })).stdout.trim();
}

async function fixture(format: "sha1" | "sha256" = "sha1") {
  const directory = await mkdtemp(join(tmpdir(), "repo-host-"));
  directories.push(directory);
  const bare = join(directory, "bare");
  const work = join(directory, "work");
  await git(
    directory,
    "init",
    "--bare",
    "--initial-branch=main",
    `--object-format=${format}`,
    bare,
  );
  await git(directory, "init", "--initial-branch=main", `--object-format=${format}`, work);
  const write = (file: string, data: string) => writeFile(join(work, file), data);
  const move = (from: string, to: string) => rename(join(work, from), join(work, to));
  const makeDir = (file: string) => mkdir(join(work, file), { recursive: true });
  async function commit(message: string) {
    await git(work, "add", "-A");
    await git(work, "commit", "-m", message);
    return git(work, "rev-parse", "HEAD");
  }
  const push = (branch: string) => git(work, "push", bare, `HEAD:refs/heads/${branch}`);
  const checkout = (branch: string) => git(work, "switch", branch);
  const bareGit = (...args: string[]) => git(directory, "--git-dir", bare, ...args);
  await write("initial.txt", "root\n");
  await write("rename-old.txt", "renameable\n");
  const base = await commit("Initial");
  await push("main");
  await git(work, "switch", "-c", "cow/change");
  await write("second.txt", "feature\n");
  const head = await commit("Develop");
  await push("cow/change");
  const reopen = (executable?: string, maxPullSnapshotBytes?: number) =>
    new LocalGitRepoHost({ repos: { [REPO]: bare }, git: executable, maxPullSnapshotBytes });
  const adapter = reopen();
  const open = (title = "Feature") =>
    adapter.openPullRequest({
      repo: REPO,
      base: "main",
      head: "cow/change",
      title,
      body: "Details",
    });
  const workGit = (...args: string[]) => git(work, ...args);
  const moveRefOnCommit = async (branch: "cow/change" | "main", sha: string) => {
    const path = join(directory, "merge-git.sh");
    // Keep the real ref update at the commit-tree boundary. All other work
    // goes straight to Git without starting a Node process for each call.
    const source = `#!/bin/sh
set -e
if [ "$3" = "commit-tree" ]; then
  git "$1" "$2" update-ref "refs/heads/${branch}" "${sha}"
fi
exec git "$@"
`;
    await writeFile(path, source, { mode: 0o700 });
    return path;
  };
  return {
    adapter,
    bare,
    directory,
    reopen,
    open,
    base,
    head,
    checkout,
    write,
    move,
    makeDir,
    commit,
    push,
    bareGit,
    workGit,
    moveRefOnCommit,
  };
}

afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

it("rejects two repository names for one canonical Git directory", async () => {
  const f = await fixture();
  const alias = join(f.directory, "alias");
  await symlink(f.bare, alias, "junction");
  const expectConflict = async (other: string) => {
    const host = new LocalGitRepoHost({ repos: { [REPO]: f.bare, "owner/other": other } });
    await expect(host.branchHead(REPO, "main")).rejects.toMatchObject({
      error: {
        code: "invalid_input",
        message: "Local repository names must use distinct Git directories.",
      },
    });
  };
  await expectConflict(f.bare);
  await expectConflict(alias);
  await expect(f.adapter.branchHead(REPO, "main")).resolves.toBe(f.base);
});

it("resolves relative gitfiles before alias checks and rejects invalid pointers", async () => {
  const f = await fixture();
  const pointerDirectory = join(f.directory, "pointers");
  await mkdir(pointerDirectory);
  const pointer = join(pointerDirectory, ".git");
  await writeFile(pointer, `gitdir: ../${basename(f.bare)}\n`);
  const host = new LocalGitRepoHost({ repos: { [REPO]: pointer } });
  await expect(host.branchHead(REPO, "main")).resolves.toBe(f.base);
  const duplicate = new LocalGitRepoHost({ repos: { [REPO]: f.bare, "owner/other": pointer } });
  await expect(duplicate.branchHead(REPO, "main")).rejects.toMatchObject({
    error: {
      code: "invalid_input",
      message: "Local repository names must use distinct Git directories.",
    },
  });
  await writeFile(join(pointerDirectory, "HEAD"), "ref: refs/heads/main\n");
  for (const contents of ["bad file", "gitdir: no-such-directory\n", "gitdir: .\n"]) {
    await writeFile(pointer, contents);
    await expect(host.branchHead(REPO, "main")).rejects.toMatchObject({
      error: {
        code: "invalid_input",
        message: "The configured local Git file could not be resolved.",
      },
    });
  }
});

it("resolves a symlinked gitfile pointer relative to the supplied path", async () => {
  const f = await fixture();
  const stored = join(f.directory, "stored");
  await mkdir(stored);
  const contents = join(stored, "pointer");
  await writeFile(contents, `gitdir: ./${basename(f.bare)}\n`);
  const linked = join(f.directory, "local.gitfile");
  await symlink(contents, linked, "file");
  const host = new LocalGitRepoHost({ repos: { [REPO]: linked } });
  await expect(host.branchHead(REPO, "main")).resolves.toBe(f.base);
});

it("ignores an unrelated broken alias without caching its identity", async () => {
  const f = await fixture();
  const pointer = join(f.directory, "alias.gitfile");
  await writeFile(pointer, "gitdir: ./not-provisioned\n");
  const host = new LocalGitRepoHost({ repos: { [REPO]: f.bare, "owner/alias": pointer } });
  await expect(host.branchHead("owner/alias", "main")).rejects.toMatchObject({
    error: { code: "invalid_input" },
  });
  await expect(host.branchHead(REPO, "main")).resolves.toBe(f.base);
  await writeFile(pointer, `gitdir: ./${basename(f.bare)}\n`);
  for (const name of [REPO, "owner/alias"]) {
    await expect(host.branchHead(name, "main")).rejects.toMatchObject({
      error: {
        code: "invalid_input",
        message: "Local repository names must use distinct Git directories.",
      },
    });
  }
});

it("validates commondir as a bounded regular file before use", async () => {
  const f = await fixture();
  const metadata = join(f.directory, "metadata");
  await mkdir(metadata);
  await writeFile(join(metadata, "HEAD"), "ref: refs/heads/main\n");
  const pointer = join(f.directory, "worktree.gitfile");
  await writeFile(pointer, "gitdir: ./metadata\n");
  const common = join(metadata, "commondir");
  const host = new LocalGitRepoHost({ repos: { [REPO]: pointer } });
  // Use a harmless non-regular filesystem object instead of a stream or device.
  await mkdir(common);
  await expect(host.branchHead(REPO, "main")).rejects.toMatchObject({
    error: { code: "invalid_input" },
  });
  await rm(common, { recursive: true });
  await writeFile(common, " ".repeat(1024 * 1024 + 1));
  await expect(host.branchHead(REPO, "main")).rejects.toMatchObject({
    error: { code: "invalid_input" },
  });
  await writeFile(common, `../${basename(f.bare)}\n`);
  await expect(host.branchHead(REPO, "main")).resolves.toBe(f.base);
});

describe("local git repo host", () => {
  it("keeps each patch on its exact path when a file and a directory swap shapes", async () => {
    const f = await fixture();
    const fileToDirectory = "profile[old]";
    const directoryToFile = "settings";
    await f.checkout("main");
    await f.makeDir(directoryToFile);
    await f.write(fileToDirectory, "Previous flat profile.\n");
    await f.write(`${directoryToFile}/option.txt`, "Previous nested setting.\n");
    await f.commit("Define original profile layout");
    await f.push("main");
    await f.checkout("cow/change");
    await f.workGit("merge", "--no-edit", "main");
    await f.workGit("rm", "-r", "--", fileToDirectory, directoryToFile);
    await f.makeDir(`${fileToDirectory}/nested`);
    await f.write(`${fileToDirectory}/nested/metadata.txt`, "New nested metadata.\n");
    await f.write(directoryToFile, "New flat settings.\n");
    const head = await f.commit("Reorganize local files");
    await f.push("cow/change");
    const { number } = await f.open();

    const diff = await f.adapter.pullRequestDiff(REPO, number);
    const rows = new Map(diff.files.map(({ path, ...row }) => [path, row]));
    expect(diff.headSha).toBe(head);
    expect(rows.get(fileToDirectory)).toMatchObject({
      status: "removed",
      additions: 0,
      deletions: 1,
      patch: expect.stringContaining("-Previous flat profile."),
    });
    expect(rows.get(fileToDirectory)?.patch).not.toContain("New nested metadata.");
    expect(rows.get(`${fileToDirectory}/nested/metadata.txt`)?.patch).toContain(
      "+New nested metadata.",
    );
    expect(rows.get(directoryToFile)).toMatchObject({
      status: "added",
      additions: 1,
      deletions: 0,
      patch: expect.stringContaining("+New flat settings."),
    });
    expect(rows.get(directoryToFile)?.patch).not.toContain("Previous nested setting.");
    expect(rows.get(`${directoryToFile}/option.txt`)?.patch).toContain("-Previous nested setting.");
  });

  it.each(["other", "extra"])(
    "keeps each identical-content patch on the complete diff's rename pair for %s",
    async (other) => {
      const f = await fixture();
      await f.checkout("main");
      await f.write("nest", "identical content\n");
      await f.write(other, "identical content\n");
      await f.commit("Create two matching files");
      await f.push("main");
      await f.checkout("cow/change");
      await f.workGit("merge", "--no-edit", "main");
      await f.move("nest", "rename-stash");
      await f.makeDir("nest");
      await f.move("rename-stash", "nest/renamed");
      await f.move(other, "nest/extra");
      await f.commit("Move both files under the new directory");
      await f.push("cow/change");
      const { number } = await f.open();

      const { files } = await f.adapter.pullRequestDiff(REPO, number);
      const renamed = files.filter(({ status }) => status === "renamed");
      expect(renamed.map(({ path }) => path).sort()).toEqual(["nest/extra", "nest/renamed"]);
      expect(renamed.map(({ previousPath }) => previousPath).sort()).toEqual(
        [other, "nest"].sort(),
      );
      // With identical blobs, Git determines the pairs; the preview must match
      // the unfiltered diff's previousPath and not rediscover a different pair.
      for (const { path, previousPath, patch, additions, deletions, patchTruncated } of renamed) {
        expect({ additions, deletions, patchTruncated }).toEqual({
          additions: 0,
          deletions: 0,
          patchTruncated: false,
        });
        const competingPath = path === "nest/extra" ? "nest/renamed" : "nest/extra";
        expect(patch).toContain(`diff --git a/${previousPath} b/${path}\n`);
        expect(patch).toContain(`rename from ${previousPath}\nrename to ${path}\n`);
        expect(patch).not.toContain(competingPath);
      }
    },
  );

  it("reads exact branch heads and returns null for missing branches", async () => {
    const f = await fixture();
    await expect(f.adapter.branchHead(REPO, "main")).resolves.toBe(f.base);
    await expect(f.adapter.branchHead(REPO, "cow/missing")).resolves.toBeNull();
    await expect(f.adapter.branchHead("other/repository", "main")).rejects.toMatchObject({
      error: { code: "not_found" },
    });
  });

  it("deletes the approved head only", async () => {
    const f = await fixture();
    await expect(
      f.adapter.deleteBranch({ repo: REPO, branch: "cow/change", sha: f.base }),
    ).rejects.toMatchObject({ error: { code: "conflict" } });
    await expect(f.adapter.branchHead(REPO, "cow/change")).resolves.toBe(f.head);
    await f.adapter.deleteBranch({ repo: REPO, branch: "cow/change", sha: f.head });
    await expect(f.adapter.branchHead(REPO, "cow/change")).resolves.toBeNull();
  });

  it("certifies a missing head branch before writing any pull request record", async () => {
    const f = await fixture();
    await expect(
      f.adapter.openPullRequest({
        repo: REPO,
        base: "main",
        head: "cow/missing",
        title: "Fixture",
        body: "No head yet",
      }),
    ).rejects.toBeInstanceOf(PullOpenNoEffectError);
    await expect(f.open()).resolves.toMatchObject({ number: 1 });
  });

  it("persists draft proof across local fake host restarts without adopting an ordinary PR", async () => {
    const f = await fixture();
    const input = {
      repo: REPO,
      base: "main",
      head: "cow/change",
      title: "Draft fixture",
      body: "Details",
    };
    await f.adapter.openPullRequest(input);
    await expect(f.reopen().findOpenPullRequest({ ...input, draft: true })).resolves.toBeNull();
    const draft = await f.adapter.openPullRequest({ ...input, draft: true });
    expect(draft).toMatchObject({ number: 2, headSha: f.head, draft: true });
    await expect(f.reopen().findOpenPullRequest({ ...input, draft: true })).resolves.toEqual(draft);
  });

  it("tracks per-repository PR numbers and follows new branch heads", async () => {
    const f = await fixture();
    await expect(f.open()).resolves.toEqual({
      number: 1,
      url: `local://${REPO}/pull/1`,
      headSha: f.head,
    });
    await expect(f.open()).resolves.toMatchObject({ number: 2 });
    await f.write("new.txt", "updated\n");
    const moved = await f.commit("Update");
    await f.push("cow/change");
    await expect(f.adapter.pullRequestHead(REPO, 1)).resolves.toBe(moved);
    await f.adapter.deleteBranch({ repo: REPO, branch: "cow/change", sha: moved });
    await expect(f.adapter.pullRequestHead(REPO, 1)).rejects.toMatchObject({
      error: { code: "not_found" },
    });
    await expect(f.adapter.pullRequestStatus(REPO, 1)).resolves.toMatchObject({
      headSha: f.head,
      mergeable: null,
    });
    await expect(f.reopen().pullRequestStatus(REPO, 1)).resolves.toMatchObject({
      headSha: f.head,
      mergeable: null,
    });
  });

  it("reads the live head and status without writing a shared pull request snapshot", async () => {
    const f = await fixture();
    const { number } = await f.open();
    const snapshot = await f.bareGit("rev-parse", PULLS_REF);
    await f.write("new.txt", "updated\n");
    const moved = await f.commit("Advance the feature");
    await f.push("cow/change");
    const readOnly = f.reopen();
    const writes = vi
      .spyOn(readOnly as unknown as { storePulls(): Promise<boolean> }, "storePulls")
      .mockRejectedValue(new RepoHostError("upstream", "The snapshot cannot be written."));

    await expect(readOnly.pullRequestHead(REPO, number)).resolves.toBe(moved);
    await expect(readOnly.pullRequestStatus(REPO, number)).resolves.toMatchObject({
      state: "open",
      headSha: moved,
      mergeable: true,
    });
    expect(writes).not.toHaveBeenCalled();
    expect(await f.bareGit("rev-parse", PULLS_REF)).toBe(snapshot);
  });

  it("reconciles only from the stored pull snapshot and performs no Git writes", async () => {
    const f = await fixture();
    const { number } = await f.open();
    const readOnly = f.reopen();
    const commands = vi.spyOn(readOnly as unknown as { command(): Promise<unknown> }, "command");
    await expect(readOnly.pullRequestMergeResult(REPO, number)).resolves.toBeNull();
    const { sha } = await f.adapter.mergePullRequest({
      repo: REPO,
      pr: number,
      headSha: f.head,
      method: "squash",
    });
    await expect(readOnly.pullRequestMergeResult(REPO, number)).resolves.toEqual({
      mergeSha: sha,
      mergedHeadSha: f.head,
    });
    const observed = commands.mock.calls as unknown as [string, string[]][];
    expect(observed.map(([, args]) => args[0])).toEqual([
      "rev-parse",
      "cat-file",
      "rev-parse",
      "cat-file",
    ]);
  });

  it("keeps the last readable snapshot when UTF-8 serialization exceeds the write limit", async () => {
    const f = await fixture();
    await f.open();
    const oid = await f.bareGit("rev-parse", PULLS_REF);
    const json = await f.bareGit("cat-file", "blob", oid);
    const previous: Record<string, unknown>[] = JSON.parse(json);
    const body = "한".repeat(48);
    const next = JSON.stringify([...previous, { ...previous[0], body }]);
    const limit = next.length;
    expect(Buffer.byteLength(json)).toBeLessThan(limit);
    expect(Buffer.byteLength(next)).toBeGreaterThan(limit);
    const constrained = f.reopen(undefined, limit);

    await expect(
      constrained.openPullRequest({
        repo: REPO,
        base: "main",
        head: "cow/change",
        title: "Feature",
        body,
      }),
    ).rejects.toMatchObject({ error: { code: "limit", retryable: false } });
    expect(await f.bareGit("rev-parse", PULLS_REF)).toBe(oid);
    expect(await f.bareGit("cat-file", "blob", oid)).toBe(json);
    await expect(constrained.pullRequestStatus(REPO, 1)).resolves.toMatchObject({ state: "open" });
    await expect(f.open()).resolves.toMatchObject({ number: 2 });
  });

  it("does not move the base when finalizing the snapshot would exceed its read limit", async () => {
    const f = await fixture();
    const { number } = await f.open();
    const oid = await f.bareGit("rev-parse", PULLS_REF);
    const bytes = Buffer.byteLength(await f.bareGit("cat-file", "blob", oid));
    const limited = f.reopen(undefined, bytes);
    await expect(limited.pullRequestHead(REPO, number)).resolves.toBe(f.head);
    await expect(
      limited.mergePullRequest({
        repo: REPO,
        pr: number,
        headSha: f.head,
        method: "squash",
      }),
    ).rejects.toMatchObject({ error: { code: "limit" } });
    expect(await f.bareGit("rev-parse", PULLS_REF)).toBe(oid);
    await expect(limited.branchHead(REPO, "main")).resolves.toBe(f.base);
  });

  it.each([
    "record pending",
    "record already finalized",
    "transaction result unavailable",
    "base advanced to a descendant",
    "base advanced to an unrelated revision",
  ] as const)(
    "reconciles an already-landed merge without a second merge commit (%s)",
    async (outcome) => {
      const base = "a".repeat(40);
      const head = "b".repeat(40);
      const landed = "c".repeat(40);
      const before = "d".repeat(40);
      const concurrent = "e".repeat(40);
      const written = "f".repeat(40);
      const advanced = "2".repeat(40);
      const descendant = outcome === "base advanced to a descendant";
      const unrelated = outcome === "base advanced to an unrelated revision";
      const row = {
        base: "main",
        head: "cow/change",
        title: "Feature",
        body: "Details",
        state: "open",
        headSha: head,
      };
      const sibling = { ...row, title: "Another pull request" };
      let baseTip = base;
      let snapshotOid = before;
      let stored = [row];
      let buffered: typeof stored = [];
      let commitCount = 0;
      let transactionCount = 0;
      const adapter = new LocalGitRepoHost({ repos: { [REPO]: "/unused" } });
      type SimulatedCommand = (
        path: string,
        args: string[],
        input?: string,
      ) => Promise<{ code: number; stdout: string }>;
      vi.spyOn(adapter as unknown as { command: SimulatedCommand }, "command").mockImplementation(
        async (_path, args, input) => {
          let stdout: string;
          switch (args[0]) {
            case "rev-parse":
              stdout =
                args[3] === PULLS_REF
                  ? snapshotOid
                  : args[3] === "refs/heads/main^{commit}"
                    ? baseTip
                    : head;
              break;
            case "cat-file":
              expect(args[2]).toBe(snapshotOid);
              stdout = JSON.stringify(stored);
              break;
            case "--version":
              stdout = "git version 2.38.0";
              break;
            case "merge-tree":
              stdout = "1".repeat(40);
              break;
            case "merge-base":
              expect(args).toEqual(["merge-base", "--is-ancestor", landed, advanced]);
              return { code: descendant ? 0 : 1, stdout: "" };
            case "commit-tree":
              commitCount += 1;
              stdout = landed;
              break;
            case "hash-object":
              buffered = JSON.parse(input ?? "");
              stdout = written;
              break;
            case "update-ref":
              transactionCount += 1;
              if (transactionCount === 1) {
                expect(input).toContain(`update refs/heads/main ${landed} ${base}`);
                expect(input).toContain(`verify refs/heads/cow/change ${head}`);
                baseTip = descendant || unrelated ? advanced : landed;
                snapshotOid = concurrent;
                stored =
                  outcome === "record already finalized" ? [...buffered, sibling] : [row, sibling];
                if (outcome === "transaction result unavailable")
                  throw new RepoHostError("upstream", "The transaction result was unavailable.");
                return { code: 1, stdout: "" };
              }
              expect(input).not.toContain("update refs/heads");
              expect(input).toContain(`verify refs/heads/main ${descendant ? advanced : landed}`);
              expect(input).toContain(`update ${PULLS_REF} ${written} ${concurrent}`);
              snapshotOid = written;
              stored = buffered;
              stdout = "";
              break;
            default:
              throw new Error("Unexpected command in local fixture.");
          }
          return { stdout, code: 0 };
        },
      );

      const request = { repo: REPO, pr: 1, headSha: head, method: "squash" } as const;
      if (unrelated) {
        await expect(adapter.mergePullRequest(request)).rejects.toMatchObject({
          error: { code: "conflict", message: "The base branch moved; try again." },
        });
        expect(stored).toEqual([row, sibling]);
      } else {
        await expect(adapter.mergePullRequest(request)).resolves.toEqual({ sha: landed });
        expect(stored).toEqual([{ ...row, state: "merged", mergeSha: landed }, sibling]);
        await expect(adapter.mergePullRequest(request)).rejects.toMatchObject({
          error: { code: "conflict" },
        });
      }
      expect(baseTip).toBe(descendant || unrelated ? advanced : landed);
      expect(commitCount).toBe(1);
      expect(transactionCount).toBe(outcome === "record already finalized" || unrelated ? 1 : 2);
    },
  );

  it("reports a typed no-effect conflict and can merge the same head after the base resolves it", async () => {
    const f = await fixture();
    await f.checkout("main");
    await f.write("initial.txt", "A base-side edit.\n");
    const conflictingBase = await f.commit("Edit base");
    await f.push("main");
    await f.checkout("cow/change");
    await f.write("initial.txt", "A separate feature-side edit.\n");
    const head = await f.commit("Edit feature");
    await f.push("cow/change");

    const { number } = await f.open();
    const snapshot = await f.bareGit("rev-parse", PULLS_REF);
    const merge = { repo: REPO, pr: number, headSha: head, method: "squash" } as const;
    const refused = await f.adapter.mergePullRequest(merge).catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(MergeNoEffectError);
    expect(refused).toMatchObject({ outcome: "no_effect", reason: "merge_refused" });
    expect(await f.bareGit("rev-parse", PULLS_REF)).toBe(snapshot);
    await expect(f.adapter.branchHead(REPO, "main")).resolves.toBe(conflictingBase);
    await expect(f.adapter.pullRequestMergeResult(REPO, number)).resolves.toBeNull();

    await f.checkout("main");
    await f.write("initial.txt", "root\n");
    await f.commit("Resolve base conflict");
    await f.push("main");
    const { sha } = await f.adapter.mergePullRequest(merge);
    await expect(f.adapter.pullRequestMergeResult(REPO, number)).resolves.toEqual({
      mergeSha: sha,
      mergedHeadSha: head,
    });
  });

  it("creates a squash commit with the desired tree and one parent", async () => {
    const f = await fixture();
    const opened = await f.open();
    await expect(f.adapter.pullRequestStatus(REPO, opened.number)).resolves.toMatchObject({
      state: "open",
      mergeable: true,
      checks: [],
      reviews: [],
      reviewComments: [],
    });
    const merge = { repo: REPO, pr: opened.number, headSha: f.head, method: "squash" } as const;
    const { sha } = await f.adapter.mergePullRequest(merge);
    await expect(f.adapter.branchHead(REPO, "main")).resolves.toBe(sha);
    expect(await f.bareGit("rev-parse", `${sha}^{tree}`)).toBe(
      await f.bareGit("rev-parse", `${f.head}^{tree}`),
    );
    expect(await f.bareGit("show", "-s", "--format=%P", sha)).toBe(f.base);
    expect(await f.bareGit("show", "-s", "--format=%s", sha)).toBe("Feature (#1)");
    await expect(f.adapter.pullRequestStatus(REPO, opened.number)).resolves.toMatchObject({
      state: "merged",
      headRef: "cow/change",
      headRepo: REPO,
      baseRef: "main",
      headSha: f.head,
      mergeable: null,
    });
    await expect(f.adapter.mergePullRequest(merge)).rejects.toMatchObject({
      error: { code: "conflict" },
    });
  });

  it("rejects stale approved heads without moving the base", async () => {
    const f = await fixture();
    const opened = await f.open();
    await f.write("new.txt", "updated\n");
    await f.commit("Move head");
    await f.push("cow/change");
    await expect(
      f.adapter.mergePullRequest({
        repo: REPO,
        pr: opened.number,
        headSha: f.head,
        method: "squash",
      }),
    ).rejects.toMatchObject({
      error: { code: "conflict", message: "The pull request head changed; nothing was merged." },
    });
    await expect(f.adapter.branchHead(REPO, "main")).resolves.toBe(f.base);
  });

  it.each(["head", "base"] as const)(
    "keeps the PR open when its %s moves during a merge",
    async (moving) => {
      const f = await fixture();
      const opened = await f.open();
      if (moving === "base") await f.checkout("main");
      await f.write("advance.txt", "another normal commit\n");
      const advance = await f.commit("Advance branch");
      await f.push("cow/pending");
      const branch = moving === "head" ? "cow/change" : "main";
      const adapter = f.reopen(await f.moveRefOnCommit(branch, advance));
      await expect(
        adapter.mergePullRequest({
          repo: REPO,
          pr: opened.number,
          headSha: f.head,
          method: "squash",
        }),
      ).rejects.toMatchObject({
        error: {
          code: "conflict",
          message:
            moving === "head"
              ? "The pull request head changed during the merge attempt; its outcome could not be confirmed."
              : "The base branch moved; try again.",
        },
      });
      await expect(f.adapter.branchHead(REPO, "main")).resolves.toBe(
        moving === "head" ? f.base : advance,
      );
      await expect(f.reopen().pullRequestStatus(REPO, opened.number)).resolves.toMatchObject({
        state: "open",
        headSha: moving === "head" ? advance : f.head,
      });
    },
  );

  it("reloads numbered and merged pull requests from Git without worktree files", async () => {
    const f = await fixture();
    const first = await f.open();
    const second = f.reopen();
    await expect(second.pullRequestStatus(REPO, first.number)).resolves.toMatchObject({
      state: "open",
      headSha: f.head,
    });
    await expect(
      second.openPullRequest({
        repo: REPO,
        base: "main",
        head: "cow/change",
        title: "Second",
        body: "Details",
      }),
    ).resolves.toMatchObject({ number: 2 });
    const { sha } = await second.mergePullRequest({
      repo: REPO,
      pr: first.number,
      headSha: f.head,
      method: "squash",
    });
    await second.deleteBranch({ repo: REPO, branch: "cow/change", sha: f.head });
    const third = f.reopen();
    await expect(third.branchHead(REPO, "main")).resolves.toBe(sha);
    await expect(third.pullRequestStatus(REPO, first.number)).resolves.toMatchObject({
      state: "merged",
      headSha: f.head,
      mergeable: null,
    });
    await expect(third.pullRequestStatus(REPO, 2)).resolves.toMatchObject({
      state: "open",
      headSha: f.head,
      mergeable: null,
    });
    expect(await f.bareGit("for-each-ref", "--format=%(refname)", "refs/cow")).toBe(
      "refs/cow/pull-requests",
    );
    expect(await f.workGit("status", "--porcelain", "--untracked-files=all")).toBe("");
  });

  it("reports conflicting changes without moving the base", async () => {
    const f = await fixture();
    await f.write("initial.txt", "head\n");
    const head = await f.commit("Edit on head");
    await f.push("cow/change");
    await f.checkout("main");
    await f.write("initial.txt", "base\n");
    const base = await f.commit("Edit on base");
    await f.push("main");
    const opened = await f.open();
    await expect(f.adapter.pullRequestStatus(REPO, opened.number)).resolves.toMatchObject({
      mergeable: false,
    });
    await expect(
      f.adapter.mergePullRequest({
        repo: REPO,
        pr: opened.number,
        headSha: head,
        method: "squash",
      }),
    ).rejects.toMatchObject({
      error: { code: "conflict", message: "The pull request has merge conflicts." },
    });
    await expect(f.adapter.branchHead(REPO, "main")).resolves.toBe(base);
  });

  it("supports a merge with two parents, but not rebase", async () => {
    const f = await fixture();
    const opened = await f.open();
    const request = { repo: REPO, pr: opened.number, headSha: f.head };
    await expect(
      f.adapter.mergePullRequest({ ...request, method: "rebase" }),
    ).rejects.toMatchObject({
      error: { code: "upstream", message: "The local host does not support rebase merges." },
    });
    const { sha } = await f.adapter.mergePullRequest({ ...request, method: "merge" });
    expect(await f.bareGit("show", "-s", "--format=%P", sha)).toBe(`${f.base} ${f.head}`);
  });

  it("compares diverged branches and returns oldest-first commits and renamed paths", async () => {
    const f = await fixture();
    await f.move("rename-old.txt", "rename-new.txt");
    const head = await f.commit("Rename\n\nA body line.");
    await f.push("cow/change");
    await f.checkout("main");
    await f.write("main-only.txt", "main only\n");
    const base = await f.commit("Advance base");
    await f.push("main");
    await expect(f.adapter.compareBranches(REPO, "main", "cow/change")).resolves.toEqual({
      baseSha: base,
      headSha: head,
      mergeBaseSha: f.base,
      aheadBy: 2,
      behindBy: 1,
      commits: [
        { sha: f.head, message: "Develop\n" },
        { sha: head, message: "Rename\n\nA body line.\n" },
      ],
      commitsTruncated: false,
      files: [
        { path: "rename-new.txt", previousPath: "rename-old.txt", status: "renamed" },
        { path: "second.txt", status: "added" },
      ],
      filesTruncated: false,
    });
  });

  it("reads changes and rename counts from the merge base without moving branches", async () => {
    const f = await fixture();
    await f.write("initial.txt", "updated\nwith a new line\n");
    await f.move("rename-old.txt", "rename-new.txt");
    await f.write("media.bin", "begin\0end");
    const head = await f.commit("Change files");
    await f.push("cow/change");
    await f.checkout("main");
    await f.write("base-only.txt", "only on main\n");
    const base = await f.commit("Advance main");
    await f.push("main");
    const opened = await f.open();
    const result = await f.adapter.pullRequestDiff(REPO, opened.number);
    expect(result).toMatchObject({ baseSha: base, headSha: head, truncated: false });
    expect(result.files).toHaveLength(4);
    expect(result.files).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          path: "initial.txt",
          status: "modified",
          additions: 2,
          deletions: 1,
          patch: expect.stringContaining("+updated"),
        }),
        expect.objectContaining({
          path: "rename-new.txt",
          previousPath: "rename-old.txt",
          status: "renamed",
          additions: 0,
          deletions: 0,
          patch: expect.stringContaining("rename from rename-old.txt"),
        }),
        expect.objectContaining({
          path: "media.bin",
          status: "added",
          additions: 0,
          deletions: 0,
          patch: null,
          patchTruncated: false,
        }),
        expect.objectContaining({
          path: "second.txt",
          status: "added",
          additions: 1,
          deletions: 0,
        }),
      ]),
    );
    await expect(f.adapter.branchHead(REPO, "main")).resolves.toBe(base);
    await expect(f.adapter.branchHead(REPO, "cow/change")).resolves.toBe(head);
  });

  it("keeps complete local line counts even when a large patch is shortened", async () => {
    const f = await fixture();
    const lines = 8_000;
    await f.write("large.txt", "More data on each line explains this change.\n".repeat(lines));
    await f.commit("Add long notes");
    await f.push("cow/change");
    const opened = await f.open();
    const result = await f.adapter.pullRequestDiff(REPO, opened.number);
    const large = result.files.find((file) => file.path === "large.txt");
    expect(result.truncated).toBe(true);
    expect(large).toMatchObject({
      additions: lines,
      deletions: 0,
      patch: expect.stringContaining("diff --git"),
      patchTruncated: true,
    });
    expect(Buffer.byteLength(large?.patch ?? "")).toBeLessThanOrEqual(16 * 1024);
  });

  it("reads, merges, and deletes refs in repositories using SHA-256", async () => {
    const f = await fixture("sha256");
    await expect(f.adapter.branchHead(REPO, "cow/change")).resolves.toBe(f.head);
    expect(f.head).toHaveLength(64);
    const opened = await f.open();
    const { sha } = await f.adapter.mergePullRequest({
      repo: REPO,
      pr: opened.number,
      method: "squash",
      headSha: f.head,
    });
    expect(sha).toHaveLength(64);
    await f.adapter.deleteBranch({ repo: REPO, branch: "cow/change", sha: f.head });
    await expect(f.adapter.branchHead(REPO, "cow/change")).resolves.toBeNull();
  });
});
