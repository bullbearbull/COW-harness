import { type ActorRef, MessageEnvelope } from "@cow-harness/protocol";
import type { Board, ThreadRow } from "../board.js";
import type { EventLog, StoredEvent } from "../events/log.js";
import type { Messages } from "../messages.js";
import { effectKey, projectRepo } from "../repositories/tools.js";
import { mergeMethods, projectSettings } from "../settings.js";
import { decisionRecord } from "../tools/handlers.js";
import type { Router } from "./scheduler.js";

function threadClosed(thread: ThreadRow): boolean {
  return ["done", "failed", "stopped"].includes(thread.status);
}

/** The fence is durable before the first model call can dispatch any tool. */
export function decisionAnswerFence(
  log: EventLog,
  trigger: StoredEvent,
  actor: ActorRef,
  thread: ThreadRow | undefined,
): string | false | undefined {
  const { line } = trigger;
  if (line.type !== "message.decision.answer") return undefined;
  const parsed = MessageEnvelope.safeParse(line.payload);
  if (!parsed.success || parsed.data.kind !== "decision.answer" || thread === undefined)
    return false;
  const decisionId = parsed.data.body.decisionId;
  return log.transaction(() => {
    const observed = log
      .list({
        projectId: line.project,
        threadId: thread.id,
        types: ["decision.answer_started", "decision.answer_processed"],
        limit: Number.MAX_SAFE_INTEGER,
      })
      .some(({ line: marker }) => marker.causedBy === line.id);
    if (observed) return false;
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

/** Only replay committed owner answers whose orchestrator move has not started. */
export function recoverDecisionOutbox(
  board: Board,
  log: EventLog,
  messages: Messages,
  router: Router,
  systemActorId: string,
  hasExternal: boolean,
): void {
  const answers = log.list({
    types: ["decision.answer_started", "decision.answer_processed"],
    limit: Number.MAX_SAFE_INTEGER,
  });
  const marked = (type: string) =>
    new Set(answers.filter(({ line }) => line.type === type).map(({ line }) => line.causedBy));
  const started = marked("decision.answer_started");
  const processed = marked("decision.answer_processed");
  for (const stored of log.list({
    types: ["message.decision.answer"],
    limit: Number.MAX_SAFE_INTEGER,
  })) {
    const { line } = stored;
    if (processed.has(line.id) || line.trust !== "principal" || line.thread === null) continue;
    const parsed = MessageEnvelope.safeParse(line.payload);
    if (!parsed.success) continue;
    const envelope = parsed.data;
    if (envelope.kind !== "decision.answer" || envelope.from.kind !== "human") continue;
    const card = board.getDecision(envelope.body.decisionId);
    const thread = board.getThread(line.thread);
    const project = board.getProject(line.project);
    if (
      card?.threadId !== line.thread ||
      thread?.projectId !== line.project ||
      project?.ownerId !== envelope.from.id ||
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
    if (started.has(line.id)) {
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
    router.route(stored);
  }
}
