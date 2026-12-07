import {
  type AliasTable,
  type Cite,
  type EventLogLine,
  MessageKind,
  Trust,
} from "@cow-harness/protocol";
import type { ActorRow, Board, ThreadRow } from "../board.js";
import type { EventLog, StoredEvent } from "../events/log.js";
import type { ModelAssignments } from "../models/assignments.js";
import { roleSpec } from "../settings.js";
import { coordinatorSystem, orchestratorSystem, PROMPT_VERSIONS } from "./prompts.js";
import { isWorkerWake, WORKER_FAILED, workerWakeReason } from "./wakes.js";

const MESSAGE_TYPES = MessageKind.options.map((kind) => `message.${kind}`);

/** How much history one move shows the model. */
const CHAT_WINDOW = 30;
const THREAD_WINDOW = 40;

/**
 * The model input for one move, and the references that rebuild it (06 §2):
 * the role description version, the events shown and the triggering event.
 * The prompt text itself is not stored.
 */
export interface MoveInput {
  system: string;
  prompt: string;
  refs: {
    prompt: string;
    trigger: string;
    events: string[];
    threads?: string[];
    issues?: string[];
    decisions?: string[];
  };
}

interface Deps {
  log: EventLog;
  board: Board;
  assignments: ModelAssignments;
}

export function coordinatorInput(
  deps: Deps,
  projectId: string,
  trigger: StoredEvent,
  aliases: AliasTable,
): MoveInput {
  const project = deps.board.getProject(projectId);
  if (project === undefined) throw new Error("project not found");
  // History stops at the trigger: an event that arrived after it while this
  // move waited in the queue is not shown as earlier than the trigger.
  const chat = deps.log
    .list({
      projectId,
      types: ["message.chat.message"],
      beforeSeq: trigger.seq,
      latest: CHAT_WINDOW,
    })
    .filter((stored) => stored.line.thread === null);
  const threads = deps.board.listThreads(projectId);
  const render = renderer(deps.board, aliases, project.coordinatorId);

  const prompt = [
    `Project: ${project.name} (issue key ${project.key})`,
    "",
    "Recent project chat, oldest first:",
    ...(chat.length === 0 ? ["(none)"] : chat.map((stored) => render(stored.line))),
    "",
    "Threads:",
    ...(threads.length === 0
      ? ["(none)"]
      : threads.map(
          (thread) => `${aliases.alias(thread.id)} "${thread.title}" (${thread.status})`,
        )),
    "",
    "New event:",
    render(trigger.line),
  ].join("\n");

  return {
    system: coordinatorSystem(project.name),
    prompt,
    refs: {
      prompt: PROMPT_VERSIONS.coordinator,
      trigger: trigger.line.id,
      events: chat.map((stored) => stored.line.id),
      threads: threads.map((thread) => thread.id),
    },
  };
}

export function orchestratorInput(
  deps: Deps,
  thread: ThreadRow,
  agentId: string,
  trigger: StoredEvent,
  aliases: AliasTable,
): MoveInput {
  const project = deps.board.getProject(thread.projectId);
  if (project === undefined) throw new Error("project not found");
  const render = renderer(deps.board, aliases, agentId);
  const opened = deps.log.get(thread.openEventId);
  const history = deps.log
    .list({
      threadId: thread.id,
      types: MESSAGE_TYPES,
      beforeSeq: trigger.seq,
      latest: THREAD_WINDOW + 1,
    })
    .filter((stored) => stored.line.id !== thread.openEventId)
    .slice(-THREAD_WINDOW);
  const issues = deps.board.listIssuesOfThread(thread.id);
  const decisions = deps.board.listDecisions(thread.id);
  const workers = deps.board.listActors("worker").filter((worker) => !worker.disabled);

  const prompt = [
    `Thread ${aliases.alias(thread.id)} "${thread.title}" in project ${project.name} (issue key ${project.key}). Status: ${thread.status}.`,
    "",
    "Opened with:",
    opened === undefined ? "(missing)" : render(opened.line),
    "",
    "Thread messages so far, oldest first:",
    ...(history.length === 0 ? ["(none)"] : history.map((stored) => render(stored.line))),
    "",
    "Issues of this thread:",
    ...(issues.length === 0
      ? ["(none)"]
      : issues.map((issue) =>
          [
            `${aliases.alias(issue.id)} ${project.key}-${issue.number} "${issue.title}"`,
            `status=${issue.statusId}`,
            issue.delegateId === null ? null : `worker=${aliases.alias(issue.delegateId)}`,
            issue.branch === null ? null : `branch=${issue.branch}`,
          ]
            .filter((part) => part !== null)
            .join(" "),
        )),
    "",
    "Roles you can call with worker_call:",
    ...(workers.length === 0
      ? ["(none)"]
      : workers.map((worker) => workerLine(worker, aliases, deps.assignments, project.id))),
    "",
    "Decision cards:",
    ...(decisions.length === 0
      ? ["(none)"]
      : decisions.map((card) => {
          const question = (card.request as { question?: string }).question ?? "";
          const answer = card.chosen === null ? "" : ` chosen=${card.chosen}`;
          return `${aliases.alias(card.id)} ${card.status}${answer}: ${question}`;
        })),
    "",
    "New event:",
    render(trigger.line),
  ].join("\n");

  return {
    system: orchestratorSystem(project.name, thread.title, thread.goal),
    prompt,
    refs: {
      prompt: PROMPT_VERSIONS.orchestrator,
      trigger: trigger.line.id,
      events: [...(opened === undefined ? [] : [opened.line.id]), ...history.map((s) => s.line.id)],
      issues: issues.map((issue) => issue.id),
      decisions: decisions.map((card) => card.id),
    },
  };
}

/** 04 §1. A role, its assigned model and effort, and what a call may choose instead. */
function workerLine(
  worker: ActorRow,
  aliases: AliasTable,
  assignments: ModelAssignments,
  projectId: string,
): string {
  const head = `${aliases.alias(worker.id)} @${worker.handle} "${worker.displayName}"`;
  const spec = roleSpec(worker);
  const assignment = spec === undefined ? undefined : assignments.current(projectId, spec.id);
  if (spec === undefined || assignment === undefined) return `${head} settings: unknown`;
  const otherModels = spec.fallbackModels.filter((model) => model !== assignment.model);
  return [
    head,
    `model=${assignment.model}`,
    otherModels.length === 0 ? null : `other models: ${otherModels.join(", ")}`,
    `effort=${assignment.effort} (allowed: ${spec.effort.allowed.join(", ")})`,
    spec.writesBranch ? "writes the issue branch" : "does not write",
  ]
    .filter((part) => part !== null)
    .join(" ");
}

/**
 * One event as a line of model input: its alias, kind, sender and the body
 * as JSON with ids replaced by aliases. Trust labels come from event metadata;
 * citations have no independent stored trust and retain their source marker.
 */
function renderer(board: Board, aliases: AliasTable, selfId: string) {
  const names = new Map<string, string>();
  function who(actor: EventLogLine["actor"]): string {
    if (actor.id === selfId) return "you";
    let name = names.get(actor.id);
    if (name === undefined) {
      const row = board.getActor(actor.id);
      name = row === undefined ? actor.kind : `${actor.kind} "${row.displayName}"`;
      names.set(actor.id, name);
    }
    return `${name} (${aliases.alias(actor.id)})`;
  }

  return (line: EventLogLine): string => {
    const level = Trust.safeParse(line.trust);
    const head = `[${aliases.alias(line.id)}]${level.success ? ` [trust=${level.data}]` : ""}`;
    if (isWorkerWake(line.type)) {
      const { sessionId, issueId, journalUnsent } = line.payload;
      const journal =
        line.type === WORKER_FAILED &&
        line.actor.kind === "worker" &&
        line.trust === "relay" &&
        typeof journalUnsent === "number" &&
        Number.isSafeInteger(journalUnsent) &&
        journalUnsent >= 0
          ? { disposition: "journal_refused_before_send", unsentInstructions: journalUnsent }
          : {};
      return `${head} ${line.type}: ${JSON.stringify(aliases.aliasDeep({ sessionId, issueId, reason: workerWakeReason(line.type), ...journal }))}`;
    }
    if (!line.type.startsWith("message.")) {
      return `${head} ${line.type} by ${who(line.actor)}: ${JSON.stringify(aliases.aliasDeep(line.payload))}`;
    }
    const envelope = line.payload as {
      kind: string;
      body: unknown;
      threadId?: string;
      cites?: Cite[];
    };
    const where = envelope.threadId === undefined ? "" : ` in ${aliases.alias(envelope.threadId)}`;
    const lines = [
      `${head} ${envelope.kind} from ${who(line.actor)}${where}: ${JSON.stringify(aliases.aliasDeep(envelope.body))}`,
    ];
    for (const cite of envelope.cites ?? []) {
      lines.push(
        `    cites [${aliases.alias(cite.messageId)}] ${who(cite.author)}: ${JSON.stringify(cite.text)}`,
      );
    }
    return lines.join("\n");
  };
}
