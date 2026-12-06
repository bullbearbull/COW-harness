import { createHash } from "node:crypto";
import {
  type ActorRef,
  type AnyToolResult,
  CoordinatorToolName,
  OrchestratorToolName,
  type ToolError,
  ToolInputs,
} from "@cow-harness/protocol";
import type { Board } from "../board.js";
import type { EventLog } from "../events/log.js";
import { ToolFailure } from "./errors.js";
import { projectToolAuditInput } from "./project.js";
import { maskToolInput, maskValue } from "./redact.js";
import { requireOwnedIssue, requireOwnedThread } from "./thread-ownership.js";

export type Layer = "coordinator" | "orchestrator";
export type ToolName = keyof ToolInputs;

/** The agent move a tool call belongs to. */
export interface ToolCall {
  agent: ActorRef;
  layer: Layer;
  projectId: string;
  /** The Orchestrator's thread; null for the Coordinator. */
  threadId: string | null;
  /** The event that started this move (06 §1 `causedBy`). */
  triggerEventId: string;
  /** The `tool.call` event of this call, filled in by the runner. */
  callEventId: string;
}

/** A handler that waits on a port (a Worker, the repository host) is declared `async`. */
export type ToolHandler<K extends ToolName> = (
  input: ToolInputs[K],
  call: ToolCall,
) => unknown | Promise<unknown>;

/** Tells an `async` handler apart before it runs (see `ToolRunner#execute`). */
const AsyncFunction = (async () => undefined).constructor;

export type ToolHandlers = { [K in ToolName]?: ToolHandler<K> };

const LAYER_TOOLS: Record<Layer, readonly string[]> = {
  coordinator: CoordinatorToolName.options,
  orchestrator: OrchestratorToolName.options,
};

/**
 * Runs one tool call for an agent (02 §7, 03 §6):
 * layer check → input check → idempotency → handler → `ToolResult`.
 * The call and its result are both written to the event log (P9). Calls from
 * one agent run one at a time, so that a step with several tool calls changes
 * the board in a fixed order and an idempotency key is never raced.
 */
export class ToolRunner {
  readonly #log: EventLog;
  readonly #board: Board;
  readonly #handlers: ToolHandlers;
  readonly #queues = new Map<string, Promise<unknown>>();

  constructor(log: EventLog, board: Board, handlers: ToolHandlers) {
    this.#log = log;
    this.#board = board;
    this.#handlers = handlers;
  }

  /** The tools a layer may call that this engine implements, in protocol order. */
  available(layer: Layer): ToolName[] {
    return LAYER_TOOLS[layer].filter((name) => name in this.#handlers) as ToolName[];
  }

  run(
    call: Omit<ToolCall, "callEventId">,
    tool: string,
    input: unknown,
    callId: string,
    signal?: AbortSignal,
  ): Promise<AnyToolResult> {
    const key = call.agent.id;
    const previous = this.#queues.get(key) ?? Promise.resolve();
    const next = previous.then(() => this.#run(call, tool, input, callId, signal));
    const settled = next.catch(() => undefined);
    this.#queues.set(key, settled);
    void settled.then(() => {
      if (this.#queues.get(key) === settled) this.#queues.delete(key);
    });
    return next;
  }

  async #run(
    call: Omit<ToolCall, "callEventId">,
    tool: string,
    input: unknown,
    callId: string,
    signal?: AbortSignal,
  ): Promise<AnyToolResult> {
    signal?.throwIfAborted();
    if (!this.#log.isOpen) throw new Error("The engine is closed.");
    const projected = projectToolAuditInput(this.#board, call.projectId, tool, input);
    const safeInput = maskToolInput(projected);
    const inputHash =
      projected === null || canonicalJson(safeInput) === canonicalJson(projected)
        ? undefined
        : this.#board.auditInputFingerprint(canonicalJson(input ?? null));
    const recorded = this.#log.append({
      projectId: call.projectId,
      threadId: call.threadId,
      type: "tool.call",
      actor: call.agent,
      trust: "relay",
      payload: {
        tool,
        callId,
        input: safeInput,
        ...(inputHash === undefined ? {} : { inputHash }),
      },
      causedBy: call.triggerEventId,
    });
    const full: ToolCall = { ...call, callEventId: recorded.id };

    let result: AnyToolResult;
    try {
      result = { ok: true, data: await this.#execute(full, tool, input) };
    } catch (error) {
      result = { ok: false, error: toToolError(error) };
    }

    signal?.throwIfAborted();
    if (!this.#log.isOpen) throw new Error("The engine is closed.");
    this.#log.append({
      projectId: call.projectId,
      threadId: call.threadId,
      type: "tool.result",
      actor: call.agent,
      trust: "relay",
      payload: { callId, tool, result },
      causedBy: recorded.id,
    });
    return result;
  }

  async #execute(call: ToolCall, tool: string, raw: unknown): Promise<unknown> {
    if (!LAYER_TOOLS[call.layer].includes(tool)) {
      throw new ToolFailure("forbidden", `The ${call.layer} cannot use ${tool}.`);
    }
    const handler = this.#handlers[tool as ToolName] as ToolHandler<ToolName> | undefined;
    if (handler === undefined) {
      throw new ToolFailure("not_found", `${tool} is not available in this engine yet.`);
    }
    const parsed = ToolInputs.shape[tool as ToolName].safeParse(raw);
    if (!parsed.success) {
      if (tool === "memory_read" || tool === "memory_write" || tool === "request_thread") {
        throw new ToolFailure("invalid_input", `Input does not match ${tool}.`);
      }
      const detail = parsed.error.issues
        .slice(0, 5)
        .map((issue) => `${issue.path.join(".") || "input"}: ${issue.message}`)
        .join("; ");
      throw new ToolFailure("invalid_input", `Input does not match ${tool}: ${detail}.`);
    }
    const input = parsed.data as ToolInputs[ToolName] & { idempotencyKey?: string };

    // Board creates reserve their receipt in the same transaction as the
    // post and Worker reservations, before calling any gateway.
    if (tool === "comment_save" || (tool === "issue_save" && !("id" in input))) {
      return maskValue(await handler(input, call));
    }

    if (tool === "pr_open") return maskValue(await handler(input, call));
    const key = input.idempotencyKey;
    if (key === undefined) return maskValue(await handler(input, call));

    const decisionThread =
      tool === "decision_request" ? requireOwnedThread(this.#board, call) : undefined;

    if (tool === "issue_save") {
      // Issue updates can carry old and new tool receipts. Replay after
      // checking both scope and ownership, not after checking thread status.
      requireOwnedThread(this.#board, call);
      if ("id" in input && typeof input.id === "string")
        requireOwnedIssue(this.#board, input.id, call);
    }

    // 03 §6. A repeated key returns the first result instead of acting again.
    const { idempotencyKey: _ignored, ...rest } = input;
    const hash = createHash("sha256").update(canonicalJson(rest)).digest("hex");
    const earlier = this.#board.findIdempotent(call.agent.id, tool, key);
    if (earlier !== undefined) {
      if (earlier.inputHash !== hash) {
        throw new ToolFailure("conflict", "This idempotency key was used with a different input.");
      }
      return maskValue(earlier.result.data);
    }
    // Rejection must commit independently of the receipt transaction. A
    // successful keyed creation below still commits its card and receipt together.
    if (decisionThread !== undefined)
      this.#board.requireOpenThread(
        decisionThread,
        { actor: call.agent, threadId: call.threadId, trust: "relay", causedBy: call.callEventId },
        "decision_request",
      );

    const save = (data: unknown) => {
      const safe = maskValue(data);
      // Save completed work before propagating cancellation. Recovery fences
      // uncertain outcomes that outlive the database and cannot be saved.
      if (!this.#log.isOpen) return safe;
      this.#board.saveIdempotent(call.agent.id, tool, key, hash, { data: safe ?? null });
      return safe;
    };
    // A handler that waits on a port cannot hold a transaction open. It runs
    // outside one, so that each of its own transactions still rolls back on
    // its own, and its record is saved once it returns. Any other handler
    // commits its board writes and the replay record in one transaction, so a
    // crash cannot keep one without the other.
    if (handler instanceof AsyncFunction) return save(await handler(input, call));
    const settled = this.#log.transaction(() => {
      const data = handler(input, call);
      if (isThenable(data)) return { pending: data } as const;
      return { saved: save(data) } as const;
    });
    // Never enter the receipt transaction while an unmarked async handler
    // is awaiting a port. Only the synchronous prefix has committed here.
    return "pending" in settled ? save(await settled.pending) : settled.saved;
  }
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return (
    value !== null &&
    (typeof value === "object" || typeof value === "function") &&
    typeof (value as { then?: unknown }).then === "function"
  );
}

// Match the HTTP error budget before scanning diagnostics.
const MAX_TOOL_ERROR_BYTES = 2 * 1024;

function withinToolErrorBudget(message: string): boolean {
  return (
    message.length <= MAX_TOOL_ERROR_BYTES && Buffer.byteLength(message) <= MAX_TOOL_ERROR_BYTES
  );
}

function toolErrorMessage(message: string): string {
  const omitted = "Error details were omitted.";
  if (!withinToolErrorBudget(message)) return omitted;
  const masked = maskValue(message);
  return withinToolErrorBudget(masked) ? masked : omitted;
}

export function toToolError(error: unknown): ToolError {
  if (error instanceof ToolFailure) {
    return { ...error.error, message: toolErrorMessage(error.error.message) };
  }
  // An engine bug or an unexpected port failure. Keep the details in the
  // server log; the agent only learns that the call failed.
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  console.error("tool call failed", toolErrorMessage(message));
  return { code: "upstream", message: "The engine could not run this tool.", retryable: false };
}

/** JSON with object keys sorted, so equal inputs hash the same. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortKeys(value));
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, sortKeys((value as Record<string, unknown>)[key])]),
    );
  }
  return value;
}
