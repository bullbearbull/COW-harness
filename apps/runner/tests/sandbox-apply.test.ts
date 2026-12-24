import { createHash } from "node:crypto";
import { chmod, lstat, mkdir, mkdtemp, readFile, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import {
  executeArchivePlan,
  planSandboxApply,
  sandboxApplyDirectory,
} from "../src/sandbox-apply.js";
import { type ArchiveDiff, createSandboxArchive } from "../src/sandbox-archive.js";
import { makeFixture } from "./fixture.js";

const hash = (text: string) => createHash("sha256").update(text).digest("hex");

async function fixture() {
  const { ws, issueId, branch, first } = await makeFixture();
  const { path: work, generation } = await ws.prepareBranch({
    issueId,
    branch,
    start: first,
    sessionId: "ses_ApplyFixture",
  });
  const privateRoot = sandboxApplyDirectory(ws, issueId);
  await mkdir(privateRoot, { recursive: true, mode: 0o700 });
  const directory = await mkdtemp(path.join(privateRoot, "sandbox-result-"));
  const baseline = await createSandboxArchive(ws, issueId, path.join(privateRoot, "input.tar"));
  const diff: ArchiveDiff = { directory, changed: [], modes: [], deleted: [], ignored: 0 };
  const add = async (relative: string, data: string, mode = 0o644) => {
    const source = path.join(directory, relative);
    await mkdir(path.dirname(source), { recursive: true });
    await writeFile(source, data, { mode });
    diff.changed.push({
      path: relative,
      kind: "file",
      mode,
      size: Buffer.byteLength(data),
      sha256: hash(data),
      source,
    });
  };
  const plan = () => planSandboxApply(ws, issueId, generation, baseline, diff);
  return { ws, issueId, work, generation, baseline, diff, add, plan, privateRoot };
}

it("plans verified updates without changing the workspace; records raw original permission bits", async () => {
  const f = await fixture();
  await chmod(path.join(f.work, "tracked.txt"), 0o640);
  await f.add("tracked.txt", "updated");
  await f.add("nested/한 글.txt", "new");
  const plan = await f.plan();
  expect(plan.removed).toMatchObject([{ path: "tracked.txt", mode: 0o640 }]);
  expect(plan.addedDirs).toEqual(["nested"]);
  expect(await readFile(path.join(f.work, "tracked.txt"), "utf8")).toBe("First revision\n");
  await expect(lstat(path.join(f.work, "nested"))).rejects.toMatchObject({ code: "ENOENT" });
});
it("rejects drift, tampered source and unlisted destinations", async () => {
  const f = await fixture();
  await f.add("tracked.txt", "updated");
  await writeFile(path.join(f.work, "tracked.txt"), "drift");
  await expect(f.plan()).rejects.toMatchObject({ error: { code: "conflict" } });
  await writeFile(path.join(f.work, "tracked.txt"), "First revision\n");
  await writeFile(f.diff.changed[0]!.source, "tamper");
  await expect(f.plan()).rejects.toMatchObject({ error: { code: "conflict" } });
  f.diff.changed = [];
  await f.add("unlisted", "new");
  await symlink("tracked.txt", path.join(f.work, "unlisted"));
  await expect(f.plan()).rejects.toMatchObject({ error: { code: "conflict" } });
});

it("restores originals and removes installed files through the reversible plan", async () => {
  const f = await fixture();
  await chmod(path.join(f.work, "tracked.txt"), 0o640);
  await f.add("tracked.txt", "updated");
  await f.add("nested/child", "new");
  const plan = await f.plan();
  await executeArchivePlan(f.work, plan, false);
  expect(await readFile(path.join(f.work, "tracked.txt"), "utf8")).toBe("updated");
  await executeArchivePlan(f.work, plan, true);
  await executeArchivePlan(f.work, plan, true);
  expect(await readFile(path.join(f.work, "tracked.txt"), "utf8")).toBe("First revision\n");
  expect((await lstat(path.join(f.work, "tracked.txt"))).mode & 0o777).toBe(0o640);
  await expect(lstat(path.join(f.work, "nested"))).rejects.toMatchObject({ code: "ENOENT" });
});
