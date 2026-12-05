// Worker process execution and workspace management.

export type { BundleTarget } from "./bundles.js";

export {
  RunnerClient,
  type RunnerClientOptions,
  type RunnerToolCall,
  type WorkspaceRemoval,
} from "./client.js";

export {
  type CommandContext,
  type CommandInput,
  type CommandOptions,
  type CommandResult,
  type CommandRule,
  runCommand,
} from "./commands.js";
export { loadRunnerConfig, type RunnerConfig } from "./config.js";
export { RunnerError, type RunnerErrorCode } from "./errors.js";
export {
  type CodeMatch,
  type DirectoryEntry,
  deleteFile,
  type EditFileInput,
  editFile,
  listDir,
  type ReadFileInput,
  type ReadFileResult,
  readFile,
  type SearchCodeInput,
  searchCode,
  type WriteFileInput,
  writeFile,
} from "./files.js";
export type { PreparationState, SessionGeneration } from "./generation.js";
export {
  type GitCommitInput,
  type GitDiffInput,
  gitCommit,
  gitDiff,
  gitLog,
  gitStatus,
} from "./git-tools.js";
export { startRunner } from "./main.js";
export { resolveInside } from "./paths.js";
export { ProcessTracker } from "./processes.js";
export { createRunnerHandler, type RunnerHandlerOptions, type RunnerTool } from "./server.js";
export type { IdentityState as SessionTerminationState } from "./tracked-processes.js";
export {
  type PendingWorkspaceStatus,
  type PreparedWorktree,
  type WorkspaceStatus,
  Workspaces,
  type WorkspacesOptions,
  type WorktreeStatus,
} from "./workspaces.js";
