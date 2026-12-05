import { AliasTable, isClosedThread, toolDefinitions } from "@cow-harness/protocol";
import { jsonSchema, type ToolSet, tool } from "ai";
import type { Board } from "../board.js";
import { aliasDecisionMemoryResult } from "../decision-memory.js";
import type { AppendInput, EventLog } from "../events/log.js";
import type { ModelAssignments } from "../models/assignments.js";
import type { ModelConnector } from "../models/connector.js";
import type { Layer, ToolName, ToolRunner } from "../tools/runner.js";
import { coordinatorInput, type MoveInput, orchestratorInput } from "./context.js";
import { decisionAnswerFence, threadClosed } from "./decision-outbox.js";
import { TOOL_DESCRIPTIONS } from "./prompts.js";

export interface MoveDeps {
  log: EventLog;
  board: Board;
  tools: ToolRunner;
  models: ModelConnector;
  assignments: ModelAssignments;
  /** Model calls in one move (06 §2: one move is one event in, one answer out). */
  maxSteps: number;
}

/**
 * Runs one move of a Coordinator or Orchestrator: the model reads its input
 * for one triggering event and calls tools until it stops (02 §2, 06 §2).
 * Ids are shown and taken as aliases from a table that lives for this move
 * only. The model connector makes the calls; each call it records is logged
 * as a `model.turn` with references and the hash of its redacted input.
 */
export async function runMove(
  deps: MoveDeps,
  agentId: string,
  triggerEventId: string,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  const agent = deps.board.getActor(agentId);
  const trigger = deps.log.get(triggerEventId);
  if (agent === undefined || trigger === undefined) throw new Error("move target disappeared");
  if (agent.kind !== "coordinator" && agent.kind !== "orchestrator") {
    throw new Error(`actor kind ${agent.kind} does not make moves`);
  }
  const layer: Layer = agent.kind;
  const projectId = trigger.line.project;
  const assignment = deps.assignments.forTurn(projectId, layer);
  const thread = layer === "orchestrator" ? deps.board.threadOfOrchestrator(agent.id) : undefined;
  if (layer === "orchestrator" && thread === undefined)
    throw new Error("orchestrator has no thread");
  const threadId = thread?.id ?? null;
  const actor = { kind: layer, id: agent.id } as const;
  if (trigger.line.type === "message.decision.answer" && thread && threadClosed(thread)) {
    decisionAnswerFence(deps.log, trigger, actor, thread, deps.board);
    return;
  }

  if (thread !== undefined && isClosedThread(thread.status)) {
    deps.board.recordClosedThreadRejection(
      thread,
      {
        actor,
        trust: "relay",
        threadId: thread.id,
        causedBy: trigger.line.id,
      },
      "wake",
    );
    return;
  }

  const aliases = new AliasTable();
  const input: MoveInput =
    thread === undefined
      ? coordinatorInput(deps, projectId, trigger, aliases)
      : orchestratorInput(deps, thread, agent.id, trigger, aliases);

  const callBase = { agent: actor, layer, projectId, threadId, triggerEventId };
  const available = new Set<string>(deps.tools.available(layer));
  const tools: ToolSet = {};
  for (const definition of toolDefinitions(layer)) {
    if (!available.has(definition.name)) continue;
    const { $schema: _dialect, ...parameters } = definition.parameters;
    tools[definition.name] = tool({
      description: TOOL_DESCRIPTIONS[definition.name as ToolName],
      inputSchema: jsonSchema<unknown>(parameters),
      execute: async (raw: unknown, { toolCallId }: { toolCallId: string }) => {
        signal?.throwIfAborted();
        const result = await deps.tools.run(
          callBase,
          definition.name,
          aliases.resolveDeep(raw),
          toolCallId,
          signal,
        );
        const view =
          definition.name === "memory_read"
            ? aliasDecisionMemoryResult(deps.board, deps.log, projectId, result, aliases)
            : result;
        return aliases.aliasDeep(view);
      },
    });
  }

  // A failed run ends the move; what already ran stays in the log, and the
  // connector records the failure next to the turns so the board can show
  // that the agent stopped.
  const answer = decisionAnswerFence(
    deps.log,
    trigger,
    actor,
    thread,
    deps.board,
    trigger.line.type !== "message.decision.answer" || deps.models.isAvailable(assignment.model),
  );
  if (answer === false) return;
  let succeeded = false;
  try {
    await deps.models.run({
      role: layer,
      ...assignment,
      system: input.system,
      prompt: input.prompt,
      tools,
      maxSteps: deps.maxSteps,
      ...(signal === undefined ? {} : { signal }),
      captureInput: true,
      record: (entry, snapshot, captureFailed) => {
        if (signal?.aborted) return;
        deps.log.appendModelTurn(
          {
            projectId,
            threadId,
            actor,
            trust: "relay",
            payload: { role: layer, refs: input.refs, ...entry },
            causedBy: triggerEventId,
          },
          snapshot,
          captureFailed,
        );
      },
    });
    signal?.throwIfAborted();
    succeeded = true;
  } finally {
    // A live terminal failure must settle the answer without allowing its
    // already-fenced model move to run again. An abort during engine shutdown
    // is recovered by the durable started marker on the next boot.
    if (answer !== undefined && !signal?.aborted) {
      await persistAnswerSettlement(
        deps.log,
        {
          projectId,
          threadId,
          actor,
          trust: "relay",
          type: "decision.answer_processed",
          payload: succeeded ? { decisionId: answer } : { decisionId: answer, reason: "failed" },
          causedBy: triggerEventId,
        },
        signal,
      );
    }
  }
}

// Retry only the terminal marker, never the fenced model move. Check the
// durable evidence every time in case a write committed before an error was
// observed. Exhaustion retains answer_started for startup recovery.
async function persistAnswerSettlement(log: EventLog, input: AppendInput, signal?: AbortSignal) {
  const { threadId, causedBy } = input;
  if (threadId === null || causedBy === undefined) return;
  let failure: unknown;
  for (const delay of [0, 25, 50]) {
    if (delay > 0) await new Promise<void>((resolve) => setTimeout(resolve, delay));
    if (signal?.aborted || !log.isOpen) return;
    try {
      if (
        !log.hasDecisionAnswerMarker(input.projectId, threadId, causedBy, [
          "decision.answer_processed",
        ])
      ) {
        log.append(input);
      }
      return;
    } catch (error) {
      failure = error;
    }
  }
  throw failure;
}
