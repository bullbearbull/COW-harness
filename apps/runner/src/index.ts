// Worker process execution and workspace management.

export {
  type CommandContext,
  type CommandInput,
  type CommandOptions,
  type CommandResult,
  type CommandRule,
  runCommand,
} from "./commands.js";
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
export {
  type GitCommitInput,
  type GitDiffInput,
  gitCommit,
  gitDiff,
  gitLog,
  gitStatus,
} from "./git-tools.js";
export { resolveInside } from "./paths.js";
export { ProcessTracker } from "./processes.js";
export { Workspaces, type WorkspacesOptions, type WorktreeStatus } from "./workspaces.js";
