import {
  type DiffLineAnchor,
  type DiffLineComment,
  type MergeHostOutcome,
  type ModelAssignmentChange,
  ThreadBlocker,
  type ThreadLifecycleAction,
} from "@cow-harness/protocol";
import { normalizeApiAddress } from "./address";
import {
  type MergeAnswerState,
  type MergeLineCommentPage,
  type MergeReview,
  newMergeAnswerKey,
  reviewDisplayText,
  storedMergeAnswer,
} from "./merge-review";
import type {
  AssignmentChangeRecord,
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
import type { RepositoryProtection, RepositorySettings, SetupStatus } from "./setup";
import type { ThreadDetail, ThreadMessagePage, ThreadView } from "./types";
import type {
  RoleBudgetView,
  UsageErrorPage,
  UsageErrorSource,
  UsageHistory,
  UsagePeriod,
} from "./usage";

export interface Connection {
  baseUrl: string;
  token: string;
  projectId: string;
}

export interface ProjectSummary {
  id: string;
  key: string;
  name: string;
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly retryable: boolean,
    readonly blockers: ThreadBlocker[] = [],
    readonly reason?: string,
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
type ErrorResponse = {
  reason?: unknown;
  blockers?: unknown;
  error?: { code?: unknown; message?: unknown; retryable?: unknown };
};

export type ProjectBudgetConfig = {
  unit: "usd" | "tokens";
  allowance: number;
  resetCron: string;
  maxPercent: number;
  graceMinutes: number;
  mode: "soft" | "hard";
  alertPercents: number[];
};

export type ProjectBudgetView = {
  status:
    | "unconfigured"
    | "tracking"
    | "stop_requested"
    | "invalid_settings"
    | "threshold_reached_unrecorded";
  config: ProjectBudgetConfig | null;
  usage: {
    knownUsed: string;
    unknownCalls: number;
    thresholdPercent: number;
    thresholdReached: boolean;
    truncated: boolean;
  } | null;
  stop:
    | (StopIdentity & {
        mode: "soft" | "hard";
        finishing: boolean;
        preservedSessions: number;
        unconfirmedSessions: number;
      })
    | null;
  heldSessions: HeldBudgetSession[];
  heldSessionsTruncated: boolean;
};

type StopIdentity = { causeSeq: number; requestedAt: string };
type ResumeBudgetInput = StopIdentity & {
  confirmedUnknownCalls: number;
  confirmedUnconfirmedSessions: number;
};
type HeldBudgetSession = StopIdentity & {
  sessionId: string;
  roleId: string;
  writes: boolean;
  state: "requested" | "preserved";
};

export class ApiClient {
  private readonly mergeAnswers = new Map<string, MergeAnswerState>();
  private readonly activeMergeAnswers = new Set<string>();

  constructor(
    protected readonly connection: Connection,
    private readonly fetchImpl: typeof fetch = globalThis.fetch,
  ) {}

  async listProjects(signal?: AbortSignal): Promise<ProjectSummary[]> {
    const result = await this.request<{ projects: ProjectSummary[] }>(
      "/api/projects",
      undefined,
      signal,
      "GET",
      undefined,
      "no-store",
    );
    return result.projects;
  }

  setupStatus(signal?: AbortSignal): Promise<SetupStatus> {
    return this.request(
      `/api/setup/status?projectId=${encodeURIComponent(this.connection.projectId)}`,
      undefined,
      signal,
    );
  }

  repositoryProtection(
    signal?: AbortSignal,
  ): Promise<{ repo: string; protection: RepositoryProtection; checkedAt?: string }> {
    return this.request(this.projectEndpoint("/setup/repository-protection"), undefined, signal);
  }

  saveOwnerName(displayName: string): Promise<{ displayName: string }> {
    return this.request(this.projectEndpoint("/setup/owner"), { displayName }, undefined, "PUT");
  }

  saveRepository(settings: RepositorySettings): Promise<RepositorySettings> {
    return this.request(this.projectEndpoint("/setup/repository"), settings, undefined, "PUT");
  }

  postChat(text: string, idempotencyKey?: string): Promise<MessageReceipt> {
    return this.request(
      `${projectPath(this.connection)}/chat`,
      { text },
      undefined,
      "POST",
      idempotencyKey,
    );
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

  async getThread(
    threadId: string,
    signal?: AbortSignal,
    cache?: RequestCache,
  ): Promise<ThreadDetail> {
    let nextCursor: string | undefined;
    const detail = await this.request<ThreadDetail>(
      `/api/threads/${encodeURIComponent(threadId)}`,
      undefined,
      signal,
      "GET",
      undefined,
      cache,
      (headers) => {
        const cursor = headers.get("X-Cow-Thread-Older-Cursor");
        if (cursor !== null) nextCursor = decodeURIComponent(cursor);
      },
    );
    return nextCursor === undefined ? detail : { ...detail, nextCursor };
  }

  getOlderThreadMessages(
    threadId: string,
    cursor: string,
    signal?: AbortSignal,
  ): Promise<ThreadMessagePage> {
    return this.request(
      `/api/threads/${encodeURIComponent(threadId)}?cursor=${encodeURIComponent(cursor)}`,
      undefined,
      signal,
    );
  }

  changeThreadLifecycle(
    threadId: string,
    action: ThreadLifecycleAction,
  ): Promise<{ status: string }> {
    return this.request(`/api/threads/${encodeURIComponent(threadId)}/lifecycle`, { action });
  }

  postThreadMessage(
    threadId: string,
    text: string,
    idempotencyKey?: string,
    signal?: AbortSignal,
  ): Promise<MessageReceipt> {
    return this.request(
      `/api/threads/${encodeURIComponent(threadId)}/messages`,
      { text },
      signal,
      "POST",
      idempotencyKey,
    );
  }

  answerDecision(
    decisionId: string,
    chosen: number,
    idempotencyKey?: string,
    signal?: AbortSignal,
  ): Promise<MessageReceipt> {
    return this.request(
      `/api/decisions/${encodeURIComponent(decisionId)}/answer`,
      { chosen },
      signal,
      "POST",
      idempotencyKey,
    );
  }

  recordMergeHostOutcome(decisionId: string, hostOutcome: MergeHostOutcome, signal?: AbortSignal) {
    return this.request<{ hostOutcome: MergeHostOutcome }>(
      `/api/decisions/${encodeURIComponent(decisionId)}/host-outcome`,
      { hostOutcome },
      signal,
    );
  }

  recheckMergeHostOutcome(decisionId: string, signal?: AbortSignal) {
    return this.request<{ hostOutcome: MergeHostOutcome; corrected: boolean }>(
      `/api/decisions/${encodeURIComponent(decisionId)}/host-outcome/recheck`,
      undefined,
      signal,
      "POST",
    );
  }

  getMergeReview(decisionId: string, signal?: AbortSignal): Promise<MergeReview> {
    return this.request(
      `/api/decisions/${encodeURIComponent(decisionId)}/merge-review`,
      undefined,
      signal,
    );
  }

  getMergeLineComments(
    decisionId: string,
    before: string | undefined,
    signal?: AbortSignal,
  ): Promise<MergeLineCommentPage> {
    const query = before === undefined ? "" : `?before=${encodeURIComponent(before)}`;
    return this.request(
      `/api/decisions/${encodeURIComponent(decisionId)}/merge-review/comments${query}`,
      undefined,
      signal,
    );
  }

  postMergeLineComment(
    decisionId: string,
    input: DiffLineAnchor & { body: string },
    key: string,
  ): Promise<{ comment: DiffLineComment }> {
    return this.request(
      `/api/decisions/${encodeURIComponent(decisionId)}/merge-review/comments`,
      input,
      undefined,
      "POST",
      key,
    );
  }

  /** Persist attempt metadata but never credentials, review text, or an answer body. */
  private mergeAnswerKey(decisionId: string): string {
    const { baseUrl, projectId } = this.connection;
    return `cow.merge-answer:${JSON.stringify([baseUrl, projectId, decisionId])}`;
  }

  mergeAnswerState(decisionId: string): MergeAnswerState | undefined {
    const current = this.mergeAnswers.get(decisionId);
    if (current !== undefined) return current;
    try {
      return storedMergeAnswer(sessionStorage.getItem(this.mergeAnswerKey(decisionId)));
    } catch {
      // An unavailable session store cannot remove the in-memory guard.
      return undefined;
    }
  }

  mergeAnswerInFlight(decisionId: string): boolean {
    return this.activeMergeAnswers.has(decisionId);
  }

  private setMergeAnswerState(decisionId: string, state: MergeAnswerState): void {
    this.mergeAnswers.set(decisionId, state);
    try {
      sessionStorage.setItem(this.mergeAnswerKey(decisionId), JSON.stringify(state));
    } catch {
      // Still retain the flag for the lifetime of this connection.
    }
  }

  /** Only a freshly observed open, unanswered card can unlock a lost reply. */
  async recoverMergeAnswer(
    threadId: string,
    decisionId: string,
    signal: AbortSignal,
  ): Promise<void> {
    if (this.mergeAnswerInFlight(decisionId)) return;
    const detail = await this.getThread(threadId, signal, "no-store");
    const card = detail.decisions.find(({ id }) => id === decisionId);
    const saved = this.mergeAnswerState(decisionId);
    if (
      !signal.aborted &&
      saved?.status === "unconfirmed" &&
      !this.mergeAnswerInFlight(decisionId) &&
      card?.id === decisionId &&
      card.status === "open" &&
      card.chosen === null &&
      card.answeredAt === null &&
      card.executedAt === null &&
      card.execution === null
    ) {
      this.setMergeAnswerState(decisionId, { ...saved, status: "retryable" });
    }
  }

  async sendMergeAnswer(decisionId: string, chosen: number): Promise<void> {
    const saved = this.mergeAnswerState(decisionId);
    if (
      this.mergeAnswerInFlight(decisionId) ||
      (saved !== undefined && saved.status !== "retryable")
    )
      return;
    const attempt =
      saved?.attempt?.chosen === chosen ? saved.attempt : { chosen, key: newMergeAnswerKey() };
    this.activeMergeAnswers.add(decisionId);
    try {
      // There is no persistent lock during preflight. Write it immediately
      // before sending because a lost response cannot establish the outcome.
      this.setMergeAnswerState(decisionId, { status: "unconfirmed", attempt });
      await this.answerDecision(decisionId, chosen, attempt.key);
      this.setMergeAnswerState(decisionId, { status: "submitted", attempt });
    } finally {
      this.activeMergeAnswers.delete(decisionId);
    }
  }

  /** Merge evidence may contain source code or untrusted provider text. */
  reviewText(value: string): string {
    return reviewDisplayText(value, this.connection.token);
  }

  projectBudget(signal?: AbortSignal): Promise<ProjectBudgetView> {
    return this.request(this.projectEndpoint("/budget"), undefined, signal);
  }

  saveProjectBudget(
    previous: ProjectBudgetConfig | null,
    config: Partial<ProjectBudgetConfig>,
  ): Promise<ProjectBudgetView> {
    return this.request(this.projectEndpoint("/budget"), { previous, config }, undefined, "PUT");
  }

  resumeProjectBudget(input: ResumeBudgetInput): Promise<ProjectBudgetView> {
    return this.request(this.projectEndpoint("/budget/resume"), input);
  }

  cancelHeldBudgetSession({
    sessionId,
    causeSeq,
    requestedAt,
    state,
  }: HeldBudgetSession): Promise<ProjectBudgetView> {
    return this.request(
      this.projectEndpoint(`/budget/held/${encodeURIComponent(sessionId)}/cancel`),
      { causeSeq, requestedAt, state },
    );
  }

  async roleBudgets(signal?: AbortSignal): Promise<RoleBudgetView[]> {
    const data = await this.request<{ budgets: RoleBudgetView[] }>(
      this.projectEndpoint("/role-budgets"),
      undefined,
      signal,
    );
    return data.budgets;
  }

  usageHistory(period: UsagePeriod, signal?: AbortSignal): Promise<UsageHistory> {
    const query = new URLSearchParams({ from: period.from, to: period.to });
    return this.request(this.projectEndpoint(`/usage?${query}`), undefined, signal);
  }

  usageErrors(
    period: UsagePeriod,
    cursor?: string,
    signal?: AbortSignal,
    source?: UsageErrorSource,
  ): Promise<UsageErrorPage> {
    const query = new URLSearchParams({ from: period.from, to: period.to });
    if (cursor !== undefined) query.set("cursor", cursor);
    if (source !== undefined) query.set("source", source);
    return this.request(this.projectEndpoint(`/usage/errors?${query}`), undefined, signal);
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
    confirm?: Pick<AssignmentChangeRecord, "target" | "from">[],
  ): Promise<AssignmentChangeResult> {
    return this.request(this.projectEndpoint("/model-assignments"), { change, confirm });
  }

  async listGroups(): Promise<ModelGroup[]> {
    return (await this.request<{ groups: ModelGroup[] }>(this.projectEndpoint("/model-groups")))
      .groups;
  }

  async createGroup(input: GroupInput, idempotencyKey?: string): Promise<ModelGroup> {
    const result = await this.request<{ group: ModelGroup }>(
      this.projectEndpoint("/model-groups"),
      input,
      undefined,
      "POST",
      idempotencyKey,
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

  async refreshAccount(provider: string): Promise<ProviderAccount> {
    const { account } = await this.request<{ account: ProviderAccount }>(
      this.projectEndpoint(`/provider-accounts/${encodeURIComponent(provider)}/refresh`),
      undefined,
      undefined,
      "POST",
    );
    return account;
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
    cache?: RequestCache,
    succeeded?: (headers: Headers) => void,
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
      ...(cache === undefined ? {} : { cache }),
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (response.ok) {
      succeeded?.(response.headers);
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
      Array.isArray(result?.blockers)
        ? result.blockers.flatMap((entry) => {
            const parsed = ThreadBlocker.safeParse(entry);
            return parsed.success ? [parsed.data] : [];
          })
        : [],
      typeof result?.reason === "string" ? result.reason : undefined,
    );
  }
}
