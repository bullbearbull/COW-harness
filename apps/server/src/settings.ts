import {
  type BoundaryConfig,
  DEFAULT_BOUNDARY_ENABLED,
  DEFAULT_MERGE_METHODS,
  type ToggleCategory,
} from "@cow-harness/policy";
import { MergeMethod, RoleSpec } from "@cow-harness/protocol";
import { z } from "zod";
import type { ActorRow, ProjectRow } from "./board.js";
import { budgetCycle } from "./workers/budget-cron.js";

// Service settings that supply internal credentials, never model-provider keys.
const RESERVED_SERVER_SECRET_ENVS: ReadonlySet<string> = new Set([
  "COW_OWNER_TOKEN",
  "COW_MCP_READ_TOKEN",
  "COW_RUNNER_TOKEN",
  "COW_RUNNER_READ_TOKEN",
  "COW_GITHUB_TOKEN",
  "COW_GITHUB_APP_ID",
  "COW_GITHUB_APP_INSTALLATION_ID",
  "COW_GITHUB_APP_REPOSITORY_ID",
  "COW_GITHUB_APP_PRIVATE_KEY_FILE",
]);

export function isReservedServerSecretEnv(name: string): boolean {
  // Environment names on Windows are case-insensitive.
  return RESERVED_SERVER_SECRET_ENVS.has(name.toUpperCase());
}

const TOGGLES = Object.keys(DEFAULT_BOUNDARY_ENABLED) as ToggleCategory[];

export const PROJECT_HARD_STOP_PERCENT = 100;
const BudgetPercent = z.number().positive().max(PROJECT_HARD_STOP_PERCENT);

/** Optional private project-wide policy, separate from role budgets. */
export const StoredProjectBudget = z
  .strictObject({
    unit: z.enum(["tokens", "usd"]),
    allowance: z.number().positive().max(1e15),
    resetCron: z.string().min(1).max(128),
    alertPercents: z.array(BudgetPercent).max(100).default([]),
    maxPercent: BudgetPercent.default(98),
    graceMinutes: z.number().int().nonnegative().default(5),
    mode: z.enum(["soft", "hard"]).default("soft"),
  })
  .superRefine((config, ctx) => {
    if (
      config.alertPercents.some(
        (alert) =>
          alert >= (config.mode === "soft" ? config.maxPercent : PROJECT_HARD_STOP_PERCENT),
      )
    )
      ctx.addIssue({
        code: "custom",
        path: ["maxPercent"],
        message: "Must exceed every alert threshold.",
      });
    try {
      budgetCycle(config.resetCron, Date.UTC(2026, 0, 1), true);
    } catch {
      ctx.addIssue({ code: "custom", path: ["resetCron"], message: "Invalid UTC reset schedule." });
    }
  });
// Previously stored v28 soft-100 policies remain readable; new writes require a margin.
export const ProjectBudget = StoredProjectBudget.refine(
  (config) => config.mode === "hard" || config.maxPercent < PROJECT_HARD_STOP_PERCENT,
  { path: ["maxPercent"], message: "Soft stop threshold must be less than 100." },
);
export type ProjectBudget = z.infer<typeof ProjectBudget>;

/** 05 §1 `project.settings`: the parts the engine core reads. Other keys are kept as they are. */
export const ProjectSettings = z.looseObject({
  /** The repository and base branch Workers start from (04 §2 `RunContext.baseRef`). */
  repo: z.string().min(1).optional(),
  repoUrl: z.string().min(1).optional(),
  baseBranch: z.string().min(1).optional(),
  /** Last verified head at setup time; Worker execution still resolves live. */
  baseHead: z
    .string()
    .regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/)
    .optional(),
  /** Name of a runner-managed, preconfigured project check profile. */
  checkProfile: z.string().min(1).optional(),
  /** Programs and optional argument prefixes allowed for Worker commands. */
  workerCommands: z
    .array(
      z.strictObject({ program: z.string().min(1), argsPrefix: z.array(z.string()).optional() }),
    )
    .default([]),
  /** 04 §5. The branch name template; `<slug>` is replaced by the issue's slug. */
  branchTemplate: z.string().includes("<slug>").optional(),
  /** 02 R7, 03 §4. The merge methods a decision card may use. */
  mergeMethods: z.array(MergeMethod).min(1).optional(),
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

/** 04 §5. The default branch name template. */
export const DEFAULT_BRANCH_TEMPLATE = "cow/<slug>";

/** 04 §5. The branch name for a slug, from the project's template. */
export function branchName(settings: ProjectSettings, slug: string): string {
  return (settings.branchTemplate ?? DEFAULT_BRANCH_TEMPLATE).replace("<slug>", slug);
}

/** 02 R7. The merge methods the project allows; squash alone unless set. */
export function mergeMethods(settings: ProjectSettings): readonly MergeMethod[] {
  return settings.mergeMethods ?? DEFAULT_MERGE_METHODS;
}

/** 04 §1. A Worker actor's role settings, or undefined when they do not parse. */
export function roleSpec(actor: ActorRow): RoleSpec | undefined {
  const parsed = RoleSpec.safeParse(actor.workerSpec);
  return parsed.success ? parsed.data : undefined;
}
