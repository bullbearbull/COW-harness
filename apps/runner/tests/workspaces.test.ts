import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { gitCommit, gitDiff, gitLog, gitStatus, Workspaces } from "../src/index.js";
import { git, makeFixture } from "./fixture.js";

const sessionId = "ses_WorkspacesFixture";

it("creates an isolated bare repository and prevents format or identifier mismatches", async () => {
  const { ws, issueId, repo } = await makeFixture();
  expect(await ws.ensureRepo(issueId, "sha1")).toBe(repo);
  await expect(ws.ensureRepo(issueId, "sha256")).rejects.toMatchObject({
    error: { code: "conflict" },
  });
  await expect(ws.ensureRepo("../escape", "sha1")).rejects.toMatchObject({
    error: { code: "invalid_input" },
  });
  expect(git(repo, "rev-parse", "--is-bare-repository")).toBe("true");
});

it("checks out a branch, reuses it and moves clean worktrees to planned commits", async () => {
  const { ws, issueId, branch, first, second } = await makeFixture();
  const start = await ws.prepareBranch({ issueId, sessionId, branch, start: first });
  expect(start).toEqual({
    path: ws.worktreePath(issueId),
    head: first,
    created: true,
    generation: expect.any(String),
  });
  expect(await ws.prepareBranch({ issueId, sessionId, branch, start: first })).toMatchObject({
    head: first,
    created: false,
  });
  expect(await ws.prepareBranch({ issueId, sessionId, branch, start: second })).toMatchObject({
    head: second,
    created: false,
  });
  expect(await gitStatus(ws, issueId)).toEqual({ branch, head: second, clean: true, changed: [] });
  await expect(
    ws.prepareBranch({ issueId, sessionId, branch: "cow/other", start: first }),
  ).rejects.toMatchObject({
    error: { code: "conflict", message: "The worktree is on another branch." },
  });
  await writeFile(path.join(start.path, "extra file"), "pending");
  await expect(
    ws.prepareBranch({ issueId, sessionId, branch, start: first }),
  ).rejects.toMatchObject({
    error: { code: "conflict", message: "The worktree has uncommitted changes." },
  });
  await expect(
    ws.prepareBranch({ issueId, sessionId, branch, start: "f".repeat(40) }),
  ).rejects.toMatchObject({
    error: { code: "not_found", message: "The start commit is not in the workspace repository." },
  });
});

it("stores a new generation on every successful prepare outside its worktree", async () => {
  const { ws, issueId, branch, repo, first } = await makeFixture();
  const prepared = await ws.prepareBranch({ issueId, sessionId, branch, start: first });
  const marker = path.join(path.dirname(repo), ".workspace-generation");
  expect(JSON.parse(await readFile(marker, "utf8"))).toEqual({
    generation: prepared.generation,
    sessionId,
  });
  expect(git(prepared.path, "status", "--porcelain")).toBe("");
  const restarted = new Workspaces({ root: path.resolve(path.dirname(repo), "../..") });
  await expect(restarted.workspaceForRemoval(issueId, prepared.generation)).resolves.toBe(
    prepared.path,
  );
  const reused = await restarted.prepareBranch({ issueId, sessionId, branch, start: first });
  expect(reused.created).toBe(false);
  expect(reused.generation).not.toBe(prepared.generation);
  await expect(ws.remove(issueId, prepared.generation)).rejects.toMatchObject({
    error: { code: "conflict" },
  });
  await expect(ws.status(issueId)).resolves.toMatchObject({ head: first });
  await expect(ws.remove(issueId, reused.generation)).resolves.toBeUndefined();
});

it("recovers a legacy token without attributing it to any session", async () => {
  const { ws, issueId, branch, repo, first } = await makeFixture();
  const prepared = await ws.prepareBranch({ issueId, sessionId, branch, start: first });
  const marker = path.join(path.dirname(repo), ".workspace-generation");
  await writeFile(marker, `${prepared.generation}\n`);
  expect(await ws.statusWithGeneration(issueId)).toEqual({
    branch,
    head: first,
    clean: true,
    changed: [],
    generation: prepared.generation,
  });
  await expect(ws.remove(issueId, prepared.generation)).resolves.toBeUndefined();
});

it("does not move a worktree until it can record the replacement generation", async () => {
  const { ws, issueId, branch, repo, first, second } = await makeFixture();
  await ws.prepareBranch({ issueId, sessionId, branch, start: first });
  const marker = path.join(path.dirname(repo), ".workspace-generation");
  await rm(marker);
  await mkdir(marker);
  await expect(
    ws.prepareBranch({ issueId, sessionId, branch, start: second }),
  ).rejects.toMatchObject({
    error: { code: "upstream", message: "The workspace generation could not be saved." },
  });
  await expect(ws.status(issueId)).resolves.toMatchObject({ head: first });
});

it("supports existing branch references even when no worktree exists yet", async () => {
  const { ws, issueId, branch, repo, first, second } = await makeFixture();
  git(repo, "branch", branch, first);
  expect(await ws.prepareBranch({ issueId, sessionId, branch, start: second })).toMatchObject({
    head: second,
    created: true,
  });
  expect((await ws.status(issueId)).branch).toBe(branch);
});

it("rejects invalid branch names", async () => {
  const { ws, issueId, first } = await makeFixture();
  for (const branch of [
    "",
    "-name",
    "cow//name",
    "cow/.hidden",
    "cow/a.lock",
    "cow/a@{b",
    "cow/a..b",
  ]) {
    await expect(
      ws.prepareBranch({ issueId, sessionId, branch, start: first }),
    ).rejects.toMatchObject({
      error: { code: "invalid_input" },
    });
  }
});

it("commits only targeted paths and verifies ordered history", async () => {
  const { ws, issueId, branch, first } = await makeFixture();
  const { path: work } = await ws.prepareBranch({ issueId, sessionId, branch, start: first });
  await writeFile(path.join(work, "tracked.txt"), "Changed fixture\n");
  await writeFile(path.join(work, "other.txt"), "Other change\n");
  git(work, "add", "other.txt");
  expect((await gitDiff(ws, issueId, { paths: ["tracked.txt"] })).diff).toContain(
    "+Changed fixture",
  );
  const observedGit = vi.spyOn(ws, "runWorktreeGit");
  const changed = await gitCommit(ws, issueId, {
    message: "Change fixture",
    paths: ["tracked.txt"],
  });
  expect(changed.filesChanged).toEqual(["tracked.txt"]);
  const show = observedGit.mock.calls.find(([, args]) => args[0] === "show");
  expect(show?.[1].at(-1)).toBe(changed.sha);
  observedGit.mockRestore();
  expect((await gitStatus(ws, issueId)).changed).toEqual([{ path: "other.txt", kind: "added" }]);
  expect(await ws.commitsSince(issueId, first)).toEqual([
    { sha: changed.sha, subject: "Change fixture" },
  ]);
  expect((await gitLog(ws, issueId, { max: 1 }))[0]?.sha).toBe(changed.sha);
  await expect(
    gitCommit(ws, issueId, { message: "No eligible changes", paths: ["tracked.txt"] }),
  ).rejects.toMatchObject({
    error: { code: "conflict", message: "There is nothing to commit." },
  });
});

it("discards changes, preserves ignored files, resets to a commit and removes the issue directory", async () => {
  const { ws, issueId, branch, first, second } = await makeFixture();
  const { path: work } = await ws.prepareBranch({ issueId, sessionId, branch, start: second });
  await writeFile(path.join(work, "tracked.txt"), "change");
  await writeFile(path.join(work, "new.txt"), "untracked");
  await mkdir(path.join(work, "ignored"));
  await writeFile(path.join(work, "ignored/cache"), "preserve");
  expect((await ws.discardChanges(issueId)).sort()).toEqual(["new.txt", "tracked.txt"]);
  expect((await stat(path.join(work, "ignored/cache"))).isFile()).toBe(true);
  expect((await ws.status(issueId)).clean).toBe(true);
  await ws.resetBranch(issueId, first);
  expect((await ws.status(issueId)).head).toBe(first);
  await expect(ws.resetBranch(issueId, "f".repeat(40))).rejects.toMatchObject({
    error: { code: "not_found" },
  });
  await ws.remove(issueId);
  await expect(stat(work)).rejects.toMatchObject({ code: "ENOENT" });
  await expect(stat(ws.repoPath(issueId))).rejects.toMatchObject({ code: "ENOENT" });
});

it("runs the Git lifecycle with a SHA-256 repository", async () => {
  const { ws, issueId, branch, first, second } = await makeFixture("sha256");
  const { path: work } = await ws.prepareBranch({ issueId, sessionId, branch, start: second });
  await writeFile(path.join(work, "large"), "x".repeat(300 * 1024));
  git(work, "add", "large");
  expect((await gitDiff(ws, issueId, { staged: true })).truncated).toBe(true);
  const result = await gitCommit(ws, issueId, { message: "Record large fixture" });
  expect(result.sha).toHaveLength(64);
  expect(result.filesChanged).toEqual(["large"]);
  expect((await ws.commitsSince(issueId, first)).map((entry) => entry.sha)).toEqual([
    second,
    result.sha,
  ]);
  await ws.remove(issueId);
  await expect(stat(work)).rejects.toMatchObject({ code: "ENOENT" });
});
