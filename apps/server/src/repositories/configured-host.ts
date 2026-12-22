import { isAbsolute } from "node:path";
import {
  BranchDeleteNoEffectError,
  GitHubRepoHost,
  LocalGitRepoHost,
  MergeNoEffectError,
  PullOpenNoEffectError,
  RepoHostError,
  validateRepo,
} from "../../../../packages/repo-host/src/index.js";
import { type RepoHost, unconnectedRepo } from "../ports.js";

type Environment = Readonly<Record<string, string | undefined>>;

export interface ConfiguredRepoHost {
  repo: RepoHost;
  /** Scope for new project settings. Never replaces an existing project setting. */
  repository?: string;
  /** Read source for exact engine-owned checkout bundles, never for publication. */
  checkoutSource?(repository: string): {
    source: string | URL;
    credential?: { origin: string; username: string; token: string };
  };
}

function tokenFrom(env: Environment): string {
  const token = env.COW_GITHUB_TOKEN;
  if (token === undefined || !/^[!-~]+$/u.test(token)) {
    throw new Error("Set COW_GITHUB_TOKEN in the server environment.");
  }
  return token;
}

export function configuredApi(
  value: string | undefined,
  setting: "COW_GITHUB_API_URL" | "COW_GITHUB_GRAPHQL_URL",
): string | undefined {
  if (value === undefined || value === "") return undefined;
  const invalid = () =>
    new Error(`${setting} must be an HTTPS URL without credentials, query or fragment.`);
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw invalid();
  }
  if (url.protocol !== "https:" || url.username || url.password || /[?#]/u.test(value)) {
    throw invalid();
  }
  return url.href;
}

export function configuredRepoHost(
  env: Environment,
  fetch?: typeof globalThis.fetch,
): ConfiguredRepoHost {
  const mode = env.COW_REPO_HOST;
  if (mode === undefined || mode === "") return { repo: unconnectedRepo };
  if (mode !== "github" && mode !== "local-git") {
    throw new Error("COW_REPO_HOST must be github or local-git.");
  }
  if (
    !env.COW_REPO_OWNER ||
    !env.COW_REPO_NAME ||
    env.COW_REPO_OWNER.includes("/") ||
    env.COW_REPO_NAME.includes("/")
  ) {
    throw new Error("Set COW_REPO_OWNER and COW_REPO_NAME for the configured repository host.");
  }
  const repository = `${env.COW_REPO_OWNER}/${env.COW_REPO_NAME}`;
  validateRepo(repository);
  let host: RepoHost;
  let hasGitHubGraphql = false;
  let checkoutSource: NonNullable<ConfiguredRepoHost["checkoutSource"]>;
  if (mode === "github") {
    const apiUrl = configuredApi(env.COW_GITHUB_API_URL, "COW_GITHUB_API_URL");
    let graphqlUrl = configuredApi(env.COW_GITHUB_GRAPHQL_URL, "COW_GITHUB_GRAPHQL_URL");
    if (graphqlUrl === undefined && apiUrl !== undefined) {
      const enterprise = new URL(apiUrl);
      if (/\/api\/v3\/?$/u.test(enterprise.pathname)) {
        enterprise.pathname = enterprise.pathname.replace(/\/api\/v3\/?$/u, "/api/graphql");
        graphqlUrl = enterprise.href;
      }
    }
    hasGitHubGraphql =
      graphqlUrl !== undefined ||
      apiUrl === undefined ||
      apiUrl.replace(/\/+$/u, "") === "https://api.github.com";
    const token = tokenFrom(env);
    const github = new GitHubRepoHost({ token, apiUrl, graphqlUrl, fetch });
    host = github;
    checkoutSource = (requested) => {
      const identity = github.repositoryIdentity(name(requested));
      const source = new URL(`https://${identity.host}/${identity.name}.git`);
      return { source, credential: { origin: source.origin, username: "x-access-token", token } };
    };
  } else {
    const path = env.COW_LOCAL_GIT_DIR;
    if (path === undefined || !isAbsolute(path) || path.includes("\0")) {
      throw new Error("COW_LOCAL_GIT_DIR must be an absolute Git directory inside the server.");
    }
    host = new LocalGitRepoHost({ repos: { [repository]: path } });
    checkoutSource = (requested) => {
      name(requested);
      return { source: path };
    };
  }
  const inScope = (requested: string) =>
    host.sameRepositoryName?.(repository, requested) ?? repository === requested;
  const outsideScope = "The repository is outside the configured host scope.";
  const name = (requested: string) => {
    if (inScope(requested)) return repository;
    throw new RepoHostError("forbidden", outsideScope);
  };
  const localRefusal = "Repository publication is disabled for the local-git host.";
  return {
    repository,
    checkoutSource,
    repo: {
      ...(mode === "github" && host.supportsDraftPullRequests
        ? { supportsDraftPullRequests: true }
        : {}),
      ...(host.repositoryIdentity === undefined
        ? {}
        : {
            repositoryIdentity: (requested: string) => host.repositoryIdentity?.(name(requested)),
          }),
      ...(host.sameRepositoryName === undefined
        ? {}
        : {
            sameRepositoryName: (expected: string, observed: string) =>
              host.sameRepositoryName?.(expected, observed) === true,
          }),
      branchHead: async (repo, branch) => host.branchHead(name(repo), branch),
      defaultBranchProtection: async (repo) =>
        (await host.defaultBranchProtection?.(name(repo))) ?? {
          status: "unknown",
          reason: "unsupported",
        },
      compareBranches: async (repo, base, head) => host.compareBranches(name(repo), base, head),
      pullRequestHead: async (repo, pr) => host.pullRequestHead(name(repo), pr),
      pullRequestIdentity: async (repo, pr) => host.pullRequestIdentity(name(repo), pr),
      pullRequestDiff: async (repo, pr) => host.pullRequestDiff(name(repo), pr),
      pullRequestStatus: async (repo, pr) => host.pullRequestStatus(name(repo), pr),
      pullRequestMergeResult: async (repo, pr) => host.pullRequestMergeResult(name(repo), pr),
      ...(host.findOpenPullRequest === undefined
        ? {}
        : {
            findOpenPullRequest: async (input: Parameters<RepoHost["openPullRequest"]>[0]) =>
              (await host.findOpenPullRequest?.({ ...input, repo: name(input.repo) })) ?? null,
          }),
      openPullRequest: async (input) => {
        if (mode === "local-git") throw new PullOpenNoEffectError("forbidden", localRefusal);
        if (!inScope(input.repo)) throw new PullOpenNoEffectError("forbidden", outsideScope);
        return host.openPullRequest({ ...input, repo: repository });
      },
      mergePullRequest: async (input) => {
        if (mode === "local-git") throw new MergeNoEffectError("forbidden", localRefusal);
        if (!inScope(input.repo)) throw new MergeNoEffectError("forbidden", outsideScope);
        return host.mergePullRequest({ ...input, repo: repository });
      },
      deleteBranch: async (input) => {
        if (mode === "local-git")
          throw new BranchDeleteNoEffectError("forbidden", localRefusal, false);
        if (!inScope(input.repo))
          throw new BranchDeleteNoEffectError("forbidden", outsideScope, false);
        if (!hasGitHubGraphql) {
          throw new BranchDeleteNoEffectError(
            "invalid_input",
            "Set COW_GITHUB_GRAPHQL_URL to the GitHub GraphQL HTTPS endpoint before deleting branches with this API URL.",
            false,
          );
        }
        return host.deleteBranch({ ...input, repo: repository });
      },
    },
  };
}
