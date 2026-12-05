import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { chmod, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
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

it.runIf(process.platform === "linux")(
  "only recommends normal startup for a safe receipt bound to the current boot and exact journal",
  async () => {
    const { root } = await temp();
    const dir = path.join(root, ".runner-processes");
    await mkdir(dir, { mode: 0o700 });
    const handoff = path.join(dir, "coverage-recovery.handoff");
    const journalPath = path.join(dir, "tracked.json");
    const boot = (await readFile("/proc/sys/kernel/random/boot_id", "utf8")).trim();
    const namespace = "fixture-recovery-namespace";
    const journal = JSON.stringify({
      version: 1,
      boot,
      namespace,
      incompleteCoverage: true,
      entries: [],
    });
    await writeFile(journalPath, journal, { mode: 0o600 });
    const info = await stat(journalPath, { bigint: true });
    const receipt = JSON.stringify({
      version: 1,
      nonce: randomUUID(),
      boot,
      namespace,
      hash: createHash("sha256").update(journal).digest("hex"),
      identity: `${info.dev}:${info.ino}:${info.ctimeNs}`,
    });
    for (const [value, expected] of [
      [receipt, "unconsumed_handoff"],
      ["synthetic malformed receipt", "offline_recovery_required"],
      [receipt.replace(boot, "other-boot"), "offline_recovery_required"],
    ] as const) {
      await writeFile(handoff, value, { mode: 0o600 });
      const result = spawnSync(process.execPath, [script, root], { encoding: "utf8" });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(expected);
      expect(result.stderr.includes("Complete recovery by starting")).toBe(
        expected === "unconsumed_handoff",
      );
      expect(result.stderr).not.toContain(root);
      expect(result.stderr).not.toContain(boot);
      expect(await readFile(handoff, "utf8")).toBe(value);
      expect(await readFile(journalPath, "utf8")).toBe(journal);
    }
    await writeFile(handoff, receipt, { mode: 0o600 });
    const inspect = () => spawnSync(process.execPath, [script, root], { encoding: "utf8" });
    const guidance = (code: string) => {
      const result = inspect();
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(code);
      expect(result.stderr).not.toContain("Complete recovery by starting");
      expect(result.stderr).not.toContain(root);
      expect(result.stderr).not.toContain("coverage-recovery.handoff");
    };
    await chmod(dir, 0o755);
    guidance("recovery_storage_check_required");
    await chmod(dir, 0o700);

    const bundle = path.join(root, ".runner-bundle-v2-Abc123");
    await mkdir(bundle);
    await writeFile(path.join(bundle, "unpack-quarantine-untracked"), "");
    expect(inspect().stderr).toContain("unconsumed_handoff");
    await writeFile(path.join(bundle, "unpack-destination-untracked"), "");
    guidance("recovery_bundle_cleanup_required");
    await rm(handoff);
    guidance("recovery_bundle_cleanup_required");
    await rm(bundle, { recursive: true });
    await mkdir(handoff);
    guidance("recovery_receipt_not_regular");
    expect((await stat(handoff)).isDirectory()).toBe(true);
    expect(await readFile(journalPath, "utf8")).toBe(journal);
  },
);

it.each(["EMFILE", "EIO"])(
  "keeps rollback closed when receipt open fails with %s",
  async (code) => {
    const { root } = await temp();
    const dir = path.join(root, ".runner-processes");
    await mkdir(dir, { mode: 0o700 });
    const receipt = path.join(dir, "coverage-recovery.handoff");
    await writeFile(receipt, "Fixture malformed receipt", { mode: 0o600 });
    const preload = path.join(root, "receipt-read-error.mjs");
    await writeFile(
      preload,
      `import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const original = fs.promises.open;
fs.promises.open = function(file, ...args) {
  if (file === ${JSON.stringify(receipt)}) {
    return Promise.reject(Object.assign(new Error("Fixture private error: " + file), {
      code: ${JSON.stringify(code)},
    }));
  }
  return original.call(this, file, ...args);
};
syncBuiltinESMExports();
`,
    );
    const rejected = spawnSync(process.execPath, ["--import", preload, script, root], {
      encoding: "utf8",
    });
    expect(rejected.status).toBe(1);
    expect(rejected.stderr).toContain("recovery_storage_check_required");
    expect(rejected.stderr).not.toContain("offline_recovery_required");
    expect(rejected.stderr).not.toContain(root);
    expect(rejected.stderr).not.toContain("Fixture private error");
    expect(await readFile(receipt, "utf8")).toBe("Fixture malformed receipt");

    const invalid = spawnSync(process.execPath, [script, root], { encoding: "utf8" });
    expect(invalid.status).toBe(1);
    expect(invalid.stderr).toContain("offline_recovery_required");
    expect(invalid.stderr).not.toContain("recovery_storage_check_required");
    expect(invalid.stderr).not.toContain(root);
  },
);
