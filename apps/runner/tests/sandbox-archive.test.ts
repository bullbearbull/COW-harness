import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  link,
  mkdir,
  mkdtemp,
  open,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  symlink,
  truncate,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { createSandboxArchive } from "../src/sandbox-archive.js";
import { git, makeFixture } from "./fixture.js";

vi.mock("node:fs/promises", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return { ...fs, open: vi.fn(fs.open) };
});
const dirs: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});
async function fixture() {
  const { ws, issueId, branch, first } = await makeFixture();
  const { path: work } = await ws.prepareBranch({
    issueId,
    sessionId: "ses_archive",
    branch,
    start: first,
  });
  const dir = await mkdtemp(path.join(os.tmpdir(), "archive-test-"));
  dirs.push(dir);
  return {
    work,
    dir,
    archive: (name = "data.tar", limits = {}) =>
      createSandboxArchive(ws, issueId, path.join(dir, name), limits),
  };
}
it("creates deterministic tar with long UTF-8 paths, modes, links, and ignored exclusions", async () => {
  const { work, dir, archive } = await fixture();
  const p = "한글".repeat(40);
  await mkdir(path.join(work, p));
  await writeFile(path.join(work, p, "example file"), "hello", { mode: 0o755 });
  const long = path.posix.join(p, "d".repeat(90), "empty");
  await mkdir(path.join(work, p, "d".repeat(90)));
  await writeFile(path.join(work, long), "");
  await symlink(long, path.join(work, "long-link"));
  await writeFile(path.join(work, ".gitignore"), "dist/\n");
  await mkdir(path.join(work, "dist"));
  await writeFile(path.join(work, "dist", "ignored"), "ignored");
  await link(path.join(work, p, "example file"), path.join(work, "hard"));
  await symlink("hard", path.join(work, "soft"));
  const entries = await archive();
  await archive("again.tar");
  expect(await readFile(path.join(dir, "data.tar"))).toEqual(
    await readFile(path.join(dir, "again.tar")),
  );
  expect(entries.find((x) => x.path === "hard")).toMatchObject({
    kind: "file",
    sha256: createHash("sha256").update("hello").digest("hex"),
  });
  expect(entries.some((x) => x.path.startsWith("dist"))).toBe(false);
  const out = path.join(dir, "extract");
  await mkdir(out);
  execFileSync("tar", ["-xf", path.join(dir, "data.tar"), "-C", out]);
  expect(await readFile(path.join(out, p, "example file"), "utf8")).toBe("hello");
  expect((await stat(path.join(out, p, "example file"))).mode & 0o777).toBe(0o755);
  expect((await stat(path.join(out, long))).size).toBe(0);
  expect((await stat(path.join(out, "long-link"))).size).toBe(0);
  expect(entries.find((x) => x.path === "long-link")?.target).toBe(long);
});
it.each(["../escape", "/absolute", "a/../.git/config"])(
  "rejects unsafe symlink %s and removes tar",
  async (target) => {
    const { work, dir, archive } = await fixture();
    await symlink(target, path.join(work, "bad"));
    await expect(archive()).rejects.toMatchObject({ name: "RunnerError" });
    expect(await readdir(dir)).toEqual([]);
  },
);
it("rejects deleted gitlinks and nested repositories", async () => {
  const { work, archive } = await fixture();
  const head = git(work, "rev-parse", "HEAD");
  git(work, "update-index", "--add", "--cacheinfo", `160000,${head},sub`);
  await expect(archive()).rejects.toMatchObject({ name: "RunnerError" });
  git(work, "update-index", "--force-remove", "sub");
  await mkdir(path.join(work, "nested"));
  git(path.join(work, "nested"), "init");
  await writeFile(path.join(work, "nested", "a"), "data");
  await expect(archive()).rejects.toMatchObject({ name: "RunnerError" });
});
it("bounds sparse bytes and entries", async () => {
  const { work, dir, archive } = await fixture();
  const file = path.join(work, "sparse");
  await writeFile(file, "");
  await truncate(file, 1024 * 1024);
  await expect(archive("data.tar", { bytes: 16384 })).rejects.toMatchObject({
    name: "RunnerError",
  });
  await expect(archive("data.tar", { entries: 1 })).rejects.toMatchObject({ name: "RunnerError" });
  expect(await readdir(dir)).toEqual([]);
});
it("rejects invalid UTF-8 and special entries", async () => {
  const { work, dir, archive } = await fixture();
  const file = Buffer.concat([Buffer.from(work + "/"), Buffer.from([0xff])]);
  await writeFile(file, "bad");
  await expect(archive()).rejects.toMatchObject({ name: "RunnerError" });
  await rm(file);
  await rm(path.join(work, "tracked.txt"));
  execFileSync("mkfifo", [path.join(work, "tracked.txt")]);
  await expect(archive()).rejects.toMatchObject({ name: "RunnerError" });
  expect(await readdir(dir)).toEqual([]);
});
it("omits unlisted FIFO", async () => {
  const { work, archive } = await fixture();
  execFileSync("mkfifo", [path.join(work, "unlisted")]);
  expect((await archive()).some((x) => x.path === "unlisted")).toBe(false);
});
it("rejects mutation during read and cleans partial output", async () => {
  const { work, dir, archive } = await fixture();
  const candidate = path.join(work, "race");
  await writeFile(candidate, Buffer.alloc(100000));
  const original = (await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises"))
    .open;
  const wrapped = vi.mocked(open);
  wrapped.mockImplementation(async (...args) => {
    const handle = await original(...args);
    if (String(args[0]).endsWith("/race")) {
      const read = handle.read.bind(handle);
      handle.read = vi.fn(async (...readArgs: Parameters<typeof read>) => {
        await truncate(candidate, 1);
        return read(...readArgs);
      }) as typeof handle.read;
    }
    return handle;
  });
  try {
    await expect(archive()).rejects.toMatchObject({ name: "RunnerError" });
    expect(await readdir(dir)).toEqual([]);
  } finally {
    wrapped.mockImplementation(original);
  }
});
it("only omits deleted tracked paths and rejects symlink parent replacement", async () => {
  const { work, dir, archive } = await fixture();
  await rm(path.join(work, "tracked.txt"));
  expect((await archive()).some((x) => x.path === "tracked.txt")).toBe(false);
  await mkdir(path.join(work, "sub"));
  await writeFile(path.join(work, "sub", "child"), "file");
  git(work, "add", "sub/child");
  await rename(path.join(work, "sub"), path.join(dir, "saved"));
  await symlink(path.join(dir, "saved"), path.join(work, "sub"));
  await expect(archive("second.tar")).rejects.toMatchObject({ name: "RunnerError" });
  expect(await readdir(dir)).not.toContain("second.tar");
});

it("honors exact byte limit and never overwrites an existing output", async () => {
  const { dir, archive } = await fixture();
  await archive();
  const bytes = (await stat(path.join(dir, "data.tar"))).size;
  await archive("exact.tar", { bytes });
  await expect(archive("small.tar", { bytes: bytes - 1 })).rejects.toMatchObject({
    name: "RunnerError",
  });
  const saved = await readFile(path.join(dir, "data.tar"));
  await expect(archive()).rejects.toMatchObject({ name: "RunnerError" });
  expect(await readFile(path.join(dir, "data.tar"))).toEqual(saved);
  expect(await readdir(dir)).not.toContain("small.tar");
});
