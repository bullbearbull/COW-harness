import { isDeepStrictEqual } from "node:util";
import type { ReadReentryRequest } from "../db/read-recovery.js";
import type { Engine } from "../engine.js";
import type { RunnerReadOnlyWorkspace } from "./runner-workspace.js";

type Dependencies = Pick<Engine, "inspectReadReentry" | "board" | "connector">;
type Conversation = {
  projectId: string;
  sessionId: string;
  generation: number;
  checkpoint: number;
  prompt: unknown;
};

const held = (reason: string) => ({ state: "held" as const, reason });

/** Internal preflight only. The caller must supply independently verified Worker history. */
export async function preflightReadReentry(
  engine: Dependencies,
  workspace: Pick<RunnerReadOnlyWorkspace, "verifySavedReadCheckout">,
  request: ReadReentryRequest,
  generation: number,
  conversation: Conversation | undefined,
  signal: AbortSignal,
) {
  function inspect() {
    const state = engine.inspectReadReentry(request, generation);
    if (state.state !== "ready") return state;
    const row = engine.board.getSession(request.sessionId);
    const replay =
      row?.model == null
        ? undefined
        : engine.connector.prepareReadReplay(state.origin, row.model, row.effort);
    if (
      !conversation ||
      conversation.projectId !== request.projectId ||
      conversation.sessionId !== request.sessionId ||
      conversation.generation !== request.generation ||
      conversation.checkpoint !== request.checkpoint ||
      !Array.isArray(conversation.prompt) ||
      replay?.kind !== "ready" ||
      !isDeepStrictEqual(replay.input.prompt, conversation.prompt)
    )
      return held("conversation_unverified");
    return { ...state, prompt: replay.input.prompt };
  }

  const before = inspect();
  if (before.state !== "ready") return before;
  if (
    signal.aborted ||
    !(await workspace.verifySavedReadCheckout(engine.board, request, before.checkout, signal))
  )
    return held("checkout_unproven");
  const after = inspect();
  if (after.state !== "ready") return after;
  return !signal.aborted && isDeepStrictEqual(before, after)
    ? after
    : held("reentry_evidence_changed");
}
