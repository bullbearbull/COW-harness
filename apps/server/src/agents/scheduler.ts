import type { MessageEnvelope } from "@cow-harness/protocol";
import type { Board } from "../board.js";
import type { EventLog, StoredEvent } from "../events/log.js";
import { describeError } from "../models/connector.js";

export type MoveRunner = (agentId: string, triggerEventId: string) => Promise<void>;

/**
 * One move at a time per agent (02 §2): moves for the same agent queue up in
 * order, different agents run side by side. `idle()` resolves once nothing is
 * queued or running, including moves queued by other moves.
 */
export class Scheduler {
  readonly #run: MoveRunner;
  readonly #tails = new Map<string, Promise<void>>();
  #pending = 0;
  #waiters: (() => void)[] = [];

  constructor(run: MoveRunner) {
    this.#run = run;
  }

  enqueue(agentId: string, triggerEventId: string): void {
    this.#pending += 1;
    const previous = this.#tails.get(agentId) ?? Promise.resolve();
    const next = previous
      .then(() => this.#run(agentId, triggerEventId))
      .catch((error: unknown) => {
        // A provider error can carry a key in its message: log the masked description only.
        console.error("agent move failed", describeError(error));
      })
      .finally(() => {
        this.#pending -= 1;
        if (this.#tails.get(agentId) === next) this.#tails.delete(agentId);
        if (this.#pending === 0) {
          const waiters = this.#waiters;
          this.#waiters = [];
          for (const resolve of waiters) resolve();
        }
      });
    this.#tails.set(agentId, next);
  }

  idle(): Promise<void> {
    if (this.#pending === 0) return Promise.resolve();
    return new Promise((resolve) => this.#waiters.push(resolve));
  }
}

/**
 * Turns committed messages into moves (03 §3): a message to a Coordinator or
 * an Orchestrator wakes it, and `thread.open` wakes the new thread's
 * Orchestrator. Agents never wake themselves. To stop two agents from talking
 * forever, at most `maxAgentChain` moves in a row may be started by agents
 * alone; a person's message resets the count for the project.
 */
export class Router {
  readonly #board: Board;
  readonly #scheduler: Scheduler;
  readonly #maxAgentChain: number;
  readonly #chains = new Map<string, number>();

  constructor(board: Board, scheduler: Scheduler, maxAgentChain: number) {
    this.#board = board;
    this.#scheduler = scheduler;
    this.#maxAgentChain = maxAgentChain;
  }

  attach(log: EventLog): () => void {
    return log.subscribe((stored) => this.route(stored));
  }

  route({ line }: StoredEvent): void {
    if (!line.type.startsWith("message.")) return;
    const envelope = line.payload as MessageEnvelope;
    const target = this.#target(envelope);
    if (target === undefined) return;

    const project = line.project;
    if (line.trust === "principal") {
      this.#chains.set(project, 0);
    } else {
      const chain = (this.#chains.get(project) ?? 0) + 1;
      this.#chains.set(project, chain);
      if (chain > this.#maxAgentChain) {
        console.warn(`agent chain limit reached in ${project}; ${line.id} wakes nobody`);
        return;
      }
    }
    this.#scheduler.enqueue(target, line.id);
  }

  #target(envelope: MessageEnvelope): string | undefined {
    if (envelope.kind === "thread.open") {
      return envelope.threadId === undefined
        ? undefined
        : this.#board.getThread(envelope.threadId)?.orchestratorId;
    }
    const { to, from } = envelope;
    if ((to.kind === "coordinator" || to.kind === "orchestrator") && to.id !== from.id)
      return to.id;
    return undefined;
  }
}
