import { spawnSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { temp } from "./fixture.js";

const script = fileURLToPath(
  new URL("../../../scripts/check-runner-journal-rollback.mjs", import.meta.url),
);

it("passes the stopped-runner preflight only for a readable legacy-compatible journal", async () => {
  const { root } = await temp();
  const dir = path.join(root, ".runner-processes");
  await mkdir(dir, { mode: 0o700 });
  const journal = path.join(dir, "tracked.json");
  const inspect = () => spawnSync(process.execPath, [script, root], { encoding: "utf8" });
  expect(inspect().status).toBe(0);
  const row = {
    pid: 123,
    start: "456",
    session: "ses_fixture",
    issue: "iss_fixture",
    generation: null,
  };
  const clean = {
    version: 1,
    boot: "fixture-boot",
    namespace: "fixture-namespace",
    entries: [row],
  };
  for (const [document, expected] of [
    [clean, 0],
    [{ ...clean, entries: [{ ...row, registrationPending: true }] }, 1],
    [{ ...clean, intents: [{ session: "ses_fixture" }] }, 1],
    [{ ...clean, incompleteCoverage: true }, 1],
  ] as const) {
    const before = JSON.stringify(document);
    await writeFile(journal, before, { mode: 0o600 });
    const result = inspect();
    expect(result.status).toBe(expected);
    expect(result.stderr).not.toContain(root);
    expect(await readFile(journal, "utf8")).toBe(before);
  }
  await writeFile(journal, JSON.stringify(clean));
  await writeFile(path.join(dir, "coverage-recovery.pending"), "");
  expect(inspect().status).toBe(1);
  await writeFile(journal, "{ malformed");
  expect(inspect().status).toBe(1);
});

it("requires normal initialized startup to consume a handoff before rollback", async () => {
  const { root } = await temp();
  const dir = path.join(root, ".runner-processes");
  await mkdir(dir, { mode: 0o700 });
  const handoff = path.join(dir, "coverage-recovery.handoff");
  await writeFile(handoff, "synthetic receipt");
  const result = spawnSync(process.execPath, [script, root], { encoding: "utf8" });
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("starting the current runner normally (with init)");
  expect(result.stderr).not.toContain(root);
  expect(await readFile(handoff, "utf8")).toBe("synthetic receipt");
});
