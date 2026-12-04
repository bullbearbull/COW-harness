import { GitSha } from "@cow-harness/protocol";
import { RepoHostError } from "./errors.js";

export function validateRepo(repo: string): void {
  if (
    typeof repo !== "string" ||
    !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$(?![\s\S])/.test(repo) ||
    repo.split("/").some((part) => part === "." || part === "..")
  ) {
    throw new RepoHostError("invalid_input", "Invalid repository name.");
  }
}

export function validateBranch(branch: string): void {
  if (
    typeof branch !== "string" ||
    !branch ||
    branch.length > 255 ||
    Array.from(branch).some((part) => {
      const code = part.charCodeAt(0);
      return code <= 0x20 || (code >= 0x7f && code <= 0x9f) || /\s/.test(part);
    }) ||
    Array.from("~^:?*[\\").some((part) => branch.includes(part)) ||
    ["..", "@{", "//"].some((part) => branch.includes(part)) ||
    branch.startsWith("-") ||
    branch.startsWith("/") ||
    ["/", ".", ".lock"].some((part) => branch.endsWith(part))
  ) {
    throw new RepoHostError("invalid_input", "Invalid branch name.");
  }
}

export function validateSha(sha: string): void {
  if (!GitSha.safeParse(sha).success || (sha.length !== 40 && sha.length !== 64)) {
    throw new RepoHostError("invalid_input", "Invalid commit SHA.");
  }
}

export function validatePullRequestNumber(pr: number): void {
  if (!Number.isSafeInteger(pr) || pr <= 0) {
    throw new RepoHostError("invalid_input", "Invalid pull request number.");
  }
}
