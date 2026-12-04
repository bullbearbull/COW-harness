import {
  type BoundaryConfig,
  DEFAULT_BOUNDARY_ENABLED,
  type ToggleCategory,
} from "@cow-harness/policy";
import { z } from "zod";
import type { ActorRow, ProjectRow, WorkerSpec } from "./board.js";

const TOGGLES = Object.keys(DEFAULT_BOUNDARY_ENABLED) as ToggleCategory[];

/** 05 §1 `project.settings`: the parts the engine core reads. Other keys are kept as they are. */
export const ProjectSettings = z.looseObject({
  /** The repository and base branch Workers start from (04 §4.1 `baseRef`). */
  repo: z.string().min(1).optional(),
  baseBranch: z.string().min(1).optional(),
  /** 02 P5. Lists and switches for the boundary check. */
  boundary: z
    .strictObject({
      enabled: z.partialRecord(
        z.enum(TOGGLES as [ToggleCategory, ...ToggleCategory[]]),
        z.boolean(),
      ),
      issueKeyPrefixes: z.array(z.string()),
      boardUrls: z.array(z.string()),
      internalNames: z.array(z.string()),
      personNames: z.array(z.string()),
      allowedSnippets: z.array(z.string()),
    })
    .partial()
    .optional(),
});
export type ProjectSettings = z.infer<typeof ProjectSettings>;

export function projectSettings(project: ProjectRow): ProjectSettings {
  return ProjectSettings.parse(project.settings);
}

/**
 * 02 P5. The boundary check config for a project: the defaults decided for
 * R2 (names and mentions on), the project's own switches and lists, its issue
 * key, and the display names of the people the engine knows.
 */
export function boundaryConfig(project: ProjectRow, people: ActorRow[]): BoundaryConfig {
  const boundary = projectSettings(project).boundary ?? {};
  return {
    enabled: { ...DEFAULT_BOUNDARY_ENABLED, ...boundary.enabled },
    issueKeyPrefixes: [project.key, ...(boundary.issueKeyPrefixes ?? [])],
    boardUrls: boundary.boardUrls ?? [],
    internalNames: boundary.internalNames ?? [],
    personNames: [...people.map((person) => person.displayName), ...(boundary.personNames ?? [])],
    allowedSnippets: boundary.allowedSnippets ?? [],
  };
}

/** 04 §1. A Worker's settings as stored on its actor row. */
export const WorkerSpecSchema = z.strictObject({
  capabilities: z.array(z.string()),
  branchPrefix: z.string().min(1),
  maxConcurrent: z.number().int().positive(),
});

export function workerSpec(actor: ActorRow): WorkerSpec | undefined {
  const parsed = WorkerSpecSchema.safeParse(actor.workerSpec);
  return parsed.success ? parsed.data : undefined;
}

/** 02 P2. A Worker whose capabilities include `code` writes to a branch. */
export function writesBranch(spec: WorkerSpec): boolean {
  return spec.capabilities.includes("code");
}
