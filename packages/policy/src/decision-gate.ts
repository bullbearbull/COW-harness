// P1: decision gate. An irreversible action runs only through a card that the
// principal answered with the option that executes it (03 §4).

import type {
  DecisionId,
  DecisionOption,
  GitSha,
  GuardedAction,
  MergeMethod,
  Trust,
} from "@cow-harness/protocol";

import type { PolicyDenial, PolicyPass } from "./result.js";

/** 03 §4, 02 R7. The merge methods a project allows; the default is squash alone. */
export const DEFAULT_MERGE_METHODS: readonly MergeMethod[] = ["squash"];

/** 03 §3. A stored decision card and what has happened to it. */
export interface DecisionRecord {
  id: DecisionId;
  options: DecisionOption[];
  action?: GuardedAction;
  answer?: { chosen: number; trust: Trust };
  closed: boolean;
  executed: boolean;
}

/** The live state of the thing an action would touch, read just before it runs. */
export type LiveState =
  | { type: "pr.merge"; headSha: GitSha }
  | { type: "branch.delete"; sha: GitSha | null }
  | { type: "message.external" };

function denial(code: PolicyDenial["code"], message: string): PolicyDenial {
  return { ok: false, rule: "P1", code, message, retryable: false };
}

/** 03 §4. A card takes one answer, and only the principal may give it. */
export function checkDecisionAnswer(
  card: DecisionRecord,
  answer: { chosen: number; trust: Trust },
): PolicyPass | PolicyDenial {
  if (answer.trust !== "principal") {
    return denial("forbidden", "Only a principal answer can settle a decision card.");
  }
  if (card.closed) {
    return denial("conflict", "The decision card is closed.");
  }
  if (card.answer !== undefined) {
    return denial("conflict", "The decision card already has an answer.");
  }
  if (
    !Number.isInteger(answer.chosen) ||
    answer.chosen < 0 ||
    answer.chosen >= card.options.length
  ) {
    return denial("invalid_input", "The chosen option is not one of the card's options.");
  }
  return { ok: true };
}

/**
 * 03 §4. Checks a card's merge method when the card is created. A project
 * allows only some methods (02 R7). Other actions pass.
 */
export function checkMergeMethod(
  action: GuardedAction,
  allowed: readonly MergeMethod[],
): PolicyPass | PolicyDenial {
  if (action.type === "pr.merge" && !allowed.includes(action.method)) {
    return denial("invalid_input", "The project does not allow this merge method.");
  }
  return { ok: true };
}

function shortSha(sha: GitSha): string {
  return sha.slice(0, 12);
}

/** 03 §4. Rechecks the card and the live state before running the action. */
export function checkDecisionExecute(
  card: DecisionRecord,
  live: LiveState,
  allowedMergeMethods: readonly MergeMethod[],
): PolicyPass<GuardedAction> | PolicyDenial {
  const action = card.action;
  if (action === undefined) {
    return denial("forbidden", "The decision card carries no action to run.");
  }
  if (card.closed) {
    return denial("forbidden", "The decision card is closed.");
  }
  if (card.answer === undefined) {
    return denial("forbidden", "The decision card has no answer.");
  }
  if (card.answer.trust !== "principal") {
    return denial("forbidden", "Only a principal answer can run the action.");
  }
  if (card.options[card.answer.chosen]?.executes !== true) {
    return denial("forbidden", "The chosen option does not run the action.");
  }
  if (card.executed) {
    return denial("conflict", "The decision card has already been executed.");
  }
  if (live.type !== action.type) {
    return denial("invalid_input", "The live state does not match the card's action.");
  }

  if (action.type === "pr.merge") {
    if (live.type !== "pr.merge") {
      return denial("invalid_input", "The live state does not match the card's action.");
    }
    if (!allowedMergeMethods.includes(action.method)) {
      return denial("forbidden", "The project does not allow this merge method.");
    }
    if (live.headSha !== action.headSha) {
      return denial(
        "conflict",
        `The pull request head moved from ${shortSha(action.headSha)} to ${shortSha(live.headSha)}.`,
      );
    }
  }

  if (action.type === "branch.delete") {
    if (live.type !== "branch.delete") {
      return denial("invalid_input", "The live state does not match the card's action.");
    }
    if (live.sha === null) {
      return denial("conflict", "The branch no longer exists at a known commit.");
    }
    if (live.sha !== action.sha) {
      return denial(
        "conflict",
        `The branch head moved from ${shortSha(action.sha)} to ${shortSha(live.sha)}.`,
      );
    }
  }

  return { ok: true, value: action };
}
