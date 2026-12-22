import { isDeepStrictEqual } from "node:util";
import type { ReadReentryRequest } from "../db/read-recovery.js";
import type { ResumeAttemptKey } from "../db/resume-store.js";
import type { Engine } from "../engine.js";
import type { RunnerReadOnlyWorkspace } from "./runner-workspace.js";

type Dependencies = Pick<Engine, "inspectReadReentry" | "board" | "connector">;
const held = (reason: string) => ({ state: "held" as const, reason });

const checked = new WeakMap<
  object,
  {
    engine: Dependencies;
    request: ReadReentryRequest;
    generation: number;
    snapshot: unknown;
    signal: AbortSignal;
  }
>();

export function getReadReentryProof(engine: Dependencies, proof: object) {
  const entry = checked.get(proof);
  return entry?.engine === engine ? entry : undefined;
}

export function withReadReentryConversation<T extends { origin: ResumeAttemptKey }>(
  engine: Pick<Dependencies, "board" | "connector">,
  sessionId: string,
  state: T,
) {
  const row = engine.board.getSession(sessionId);
  const replay =
    row?.model == null
      ? undefined
      : engine.connector.prepareReadReplay(state.origin, row.model, row.effort);
  if (
    replay?.kind !== "ready" ||
    !replay.store.verifyReentryConversation(state.origin, replay.input.prompt)
  )
    return held("conversation_unverified");
  return { ...state, prompt: replay.input.prompt };
}

/** Internal preflight only. Conversation evidence comes from the durable journal. */
export async function preflightReadReentry(
  engine: Dependencies,
  workspace: Pick<RunnerReadOnlyWorkspace, "verifySavedReadCheckout">,
  request: ReadReentryRequest,
  generation: number,
  signal: AbortSignal,
) {
  request = structuredClone(request);
  function inspect() {
    const state = engine.inspectReadReentry(request, generation);
    return state.state === "ready"
      ? withReadReentryConversation(engine, request.sessionId, state)
      : state;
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
  if (signal.aborted || !isDeepStrictEqual(before, after)) return held("reentry_evidence_changed");
  checked.set(after, { engine, request, generation, snapshot: structuredClone(after), signal });
  return after;
}
