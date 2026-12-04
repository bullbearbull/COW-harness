import { mkdir, symlink, writeFile as writeLocal } from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import { deleteFile, editFile, listDir, readFile, searchCode, writeFile } from "../src/index.js";
import { temp } from "./fixture.js";

it("reads plain text and line ranges without leaking paths", async () => {
  const { work } = await temp();
  await writeLocal(path.join(work, "text.txt"), "first\r\nsecond\r\nlast\n");
  expect(await readFile(work, { path: "text.txt", startLine: 2, endLine: 3 })).toEqual({
    path: "text.txt",
    content: "second\nlast",
    totalLines: 3,
    truncated: false,
  });
  await expect(readFile(work, { path: "text.txt", startLine: 0 })).rejects.toMatchObject({
    error: { code: "invalid_input" },
  });
  await expect(readFile(work, { path: "missing" })).rejects.toMatchObject({
    error: { code: "not_found" },
  });
  await expect(readFile(work, { path: "." })).rejects.toMatchObject({
    error: { code: "invalid_input" },
  });
});

it("handles binary and bounded byte counts", async () => {
  const { work } = await temp();
  await writeLocal(path.join(work, "binary"), Buffer.from([0x61, 0, 0x62]));
  await expect(readFile(work, { path: "binary" })).rejects.toMatchObject({
    error: { code: "invalid_input", message: "The file looks binary." },
  });
  await writeLocal(path.join(work, "big"), "a".repeat(256 * 1024 + 1));
  const big = await readFile(work, { path: "big" });
  expect(big.content.length).toBe(256 * 1024);
  expect(big.truncated).toBe(true);
  await expect(
    writeFile(work, { path: "large", content: "é".repeat(600_000) }),
  ).rejects.toMatchObject({
    error: { code: "limit" },
  });
});

it("edits exactly one occurrence and distinguishes missing or repeated text", async () => {
  const { work } = await temp();
  await writeFile(work, { path: "draft", content: "aaaa yes" });
  await expect(
    editFile(work, { path: "draft", oldText: "absent", newText: "" }),
  ).rejects.toMatchObject({
    error: { code: "not_found" },
  });
  await expect(editFile(work, { path: "draft", oldText: "aa", newText: "" })).rejects.toMatchObject(
    {
      error: { code: "conflict", message: "The text occurs 3 times; include more context." },
    },
  );
  expect(await editFile(work, { path: "draft", oldText: "yes", newText: "done" })).toEqual({
    path: "draft",
  });
  expect((await readFile(work, { path: "draft" })).content).toBe("aaaa done");
});

it("deletes files only and lists sorted entries without Git metadata", async () => {
  const { work } = await temp();
  await writeFile(work, { path: "z", content: "two" });
  await Promise.all([mkdir(path.join(work, ".git")), mkdir(path.join(work, "a"))]);
  await symlink(path.join(work, "z"), path.join(work, "y"));
  expect(await listDir(work)).toEqual({
    entries: [
      { name: "a", type: "dir" },
      { name: "y", type: "symlink" },
      { name: "z", type: "file", size: 3 },
    ],
    truncated: false,
  });
  await expect(deleteFile(work, { path: "a" })).rejects.toMatchObject({
    error: { code: "invalid_input" },
  });
  await deleteFile(work, { path: "z" });
  await expect(readFile(work, { path: "z" })).rejects.toMatchObject({
    error: { code: "not_found" },
  });
});

it("searches literal and regex text without following symlinks or reading excluded entries", async () => {
  const { work } = await temp();
  await writeFile(work, { path: "a/file", content: "first\nNeedleOne\nneedleTwo\n" });
  await writeFile(work, { path: "node_modules/skip", content: "NeedleOne" });
  await writeLocal(path.join(work, "binary"), Buffer.from("NeedleOne\0"));
  await writeLocal(path.join(work, "large"), `NeedleOne${"x".repeat(1024 * 1024)}`);
  await symlink(path.join(work, "a"), path.join(work, "alias"), "dir");
  expect(await searchCode(work, { query: "Needle" })).toEqual({
    matches: [{ path: "a/file", line: 2, text: "NeedleOne" }],
    truncated: false,
  });
  expect(
    await searchCode(work, { query: "^needle", regex: true, caseSensitive: false, maxResults: 1 }),
  ).toEqual({
    matches: [{ path: "a/file", line: 2, text: "NeedleOne" }],
    truncated: true,
  });
  await expect(searchCode(work, { query: "[", regex: true })).rejects.toMatchObject({
    error: { code: "invalid_input" },
  });
});

it("limits line previews and skips long lines during regex searches", async () => {
  const { work } = await temp();
  await writeFile(work, { path: "long", content: `keyword${"a".repeat(10_000)}\nkeyword ok` });
  expect((await searchCode(work, { query: "keyword" })).matches[0]?.text.length).toBe(300);
  expect((await searchCode(work, { query: "^keyword", regex: true })).matches).toEqual([
    { path: "long", line: 2, text: "keyword ok" },
  ]);
});
