import type { CommandRule } from "./commands.js";
import { RunnerError, type RunnerErrorCode } from "./errors.js";
import { isLoopbackHost } from "./network.js";
import type { RunnerTool } from "./server.js";
import type { WorktreeStatus } from "./workspaces.js";

export interface RunnerClientOptions {
  baseUrl: string;
  token: string;
  timeoutMs?: number;
  allowPrivateNetwork?: boolean;
  fetch?: typeof globalThis.fetch;
}

export interface RunnerToolCall {
  sessionId: string;
  issueId: string;
  tool: RunnerTool;
  input: unknown;
  allow?: CommandRule[];
  /** Require proof that a guarded read used this exact detached commit. */
  expectedDetachedHead?: string;
}

export interface RunnerHealth {
  ok: true;
  readOnlyDetachedHead?: true;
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
]);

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
    fetch = globalThis.fetch,
  }: RunnerClientOptions) {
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
    if (
      base.protocol === "http:" &&
      !isLoopbackHost(base.hostname) &&
      allowPrivateNetwork !== true
    ) {
      throw new RunnerError(
        "invalid_input",
        "Plain HTTP to a non-loopback runner requires private network opt-in.",
      );
    }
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
    input?: object,
    validResult?: (body: unknown) => boolean,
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
    if (timeoutStatuses.has(response.status)) {
      try {
        // Initiate cancellation without letting a broken stream delay the timeout.
        void response.body?.cancel().catch(() => {});
      } catch {
        // Preserve the timeout even if the body cannot be canceled.
      }
      throw timeout();
    }

    let body: unknown;
    try {
      body = await response.json();
    } catch (error) {
      if (timedOut(error, signal)) throw timeout();
      throw invalidResponse();
    }
    if (!response.ok) {
      const failure = errorFrom(body);
      if (failure?.error.code === "timeout") throw timeout();
      throw failure ?? invalidResponse();
    }
    if (validResult !== undefined && !validResult(body)) throw invalidResponse();
    return body as T;
  }

  health() {
    return this.request<RunnerHealth>(
      "/v1/health",
      "read",
      undefined,
      (body) => typeof body === "object" && body !== null && "ok" in body && body.ok === true,
    );
  }

  ensureRepo(issueId: string, objectFormat: "sha1" | "sha256") {
    return this.request<{ path: string }>("/v1/repos/ensure", "write", { issueId, objectFormat });
  }

  prepare(input: { issueId: string; branch: string; start: string }) {
    return this.request<{ path: string; head: string; created: boolean }>(
      "/v1/workspaces/prepare",
      "write",
      input,
    );
  }

  status(issueId: string) {
    return this.request<WorktreeStatus>("/v1/workspaces/status", "read", { issueId });
  }

  discard(issueId: string) {
    return this.request<{ paths: string[] }>("/v1/workspaces/discard", "write", { issueId });
  }

  reset(issueId: string, sha: string) {
    return this.request<Record<string, never>>("/v1/workspaces/reset", "write", { issueId, sha });
  }

  commitsSince(issueId: string, base: string) {
    return this.request<{ commits: { sha: string; subject: string }[] }>(
      "/v1/workspaces/commits",
      "read",
      {
        issueId,
        base,
      },
    );
  }

  remove(issueId: string) {
    return this.request<Record<string, never>>("/v1/workspaces/remove", "write", { issueId });
  }

  stopAll(sessionId: string, issueId: string) {
    return this.request<{ stopped: number }>("/v1/sessions/stop", "write", { sessionId, issueId });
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
