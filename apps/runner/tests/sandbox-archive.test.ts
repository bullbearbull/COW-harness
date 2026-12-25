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
import { createSandboxArchive, inspectSandboxArchive } from "../src/sandbox-archive.js";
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
    ws,
    issueId,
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

type TarEntry = {
  name: string;
  type?: string;
  body?: Buffer;
  mode?: number;
  target?: string;
  mutate?: (b: Buffer) => void;
};
function tarRecord(e: TarEntry) {
  const h = Buffer.alloc(512),
    body = e.body ?? Buffer.alloc(0);
  const put = (s: string, offset: number) => Buffer.from(s).copy(h, offset);
  const oct = (n: number, len: number) => n.toString(8).padStart(len - 1, "0") + "\0";
  put(e.name, 0);
  put(oct(e.mode ?? 0o644, 8), 100);
  put(oct(1000, 8), 108);
  put(oct(1000, 8), 116);
  put(oct(body.length, 12), 124);
  put(oct(0, 12), 136);
  h.fill(32, 148, 156);
  put(e.type ?? "0", 156);
  put(e.target ?? "", 157);
  put("ustar\0" + "00", 257);
  e.mutate?.(h);
  put(
    h
      .reduce((a, b) => a + b, 0)
      .toString(8)
      .padStart(6, "0") + "\0 ",
    148,
  );
  return Buffer.concat([h, body, Buffer.alloc((512 - (body.length % 512)) % 512)]);
}
function tarOutput(entries: TarEntry[], tail = Buffer.alloc(1024)) {
  return Buffer.concat([
    tarRecord({ name: "workspace/", type: "5", mode: 0o755 }),
    ...entries.map(tarRecord),
    tail,
  ]);
}
function paxBody(key: string, value: string) {
  const rest = Buffer.from(" " + key + "=" + value + "\n");
  let size = rest.length + 1;
  while (rest.length + String(size).length !== size) size = rest.length + String(size).length;
  return Buffer.concat([Buffer.from(String(size)), rest]);
}
async function inspectionFixture() {
  const f = await fixture();
  const baseline = await f.archive("baseline.tar");
  const input = path.join(f.dir, "received.tar");
  return {
    ...f,
    baseline,
    input,
    inspect: async (bytes: Buffer, limits = {}) => {
      await writeFile(input, bytes);
      return inspectSandboxArchive(f.ws, f.issueId, input, baseline, f.dir, limits);
    },
  };
}
it("roundtrips unchanged archive manifest and reports deterministic changes", async () => {
  const f = await fixture();
  await writeFile(path.join(f.work, "mode"), "data");
  await writeFile(path.join(f.work, "delete"), "d");
  await writeFile(path.join(f.work, "file-to-directory"), "f");
  await mkdir(path.join(f.work, "directory-to-file"));
  await writeFile(path.join(f.work, "directory-to-file", "child"), "c");
  await symlink("tracked.txt", path.join(f.work, "soft"));
  const baseline = await f.archive();
  const entries: TarEntry[] = [];
  for (const e of baseline) {
    entries.push({
      name: "workspace/" + e.path + (e.kind === "directory" ? "/" : ""),
      type: e.kind === "file" ? "0" : e.kind === "directory" ? "5" : "2",
      mode: e.mode,
      target: e.target,
      body: e.kind === "file" ? await readFile(path.join(f.work, e.path)) : undefined,
    });
  }
  const input = path.join(f.dir, "received.tar"),
    run = async (e: TarEntry[]) => {
      await writeFile(input, tarOutput(e));
      return inspectSandboxArchive(f.ws, f.issueId, input, baseline, f.dir);
    };
  const same = await run(entries);
  expect(same).toMatchObject({ changed: [], modes: [], deleted: [], ignored: 0 });
  await rm(same.directory, { recursive: true });
  const changed = entries.filter(
    (e) =>
      ![
        "workspace/delete",
        "workspace/file-to-directory",
        "workspace/directory-to-file/",
        "workspace/directory-to-file/child",
        "workspace/soft",
      ].includes(e.name),
  );
  changed.push(
    { name: "workspace/file-to-directory/", type: "5" },
    { name: "workspace/file-to-directory/child", body: Buffer.from("new") },
    { name: "workspace/directory-to-file", body: Buffer.from("replacement") },
    { name: "workspace/z-new", body: Buffer.from("add") },
  );
  const mode = changed.find((e) => e.name === "workspace/mode");
  if (!mode) throw Error("missing fixture");
  mode.mode = 0o755;
  const original = await readFile(path.join(f.work, "tracked.txt"));
  const result = await run(changed);
  expect(result.changed.map((e) => e.path)).toEqual([
    "directory-to-file",
    "file-to-directory/child",
    "z-new",
  ]);
  expect(result.modes).toEqual([{ path: "mode", mode: 0o755 }]);
  expect(result.deleted).toEqual([
    "delete",
    "directory-to-file",
    "directory-to-file/child",
    "file-to-directory",
    "soft",
  ]);
  expect(await readFile(result.changed[0]!.source, "utf8")).toBe("replacement");
  expect(await readFile(path.join(f.work, "tracked.txt"))).toEqual(original);
  expect(await readFile(path.join(f.work, "file-to-directory"), "utf8")).toBe("f");
});
it("discards ignored entries using the original worktree rules and protects tracked ignored entries", async () => {
  const f = await fixture();
  await writeFile(path.join(f.work, ".gitignore"), "dist/\ntracked.txt\n");
  const baseline = await f.archive();
  const input = path.join(f.dir, "received.tar");
  const entries: TarEntry[] = [
    { name: "workspace/.gitignore", body: Buffer.from("dist/\nreject\n") },
    { name: "workspace/tracked.txt", body: Buffer.from("updated") },
    { name: "workspace/dist/", type: "5" },
    { name: "workspace/dist/.git/", type: "5" },
    { name: "workspace/dist/.git/HEAD", body: Buffer.from("ignore") },
    { name: "workspace/dist/hard", type: "1", target: "workspace/tracked.txt" },
    { name: "PaxHeader", type: "x", body: paxBody("SCHILY.xattr.user.test", "ignored") },
    { name: "workspace/dist/x", body: Buffer.from("scratch") },
  ];
  await writeFile(input, tarOutput(entries));
  const result = await inspectSandboxArchive(f.ws, f.issueId, input, baseline, f.dir);
  expect(result.ignored).toBe(5);
  expect(result.changed.map((x) => x.path)).toEqual([".gitignore", "tracked.txt"]);
  expect(await readFile(path.join(f.work, ".gitignore"), "utf8")).toBe("dist/\ntracked.txt\n");
  await rm(result.directory, { recursive: true });
  await writeFile(
    input,
    tarOutput([
      ...entries,
      { name: "workspace/reject", type: "1", target: "workspace/tracked.txt" },
    ]),
  );
  await expect(
    inspectSandboxArchive(f.ws, f.issueId, input, baseline, f.dir),
  ).rejects.toMatchObject({ name: "RunnerError" });
  expect((await readdir(f.dir)).filter((x) => x.startsWith("sandbox-result-"))).toEqual([]);
});
it("accepts long PAX paths and only complete trailing zero blocks", async () => {
  const f = await inspectionFixture();
  const long = "한글".repeat(40) + "/" + "a".repeat(120);
  const entries: TarEntry[] = [
    { name: "PaxHeader", type: "x", body: paxBody("path", "workspace/" + long) },
    { name: "PaxPath", body: Buffer.from("new") },
  ];
  const bytes = tarOutput(entries, Buffer.alloc(2048));
  const result = await f.inspect(bytes, { bytes: bytes.length, entries: 3 });
  expect(result.changed.map((x) => x.path)).toEqual([long]);
  expect(await readFile(result.changed[0]!.source, "utf8")).toBe("new");
  await rm(result.directory, { recursive: true });
  await expect(f.inspect(bytes, { bytes: bytes.length - 1 })).rejects.toMatchObject({
    name: "RunnerError",
  });
  await expect(f.inspect(bytes, { entries: 2 })).rejects.toMatchObject({ name: "RunnerError" });
});
it("rejects changed symlink targets or type and accepts deletion", async () => {
  const f = await fixture();
  await symlink("tracked.txt", path.join(f.work, "soft"));
  const baseline = await f.archive();
  const input = path.join(f.dir, "received.tar");
  const inspect = async (entries: TarEntry[]) => {
    await writeFile(input, tarOutput(entries));
    return inspectSandboxArchive(f.ws, f.issueId, input, baseline, f.dir);
  };
  const same = await inspect([{ name: "workspace/soft", type: "2", target: "tracked.txt" }]);
  expect(same.deleted).not.toContain("soft");
  await rm(same.directory, { recursive: true });
  const deleted = await inspect([]);
  expect(deleted.deleted).toContain("soft");
  await rm(deleted.directory, { recursive: true });
  for (const e of [
    { name: "workspace/soft", type: "2", target: "different" },
    { name: "workspace/soft", body: Buffer.from("file") },
    { name: "workspace/tracked.txt", type: "2", target: "soft" },
    { name: "workspace/new", type: "2", target: "tracked.txt" },
  ])
    await expect(inspect([e])).rejects.toMatchObject({ name: "RunnerError" });
});
const malformed: [string, () => Buffer][] = [
  [
    "checksum",
    () => {
      const b = tarOutput([{ name: "workspace/a" }]);
      b[512 + 104] = 0x31;
      return b;
    },
  ],
  ["numeric", () => tarOutput([{ name: "workspace/a", mutate: (b) => (b[100] = 0x39) }])],
  ["outside", () => tarOutput([{ name: "other/a" }])],
  ["absolute", () => tarOutput([{ name: "/workspace/a" }])],
  ["dotdot", () => tarOutput([{ name: "workspace/a/../b" }])],
  ["empty component", () => tarOutput([{ name: "workspace/a//b" }])],
  ["nul", () => tarOutput([{ name: "workspace/a\0b" }])],
  ["duplicate", () => tarOutput([{ name: "workspace/a" }, { name: "workspace/a" }])],
  ["file parent", () => tarOutput([{ name: "workspace/a" }, { name: "workspace/a/b" }])],
  ["root missing", () => Buffer.concat([tarRecord({ name: "workspace/a" }), Buffer.alloc(1024)])],
  [
    "truncated",
    () => tarOutput([{ name: "workspace/a", body: Buffer.from("a") }]).subarray(0, 1025),
  ],
  [
    "padding",
    () => {
      const b = tarOutput([{ name: "workspace/a", body: Buffer.from("a") }]);
      b[1025] = 1;
      return b;
    },
  ],
  ["one zero", () => tarOutput([], Buffer.alloc(512))],
  ["partial zero", () => tarOutput([], Buffer.alloc(1025))],
  [
    "trailing",
    () => tarOutput([], Buffer.concat([Buffer.alloc(1024), Buffer.from([1]), Buffer.alloc(511)])),
  ],
  [
    "pax length",
    () =>
      tarOutput([
        { name: "Pax", type: "x", body: Buffer.from("99 path=x\n") },
        { name: "workspace/a" },
      ]),
  ],
  [
    "pax end",
    () =>
      tarOutput([
        { name: "Pax", type: "x", body: Buffer.from("9 path=x!") },
        { name: "workspace/a" },
      ]),
  ],
  [
    "pax duplicate",
    () =>
      tarOutput([
        {
          name: "Pax",
          type: "x",
          body: Buffer.concat([paxBody("path", "workspace/a"), paxBody("path", "workspace/b")]),
        },
        { name: "workspace/a" },
      ]),
  ],
  [
    "pax unknown",
    () =>
      tarOutput([{ name: "Pax", type: "x", body: paxBody("size", "1") }, { name: "workspace/a" }]),
  ],
  [
    "xattr",
    () =>
      tarOutput([
        { name: "Pax", type: "x", body: paxBody("SCHILY.xattr.user.test", "data") },
        { name: "workspace/a" },
      ]),
  ],
  ["global", () => tarOutput([{ name: "Pax", type: "g", body: paxBody("path", "workspace/a") }])],
  ["GNU long", () => tarOutput([{ name: "GNU", type: "L", body: Buffer.from("workspace/a") }])],
  ["sparse", () => tarOutput([{ name: "workspace/a", type: "S" }])],
  ["compression", () => Buffer.from([0x1f, 0x8b, 0x08])],
  [
    "hardlink",
    () => tarOutput([{ name: "workspace/a", type: "1", target: "workspace/tracked.txt" }]),
  ],
  ["git metadata", () => tarOutput([{ name: "workspace/.GiT/HEAD" }])],
  ["special", () => tarOutput([{ name: "workspace/a", type: "6" }])],
];
it.each(malformed)("rejects malformed or unapproved received tar: %s", async (_name, data) => {
  const f = await inspectionFixture();
  const original = await readFile(path.join(f.work, "tracked.txt"));
  await expect(f.inspect(data())).rejects.toMatchObject({ name: "RunnerError" });
  expect(await readFile(path.join(f.work, "tracked.txt"))).toEqual(original);
  expect((await readdir(f.dir)).filter((x) => x.startsWith("sandbox-result-"))).toEqual([]);
});
it("detects input mutation after structural validation and deletes quarantine", async () => {
  const f = await inspectionFixture();
  const original = f.ws.checkArchiveIgnores.bind(f.ws);
  vi.spyOn(f.ws, "checkArchiveIgnores").mockImplementation(async (...args) => {
    const result = await original(...args);
    await writeFile(
      f.input,
      tarOutput([{ name: "workspace/new", body: Buffer.from("changed after validation") }]),
    );
    return result;
  });
  await expect(
    f.inspect(tarOutput([{ name: "workspace/new", body: Buffer.from("before") }])),
  ).rejects.toMatchObject({ name: "RunnerError" });
  expect((await readdir(f.dir)).filter((x) => x.startsWith("sandbox-result-"))).toEqual([]);
});
it("rejects quarantine inside the working tree", async () => {
  const f = await inspectionFixture();
  await writeFile(f.input, tarOutput([{ name: "workspace/new", body: Buffer.from("new") }]));
  await expect(
    inspectSandboxArchive(f.ws, f.issueId, f.input, f.baseline, f.work),
  ).rejects.toMatchObject({ name: "RunnerError" });
  expect((await readdir(f.work)).filter((x) => x.startsWith("sandbox-result-"))).toEqual([]);
});
it("accepts unchanged long PAX symlink target", async () => {
  const f = await fixture();
  const target = "a".repeat(150);
  await writeFile(path.join(f.work, target), "long");
  await symlink(target, path.join(f.work, "soft"));
  const baseline = await f.archive();
  const input = path.join(f.dir, "received.tar");
  await writeFile(
    input,
    tarOutput([
      { name: "PaxHeader", type: "x", body: paxBody("linkpath", target) },
      { name: "workspace/soft", type: "2", target: "placeholder" },
    ]),
  );
  const result = await inspectSandboxArchive(f.ws, f.issueId, input, baseline, f.dir);
  expect(result.deleted).not.toContain("soft");
});

it("archives both uncommitted file and directory replacements", async () => {
  const { work, archive, ws, issueId, dir } = await fixture();
  await mkdir(path.join(work, "a"));
  await writeFile(path.join(work, "a", "b.txt"), "old");
  await writeFile(path.join(work, "a", "c.txt"), "old");
  await writeFile(path.join(work, "conf"), "old");
  git(work, "add", "a", "conf");
  git(
    work,
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@example.invalid",
    "commit",
    "-m",
    "fixture",
  );
  const baseline = await archive("before.tar");
  const input = path.join(dir, "received.tar");
  await writeFile(
    input,
    tarOutput([
      { name: "workspace/a", body: Buffer.from("replacement") },
      { name: "workspace/conf/", type: "5" },
      { name: "workspace/conf/index.ts", body: Buffer.from("replacement") },
    ]),
  );
  const inspected = await inspectSandboxArchive(ws, issueId, input, baseline, dir);
  expect(inspected.deleted).toEqual(expect.arrayContaining(["a", "a/b.txt", "a/c.txt", "conf"]));
  const contents = new Map(
    await Promise.all(
      inspected.changed.map(async (e) => [e.path, await readFile(e.source)] as const),
    ),
  );
  await rm(path.join(work, "a"), { recursive: true });
  await writeFile(path.join(work, "a"), contents.get("a") ?? Buffer.alloc(0));
  await rm(path.join(work, "conf"));
  await mkdir(path.join(work, "conf"));
  await writeFile(
    path.join(work, "conf", "index.ts"),
    contents.get("conf/index.ts") ?? Buffer.alloc(0),
  );
  const result = await archive();
  expect(
    result
      .filter(
        (x) =>
          x.path === "a" ||
          x.path.startsWith("a/") ||
          x.path === "conf" ||
          x.path.startsWith("conf/"),
      )
      .map((x) => [x.path, x.kind]),
  ).toEqual([
    ["a", "file"],
    ["conf", "directory"],
    ["conf/index.ts", "file"],
  ]);
  expect(await archive("again.tar")).toEqual(result);
});

it.each([false, true])(
  "checks ignored symlink instead of result directory (child=%s)",
  async (child) => {
    const { work, dir, archive, ws, issueId } = await fixture();
    await writeFile(path.join(work, ".gitignore"), "node_modules\n");
    await symlink("outside", path.join(work, "node_modules"));
    const baseline = await archive();
    const input = path.join(dir, "received.tar");
    await writeFile(
      input,
      tarOutput([
        { name: "workspace/node_modules/", type: "5" },
        ...(child ? [{ name: "workspace/node_modules/pkg", body: Buffer.from("x") }] : []),
      ]),
    );
    const result = await inspectSandboxArchive(ws, issueId, input, baseline, dir);
    expect(result.ignored).toBe(child ? 2 : 1);
    expect(result.changed).toEqual([]);
  },
);
it("rejects nonignored symlink ancestor without following it", async () => {
  const { work, dir, archive, ws, issueId } = await fixture();
  await symlink("missing", path.join(work, "alias"));
  const baseline = await archive();
  const input = path.join(dir, "received.tar");
  await writeFile(input, tarOutput([{ name: "workspace/alias/child", body: Buffer.from("x") }]));
  await expect(inspectSandboxArchive(ws, issueId, input, baseline, dir)).rejects.toMatchObject({
    error: { code: "invalid_input" },
  });
});
it("reports disk write errors as upstream and cleans partial output", async () => {
  const { dir, archive } = await fixture();
  const original = (await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises"))
    .open;
  const wrapped = vi.mocked(open);
  wrapped.mockImplementation(async (...args) => {
    const fd = await original(...args);
    if (String(args[0]).endsWith("data.tar"))
      fd.write = vi.fn(async () => {
        throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
      }) as typeof fd.write;
    return fd;
  });
  try {
    await expect(archive()).rejects.toMatchObject({ error: { code: "upstream" } });
    expect(await readdir(dir)).toEqual([]);
  } finally {
    wrapped.mockImplementation(original);
  }
});

it("accepts numeric PAX timestamps without using them, rejects malformed time", async () => {
  const f = await inspectionFixture();
  const make = (value: string) =>
    tarOutput([
      { name: "PaxHeader", type: "x", body: paxBody("mtime", value) },
      { name: "workspace/mtime", body: Buffer.from("new") },
    ]);
  const result = await f.inspect(make("-1.123"));
  expect(result.changed.map((x) => x.path)).toEqual(["mtime"]);
  await expect(f.inspect(make("NaN"))).rejects.toMatchObject({ error: { code: "invalid_input" } });
});

it("does not follow an ancestor changed to a symlink during ignore checks", async () => {
  const { work, dir, archive, ws, issueId } = await fixture();
  await mkdir(path.join(work, "alias"));
  await writeFile(path.join(work, ".gitignore"), "alias\n");
  const baseline = await archive();
  const outside = path.join(dir, "outside");
  await mkdir(outside);
  await writeFile(path.join(outside, "child"), "outside");
  const input = path.join(dir, "received.tar");
  await writeFile(input, tarOutput([{ name: "workspace/alias/child", body: Buffer.from("new") }]));
  const original = (await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises"))
    .open;
  const wrapped = vi.mocked(open);
  let swapped = false;
  wrapped.mockImplementation(async (...args) => {
    if (!swapped && String(args[0]).endsWith("/alias")) {
      swapped = true;
      await rename(path.join(work, "alias"), path.join(dir, "saved-alias"));
      await symlink(outside, path.join(work, "alias"));
    }
    return original(...args);
  });
  try {
    await expect(inspectSandboxArchive(ws, issueId, input, baseline, dir)).rejects.toMatchObject({
      name: "RunnerError",
    });
    expect(swapped).toBe(true);
    expect(await readFile(path.join(outside, "child"), "utf8")).toBe("outside");
  } finally {
    wrapped.mockImplementation(original);
  }
});

it("consults Git for root metadata ignore rules without inspecting the metadata path", async () => {
  const { work, dir, archive, ws, issueId } = await fixture();
  const input = path.join(dir, "received.tar");
  await writeFile(
    input,
    tarOutput([
      { name: "workspace/.git/", type: "5" },
      { name: "workspace/.git/HEAD", body: Buffer.from("new") },
    ]),
  );
  const baseline = await archive();
  await expect(inspectSandboxArchive(ws, issueId, input, baseline, dir)).rejects.toMatchObject({
    error: { code: "invalid_input" },
  });
  await writeFile(path.join(work, ".gitignore"), ".git\n");
  const result = await inspectSandboxArchive(ws, issueId, input, baseline, dir);
  expect(result.ignored).toBe(2);
  expect(result.changed).toEqual([]);
});

it.each(["file", "directory"])(
  "rejects a tracked file replaced by a nested Git repository with .git %s",
  async (kind) => {
    const { work, dir, archive } = await fixture();
    const conf = path.join(work, "conf");
    await writeFile(conf, "tracked");
    git(work, "add", "conf");
    git(
      work,
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "commit",
      "-m",
      "fixture",
    );
    await rm(conf);
    await mkdir(conf);
    if (kind === "file") git(conf, "init", "--separate-git-dir", path.join(dir, "metadata"));
    else git(conf, "init");
    await writeFile(path.join(conf, "index.ts"), "nested");
    await expect(archive()).rejects.toMatchObject({
      name: "RunnerError",
      error: { message: expect.stringContaining("Nested Git repository") },
    });
    expect(await readdir(dir)).not.toContain("data.tar");
  },
);

it("rejects a nested repository below a tracked file replaced by a directory", async () => {
  const { work, archive } = await fixture();
  const conf = path.join(work, "conf");
  await writeFile(conf, "tracked");
  git(work, "add", "conf");
  git(
    work,
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@example.invalid",
    "commit",
    "-m",
    "fixture",
  );
  await rm(conf);
  await mkdir(path.join(conf, "sub"), { recursive: true });
  git(path.join(conf, "sub"), "init");
  await writeFile(path.join(conf, "sub", "index.ts"), "nested");
  await expect(archive()).rejects.toMatchObject({ name: "RunnerError" });
});

it("keeps original ignore decisions for absent nested paths", async () => {
  const { work, dir, archive, ws, issueId } = await fixture();
  await writeFile(path.join(work, ".gitignore"), "dist/\n");
  const baseline = await archive();
  const input = path.join(dir, "received.tar");
  await writeFile(
    input,
    tarOutput([
      { name: "workspace/dist/", type: "5" },
      { name: "workspace/dist/deep/child", body: Buffer.from("discard") },
      { name: "workspace/dist/deep/sibling", body: Buffer.from("discard") },
      { name: "workspace/new/deep/child", body: Buffer.from("keep") },
      { name: "workspace/new/deep/sibling", body: Buffer.from("keep") },
    ]),
  );
  const result = await inspectSandboxArchive(ws, issueId, input, baseline, dir);
  expect(result.ignored).toBe(3);
  expect(result.changed.map((x) => x.path)).toEqual(["new/deep/child", "new/deep/sibling"]);
});

it.each([0, 1])("rejects a truncated Git listing %i with the bounded list error", async (which) => {
  const { ws, archive, dir } = await fixture();
  const git = vi.spyOn(ws, "runWorktreeGit");
  if (which === 1) git.mockResolvedValueOnce({ stdout: Buffer.alloc(0), truncated: false });
  git.mockResolvedValueOnce({ stdout: Buffer.from("a\0"), truncated: true });
  await expect(archive()).rejects.toMatchObject({
    error: { code: "limit", message: "Workspace file list limit exceeded." },
  });
  expect(git).toHaveBeenCalledTimes(which + 1);
  for (const call of git.mock.calls)
    expect(call[2]).toMatchObject({
      maxBuffer: 32 * 1024 * 1024,
      allowTruncated: true,
      guarded: true,
    });
  expect(await readdir(dir)).toEqual([]);
});

it.each([0, 1])("counts raw NUL records in Git listing %i before decoding", async (which) => {
  const { ws, archive, dir } = await fixture();
  const git = vi.spyOn(ws, "runWorktreeGit");
  if (which === 1) git.mockResolvedValueOnce({ stdout: Buffer.alloc(0), truncated: false });
  git.mockResolvedValueOnce({ stdout: Buffer.from([0xff, 0, 0xff, 0]), truncated: false });
  await expect(archive("bounded.tar", { entries: 1 })).rejects.toMatchObject({
    error: { code: "limit", message: "Workspace file list limit exceeded." },
  });
  expect(git).toHaveBeenCalledTimes(which + 1);
  expect(await readdir(dir)).toEqual([]);
});

it("rejects a link that traverses another name before a parent segment", async () => {
  const { work, archive, dir } = await fixture();
  await symlink(".", path.join(work, "a"));
  await symlink("a/../outer", path.join(work, "b"));
  await expect(archive()).rejects.toMatchObject({ error: { code: "invalid_input" } });
  expect(await readdir(dir)).toEqual([]);
});

it("preserves leading parent segments in safe links during creation and inspection", async () => {
  const { work, dir, archive, ws, issueId } = await fixture();
  await mkdir(path.join(work, "lib"));
  await writeFile(path.join(work, "lib", "x"), "file");
  await mkdir(path.join(work, "links"));
  await symlink("../lib/x", path.join(work, "links", "safe"));
  const baseline = await archive();
  expect(baseline.find((e) => e.path === "links/safe")).toMatchObject({
    kind: "symlink",
    target: "../lib/x",
  });
  const input = path.join(dir, "received.tar");
  await writeFile(
    input,
    tarOutput([{ name: "workspace/links/safe", type: "2", target: "../lib/x" }]),
  );
  const result = await inspectSandboxArchive(ws, issueId, input, baseline, dir);
  expect(result.deleted).not.toContain("links/safe");
  expect(result.changed).toEqual([]);
});

it("rejects a formerly accepted traversing link during inspection as well", async () => {
  const { dir, ws, issueId } = await fixture();
  const input = path.join(dir, "received.tar");
  await writeFile(
    input,
    tarOutput([
      { name: "workspace/a", type: "2", target: "." },
      { name: "workspace/b", type: "2", target: "a/../outer" },
    ]),
  );
  const baseline = [
    { path: "a", kind: "symlink" as const, mode: 0o755, size: 0, target: "." },
    { path: "b", kind: "symlink" as const, mode: 0o755, size: 0, target: "a/../outer" },
  ];
  await expect(inspectSandboxArchive(ws, issueId, input, baseline, dir)).rejects.toMatchObject({
    error: { code: "invalid_input" },
  });
});
