import type { CommandRule } from "./commands.js";
import { RunnerError, type RunnerErrorCode } from "./errors.js";
import type { RunnerTool } from "./server.js";
import type { WorktreeStatus } from "./workspaces.js";

export interface RunnerClientOptions {
  baseUrl: string;
  token: string;
  timeoutMs?: number;
  fetch?: typeof globalThis.fetch;
}

export interface RunnerToolCall {
  sessionId: string;
  issueId: string;
  tool: RunnerTool;
  input: unknown;
  allow?: CommandRule[];
}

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

export class RunnerClient {
  private readonly baseUrl: string;
  private readonly token: string;
  private readonly timeoutMs: number;
  private readonly fetch: typeof globalThis.fetch;

  constructor({
    baseUrl,
    token,
    timeoutMs = 660_000,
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
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2_147_483_647) {
      throw new RunnerError("invalid_input", "The runner timeout is invalid.");
    }
    this.baseUrl = base.origin + base.pathname.replace(/\/+$/u, "");
    this.token = token;
    this.timeoutMs = timeoutMs;
    this.fetch = fetch;
  }

  private async request<T>(route: string, input?: object): Promise<T> {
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

    const timeout = () => new RunnerError("timeout", "The runner request timed out.", true);
    let response: Response;
    try {
      response = await this.fetch(`${this.baseUrl}${route}`, options);
    } catch {
      if (signal.aborted) throw timeout();
      throw new RunnerError("upstream", "The runner is not reachable.", true);
    }

    let body: unknown;
    try {
      body = await response.json();
    } catch {
      if (signal.aborted) throw timeout();
      throw new RunnerError("upstream", "The runner returned an invalid response.", true);
    }
    if (!response.ok) {
      throw (
        errorFrom(body) ??
        new RunnerError("upstream", "The runner returned an invalid response.", true)
      );
    }
    return body as T;
  }

  health() {
    return this.request<{ ok: true }>("/v1/health");
  }

  ensureRepo(issueId: string, objectFormat: "sha1" | "sha256") {
    return this.request<{ path: string }>("/v1/repos/ensure", { issueId, objectFormat });
  }

  prepare(input: { issueId: string; branch: string; start: string }) {
    return this.request<{ path: string; head: string; created: boolean }>(
      "/v1/workspaces/prepare",
      input,
    );
  }

  status(issueId: string) {
    return this.request<WorktreeStatus>("/v1/workspaces/status", { issueId });
  }

  discard(issueId: string) {
    return this.request<{ paths: string[] }>("/v1/workspaces/discard", { issueId });
  }

  reset(issueId: string, sha: string) {
    return this.request<Record<string, never>>("/v1/workspaces/reset", { issueId, sha });
  }

  commitsSince(issueId: string, base: string) {
    return this.request<{ commits: { sha: string; subject: string }[] }>("/v1/workspaces/commits", {
      issueId,
      base,
    });
  }

  remove(issueId: string) {
    return this.request<Record<string, never>>("/v1/workspaces/remove", { issueId });
  }

  stopAll(sessionId: string, issueId: string) {
    return this.request<{ stopped: number }>("/v1/sessions/stop", { sessionId, issueId });
  }

  call<T = unknown>({ tool, ...input }: RunnerToolCall) {
    return this.request<{ result: T }>(`/v1/tools/${encodeURIComponent(tool)}`, input);
  }
}
