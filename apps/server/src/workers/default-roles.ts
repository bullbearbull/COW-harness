import type { Engine } from "../engine.js";
import { ActorHandleConflict } from "../tools/errors.js";

/** Seed the native read-only role without overwriting saved operator settings. */
export function registerDefaultWorkerRoles(
  engine: Pick<Engine, "addWorker" | "board">,
  coordinatorStartupModel: string | undefined,
  warn: (message: string) => void,
): void {
  if (engine.board.getWorkerByRole("explore") !== undefined) return;
  const model = coordinatorStartupModel;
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
      limits: { maxRunMinutes: 20, maxSteps: 40, maxConcurrent: 2 },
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
