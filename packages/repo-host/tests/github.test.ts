import { describe, expect, it, vi } from "vitest";
import {
  BranchDeleteNoEffectError,
  MergeNoEffectError,
  PullOpenNoEffectError,
} from "../src/errors.js";
import { GitHubRepoHost, RepoHostError } from "../src/index.js";

const REPO = "owner/repository";
const ROOT = "https://api.github.com/repos/owner/repository";
const BASE = "a".repeat(40);
const HEAD = "b".repeat(40);
const TOKEN = "test-token-only";
const AUTH = `Bearer ${TOKEN}`;

function json(body: unknown, config?: ResponseInit): Response {
  return Response.json(body, config);
}

function host(...responses: (Response | Error)[]) {
  const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => {
    const response = responses.shift();
    if (!response) throw new Error("Unexpected request");
    if (response instanceof Error) throw response;
    return response;
  });
  return { fetch, adapter: new GitHubRepoHost({ token: TOKEN, fetch }) };
}

function commitRef(sha: string, type = "commit"): Response {
  return json({ object: { type, sha } });
}

function reviewRevision(changedFiles: number, head = HEAD, base = BASE): Response {
  return json({ changed_files: changedFiles, head: { sha: head }, base: { sha: base } });
}

function reviewFile(filename: string, fields: Record<string, unknown> = {}) {
  return {
    filename,
    additions: 1,
    deletions: 2,
    status: "modified",
    patch: "@@ -1,2 +1 @@\n+new",
    ...fields,
  };
}

function reviewComparison(files: unknown[], base = BASE): Response {
  // Further comparison pages contain commits only, not more changed files.
  return json(
    { files, base_commit: { sha: base } },
    {
      headers: { link: `<${ROOT}/compare/${base}...${HEAD}?page=2>; rel="next"` },
    },
  );
}

const merge = { repo: REPO, pr: 5, headSha: HEAD, method: "squash" } as const;

it("identifies the repository host from the configured API, not a project push URL", () => {
  expect(new GitHubRepoHost({ token: "fixture" }).repositoryIdentity("acme/app")).toEqual({
    host: "github.com",
    name: "acme/app",
  });
  const enterprise = new GitHubRepoHost({
    token: "fixture",
    apiUrl: "https://git.example.test:8443/api/v3",
  });
  expect(enterprise.repositoryIdentity("acme/app")).toEqual({
    host: "git.example.test:8443",
    name: "acme/app",
  });
});

describe("GitHub publication recovery", () => {
  const input = {
    repo: REPO,
    head: "cow/fixture",
    base: "main",
    title: "Fixture",
    body: "Checked.",
  };
  function pull(number: number, headRepo = REPO, baseRepo = REPO, baseRef = input.base) {
    return {
      number,
      state: "open",
      title: input.title,
      body: input.body,
      html_url: `https://github.com/${REPO}/pull/${number}`,
      head: { ref: input.head, sha: HEAD, repo: { full_name: headRepo } },
      base: { ref: baseRef, repo: { full_name: baseRepo } },
    };
  }
  it("reads only and excludes duplicate and mismatched repository/head/base results", async () => {
    const { adapter, fetch } = host(
      json([
        pull(1, "fork/fixture"),
        pull(2, REPO, "other/base"),
        pull(3, REPO, REPO, "other"),
        pull(4),
      ]),
      json([pull(4), pull(5)]),
    );
    expect(await adapter.findOpenPullRequest(input)).toMatchObject({ number: 4, headSha: HEAD });
    expect(await adapter.findOpenPullRequest(input)).toBeNull();
    const [url, request] = fetch.mock.calls[0] ?? [];
    expect(String(url)).toContain("/pulls?head=owner%3Acow%2Ffixture");
    expect(request?.method).toBe("GET");
  });
  it("distinguishes definitive refusal from an ambiguous upstream response", async () => {
    const { adapter } = host(json({}, { status: 403 }), json({}, { status: 502 }));
    await expect(adapter.openPullRequest(input)).rejects.toBeInstanceOf(PullOpenNoEffectError);
    await expect(adapter.openPullRequest(input)).rejects.not.toBeInstanceOf(PullOpenNoEffectError);
  });
});

describe("GitHub pull request diff", () => {
  it("pins file and patch evidence to the two commit SHAs and only reads the files page", async () => {
    const { adapter, fetch } = host(
      reviewRevision(4),
      reviewComparison([
        reviewFile("new.txt", { status: "renamed", previous_filename: "old.txt" }),
        reviewFile("deleted.txt", { status: "removed", additions: 0 }),
        reviewFile("added.txt", { status: "added", deletions: 0 }),
        reviewFile("fixture.bin", {
          status: "added",
          additions: 0,
          deletions: 0,
          patch: undefined,
        }),
      ]),
      reviewRevision(4),
    );
    await expect(adapter.pullRequestDiff(REPO, 5)).resolves.toMatchObject({
      baseSha: BASE,
      headSha: HEAD,
      truncated: false,
      files: [
        {
          path: "new.txt",
          previousPath: "old.txt",
          status: "renamed",
          additions: 1,
          deletions: 2,
          patch: expect.stringContaining("+new"),
          patchTruncated: false,
        },
        { path: "deleted.txt", status: "removed", additions: 0 },
        { path: "added.txt", status: "added", deletions: 0 },
        { path: "fixture.bin", status: "added", patch: null, patchTruncated: false },
      ],
    });
    expect(fetch.mock.calls.map(([url, init]) => [url, init?.method])).toEqual([
      [`${ROOT}/pulls/5`, "GET"],
      [`${ROOT}/compare/${BASE}...${HEAD}?per_page=1&page=1`, "GET"],
      [`${ROOT}/pulls/5`, "GET"],
    ]);
  });

  it("limits the comparison file page, each patch and the aggregate in valid UTF-8", async () => {
    const files = Array.from({ length: 210 }, (_, index) =>
      reviewFile(`file-${index}.txt`, { patch: "가".repeat(6000) }),
    );
    const { adapter, fetch } = host(
      reviewRevision(210),
      reviewComparison(files),
      reviewRevision(210),
    );
    const patchList = await adapter.pullRequestDiff(REPO, 5);
    expect(patchList.files).toHaveLength(200);
    expect(patchList.truncated).toBe(true);
    let total = 0;
    for (const { patch, patchTruncated } of patchList.files) {
      const bytes = Buffer.byteLength(patch ?? "");
      expect(bytes).toBeLessThanOrEqual(16 * 1024);
      expect(patch ?? "").not.toContain("\uFFFD");
      expect(patchTruncated).toBe(true);
      total += bytes;
    }
    expect(total).toBeLessThanOrEqual(128 * 1024);
    expect(patchList.files.at(-1)?.patch).toBeNull();
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it("reports a pinned comparison 404 as not found if both PR revisions still match", async () => {
    const { adapter } = host(reviewRevision(1), json({}, { status: 404 }), reviewRevision(1));
    await expect(adapter.pullRequestDiff(REPO, 5)).rejects.toMatchObject({
      error: { code: "not_found" },
    });
  });

  it.each(["head", "base", "head after missing comparison"] as const)(
    "discards a comparison when the PR revision changed while reading it (%s)",
    async (changed) => {
      const another = "c".repeat(40);
      const { adapter, fetch } = host(
        reviewRevision(1),
        changed === "head after missing comparison"
          ? json({}, { status: 404 })
          : reviewComparison([reviewFile("file.txt")]),
        changed === "base" ? reviewRevision(1, HEAD, another) : reviewRevision(1, another),
      );
      await expect(adapter.pullRequestDiff(REPO, 5)).rejects.toMatchObject({
        error: { code: "conflict", retryable: true },
      });
      expect(fetch.mock.calls.map(([url]) => url)).toEqual([
        `${ROOT}/pulls/5`,
        `${ROOT}/compare/${BASE}...${HEAD}?per_page=1&page=1`,
        `${ROOT}/pulls/5`,
      ]);
    },
  );

  it("rejects compare evidence claiming a different base", async () => {
    const { adapter } = host(
      reviewRevision(1),
      reviewComparison([reviewFile("file.txt")], "c".repeat(40)),
      reviewRevision(1),
    );
    await expect(adapter.pullRequestDiff(REPO, 5)).rejects.toMatchObject({
      error: { code: "upstream", message: expect.stringContaining("unexpected base") },
    });
  });
});

describe("GitHub repo host", () => {
  it("opens a pull request and sends guarded request options", async () => {
    const { adapter, fetch } = host(
      json({ number: 8, html_url: "https://host.invalid/pr", head: { sha: HEAD } }),
    );
    const input = {
      repo: REPO,
      head: "cow/topic",
      base: "main",
      title: "Title",
      body: "Description",
    };
    await expect(adapter.openPullRequest(input)).resolves.toEqual({
      number: 8,
      url: "https://host.invalid/pr",
      headSha: HEAD,
    });
    expect(fetch).toHaveBeenCalledExactlyOnceWith(`${ROOT}/pulls`, {
      method: "POST",
      body: JSON.stringify({
        title: input.title,
        head: input.head,
        base: input.base,
        body: input.body,
      }),
      redirect: "error",
      signal: expect.any(AbortSignal),
      headers: {
        Authorization: AUTH,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "cow-harness",
        "Content-Type": "application/json",
      },
    });
  });

  it("sends a requested draft and only reports draft when the GitHub response confirms it", async () => {
    const pull = { number: 8, html_url: "https://host.invalid/pr", head: { sha: HEAD } };
    const { adapter, fetch } = host(json({ ...pull, draft: true }), json(pull));
    const input = {
      repo: REPO,
      head: "cow/topic",
      base: "main",
      title: "Title",
      body: "Description",
      draft: true,
    } as const;
    await expect(adapter.openPullRequest(input)).resolves.toMatchObject({ draft: true });
    expect(fetch.mock.calls[0]).toEqual([
      `${ROOT}/pulls`,
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({
          title: input.title,
          head: input.head,
          base: input.base,
          body: input.body,
          draft: true,
        }),
      }),
    ]);
    await expect(adapter.openPullRequest(input)).resolves.not.toHaveProperty("draft");
  });

  it("reads a pull request head without a request body", async () => {
    const { adapter, fetch } = host(json({ head: { sha: HEAD } }));
    await expect(adapter.pullRequestHead(REPO, 5)).resolves.toBe(HEAD);
    expect(fetch).toHaveBeenCalledExactlyOnceWith(
      `${ROOT}/pulls/5`,
      expect.objectContaining({ method: "GET", body: undefined }),
    );
  });

  it("distinguishes definitive merge refusals from unconfirmed transport responses", async () => {
    const { adapter } = host(
      json({ message: "Pending checks." }, { status: 405 }),
      json({}, { status: 409 }),
      json({ merged: false, sha: null }),
      json({}, { status: 503 }),
    );
    await expect(adapter.mergePullRequest(merge)).rejects.toBeInstanceOf(MergeNoEffectError);
    await expect(adapter.mergePullRequest(merge)).rejects.toMatchObject({ reason: "head_changed" });
    await expect(adapter.mergePullRequest(merge)).rejects.toMatchObject({
      reason: "merge_refused",
    });
    await expect(adapter.mergePullRequest(merge)).rejects.not.toBeInstanceOf(MergeNoEffectError);
  });

  it("reads exact branch refs with encoded components", async () => {
    const { adapter, fetch } = host(
      commitRef(HEAD),
      json({}, { status: 404 }),
      commitRef(HEAD, "tag"),
    );
    await expect(adapter.branchHead(REPO, "cow/fix-export")).resolves.toBe(HEAD);
    await expect(adapter.branchHead(REPO, "feature/x#y")).resolves.toBeNull();
    await expect(adapter.branchHead(REPO, "feature/tag")).rejects.toMatchObject({
      error: { code: "upstream" },
    });
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      `${ROOT}/git/ref/heads/cow/fix-export`,
      `${ROOT}/git/ref/heads/feature/x%23y`,
      `${ROOT}/git/ref/heads/feature/tag`,
    ]);
  });

  it("merges only the approved head and maps merge conflicts", async () => {
    const { adapter, fetch } = host(
      json({ sha: BASE, merged: true }),
      json({}, { status: 409 }),
      json({ message: "A check is pending." }, { status: 405 }),
    );
    await expect(adapter.mergePullRequest(merge)).resolves.toEqual({ sha: BASE });
    expect(fetch.mock.calls[0]).toEqual([
      `${ROOT}/pulls/5/merge`,
      expect.objectContaining({
        method: "PUT",
        body: JSON.stringify({ merge_method: "squash", sha: HEAD }),
      }),
    ]);
    await expect(adapter.mergePullRequest(merge)).rejects.toMatchObject({
      outcome: "no_effect",
      reason: "head_changed",
      error: { code: "conflict", message: "The pull request head changed; nothing was merged." },
    });
    await expect(adapter.mergePullRequest(merge)).rejects.toMatchObject({
      outcome: "no_effect",
      reason: "merge_refused",
      error: {
        code: "conflict",
        message: "The pull request cannot be merged: A check is pending.",
      },
    });
  });

  it.each([40, 64])("deletes with a single atomic ref comparison (%i-byte hex)", async (length) => {
    const sha = "c".repeat(length);
    const { adapter, fetch } = host(
      json({ node_id: "repository-id" }),
      json({ data: { updateRefs: { clientMutationId: null } } }),
    );
    await adapter.deleteBranch({ repo: REPO, branch: "cow/change", sha });
    expect(fetch.mock.calls.map(([url, init]) => [url, init?.method])).toEqual([
      [ROOT, "GET"],
      ["https://api.github.com/graphql", "POST"],
    ]);
    expect(JSON.parse(String(fetch.mock.calls[1]?.[1]?.body))).toEqual({
      query:
        "mutation($input: UpdateRefsInput!) { updateRefs(input: $input) { clientMutationId } }",
      variables: {
        input: {
          repositoryId: "repository-id",
          refUpdates: [
            { name: "refs/heads/cow/change", beforeOid: sha, afterOid: "0".repeat(length) },
          ],
        },
      },
    });
  });

  it.each([
    { stillThere: false, code: "conflict" },
    { stillThere: true, code: "upstream" },
  ])("checks the ref after GraphQL rejection ($code)", async ({ stillThere, code }) => {
    const { adapter, fetch } = host(
      json({ node_id: "repository-id" }),
      json({ errors: [{ message: `Rejected ${TOKEN}` }] }),
      commitRef(stillThere ? HEAD : BASE),
    );
    await expect(
      adapter.deleteBranch({ repo: REPO, branch: "cow/change", sha: HEAD }),
    ).rejects.toMatchObject({
      error: { code, message: expect.not.stringContaining(TOKEN) },
    });
    expect(fetch.mock.calls[2]?.[0]).toBe(`${ROOT}/git/ref/heads/cow/change`);
    expect(fetch.mock.calls.some(([, init]) => init?.method === "DELETE")).toBe(false);
  });

  it.each([
    ["timeout", () => new DOMException("Request timed out", "TimeoutError")],
    ["transport failure", () => new TypeError("Connection lost")],
    ["unparseable body", () => new Response("incomplete")],
    ["gateway timeout", () => new Response("Gateway Timeout", { status: 504 })],
    ["edge timeout", () => json({ errors: [{ message: "Timed out" }] }, { status: 524 })],
    ["missing mutation payload", () => json({ data: { updateRefs: null } })],
  ] as const)("accepts an absent ref after an unknown outcome (%s)", async (_label, response) => {
    const { adapter, fetch } = host(
      json({ node_id: "repository-id" }),
      response(),
      json({}, { status: 404 }),
      json({ node_id: "repository-id" }),
    );
    await expect(
      adapter.deleteBranch({ repo: REPO, branch: "cow/change", sha: HEAD }),
    ).resolves.toBeUndefined();
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      ROOT,
      "https://api.github.com/graphql",
      `${ROOT}/git/ref/heads/cow/change`,
      ROOT,
    ]);
  });

  it.each([
    ["permission denied", () => json({}, { status: 403 })],
    ["repository not found", () => json({}, { status: 404 })],
    ["temporary failure", () => json({}, { status: 503 })],
    ["replacement repository", () => json({ node_id: "a-different-repository-id" })],
  ] as const)(
    "does not confirm a timed-out deletion when the ref is absent but access is unverified (%s)",
    async (_label, access) => {
      const { adapter, fetch } = host(
        json({ node_id: "repository-id" }),
        new Response("Gateway Timeout", { status: 504 }),
        json({}, { status: 404 }),
        access(),
      );
      await expect(
        adapter.deleteBranch({ repo: REPO, branch: "cow/change", sha: HEAD }),
      ).rejects.toMatchObject({
        error: {
          code: "timeout",
          message: expect.stringContaining("outcome is unknown"),
          retryable: true,
        },
      });
      expect(fetch.mock.calls[3]?.[0]).toBe(ROOT);
      expect(fetch.mock.calls[3]?.[1]?.method).toBe("GET");
    },
  );

  it("keeps a non-timeout deletion outcome unknown if the repository cannot be rechecked", async () => {
    const { adapter, fetch } = host(
      json({ node_id: "repository-id" }),
      new TypeError("Connection lost"),
      json({}, { status: 404 }),
      json({}, { status: 401 }),
    );
    await expect(
      adapter.deleteBranch({ repo: REPO, branch: "cow/change", sha: HEAD }),
    ).rejects.toMatchObject({
      error: {
        code: "upstream",
        message: expect.stringContaining("outcome is unknown"),
        retryable: true,
      },
    });
    expect(fetch.mock.calls[3]?.[0]).toBe(ROOT);
  });

  it.each([
    ["GraphQL errors", () => json({ errors: [{ message: "Mutation rejected" }] })],
    ["HTTP rejection", () => json({ message: "Mutation rejected" }, { status: 403 })],
  ] as const)("keeps conflict for an absent ref after %s", async (_label, response) => {
    const { adapter } = host(
      json({ node_id: "repository-id" }),
      response(),
      json({}, { status: 404 }),
    );
    await expect(
      adapter.deleteBranch({ repo: REPO, branch: "cow/change", sha: HEAD }),
    ).rejects.toMatchObject({ error: { code: "conflict" } });
  });

  it.each([
    ["still present", () => commitRef(HEAD)],
    ["at a different revision", () => commitRef(BASE)],
    ["lookup failed", () => new Response("Unavailable", { status: 503 })],
  ])("reports an unknown outcome when deletion timed out and the ref is %s", async (_, ref) => {
    const { adapter, fetch } = host(
      json({ node_id: "repository-id" }),
      new Response("Upstream timed out", { status: 504 }),
      ref(),
    );
    await expect(
      adapter.deleteBranch({ repo: REPO, branch: "cow/change", sha: HEAD }),
    ).rejects.toMatchObject({
      error: {
        code: "timeout",
        message: expect.stringContaining("outcome is unknown"),
        retryable: true,
      },
    });
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it("reads a custom REST endpoint without GraphQL and requires it only for deletion", async () => {
    const apiUrl = "https://git.example.invalid/api/v3";
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(commitRef(HEAD));
    const adapter = new GitHubRepoHost({ token: TOKEN, apiUrl, fetch });
    await expect(adapter.branchHead(REPO, "cow/change")).resolves.toBe(HEAD);
    await expect(
      adapter.deleteBranch({ repo: REPO, branch: "cow/change", sha: HEAD }),
    ).rejects.toMatchObject({
      error: {
        code: "invalid_input",
        message: expect.not.stringContaining(TOKEN),
        retryable: true,
      },
    });
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      `${apiUrl}/repos/${REPO}/git/ref/heads/cow/change`,
    ]);
  });

  it("certifies a missing GraphQL configuration refused deletion before any mutation", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    const adapter = new GitHubRepoHost({
      token: TOKEN,
      apiUrl: "https://git.example.test/api/v3",
      fetch,
    });
    await expect(
      adapter.deleteBranch({ repo: REPO, branch: "cow/change", sha: HEAD }),
    ).rejects.toBeInstanceOf(BranchDeleteNoEffectError);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("uses the provided GraphQL URL with a custom REST API URL", async () => {
    const apiUrl = "https://git.example.invalid/api/v3";
    const graphqlUrl = "https://git.example.invalid/api/graphql";
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(json({ node_id: "repository-id" }))
      .mockResolvedValueOnce(json({ data: { updateRefs: { clientMutationId: null } } }));
    const adapter = new GitHubRepoHost({ token: TOKEN, apiUrl, graphqlUrl, fetch });
    await adapter.deleteBranch({ repo: REPO, branch: "cow/change", sha: HEAD });
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([`${apiUrl}/repos/${REPO}`, graphqlUrl]);
  });

  it("pins comparison to the two heads and translates the returned lists", async () => {
    const files = Array.from({ length: 299 }, (_, index) => ({
      filename: `untouched-${index}`,
      status: "unchanged",
    }));
    files.push({ filename: "new", status: "renamed", ...{ previous_filename: "old" } });
    const { adapter, fetch } = host(
      commitRef(BASE),
      commitRef(HEAD),
      json({
        merge_base_commit: { sha: "c".repeat(40) },
        ahead_by: 2,
        behind_by: 1,
        total_commits: 2,
        commits: [{ sha: HEAD, commit: { message: "Add feature" } }],
        files,
      }),
    );
    await expect(adapter.compareBranches(REPO, "main", "cow/change")).resolves.toEqual({
      baseSha: BASE,
      headSha: HEAD,
      mergeBaseSha: "c".repeat(40),
      aheadBy: 2,
      behindBy: 1,
      commits: [{ sha: HEAD, message: "Add feature" }],
      commitsTruncated: true,
      files: [{ path: "new", status: "renamed", previousPath: "old" }],
      filesTruncated: true,
    });
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      `${ROOT}/git/ref/heads/main`,
      `${ROOT}/git/ref/heads/cow/change`,
      `${ROOT}/compare/${BASE}...${HEAD}?per_page=100`,
    ]);
  });

  it("fails a comparison before a compare request if its head is missing", async () => {
    const { adapter, fetch } = host(commitRef(BASE), json({}, { status: 404 }));
    await expect(adapter.compareBranches(REPO, "main", "missing")).rejects.toMatchObject({
      error: { code: "not_found", message: "Branch missing was not found." },
    });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("reads scoped pull identity without requesting checks, reviews or comments", async () => {
    const { adapter, fetch } = host(
      json({
        number: 5,
        html_url: "https://host.invalid/pr",
        merged: true,
        state: "closed",
        head: { ref: "cow/change", sha: HEAD, repo: { full_name: REPO } },
        base: { ref: "main" },
      }),
    );
    await expect(adapter.pullRequestIdentity(REPO, 5)).resolves.toMatchObject({
      number: 5,
      state: "merged",
      headRepo: REPO,
      headSha: HEAD,
    });
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([`${ROOT}/pulls/5`]);
  });

  it("collects pull request state, two check sources, reviews, and review comments", async () => {
    const body = "x".repeat(2100);
    const { adapter, fetch } = host(
      json({
        number: 5,
        html_url: "https://host.invalid/pr",
        merged: true,
        state: "closed",
        head: { ref: "cow/change", sha: HEAD, repo: { full_name: "fork/app" } },
        base: { ref: "main" },
        mergeable: null,
      }),
      json({ check_runs: [{ name: "lint", status: "completed", conclusion: "success" }] }),
      json({
        statuses: [
          { context: "legacy", state: "pending" },
          { context: "passed", state: "success" },
        ],
      }),
      json([
        { user: { login: "ci", type: "Bot" }, state: "COMMENTED", body },
        { user: null, state: "APPROVED" },
      ]),
      json([{ user: { login: "human", type: "User" }, path: "index.ts", line: 28, body }]),
    );
    await expect(adapter.pullRequestStatus(REPO, 5)).resolves.toEqual({
      number: 5,
      url: "https://host.invalid/pr",
      state: "merged",
      headRef: "cow/change",
      headRepo: "fork/app",
      baseRef: "main",
      headSha: HEAD,
      mergeable: null,
      checks: [
        { name: "lint", status: "completed", conclusion: "success" },
        { name: "legacy", status: "pending", conclusion: null },
        { name: "passed", status: "completed", conclusion: "success" },
      ],
      reviews: [
        {
          author: "ci",
          authorIsBot: true,
          state: "COMMENTED",
          submittedAt: null,
          body: body.slice(0, 2000),
        },
        { author: "unknown", authorIsBot: false, state: "APPROVED", submittedAt: null, body: "" },
      ],
      reviewComments: [
        {
          author: "human",
          authorIsBot: false,
          path: "index.ts",
          line: 28,
          body: body.slice(0, 2000),
        },
      ],
    });
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      `${ROOT}/pulls/5`,
      `${ROOT}/commits/${HEAD}/check-runs?per_page=100`,
      `${ROOT}/commits/${HEAD}/status?per_page=100`,
      `${ROOT}/pulls/5/reviews?per_page=100`,
      `${ROOT}/pulls/5/comments?per_page=100`,
    ]);
  });

  describe("bounded pull review evidence", () => {
    function pagedHost(pages: Record<string, Response>) {
      const fetch = vi.fn<typeof globalThis.fetch>(async (input) => {
        const url = String(input);
        if (url === `${ROOT}/pulls/5`) {
          return json({
            number: 5,
            html_url: "https://host.invalid/pr",
            state: "open",
            head: { ref: "cow/change", sha: HEAD, repo: { full_name: REPO } },
            base: { ref: "main" },
            mergeable: true,
          });
        }
        const response = pages[url];
        if (!response) throw new Error("Unexpected fixture request.");
        return response;
      });
      return { fetch, adapter: new GitHubRepoHost({ token: TOKEN, fetch }) };
    }

    const runs = `${ROOT}/commits/${HEAD}/check-runs?per_page=100`;
    const combined = `${ROOT}/commits/${HEAD}/status?per_page=100`;
    const reviews = `${ROOT}/pulls/5/reviews?per_page=100`;
    const comments = `${ROOT}/pulls/5/comments?per_page=100`;
    const hints = { headers: { link: '<https://unrelated.invalid/ignored>; rel="next"' } };
    const second = (url: string) => `${url}&page=2`;
    const check = (name: string) => ({ name, status: "completed", conclusion: "success" });

    it("collects all evidence pages using locally derived authenticated GET paths only", async () => {
      const { adapter, fetch } = pagedHost({
        [runs]: json({ total_count: 2, check_runs: [check("lint")] }, hints),
        [second(runs)]: json({ total_count: 2, check_runs: [check("types")] }),
        [combined]: json({ total_count: 2, statuses: [{ context: "legacy", state: "pending" }] }),
        [second(combined)]: json({
          total_count: 2,
          statuses: [{ context: "build", state: "success" }],
        }),
        [reviews]: json([{ state: "COMMENTED" }], hints),
        [second(reviews)]: json([{ state: "APPROVED" }]),
        [comments]: json([{ path: "first.ts", line: 1 }], hints),
        [second(comments)]: json([{ path: "second.ts", line: 2 }]),
      });

      const status = await adapter.pullRequestStatus(REPO, 5);
      expect(status.checks.map(({ name }) => name)).toEqual(["lint", "types", "legacy", "build"]);
      expect(status.reviews.map(({ state }) => state)).toEqual(["COMMENTED", "APPROVED"]);
      expect(status.reviewComments.map(({ path }) => path)).toEqual(["first.ts", "second.ts"]);
      expect(status).not.toHaveProperty("partial");
      expect(status.mergeable).toBe(true);
      expect(fetch.mock.calls.map(([url]) => url).sort()).toEqual(
        [
          `${ROOT}/pulls/5`,
          runs,
          combined,
          reviews,
          comments,
          ...[runs, combined, reviews, comments].map(second),
        ].sort(),
      );
      for (const [, init] of fetch.mock.calls) {
        expect(init).toMatchObject({
          method: "GET",
          redirect: "error",
          headers: { Authorization: AUTH },
        });
      }
    });

    it("reports the page cap and later source failure while retaining previously read evidence", async () => {
      const pages = {
        [runs]: json({ check_runs: [check("run-1")] }, hints),
        [combined]: json({ statuses: [] }),
        [reviews]: json([{ state: "COMMENTED" }], hints),
        [second(reviews)]: new Response(null, { status: 503 }),
        [comments]: json([]),
      };
      for (let page = 2; page <= 5; page++) {
        pages[`${runs}&page=${page}`] = json({ check_runs: [check(`run-${page}`)] }, hints);
      }
      const { adapter, fetch } = pagedHost(pages);
      const status = await adapter.pullRequestStatus(REPO, 5);
      expect(status.checks.map(({ name }) => name)).toEqual([
        "run-1",
        "run-2",
        "run-3",
        "run-4",
        "run-5",
      ]);
      expect(status.reviews.map(({ state }) => state)).toEqual(["COMMENTED"]);
      expect(status.partial).toEqual({
        checkRuns: true,
        combinedStatuses: false,
        reviews: true,
        reviewComments: false,
      });
      expect(status.mergeable).toBe(true);
      expect(fetch.mock.calls.map(([url]) => url).sort()).toEqual(
        [`${ROOT}/pulls/5`, ...Object.keys(pages)].sort(),
      );
    });

    it("cancels oversized streamed JSON and preserves finished review pages", async () => {
      const cancel = vi.fn();
      const chunk = new Uint8Array(1024 * 1024).fill(32);
      let produced = 0;
      const largeBody = new Response(
        new ReadableStream({
          pull(controller) {
            if (++produced <= 64) controller.enqueue(chunk);
            else controller.close();
          },
          cancel,
        }),
      );
      const { adapter } = pagedHost({
        [runs]: json({ check_runs: [check("kept")] }, hints),
        [second(runs)]: largeBody,
        [combined]: json({ statuses: [] }),
        [reviews]: json([]),
        [comments]: json([]),
      });
      const status = await adapter.pullRequestStatus(REPO, 5);
      expect(status.checks.map(({ name }) => name)).toEqual(["kept"]);
      expect(status.partial).toMatchObject({ checkRuns: true });
      expect(cancel).toHaveBeenCalledOnce();
      expect(produced).toBeLessThan(64);
    });

    it("uses one deadline from identity through every review page and cancels a waiting body", async () => {
      const deadline = new AbortController();
      const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
      try {
        let enter!: () => void;
        const entered = new Promise<void>((resolve) => {
          enter = resolve;
        });
        const cancel = vi.fn();
        const { adapter, fetch } = pagedHost({
          [runs]: json({ check_runs: [check("kept")] }, hints),
          [second(runs)]: new Response(
            new ReadableStream({ pull: enter, cancel }, { highWaterMark: 0 }),
          ),
          [combined]: json({ statuses: [] }),
          [reviews]: json([]),
          [comments]: json([]),
        });
        const pending = adapter.pullRequestStatus(REPO, 5);
        await entered;
        deadline.abort();
        const status = await pending;
        expect(status.checks.map(({ name }) => name)).toEqual(["kept"]);
        expect(status.partial).toMatchObject({ checkRuns: true });
        expect(cancel).toHaveBeenCalledOnce();
        expect(timeout).toHaveBeenCalledOnce();
        expect(fetch).toHaveBeenCalledTimes(6);
        for (const [, init] of fetch.mock.calls) expect(init?.signal).toBe(deadline.signal);
      } finally {
        timeout.mockRestore();
      }
    });

    it("keeps the existing upstream error for oversized non-review metadata", async () => {
      const cancel = vi.fn();
      const chunk = new Uint8Array(1024 * 1024).fill(32);
      let reads = 0;
      const { adapter } = host(
        new Response(
          new ReadableStream({
            pull(controller) {
              if (++reads <= 12) controller.enqueue(chunk);
              else controller.close();
            },
            cancel,
          }),
        ),
      );
      await expect(adapter.pullRequestIdentity(REPO, 5)).rejects.toMatchObject({
        error: { code: "upstream" },
      });
      expect(cancel).toHaveBeenCalledOnce();
      expect(reads).toBeLessThan(12);
    });

    it("preserves a typed first-page failure", async () => {
      const { adapter, fetch } = pagedHost({
        [runs]: json({ check_runs: [] }),
        [combined]: json({ statuses: [] }),
        [reviews]: new Response(null, { status: 404 }),
        [comments]: json([]),
      });
      await expect(adapter.pullRequestStatus(REPO, 5)).rejects.toMatchObject({
        error: { code: "not_found", message: "GitHub resource was not found." },
      });
      expect(fetch).toHaveBeenCalledTimes(5);
    });
  });

  it.each([false, true])("reads immutable merge evidence only (merged=%s)", async (merged) => {
    const mergeSha = "c".repeat(40);
    const moved = "d".repeat(40);
    const { adapter, fetch } = host(
      json({ merged, merge_commit_sha: mergeSha, head: { sha: moved } }),
      json({ sha: mergeSha, parents: [{ sha: BASE }, { sha: HEAD }] }),
    );
    await expect(adapter.pullRequestMergeResult(REPO, 5)).resolves.toEqual(
      merged ? { mergedHeadSha: HEAD, mergeSha } : null,
    );
    expect(fetch.mock.calls.map(([url, init]) => [url, init?.method])).toEqual([
      [`${ROOT}/pulls/5`, "GET"],
      ...(merged ? [[`${ROOT}/git/commits/${mergeSha}`, "GET"]] : []),
    ]);
  });

  it.each(["single parent", "wrong commit", "not found"] as const)(
    "does not infer a merged head from the live PR (%s)",
    async (outcome) => {
      const mergeSha = "c".repeat(40);
      const { adapter, fetch } = host(
        json({ merged: true, merge_commit_sha: mergeSha, head: { sha: HEAD } }),
        outcome === "not found"
          ? json({}, { status: 404 })
          : json({
              sha: outcome === "wrong commit" ? BASE : mergeSha,
              parents:
                outcome === "single parent" ? [{ sha: HEAD }] : [{ sha: BASE }, { sha: HEAD }],
            }),
      );
      await expect(adapter.pullRequestMergeResult(REPO, 5)).resolves.toEqual({
        mergeSha,
        mergedHeadSha: null,
      });
      expect(fetch.mock.calls.every(([, init]) => init?.method === "GET")).toBe(true);
    },
  );

  it("distinguishes an explicit refusal from an unconfirmed write response", async () => {
    const { adapter, fetch } = host(json({ merged: false }), json({ sha: BASE }));
    await expect(adapter.mergePullRequest(merge)).rejects.toMatchObject({
      outcome: "no_effect",
      reason: "merge_refused",
    });
    const ambiguous = await adapter.mergePullRequest(merge).catch((error: unknown) => error);
    expect(ambiguous).toMatchObject({ error: { code: "upstream" } });
    expect(ambiguous).not.toHaveProperty("outcome");
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it.each([
    [401, {}, "upstream", false],
    [403, { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1735689600" }, "limit", true],
    [429, { "retry-after": "5" }, "limit", true],
    [429, {}, "upstream", false],
    [403, {}, "upstream", false],
    [404, {}, "not_found", false],
    [409, {}, "conflict", false],
    [405, {}, "upstream", false],
    [422, {}, "upstream", false],
    [500, {}, "upstream", true],
    [503, {}, "upstream", true],
  ] as const)(
    "classifies HTTP %i and never echoes authorization",
    async (status, headers, code, retryable) => {
      const { adapter } = host(json({ message: `Authorization: ${AUTH}` }, { status, headers }));
      await expect(adapter.pullRequestHead(REPO, 5)).rejects.toMatchObject({
        error: { code, retryable, message: expect.not.stringContaining(TOKEN) },
      });
    },
  );

  it("includes an ISO rate-limit reset time", async () => {
    const { adapter } = host(
      json(
        {},
        {
          status: 403,
          headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1735689600" },
        },
      ),
    );
    await expect(adapter.pullRequestHead(REPO, 5)).rejects.toThrow(/2025-01-01T00:00:00\.000Z/);
  });

  it.each(["TimeoutError", "AbortError", "Error"])("sanitizes %s and bad JSON", async (name) => {
    const error = new Error(`Unauthorized ${TOKEN}`);
    error.name = name;
    const { adapter } = host(error, new Response(TOKEN), new Response(null, { status: 204 }));
    await expect(adapter.pullRequestHead(REPO, 5)).rejects.toMatchObject({
      error: {
        code: name === "Error" ? "upstream" : "timeout",
        retryable: true,
        message: expect.not.stringContaining(TOKEN),
      },
    });
    await expect(adapter.pullRequestHead(REPO, 5)).rejects.toThrow("GitHub returned invalid JSON.");
    await expect(adapter.pullRequestHead(REPO, 5)).rejects.toThrow(RepoHostError);
  });

  it("rejects bad input before making requests", async () => {
    const { adapter, fetch } = host();
    const work = [
      () => adapter.branchHead("owner/..", "main"),
      () => adapter.branchHead(REPO, "a..b"),
      () => adapter.branchHead(REPO, "bad/"),
      () => adapter.branchHead(REPO, "abc\x1f"),
      () => adapter.branchHead(REPO, "-arg"),
      () => adapter.compareBranches(REPO, "main", "bad branch"),
      () => adapter.deleteBranch({ repo: REPO, branch: "feature", sha: "A".repeat(40) }),
      () => adapter.mergePullRequest({ ...merge, pr: 0 }),
      () => adapter.pullRequestStatus(REPO, 1.2),
    ];
    for (const validate of work) {
      await expect(validate()).rejects.toMatchObject({ error: { code: "invalid_input" } });
    }
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe("default branch protection read", () => {
  it("reads the host default and active rules only through bounded GETs", async () => {
    const { adapter, fetch } = host(
      json({ default_branch: "release/current", private_notes: "private-placeholder" }),
      json({ name: "release/current", protected: true }),
      json([{ type: "pull_request" }, { type: "non_fast_forward" }]),
      json({ default_branch: "release/current" }),
    );
    await expect(adapter.defaultBranchProtection(REPO)).resolves.toEqual({
      status: "protected",
      branch: "release/current",
      pullRequestRequired: true,
      forcePushBlocked: true,
      bypassVisibility: "unknown",
    });
    expect(fetch.mock.calls.map(([url, options]) => [url, options?.method, options?.body])).toEqual(
      [
        [ROOT, "GET", undefined],
        [`${ROOT}/branches/release%2Fcurrent`, "GET", undefined],
        [`${ROOT}/rules/branches/release%2Fcurrent?per_page=100`, "GET", undefined],
        [ROOT, "GET", undefined],
      ],
    );
    expect(fetch.mock.calls.every(([, options]) => options?.redirect === "error")).toBe(true);
    expect(fetch.mock.calls.every(([, options]) => options?.cache === "no-store")).toBe(true);
  });

  it.each([
    [
      true,
      {
        status: "protected",
        branch: "main",
        pullRequestRequired: null,
        forcePushBlocked: null,
        bypassVisibility: "unknown",
      },
    ],
    [
      false,
      {
        status: "unprotected",
        branch: "main",
        pullRequestRequired: false,
        forcePushBlocked: false,
        bypassVisibility: "unknown",
      },
    ],
  ])(
    "distinguishes a classic protection flag (%s) from missing rule details",
    async (flag, expected) => {
      const { adapter } = host(
        json({ default_branch: "main" }),
        json({ name: "main", protected: flag }),
        json([]),
        json({ default_branch: "main" }),
      );
      await expect(adapter.defaultBranchProtection(REPO)).resolves.toEqual(expected);
    },
  );

  it("summarizes explicitly visible bypass evidence without disclosing actors", async () => {
    const { adapter, fetch } = host(
      json({ default_branch: "main" }),
      json({ name: "main", protected: true }),
      json([
        {
          type: "pull_request",
          bypass_actors: [
            {
              actor_id: 123456,
              actor_type: "Team",
              bypass_mode: "always",
              actor_name: "private-team",
            },
          ],
        },
      ]),
      json({ default_branch: "main" }),
    );
    const summary = await adapter.defaultBranchProtection(REPO);
    expect(summary).toEqual({
      status: "protected",
      branch: "main",
      pullRequestRequired: true,
      forcePushBlocked: null,
      bypassVisibility: "exceptions_visible",
    });
    expect(JSON.stringify(summary)).not.toMatch(/private-team|123456/);
    expect(fetch).toHaveBeenCalledTimes(4);
  });

  it("refuses old rules if the repository default changed before verification finished", async () => {
    const { adapter, fetch } = host(
      json({ default_branch: "old-main" }),
      json({ name: "old-main", protected: true }),
      json([{ type: "pull_request" }]),
      json({ default_branch: "new-main" }),
    );
    await expect(adapter.defaultBranchProtection(REPO)).resolves.toEqual({
      status: "unknown",
      reason: "default_branch_changed",
    });
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      ROOT,
      `${ROOT}/branches/old-main`,
      `${ROOT}/rules/branches/old-main?per_page=100`,
      ROOT,
    ]);
  });

  it.each([403, 404])(
    "returns a fixed unknown reason for HTTP %i without exposing the body",
    async (status) => {
      const { adapter } = host(
        json({ default_branch: "main" }),
        json({ name: "main", protected: false }),
        json({ message: `secret ${TOKEN} at https://user:private@host.invalid` }, { status }),
      );
      await expect(adapter.defaultBranchProtection(REPO)).resolves.toEqual({
        status: "unknown",
        reason: "access_unavailable",
      });
    },
  );

  it("returns only a reason code on network errors and stops before following pagination", async () => {
    const offline = host(new Error(`private diagnostic ${TOKEN}`));
    await expect(offline.adapter.defaultBranchProtection(REPO)).resolves.toEqual({
      status: "unknown",
      reason: "host_unavailable",
    });
    const paged = host(
      json({ default_branch: "main" }),
      json({ name: "main", protected: false }),
      json([], { headers: { Link: '<https://untrusted.invalid/>; rel="next"' } }),
    );
    await expect(paged.adapter.defaultBranchProtection(REPO)).resolves.toEqual({
      status: "unknown",
      reason: "incomplete",
    });
    expect(paged.fetch).toHaveBeenCalledTimes(3);
  });
});
