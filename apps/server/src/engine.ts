import { checkDecisionAnswer } from "@cow-harness/policy";
import type { MessageEnvelope } from "@cow-harness/protocol";
import { runMove } from "./agents/move.js";
import { Router, Scheduler } from "./agents/scheduler.js";
import { type ActorRow, Board, type ProjectRow, type ThreadRow, type WorkerSpec } from "./board.js";
import { type Clock, systemClock } from "./clock.js";
import { type OpenedDatabase, openDatabase } from "./db/open.js";
import { EventLog } from "./events/log.js";
import { IdGenerator, type IdSource, systemIdSource } from "./ids.js";
import { Messages } from "./messages.js";
import { ModelConnector, type ModelEntries } from "./models/connector.js";
import type { ExternalMessenger, RepoHost, WorkerGateway } from "./ports.js";
import { WorkerSpecSchema } from "./settings.js";
import { notFound, ToolFailure } from "./tools/errors.js";
import { createHandlers, decisionRecord } from "./tools/handlers.js";
import { ToolRunner } from "./tools/runner.js";

export interface EngineOptions {
  /** SQLite file, or ":memory:". */
  databasePath: string;
  /** The model for each role; the engine calls them only through its model connector. */
  models: ModelEntries;
  workers: WorkerGateway;
  repo: RepoHost;
  external?: ExternalMessenger;
  clock?: Clock;
  /** Randomness for ids; tests pass a fixed source. */
  random?: IdSource["random"];
  maxSteps?: number;
  maxAgentChain?: number;
}

const SYSTEM_HANDLE = "engine";

/**
 * The engine core (02 §2): the event log, the board tables, messages with
 * trust attached, the tool runner with policies, and the Coordinator and
 * Orchestrator moves. People reach it through the methods below (the HTTP API
 * calls them); agents reach it only through tools.
 */
export class Engine {
  readonly database: OpenedDatabase;
  readonly clock: Clock;
  readonly ids: IdGenerator;
  readonly log: EventLog;
  readonly board: Board;
  readonly messages: Messages;
  readonly tools: ToolRunner;
  readonly scheduler: Scheduler;
  readonly system: ActorRow;
  readonly #detach: () => void;

  constructor(options: EngineOptions) {
    this.clock = options.clock ?? systemClock;
    const clock = this.clock;
    this.ids = new IdGenerator({
      now: () => clock.now(),
      random: options.random ?? systemIdSource.random,
    });
    this.database = openDatabase(options.databasePath);
    this.log = new EventLog(this.database, this.ids, this.clock);
    this.board = new Board(this.database.db, this.log, this.ids, this.clock);
    this.messages = new Messages(this.log, this.ids, this.clock);
    this.system =
      this.board.listActors("system").find((actor) => actor.handle === SYSTEM_HANDLE) ??
      this.board.createActor({ kind: "system", handle: SYSTEM_HANDLE, displayName: "Engine" });
    this.tools = new ToolRunner(
      this.log,
      this.board,
      createHandlers({
        log: this.log,
        board: this.board,
        messages: this.messages,
        ids: this.ids,
        systemActorId: this.system.id,
        workers: options.workers,
        repo: options.repo,
        external: options.external,
      }),
    );
    const moveDeps = {
      log: this.log,
      board: this.board,
      tools: this.tools,
      models: new ModelConnector(options.models, this.clock),
      maxSteps: options.maxSteps ?? 8,
    };
    this.scheduler = new Scheduler((agentId, triggerId) => runMove(moveDeps, agentId, triggerId));
    this.#detach = new Router(this.board, this.scheduler, options.maxAgentChain ?? 20).attach(
      this.log,
    );
  }

  // Setup

  addPerson(input: { handle: string; displayName: string }): ActorRow {
    return this.board.createActor({ kind: "human", ...input });
  }

  addWorker(input: { handle: string; displayName: string; spec: WorkerSpec }): ActorRow {
    const spec = WorkerSpecSchema.parse(input.spec);
    return this.board.createActor({
      kind: "worker",
      handle: input.handle,
      displayName: input.displayName,
      workerSpec: spec,
    });
  }

  /** A project with its owner and its Coordinator (02 §3: one Coordinator per project). */
  createProject(input: {
    key: string;
    name: string;
    ownerId: string;
    settings?: Record<string, unknown>;
  }): ProjectRow {
    if (!/^[A-Z][A-Z0-9]{0,9}$/.test(input.key)) {
      throw new ToolFailure("invalid_input", "A project key is 1-10 capital letters or digits.");
    }
    return this.log.transaction(() => {
      if (this.board.getActor(input.ownerId)?.kind !== "human") throw notFound("The owner");
      const coordinator = this.board.createActor({
        kind: "coordinator",
        handle: `coordinator-${input.key.toLowerCase()}`,
        displayName: "Coordinator",
      });
      return this.board.createProject({
        key: input.key,
        name: input.name,
        ownerId: input.ownerId,
        coordinatorId: coordinator.id,
        ...(input.settings === undefined ? {} : { settings: input.settings }),
      });
    });
  }

  // What people do (02 §4: a person's own request is `principal`)

  /** Until multi-user permissions are designed, only the project's owner may act in it. */
  requireMember(projectId: string, personId: string): ProjectRow {
    const project = this.board.getProject(projectId);
    if (project === undefined) throw notFound(`Project ${projectId}`);
    if (project.ownerId !== personId) {
      throw new ToolFailure("forbidden", "Only the project's owner can act in this project.");
    }
    return project;
  }

  postChat(projectId: string, personId: string, text: string): MessageEnvelope {
    const project = this.requireMember(projectId, personId);
    return this.messages.post({
      projectId: project.id,
      from: { kind: "human", id: personId },
      to: { kind: "coordinator", id: project.coordinatorId },
      kind: "chat.message",
      body: { text },
      trust: "principal",
    });
  }

  threadFor(threadId: string, personId: string): ThreadRow {
    const thread = this.board.getThread(threadId);
    if (thread === undefined) throw notFound(`Thread ${threadId}`);
    this.requireMember(thread.projectId, personId);
    return thread;
  }

  postThreadMessage(threadId: string, personId: string, text: string): MessageEnvelope {
    const thread = this.threadFor(threadId, personId);
    return this.log.transaction(() => {
      const envelope = this.messages.post({
        projectId: thread.projectId,
        threadId: thread.id,
        from: { kind: "human", id: personId },
        to: { kind: "orchestrator", id: thread.orchestratorId },
        kind: "thread.message",
        body: { text },
        trust: "principal",
      });
      // 02 §6: a person's word puts a waiting thread back to work, unless a card is still open.
      const waiting = thread.status === "review_ready" || thread.status === "blocked";
      const openCard = this.board.listDecisions(thread.id).some((card) => card.status === "open");
      if (waiting && !openCard) this.board.setThreadStatus(thread.id, "working");
      return envelope;
    });
  }

  /** 03 §4, 02 P1. A card takes one answer, from the person, through this path only. */
  answerDecision(decisionId: string, personId: string, chosen: number): MessageEnvelope {
    // The read, the check and the write share one transaction, and the write
    // only answers a card that is still open.
    return this.log.transaction(() => {
      const card = this.board.getDecision(decisionId);
      if (card === undefined) throw notFound(`Decision ${decisionId}`);
      const thread = this.threadFor(card.threadId, personId);
      const check = checkDecisionAnswer(decisionRecord(card), { chosen, trust: "principal" });
      if (!check.ok) throw ToolFailure.fromDenial(check);
      if (this.board.answerDecision(card.id, chosen, personId, "principal") === undefined) {
        throw new ToolFailure("conflict", "The decision card already has an answer.");
      }
      const envelope = this.messages.post({
        projectId: thread.projectId,
        threadId: thread.id,
        from: { kind: "human", id: personId },
        to: { kind: "orchestrator", id: thread.orchestratorId },
        kind: "decision.answer",
        body: { decisionId: card.id, chosen },
        trust: "principal",
        replyTo: card.requestEventId,
      });
      const openCard = this.board.listDecisions(thread.id).some((other) => other.status === "open");
      if (!openCard && thread.status === "blocked")
        this.board.setThreadStatus(thread.id, "working");
      return envelope;
    });
  }

  /** Resolves when no agent move is queued or running. */
  idle(): Promise<void> {
    return this.scheduler.idle();
  }

  close(): void {
    this.#detach();
    this.database.sqlite.close();
  }
}
