import { mkdir, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import { readFile, resolveInside, writeFile as writeWorkspace } from "../src/index.js";
import { temp } from "./fixture.js";

it("resolves workspace-relative paths including the root", async () => {
  const { work } = await temp();
  expect(await resolveInside(work, ".")).toBe(work);
  expect(await resolveInside(work, "src/file.ts")).toBe(path.join(work, "src/file.ts"));
});

it("rejects absolute, escaping, malformed, and Git metadata paths", async () => {
  const { work } = await temp();
  for (const name of ["/", "C:\\external", "../x", ".git/config", "./.git"]) {
    await expect(resolveInside(work, name)).rejects.toMatchObject({ error: { code: "forbidden" } });
  }
  for (const name of ["", "nul\0", "a".repeat(4097)]) {
    await expect(resolveInside(work, name)).rejects.toMatchObject({
      error: { code: "invalid_input" },
    });
  }
});

it("rejects links outside the worktree including ones with missing targets", async () => {
  const { root, work } = await temp();
  await writeFile(path.join(root, "outside.txt"), "external fixture");
  await symlink(root, path.join(work, "outside"), "dir");
  await symlink(path.join(root, "missing"), path.join(work, "dangling"));
  for (const target of ["outside/outside.txt", "dangling"]) {
    await expect(readFile(work, { path: target })).rejects.toMatchObject({
      error: { code: "forbidden" },
    });
    await expect(writeWorkspace(work, { path: target, content: "new" })).rejects.toMatchObject({
      error: { code: "forbidden" },
    });
  }
});

it("allows internal links but not an alias for Git metadata", async () => {
  const { work } = await temp();
  await mkdir(path.join(work, ".git"));
  await symlink(path.join(work, ".git"), path.join(work, "alias"), "dir");
  await expect(resolveInside(work, "alias/config")).rejects.toMatchObject({
    error: { code: "forbidden" },
  });
  await mkdir(path.join(work, "internal"));
  await symlink(path.join(work, "internal"), path.join(work, "same"), "dir");
  expect(await writeWorkspace(work, { path: "same/new/file.txt", content: "ok" })).toEqual({
    path: "same/new/file.txt",
    bytes: 2,
  });
  expect((await readFile(work, { path: "internal/new/file.txt" })).content).toBe("ok");
});
