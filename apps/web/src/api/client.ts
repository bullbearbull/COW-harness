import type { AssignmentTarget, ModelAssignmentChange } from "@cow-harness/protocol";
import { normalizeApiAddress } from "./address";
import { type MergeAnswerState, type MergeReview, reviewDisplayText } from "./merge-review";
import type {
  AssignmentChangeResult,
  AssignmentRow,
  AssignmentSettings,
  BalanceSource,
  CatalogModel,
  CatalogSettings,
  GroupInput,
  ModelGroup,
  ProviderAccount,
} from "./models";
import type { RepositorySettings, SetupStatus } from "./setup";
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
  return `${normalizeApiAddress(connection.baseUrl)}${path}`;
}

export function projectPath(connection: Connection): string {
  return `/api/projects/${encodeURIComponent(connection.projectId)}`;
}

type MessageReceipt = { messageId: string };
type ErrorResponse = { error?: { code?: unknown; message?: unknown; retryable?: unknown } };

export class ApiClient {
  private readonly mergeAnswers = new Map<string, MergeAnswerState>();

  constructor(
    protected readonly connection: Connection,
    private readonly fetchImpl: typeof fetch = globalThis.fetch,
  ) {}

  setupStatus(signal?: AbortSignal): Promise<SetupStatus> {
    return this.request(
      `/api/setup/status?projectId=${encodeURIComponent(this.connection.projectId)}`,
      undefined,
      signal,
    );
  }

  saveOwnerName(displayName: string): Promise<{ displayName: string }> {
    return this.request(this.projectEndpoint("/setup/owner"), { displayName }, undefined, "PUT");
  }

  saveRepository(settings: RepositorySettings): Promise<RepositorySettings> {
    return this.request(this.projectEndpoint("/setup/repository"), settings, undefined, "PUT");
  }

  postChat(text: string): Promise<MessageReceipt> {
    return this.request(`${projectPath(this.connection)}/chat`, { text });
  }

  async listThreads(status?: string, signal?: AbortSignal): Promise<ThreadView[]> {
    const query = status === undefined ? "" : `?status=${encodeURIComponent(status)}`;
    const result = await this.request<{ threads: ThreadView[] }>(
      `${projectPath(this.connection)}/threads${query}`,
      undefined,
      signal,
    );
    return result.threads;
  }

  getThread(threadId: string, signal?: AbortSignal): Promise<ThreadDetail> {
    return this.request(`/api/threads/${encodeURIComponent(threadId)}`, undefined, signal);
  }

  postThreadMessage(threadId: string, text: string): Promise<MessageReceipt> {
    return this.request(`/api/threads/${encodeURIComponent(threadId)}/messages`, { text });
  }

  answerDecision(decisionId: string, chosen: number): Promise<MessageReceipt> {
    return this.request(`/api/decisions/${encodeURIComponent(decisionId)}/answer`, { chosen });
  }

  getMergeReview(decisionId: string, signal?: AbortSignal): Promise<MergeReview> {
    return this.request(
      `/api/decisions/${encodeURIComponent(decisionId)}/merge-review`,
      undefined,
      signal,
    );
  }

  /** Persist only a delivery flag, not a credential or request, across panel changes/reloads. */
  private mergeAnswerKey(decisionId: string): string {
    const { baseUrl, projectId } = this.connection;
    return `cow.merge-answer:${JSON.stringify([baseUrl, projectId, decisionId])}`;
  }

  mergeAnswerState(decisionId: string): MergeAnswerState | undefined {
    const current = this.mergeAnswers.get(decisionId);
    if (current !== undefined) return current;
    try {
      const saved = sessionStorage.getItem(this.mergeAnswerKey(decisionId));
      if (saved === "submitted") return saved;
      if (saved === "pending" || saved === "unconfirmed") return "unconfirmed";
    } catch {
      // An unavailable session store cannot remove the in-memory guard.
    }
    return undefined;
  }

  setMergeAnswerState(decisionId: string, state?: MergeAnswerState): void {
    if (state === undefined) this.mergeAnswers.delete(decisionId);
    else this.mergeAnswers.set(decisionId, state);
    try {
      const key = this.mergeAnswerKey(decisionId);
      if (state === undefined) sessionStorage.removeItem(key);
      else sessionStorage.setItem(key, state);
    } catch {
      // Still retain the flag for the lifetime of this connection.
    }
  }

  /** Merge evidence may contain source code or untrusted provider text. */
  reviewText(value: string): string {
    return reviewDisplayText(value, this.connection.token);
  }

  modelCatalog(): Promise<CatalogSettings> {
    return this.request(this.projectEndpoint("/models"));
  }

  async listModels(): Promise<CatalogModel[]> {
    return (await this.modelCatalog()).models;
  }

  modelAssignments(): Promise<AssignmentSettings> {
    return this.request(this.projectEndpoint("/model-assignments"));
  }

  async listAssignments(): Promise<AssignmentRow[]> {
    return (await this.modelAssignments()).assignments;
  }

  changeAssignments(
    change: ModelAssignmentChange,
    confirm?: AssignmentTarget[],
  ): Promise<AssignmentChangeResult> {
    return this.request(this.projectEndpoint("/model-assignments"), { change, confirm });
  }

  async listGroups(): Promise<ModelGroup[]> {
    return (await this.request<{ groups: ModelGroup[] }>(this.projectEndpoint("/model-groups")))
      .groups;
  }

  async createGroup(input: GroupInput): Promise<ModelGroup> {
    const result = await this.request<{ group: ModelGroup }>(
      this.projectEndpoint("/model-groups"),
      input,
    );
    return result.group;
  }

  async updateGroup(id: string, input: GroupInput): Promise<ModelGroup> {
    const result = await this.request<{ group: ModelGroup }>(
      this.projectEndpoint(`/model-groups/${encodeURIComponent(id)}`),
      input,
      undefined,
      "PUT",
    );
    return result.group;
  }

  async deleteGroup(id: string): Promise<void> {
    await this.request<void>(
      this.projectEndpoint(`/model-groups/${encodeURIComponent(id)}`),
      undefined,
      undefined,
      "DELETE",
    );
  }

  async listAccounts(): Promise<ProviderAccount[]> {
    const result = await this.request<{ accounts: ProviderAccount[] }>(
      this.projectEndpoint("/provider-accounts"),
    );
    return result.accounts;
  }

  async saveAccount(provider: string, balanceSource: BalanceSource): Promise<ProviderAccount> {
    const result = await this.request<{ account: ProviderAccount }>(
      this.projectEndpoint(`/provider-accounts/${encodeURIComponent(provider)}`),
      { balanceSource },
      undefined,
      "PUT",
    );
    return result.account;
  }

  private projectEndpoint(endpoint: string): string {
    return `${projectPath(this.connection)}${endpoint}`;
  }

  protected async request<T>(
    path: string,
    body?: object,
    signal?: AbortSignal,
    method = body === undefined ? "GET" : "POST",
    idempotencyKey?: string,
  ): Promise<T> {
    const url = apiUrl(this.connection, path);
    const headers = new Headers({ Authorization: `Bearer ${this.connection.token}` });
    if (body !== undefined) headers.set("Content-Type", "application/json");
    if (idempotencyKey !== undefined) headers.set("Idempotency-Key", idempotencyKey);
    const fetchImpl = this.fetchImpl;
    const response = await fetchImpl(url, {
      method,
      headers,
      signal,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (response.ok) {
      return response.status === 204 ? (undefined as T) : ((await response.json()) as T);
    }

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
