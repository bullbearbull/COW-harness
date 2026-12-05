import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach } from "vitest";
import { Workspaces } from "../src/index.js";

const tempRoots = new Set<string>();
afterEach(async () => {
  await Promise.all([...tempRoots].map((root) => rm(root, { recursive: true, force: true })));
  tempRoots.clear();
});

export async function temp({ freshRoot = false } = {}) {
  const parent = await mkdtemp(path.join(tmpdir(), "cow-runner-test-"));
  tempRoots.add(parent);
  const root = freshRoot ? path.join(parent, "runner") : parent;
  const work = path.join(root, "work");
  const home = path.join(root, "home");
  if (!freshRoot) await Promise.all([mkdir(work), mkdir(home)]);
  return { root, work, home };
}

export function git(cwd: string, ...argv: string[]) {
  return execFileSync("git", argv, {
    cwd,
    encoding: "utf8",
    env: {
      PATH: process.env.PATH ?? "",
      LANG: "C",
      HOME: cwd,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_TERMINAL_PROMPT: "0",
    },
  }).trim();
}

export async function makeFixture(format: "sha1" | "sha256" = "sha1") {
  const { root } = await temp();
  const origin = path.join(root, "origin");
  await mkdir(origin);
  const ws = new Workspaces({ root });
  const issueId = "iss_example";
  const branch = "cow/example";
  const repo = await ws.ensureRepo(issueId, format);

  git(origin, "init", "--quiet", "--initial-branch=main", `--object-format=${format}`);
  git(origin, "config", "user.name", "Fixture Worker");
  git(origin, "config", "user.email", "fixture@example.invalid");
  await writeFile(path.join(origin, "tracked.txt"), "First revision\n");
  await writeFile(path.join(origin, ".gitignore"), "ignored/\n");
  git(origin, "add", ".");
  git(origin, "commit", "-m", "Initial fixture");
  const first = git(origin, "rev-parse", "HEAD");
  await writeFile(path.join(origin, "tracked.txt"), "Second revision\n");
  git(origin, "commit", "-am", "Second revision");
  const second = git(origin, "rev-parse", "HEAD");
  git(origin, "push", "--quiet", repo, "HEAD:refs/heads/main");
  return { ws, issueId, branch, repo, first, second };
}
