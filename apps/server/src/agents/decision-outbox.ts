import { MessageEnvelope } from "@cow-harness/protocol";
import type { Board } from "../board.js";
import type { EventLog } from "../events/log.js";
import { effectKey, projectRepo } from "../repositories/tools.js";
import { mergeMethods, projectSettings } from "../settings.js";
import { decisionRecord } from "../tools/handlers.js";
import type { Router } from "./scheduler.js";

/** Only replay committed owner answers whose orchestrator move never settled. */
export function recoverDecisionOutbox(
  board: Board,
  log: EventLog,
  router: Router,
  systemActorId: string,
  hasExternal: boolean,
): void {
  const processed = new Set(
    log
      .list({
        types: ["decision.answer_processed"],
        limit: Number.MAX_SAFE_INTEGER,
      })
      .map(({ line }) => line.causedBy),
  );
  for (const stored of log.list({
    types: ["message.decision.answer"],
    limit: Number.MAX_SAFE_INTEGER,
  })) {
    const { line } = stored;
    if (line.trust !== "principal" || line.thread === null) continue;
    const parsed = MessageEnvelope.safeParse(line.payload);
    if (!parsed.success) continue;
    const envelope = parsed.data;
    if (envelope.kind !== "decision.answer" || envelope.from.kind !== "human") continue;
    const card = board.getDecision(envelope.body.decisionId);
    const thread = board.getThread(line.thread);
    const project = board.getProject(line.project);
    if (
      card?.status !== "answered" ||
      card.executedAt !== null ||
      card.threadId !== line.thread ||
      thread?.projectId !== line.project ||
      project?.ownerId !== envelope.from.id ||
      card.answeredBy !== envelope.from.id ||
      card.chosen !== envelope.body.chosen
    )
      continue;
    const record = decisionRecord(card);
    const action = record.action;
    if (
      action !== undefined &&
      record.answer !== undefined &&
      record.options[record.answer.chosen]?.executes === true
    ) {
      // A previous external claim may already have dispatched. Never retry or
      // retire it here; leave the evidence available for reconciliation.
      if (board.getExternal(effectKey("decision", card.id)) !== undefined) continue;
      let reason: string | undefined;
      if (["done", "failed", "stopped"].includes(thread.status)) reason = "thread_closed";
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
    if (!processed.has(line.id)) router.route(stored);
  }
}
