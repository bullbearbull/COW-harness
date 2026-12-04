// Shared result types for the policy checks (P1, P2, P5, P6).

import type { ToolError } from "@cow-harness/protocol";

/** 02 §4. The policy rules this package enforces. */
export type PolicyRule = "P1" | "P2" | "P5" | "P6";

/**
 * A blocked check. The message is one English sentence and must never contain
 * the offending text or a secret value: report positions, categories or line
 * numbers instead.
 */
export type PolicyDenial = {
  ok: false;
  rule: PolicyRule;
  code: "forbidden" | "conflict" | "invalid_input";
  message: string;
  retryable: boolean;
};

/**
 * A passed check. A check that returns nothing passes as `{ ok: true }`; a
 * check with a value passes as `{ ok: true, value }`.
 */
/** Puts the spec's forbidden `void` form on one line, with its linter note. */
// biome-ignore lint/suspicious/noConfusingVoidType: the spec fixes this conditional type verbatim.
export type PolicyPass<T = void> = [T] extends [void] ? { ok: true } : { ok: true; value: T };

/** 03 §6. Turns a denial into a tool error whose message names the rule. */
export function toToolError(denial: PolicyDenial): ToolError {
  return {
    code: denial.code,
    message: `${denial.rule}: ${denial.message}`,
    retryable: denial.retryable,
  };
}
