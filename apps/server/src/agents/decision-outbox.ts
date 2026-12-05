import { type ActorRef, isClosedThread, MessageEnvelope } from "@cow-harness/protocol";
import type { Board, ThreadRow } from "../board.js";
import type { EventLog, StoredEvent } from "../events/log.js";
import type { Messages } from "../messages.js";
import { effectKey, projectRepo } from "../repositories/tools.js";
import { mergeMethods, projectSettings } from "../settings.js";
import { ToolFailure } from "../tools/errors.js";
import { decisionRecord } from "../tools/handlers.js";

export function threadClosed(thread: ThreadRow): boolean {
  return isClosedThread(thread.status) || ["failed", "stopped"].includes(thread.status);
}

/** The fence is durable before the first model call can dispatch any tool. */
export function decisionAnswerFence(
  log: EventLog,
  trigger: StoredEvent,
  actor: ActorRef,
  thread: ThreadRow | undefined,
  board: Board,
  modelReady = true,
): string | false | undefined {
  const { line } = trigger;
  if (line.type !== "message.decision.answer") return undefined;
  const parsed = MessageEnvelope.safeParse(line.payload);
  if (
    !parsed.success ||
    parsed.data.kind !== "decision.answer" ||
    thread === undefined ||
    line.thread !== thread.id ||
    line.project !== thread.projectId
  )
    return false;
  const { decisionId, chosen } = parsed.data.body;
  const senderId = parsed.data.from.id;
  return log.transaction(() => {
    if (
      log.hasDecisionAnswerMarker(line.project, thread.id, line.id, [
        "decision.answer_started",
        "decision.answer_processed",
      ])
    )
      return false;
    const card = board.getDecision(decisionId);
    if (
      card?.threadId === thread.id &&
      card.status === "withdrawn" &&
      card.answeredBy === senderId &&
      card.chosen === chosen
    ) {
      recordWithdrawnDelivery(log, line, actor, thread.id, decisionId);
      return false;
    }
    if (threadClosed(thread)) {
      if (card?.threadId === thread.id && card.status === "answered" && card.executedAt === null) {
        const record = decisionRecord(card);
        if (
          record.action !== undefined &&
          record.answer !== undefined &&
          record.options[record.answer.chosen]?.executes === true &&
          board.getExternal(effectKey("decision", decisionId)) === undefined
        ) {
          board.withdrawDecision(decisionId);
          log.append({
            projectId: line.project,
            threadId: thread.id,
            actor,
            trust: "relay",
            type: "decision.retired",
            payload: { decisionId, reason: "thread_closed" },
            causedBy: line.id,
          });
        }
      }
      log.append({
        projectId: line.project,
        threadId: thread.id,
        actor,
        trust: "relay",
        type: "decision.answer_processed",
        payload: { decisionId, reason: "thread_closed" },
        causedBy: line.id,
      });
      return false;
    }
    if (!modelReady) throw new DecisionAnswerModelUnavailable();
    log.append({
      projectId: line.project,
      threadId: thread.id,
      actor,
      trust: "relay",
      type: "decision.answer_started",
      payload: { decisionId },
      causedBy: line.id,
    });
    return decisionId;
  });
}

/** A terminal outbox outcome; reuse the processed marker so queued and older readers dedupe it. */
function recordWithdrawnDelivery(
  log: EventLog,
  line: StoredEvent["line"],
  actor: ActorRef,
  threadId: string,
  decisionId: string,
): void {
  log.append({
    projectId: line.project,
    threadId,
    actor,
    trust: "relay",
    type: "decision.answer_processed",
    payload: { decisionId, outcome: "canceled", reason: "decision_withdrawn" },
    causedBy: line.id,
  });
}

/** Only consider committed owner answers whose orchestrator move has not started. */
function inspectDecisionOutbox(
  board: Board,
  log: EventLog,
  messages: Messages,
  systemActorId: string,
  hasExternal: boolean,
  eligible: (stored: StoredEvent) => void,
  only?: ReadonlySet<string>,
): void {
  const answers =
    only === undefined
      ? log.list({
          types: ["decision.answer_started", "decision.answer_processed"],
          limit: Number.MAX_SAFE_INTEGER,
        })
      : undefined;
  const marked = (type: string) =>
    new Set(answers?.filter(({ line }) => line.type === type).map(({ line }) => line.causedBy));
  const started = marked("decision.answer_started");
  const processed = marked("decision.answer_processed");
  const candidates =
    only === undefined
      ? log.list({ types: ["message.decision.answer"], limit: Number.MAX_SAFE_INTEGER })
      : [...only].map((id) => log.get(id));
  for (const stored of candidates) {
    if (stored === undefined) continue;
    const { line } = stored;
    const threadId = line.thread;
    if (line.trust !== "principal" || threadId === null) continue;
    const hasMarker = (type: string, fromBoot: ReadonlySet<string | undefined>) =>
      only === undefined
        ? fromBoot.has(line.id)
        : log.hasDecisionAnswerMarker(line.project, threadId, line.id, [type]);
    if (hasMarker("decision.answer_processed", processed)) continue;
    const parsed = MessageEnvelope.safeParse(line.payload);
    if (!parsed.success) continue;
    const envelope = parsed.data;
    if (envelope.kind !== "decision.answer" || envelope.from.kind !== "human") continue;
    const card = board.getDecision(envelope.body.decisionId);
    const thread = board.getThread(threadId);
    const project = board.getProject(line.project);
    if (
      card?.threadId !== line.thread ||
      thread?.projectId !== line.project ||
      project?.ownerId !== envelope.from.id ||
      envelope.to.kind !== "orchestrator" ||
      envelope.to.id !== thread.orchestratorId ||
      card.answeredBy !== envelope.from.id ||
      card.chosen !== envelope.body.chosen
    )
      continue;
    const actor = { kind: "system", id: systemActorId } as const;
    const close = (reason: "interrupted" | "thread_closed") =>
      log.append({
        projectId: line.project,
        threadId: thread.id,
        actor,
        trust: "relay",
        type: "decision.answer_processed",
        payload: { decisionId: card.id, reason },
        causedBy: line.id,
      });
    if (hasMarker("decision.answer_started", started)) {
      log.transaction(() => {
        close("interrupted");
        messages.post({
          projectId: line.project,
          threadId: thread.id,
          from: actor,
          to: { kind: "human", id: project.ownerId },
          kind: "thread.note",
          body: {
            text: "답변 처리가 중단돼 다시 실행하지 않았어요. 이전 결과를 확인하고 새 결정을 요청하세요.",
          },
          trust: "relay",
          causedBy: line.id,
        });
      });
      continue;
    }
    if (card.status === "withdrawn") {
      log.transaction(() => {
        if (
          !log.hasDecisionAnswerMarker(line.project, thread.id, line.id, [
            "decision.answer_started",
            "decision.answer_processed",
          ])
        )
          recordWithdrawnDelivery(log, line, actor, thread.id, card.id);
      });
      continue;
    }
    if (card.status !== "answered" || card.executedAt !== null) continue;
    const record = decisionRecord(card);
    const action = record.action;
    if (
      action !== undefined &&
      record.answer !== undefined &&
      record.options[record.answer.chosen]?.executes === true
    ) {
      // A previous external claim may already have dispatched. Never retry or
      // retire it here; leave the evidence available for reconciliation.
      if (board.getExternal(effectKey("decision", card.id)) !== undefined) {
        if (threadClosed(thread)) close("thread_closed");
        continue;
      }
      let reason: string | undefined;
      if (threadClosed(thread)) reason = "thread_closed";
      else if (action.type === "message.external" && !hasExternal) reason = "channel_unavailable";
      else if (action.type !== "message.external") {
        try {
          projectRepo(project, action.repo);
          if (
            action.type === "pr.merge" &&
            !mergeMethods(projectSettings(project)).includes(action.method)
          )
            reason = "merge_method_disabled";
        } catch {
          reason = "repository_changed";
        }
      }
      if (reason !== undefined) {
        log.transaction(() => {
          board.withdrawDecision(card.id);
          if (reason === "thread_closed") close("thread_closed");
          log.append({
            projectId: line.project,
            threadId: line.thread,
            actor: { kind: "system", id: systemActorId },
            trust: "relay",
            type: "decision.retired",
            payload: { decisionId: card.id, reason },
            causedBy: line.id,
          });
        });
        continue;
      }
    }
    if (threadClosed(thread)) {
      close("thread_closed");
      continue;
    }
    eligible(stored);
  }
}

/** Model readiness failed before an answer acquired the durable dispatch fence. */
export class DecisionAnswerModelUnavailable extends ToolFailure {
  constructor() {
    super(
      "conflict",
      "The assigned model is unavailable; the decision answer was not started.",
      true,
    );
  }
}

const RETRY_BASE_MS = 1_000;
const RETRY_MAX_MS = 30_000;
const WAITING = "decision.answer_waiting_on_model";

export function recoverDecisionOutbox(options: {
  board: Board;
  log: EventLog;
  messages: Messages;
  systemActorId: string;
  hasExternal: boolean;
  modelReady: (projectId: string) => boolean;
  route: (stored: StoredEvent) => void;
}) {
  const { board, log, messages, systemActorId, hasExternal, modelReady, route } = options;
  const waiting = new Set<string>();
  const unrecorded = new Set<string>();
  const inFlight = new Set<string>();
  const marked = new Set(
    log.list({ types: [WAITING], limit: Number.MAX_SAFE_INTEGER }).map(({ line }) => line.causedBy),
  );
  let timer: ReturnType<typeof setTimeout> | undefined;
  let delay = RETRY_BASE_MS;
  let closed = false;

  const hold = ({ line }: StoredEvent) => {
    if (marked.has(line.id)) {
      waiting.add(line.id);
      return;
    }
    const parsed = MessageEnvelope.safeParse(line.payload);
    if (!parsed.success || parsed.data.kind !== "decision.answer") return;
    waiting.add(line.id);
    try {
      log.append({
        projectId: line.project,
        threadId: line.thread,
        actor: { kind: "system", id: systemActorId },
        trust: "relay",
        type: WAITING,
        payload: { decisionId: parsed.data.body.decisionId, reason: "model_unavailable" },
        causedBy: line.id,
      });
      marked.add(line.id);
      unrecorded.delete(line.id);
    } catch {
      unrecorded.add(line.id);
      console.error("The decision answer waiting marker could not be saved; recovery will retry.");
    }
  };

  const enqueue = (stored: StoredEvent) => {
    const id = stored.line.id;
    if (inFlight.has(id)) return;
    if (unrecorded.has(id) && modelReady(stored.line.project)) {
      hold(stored);
      if (unrecorded.has(id)) return;
      waiting.delete(id);
    }
    if (!modelReady(stored.line.project)) {
      hold(stored);
      return;
    }
    inFlight.add(id);
    route(stored);
  };

  function arm() {
    if (closed || timer !== undefined || waiting.size === 0) return;
    timer = setTimeout(() => {
      timer = undefined;
      const pending = new Set(waiting);
      waiting.clear();
      try {
        inspectDecisionOutbox(board, log, messages, systemActorId, hasExternal, enqueue, pending);
      } catch {
        for (const id of pending) if (!inFlight.has(id)) waiting.add(id);
        console.error("Decision answer recovery remains pending.");
      }
      arm();
    }, delay);
    timer.unref();
    delay = Math.min(delay * 2, RETRY_MAX_MS);
  }

  inspectDecisionOutbox(board, log, messages, systemActorId, hasExternal, enqueue);
  arm();
  return {
    modelUnavailable(triggerId: string): boolean {
      if (closed) return false;
      const stored = log.get(triggerId);
      if (stored?.line.type !== "message.decision.answer" || stored.line.thread === null)
        return false;
      if (
        log.hasDecisionAnswerMarker(stored.line.project, stored.line.thread, triggerId, [
          "decision.answer_started",
          "decision.answer_processed",
        ])
      )
        return true;
      hold(stored);
      arm();
      return true;
    },
    moveSettled(triggerId: string): void {
      inFlight.delete(triggerId);
      if (waiting.size === 0 && inFlight.size === 0) delay = RETRY_BASE_MS;
    },
    close(): void {
      closed = true;
      clearTimeout(timer);
      waiting.clear();
      unrecorded.clear();
      inFlight.clear();
    },
  };
}
