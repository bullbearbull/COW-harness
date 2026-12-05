import type { RoleSpec } from "@cow-harness/protocol";
import { z } from "zod";
import type { ProjectSettings } from "../settings.js";
import { ToolFailure } from "../tools/errors.js";

const path = z.string().min(1);
const positiveInteger = z.number().int().positive();

export const CHECKPOINT_SELECTION = z.strictObject({
  alias: z.string().min(1).max(128),
});

export const WORKER_INPUTS = {
  read_file: z.strictObject({
    path,
    startLine: positiveInteger.optional(),
    endLine: positiveInteger.optional(),
  }),
  write_file: z.strictObject({ path, content: z.string() }),
  edit_file: z.strictObject({ path, oldText: z.string().min(1), newText: z.string() }),
  delete_file: z.strictObject({ path }),
  list_dir: z.strictObject({ path: path.optional() }),
  search_code: z.strictObject({
    query: z.string().min(1),
    regex: z.boolean().optional(),
    caseSensitive: z.boolean().optional(),
    path: path.optional(),
    maxResults: positiveInteger.optional(),
  }),
  run_command: z.strictObject({
    argv: z.array(z.string()).min(1),
    cwd: path.optional(),
    timeoutMs: positiveInteger.optional(),
  }),
  git_status: z.strictObject({}),
  git_diff: z.strictObject({ staged: z.boolean().optional(), paths: z.array(path).optional() }),
  git_commit: z.strictObject({
    message: z.string().min(1).max(10_000),
    paths: z.array(path).optional(),
  }),
  git_log: z.strictObject({ max: positiveInteger.optional() }),
  inspect_checkpoint: CHECKPOINT_SELECTION,
  apply_checkpoint: CHECKPOINT_SELECTION,
};

export type WorkerToolName = keyof typeof WORKER_INPUTS;

export const WORKER_TOOL_DESCRIPTIONS: Record<WorkerToolName, string> = {
  read_file: "Read a repository file, optionally selecting lines.",
  write_file: "Write a repository file.",
  edit_file: "Replace text in a repository file.",
  delete_file: "Remove a repository file.",
  list_dir: "List a directory in the workspace.",
  search_code: "Search text in the workspace.",
  run_command: "Run an allowed program with an argument vector, without a shell.",
  git_status: "Read workspace Git status.",
  git_diff: "Read workspace Git changes, optionally limited to paths or staged changes.",
  git_commit: "Commit workspace changes to the issue branch. Does not push.",
  git_log: "Read recent commits in the workspace.",
  inspect_checkpoint:
    "Inspect a verified retained checkpoint by its advertised alias without changing the workspace.",
  apply_checkpoint:
    "Explicitly fast-forward from the pinned base to a verified retained checkpoint by its advertised alias. Does not publish.",
};

const WRITES = new Set<WorkerToolName>([
  "write_file",
  "edit_file",
  "delete_file",
  "git_commit",
  "run_command",
]);

export function isCheckpointTool(
  name: WorkerToolName,
): name is "inspect_checkpoint" | "apply_checkpoint" {
  return name === "inspect_checkpoint" || name === "apply_checkpoint";
}

export function workerToolNames(spec: RoleSpec, canAccessCheckpoints = false): Set<WorkerToolName> {
  const names = new Set<WorkerToolName>();
  for (const name of spec.tools) {
    if (!isWorkerTool(name)) {
      throw new ToolFailure("invalid_input", "Worker role settings contain an unknown tool.");
    }
    if (!isCheckpointTool(name) && (spec.writesBranch || !WRITES.has(name))) names.add(name);
  }
  if (spec.writesBranch && canAccessCheckpoints) {
    if (names.has("git_diff") || spec.tools.includes("inspect_checkpoint"))
      names.add("inspect_checkpoint");
    if (names.has("git_commit") || spec.tools.includes("apply_checkpoint"))
      names.add("apply_checkpoint");
  }
  return names;
}

export function isWorkerTool(name: string): name is WorkerToolName {
  return Object.hasOwn(WORKER_INPUTS, name);
}

export function toolDenied(): ToolFailure {
  return new ToolFailure("forbidden", "This tool is not available to the session's role.");
}

export function checkWorkerTool(
  allowed: ReadonlySet<WorkerToolName>,
  commands: ProjectSettings["workerCommands"],
  name: string,
  raw: unknown,
): { name: WorkerToolName; input: unknown } {
  if (!isWorkerTool(name) || !allowed.has(name)) throw toolDenied();
  // AI SDK also validates the exposed schema; this is the execution boundary.
  const parsed = WORKER_INPUTS[name].safeParse(raw);
  if (!parsed.success) throw new ToolFailure("invalid_input", "Invalid Worker tool input.");
  const input = parsed.data;
  if ("path" in input && input.path !== undefined) checkPath(input.path);
  if ("paths" in input) for (const entry of input.paths ?? []) checkPath(entry);
  if ("cwd" in input && input.cwd !== undefined) checkPath(input.cwd);
  if ("argv" in input) checkCommand(commands, input.argv);
  if ("message" in input && input.message.trim().length === 0) {
    throw new ToolFailure("invalid_input", "A commit message must not be blank.");
  }
  return { name, input };
}

function checkPath(value: string): void {
  const parts = value.split(/[\\/]/);
  const first = parts.find((part) => part !== "" && part !== ".");
  if (
    /^[\\/]|^[a-z]:/i.test(value) ||
    value.includes("\0") ||
    value.startsWith("..") ||
    parts.includes("..") ||
    first?.toLowerCase() === ".git"
  ) {
    throw new ToolFailure(
      "forbidden",
      "Paths must stay inside the workspace and outside Git metadata.",
    );
  }
}

function checkCommand(commands: ProjectSettings["workerCommands"], argv: string[]): void {
  const [program = "", ...args] = argv;
  const basename = program.split(/[\\/:]/).at(-1) ?? "";
  if (
    program.length === 0 ||
    /[\0\r\n]/.test(program) ||
    /^git(?:\.exe|\.cmd|\.bat)?$/i.test(basename) ||
    !commands.some(
      (entry) =>
        entry.program === program && (entry.argsPrefix ?? []).every((arg, i) => args[i] === arg),
    )
  ) {
    const label = /^[a-z0-9_./\\:+-]{1,120}$/i.test(program) ? program : "(invalid program)";
    throw new ToolFailure("forbidden", `Command not allowed: ${label}.`);
  }
}
