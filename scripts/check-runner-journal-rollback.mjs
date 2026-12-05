import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { join } from "node:path";

const MAX_BYTES = 4 * 1024 * 1024;

async function safeDirectory(directory) {
  if (!(await lstat(directory)).isDirectory()) throw new Error("Invalid journal directory.");
}

async function canRollBack(root) {
  await safeDirectory(root);
  const directory = join(root, ".runner-processes");
  try {
    await safeDirectory(directory);
  } catch (error) {
    if (error.code === "ENOENT") return true;
    throw error;
  }
  try {
    await lstat(join(directory, "coverage-recovery.pending"));
    return false;
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  try {
    await lstat(join(directory, "coverage-recovery.handoff"));
    throw new Error("unconsumed_handoff");
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  let file;
  try {
    file = await open(
      join(directory, "tracked.json"),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
  } catch (error) {
    if (error.code === "ENOENT") return true;
    throw error;
  }
  try {
    const before = await file.stat();
    if (!before.isFile() || before.size > MAX_BYTES) return false;
    const buffer = Buffer.alloc(before.size + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await file.read(buffer, offset, buffer.length - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    if (offset !== before.size) return false;
    const journal = JSON.parse(buffer.subarray(0, offset).toString("utf8"));
    if (
      journal?.version === 1 &&
      journal.incompleteCoverage === true &&
      Array.isArray(journal.entries) &&
      journal.entries.length === 0
    )
      throw new Error("unconsumed_handoff");
    if (
      journal?.version !== 1 ||
      typeof journal.boot !== "string" ||
      typeof journal.namespace !== "string" ||
      !Array.isArray(journal.entries) ||
      journal.incompleteCoverage !== undefined ||
      (journal.intents !== undefined &&
        (!Array.isArray(journal.intents) || journal.intents.length !== 0))
    )
      return false;
    const fields = ["pid", "start", "session", "issue", "generation"];
    const pids = new Set();
    const owners = new Map();
    for (const row of journal.entries) {
      if (
        row === null ||
        typeof row !== "object" ||
        Object.keys(row).length !== fields.length ||
        !fields.every((key) => Object.hasOwn(row, key)) ||
        !Number.isSafeInteger(row.pid) ||
        row.pid <= 1 ||
        pids.has(row.pid) ||
        typeof row.start !== "string" ||
        !/^\d{1,24}$/u.test(row.start) ||
        typeof row.session !== "string" ||
        !row.session.trim() ||
        row.session.includes("\0") ||
        Buffer.byteLength(row.session, "utf8") > 8 * 1024 ||
        Buffer.from(row.session, "utf8").toString("utf8") !== row.session ||
        typeof row.issue !== "string" ||
        !/^iss_[0-9A-Za-z]{1,64}$/u.test(row.issue) ||
        (row.generation !== null &&
          (typeof row.generation !== "string" ||
            !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(
              row.generation,
            ))) ||
        (owners.has(row.session) && owners.get(row.session) !== row.issue)
      )
        return false;
      pids.add(row.pid);
      owners.set(row.session, row.issue);
    }
    return true;
  } finally {
    await file.close();
  }
}

try {
  const root = process.argv[2];
  if (root === undefined || process.argv.length !== 3 || !(await canRollBack(root))) {
    throw new Error("Unverifiable journal.");
  }
  console.log("Runner journal rollback check passed. Verify process shutdown separately.");
} catch (error) {
  if (error.message === "unconsumed_handoff")
    console.error(
      "Complete recovery by starting the current runner normally (with init), then stop it and retry rollback.",
    );
  console.error(
    "Runner journal rollback check failed. Use the current runner to verify and reconcile unresolved work before rolling back.",
  );
  process.exitCode = 1;
}
