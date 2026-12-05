// GitHub and local git implementations of the repository host.

export {
  BranchDeleteNoEffectError,
  MergeNoEffectError,
  PullOpenNoEffectError,
  RepoHostError,
} from "./errors.js";
export { type GitHubOptions, GitHubRepoHost } from "./github.js";
export { type LocalGitOptions, LocalGitRepoHost } from "./local-git.js";
export {
  validateBranch,
  validatePullRequestNumber,
  validateRepo,
  validateSha,
} from "./names.js";
export type {
  BranchComparison,
  BranchProtectionStatus,
  PullRequestDiff,
  PullRequestFile,
  PullRequestMergeResult,
  PullRequestOpened,
  PullRequestStatus,
  RepoHost,
  RepositoryIdentity,
} from "./types.js";
