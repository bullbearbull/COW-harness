import { z } from "zod";
import { GitSha, Text } from "./common.js";
import { DecisionId } from "./ids.js";

/**
 * 03 §4. A merge method. A project allows only some of them; the default is
 * squash alone (02 R7).
 */
export const MergeMethod = z.enum(["squash", "merge", "rebase"]);
export type MergeMethod = z.infer<typeof MergeMethod>;

/** 03 §4. Irreversible work only happens through a GuardedAction. */
export const GuardedAction = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("pr.merge"),
    repo: Text,
    pr: z.number().int().positive(),
    headSha: GitSha,
    method: MergeMethod,
  }),
  z.strictObject({
    type: z.literal("branch.delete"),
    repo: Text,
    branch: Text,
    sha: GitSha,
  }),
  z.strictObject({
    type: z.literal("preserved_ref.discard"),
    repo: Text,
    issueId: Text,
    ref: Text,
    sha: GitSha,
  }),
  z.strictObject({
    type: z.literal("message.external"),
    channel: Text,
    to: z.array(Text).min(1),
    body: Text,
  }),
]);
export type GuardedAction = z.infer<typeof GuardedAction>;

/** An owner's observation of a host result, not an instruction to merge. */
export const MergeHostOutcome = z.enum(["merged", "not_merged"]);
export type MergeHostOutcome = z.infer<typeof MergeHostOutcome>;

/** 03 §3. */
export const DecisionOption = z.strictObject({
  label: Text,
  consequence: Text,
  executes: z.boolean().optional(),
});
export type DecisionOption = z.infer<typeof DecisionOption>;

/** Refinement-free shape so that checkDecisionRequest can be used on it. */
export const DecisionRequestShape = z.strictObject({
  question: Text,
  options: z.array(DecisionOption).min(2).max(4),
  recommended: z.number().int().nonnegative(),
  reason: Text.optional(),
  action: GuardedAction.optional(),
});

export type DecisionRequestIssue = {
  path: PropertyKey[];
  message: string;
};

/**
 * Cross-field rules for a decision card (03 §3-4):
 * - `recommended` points at one of the options.
 * - With an `action`, some option must set `executes: true`, otherwise the card
 *   could never execute it.
 * - Without an `action`, no option may set `executes: true`.
 */
export function checkDecisionRequest(value: {
  options: DecisionOption[];
  recommended: number;
  action?: GuardedAction | undefined;
}): DecisionRequestIssue[] {
  const issues: DecisionRequestIssue[] = [];
  const executes = value.options.filter((option) => option.executes === true).length;

  if (value.recommended >= value.options.length) {
    issues.push({
      path: ["recommended"],
      message: `recommended must be less than the number of options (${value.options.length})`,
    });
  }

  if (value.action !== undefined && executes === 0) {
    issues.push({
      path: ["options"],
      message: "an option must set executes: true when the card carries an action",
    });
  }

  if (value.action === undefined && executes > 0) {
    issues.push({
      path: ["options"],
      message: "no option may set executes: true when the card has no action",
    });
  }

  return issues;
}

/** 03 §3-4. */
export const DecisionRequest = DecisionRequestShape.superRefine((value, ctx) => {
  for (const issue of checkDecisionRequest(value)) {
    ctx.addIssue({ code: "custom", path: issue.path, message: issue.message });
  }
});
export type DecisionRequest = z.infer<typeof DecisionRequestShape>;

/** 03 §3. Whether `chosen` exists on the card is checked by the engine. */
export const DecisionAnswer = z.strictObject({
  decisionId: DecisionId,
  chosen: z.number().int().nonnegative(),
});
export type DecisionAnswer = z.infer<typeof DecisionAnswer>;

/** 03 §3. A withdrawn card. */
export const DecisionClose = z.strictObject({
  decisionId: DecisionId,
  reason: Text,
});
export type DecisionClose = z.infer<typeof DecisionClose>;

export const PreservedRetirement = z.strictObject({
  lastConfirmedStage: z.enum(["not_started", "git_claimed", "git_deleted", "workspace_removed"]),
  remainingCleanup: z.array(z.enum(["verify_git_ref", "verify_workspace", "reconcile_listing"])),
});
export type PreservedRetirement = z.infer<typeof PreservedRetirement>;
