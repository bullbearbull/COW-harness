import { z } from "zod";
import { Text } from "./common.js";

/**
 * 04 §1. A role is one Worker configuration. The board name it is called by
 * (`@explore`) is its `id`.
 */
export const RoleId = z.enum(["worker", "explore", "search", "demo-tester"]);
export type RoleId = z.infer<typeof RoleId>;

/** 04 §1. The common effort step the model connector maps to provider settings. */
export const Effort = z.enum(["low", "medium", "high", "max"]);
export type Effort = z.infer<typeof Effort>;

/** 04 §1 `limits.budget`. */
export const RoleBudget = z.strictObject({
  unit: z.enum(["usd", "tokens"]),
  allowance: z.number().nonnegative().optional(), // optional allowance per cycle
  resetCron: Text.optional(), // set when the allowance resets on a schedule
  alertBelow: z.number().nonnegative().optional(), // warn below this remainder
});
export type RoleBudget = z.infer<typeof RoleBudget>;

/** 04 §1 `limits`. Counts are positive; only the budget fields are optional. */
export const RoleLimits = z.strictObject({
  maxRunMinutes: z.number().int().positive(),
  maxSteps: z.number().int().positive(),
  maxConcurrent: z.number().int().positive(),
  maxDirectiveChars: z.number().int().positive().optional(),
  budget: RoleBudget.optional(),
});
export type RoleLimits = z.infer<typeof RoleLimits>;

/** 04 §1. The effort range the Orchestrator may pick from for one call. */
export const RoleEffort = z.strictObject({
  default: Effort, // the assignment value, from model_assignment (02 R17)
  allowed: z.array(Effort).min(1),
});
export type RoleEffort = z.infer<typeof RoleEffort>;

/**
 * 04 §1. One role's configuration. `tools` is a list of Worker tool names; the
 * bundle per role is decided in a later issue, so it stays plain text here.
 */
export const RoleSpec = z
  .strictObject({
    id: RoleId,
    displayName: Text,
    defaultModel: Text, // assignment value, from model_assignment (02 R17)
    fallbackModels: z.array(Text), // models to move to when a limit hits (02 R8)
    effort: RoleEffort,
    tools: z.array(Text),
    writesBranch: z.boolean(), // true only for worker (02 P2)
    limits: RoleLimits,
    rules: Text, // rule block attached to every directive
    setup: z.array(Text).optional(), // workspace preparation commands
  })
  .superRefine((value, ctx) => {
    const expected = value.id === "worker";
    if (value.writesBranch !== expected) {
      ctx.addIssue({
        code: "custom",
        path: ["writesBranch"],
        message: `writesBranch must be ${expected} for role ${value.id}`,
      });
    }
    if (!value.effort.allowed.includes(value.effort.default)) {
      ctx.addIssue({
        code: "custom",
        path: ["effort", "default"],
        message: "effort.default must be one of effort.allowed",
      });
    }
  });
export type RoleSpec = z.infer<typeof RoleSpec>;

/** 04 §1. Only the worker role writes to the issue branch (02 P2). */
export function roleWritesBranch(role: RoleId): boolean {
  return role === "worker";
}

/**
 * 05 §1 `model_assignment.target`. A person sets a model for the Coordinator,
 * the Orchestrator or one role (02 R17).
 */
export const AssignmentTarget = z.union([
  z.literal("coordinator"),
  z.literal("orchestrator"),
  RoleId,
]);
export type AssignmentTarget = z.infer<typeof AssignmentTarget>;

/**
 * 05 §1 `model_assignment`. The Coordinator has no effort (02 R17), so an
 * effort on the Coordinator target is rejected.
 */
export const ModelAssignment = z
  .strictObject({
    target: AssignmentTarget,
    model: Text,
    effort: Effort.optional(),
  })
  .superRefine((value, ctx) => {
    if (value.target === "coordinator" && value.effort !== undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["effort"],
        message: "the coordinator assignment has no effort",
      });
    }
  });
export type ModelAssignment = z.infer<typeof ModelAssignment>;

/** 05 §1 `model_group`. A person-defined set of targets; default is every Worker role. */
export const ModelGroup = z.strictObject({
  id: Text,
  name: Text,
  targets: z.array(AssignmentTarget).min(1),
});
export type ModelGroup = z.infer<typeof ModelGroup>;

/** At least one of `model` or `effort` must be set to change anything. */
function checkChange(
  value: { model?: Text | undefined; effort?: Effort | undefined },
  ctx: z.RefinementCtx,
): void {
  if (value.model === undefined && value.effort === undefined) {
    ctx.addIssue({
      code: "custom",
      path: ["model"],
      message: "a change must set model or effort",
    });
  }
}

/**
 * 02 R17. The four ways a person changes model assignments: one target, a
 * group, everyone, or every target on one model.
 */
export const ModelAssignmentChange = z.discriminatedUnion("scope", [
  z
    .strictObject({
      scope: z.literal("one"),
      target: AssignmentTarget,
      model: Text.optional(),
      effort: Effort.optional(),
    })
    .superRefine((value, ctx) => {
      checkChange(value, ctx);
      if (value.target === "coordinator" && value.effort !== undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["effort"],
          message: "the coordinator assignment has no effort",
        });
      }
    }),
  z
    .strictObject({
      scope: z.literal("group"),
      groupId: Text,
      model: Text.optional(),
      effort: Effort.optional(),
    })
    .superRefine(checkChange),
  z
    .strictObject({
      scope: z.literal("all"),
      model: Text.optional(),
      effort: Effort.optional(),
    })
    .superRefine(checkChange),
  z
    .strictObject({
      scope: z.literal("model"),
      from: Text,
      to: Text,
    })
    .superRefine((value, ctx) => {
      if (value.from === value.to) {
        ctx.addIssue({
          code: "custom",
          path: ["to"],
          message: "to must differ from from",
        });
      }
    }),
]);
export type ModelAssignmentChange = z.infer<typeof ModelAssignmentChange>;
