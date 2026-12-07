import {
  BUNDLE_LIMIT,
  BUNDLE_TYPE,
  type BundleTarget,
  CHECKPOINT_APPLY,
  CHECKPOINT_BUNDLE,
  CHECKPOINT_INSPECT,
  type CheckpointTarget,
  EXPORT_BUNDLE,
  IMPORT_BUNDLE,
  PREPARE_BUNDLE,
} from "./bundles.js";
import type { CommandRule } from "./commands.js";
import { RunnerError, type RunnerErrorCode, RunnerRouteUnsupported } from "./errors.js";
import {
  CANCEL_PREPARATION,
  GUARDED_PREPARE,
  GUARDED_REMOVE,
  INSPECT_INTERRUPTED_PREPARATION,
  type InterruptedPreparation,
  isGeneration,
  isRunnerSessionId,
  PREPARATION_STATUS,
  type PreparationState,
  SEAL_INTERRUPTED_PREPARATION,
  type SessionGeneration,
  TERMINATION_STATUS,
  VERIFY_PREPARATION_SEAL,
} from "./generation.js";
import { isLoopbackHost, privateRunnerHost } from "./network.js";
import type { TerminationResult } from "./processes.js";
import type { RunnerTool } from "./server.js";
import type { PreparedWorktree, WorkspaceStatus } from "./workspaces.js";

export function validatedRunnerUrl(
  baseUrl: string,
  allowPrivateNetwork = false,
  allowPlaintextRunnerTraffic = false,
): URL {
  const invalidUrl = () =>
    new RunnerError("invalid_input", "The runner URL must use HTTP or HTTPS.");
  let base: URL;
  try {
    base = new URL(baseUrl);
  } catch {
    throw invalidUrl();
  }
  if (
    (base.protocol !== "http:" && base.protocol !== "https:") ||
    base.username ||
    base.password ||
    base.search ||
    base.hash
  ) {
    throw invalidUrl();
  }
  if (base.protocol === "http:" && !isLoopbackHost(base.hostname)) {
    if (!allowPrivateNetwork || !allowPlaintextRunnerTraffic || !privateRunnerHost(base.hostname)) {
      throw new RunnerError(
        "invalid_input",
        "Plain HTTP requires loopback or both private-network and plaintext-traffic opt-ins for a private address or single-label host.",
      );
    }
  }
  return base;
}

export interface RunnerClientOptions {
  baseUrl: string;
  token: string;
  timeoutMs?: number;
  allowPrivateNetwork?: boolean;
  /** Opts into sending bearer credentials and request bodies in cleartext. */
  allowPlaintextRunnerTraffic?: boolean;
  fetch?: typeof globalThis.fetch;
}

export interface WorkspaceRemoval {
  generationChecked?: true;
  issueDirectoryMissing?: true;
  /** Omitted if no candidates were skipped. */
  skippedOutsideWorkspace?: number;
}

export interface RunnerToolCall {
  sessionId: string;
  issueId: string;
  tool: RunnerTool;
  input: unknown;
  allow?: CommandRule[];
  /** Require proof that a guarded read used this exact detached commit. */
  expectedDetachedHead?: string;
  generation?: string;
}

export interface RunnerHealth {
  workspaceGenerations?: boolean;
  sessionOwnership?: boolean;
  writeWorkspaces?: boolean;
  ok: true;
  readOnlyDetachedHead?: boolean;
}

const readOnlyTools = new Set<RunnerTool>([
  "read_file",
  "list_dir",
  "search_code",
  "git_status",
  "git_diff",
  "git_log",
]);
const timeoutStatuses = new Set([408, 504, 522, 524]);

type Access = "read" | "write";

const errorCodes = new Set<string>([
  "invalid_input",
  "not_found",
  "forbidden",
  "conflict",
  "limit",
  "timeout",
  "upstream",
  "absence_unverified",
  "cleanup_failed",
  "bundle_init_required",
]);

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function populated(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function commitId(value: unknown): boolean {
  return typeof value === "string" && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(value);
}

function pathBody(body: unknown): boolean {
  return record(body) && populated(body.path);
}

function preparedBody(body: unknown): boolean {
  return (
    record(body) &&
    populated(body.path) &&
    commitId(body.head) &&
    typeof body.created === "boolean" &&
    isGeneration(body.generation)
  );
}

const changeKinds = new Set(["modified", "added", "deleted", "renamed", "untracked", "conflicted"]);

function statusBody(body: unknown): boolean {
  if (!record(body)) return false;
  if (body.worktreeMissing === true) {
    return (
      !Object.hasOwn(body, "branch") &&
      !Object.hasOwn(body, "head") &&
      !Object.hasOwn(body, "clean") &&
      !Object.hasOwn(body, "changed") &&
      isGeneration(body.generation) &&
      isRunnerSessionId(body.sessionId) &&
      ((body.prepareComplete === false && !Object.hasOwn(body, "incomplete")) ||
        (body.prepareComplete === true && body.incomplete === true))
    );
  }
  return (
    !Object.hasOwn(body, "worktreeMissing") &&
    !Object.hasOwn(body, "incomplete") &&
    (body.branch === null || populated(body.branch)) &&
    commitId(body.head) &&
    typeof body.clean === "boolean" &&
    (!Object.hasOwn(body, "generation") || isGeneration(body.generation)) &&
    (!Object.hasOwn(body, "sessionId") ||
      (isGeneration(body.generation) && isRunnerSessionId(body.sessionId))) &&
    (!Object.hasOwn(body, "prepareComplete") ||
      (isGeneration(body.generation) && typeof body.prepareComplete === "boolean")) &&
    Array.isArray(body.changed) &&
    body.changed.every(
      (item) =>
        record(item) &&
        populated(item.path) &&
        typeof item.kind === "string" &&
        changeKinds.has(item.kind),
    )
  );
}

function emptyBody(body: unknown): boolean {
  return record(body) && Object.keys(body).length === 0;
}

function errorFrom(body: unknown): RunnerError | undefined {
  if (typeof body !== "object" || body === null || !("error" in body)) return undefined;
  const error = body.error;
  if (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    typeof error.code === "string" &&
    errorCodes.has(error.code) &&
    "message" in error &&
    typeof error.message === "string" &&
    "retryable" in error &&
    typeof error.retryable === "boolean"
  ) {
    return new RunnerError(error.code as RunnerErrorCode, error.message, error.retryable);
  }
  return undefined;
}

function timedOut(error: unknown, signal: AbortSignal): boolean {
  return signal.aborted || (error instanceof Error && error.name === "TimeoutError");
}

const WORKSPACE_STATUS_ROUTE = "/v1/workspaces/status";
const RUNNER_JSON_SUCCESS_LIMIT = 32 * 1024 * 1024;
// Git status is limited as raw output. JSON escaping and the per-path objects
// expand it before the generation can be read for a scoped cleanup.
const RUNNER_GIT_REPORT_JSON_LIMIT = 128 * 1024 * 1024;
const LARGE_GIT_REPORT_ROUTES = new Set([
  WORKSPACE_STATUS_ROUTE,
  "/v1/workspaces/discard",
  "/v1/workspaces/commits",
  "/v1/tools/git_status",
  "/v1/tools/git_log",
  "/v1/tools/git_commit",
]);
const RUNNER_JSON_ERROR_LIMIT = 128 * 1024;

/** Fetch exposes decoded bytes, so Content-Length is not the enforcement boundary. */
async function readRunnerJson(response: Response, successLimit: number): Promise<unknown> {
  const reader = response.body?.getReader();
  if (reader === undefined) throw new Error("Missing runner response body.");
  const limit = response.ok ? successLimit : RUNNER_JSON_ERROR_LIMIT;
  const chunks: Uint8Array[] = [];
  let size = 0;
  let done = false;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) {
        done = true;
        return JSON.parse(new TextDecoder().decode(Buffer.concat(chunks, size)));
      }
      size += next.value.byteLength;
      if (size > limit) throw new Error("Runner response body is too large.");
      chunks.push(next.value);
    }
  } finally {
    if (!done) void reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

export class RunnerClient {
  private readonly baseUrl: string;
  private readonly token: string;
  private readonly timeoutMs: number;
  private readonly fetch: typeof globalThis.fetch;

  constructor({
    baseUrl,
    token,
    timeoutMs = 660_000,
    allowPrivateNetwork = false,
    allowPlaintextRunnerTraffic = false,
    fetch = globalThis.fetch,
  }: RunnerClientOptions) {
    const base = validatedRunnerUrl(baseUrl, allowPrivateNetwork, allowPlaintextRunnerTraffic);
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2_147_483_647) {
      throw new RunnerError("invalid_input", "The runner timeout is invalid.");
    }
    this.baseUrl = base.origin + base.pathname.replace(/\/+$/u, "");
    this.token = token;
    this.timeoutMs = timeoutMs;
    this.fetch = fetch;
  }

  private async request<T>(
    route: string,
    access: Access,
    input: object | undefined,
    validResult: (body: unknown) => boolean,
    bundle?: { upload?: Uint8Array; download?: boolean; headers?: Record<string, string> },
  ): Promise<T> {
    const signal = AbortSignal.timeout(this.timeoutMs);
    const options: RequestInit = { signal, redirect: "error" };
    if (input !== undefined) {
      options.method = "POST";
      options.headers = {
        authorization: `Bearer ${this.token}`,
        "content-type": "application/json",
      };
      try {
        options.body = JSON.stringify(input);
      } catch {
        throw new RunnerError("invalid_input", "The runner request body is invalid.");
      }
    }

    if (bundle?.upload !== undefined) {
      options.headers = {
        authorization: `Bearer ${this.token}`,
        "content-type": BUNDLE_TYPE,
        ...bundle.headers,
      };
      options.body = new Uint8Array(bundle.upload);
    }
    const timeout = () =>
      access === "read"
        ? new RunnerError("timeout", "The runner request timed out.", true)
        : new RunnerError("timeout", "The runner request timed out; its outcome is unknown.");
    const transportFailure = (readMessage: string, writeMessage: string) =>
      new RunnerError(
        "upstream",
        access === "read" ? readMessage : writeMessage,
        access === "read",
      );
    const invalidResponse = () =>
      transportFailure(
        "The runner returned an invalid response.",
        "The runner response could not be read; the request outcome is unknown.",
      );
    let response: Response;
    try {
      response = await this.fetch(`${this.baseUrl}${route}`, options);
    } catch (error) {
      if (timedOut(error, signal)) throw timeout();
      throw transportFailure(
        "The runner is not reachable.",
        "The runner connection failed; the request outcome is unknown.",
      );
    }
    const cancelResponse = () => {
      try {
        // Initiate cancellation without letting a broken stream delay the timeout.
        void response.body?.cancel().catch(() => {});
      } catch {
        // Preserve the original failure even if the body cannot be canceled.
      }
    };
    if (timeoutStatuses.has(response.status)) {
      cancelResponse();
      throw timeout();
    }

    let body: unknown;
    if (bundle?.download) {
      if (
        (response.ok &&
          (response.status !== 200 || response.headers.get("content-type") !== BUNDLE_TYPE)) ||
        response.body === null
      ) {
        cancelResponse();
        throw invalidResponse();
      }
      const reader = response.body.getReader();
      const chunks: Uint8Array[] = [];
      let size = 0;
      try {
        for (;;) {
          const item = await reader.read();
          if (item.done) break;
          size += item.value.byteLength;
          if (size > BUNDLE_LIMIT) throw new RunnerError("limit", "The Git bundle exceeds 64 MiB.");
          chunks.push(item.value);
        }
        if (size === 0) throw invalidResponse();
        const payload = Buffer.concat(chunks, size);
        if (response.ok) return payload as T;
        body = JSON.parse(payload.toString("utf8"));
      } catch (error) {
        void reader.cancel().catch(() => {});
        if (timedOut(error, signal)) throw timeout();
        if (error instanceof RunnerError) throw error;
        throw invalidResponse();
      } finally {
        reader.releaseLock();
      }
    } else {
      try {
        body = await readRunnerJson(
          response,
          LARGE_GIT_REPORT_ROUTES.has(route)
            ? RUNNER_GIT_REPORT_JSON_LIMIT
            : RUNNER_JSON_SUCCESS_LIMIT,
        );
      } catch (error) {
        if (timedOut(error, signal)) throw timeout();
        throw invalidResponse();
      }
    }
    if (!response.ok) {
      const failure = errorFrom(body);
      if (
        (route === GUARDED_PREPARE || route === GUARDED_REMOVE) &&
        response.status === 404 &&
        failure?.error.code === "not_found" &&
        failure.error.message === "The route does not exist."
      )
        throw new RunnerError(
          "upstream",
          "The runner does not support this workspace operation; no mutation was made.",
        );
      if (
        route === VERIFY_PREPARATION_SEAL &&
        response.status === 404 &&
        failure?.error.code === "not_found" &&
        failure.error.message === "The route does not exist."
      )
        throw new RunnerRouteUnsupported();
      if (failure?.error.code === "timeout") throw timeout();
      throw failure ?? invalidResponse();
    }
    if (!validResult(body)) throw invalidResponse();
    return body as T;
  }

  importBundle(target: BundleTarget, upload: Uint8Array) {
    if (upload.byteLength > BUNDLE_LIMIT)
      throw new RunnerError("limit", "The Git bundle exceeds 64 MiB.");
    const { head } = target;
    return this.request<{ head: string }>(
      IMPORT_BUNDLE,
      "write",
      {},
      (body) => record(body) && body.head === head,
      {
        upload,
        headers: {
          "cow-issue": target.issueId,
          "cow-session": target.sessionId,
          "cow-generation": target.generation,
          "cow-branch": encodeURIComponent(target.branch),
          "cow-base": target.base,
          "cow-head": head,
        },
      },
    );
  }

  exportBundle(target: BundleTarget & { selfContained?: true }) {
    return this.request<Buffer>(EXPORT_BUNDLE, "read", target, () => false, { download: true });
  }

  prepareBundle(
    input: { issueId: string; sessionId: string; branch: string; head: string },
    upload: Uint8Array,
  ) {
    if (upload.byteLength > BUNDLE_LIMIT)
      throw new RunnerError("limit", "The Git bundle exceeds 64 MiB.");
    return this.request<PreparedWorktree>(PREPARE_BUNDLE, "write", {}, preparedBody, {
      upload,
      headers: {
        "cow-issue": input.issueId,
        "cow-session": input.sessionId,
        "cow-branch": encodeURIComponent(input.branch),
        "cow-head": input.head,
      },
    });
  }

  importCheckpoint(
    input: SessionGeneration & { head: string; reference: string; slot: number },
    upload: Uint8Array,
  ) {
    if (upload.byteLength > BUNDLE_LIMIT)
      throw new RunnerError("limit", "The Git bundle exceeds 64 MiB.");
    return this.request<Record<string, never>>(CHECKPOINT_BUNDLE, "write", {}, emptyBody, {
      upload,
      headers: {
        "cow-issue": input.issueId,
        "cow-session": input.sessionId,
        "cow-generation": input.generation,
        "cow-head": input.head,
        "cow-checkpoint": input.reference,
        "cow-checkpoint-slot": String(input.slot),
      },
    });
  }

  writeHealth() {
    return this.request<{ ready: boolean }>(
      "/v1/workspaces/write-ready",
      "read",
      {},
      (body) => record(body) && typeof body.ready === "boolean" && Object.keys(body).length === 1,
    );
  }

  health() {
    return this.request<RunnerHealth>(
      "/v1/health",
      "read",
      undefined,
      (body) =>
        record(body) &&
        body.ok === true &&
        (body.workspaceGenerations === undefined ||
          typeof body.workspaceGenerations === "boolean") &&
        (body.sessionOwnership === undefined || typeof body.sessionOwnership === "boolean") &&
        (body.writeWorkspaces === undefined || typeof body.writeWorkspaces === "boolean") &&
        (body.readOnlyDetachedHead === undefined || typeof body.readOnlyDetachedHead === "boolean"),
    );
  }

  private async requireGenerationSupport(): Promise<void> {
    if ((await this.health()).workspaceGenerations !== true) {
      throw new RunnerError(
        "upstream",
        "The runner does not advertise workspace generation support; no mutation was sent.",
      );
    }
  }

  ensureRepo(issueId: string, objectFormat: "sha1" | "sha256") {
    return this.request<{ path: string }>(
      "/v1/repos/ensure",
      "write",
      { issueId, objectFormat },
      pathBody,
    );
  }

  async prepare(input: { issueId: string; sessionId: string; branch: string; start: string }) {
    await this.requireGenerationSupport();
    return this.request<PreparedWorktree>(GUARDED_PREPARE, "write", input, preparedBody);
  }

  status(issueId: string, includeIgnored = false, attestIndex = includeIgnored) {
    return this.request<WorkspaceStatus>(
      WORKSPACE_STATUS_ROUTE,
      "read",
      {
        issueId,
        ...(includeIgnored ? { includeIgnored } : {}),
        ...(attestIndex === includeIgnored ? {} : { attestIndex }),
      },
      statusBody,
    );
  }

  inspectWorkspaceCheckpoint(input: CheckpointTarget) {
    return this.request<{ base: string; head: string; summary: string }>(
      CHECKPOINT_INSPECT,
      "write",
      input,
      (body) =>
        record(body) &&
        body.base === input.base &&
        body.head === input.head &&
        typeof body.summary === "string",
    );
  }

  applyWorkspaceCheckpoint(input: CheckpointTarget) {
    return this.request<{ head: string }>(
      CHECKPOINT_APPLY,
      "write",
      input,
      (body) => record(body) && body.head === input.head,
    );
  }

  inspectInterruptedPreparation(scope: Omit<SessionGeneration, "generation">) {
    return this.request<InterruptedPreparation>(
      INSPECT_INTERRUPTED_PREPARATION,
      "write",
      scope,
      (body) =>
        record(body) &&
        ((body.state === "pending" && isGeneration(body.generation)) ||
          ((body.state === "absent" || body.state === "complete" || body.state === "unknown") &&
            body.generation === undefined)),
    );
  }

  verifyPreparationSeal(scope: Omit<SessionGeneration, "generation"> & { generation?: string }) {
    return this.request<{ state: "sealed" | "unknown" }>(
      VERIFY_PREPARATION_SEAL,
      "write",
      scope,
      (body) =>
        record(body) &&
        Object.keys(body).length === 1 &&
        (body.state === "sealed" || body.state === "unknown"),
    );
  }

  sealInterruptedPreparation(
    scope: Omit<SessionGeneration, "generation"> & { generation?: string },
  ) {
    return this.request<{ state: "sealed" }>(
      SEAL_INTERRUPTED_PREPARATION,
      "write",
      scope,
      (body) => record(body) && body.state === "sealed",
    );
  }

  cancelPreparation(scope: SessionGeneration) {
    return this.request<Record<string, never>>(CANCEL_PREPARATION, "write", scope, emptyBody);
  }

  preparationStatus(scope: Omit<SessionGeneration, "generation"> & { generation?: string }) {
    return this.request<{ state: PreparationState }>(
      PREPARATION_STATUS,
      "read",
      scope,
      (body) =>
        record(body) &&
        (body.state === "present" || body.state === "absent" || body.state === "unknown"),
    );
  }

  terminationStatus(scope: Omit<SessionGeneration, "generation"> & { generation?: string }) {
    return this.request<TerminationResult>(
      TERMINATION_STATUS,
      "read",
      scope,
      (body) =>
        record(body) &&
        (body.state === "gone" || body.state === "live" || body.state === "unknown") &&
        (body.reason === undefined ||
          (body.state === "unknown" &&
            (body.reason === "absence_unverified" || body.reason === "cleanup_failed"))),
    );
  }

  discard(issueId: string, ownership?: { sessionId: string; generation: string }) {
    return this.request<{ paths: string[] }>(
      "/v1/workspaces/discard",
      "write",
      { issueId, ...ownership },
      (body) => record(body) && Array.isArray(body.paths) && body.paths.every(populated),
    );
  }

  reset(issueId: string, sha: string) {
    return this.request<Record<string, never>>(
      "/v1/workspaces/reset",
      "write",
      { issueId, sha },
      emptyBody,
    );
  }

  commitsSince(issueId: string, base: string) {
    return this.request<{ commits: { sha: string; subject: string }[] }>(
      "/v1/workspaces/commits",
      "read",
      {
        issueId,
        base,
      },
      (body) =>
        record(body) &&
        Array.isArray(body.commits) &&
        body.commits.every(
          (item) => record(item) && commitId(item.sha) && typeof item.subject === "string",
        ),
    );
  }

  async remove(
    issueId: string,
    generation?: string,
    sessionId?: string,
  ): Promise<WorkspaceRemoval> {
    await this.requireGenerationSupport();
    const result = await this.request<WorkspaceRemoval>(
      generation === undefined ? "/v1/workspaces/remove" : GUARDED_REMOVE,
      "write",
      { issueId, generation, sessionId },
      (body) => {
        if (!record(body)) return false;
        if (
          body.skippedOutsideWorkspace !== undefined &&
          (typeof body.skippedOutsideWorkspace !== "number" ||
            !Number.isSafeInteger(body.skippedOutsideWorkspace) ||
            body.skippedOutsideWorkspace < 0)
        )
          return false;
        if (generation === undefined) {
          return Object.keys(body).every((key) => key === "skippedOutsideWorkspace");
        }
        return (
          (body.generationChecked === true && body.issueDirectoryMissing === undefined) ||
          (body.issueDirectoryMissing === true && body.generationChecked === undefined)
        );
      },
    );
    if (result.skippedOutsideWorkspace !== undefined && result.skippedOutsideWorkspace > 0) {
      console.warn(
        `Workspace removal skipped ${result.skippedOutsideWorkspace} outside-workspace process candidate(s) without verifying their environment.`,
      );
    }
    return result;
  }

  stopAll(sessionId: string, issueId: string, generation?: string) {
    return this.request<{ stopped: number }>(
      "/v1/sessions/stop",
      "write",
      { sessionId, issueId, generation },
      (body) =>
        record(body) &&
        typeof body.stopped === "number" &&
        Number.isSafeInteger(body.stopped) &&
        body.stopped >= 0,
    );
  }

  call<T = unknown>({ tool, ...input }: RunnerToolCall) {
    const expected = input.expectedDetachedHead;
    if (expected !== undefined && !readOnlyTools.has(tool)) {
      return Promise.reject(
        new RunnerError("forbidden", "The detached checkout only supports read tools."),
      );
    }
    return this.request<{ result: T; detachedHead?: string }>(
      `/v1/tools/${encodeURIComponent(tool)}`,
      readOnlyTools.has(tool) ? "read" : "write",
      input,
      (body) =>
        typeof body === "object" &&
        body !== null &&
        !Array.isArray(body) &&
        Object.hasOwn(body, "result") &&
        (expected === undefined
          ? Object.keys(body).length === 1
          : Object.keys(body).length === 2 &&
            "detachedHead" in body &&
            body.detachedHead === expected),
    );
  }
}
