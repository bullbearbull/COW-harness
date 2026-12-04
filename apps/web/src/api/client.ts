import type { ThreadDetail, ThreadView } from "./types";

export interface Connection {
  baseUrl: string;
  token: string;
  projectId: string;
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly retryable: boolean,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

export function apiUrl(connection: Connection, path: string): string {
  return `${connection.baseUrl.replace(/\/+$/, "")}${path}`;
}

export function projectPath(connection: Connection): string {
  return `/api/projects/${encodeURIComponent(connection.projectId)}`;
}

type MessageReceipt = { messageId: string };
type ErrorResponse = { error?: { code?: unknown; message?: unknown; retryable?: unknown } };

export class ApiClient {
  constructor(
    private readonly connection: Connection,
    private readonly fetchImpl: typeof fetch = globalThis.fetch,
  ) {}

  postChat(text: string): Promise<MessageReceipt> {
    return this.request(`${projectPath(this.connection)}/chat`, { text });
  }

  async listThreads(status?: string): Promise<ThreadView[]> {
    const query = status === undefined ? "" : `?status=${encodeURIComponent(status)}`;
    const result = await this.request<{ threads: ThreadView[] }>(
      `${projectPath(this.connection)}/threads${query}`,
    );
    return result.threads;
  }

  getThread(threadId: string): Promise<ThreadDetail> {
    return this.request(`/api/threads/${encodeURIComponent(threadId)}`);
  }

  postThreadMessage(threadId: string, text: string): Promise<MessageReceipt> {
    return this.request(`/api/threads/${encodeURIComponent(threadId)}/messages`, { text });
  }

  answerDecision(decisionId: string, chosen: number): Promise<MessageReceipt> {
    return this.request(`/api/decisions/${encodeURIComponent(decisionId)}/answer`, { chosen });
  }

  private async request<T>(path: string, body?: Record<string, unknown>): Promise<T> {
    const headers = new Headers({ Authorization: `Bearer ${this.connection.token}` });
    if (body !== undefined) headers.set("Content-Type", "application/json");
    const fetchImpl = this.fetchImpl;
    const response = await fetchImpl(apiUrl(this.connection, path), {
      method: body === undefined ? "GET" : "POST",
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (response.ok) return (await response.json()) as T;

    const result = (await response.json().catch(() => null)) as ErrorResponse | null;
    const error = result?.error;
    const message =
      typeof error?.message === "string" ? error.message : `Request failed (${response.status}).`;
    const token = this.connection.token;
    throw new ApiError(
      response.status,
      typeof error?.code === "string" ? error.code : "upstream",
      token.length === 0 ? message : message.replaceAll(token, "[redacted]"),
      error?.retryable === true,
    );
  }
}
