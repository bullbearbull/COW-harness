import { constants } from "node:fs";
import {
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { gitCommit, gitDiff, gitLog, gitStatus, Workspaces } from "../src/index.js";
import { git, makeFixture, temp } from "./fixture.js";

vi.mock("node:fs/promises", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return { ...fs, open: vi.fn(fs.open), rename: vi.fn(fs.rename), rm: vi.fn(fs.rm) };
});

const sessionId = "ses_WorkspacesFixture";

function generationState(repo: string, issueId: string): string {
  return path.resolve(path.dirname(repo), "../..", ".runner-generations", `${issueId}.json`);
}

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
  const marker = generationState(repo, issueId);
  expect(JSON.parse(await readFile(marker, "utf8"))).toEqual({
    generation: prepared.generation,
    sessionId,
    prepareComplete: true,
    issueIdentity: expect.any(String),
    worktreeIdentity: expect.any(String),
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
  await expect(ws.remove(issueId, reused.generation)).resolves.toBe("checked");
});

it("recovers a legacy token without attributing it to any session", async () => {
  const { ws, issueId, branch, repo, first } = await makeFixture();
  const prepared = await ws.prepareBranch({ issueId, sessionId, branch, start: first });
  const marker = path.join(path.dirname(repo), ".workspace-generation");
  await rm(generationState(repo, issueId));
  await writeFile(marker, `${prepared.generation}\n`);
  expect(await ws.statusWithGeneration(issueId)).toEqual({
    branch,
    head: first,
    clean: true,
    changed: [],
    generation: prepared.generation,
    prepareComplete: false,
  });
  await expect(ws.remove(issueId, prepared.generation)).resolves.toBe("checked");
});

it("does not move a worktree until it can record the replacement generation", async () => {
  const { ws, issueId, branch, repo, first, second } = await makeFixture();
  await ws.prepareBranch({ issueId, sessionId, branch, start: first });
  const marker = generationState(repo, issueId);
  await rm(marker);
  await mkdir(marker);
  await expect(
    ws.prepareBranch({ issueId, sessionId, branch, start: second }),
  ).rejects.toMatchObject({
    error: { code: "upstream", message: "The workspace generation could not be saved." },
  });
  await expect(ws.status(issueId)).resolves.toMatchObject({ head: first });
});

it("records an unsuccessful prepare as incomplete without reauthorizing stale removal", async () => {
  const { ws, issueId, branch, first, second, repo } = await makeFixture();
  let pendingGeneration: string | undefined;
  const original = await ws.prepareBranch({ issueId, sessionId, branch, start: first });
  const run = ws.runWorktreeGit.bind(ws);
  const blockedGit = vi.spyOn(ws, "runWorktreeGit").mockImplementation((id, args, options) => {
    if (args[0] === "reset") throw new Error("Fixture Git preparation interrupted.");
    return run(id, args, options);
  });
  const preparingSession = "ses_AnotherPreparation";
  try {
    await expect(
      ws.prepareBranch({ issueId, sessionId: preparingSession, branch, start: second }),
    ).rejects.toThrow("Fixture Git preparation interrupted.");
    const current = await ws.statusWithGeneration(issueId);
    expect(current).toMatchObject({
      head: first,
      sessionId: preparingSession,
      prepareComplete: false,
      generation: expect.any(String),
    });
    expect(current.generation).not.toBe(original.generation);
    if (current.generation === undefined) throw new Error("Missing pending generation.");
    pendingGeneration = current.generation;
    await expect(ws.remove(issueId, current.generation)).rejects.toMatchObject({
      error: { code: "conflict", message: "Only the pending preparation's session can remove it." },
    });
    await expect(ws.remove(issueId, current.generation, sessionId)).rejects.toMatchObject({
      error: { code: "conflict", message: expect.stringMatching(/pending preparation/) },
    });
    await expect(ws.remove(issueId, original.generation, preparingSession)).rejects.toMatchObject({
      error: { code: "conflict", message: expect.stringMatching(/generation has changed/) },
    });
  } finally {
    blockedGit.mockRestore();
  }
  const retry = { issueId, sessionId: preparingSession, branch, start: second };
  await expect(ws.prepareBranch(retry)).rejects.toMatchObject({
    error: { code: "conflict", message: expect.stringContaining("reconciled") },
  });
  if (pendingGeneration === undefined) throw new Error("Missing pending generation.");
  expect(await ws.remove(issueId, pendingGeneration, preparingSession)).toBe("checked");
  const recreated = await ws.ensureRepo(issueId, "sha1");
  git(
    path.resolve(repo, "../../..", "origin"),
    "push",
    "--quiet",
    recreated,
    "HEAD:refs/heads/main",
  );
  const finished = await ws.prepareBranch(retry);
  await expect(ws.statusWithGeneration(issueId)).resolves.toMatchObject({
    generation: finished.generation,
    sessionId: preparingSession,
    prepareComplete: true,
    head: second,
  });
});

it("uses already verified external state without saving it again", async () => {
  const { ws, issueId, branch, first, repo } = await makeFixture();
  const { generation } = await ws.prepareBranch({ issueId, sessionId, branch, start: first });
  const renameState = vi
    .mocked(rename)
    .mockRejectedValueOnce(Object.assign(new Error("Fixture device is full."), { code: "ENOSPC" }));
  renameState.mockClear();
  try {
    await expect(ws.remove(issueId, generation)).resolves.toBe("checked");
    expect(renameState).not.toHaveBeenCalled();
    await expect(stat(generationState(repo, issueId))).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    renameState.mockReset();
  }
});

it("never accepts an identity-less external record on an existing directory", async () => {
  const { ws, issueId, branch, first, repo } = await makeFixture();
  const { generation } = await ws.prepareBranch({ issueId, sessionId, branch, start: first });
  await writeFile(
    generationState(repo, issueId),
    `${JSON.stringify({ generation, sessionId, prepareComplete: true })}\n`,
  );
  await expect(ws.remove(issueId, generation)).rejects.toMatchObject({
    error: { code: "conflict", message: expect.stringMatching(/generation has changed/) },
  });
  expect(await ws.statusWithGeneration(issueId)).not.toHaveProperty("generation");
  await expect(stat(ws.worktreePath(issueId))).resolves.toBeDefined();
});

it("retains guarded deletion evidence across partial deletion and a runner restart", async () => {
  const fs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  const { ws, issueId, branch, first, repo } = await makeFixture();
  const prepared = await ws.prepareBranch({ issueId, sessionId, branch, start: first });
  const issue = path.dirname(repo);
  const state = generationState(repo, issueId);
  const legacy = path.join(issue, ".workspace-generation");
  await rm(state);
  await writeFile(legacy, `${prepared.generation}\n`);
  const actual = vi.mocked(rm).mockImplementation(async (target, options) => {
    if (target === issue && options?.recursive) {
      await fs.rm(legacy);
      throw Object.assign(new Error("Fixture deletion interrupted."), { code: "EIO" });
    }
    return fs.rm(target, options);
  });
  try {
    await expect(ws.remove(issueId, prepared.generation)).rejects.toThrow(
      "Fixture deletion interrupted.",
    );
    await expect(stat(issue)).resolves.toBeDefined();
    await expect(stat(legacy)).rejects.toMatchObject({ code: "ENOENT" });
    expect(JSON.parse(await readFile(state, "utf8"))).toMatchObject({
      generation: prepared.generation,
    });
  } finally {
    actual.mockReset();
  }
  const restarted = new Workspaces({ root: path.resolve(issue, "../..") });
  await expect(restarted.workspaceForRemoval(issueId, prepared.generation)).resolves.toBe(
    prepared.path,
  );
  await expect(restarted.remove(issueId, prepared.generation)).resolves.toBe("checked");
  await expect(stat(issue)).rejects.toMatchObject({ code: "ENOENT" });
  await expect(stat(state)).rejects.toMatchObject({ code: "ENOENT" });
});

it("rejects linked issue directories before opening a legacy generation marker", async () => {
  const { root } = await temp();
  const ws = new Workspaces({ root });
  const issueId = "iss_LinkedIssue";
  const issues = path.join(root, "issues");
  await mkdir(issues, { recursive: true });
  // This inert fixture exercises the guard, not reading an outside file.
  const fixture = path.join(root, "fixture-directory");
  await mkdir(fixture);
  await symlink(fixture, path.join(issues, issueId), "dir");
  vi.mocked(open).mockClear();
  await expect(ws.ensureRepo(issueId, "sha1")).rejects.toMatchObject({
    error: { code: "conflict", message: "The workspace generation could not be verified." },
  });
  expect(
    vi.mocked(open).mock.calls.some(([target]) => String(target).endsWith(".workspace-generation")),
  ).toBe(false);
});

it.runIf(process.platform !== "win32")(
  "syncs both generation files before publication and waits for directory syncs",
  async () => {
    const { ws, issueId, branch, first, repo } = await makeFixture();
    const root = path.dirname(path.dirname(path.dirname(repo)));
    const real = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    const stateDir = path.join(root, ".runner-generations");
    const state = path.join(stateDir, `${issueId}.json`);
    const events: string[] = [];
    vi.mocked(open).mockImplementation(async (name, flag, mode) => {
      const fd = await real.open(name, flag, mode);
      const sync = fd.sync.bind(fd);
      if (String(name).startsWith(`${state}.`) && flag === "wx")
        fd.sync = async () => {
          await sync();
          events.push("file");
        };
      if (
        typeof flag === "number" &&
        flag & constants.O_DIRECTORY &&
        (name === stateDir || name === root)
      )
        fd.sync = async () => {
          await sync();
          events.push(name === root ? "root" : "directory");
        };
      return fd;
    });
    vi.mocked(rename).mockImplementation(async (from, to) => {
      await real.rename(from, to);
      if (to === state) events.push("rename");
    });
    try {
      await ws.prepareBranch({ issueId, sessionId, branch, start: first });
      expect(events).toEqual([
        "file",
        "rename",
        "directory",
        "root",
        "file",
        "rename",
        "directory",
        "root",
      ]);
    } finally {
      vi.mocked(open).mockImplementation(real.open);
      vi.mocked(rename).mockImplementation(real.rename);
    }
  },
);

it("does not follow a linked generation state directory", async () => {
  const { ws, issueId, branch, first, repo } = await makeFixture();
  const stateDirectory = path.dirname(generationState(repo, issueId));
  const unrelated = path.join(path.dirname(stateDirectory), "unrelated");
  await mkdir(unrelated);
  await symlink(unrelated, stateDirectory, "dir");
  await expect(
    ws.prepareBranch({ issueId, sessionId, branch, start: first }),
  ).rejects.toMatchObject({
    error: { code: "upstream", message: "The workspace generation could not be saved." },
  });
  expect(await readdir(unrelated)).toEqual([]);
  await expect(ws.status(issueId)).rejects.toMatchObject({ error: { code: "not_found" } });
});

it("cleans only a new empty issue directory when its first preparation marker fails", async () => {
  const { root } = await temp();
  const ws = new Workspaces({ root });
  const fresh = "iss_NewMarker";
  const existing = "iss_ExistingMarker";
  const existingRoot = path.dirname(ws.worktreePath(existing));
  await mkdir(existingRoot, { recursive: true });
  const fixture = path.join(existingRoot, "known-content");
  await writeFile(fixture, "Keep existing content.");
  const renameState = vi.mocked(rename).mockRejectedValue(new Error("Fixture marker failed"));
  try {
    for (const id of [fresh, existing])
      await expect(ws.beginBundlePreparation(id, sessionId)).rejects.toMatchObject({
        error: { code: "upstream", message: "The workspace generation could not be saved." },
      });
  } finally {
    renameState.mockRestore();
  }
  await expect(stat(path.dirname(ws.worktreePath(fresh)))).rejects.toMatchObject({
    code: "ENOENT",
  });
  await expect(readFile(fixture, "utf8")).resolves.toBe("Keep existing content.");
});

it("reports an exact interrupted owner even when its issue directory is gone", async () => {
  const { root } = await temp();
  const ws = new Workspaces({ root });
  const issueId = "iss_ExactOrphan";
  const other = "ses_Foreign";
  const generation = await ws.beginBundlePreparation(issueId, sessionId);
  const marker = generationState(ws.repoPath(issueId), issueId);
  const original = await readFile(marker, "utf8");
  await rm(path.dirname(ws.worktreePath(issueId)), { recursive: true });
  const restarted = new Workspaces({ root });
  await expect(restarted.inspectInterruptedPreparation(issueId, sessionId)).resolves.toEqual({
    state: "pending",
    generation,
  });
  await expect(restarted.inspectInterruptedPreparation(issueId, other)).resolves.toEqual({
    state: "absent",
  });
  await expect(restarted.sealPreparation(issueId, other, generation)).rejects.toMatchObject({
    error: { code: "conflict" },
  });
  await expect(restarted.beginBundlePreparation(issueId, other)).rejects.toMatchObject({
    error: { code: "conflict" },
  });
  expect(await readFile(marker, "utf8")).toBe(original);
  const scope = { issueId, sessionId, generation };
  await expect(restarted.sealPreparation(issueId, sessionId, generation)).resolves.toBeUndefined();
  expect(await restarted.isPreparationSealed(issueId, sessionId)).toBe(true);
  expect(await restarted.isPreparationSealed(issueId, sessionId, generation)).toBe(true);
  expect(await restarted.isUnstartedPreparationSealed(issueId, sessionId)).toBe(false);
  expect(await restarted.isPreparationSealed(issueId, other)).toBe(false);
  await expect(restarted.recoverRemovedPreparation(scope)).resolves.toBe(true);
  await expect(restarted.sealPreparation(issueId, sessionId, generation)).resolves.toBeUndefined();
  await expect(restarted.sealPreparation(issueId, sessionId)).rejects.toMatchObject({
    error: { code: "conflict" },
  });
  await expect(restarted.beginBundlePreparation(issueId, sessionId)).rejects.toMatchObject({
    error: { code: "conflict" },
  });
  await expect(restarted.beginBundlePreparation(issueId, other)).resolves.not.toBe(generation);
});

it("persists a scoped unstarted seal without creating a worktree", async () => {
  const { root } = await temp();
  const issueId = "iss_EmptySeal";
  const ws = new Workspaces({ root });
  await Promise.all([
    ws.sealPreparation(issueId, sessionId),
    ws.sealPreparation(issueId, sessionId),
  ]);
  const reopened = new Workspaces({ root });
  expect(await reopened.isUnstartedPreparationSealed(issueId, sessionId)).toBe(true);
  expect(await reopened.isPreparationSealed(issueId, sessionId)).toBe(true);
  expect(
    await reopened.isPreparationSealed(issueId, sessionId, "87654321-4321-4321-8765-876543218765"),
  ).toBe(false);
  await expect(reopened.inspectInterruptedPreparation(issueId, sessionId)).resolves.toEqual({
    state: "absent",
  });
  await expect(stat(path.dirname(ws.worktreePath(issueId)))).rejects.toMatchObject({
    code: "ENOENT",
  });
  await expect(reopened.beginBundlePreparation(issueId, sessionId)).rejects.toMatchObject({
    error: { code: "conflict" },
  });
});

it("keeps a fully prepared generation out of the interrupted cancellation path", async () => {
  const { ws, issueId, branch, first } = await makeFixture();
  const { generation } = await ws.prepareBranch({ issueId, sessionId, branch, start: first });
  await expect(ws.inspectInterruptedPreparation(issueId, sessionId)).resolves.toEqual({
    state: "complete",
  });
  await expect(ws.sealPreparation(issueId, sessionId, generation)).rejects.toMatchObject({
    error: { code: "conflict" },
  });
  expect(await ws.isPreparationSealed(issueId, sessionId)).toBe(false);
  expect(await ws.statusWithGeneration(issueId)).toMatchObject({
    generation,
    prepareComplete: true,
  });
});

it("initial status reports ignored and conflicted paths while strict index attestation still rejects", async () => {
  const { ws, issueId, branch, first, second } = await makeFixture();
  const { path: work } = await ws.prepareBranch({ issueId, sessionId, branch, start: first });
  git(work, "config", "user.name", "Synthetic Fixture");
  git(work, "config", "user.email", "fixture@example.invalid");
  await writeFile(path.join(work, "tracked.txt"), "Conflicting local branch.\n");
  git(work, "add", "tracked.txt");
  git(work, "commit", "-qm", "Synthetic divergent commit");
  expect(() => git(work, "merge", second)).toThrow();
  await mkdir(path.join(work, "ignored"));
  await writeFile(path.join(work, "ignored", "fixture.txt"), "Ignored fixture.");
  await expect(ws.statusWithGeneration(issueId, true, false)).resolves.toMatchObject({
    clean: false,
    changed: expect.arrayContaining([
      expect.objectContaining({ path: "tracked.txt", kind: "conflicted" }),
      expect.objectContaining({ path: "ignored/fixture.txt", kind: "untracked" }),
    ]),
  });
  await expect(ws.statusWithGeneration(issueId, true)).rejects.toMatchObject({
    error: { code: "conflict" },
  });
  await expect(ws.status(issueId, true)).rejects.toMatchObject({ error: { code: "conflict" } });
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
