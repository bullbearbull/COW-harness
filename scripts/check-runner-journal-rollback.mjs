import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

const MAX_BYTES = 4 * 1024 * 1024;
const MAX_RECEIPT_BYTES = 4 * 1024;

class InvalidEvidence extends Error {}

async function readEvidence(file, limit) {
  let fd;
  try {
    fd = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if (error.code === "ENOENT") return undefined;
    throw error;
  }
  try {
    const before = await fd.stat({ bigint: true });
    if (!before.isFile() || before.size > BigInt(limit)) throw new InvalidEvidence();
    const buffer = Buffer.alloc(Number(before.size) + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await fd.read(buffer, offset, buffer.length - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    const after = await fd.stat({ bigint: true });
    if (BigInt(offset) !== before.size || before.ctimeNs !== after.ctimeNs)
      throw new Error("Unverifiable journal.");
    return { bytes: buffer.subarray(0, offset), stat: before };
  } finally {
    await fd.close();
  }
}

async function validReceipt(receipt, journal) {
  if (
    journal === undefined ||
    receipt.stat.uid !== journal.stat.uid ||
    [receipt.stat, journal.stat].some((file) => file.nlink !== 1n || (file.mode & 0o077n) !== 0n)
  )
    return false;
  let record;
  try {
    record = JSON.parse(receipt.bytes.toString("utf8"));
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return false;
  }
  if (
    record === null ||
    typeof record !== "object" ||
    Object.keys(record).length !== 6 ||
    record.version !== 1 ||
    typeof record.nonce !== "string" ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(record.nonce) ||
    typeof record.boot !== "string" ||
    typeof record.namespace !== "string" ||
    record.identity !== `${journal.stat.dev}:${journal.stat.ino}:${journal.stat.ctimeNs}` ||
    record.hash !== createHash("sha256").update(journal.bytes).digest("hex")
  )
    return false;
  // Preflight runs with the service stopped. It can verify the boot and
  // receipt binding, but only the next runner can verify its new namespace.
  const boot = (await readFile("/proc/sys/kernel/random/boot_id", "utf8")).trim();
  if (record.boot !== boot) return false;
  const { namespace } = record;
  const offline = { version: 1, boot, namespace, incompleteCoverage: true, entries: [] };
  const legacy = { version: 1, boot, namespace, entries: [] };
  return [JSON.stringify(offline), JSON.stringify(legacy)].includes(journal.bytes.toString("utf8"));
}

async function safeDirectory(directory) {
  const info = await lstat(directory);
  if (!info.isDirectory()) throw new Error("Invalid journal directory.");
  return info;
}

// Stopped-runner counterpart of canRecoverBundleCoverage with uncertain
// coverage. Do not follow links or attempt to reconcile storage here.
async function requireBundleStorageClear(root) {
  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    if (/^\.runner-bundle-[A-Za-z0-9]{6}$/u.test(entry.name))
      throw new Error("recovery_bundle_cleanup_required");
    if (!/^\.runner-bundle-v2-[A-Za-z0-9]{6}$/u.test(entry.name)) continue;
    const dir = join(root, entry.name);
    const clear = await (async () => {
      if (!(await lstat(dir)).isDirectory()) return false;
      return (await readdir(dir)).every(
        (name) =>
          !name.startsWith("unpack-") ||
          /^unpack-quarantine-(?:untracked|[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$/u.test(
            name,
          ),
      );
    })().catch(() => false);
    if (!clear) throw new Error("recovery_bundle_cleanup_required");
  }
}

function isIncompleteEmptyJournal(evidence) {
  if (evidence === undefined) return false;
  let journal;
  try {
    journal = JSON.parse(evidence.bytes.toString("utf8"));
  } catch {
    return false;
  }
  return (
    journal?.version === 1 &&
    typeof journal.boot === "string" &&
    typeof journal.namespace === "string" &&
    journal.incompleteCoverage === true &&
    Array.isArray(journal.entries) &&
    journal.entries.length === 0 &&
    (journal.intents === undefined ||
      (Array.isArray(journal.intents) && journal.intents.length === 0))
  );
}

async function canRollBack(root) {
  await safeDirectory(root);
  const directory = join(root, ".runner-processes");
  let directoryInfo;
  try {
    directoryInfo = await safeDirectory(directory);
  } catch (error) {
    if (error.code === "ENOENT") return true;
    throw error;
  }
  if ((directoryInfo.mode & 0o777) !== 0o700) throw new Error("recovery_storage_check_required");
  const receiptPath = join(directory, "coverage-recovery.handoff");
  let receiptExists = false;
  try {
    const entry = await lstat(receiptPath);
    if (!entry.isFile()) throw new Error("recovery_receipt_not_regular");
    receiptExists = true;
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  try {
    await lstat(join(directory, "coverage-recovery.pending"));
    return false;
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  let journalEvidence;
  if (receiptExists) {
    let valid = false;
    try {
      const receipt = await readEvidence(receiptPath, MAX_RECEIPT_BYTES);
      journalEvidence = await readEvidence(join(directory, "tracked.json"), MAX_BYTES);
      valid = receipt !== undefined && (await validReceipt(receipt, journalEvidence));
    } catch (error) {
      // Rejected bytes/shape differ from a failed storage operation. Do not
      // infer invalid evidence from errno (EMFILE, EIO, or other I/O errors).
      if (!(error instanceof InvalidEvidence)) throw new Error("recovery_storage_check_required");
    }
    if (valid && journalEvidence.stat.uid !== BigInt(directoryInfo.uid))
      throw new Error("recovery_storage_check_required");
    if (valid || isIncompleteEmptyJournal(journalEvidence)) await requireBundleStorageClear(root);
    // Stale or malformed receipt data never suggests a normal restart alone.
    throw new Error(valid ? "unconsumed_handoff" : "offline_recovery_required");
  }
  journalEvidence = await readEvidence(join(directory, "tracked.json"), MAX_BYTES);
  if (journalEvidence === undefined) return true;
  const journal = JSON.parse(journalEvidence.bytes.toString("utf8"));
  if (isIncompleteEmptyJournal(journalEvidence)) {
    await requireBundleStorageClear(root);
    throw new Error("offline_recovery_required");
  }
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
      "unconsumed_handoff: Complete recovery by starting the current runner normally (with init), then stop it and retry rollback.",
    );
  if (error.message === "offline_recovery_required")
    console.error(
      "offline_recovery_required: Repeat the documented offline runner recovery, then start the current runner normally (with init).",
    );
  if (error.message === "recovery_receipt_not_regular")
    console.error(
      "recovery_receipt_not_regular: The recovery receipt path contains a non-regular entry. Inspect it offline before recovery.",
    );
  if (error.message === "recovery_bundle_cleanup_required")
    console.error(
      "recovery_bundle_cleanup_required: Reconcile unresolved bundle storage offline before recovering process coverage.",
    );
  if (error.message === "recovery_storage_check_required")
    console.error(
      "recovery_storage_check_required: Resolve process journal storage errors before recovery.",
    );
  console.error(
    "Runner journal rollback check failed. Use the current runner to verify and reconcile unresolved work before rolling back.",
  );
  process.exitCode = 1;
}
