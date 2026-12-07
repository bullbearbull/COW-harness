import { DiffPreview, MAX_DIFF_FILES } from "./diff.js";
import {
  BranchDeleteNoEffectError,
  MergeNoEffectError,
  PullOpenNoEffectError,
  RepoHostError,
} from "./errors.js";
import { validateBranch, validatePullRequestNumber, validateRepo, validateSha } from "./names.js";
import type {
  BranchComparison,
  BranchProtectionStatus,
  PullRequestDiff,
  PullRequestFile,
  PullRequestOpened,
  PullRequestStatus,
  RepoHost,
  RepositoryIdentity,
} from "./types.js";

export interface GitHubOptions {
  token: string;
  apiUrl?: string;
  graphqlUrl?: string;
  apiVersion?: string;
  timeoutMs?: number;
  fetch?: typeof fetch;
}

type Json = Record<string, unknown>;
type Method = "GET" | "POST" | "PUT";

const UPDATE_REFS =
  "mutation($input: UpdateRefsInput!) { updateRefs(input: $input) { clientMutationId } }";
const GITHUB_API = "https://api.github.com";
const REVIEW_ITEMS_PER_PAGE = 100;
const MAX_REVIEW_PAGES = 5;
// Metadata and write receipts are smaller than reviews with long bodies and diff previews.
const MAX_JSON_BYTES = 4 * 1024 * 1024;
const MAX_REVIEW_JSON_BYTES = 32 * 1024 * 1024;
const MAX_DIFF_JSON_BYTES = 32 * 1024 * 1024;
const MAX_ERROR_JSON_BYTES = 64 * 1024;

class ResponseLimitError extends RepoHostError {
  constructor() {
    super("upstream", "GitHub returned a response larger than the allowed limit.");
  }
}
const TIMEOUT_STATUSES = new Set([408, 504, 522, 524]);

const BRANCH_CHANGED = "The branch head is not the approved head; nothing was deleted.";
const HEAD_CHANGED = "The pull request head changed; nothing was merged.";

function obj(value: unknown): Json {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new RepoHostError("upstream", "GitHub returned an unexpected response.");
  }
  return value as Json;
}

function list(value: unknown): unknown[] {
  if (!Array.isArray(value)) {
    throw new RepoHostError("upstream", "GitHub returned an unexpected response.");
  }
  return value;
}

function str(value: unknown): string {
  if (typeof value !== "string") {
    throw new RepoHostError("upstream", "GitHub returned an unexpected response.");
  }
  return value;
}

function num(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value)) {
    throw new RepoHostError("upstream", "GitHub returned an unexpected response.");
  }
  return value;
}

function pullFile(value: unknown): Omit<PullRequestFile, "patchTruncated"> {
  const row = obj(value);
  const status =
    row.status === "copied" ? "added" : row.status === "changed" ? "modified" : row.status;
  if (status !== "added" && status !== "modified" && status !== "removed" && status !== "renamed") {
    throw new RepoHostError("upstream", "GitHub returned an unexpected file status.");
  }
  return {
    path: str(row.filename),
    ...(status === "renamed" ? { previousPath: str(row.previous_filename) } : {}),
    status,
    additions: num(row.additions),
    deletions: num(row.deletions),
    patch: typeof row.patch === "string" ? row.patch : null,
  };
}

function actor(value: unknown): { author: string; authorIsBot: boolean } {
  const user = value == null ? {} : obj(value);
  return {
    author: typeof user.login === "string" ? user.login : "unknown",
    authorIsBot: user.type === "Bot",
  };
}

function pathComponent(value: string): string {
  return value.split("/").map(encodeURIComponent).join("/");
}

function repoPath(repo: string): string {
  validateRepo(repo);
  return `/repos/${pathComponent(repo)}`;
}

async function tryJson(
  response: Response,
  maxBytes = MAX_JSON_BYTES,
  deadline?: AbortSignal,
): Promise<unknown> {
  const reader = response.body?.getReader();
  if (reader === undefined) return undefined;
  const cancel = () => {
    void reader.cancel().catch(() => undefined);
  };
  deadline?.addEventListener("abort", cancel, { once: true });
  try {
    const decoder = new TextDecoder();
    let size = 0;
    const parts: string[] = [];
    for (;;) {
      if (deadline?.aborted) {
        cancel();
        return undefined;
      }
      const next = await reader.read();
      if (deadline?.aborted) return undefined;
      if (next.done) break;
      size += next.value.byteLength;
      if (size > maxBytes) {
        cancel();
        throw new ResponseLimitError();
      }
      parts.push(decoder.decode(next.value, { stream: true }));
    }
    parts.push(decoder.decode());
    return JSON.parse(parts.join(""));
  } catch (error) {
    if (error instanceof ResponseLimitError) throw error;
    return undefined;
  } finally {
    deadline?.removeEventListener("abort", cancel);
    reader.releaseLock();
  }
}

function hasNextPage(link: string | null): boolean {
  // Use the relation only. Never request the URL supplied by a remote response.
  for (const [, attributes] of (link ?? "").matchAll(/<[^>]*>([^<]*)/gu)) {
    const relation = /(?:^|;)\s*rel\s*=\s*(?:"([^"]*)"|([^;,\s]+))/iu.exec(attributes ?? "");
    if ((relation?.[1] ?? relation?.[2])?.split(/\s+/u).includes("next")) return true;
  }
  return false;
}

export class GitHubRepoHost implements RepoHost {
  readonly supportsDraftPullRequests = true;
  private readonly token: string;
  private readonly apiUrl: string;
  private readonly graphqlUrl: string | undefined;
  private readonly apiVersion: string;
  private readonly timeoutMs: number;
  private readonly fetcher: typeof fetch;

  constructor(options: GitHubOptions) {
    const apiUrl = (options.apiUrl ?? GITHUB_API).replace(/\/+$/, "");
    this.token = options.token;
    this.apiUrl = apiUrl;
    this.graphqlUrl =
      options.graphqlUrl?.trim() || (apiUrl === GITHUB_API ? `${GITHUB_API}/graphql` : undefined);
    this.apiVersion = options.apiVersion ?? "2022-11-28";
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.fetcher = options.fetch ?? globalThis.fetch;
  }

  repositoryIdentity(repo: string): RepositoryIdentity {
    validateRepo(repo);
    let api: URL;
    try {
      api = new URL(this.apiUrl);
    } catch {
      throw new RepoHostError(
        "forbidden",
        "The GitHub API address is invalid for Git publication.",
      );
    }
    if (api.protocol !== "https:" || api.username || api.password) {
      throw new RepoHostError(
        "forbidden",
        "The GitHub API host is not verified for Git publication.",
      );
    }
    return {
      host: api.host === "api.github.com" ? "github.com" : api.host,
      name: repo,
    };
  }

  sameRepositoryName(expected: string, observed: string): boolean {
    validateRepo(expected);
    validateRepo(observed);
    return expected.toLowerCase() === observed.toLowerCase();
  }

  private detail(value: unknown, privateFields: string[] = []): string {
    if (typeof value !== "string") return "";
    let clean = value;
    for (const secret of [this.token, ...privateFields]) {
      if (secret) clean = clean.split(secret).join("[redacted]");
    }
    return clean
      .replace(/\bauthorization\s*:[^\r\n]*/gi, "[redacted]")
      .replace(/\bbearer\s+[^\s,;]+/gi, "[redacted]")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 300);
  }

  private async request(
    url: string,
    method: Method,
    body?: object,
    signal = AbortSignal.timeout(this.timeoutMs),
    cache?: RequestCache,
  ): Promise<Response> {
    const headers = {
      Authorization: `Bearer ${this.token}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": this.apiVersion,
      "User-Agent": "cow-harness",
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    };
    try {
      return await this.fetcher(url, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        redirect: "error",
        signal,
        ...(cache === undefined ? {} : { cache }),
      });
    } catch (error) {
      if (error instanceof Error && ["AbortError", "TimeoutError"].includes(error.name)) {
        throw new RepoHostError("timeout", "The GitHub request timed out.", true);
      }
      throw new RepoHostError("upstream", "Could not reach GitHub.", true);
    }
  }

  private async httpError(
    response: Response,
    merge = false,
    privateFields?: string[],
    deadline?: AbortSignal,
  ) {
    const status = response.status;
    if (status === 404) return new RepoHostError("not_found", "GitHub resource was not found.");
    if (status === 401) return new RepoHostError("upstream", "GitHub rejected the token.");
    if (
      (status === 403 || status === 429) &&
      (response.headers.get("x-ratelimit-remaining") === "0" || response.headers.has("retry-after"))
    ) {
      const reset = response.headers.get("x-ratelimit-reset");
      const date = reset === null ? null : new Date(Number(reset) * 1000);
      const when = date && Number.isFinite(date.valueOf()) ? ` Reset: ${date.toISOString()}.` : "";
      return new RepoHostError("limit", `GitHub rate limit reached.${when}`, true);
    }
    if (merge && status === 409)
      return new MergeNoEffectError("conflict", HEAD_CHANGED, false, "head_changed");
    if (status === 409) return new RepoHostError("conflict", "GitHub reported a conflict.");
    if (status === 422 || (merge && status === 405)) {
      const raw = await tryJson(response, MAX_ERROR_JSON_BYTES, deadline).catch(() => undefined);
      const detail = this.detail(
        raw && typeof raw === "object" && "message" in raw ? raw.message : undefined,
        privateFields,
      );
      if (merge && status === 405) {
        return new MergeNoEffectError(
          "conflict",
          detail
            ? `The pull request cannot be merged: ${detail}`
            : "The pull request cannot be merged.",
          true,
        );
      }
      return new RepoHostError(
        "upstream",
        detail ? `GitHub rejected the request: ${detail}` : "GitHub rejected the request.",
      );
    }
    return new RepoHostError("upstream", `GitHub returned HTTP ${status}.`, status >= 500);
  }

  private async rest(
    path: string,
    method: Method = "GET",
    body?: object,
    options: {
      notFoundIsNull?: boolean;
      merge?: boolean;
      privateFields?: string[];
      maxBytes?: number;
      deadline?: AbortSignal;
    } = {},
  ): Promise<unknown> {
    const deadline = options.deadline ?? AbortSignal.timeout(this.timeoutMs);
    const response = await this.request(`${this.apiUrl}${path}`, method, body, deadline);
    if (options.notFoundIsNull && response.status === 404) return null;
    if (!response.ok)
      throw await this.httpError(response, options.merge, options.privateFields, deadline);
    if (response.status === 204) return undefined;
    const value = await tryJson(response, options.maxBytes, deadline);
    if (deadline.aborted && options.deadline !== undefined)
      throw new RepoHostError("timeout", "The GitHub request timed out.", true);
    if (value === undefined) throw new RepoHostError("upstream", "GitHub returned invalid JSON.");
    return value;
  }

  private async trackedBranch(repo: string, branch: string): Promise<string> {
    const sha = await this.branchHead(repo, branch);
    if (sha === null) {
      throw new RepoHostError("not_found", `Branch ${this.detail(branch)} was not found.`);
    }
    return sha;
  }

  async openPullRequest(
    input: Parameters<RepoHost["openPullRequest"]>[0],
  ): Promise<PullRequestOpened> {
    const prefix = repoPath(input.repo);
    validateBranch(input.head);
    validateBranch(input.base);
    const { title, head, base, body, draft } = input;
    const response = await this.request(`${this.apiUrl}${prefix}/pulls`, "POST", {
      title,
      head,
      base,
      body,
      ...(draft ? { draft } : {}),
    });
    if (!response.ok) {
      const error = await this.httpError(response, false, [title, body]);
      // These client-side refusals convey no successful mutation. Conflict and
      // validation errors can indicate a request already exists and stay unknown.
      if ([400, 401, 403, 404, 405, 429].includes(response.status)) {
        throw new PullOpenNoEffectError(
          error.error.code,
          error.error.message,
          error.error.retryable,
        );
      }
      throw error;
    }
    const data = obj(await tryJson(response));
    return {
      number: num(data.number),
      url: str(data.html_url),
      headSha: str(obj(data.head).sha),
      ...(data.draft === true ? { draft: true } : {}),
    };
  }

  async findOpenPullRequest(input: Parameters<RepoHost["openPullRequest"]>[0]) {
    const prefix = repoPath(input.repo);
    validateBranch(input.head);
    validateBranch(input.base);
    const query = new URLSearchParams({
      head: `${input.repo.split("/")[0]}:${input.head}`,
      base: input.base,
      state: "open",
      per_page: "100",
    });
    const data = list(await this.rest(`${prefix}/pulls?${query.toString()}`));
    // An incomplete page cannot prove uniqueness.
    if (data.length >= 100) return null;
    const matches = data.map(obj).filter((pull) => {
      if (
        pull.state !== "open" ||
        pull.title !== input.title ||
        (pull.body ?? "") !== input.body ||
        (input.draft && pull.draft !== true)
      )
        return false;
      const head = obj(pull.head);
      const base = obj(pull.base);
      if (head.repo === null || base.repo === null) return false;
      return (
        head.ref === input.head &&
        base.ref === input.base &&
        this.sameRepositoryName(input.repo, str(obj(head.repo).full_name)) &&
        this.sameRepositoryName(input.repo, str(obj(base.repo).full_name))
      );
    });
    const row = matches.length === 1 ? matches[0] : undefined;
    return row === undefined
      ? null
      : {
          number: num(row.number),
          url: str(row.html_url),
          headSha: str(obj(row.head).sha),
          ...(typeof row.draft === "boolean" ? { draft: row.draft } : {}),
        };
  }

  async pullRequestHead(repo: string, pr: number): Promise<string> {
    const prefix = repoPath(repo);
    validatePullRequestNumber(pr);
    return str(obj(obj(await this.rest(`${prefix}/pulls/${pr}`)).head).sha);
  }

  async pullRequestMergeResult(
    repo: string,
    pr: number,
  ): ReturnType<RepoHost["pullRequestMergeResult"]> {
    const prefix = repoPath(repo);
    validatePullRequestNumber(pr);
    const data = obj(await this.rest(`${prefix}/pulls/${pr}`));
    // GitHub exposes a test merge SHA before the PR actually merges.
    if (data.merged !== true || typeof data.merge_commit_sha !== "string") return null;
    const mergeSha = data.merge_commit_sha;
    validateSha(mergeSha);
    // A normal merge preserves the exact PR head as its second parent. Squash
    // and rebase rewrite it; the mutable PR head cannot fill the evidence gap.
    let mergedHeadSha: string | null = null;
    try {
      const commit = obj(await this.rest(`${prefix}/git/commits/${encodeURIComponent(mergeSha)}`));
      const parents = list(commit.parents);
      if (commit.sha === mergeSha && parents.length === 2) {
        validateSha(str(obj(parents[0]).sha));
        const head = str(obj(parents[1]).sha);
        validateSha(head);
        mergedHeadSha = head;
      }
    } catch (error) {
      if (!(error instanceof RepoHostError)) throw error;
    }
    return { mergeSha, mergedHeadSha };
  }

  async mergePullRequest(
    input: Parameters<RepoHost["mergePullRequest"]>[0],
  ): Promise<{ sha: string }> {
    const prefix = repoPath(input.repo);
    validatePullRequestNumber(input.pr);
    validateSha(input.headSha);
    const body = { merge_method: input.method, sha: input.headSha };
    const data = obj(
      await this.rest(`${prefix}/pulls/${input.pr}/merge`, "PUT", body, { merge: true }),
    );
    if (data.merged === false) {
      throw new MergeNoEffectError("conflict", "The host did not merge the pull request.", true);
    }
    if (data.merged !== true) {
      throw new RepoHostError("upstream", "GitHub did not confirm the merge result.");
    }
    const sha = str(data.sha);
    validateSha(sha);
    return { sha };
  }

  async defaultBranchProtection(repo: string): Promise<BranchProtectionStatus> {
    try {
      const prefix = repoPath(repo);
      const deadline = AbortSignal.timeout(Math.min(4_000, this.timeoutMs));
      const get = (suffix: string) =>
        this.request(`${this.apiUrl}${prefix}${suffix}`, "GET", undefined, deadline, "no-store");
      const unknown = (response: Response): BranchProtectionStatus => ({
        status: "unknown",
        reason: [401, 403, 404].includes(response.status)
          ? "access_unavailable"
          : "host_unavailable",
      });

      // Repository metadata identifies the actual default, which need not
      // be the base branch selected for this project.
      const info = await get("");
      if (!info.ok) return unknown(info);
      const branch = str(obj(await tryJson(info)).default_branch);
      validateBranch(branch);
      if (this.token !== "" && branch.includes(this.token))
        return { status: "unknown", reason: "incomplete" };
      const encoded = encodeURIComponent(branch);
      const branchResponse = await get(`/branches/${encoded}`);
      if (!branchResponse.ok) return unknown(branchResponse);
      const branchData = obj(await tryJson(branchResponse));
      if (typeof branchData.protected !== "boolean" || branchData.name !== branch)
        return { status: "unknown", reason: "incomplete" };

      // Unlike classic protection details, active rules only require Metadata:read.
      const rulesResponse = await get(`/rules/branches/${encoded}?per_page=100`);
      if (!rulesResponse.ok) return unknown(rulesResponse);
      if (/rel="next"/u.test(rulesResponse.headers.get("link") ?? ""))
        return { status: "unknown", reason: "incomplete" };
      const visibleRules = list(await tryJson(rulesResponse)).map(obj);
      // Use the same metadata read and total deadline; never attach results for
      // a confirmed former branch to the repository's current default branch.
      const confirmed = await get("");
      if (!confirmed.ok) return unknown(confirmed);
      const currentBranch = str(obj(await tryJson(confirmed)).default_branch);
      if (currentBranch === "") return { status: "unknown", reason: "incomplete" };
      if (currentBranch !== branch) return { status: "unknown", reason: "default_branch_changed" };
      const rules = visibleRules.map((entry) => str(entry.type));
      const protectedBranch = branchData.protected || rules.length > 0;
      // Branch endpoints often omit bypass actors. Only report affirmative
      // evidence, never private identifiers or the absence of exceptions.
      const visibleBypass = visibleRules.some(
        ({ bypass_actors }) =>
          Array.isArray(bypass_actors) &&
          bypass_actors.some(
            (actor: unknown) =>
              actor !== null &&
              typeof actor === "object" &&
              "actor_type" in actor &&
              typeof actor.actor_type === "string" &&
              actor.actor_type.length > 0,
          ),
      );
      // A protected branch can also have classic rules that this credential
      // cannot inspect. An unobserved individual rule is not proof of absence.
      return {
        status: protectedBranch ? "protected" : "unprotected",
        branch,
        pullRequestRequired: rules.includes("pull_request") || (protectedBranch ? null : false),
        forcePushBlocked: rules.includes("non_fast_forward") || (protectedBranch ? null : false),
        bypassVisibility: visibleBypass ? "exceptions_visible" : "unknown",
      };
    } catch {
      return { status: "unknown", reason: "host_unavailable" };
    }
  }

  async branchHead(repo: string, branch: string): Promise<string | null> {
    const prefix = repoPath(repo);
    validateBranch(branch);
    const data = await this.rest(
      `${prefix}/git/ref/heads/${pathComponent(branch)}`,
      "GET",
      undefined,
      {
        notFoundIsNull: true,
      },
    );
    if (data === null) return null;
    const object = obj(obj(data).object);
    if (object.type !== "commit") {
      throw new RepoHostError("upstream", "GitHub branch does not point to a commit.");
    }
    return str(object.sha);
  }

  async deleteBranch(input: Parameters<RepoHost["deleteBranch"]>[0]): Promise<void> {
    const graphql = this.graphqlUrl;
    if (!graphql) {
      throw new BranchDeleteNoEffectError(
        "invalid_input",
        "A custom GitHub API URL requires a GraphQL URL to delete a branch.",
      );
    }
    let repositoryId: string;
    let prefix: string;
    try {
      prefix = repoPath(input.repo);
      validateBranch(input.branch);
      validateSha(input.sha);
      repositoryId = str(obj(await this.rest(prefix)).node_id);
    } catch (error) {
      if (error instanceof RepoHostError) {
        throw new BranchDeleteNoEffectError(
          error.error.code,
          error.error.message,
          error.error.retryable,
        );
      }
      throw new BranchDeleteNoEffectError(
        "upstream",
        "GitHub branch deletion could not be prepared.",
      );
    }
    const variables = {
      input: {
        repositoryId,
        refUpdates: [
          {
            name: `refs/heads/${input.branch}`,
            beforeOid: input.sha,
            afterOid: "0".repeat(input.sha.length),
          },
        ],
      },
    };
    let detail = "";
    let outcomeUnknown = true;
    let timedOut = false;
    try {
      const response = await this.request(graphql, "POST", {
        query: UPDATE_REFS,
        variables,
      });
      if (TIMEOUT_STATUSES.has(response.status)) {
        timedOut = true;
      } else {
        if (response.status !== 200) outcomeUnknown = false;
        const value = obj(await tryJson(response));
        const errors = value.errors == null ? [] : list(value.errors);
        if (errors.length > 0) {
          outcomeUnknown = false;
          detail = this.detail(obj(errors[0]).message);
        } else if (response.status === 200) {
          obj(obj(value.data).updateRefs);
          return;
        }
      }
    } catch (error) {
      if (!(error instanceof RepoHostError)) throw error;
      timedOut ||= error.error.code === "timeout";
      detail = this.detail(error.message);
    }
    const unknownTimeout = () =>
      new RepoHostError(
        "timeout",
        "The GitHub branch deletion timed out; its outcome is unknown.",
        true,
      );
    let current: string | null;
    try {
      current = await this.branchHead(input.repo, input.branch);
    } catch (error) {
      if (timedOut && error instanceof RepoHostError) throw unknownTimeout();
      throw error;
    }
    if (current === null && outcomeUnknown) {
      try {
        // GitHub may return 404 when the repository is no longer visible.
        const verifiedId = str(obj(await this.rest(prefix)).node_id);
        if (verifiedId === repositoryId) return;
      } catch (error) {
        if (!(error instanceof RepoHostError)) throw error;
      }
      if (timedOut) throw unknownTimeout();
      throw new RepoHostError("upstream", "The GitHub branch deletion outcome is unknown.", true);
    }
    if (timedOut) throw unknownTimeout();
    if (current !== input.sha) throw new RepoHostError("conflict", BRANCH_CHANGED);
    throw new RepoHostError(
      "upstream",
      detail
        ? `GitHub could not delete the branch: ${detail}`
        : "GitHub could not delete the branch.",
    );
  }

  async compareBranches(repo: string, base: string, head: string): Promise<BranchComparison> {
    const prefix = repoPath(repo);
    validateBranch(base);
    validateBranch(head);
    const baseSha = await this.trackedBranch(repo, base);
    const headSha = await this.trackedBranch(repo, head);
    const data = obj(
      await this.rest(
        `${prefix}/compare/${encodeURIComponent(baseSha)}...${encodeURIComponent(headSha)}?per_page=100`,
        "GET",
        undefined,
        { maxBytes: MAX_DIFF_JSON_BYTES },
      ),
    );
    const commits = list(data.commits).map((item) => {
      const commit = obj(item);
      return { sha: str(commit.sha), message: str(obj(commit.commit).message) };
    });
    const rawFiles = list(data.files);
    const files: BranchComparison["files"] = [];
    for (const item of rawFiles) {
      const file = obj(item);
      switch (file.status) {
        case "unchanged":
          continue;
        case "added":
        case "removed":
        case "modified":
        case "renamed":
        case "copied":
        case "changed":
          files.push({
            path: str(file.filename),
            status: file.status,
            ...(typeof file.previous_filename === "string"
              ? { previousPath: file.previous_filename }
              : {}),
          });
          break;
        default:
          throw new RepoHostError("upstream", "GitHub returned an unexpected file status.");
      }
    }
    return {
      baseSha,
      headSha,
      mergeBaseSha: str(obj(data.merge_base_commit).sha),
      aheadBy: num(data.ahead_by),
      behindBy: num(data.behind_by),
      commits,
      commitsTruncated: num(data.total_commits) > commits.length,
      files,
      filesTruncated: rawFiles.length >= 300,
    };
  }

  async pullRequestDiff(repo: string, pr: number): Promise<PullRequestDiff> {
    const prefix = repoPath(repo);
    validatePullRequestNumber(pr);
    const readRevision = async () => {
      const data = obj(await this.rest(`${prefix}/pulls/${pr}`));
      return {
        headSha: str(obj(data.head).sha),
        baseSha: str(obj(data.base).sha),
        changedFiles: typeof data.changed_files === "number" ? num(data.changed_files) : undefined,
      };
    };
    const before = await readRevision();
    validateSha(before.headSha);
    validateSha(before.baseSha);
    // The comparison uses immutable commits, not the moving pull-request files URL.
    // GitHub returns the complete available file list on page one (up to 300);
    // per_page affects only the commits, which are not used here.
    const [comparison] = await Promise.allSettled([
      this.rest(
        `${prefix}/compare/${encodeURIComponent(before.baseSha)}...${encodeURIComponent(before.headSha)}?per_page=1&page=1`,
        "GET",
        undefined,
        { maxBytes: MAX_DIFF_JSON_BYTES },
      ),
    ]);
    const after = await readRevision();
    if (after.headSha !== before.headSha || after.baseSha !== before.baseSha) {
      throw new RepoHostError(
        "conflict",
        "The pull request changed while its diff was being read.",
        true,
      );
    }
    if (comparison.status === "rejected") throw comparison.reason;
    const data = obj(comparison.value);
    if (str(obj(data.base_commit).sha) !== before.baseSha) {
      throw new RepoHostError("upstream", "GitHub returned a diff for an unexpected base commit.");
    }
    const entries = list(data.files);
    const preview = new DiffPreview();
    for (const row of entries.slice(0, MAX_DIFF_FILES)) preview.add(pullFile(row));
    preview.truncated ||=
      entries.length > MAX_DIFF_FILES ||
      (before.changedFiles !== undefined && before.changedFiles > preview.files.length);
    return {
      headSha: before.headSha,
      baseSha: before.baseSha,
      files: preview.files,
      truncated: preview.truncated,
    };
  }

  private parsePullIdentity(
    data: Record<string, unknown>,
  ): Awaited<ReturnType<RepoHost["pullRequestIdentity"]>> {
    const head = obj(data.head);
    const headRepo = head.repo == null ? null : str(obj(head.repo).full_name);
    if (headRepo !== null) validateRepo(headRepo);
    const state = data.merged === true ? "merged" : data.state;
    if (state !== "open" && state !== "closed" && state !== "merged") {
      throw new RepoHostError("upstream", "GitHub returned an unexpected pull request state.");
    }
    return {
      number: num(data.number),
      url: str(data.html_url),
      state,
      headRef: str(head.ref),
      headRepo,
      baseRef: str(obj(data.base).ref),
      headSha: str(head.sha),
    };
  }

  async pullRequestIdentity(repo: string, pr: number): ReturnType<RepoHost["pullRequestIdentity"]> {
    const prefix = repoPath(repo);
    validatePullRequestNumber(pr);
    return this.parsePullIdentity(obj(await this.rest(`${prefix}/pulls/${pr}`)));
  }

  private async reviewPages<T>(
    path: string,
    parsePage: (value: unknown) => { rows: unknown[]; total?: unknown },
    parseItem: (item: unknown) => T,
    deadline: AbortSignal,
  ): Promise<{ items: T[]; partial: boolean }> {
    const items: T[] = [];
    let total: number | undefined;
    for (let page = 1; page <= MAX_REVIEW_PAGES; page++) {
      if (deadline.aborted) return { items, partial: true };
      try {
        // Keep the path tied to the validated repo, PR, and observed head.
        const response = await this.request(
          `${this.apiUrl}${path}?per_page=${REVIEW_ITEMS_PER_PAGE}${page === 1 ? "" : `&page=${page}`}`,
          "GET",
          undefined,
          deadline,
        );
        if (!response.ok) throw await this.httpError(response, false, undefined, deadline);
        const value = await tryJson(response, MAX_REVIEW_JSON_BYTES, deadline);
        if (deadline.aborted) return { items, partial: true };
        if (value === undefined)
          throw new RepoHostError("upstream", "GitHub returned invalid JSON.");
        const parsed = parsePage(value);
        const pageItems = parsed.rows.slice(0, REVIEW_ITEMS_PER_PAGE).map(parseItem);
        items.push(...pageItems);
        if (typeof parsed.total === "number" && Number.isSafeInteger(parsed.total)) {
          total = Math.max(total ?? 0, parsed.total);
        }
        const more =
          hasNextPage(response.headers.get("link")) ||
          (total !== undefined && total > items.length);
        if (parsed.rows.length > REVIEW_ITEMS_PER_PAGE || (more && pageItems.length === 0)) {
          return { items, partial: true };
        }
        if (!more) return { items, partial: false };
      } catch (error) {
        if (page === 1 && !deadline.aborted && !(error instanceof ResponseLimitError)) throw error;
        return { items, partial: true };
      }
    }
    return { items, partial: true };
  }

  async pullRequestStatus(repo: string, pr: number): Promise<PullRequestStatus> {
    const prefix = repoPath(repo);
    validatePullRequestNumber(pr);
    const deadline = AbortSignal.timeout(this.timeoutMs);
    const data = obj(await this.rest(`${prefix}/pulls/${pr}`, "GET", undefined, { deadline }));
    const identity = this.parsePullIdentity(data);
    validateSha(identity.headSha);
    const commit = `${prefix}/commits/${encodeURIComponent(identity.headSha)}`;
    const [runs, combined, reviews, comments] = await Promise.all([
      this.reviewPages(
        `${commit}/check-runs`,
        (value) => {
          const result = obj(value);
          return { rows: list(result.check_runs), total: result.total_count };
        },
        (item) => {
          const check = obj(item);
          return {
            name: str(check.name),
            status: str(check.status),
            conclusion: check.conclusion == null ? null : str(check.conclusion),
          };
        },
        deadline,
      ),
      this.reviewPages(
        `${commit}/status`,
        (value) => {
          const result = obj(value);
          return { rows: list(result.statuses), total: result.total_count };
        },
        (item) => {
          const check = obj(item);
          return {
            name: str(check.context),
            status: check.state === "pending" ? "pending" : "completed",
            conclusion: check.state === "pending" ? null : str(check.state),
          };
        },
        deadline,
      ),
      this.reviewPages(
        `${prefix}/pulls/${pr}/reviews`,
        (value) => ({ rows: list(value) }),
        (item) => {
          const review = obj(item);
          return {
            ...actor(review.user),
            state: str(review.state),
            submittedAt: typeof review.submitted_at === "string" ? review.submitted_at : null,
            body: typeof review.body === "string" ? review.body.slice(0, 2000) : "",
          };
        },
        deadline,
      ),
      this.reviewPages(
        `${prefix}/pulls/${pr}/comments`,
        (value) => ({ rows: list(value) }),
        (item) => {
          const comment = obj(item);
          return {
            ...actor(comment.user),
            path: str(comment.path),
            line: typeof comment.line === "number" ? comment.line : null,
            body: typeof comment.body === "string" ? comment.body.slice(0, 2000) : "",
          };
        },
        deadline,
      ),
    ]);
    const partial = {
      checkRuns: runs.partial,
      combinedStatuses: combined.partial,
      reviews: reviews.partial,
      reviewComments: comments.partial,
    };
    return {
      ...identity,
      mergeable: typeof data.mergeable === "boolean" ? data.mergeable : null,
      checks: [...runs.items, ...combined.items],
      reviews: reviews.items,
      reviewComments: comments.items,
      ...(Object.values(partial).some(Boolean) ? { partial } : {}),
    };
  }
}
