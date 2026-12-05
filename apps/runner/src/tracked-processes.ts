import { createHash, randomUUID } from "node:crypto";
import { constants, readFileSync, statSync } from "node:fs";
import { link, lstat, mkdir, open, rename, rm, unlink } from "node:fs/promises";
import path from "node:path";
import { canRecoverBundleCoverage } from "./bundle-storage.js";
import { errorCode, RunnerError } from "./errors.js";
import { isGeneration } from "./generation.js";
import { isSessionId } from "./session-id.js";

export interface TrackedProcess {
  pid: number;
  start: string;
  session: string;
  issue: string;
  generation: string | null;
  registrationPending?: true;
}

export interface StartIntent {
  id: string;
  session: string;
  issue: string;
  generation: string | null;
}

function validIntent(value: unknown): value is StartIntent {
  if (value === null || typeof value !== "object") return false;
  const item = value as Partial<StartIntent>;
  return (
    Object.keys(item).length === 4 &&
    isGeneration(item.id) &&
    isSessionId(item.session) &&
    typeof item.issue === "string" &&
    ISSUE.test(item.issue) &&
    (item.generation === null || isGeneration(item.generation))
  );
}

export type IdentityState = "live" | "gone" | "unknown";
type WriteDeadline = { readonly aborted: boolean; check(): void; publish(): void };
type Observe = (pid: number, start: string) => IdentityState | Promise<IdentityState>;

class JournalWriteError extends RunnerError {
  constructor(readonly renamed: boolean) {
    super("upstream", "The runner could not persist its process journal.");
  }
}

const JOURNAL_WRITE_MS = 5_000;
const JOURNAL_LIMIT = 4 * 1024 * 1024;
const HANDOFF_LIMIT = 4 * 1024;
const sha256 = (contents: Buffer) => createHash("sha256").update(contents).digest("hex");
const ISSUE = /^iss_[0-9A-Za-z]{1,64}$/u;
const RECOVERY_GUIDANCE = {
  recovery_receipt_check_required:
    "After stopping the runner, check the recovery receipt: if present, retry normal startup with init; if absent, repeat documented offline recovery.",
  recovery_startup_retry:
    "Retry normal startup of the current runner with init; the recovery receipt was not claimed.",
  recovery_receipt_not_regular:
    "The recovery receipt path contains a non-regular entry. Inspect it offline before recovery.",
  recovery_bundle_cleanup_required:
    "Reconcile unresolved bundle storage offline before recovering process coverage.",
  offline_recovery_required:
    "Repeat the documented offline runner recovery, then start the current runner normally with init.",
  recovery_storage_check_required:
    "Wait for pending storage checks or resolve storage errors before repeating offline recovery.",
} as const;
type RecoveryGuidance = keyof typeof RECOVERY_GUIDANCE;
const isRecoveryStorageError = (code: string | undefined) =>
  code !== undefined && ["EACCES", "EPERM", "EIO", "EROFS"].includes(code);

function validEntry(value: unknown): value is TrackedProcess {
  if (value === null || typeof value !== "object") return false;
  const row = value as Partial<TrackedProcess>;
  return (
    (Object.hasOwn(row, "registrationPending")
      ? Object.keys(row).length === 6 && row.registrationPending === true
      : Object.keys(row).length === 5) &&
    typeof row.pid === "number" &&
    Number.isSafeInteger(row.pid) &&
    row.pid > 1 &&
    typeof row.start === "string" &&
    /^\d{1,24}$/u.test(row.start) &&
    isSessionId(row.session) &&
    typeof row.issue === "string" &&
    ISSUE.test(row.issue) &&
    (row.generation === null || isGeneration(row.generation))
  );
}

/** The runner's private journal is outside issue worktrees. It contains process IDs only. */
export class TrackedProcessJournal {
  private readonly root: string;
  private readonly directory: string;
  private readonly file: string;
  private readonly recoveryMarker: string;
  private readonly recoveryHandoff: string;
  private rows = new Map<number, TrackedProcess>();
  private tail: Promise<unknown> = Promise.resolve();
  private needsArchive = false;
  private readonly dirtySessions = new Set<string>();
  private readonly pendingAdds = new Map<string, number>();
  private intents = new Map<string, StartIntent>();
  private pendingWrites = 0;
  private writeFailed = false;
  private stalledWrite = false;
  private restoredCoverage = true;
  private recoveryBlocked = false;
  private startupCleanup: "idle" | "pending" | "failed" = "idle";
  private incompleteEmptyJournal = false;
  private recoveryGuidance: RecoveryGuidance | undefined;
  private missingReceiptStorageCheck: Promise<void> | undefined;

  private adviseRecovery(code: RecoveryGuidance) {
    if (this.recoveryGuidance === code) return;
    this.recoveryGuidance = code;
    this.warn(`Roll-forward recovery (${code}): ${RECOVERY_GUIDANCE[code]}`);
  }

  health(includeRecovery = true) {
    const write = this.writeFailed ? "failed" : this.pendingWrites > 0 ? "pending" : "idle";
    const cleanup = this.startupCleanup;
    const recovery = includeRecovery ? this.recoveryGuidance : undefined;
    return write === "idle" && cleanup === "idle" && recovery === undefined
      ? undefined
      : { write, cleanup, ...(recovery === undefined ? {} : { recovery }) };
  }

  canConfirmRuntimeAbsence() {
    return this.restoredCoverage && !this.recoveryBlocked && !this.stalledWrite;
  }

  recoveredIntents(): ReadonlyArray<StartIntent> {
    return [...this.intents.values()];
  }

  constructor(
    root: string,
    private readonly boot = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim(),
    private readonly namespace = String(statSync("/proc/self/ns/pid", { bigint: true }).ino),
    private readonly warn = (message: string) => console.warn(message),
    private readonly limit = JOURNAL_LIMIT,
    private readonly writeTimeoutMs = JOURNAL_WRITE_MS,
    private readonly now = () => performance.now(),
  ) {
    this.root = path.resolve(root);
    this.directory = path.join(this.root, ".runner-processes");
    this.file = path.join(this.directory, "tracked.json");
    this.recoveryMarker = path.join(this.directory, "coverage-recovery.pending");
    this.recoveryHandoff = path.join(this.directory, "coverage-recovery.handoff");
  }

  workspace(issue: string) {
    return path.join(this.root, "issues", issue, "work");
  }

  private serial<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.tail.then(operation);
    this.tail = next.catch(() => {});
    return next;
  }

  afterWritesDrain(task: () => Promise<void>): Promise<void> {
    return this.tail.then(task);
  }

  private write<T>(operation: (deadline: WriteDeadline) => Promise<T>): Promise<T> {
    const timeout = () => new RunnerError("timeout", "The runner process journal write timed out.");
    if (this.stalledWrite) return Promise.reject(timeout());
    const controller = new AbortController();
    const { signal } = controller;
    const expiresAt = this.now() + this.writeTimeoutMs;
    let active = false;
    let published = false;
    this.pendingWrites++;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let expire = () => {};
    const deadline = new Promise<never>((_, reject) => {
      expire = () => {
        if (published || signal.aborted) return;
        const failure = timeout();
        this.writeFailed = true;
        if (active) this.stalledWrite = true;
        controller.abort(failure);
        reject(failure);
      };
      timer = setTimeout(expire, this.writeTimeoutMs);
    });
    const check: WriteDeadline = {
      get aborted() {
        return signal.aborted;
      },
      check: () => {
        if (this.now() >= expiresAt) expire();
        signal.throwIfAborted();
      },
      publish: () => {
        check.check();
        // Once the journal publishes a durable result, no later scheduling
        // delay can turn that committed result into a rejected registration.
        published = true;
        clearTimeout(timer);
      },
    };
    const drained = this.serial(async () => {
      check.check();
      active = true;
      try {
        const value = await operation(check);
        if (!published) check.check();
        return value;
      } catch (error) {
        this.writeFailed = true;
        throw error;
      } finally {
        if (signal.aborted) this.stalledWrite = false;
      }
    });
    // Keep the physical operation on the serial tail even after the caller has
    // timed out. In-flight filesystem calls cannot be canceled safely.
    return Promise.race([drained, deadline]).finally(() => {
      clearTimeout(timer);
      this.pendingWrites--;
    });
  }

  private async checkDirectory(create: boolean) {
    if (create) {
      await mkdir(this.root, { recursive: true, mode: 0o700 });
      await mkdir(this.directory, { mode: 0o700 }).catch((error: unknown) => {
        if (errorCode(error) !== "EEXIST") throw error;
      });
    }
    const directory = await lstat(this.directory);
    const uid = process.geteuid?.();
    if (
      !directory.isDirectory() ||
      (uid !== undefined && (directory.mode & 0o077) !== 0) ||
      (uid !== undefined && directory.uid !== uid)
    )
      throw new Error("Unsafe journal directory.");
  }

  private async initializeFreshJournal(): Promise<void> {
    // Only the exclusive creation of the root proves first use. An existing
    // empty directory might be an old volume whose journal was lost.
    await mkdir(path.dirname(this.root), { recursive: true, mode: 0o700 });
    await mkdir(this.root, { mode: 0o700 });
    await this.write(async (signal) => {
      this.restoredCoverage = true;
      await this.commit(new Map(), new Map(), new Set(), signal);
    });
    if (process.platform !== "win32") {
      const fd = await open(
        this.root,
        constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
      );
      try {
        await fd.sync();
      } finally {
        await fd.close();
      }
    }
  }

  restore(observe: Observe): Promise<TrackedProcess[]> {
    let missing = false;
    return this.serial(async () => {
      this.incompleteEmptyJournal = false;
      let entries: unknown[];
      let intentions: unknown[];
      try {
        await this.checkDirectory(false);
        this.recoveryBlocked = await lstat(this.recoveryMarker).then(
          () => true,
          (error: unknown) => {
            if (errorCode(error) === "ENOENT") return false;
            throw error;
          },
        );
        if (this.recoveryBlocked) {
          this.restoredCoverage = false;
          return [];
        }
        const file = await open(
          this.file,
          constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
        );
        try {
          const info = await file.stat();
          const uid = process.geteuid?.();
          if (
            !info.isFile() ||
            info.size > this.limit ||
            (uid !== undefined && (info.mode & 0o077) !== 0) ||
            (uid !== undefined && info.uid !== uid)
          )
            throw new Error("Unsafe journal file.");
          const content = Buffer.alloc(info.size + 1);
          let offset = 0;
          while (offset < content.length) {
            const { bytesRead } = await file.read(content, offset, content.length - offset, offset);
            if (!bytesRead) break;
            offset += bytesRead;
          }
          if (offset !== info.size) throw new Error("Process journal changed while reading.");
          const document: unknown = JSON.parse(content.subarray(0, offset).toString("utf8"));
          if (document === null || typeof document !== "object")
            throw new Error("Invalid journal.");
          const body = document as {
            version?: unknown;
            boot?: unknown;
            namespace?: unknown;
            entries?: unknown;
            intents?: unknown;
            incompleteCoverage?: unknown;
          };
          if (
            body.version !== 1 ||
            typeof body.boot !== "string" ||
            typeof body.namespace !== "string" ||
            !Array.isArray(body.entries) ||
            (body.incompleteCoverage !== undefined && body.incompleteCoverage !== true) ||
            (body.intents !== undefined && !Array.isArray(body.intents))
          )
            throw new Error("Invalid journal.");
          this.incompleteEmptyJournal =
            body.incompleteCoverage === true &&
            body.entries.length === 0 &&
            (body.intents === undefined || body.intents.length === 0);
          if (body.boot !== this.boot || body.namespace !== this.namespace) {
            this.restoredCoverage = false;
            this.warn(
              "The runner process journal belongs to another boot or PID namespace; its entries were discarded.",
            );
            return [];
          }
          if (body.incompleteCoverage === true) this.restoredCoverage = false;
          entries = body.entries;
          intentions = body.intents ?? [];
        } finally {
          await file.close();
        }
      } catch (error) {
        this.restoredCoverage = false;
        if (errorCode(error) === "ENOENT") {
          missing = true;
        } else {
          this.needsArchive = true;
          this.warn(
            "The runner process journal could not be read; starting with no restored entries.",
          );
        }
        return [];
      }
      for (const value of intentions) {
        if (validIntent(value) && !this.intents.has(value.id)) this.intents.set(value.id, value);
        else {
          this.needsArchive = true;
          this.warn(
            "A malformed runner start intent was found; the original file will be preserved.",
          );
        }
      }
      if (this.needsArchive) this.restoredCoverage = false;
      if (this.intents.size > 0)
        this.warn("The runner fenced workspaces with unresolved command start intents.");
      const owners = new Map<string, string>();
      const keep = new Map<number, TrackedProcess>();
      const live: TrackedProcess[] = [];
      let discarded = false;
      let unknown = false;
      for (const entry of entries) {
        if (
          !validEntry(entry) ||
          this.rows.has(entry.pid) ||
          (owners.has(entry.session) && owners.get(entry.session) !== entry.issue)
        ) {
          this.needsArchive = true;
          this.restoredCoverage = false;
          this.warn(
            "The runner found a malformed process journal entry; the original file will be preserved.",
          );
          continue;
        }
        owners.set(entry.session, entry.issue);
        this.rows.set(entry.pid, entry);
        const state = await observe(entry.pid, entry.start);
        if (state === "gone") {
          discarded = true;
          continue;
        }
        keep.set(entry.pid, entry);
        // Unknown entries remain as no-signal verification fences until
        // their exact identity can be established (or absence confirmed).
        if (state === "unknown") unknown = true;
        live.push(entry);
      }
      if (unknown)
        this.warn("The runner retained process journal entries with unknown identities.");
      if (discarded) {
        this.warn("The runner discarded stale process journal entries.");
        for (const [pid, row] of this.rows) {
          if (!keep.has(pid)) this.dirtySessions.add(row.session);
        }
        // Publish the classified in-memory rows before starting the rewrite.
        // Protected reads and unrelated no-op cleanup don't need this write.
        this.rows = keep;
        this.startupCleanup = "pending";
        void this.write((signal) =>
          this.commit(this.rows, this.intents, new Set(this.dirtySessions), signal),
        ).then(
          () => {
            this.startupCleanup = "idle";
          },
          () => {
            this.startupCleanup = "failed";
            this.warn("The runner could not rewrite its pruned process journal.");
          },
        );
      }
      return live;
    }).then(async (restored) => {
      if (!missing) return restored;
      try {
        await this.initializeFreshJournal();
      } catch {
        this.restoredCoverage = false;
        this.warn(
          "The runner journal is missing on an unverified root; process absence remains unknown.",
        );
      }
      return restored;
    });
  }

  private async syncJournalDirectory() {
    const fd = await open(
      this.directory,
      constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
    );
    try {
      await fd.sync();
    } finally {
      await fd.close();
    }
  }

  private async readCoverageFile(file: string, limit: number) {
    const fd = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const before = await fd.stat({ bigint: true });
      const uid = process.geteuid?.();
      if (
        !before.isFile() ||
        before.nlink !== 1n ||
        before.size > BigInt(limit) ||
        (uid !== undefined && (before.uid !== BigInt(uid) || (before.mode & 0o077n) !== 0n))
      )
        throw new Error("Unsafe coverage evidence.");
      const bytes = Buffer.alloc(Number(before.size) + 1);
      let offset = 0;
      while (offset < bytes.length) {
        const { bytesRead } = await fd.read(bytes, offset, bytes.length - offset, offset);
        if (bytesRead === 0) break;
        offset += bytesRead;
      }
      const after = await fd.stat({ bigint: true });
      if (BigInt(offset) !== before.size || before.ctimeNs !== after.ctimeNs)
        throw new Error("Coverage evidence changed while reading.");
      return {
        bytes: bytes.subarray(0, offset),
        identity: `${before.dev}:${before.ino}:${before.ctimeNs}`,
      };
    } finally {
      await fd.close();
    }
  }

  private async requireRecoveryMarkerAbsent() {
    await lstat(this.recoveryMarker).then(
      () => {
        throw new Error("Coverage recovery is still pending.");
      },
      (error: unknown) => {
        if (errorCode(error) !== "ENOENT") throw error;
      },
    );
  }

  private async persistRecoveryMarker() {
    const marker = await open(this.recoveryMarker, "wx", 0o600).catch((error: unknown) => {
      if (errorCode(error) === "EEXIST") return undefined;
      throw error;
    });
    if (marker !== undefined) {
      try {
        await marker.sync();
      } finally {
        await marker.close();
      }
    }
    await this.syncJournalDirectory();
  }

  private async checkedHandoffDirectory() {
    const root = await lstat(this.root);
    if (!root.isDirectory()) throw new Error("Unsafe coverage root.");
    await this.checkDirectory(false);
  }

  private async publishRecoveryHandoff(onPublished: () => void) {
    await this.checkedHandoffDirectory();
    const journal = await this.readCoverageFile(this.file, this.limit);
    if (journal.bytes.toString("utf8") !== this.serialize(new Map(), new Map(), undefined, false))
      throw new Error("The recovered journal is not the expected empty journal.");
    const record = JSON.stringify({
      version: 1,
      nonce: randomUUID(),
      boot: this.boot,
      namespace: this.namespace,
      hash: sha256(journal.bytes),
      identity: journal.identity,
    });
    const staged = path.join(this.directory, `${randomUUID()}.handoff.tmp`);
    try {
      const fd = await open(staged, "wx", 0o600);
      try {
        await fd.writeFile(record);
        await fd.sync();
      } finally {
        await fd.close();
      }
      await rename(staged, this.recoveryHandoff);
      onPublished();
      await this.syncJournalDirectory();
    } catch (error) {
      await rm(staged, { force: true }).catch(() => {});
      await this.syncJournalDirectory().catch(() => {});
      throw error;
    }
  }

  private async requireRegularReceipt() {
    const receipt = await lstat(this.recoveryHandoff).catch((error: unknown) => {
      if (errorCode(error) === "ENOENT") return undefined;
      throw error;
    });
    if (receipt !== undefined && !receipt.isFile())
      throw new RunnerError(
        "conflict",
        `recovery_receipt_not_regular: ${RECOVERY_GUIDANCE.recovery_receipt_not_regular}`,
      );
    return receipt !== undefined;
  }

  private checkMissingReceiptStorage() {
    if (this.missingReceiptStorageCheck !== undefined) return;
    // This is diagnostics only: a clear store is not proof of process absence.
    // A stalled filesystem read must not hold the tracking/startup barrier.
    this.adviseRecovery("recovery_storage_check_required");
    this.missingReceiptStorageCheck = this.checkedHandoffDirectory()
      .then(() => canRecoverBundleCoverage(this.root, true, "diagnostic"))
      .then(async (clear) => {
        // A lost root or journal directory is not an absent bundle child.
        await this.checkedHandoffDirectory();
        return clear;
      })
      .then((clear) => {
        if (!this.recoveryBlocked && !this.canConfirmRuntimeAbsence())
          this.adviseRecovery(
            clear ? "offline_recovery_required" : "recovery_bundle_cleanup_required",
          );
      })
      .catch(() => {
        // Pending and failed checks both require storage verification first.
      })
      .finally(() => {
        this.missingReceiptStorageCheck = undefined;
      });
  }

  /** Only the next normal, initialized runner may bind a verified empty journal. */
  async consumeRecoveryHandoff() {
    if (this.canConfirmRuntimeAbsence() || this.recoveryBlocked) return;
    let unlinkStarted = false;
    let claimed = false;
    let storagePhase = false;
    let storageError = false;
    let bundleBlocked = false;
    let bundleCheckFailed = false;
    let nonRegularReceipt = false;
    const checkBundleStorage = async () => {
      bundleBlocked = !(await canRecoverBundleCoverage(this.root, true).catch((error: unknown) => {
        bundleCheckFailed = true;
        throw error;
      }));
      if (bundleBlocked) throw new Error("Unresolved bundle storage.");
    };
    try {
      // Ordinary unverified startup with no handoff is not a failed write.
      const receiptExists = await this.requireRegularReceipt().catch((error: unknown) => {
        nonRegularReceipt = error instanceof RunnerError && error.error.code === "conflict";
        throw error;
      });
      if (!receiptExists) {
        if (this.incompleteEmptyJournal) this.checkMissingReceiptStorage();
        return;
      }
      await this.write(async (deadline) => {
        await this.checkedHandoffDirectory();
        await this.requireRecoveryMarkerAbsent();
        if (this.incompleteEmptyJournal) await checkBundleStorage();
        const { bytes } = await this.readCoverageFile(this.recoveryHandoff, HANDOFF_LIMIT);
        const record: unknown = JSON.parse(bytes.toString("utf8"));
        if (record === null || typeof record !== "object") throw new Error("Invalid handoff.");
        const { version, nonce, boot, namespace, hash, identity } = record as Record<
          string,
          unknown
        >;
        if (
          Object.keys(record).length !== 6 ||
          version !== 1 ||
          !isGeneration(nonce) ||
          boot !== this.boot ||
          typeof namespace !== "string" ||
          namespace === this.namespace ||
          typeof hash !== "string" ||
          !/^[0-9a-f]{64}$/u.test(hash) ||
          typeof identity !== "string"
        )
          throw new Error("Invalid handoff.");
        const offlineJournal = JSON.stringify({
          version: 1,
          boot,
          namespace,
          incompleteCoverage: true,
          entries: [],
        });
        // Accept an existing receipt from the previous version, but bind it to
        // the exact bytes, identity, boot and namespace just like current receipts.
        const legacyJournal = JSON.stringify({ version: 1, boot, namespace, entries: [] });
        const verifyJournal = async () => {
          try {
            await this.requireRecoveryMarkerAbsent();
            const journal = await this.readCoverageFile(this.file, this.limit);
            if (
              journal.identity !== identity ||
              sha256(journal.bytes) !== hash ||
              ![offlineJournal, legacyJournal].includes(journal.bytes.toString("utf8"))
            )
              throw new Error("Stale or unsafe handoff.");
            await checkBundleStorage();
          } catch (error) {
            storageError = isRecoveryStorageError(errorCode(error));
            throw error;
          }
        };
        await verifyJournal();
        deadline.check();
        // Only one process can remove the source path. The durable unlink
        // precedes the journal binding, so an interrupted claim cannot be replayed.
        storagePhase = true;
        unlinkStarted = true;
        await unlink(this.recoveryHandoff);
        claimed = true;
        await this.syncJournalDirectory();
        storagePhase = false;
        await verifyJournal();
        deadline.check();
        storagePhase = true;
        await this.commit(new Map(), new Map(), new Set(), deadline, undefined, true);
        this.restoredCoverage = true;
        this.recoveryGuidance = undefined;
      });
    } catch (error) {
      this.restoredCoverage = false;
      const code = errorCode(error);
      const timedOut = error instanceof RunnerError && error.error.code === "timeout";
      if (timedOut && unlinkStarted && !claimed) {
        this.adviseRecovery("recovery_receipt_check_required");
      } else if (nonRegularReceipt) {
        this.adviseRecovery("recovery_receipt_not_regular");
      } else if (
        storageError ||
        bundleCheckFailed ||
        (storagePhase && code !== "ENOENT") ||
        (this.incompleteEmptyJournal && isRecoveryStorageError(code))
      ) {
        this.adviseRecovery("recovery_storage_check_required");
      } else if (bundleBlocked) {
        this.adviseRecovery("recovery_bundle_cleanup_required");
      } else if (!unlinkStarted && timedOut) {
        this.adviseRecovery("recovery_startup_retry");
      } else if (claimed || this.incompleteEmptyJournal) {
        this.adviseRecovery("offline_recovery_required");
      } else if (code !== "ENOENT") {
        this.warn("Runner recovery handoff could not be verified.");
      }
    }
  }

  /**
   * Explicit offline operator recovery. Verification must prove a fresh,
   * isolated runtime after the old namespace was stopped; the caller must
   * prevent admission for the whole operation. Preserve the old journal.
   */
  async recoverCoverage(
    confirmed: boolean,
    verifyEmptyNamespace: () => Promise<boolean>,
    publishHandoff = false,
  ) {
    const alreadyVerified = this.canConfirmRuntimeAbsence() && this.intents.size === 0;
    if (!confirmed || alreadyVerified)
      throw new RunnerError("conflict", "Runner process coverage recovery was not verified.");
    const uncertainStorage = !this.canConfirmRuntimeAbsence() || this.intents.size > 0;
    const requireBundleRecoverySafe = async () => {
      if (!(await canRecoverBundleCoverage(this.root, uncertainStorage).catch(() => false)))
        throw new RunnerError(
          "conflict",
          "Unresolved bundle storage requires offline reconciliation before runner recovery.",
        );
    };
    this.recoveryBlocked = true;
    let publishedNewHandoff = false;
    let removedMarker = false;
    try {
      await this.checkDirectory(true);
      await this.checkedHandoffDirectory();
      await this.requireRegularReceipt();
      await this.persistRecoveryMarker();
      if (!(await verifyEmptyNamespace()))
        throw new RunnerError("conflict", "Runner process coverage recovery was not verified.");
      await requireBundleRecoverySafe();
      await this.write(async (deadline) => {
        if (!(await verifyEmptyNamespace()))
          throw new RunnerError("conflict", "Process coverage recovery lost verification.");
        await requireBundleRecoverySafe();
        this.needsArchive = true;
        // Offline proof is not complete coverage. Even with the receipt gone,
        // preflight must distinguish this journal from a finished normal startup.
        this.restoredCoverage = !publishHandoff;
        await this.commit(new Map(), new Map(), new Set(this.dirtySessions), deadline);
      });
      if (publishHandoff)
        await this.publishRecoveryHandoff(() => {
          publishedNewHandoff = true;
        });
      await unlink(this.recoveryMarker);
      removedMarker = true;
      await this.syncJournalDirectory();
      this.recoveryBlocked = false;
      this.recoveryGuidance = undefined;
    } catch (error) {
      this.restoredCoverage = false;
      // Never remove the prior receipt on a pre-publication failure. Once
      // replaced, retire only this attempt's receipt before re-latching the fence.
      if (publishedNewHandoff) {
        try {
          await rm(this.recoveryHandoff, { force: true });
          await this.syncJournalDirectory();
        } catch {
          this.warn("Runner recovery could not durably retire its failed handoff.");
        }
      }
      if (removedMarker) await this.persistRecoveryMarker().catch(() => {});
      throw error;
    }
  }

  /** A timed-out caller will not launch; wait for the real write before repairing disk. */
  private repairUnlaunchedAfterDrain(affected: ReadonlySet<string>): void {
    void this.afterWritesDrain(() =>
      this.write((signal) => this.commit(this.rows, this.intents, affected, signal)),
    ).catch(() => {
      this.warn("The runner could not clear a never-executed command start intent.");
    });
  }

  begin(
    session: string,
    workspace: string,
    generation: string | null,
    observe: Observe,
  ): Promise<string> {
    return this.write(async (signal) => {
      const issue = path.relative(this.root, workspace).split(path.sep)[1];
      const entry = { id: randomUUID(), session, issue, generation };
      if (!validIntent(entry) || workspace !== this.workspace(entry.issue))
        throw new RunnerError("upstream", "The runner could not scope the process journal intent.");
      const intents = new Map(this.intents).set(entry.id, entry);
      const rows = await this.fit(new Map(this.rows), intents, observe);
      const affected = new Set([session]);
      try {
        await this.commit(rows, intents, affected, signal);
      } catch (error) {
        if (error instanceof JournalWriteError && signal.aborted) {
          this.repairUnlaunchedAfterDrain(affected);
        } else if (error instanceof JournalWriteError && error.renamed) {
          // No command can launch after a failed durability barrier. Rewrite
          // the last confirmed state, keeping all independently owned intents.
          try {
            await this.commit(this.rows, this.intents, affected, signal);
          } catch {
            if (signal.aborted) this.repairUnlaunchedAfterDrain(affected);
            else this.warn("The runner could not clear a never-executed command start intent.");
          }
        }
        throw error;
      }
      return entry.id;
    });
  }

  cancelIntent(id: string | undefined): Promise<void> {
    if (id === undefined) return Promise.resolve();
    return this.write(async (signal) => {
      const intent = this.intents.get(id);
      if (intent === undefined) return;
      const intents = new Map(this.intents);
      intents.delete(id);
      await this.commit(this.rows, intents, new Set([intent.session]), signal);
    });
  }

  record(
    session: string,
    workspace: string,
    pid: number,
    start: string,
    generation: string | null,
    observe: Observe,
    intentId?: string,
  ): Promise<void> {
    this.pendingAdds.set(session, (this.pendingAdds.get(session) ?? 0) + 1);
    return this.write(async (signal) => {
      const issue = path.relative(this.root, workspace).split(path.sep)[1];
      const entry = { pid, start, session, issue, generation };
      if (!validEntry(entry) || workspace !== this.workspace(entry.issue))
        throw new RunnerError("upstream", "The runner could not scope the process journal entry.");
      const intents = new Map(this.intents);
      if (intentId !== undefined) {
        const intent = intents.get(intentId);
        if (
          intent?.session !== session ||
          intent.issue !== issue ||
          intent.generation !== generation
        )
          throw new RunnerError(
            "upstream",
            "The runner could not verify the command start intent.",
          );
        intents.delete(intentId);
      }
      const next = await this.fit(
        new Map(this.rows).set(pid, entry),
        intents,
        observe,
        pid,
        intentId === undefined ? undefined : pid,
      );
      await this.commit(
        next,
        intents,
        new Set([session]),
        signal,
        intentId === undefined ? undefined : pid,
      );
    }).finally(() => {
      const count = this.pendingAdds.get(session) ?? 1;
      if (count <= 1) this.pendingAdds.delete(session);
      else this.pendingAdds.set(session, count - 1);
    });
  }

  remove(
    session: string,
    closed?: { pid: number; start: string },
    observe?: Observe,
  ): Promise<void> {
    const matches = (row: TrackedProcess) =>
      row.session === session &&
      (closed === undefined || (row.pid === closed.pid && row.start === closed.start));
    if (
      !this.pendingAdds.has(session) &&
      !this.dirtySessions.has(session) &&
      ![...this.rows.values()].some(matches)
    )
      return Promise.resolve();
    return this.write(async (signal) => {
      const next = new Map(this.rows);
      for (const [pid, row] of next) {
        if (!matches(row)) continue;
        if (observe !== undefined && (await observe(pid, row.start)) !== "gone") {
          if (closed === undefined)
            throw new RunnerError(
              "upstream",
              "A tracked process group is still running or could not be verified.",
            );
          continue;
        }
        next.delete(pid);
      }
      if (next.size !== this.rows.size || this.dirtySessions.has(session))
        await this.commit(next, this.intents, new Set([session]), signal);
    });
  }

  private async fit(
    rows: Map<number, TrackedProcess>,
    intents: ReadonlyMap<string, StartIntent>,
    observe: Observe,
    exclude?: number,
    registering?: number,
  ) {
    if (Buffer.byteLength(this.serialize(rows, intents, registering)) > this.limit) {
      for (const [key, row] of rows) {
        if (key !== exclude && (await observe(row.pid, row.start)) === "gone") rows.delete(key);
      }
    }
    return rows;
  }

  private serialize(
    rows: ReadonlyMap<number, TrackedProcess>,
    intents: ReadonlyMap<string, StartIntent>,
    registering?: number,
    completeCoverage = this.restoredCoverage,
  ) {
    return JSON.stringify({
      version: 1,
      boot: this.boot,
      namespace: this.namespace,
      ...(!completeCoverage ? { incompleteCoverage: true } : {}),
      // The renamed file may survive a crash before directory sync and
      // acceptance. Such a row restores as a failed-start fence until absent.
      entries: [...rows.values()].map((row) =>
        row.pid === registering ? { ...row, registrationPending: true } : row,
      ),
      ...(intents.size ? { intents: [...intents.values()] } : {}),
    });
  }

  private async commit(
    next: Map<number, TrackedProcess>,
    intents: Map<string, StartIntent>,
    affected: ReadonlySet<string>,
    deadline: WriteDeadline,
    registering?: number,
    completeCoverage = this.restoredCoverage,
  ) {
    let temporary: string | undefined;
    let renamed = false;
    try {
      deadline.check();
      const contents = this.serialize(next, intents, registering, completeCoverage);
      if (Buffer.byteLength(contents) > this.limit) throw new Error("Runner journal is full.");
      await this.checkDirectory(true);
      deadline.check();
      if (this.needsArchive) {
        await link(
          this.file,
          path.join(this.directory, `tracked.unreadable-${randomUUID()}.json`),
        ).catch((error: unknown) => {
          if (errorCode(error) !== "ENOENT") throw error;
        });
        this.needsArchive = false;
        this.warn(
          "The runner preserved the unreadable process journal before writing new entries.",
        );
      }
      deadline.check();
      const candidate = path.join(this.directory, `${randomUUID()}.tmp`);
      const fd = await open(candidate, "wx", 0o600);
      temporary = candidate;
      try {
        deadline.check();
        await fd.writeFile(contents);
        deadline.check();
        await fd.sync();
      } finally {
        await fd.close();
      }
      deadline.check();
      await rename(temporary, this.file);
      renamed = true;
      temporary = undefined;
      if (process.platform !== "win32") {
        const directory = await open(
          this.directory,
          constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
        );
        try {
          await directory.sync();
        } finally {
          await directory.close();
        }
      }
      deadline.publish();
      this.rows = next;
      this.intents = intents;
      this.dirtySessions.clear();
      this.writeFailed = false;
      this.startupCleanup = "idle";
    } catch {
      // Keep prior rows until a complete commit. If rename succeeded but
      // directory sync failed, the next write must reconcile the disk.
      for (const session of affected) this.dirtySessions.add(session);
      throw new JournalWriteError(renamed);
    } finally {
      if (temporary !== undefined) {
        await rm(temporary, { force: true }).catch(() => {
          this.warn("The runner could not clear a temporary process journal file.");
        });
      }
    }
  }
}
