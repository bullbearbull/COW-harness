import type { Engine } from "../engine.js";
import { ActorHandleConflict } from "../tools/errors.js";

/** Seed native roles without overwriting saved operator settings. */
export function registerDefaultWorkerRoles(
  engine: Pick<Engine, "addWorker" | "board">,
  coordinatorStartupModel: string | undefined,
  warn: (message: string) => void,
  writeConfigured = false,
): void {
  const model = coordinatorStartupModel;
  if (writeConfigured && model?.trim() && engine.board.getWorkerByRole("worker") === undefined) {
    try {
      engine.addWorker({
        id: "worker",
        displayName: "Worker",
        defaultModel: model,
        fallbackModels: [],
        tools: [
          "read_file",
          "write_file",
          "edit_file",
          "delete_file",
          "list_dir",
          "search_code",
          "git_status",
          "git_diff",
          "git_log",
          "git_commit",
          "run_command",
        ],
        writesBranch: true,
        limits: { maxRunMinutes: 30, maxSteps: 200, maxConcurrent: 2 },
        effort: { allowed: ["low", "medium", "high"], default: "medium" },
        rules:
          "Work only in the assigned issue workspace. Commit approved changes. Never publish, push, or open a pull request.",
      });
    } catch (error) {
      if (!(error instanceof ActorHandleConflict)) throw error;
      warn("The default write Worker role was not registered: its handle is already in use.");
    }
  }
  if (engine.board.getWorkerByRole("explore") !== undefined) return;
  if (!model?.trim()) {
    warn(
      "The default explore role was not registered: no Coordinator startup model is configured.",
    );
    return;
  }
  try {
    engine.addWorker({
      id: "explore",
      displayName: "Explore",
      defaultModel: model,
      fallbackModels: [],
      tools: ["read_file", "list_dir", "search_code", "git_status", "git_diff", "git_log"],
      writesBranch: false,
      limits: { maxRunMinutes: 20, maxSteps: 100, maxConcurrent: 2 },
      effort: { allowed: ["low", "medium", "high"], default: "medium" },
      rules:
        "This is read-only exploration. Do not change files, run builds, or call external services. Report evidence with file paths and line numbers. If blocked, say what is blocking you and stop.",
    });
  } catch (error) {
    if (!(error instanceof ActorHandleConflict)) throw error;
    if (engine.board.getWorkerByRole("explore") === undefined) {
      warn("The default explore role was not registered: its handle is already in use.");
    }
  }
}
