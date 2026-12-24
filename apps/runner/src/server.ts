// Commands that can run arbitrary code (such as node or pnpm) give a Worker
// control within the runner container. Deploy it without model or repository
// keys and with networking closed by default. The token limits requests
// from other containers; it does not provide isolation inside this container.
import { createHash, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, RequestListener, ServerResponse } from "node:http";
import { bundleStartupSweep } from "./bundle-storage.js";
import {
  BUNDLE_TYPE,
  CHECKPOINT_APPLY,
  CHECKPOINT_BUNDLE,
  CHECKPOINT_INSPECT,
  EXPORT_BUNDLE,
  IMPORT_BUNDLE,
  importWorkspaceCheckpoint,
  PREPARE_BUNDLE,
  prepareWorkspaceBundle,
  privateBundle,
  receiveBundle,
  useWorkspaceCheckpoint,
  verifyBundleWorkspace,
  workspaceBundle,
} from "./bundles.js";
import { type CommandRule, startCommand } from "./commands.js";
import { RunnerError, type RunnerErrorCode } from "./errors.js";
import {
  deleteFile,
  editFile,
  listDir,
  readFile,
  searchCode,
  withinSearchDeadline,
  writeFile,
} from "./files.js";
import {
  CANCEL_PREPARATION,
  GUARDED_PREPARE,
  GUARDED_REMOVE,
  INSPECT_INTERRUPTED_PREPARATION,
  isRunnerSessionId,
  PREPARATION_STATUS,
  SEAL_INTERRUPTED_PREPARATION,
  TERMINATION_STATUS,
  VERIFY_PREPARATION_SEAL,
  validateGeneration,
} from "./generation.js";
import { gitCommit, gitDiff, gitLog, gitStatus } from "./git-tools.js";
import type { ProcessTracker } from "./processes.js";
import { validateSha, type Workspaces } from "./workspaces.js";

export interface RunnerHandlerOptions {
  workspaces: Workspaces;
  tracker: ProcessTracker;
  token: string;
  readToken?: string;
  commandPath?: string;
  runtimePid?: number;
  bundleUnpackDeadlines?: { timeoutMs?: number; stopTimeoutMs?: number };
  scheduleBundleExportDeadline?: (expire: () => void) => () => void;
}

const TOOLS = [
  "read_file",
  "write_file",
  "edit_file",
  "delete_file",
  "list_dir",
  "search_code",
  "run_command",
  "git_status",
  "git_diff",
  "git_commit",
  "git_log",
] as const;
export type RunnerTool = (typeof TOOLS)[number];
const tools = new Set<string>(TOOLS);
const readTools = new Set<RunnerTool>([
  "read_file",
  "list_dir",
  "search_code",
  "git_status",
  "git_diff",
  "git_log",
]);

const paths = new Set([
  "/v1/health",
  "/v1/workspaces/write-ready",
  CHECKPOINT_APPLY,
  CHECKPOINT_BUNDLE,
  CHECKPOINT_INSPECT,
  IMPORT_BUNDLE,
  PREPARE_BUNDLE,
  EXPORT_BUNDLE,
  "/v1/repos/ensure",
  GUARDED_PREPARE,
  "/v1/workspaces/status",
  "/v1/workspaces/discard",
  "/v1/workspaces/reset",
  "/v1/workspaces/commits",
  "/v1/workspaces/remove",
  GUARDED_REMOVE,
  CANCEL_PREPARATION,
  INSPECT_INTERRUPTED_PREPARATION,
  PREPARATION_STATUS,
  SEAL_INTERRUPTED_PREPARATION,
  TERMINATION_STATUS,
  VERIFY_PREPARATION_SEAL,
  "/v1/sessions/stop",
]);

const statusFor: Record<RunnerErrorCode, number> = {
  invalid_input: 400,
  not_found: 404,
  forbidden: 403,
  conflict: 409,
  limit: 413,
  timeout: 504,
  upstream: 502,
  absence_unverified: 409,
  cleanup_failed: 502,
  bundle_init_required: 403,
};
const bodyLimit = 2 * 1024 * 1024;

type Fields = Record<string, unknown>;

function invalid(): never {
  throw new RunnerError("invalid_input", "The request body is invalid.");
}

function fields(input: unknown): Fields {
  if (typeof input !== "object" || input === null || Array.isArray(input)) return invalid();
  return input as Fields;
}

function requiredString(value: unknown): string {
  return typeof value === "string" ? value : invalid();
}

function optionalString(value: unknown): string | undefined {
  return value === undefined ? undefined : requiredString(value);
}

function optionalNumber(value: unknown): number | undefined {
  return value === undefined || typeof value === "number" ? value : invalid();
}

function optionalBoolean(value: unknown): boolean | undefined {
  return value === undefined || typeof value === "boolean" ? value : invalid();
}

function strings(value: unknown): string[] {
  if (!Array.isArray(value)) return invalid();
  return value.map(requiredString);
}

function optionalStrings(value: unknown): string[] | undefined {
  return value === undefined ? undefined : strings(value);
}

function sessionId(value: unknown): string {
  if (!isRunnerSessionId(value)) return invalid();
  return value;
}

function commandRules(value: unknown): CommandRule[] {
  if (!Array.isArray(value)) return invalid();
  return value.map((item: unknown) => {
    const rule = fields(item);
    const program = requiredString(rule.program);
    if (!program) return invalid();
    return { program, argsPrefix: optionalStrings(rule.argsPrefix) };
  });
}

function digest(value: string): Buffer {
  return createHash("sha256").update(value).digest();
}

function tooLarge(): never {
  throw new RunnerError("limit", "The request body exceeds 2 MiB.");
}

async function readBody(req: IncomingMessage): Promise<Fields> {
  const rawLength = req.headers["content-length"];
  if (rawLength !== undefined && Number(rawLength) > bodyLimit) return tooLarge();
  const contentType = req.headers["content-type"]?.split(";", 1)[0]?.trim().toLowerCase();
  if (contentType !== "application/json") return invalid();

  const chunks: Buffer[] = [];
  let bytes = 0;
  // Keep the socket usable long enough to send a 413 when a chunked body
  // exceeds the limit. The error response closes it instead of draining it.
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    const buffer: Buffer = chunk;
    bytes += buffer.length;
    if (bytes > bodyLimit) return tooLarge();
    chunks.push(buffer);
  }

  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, bytes));
    return fields(JSON.parse(text));
  } catch {
    return invalid();
  }
}

const BUNDLE_EXPORT_WRITE_TIMEOUT_MS = 30_000;
const scheduleExportDeadline = (expire: () => void) => {
  const timer = setTimeout(expire, BUNDLE_EXPORT_WRITE_TIMEOUT_MS);
  return () => clearTimeout(timer);
};

function send(res: ServerResponse, status: number, body: unknown) {
  if (res.destroyed) return;
  const json = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(json);
}

/** Check only; the caller holds the same issue queue as command admission. */
export async function requireCompatibilityCleanup(
  workspaces: Pick<Workspaces, "compatibilityCleanupOwner">,
  tracker: Pick<ProcessTracker, "requirePreparationTermination" | "requireStoppedWorkspaceGroups">,
  issueId: string,
  worktree: string,
) {
  const owner = await workspaces.compatibilityCleanupOwner(issueId);
  if (owner !== null) {
    await tracker.requirePreparationTermination(owner.sessionId, worktree, owner.generation);
  }
  await tracker.requireStoppedWorkspaceGroups(worktree);
}

export function createRunnerHandler({
  workspaces,
  tracker,
  token,
  readToken,
  commandPath,
  scheduleBundleExportDeadline = scheduleExportDeadline,
  bundleUnpackDeadlines,
  runtimePid = process.pid,
}: RunnerHandlerOptions): RequestListener {
  const bundleInitRequired = runtimePid === 1;
  if (bundleInitRequired) console.warn("Runner startup: bundle_init_required.");
  const bundleStorageReady = workspaces.withBundleStorage(async (root) => {
    await tracker.ready;
    const sweep = await bundleStartupSweep(root, () => tracker.bundleStorageState());
    tracker.onBundleFenceReleased(sweep);
    await sweep();
  });
  const admittedBundles = { import: 0, export: 0 };
  const expectedToken = digest(token);
  const readDigest = readToken ? digest(readToken) : undefined;
  if (readDigest !== undefined && timingSafeEqual(expectedToken, readDigest)) {
    throw new Error("COW_RUNNER_READ_TOKEN must differ from COW_RUNNER_TOKEN.");
  }
  const queues = new Map<string, Promise<unknown>>();
  const removing = new Set<string>();
  const pendingUploads = new Map<string, Set<{ removalRequested: boolean }>>();
  const pendingTools = new Map<string, Set<{ removed: boolean }>>();
  const runningChildren = new Map<string, number>();

  const runnerUnpackOptions = (work: string, session: string, generation?: string) => ({
    ...bundleUnpackDeadlines,
    beginUnpack: () => tracker.beginCommand(session, work, generation ?? null),
    settleUnpack: (intent: string | undefined) => tracker.cancelCommandStart(intent),
    unpackScope: { session, workspace: work },
    fenceUnverifiedGroup: (pid: number, intent: string | undefined, cleanup: () => Promise<void>) =>
      tracker.fenceUnverifiedBundleGroup(work, session, pid, intent, cleanup),
  });

  async function requireUnsealedPreparation(issueId: string, session: string) {
    if (await workspaces.isPreparationSealed(issueId, session))
      throw new RunnerError("conflict", "The preparation session was already retired.");
  }

  async function requireBundleProcessCoverage() {
    await tracker.ready.catch(() => {});
    if (!tracker.canConfirmRuntimeAbsence())
      throw new RunnerError("absence_unverified", "The runner cannot verify process coverage.");
  }

  function trackCommand(issueId: string, closed: Promise<void>) {
    runningChildren.set(issueId, (runningChildren.get(issueId) ?? 0) + 1);
    void closed.then(() => {
      const pending = runningChildren.get(issueId) ?? 0;
      if (pending > 1) runningChildren.set(issueId, pending - 1);
      else runningChildren.delete(issueId);
    });
  }

  function requireNotRemoving(issueId: string) {
    if (removing.has(issueId)) {
      throw new RunnerError("conflict", "The workspace is being removed.");
    }
  }

  function queue<T>(issueId: string, action: () => Promise<T>): Promise<T> {
    const next = (queues.get(issueId) ?? Promise.resolve()).then(action, action);
    queues.set(issueId, next);
    return next.finally(() => {
      if (queues.get(issueId) === next) queues.delete(issueId);
    });
  }

  function invalidatePendingTools(issueId: string) {
    for (const pending of pendingTools.get(issueId) ?? []) pending.removed = true;
  }

  async function callTool(tool: RunnerTool, issueId: string, data: Fields) {
    const admission = { removed: false };
    const pending = pendingTools.get(issueId) ?? new Set();
    pending.add(admission);
    pendingTools.set(issueId, pending);
    try {
      return await runTool(tool, issueId, data, () => {
        if (admission.removed) {
          throw new RunnerError(
            "conflict",
            "The workspace was removed after this tool was admitted.",
          );
        }
      });
    } finally {
      pending.delete(admission);
      if (pending.size === 0) pendingTools.delete(issueId);
    }
  }

  async function runTool(
    tool: RunnerTool,
    issueId: string,
    data: Fields,
    checkAdmission: () => void,
  ) {
    const session = sessionId(data.sessionId);
    const input = fields(data.input);
    const expected = optionalString(data.expectedDetachedHead);
    const generation = optionalString(data.generation);
    const requireOwner = async () => {
      if (generation === undefined) return;
      validateGeneration(generation);
      await workspaces.requireBundleOwner(issueId, generation, session);
    };
    if (expected !== undefined) {
      validateSha(expected);
      if (!readTools.has(tool)) {
        throw new RunnerError("forbidden", "The detached checkout only supports read tools.");
      }
    }
    requireNotRemoving(issueId);
    if (tool === "run_command") {
      // Serialize admission and spawn, but let removal stop a running command
      // without holding the issue queue until natural exit.
      const { completion } = await queue(issueId, async () => {
        checkAdmission();
        requireNotRemoving(issueId);
        await requireOwner();
        const worktree = await workspaces.requireWorktree(
          issueId,
          "The workspace is not prepared.",
        );
        return startCommand(
          {
            sessionId: session,
            worktree,
            home: workspaces.homePath(issueId),
            tracker,
            generation: await workspaces.commandGeneration(issueId),
          },
          { allow: commandRules(data.allow), path: commandPath },
          {
            argv: strings(input.argv),
            cwd: optionalString(input.cwd),
            timeoutMs: optionalNumber(input.timeoutMs),
          },
          (closed) => trackCommand(issueId, closed),
        );
      });
      return { result: await completion };
    }
    const perform = async (checkTime?: () => number) => {
      checkTime?.();
      if (expected === undefined)
        await tracker.requireReconciledWorkspace(workspaces.worktreePath(issueId));
      checkTime?.();
      const work = await workspaces.requireWorktree(issueId, "The workspace is not prepared.");
      checkTime?.();
      switch (tool) {
        case "read_file":
          return readFile(work, {
            path: requiredString(input.path),
            startLine: optionalNumber(input.startLine),
            endLine: optionalNumber(input.endLine),
          });
        case "write_file":
          return writeFile(work, {
            path: requiredString(input.path),
            content: requiredString(input.content),
          });
        case "edit_file":
          return editFile(work, {
            path: requiredString(input.path),
            oldText: requiredString(input.oldText),
            newText: requiredString(input.newText),
          });
        case "delete_file":
          await deleteFile(work, { path: requiredString(input.path) });
          return null;
        case "list_dir":
          return listDir(work, { path: optionalString(input.path) });
        case "search_code":
          return searchCode(
            work,
            {
              query: requiredString(input.query),
              regex: optionalBoolean(input.regex),
              caseSensitive: optionalBoolean(input.caseSensitive),
              path: optionalString(input.path),
              maxResults: optionalNumber(input.maxResults),
            },
            checkTime,
          );
        case "git_status":
          return gitStatus(workspaces, issueId, expected !== undefined);
        case "git_diff":
          return gitDiff(
            workspaces,
            issueId,
            {
              staged: optionalBoolean(input.staged),
              paths: optionalStrings(input.paths),
            },
            expected !== undefined,
          );
        case "git_commit":
          return gitCommit(workspaces, issueId, {
            message: requiredString(input.message),
            paths: optionalStrings(input.paths),
          });
        case "git_log":
          return gitLog(
            workspaces,
            issueId,
            { max: optionalNumber(input.max) },
            expected !== undefined,
          );
      }
    };
    // Operations queued before removal drain; admissions queued behind a
    // confirmed removal cannot silently switch to a newly prepared worktree.
    const queued = (checkTime?: () => number) =>
      queue(issueId, async () => {
        checkAdmission();
        checkTime?.();
        await requireOwner();
        if (expected !== undefined) {
          if (runningChildren.has(issueId)) {
            throw new RunnerError("conflict", "A workspace command is still running.");
          }
          // The check and read share admission with workspace mutations. The only
          // supported provisioner is a trusted operator who does not edit live
          // worktrees outside the runner's queue.
          await tracker.requireStoppedWorkspaceGroups(workspaces.worktreePath(issueId));
          checkTime?.();
          const checkout = await workspaces.status(issueId, true);
          if (checkout.branch !== null || checkout.head !== expected || !checkout.clean) {
            throw new RunnerError(
              "conflict",
              "The exact clean detached checkout is not available.",
            );
          }
        }
        const result = await perform(checkTime);
        return expected === undefined ? { result } : { result, detachedHead: expected };
      });
    // The response deadline is outside the queue. An already pending filesystem
    // operation still drains before another operation may mutate the workspace.
    return tool === "search_code" ? withinSearchDeadline(queued) : queued();
  }

  async function dispatch(path: string, data: Fields, tool?: RunnerTool): Promise<unknown> {
    const issueId = requiredString(data.issueId);
    // Validate the identifier before using it as a queue key.
    const work = workspaces.worktreePath(issueId);
    if (tool !== undefined) return callTool(tool, issueId, data);
    switch (path) {
      case "/v1/repos/ensure": {
        const format = data.objectFormat;
        if (format !== "sha1" && format !== "sha256") return invalid();
        return queue(issueId, async () => {
          await tracker.requireReconciledWorkspace(work);
          return { path: await workspaces.ensureRepo(issueId, format) };
        });
      }
      case GUARDED_PREPARE: {
        const branch = requiredString(data.branch);
        const start = requiredString(data.start);
        const session = sessionId(data.sessionId);
        return queue(issueId, async () => {
          await tracker.requireReconciledWorkspace(work);
          tracker.requireWorkspaceAdmission(work);
          await requireUnsealedPreparation(issueId, session);
          return workspaces.prepareBranch({ issueId, sessionId: session, branch, start });
        });
      }
      case "/v1/workspaces/status": {
        if (data.attestIndex !== undefined && typeof data.attestIndex !== "boolean")
          return invalid();
        const includeIgnored = data.includeIgnored === true;
        const attestIndex = data.attestIndex === undefined ? includeIgnored : data.attestIndex;
        return queue(issueId, () =>
          workspaces.statusWithGeneration(issueId, includeIgnored, attestIndex),
        );
      }
      case CHECKPOINT_INSPECT:
      case CHECKPOINT_APPLY: {
        const session = sessionId(data.sessionId);
        const generation = requiredString(data.generation);
        validateGeneration(generation);
        const slot = data.slot;
        if (typeof slot !== "number" || !Number.isSafeInteger(slot)) return invalid();
        const checkpoint = {
          issueId,
          sessionId: session,
          generation,
          slot,
          reference: requiredString(data.reference),
          branch: requiredString(data.branch),
          base: requiredString(data.base),
          head: requiredString(data.head),
        };
        return queue(issueId, async () => {
          requireNotRemoving(issueId);
          await requireUnsealedPreparation(issueId, session);
          if (!tracker.canConfirmRuntimeAbsence() || runningChildren.has(issueId))
            throw new RunnerError(
              "conflict",
              "The runner cannot verify an idle checkpoint workspace.",
            );
          await workspaces.requireBundleOwner(issueId, generation, session);
          await tracker.requireIdleWorkspaceForCancellation(work);
          requireNotRemoving(issueId);
          await bundleStorageReady;
          return workspaces.withBundleStorage((root, git) =>
            privateBundle(root, (dir) =>
              useWorkspaceCheckpoint(
                workspaces,
                checkpoint,
                dir,
                git,
                path === CHECKPOINT_APPLY ? "apply" : "inspect",
              ),
            ),
          );
        });
      }
      case VERIFY_PREPARATION_SEAL: {
        const session = sessionId(data.sessionId);
        const generation = optionalString(data.generation);
        if (generation !== undefined) validateGeneration(generation);
        return queue(issueId, async () => {
          requireNotRemoving(issueId);
          const busy = () => runningChildren.has(issueId) || pendingUploads.has(issueId);
          if (busy()) return { state: "unknown" };
          const seal = await workspaces.retiredPreparationSeal(issueId, session, generation);
          if (seal === undefined) return { state: "unknown" };
          const result = await tracker.terminationResult(
            session,
            work,
            seal.generation ?? undefined,
            false,
          );
          if (result.state !== "gone") return { state: "unknown" };
          // The saved seal predates cleanup, so verify that marker removal is durable.
          await workspaces.confirmPreparationRetirement(issueId, session);
          requireNotRemoving(issueId);
          return { state: busy() ? "unknown" : "sealed" };
        });
      }
      case INSPECT_INTERRUPTED_PREPARATION:
      case SEAL_INTERRUPTED_PREPARATION: {
        const session = sessionId(data.sessionId);
        const generation = optionalString(data.generation);
        if (generation !== undefined) validateGeneration(generation);
        return queue(issueId, async () => {
          const current = await workspaces.inspectInterruptedPreparation(issueId, session);
          if (path === INSPECT_INTERRUPTED_PREPARATION) {
            if (generation !== undefined) return invalid();
            return current;
          }
          requireNotRemoving(issueId);
          const refused = () =>
            new RunnerError("conflict", "The interrupted preparation could not be retired.");
          if (
            current.state === "complete" ||
            current.state === "unknown" ||
            runningChildren.has(issueId)
          )
            throw refused();
          if (current.state === "pending" && current.generation !== generation) throw refused();
          if (
            current.state === "absent" &&
            generation !== undefined &&
            !(await workspaces.isPreparationSealed(issueId, session, generation))
          )
            throw refused();

          // A directory check alone is not termination evidence. No new
          // process signal or process-table scan is used beyond the existing
          // scoped termination and workspace reconciliation checks.
          await tracker.requirePreparationTermination(session, work, generation);
          const directoryAbsent = await workspaces.isPreparationDirectoryAbsent(issueId);
          if (current.state === "pending" && !directoryAbsent)
            await tracker.requireIdleWorkspaceForCancellation(work);
          // Record intake closure before destructive cleanup; a retry after
          // either a lost response or an orphan marker still has exact scope.
          await workspaces.sealPreparation(issueId, session, generation);
          if (current.state === "pending") {
            const scope = { issueId, sessionId: session, generation: current.generation };
            if (directoryAbsent) {
              if (!(await workspaces.recoverRemovedPreparation(scope))) throw refused();
            } else {
              invalidatePendingTools(issueId);
              await workspaces.remove(issueId, current.generation, session);
            }
          }
          if ((await workspaces.inspectInterruptedPreparation(issueId, session)).state !== "absent")
            throw refused();
          // Also sync on retries where the pending marker was already unlinked.
          await workspaces.confirmPreparationRetirement(issueId, session);
          return { state: "sealed" };
        });
      }
      case CANCEL_PREPARATION:
      case PREPARATION_STATUS:
      case TERMINATION_STATUS: {
        const session = sessionId(data.sessionId);
        const generation = optionalString(data.generation);
        if (generation !== undefined) validateGeneration(generation);
        return queue(issueId, async () => {
          if (path === TERMINATION_STATUS && generation === undefined) {
            if (pendingUploads.has(issueId)) return { state: "unknown" };
            // Absence of a directory is not process termination evidence.
            // A session-scoped process check is still required.
            const current = await workspaces
              .statusWithGeneration(issueId)
              .catch((error: unknown) => {
                if (error instanceof RunnerError && error.error.code === "not_found")
                  return undefined;
                throw error;
              });
            if (current?.sessionId === session) return { state: "unknown" };
            return tracker.terminationResult(session, work, undefined);
          }
          if (path === PREPARATION_STATUS) {
            if (pendingUploads.has(issueId)) return { state: "unknown" };
            return {
              state: await workspaces.preparationState({
                issueId,
                sessionId: session,
                ...(generation === undefined ? {} : { generation }),
              }),
            };
          }
          if (generation === undefined) return invalid();
          const scope = { issueId, sessionId: session, generation };
          if (path === TERMINATION_STATUS) {
            if ((await workspaces.preparationState(scope)) !== "present")
              return { state: "unknown" };
            const result = await tracker.terminationResult(session, work, generation);
            if (result.state !== "gone") return result;
            if (
              (await workspaces.preparationState(scope)) !== "present" ||
              pendingUploads.has(issueId) ||
              runningChildren.has(issueId)
            )
              return { state: "unknown" };
            return result;
          }
          requireNotRemoving(issueId);
          if (
            (await workspaces.preparationState(scope)) === "present" &&
            (await workspaces.isPreparationDirectoryAbsent(issueId))
          ) {
            await tracker.requirePreparationTermination(session, work, generation);
            if (await workspaces.recoverRemovedPreparation(scope)) return {};
          }
          // Validate before touching commands, directories or journal state.
          await workspaces.requirePreparationOwner(scope);
          await tracker.requirePreparationTermination(session, work, generation);
          await tracker.requireIdleWorkspaceForCancellation(work);
          invalidatePendingTools(issueId);
          await workspaces.remove(issueId, generation, session);
          // Deliberately NOT a receipt of absence. Use PREPARATION_STATUS for evidence.
          return {};
        });
      }
      case "/v1/workspaces/discard":
        return queue(issueId, async () => {
          await tracker.requireReconciledWorkspace(work);
          if (data.generation !== undefined) {
            const session = sessionId(data.sessionId);
            const generation = requiredString(data.generation);
            validateGeneration(generation);
            await workspaces.requireBundleOwner(issueId, generation, session);
            if ((await tracker.terminationState(session, work, generation)) !== "gone")
              throw new RunnerError("conflict", "The preparation's commands may still be running.");
          } else {
            await requireCompatibilityCleanup(workspaces, tracker, issueId, work);
          }
          return { paths: await workspaces.discardChanges(issueId, data.generation !== undefined) };
        });
      case "/v1/workspaces/reset": {
        const sha = requiredString(data.sha);
        return queue(issueId, async () => {
          await tracker.requireReconciledWorkspace(work);
          validateSha(sha);
          await requireCompatibilityCleanup(workspaces, tracker, issueId, work);
          await workspaces.resetBranch(issueId, sha);
          return {};
        });
      }
      case "/v1/workspaces/commits": {
        const base = requiredString(data.base);
        return queue(issueId, async () => ({
          commits: await workspaces.commitsSince(issueId, base),
        }));
      }
      case "/v1/workspaces/remove":
      case GUARDED_REMOVE: {
        if (
          path !== GUARDED_REMOVE &&
          (data.generation !== undefined || data.sessionId !== undefined)
        ) {
          return invalid();
        }
        const generation = path === GUARDED_REMOVE ? requiredString(data.generation) : undefined;
        const removalSession = data.sessionId === undefined ? undefined : sessionId(data.sessionId);
        let ownsRemoval = false;
        const markRemoval = () => {
          requireNotRemoving(issueId);
          removing.add(issueId);
          ownsRemoval = true;
          for (const upload of pendingUploads.get(issueId) ?? []) upload.removalRequested = true;
        };
        // Unguarded removal has no ownership to verify. Guarded removal must
        // first validate its generation in the same queue as bundle commits.
        if (generation === undefined) markRemoval();
        return queue(issueId, async () => {
          const workspace = await workspaces.workspaceForRemoval(
            issueId,
            generation,
            removalSession,
          );
          if (generation !== undefined) markRemoval();
          invalidatePendingTools(issueId);
          const { skippedOutsideWorkspace } = await tracker.stopWorkspace(workspace);
          const outcome = await workspaces.remove(issueId, generation, removalSession);
          return {
            ...(generation === undefined
              ? {}
              : outcome === "checked"
                ? { generationChecked: true }
                : { issueDirectoryMissing: true }),
            ...(skippedOutsideWorkspace > 0 ? { skippedOutsideWorkspace } : {}),
          };
        }).finally(() => {
          if (ownsRemoval) removing.delete(issueId);
        });
      }
      case "/v1/sessions/stop": {
        const session = sessionId(data.sessionId);
        return queue(issueId, async () => {
          if (data.generation !== undefined) {
            const generation = requiredString(data.generation);
            validateGeneration(generation);
            await workspaces.requirePreparationOwner({ issueId, sessionId: session, generation });
          }
          return tracker.stopAll(session, work);
        });
      }
      default:
        throw new RunnerError("not_found", "The route does not exist.");
    }
  }

  async function handle(req: IncomingMessage, res: ServerResponse) {
    const path = req.url?.split("?", 1)[0] ?? "";
    const toolName = path.startsWith("/v1/tools/") ? path.slice("/v1/tools/".length) : "";
    const tool = tools.has(toolName) ? (toolName as RunnerTool) : undefined;
    const known = paths.has(path) || tool !== undefined;
    // Log only service-owned paths or a fixed marker. An unknown request target
    // can contain arbitrary caller data, including credentials.
    const logPath = known ? path : "(unknown route)";
    let status: number | undefined;
    try {
      const authorization = /^Bearer (.+)$/iu.exec(req.headers.authorization ?? "")?.[1];
      const receivedToken = digest(authorization ?? "");
      const full = timingSafeEqual(receivedToken, expectedToken);
      if (path === "/v1/health" && req.method === "GET") {
        send(res, 200, {
          ok: true,
          workspaceGenerations: true,
          sessionOwnership: process.platform === "linux",
          ...(tracker.canConfirmRuntimeAbsence() ? { writeWorkspaces: true } : {}),
          readOnlyDetachedHead: true,
          processJournal: tracker.journalHealth(full && authorization !== undefined),
        });
        return;
      }
      const read = readDigest !== undefined && timingSafeEqual(receivedToken, readDigest);
      if ((!full && !read) || !authorization) {
        status = 401;
        throw new RunnerError("forbidden", "The runner token is missing or invalid.");
      }
      if (!known) throw new RunnerError("not_found", "The route does not exist.");
      if (req.method !== "POST" || path === "/v1/health") {
        status = 405;
        res.setHeader("allow", path === "/v1/health" ? "GET" : "POST");
        throw new RunnerError("invalid_input", "The request method is not supported.");
      }
      if (!full && (tool === undefined || !readTools.has(tool))) {
        throw new RunnerError("forbidden", "The runner read token only permits guarded reads.");
      }
      if (path === "/v1/workspaces/write-ready") {
        if (!full)
          throw new RunnerError(
            "forbidden",
            "The runner token does not allow write readiness checks.",
          );
        await readBody(req);
        send(res, 200, { ready: tracker.canConfirmRuntimeAbsence() });
        return;
      }
      if (
        full &&
        bundleInitRequired &&
        (path === PREPARE_BUNDLE ||
          path === CHECKPOINT_BUNDLE ||
          path === IMPORT_BUNDLE ||
          path === EXPORT_BUNDLE ||
          path === CHECKPOINT_INSPECT ||
          path === CHECKPOINT_APPLY)
      ) {
        // Also covers post-recovery HTTP started as PID 1. Refuse before
        // reading any body, admitting work, or touching bundle storage.
        throw new RunnerError(
          "bundle_init_required",
          "Git bundle operations require an init process.",
        );
      }
      if (path === PREPARE_BUNDLE || path === CHECKPOINT_BUNDLE) {
        if (!full)
          throw new RunnerError("forbidden", "The runner token does not allow preparation.");
        const issueId = requiredString(req.headers["cow-issue"]);
        const session = sessionId(req.headers["cow-session"]);
        const head = requiredString(req.headers["cow-head"]);
        const checkpoint = path === CHECKPOINT_BUNDLE;
        const generation = checkpoint ? requiredString(req.headers["cow-generation"]) : undefined;
        const reference = checkpoint ? requiredString(req.headers["cow-checkpoint"]) : undefined;
        const rawSlot = checkpoint ? requiredString(req.headers["cow-checkpoint-slot"]) : undefined;
        if (rawSlot !== undefined && !/^(?:[0-9]|[12][0-9]|3[01])$/u.test(rawSlot))
          return invalid();
        const slot = rawSlot === undefined ? undefined : Number(rawSlot);
        let branch: string | undefined;
        if (!checkpoint) {
          try {
            branch = decodeURIComponent(requiredString(req.headers["cow-branch"]));
          } catch {
            return invalid();
          }
        }
        if (generation !== undefined) validateGeneration(generation);
        const work = workspaces.worktreePath(issueId);
        requireNotRemoving(issueId);
        if (admittedBundles.import >= 2)
          throw new RunnerError("limit", "The runner already has two Git bundle imports admitted.");
        admittedBundles.import++;
        const upload = { removalRequested: false };
        const pending = pendingUploads.get(issueId) ?? new Set();
        pending.add(upload);
        pendingUploads.set(issueId, pending);
        try {
          if (!checkpoint) await requireUnsealedPreparation(issueId, session);
          if (upload.removalRequested)
            throw new RunnerError("conflict", "Workspace removal was requested during upload.");
          requireNotRemoving(issueId);
          // An uncovered runner must refuse bundle preparation even when
          // bundle storage startup has not finished reading the filesystem.
          await tracker.ready.catch(() => {});
          if (!checkpoint) tracker.requireWorkspaceAdmission(work);
          if (!tracker.canConfirmRuntimeAbsence())
            throw new RunnerError(
              "conflict",
              "The runner cannot verify workspace process coverage.",
            );
          await bundleStorageReady;
          const result = await workspaces.withBundleStorage((root, git) =>
            privateBundle(root, async (dir, file) => {
              await receiveBundle(req, file);
              return queue(issueId, async () => {
                if (!checkpoint && !upload.removalRequested)
                  tracker.requireWorkspaceAdmission(work);
                if (upload.removalRequested || !tracker.canConfirmRuntimeAbsence())
                  throw new RunnerError(
                    "conflict",
                    "The runner cannot verify workspace process coverage.",
                  );
                requireNotRemoving(issueId);
                if (runningChildren.has(issueId))
                  throw new RunnerError("conflict", "A workspace command is still running.");
                await tracker.requireIdleWorkspaceForCancellation(work);
                // A removal can be requested while the workspace idle check awaits I/O.
                if (upload.removalRequested)
                  throw new RunnerError(
                    "conflict",
                    "Workspace removal was requested during upload.",
                  );
                requireNotRemoving(issueId);
                if (!checkpoint) await requireUnsealedPreparation(issueId, session);
                if (upload.removalRequested)
                  throw new RunnerError(
                    "conflict",
                    "Workspace removal was requested during upload.",
                  );
                requireNotRemoving(issueId);
                if (generation !== undefined && reference !== undefined && slot !== undefined) {
                  await importWorkspaceCheckpoint(
                    workspaces,
                    { issueId, sessionId: session, generation, head, reference, slot },
                    dir,
                    file,
                    git,
                    runnerUnpackOptions(work, session, generation),
                  );
                  return {};
                }
                if (branch === undefined) return invalid();
                return prepareWorkspaceBundle(
                  workspaces,
                  { issueId, sessionId: session, branch, head },
                  dir,
                  file,
                  git,
                  runnerUnpackOptions(work, session),
                );
              });
            }),
          );
          send(res, 200, result);
        } finally {
          pending.delete(upload);
          if (pending.size === 0) pendingUploads.delete(issueId);
          admittedBundles.import--;
        }
        return;
      }
      if (path === IMPORT_BUNDLE || path === EXPORT_BUNDLE) {
        await requireBundleProcessCoverage();
        const input =
          path === IMPORT_BUNDLE
            ? {
                issueId: req.headers["cow-issue"],
                sessionId: req.headers["cow-session"],
                generation: req.headers["cow-generation"],
                branch: req.headers["cow-branch"],
                base: req.headers["cow-base"],
                head: req.headers["cow-head"],
              }
            : await readBody(req);
        let branch = requiredString(input.branch);
        if (path === IMPORT_BUNDLE) {
          try {
            branch = decodeURIComponent(branch);
          } catch {
            return invalid();
          }
        }
        const target = {
          issueId: requiredString(input.issueId),
          sessionId: sessionId(input.sessionId),
          generation: requiredString(input.generation),
          branch,
          base: requiredString(input.base),
          head: requiredString(input.head),
        };
        const work = workspaces.worktreePath(target.issueId);
        const importing = path === IMPORT_BUNDLE;
        const mode = importing ? "import" : "export";
        if (admittedBundles[mode] >= 2)
          throw new RunnerError(
            "limit",
            `The runner already has two Git bundle ${mode}s admitted.`,
            true,
          );
        admittedBundles[mode]++;
        const upload = { removalRequested: false };
        const requireNoRemoval = () => {
          if (upload.removalRequested) {
            throw new RunnerError("conflict", "Workspace removal was requested during upload.");
          }
          requireNotRemoving(target.issueId);
        };
        const requireReady = async () => {
          await requireBundleProcessCoverage();
          requireNoRemoval();
          if (runningChildren.has(target.issueId))
            throw new RunnerError("conflict", "A workspace command is still running.");
          await verifyBundleWorkspace(
            workspaces,
            target,
            importing ? target.base : target.head,
            async () => {
              await tracker.requireReconciledWorkspace(work);
              tracker.requireWorkspaceAdmission(work);
              await tracker.requireStoppedWorkspaceGroups(work);
            },
          );
          requireNoRemoval();
        };
        try {
          if (importing) {
            await queue(target.issueId, async () => {
              await requireReady();
              const pending = pendingUploads.get(target.issueId) ?? new Set();
              pending.add(upload);
              pendingUploads.set(target.issueId, pending);
            });
          } else await requireBundleProcessCoverage();
          await bundleStorageReady;
          const result = await workspaces.withBundleStorage((root, git) =>
            privateBundle(root, async (dir, file) => {
              if (importing) await receiveBundle(req, file);
              return queue(target.issueId, async () => {
                await requireReady();
                return workspaceBundle(workspaces, target, dir, file, mode, git, {
                  ...runnerUnpackOptions(work, target.sessionId, target.generation),
                  selfContained:
                    !importing && "selfContained" in input && input.selfContained === true,
                });
              });
            }),
          );
          if (result === undefined) send(res, 200, { head: target.head });
          else if (!res.destroyed) {
            res.writeHead(200, {
              "content-type": BUNDLE_TYPE,
              "content-length": result.length,
              "cache-control": "no-store",
            });
            await new Promise<void>((resolve) => {
              // Bound time spent holding a slot when the HTTP peer stops
              // reading. Upload receipt has its own separate deadline.
              const cancelDeadline = scheduleBundleExportDeadline(() => res.destroy());
              const done = () => {
                cancelDeadline();
                res.off("close", done);
                resolve();
              };
              res.once("close", done);
              try {
                res.end(result, done);
              } catch {
                res.destroy();
                done();
              }
            });
          }
        } finally {
          const pending = pendingUploads.get(target.issueId);
          pending?.delete(upload);
          if (pending?.size === 0) pendingUploads.delete(target.issueId);
          admittedBundles[mode]--;
        }
        return;
      }
      const data = await readBody(req);
      if (!full && data.expectedDetachedHead === undefined) {
        throw new RunnerError("forbidden", "The runner read token only permits guarded reads.");
      }
      send(res, 200, await dispatch(path, data, tool));
    } catch (error) {
      const failure =
        error instanceof RunnerError
          ? error
          : new RunnerError("upstream", "Internal runner error.");
      const code = failure.error.code;
      process.stderr.write(`${logPath} ${code}\n`);
      if (!req.complete && !res.headersSent) res.setHeader("connection", "close");
      send(res, status ?? (error instanceof RunnerError ? statusFor[code] : 500), {
        error: failure.error,
      });
    }
  }

  return (req, res) => {
    void handle(req, res);
  };
}
