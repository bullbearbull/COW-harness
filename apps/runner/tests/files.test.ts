import {
  mkdir,
  open,
  readFile as readLocal,
  realpath,
  symlink,
  writeFile as writeLocal,
} from "node:fs/promises";
import path from "node:path";
import { expect, it, vi } from "vitest";
import {
  isMissingSearchDescendant,
  SEARCH_MAX_BYTES,
  SEARCH_MAX_RESULTS,
  SEARCH_TIMEOUT_MS,
} from "../src/files.js";
import {
  deleteFile,
  editFile,
  listDir,
  RunnerError,
  readFile,
  searchCode,
  writeFile,
} from "../src/index.js";
import { verifyWorkspaceHandle, withWorkspaceDirectory } from "../src/paths.js";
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

it("does not write malformed UTF-8 and preserves the BOM of a valid edited file", async () => {
  const { work } = await temp();
  const source = Buffer.from([0xe9, 0x20, 0x79, 0x65, 0x73]);
  const malformed = path.join(work, "malformed");
  await writeLocal(malformed, source);
  await expect(
    editFile(work, { path: "malformed", oldText: "yes", newText: "no" }),
  ).rejects.toMatchObject({
    error: { code: "invalid_input" },
  });
  expect(await readLocal(malformed)).toEqual(source);
  const marked = path.join(work, "marked");
  await writeLocal(marked, "\uFEFFyes");
  await editFile(work, { path: "marked", oldText: "yes", newText: "done" });
  expect(await readLocal(marked, "utf8")).toBe("\uFEFFdone");
});

it("only recovers from missing descendants, not root or regex errors", async () => {
  const { work } = await temp();
  const translated = new RunnerError("not_found", "Test entry not found.");
  expect(isMissingSearchDescendant(false, translated)).toBe(true);
  expect(isMissingSearchDescendant(false, { code: "ENOENT" })).toBe(true);
  expect(isMissingSearchDescendant(true, translated)).toBe(false);
  expect(isMissingSearchDescendant(false, new RunnerError("timeout", "Test deadline."))).toBe(
    false,
  );
  await expect(searchCode(work, { path: "missing", query: "text" })).rejects.toMatchObject({
    error: { code: "not_found" },
  });
});

it.runIf(process.platform === "linux")(
  "rejects a mismatched opened file or parent without reading data",
  async () => {
    const { root, work } = await temp();
    const canonical = await realpath(work);
    const inside = path.join(canonical, "known");
    const neighbor = path.join(root, "neighbor");
    await writeLocal(inside, "fixture");
    await writeLocal(neighbor, "fixture");
    const valid = await open(inside, "r");
    const invalid = await open(neighbor, "r");
    try {
      await expect(verifyWorkspaceHandle(canonical, valid, inside)).resolves.toBeUndefined();
      await expect(verifyWorkspaceHandle(canonical, invalid)).rejects.toMatchObject({
        error: { code: "forbidden" },
      });
    } finally {
      await valid.close();
      await invalid.close();
    }
    const link = path.join(canonical, "link");
    await symlink(root, link, "dir");
    const entered = () => Promise.reject(new Error("An unverified parent callback ran."));
    await expect(withWorkspaceDirectory(canonical, link, false, entered)).rejects.toMatchObject({
      code: "ENOTDIR",
    });
  },
);

it("marks searches truncated at the hard match count even if the caller asks for more", async () => {
  const { work } = await temp();
  await writeLocal(path.join(work, "rows"), "needle\n".repeat(SEARCH_MAX_RESULTS + 10));
  const result = await searchCode(work, { query: "needle", maxResults: 10_000 });
  expect(result.matches).toHaveLength(SEARCH_MAX_RESULTS);
  expect(result.truncated).toBe(true);
});

it("bounds the serialized search response by UTF-8 bytes", async () => {
  const { work } = await temp();
  await writeLocal(path.join(work, "wide"), `needle${"多".repeat(300)}\n`.repeat(100));
  const result = await searchCode(work, { query: "needle" });
  expect(result.truncated).toBe(true);
  expect(result.matches.length).toBeGreaterThan(0);
  expect(result.matches.length).toBeLessThan(100);
  expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(SEARCH_MAX_BYTES);
});

it("returns a typed timeout for the whole search, not just regex matching", async () => {
  const { work } = await temp();
  const clock = vi
    .spyOn(performance, "now")
    .mockReturnValue(SEARCH_TIMEOUT_MS + 1)
    .mockReturnValueOnce(0);
  try {
    await expect(searchCode(work, { query: "literal" })).rejects.toMatchObject({
      error: { code: "timeout" },
    });
  } finally {
    clock.mockRestore();
  }
});
