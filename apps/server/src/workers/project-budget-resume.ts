import { isDeepStrictEqual } from "node:util";
import { OPEN_SESSION_STATES } from "@cow-harness/policy";
import { z } from "zod";
import type { ProjectRow } from "../board.js";
import type { Engine } from "../engine.js";
import { ToolFailure } from "../tools/errors.js";
import { RUNTIME_BUDGET_ENTRY_TYPES } from "./budget-hold.js";
import type { WorkerFinalizer } from "./finalize.js";
import type { BuiltinWorkers } from "./loop.js";
import { budgetThreshold, projectBudgetView } from "./project-budget.js";
import type { RecoveredReadStop } from "./unstarted.js";

export const BudgetResume = z.strictObject({
  causeSeq: z.number().int().positive(),
  requestedAt: z.iso.datetime(),
  confirmedUnknownCalls: z.number().int().nonnegative(),
  confirmedUnconfirmedSessions: z.number().int().nonnegative(),
});

function requireOwner(engine: Engine, id: string, owner: string) {
  const project = engine.board.getProject(id);
  if (!project || project.ownerId !== owner)
    throw new ToolFailure("forbidden", "Only the project's owner can resume its budget.");
  return project;
}

function enteredSessions(engine: Engine, id: string) {
  return engine.database.sqlite
    .prepare(`SELECT s.id AS sessionId,h.state,
    COALESCE(h.generation,o.generation,CASE WHEN s.writes=1 THEN 1 END) AS generation
    FROM agent_session s JOIN issue i ON i.id=s.issue_id
    LEFT JOIN project_budget_session_hold h ON h.project_id=i.project_id AND h.session_id=s.id
    LEFT JOIN read_worker_owner o ON o.project_id=i.project_id AND o.session_id=s.id
    WHERE i.project_id=? AND s.state IN (${OPEN_SESSION_STATES.map(() => "?").join(",")})
    AND (h.state IS NOT NULL OR EXISTS (SELECT 1 FROM event e
      WHERE e.project_id=i.project_id AND e.trust='relay' AND e.type IN (${RUNTIME_BUDGET_ENTRY_TYPES})
      AND json_extract(e.payload,'$.sessionId')=s.id AND json_extract(e.payload,'$.issueId')=i.id))`)
    .all(id, ...OPEN_SESSION_STATES) as {
    sessionId: string;
    state: "requested" | "preserved" | null;
    generation: number | null;
  }[];
}

export function resumeBudgetView(engine: Engine, project: ProjectRow) {
  const view = projectBudgetView(engine.database, project, engine.clock.now());
  const held = engine.database.sqlite
    .prepare(`SELECT h.session_id AS sessionId,s.issue_id AS issueId,
    s.role_id AS roleId,s.writes,h.state,h.cause_seq AS causeSeq,h.requested_at AS requestedAt
    FROM project_budget_session_hold h JOIN agent_session s ON s.id=h.session_id
    JOIN issue i ON i.id=s.issue_id AND i.project_id=h.project_id
    WHERE h.project_id=? AND s.state IN (${OPEN_SESSION_STATES.map(() => "?").join(",")})
    ORDER BY h.session_id LIMIT 101`)
    .all(project.id, ...OPEN_SESSION_STATES) as { writes: number }[];
  const heldView = {
    heldSessions: held.slice(0, 100).map((row) => ({ ...row, writes: row.writes === 1 })),
    heldSessionsTruncated: held.length > 100,
  };
  if (!view.stop) return { ...view, ...heldView, stop: null };
  const sessions = enteredSessions(engine, project.id);
  const preservedSessions = sessions.filter((s) => s.state === "preserved").length;
  return {
    ...view,
    ...heldView,
    stop: {
      ...view.stop,
      preservedSessions,
      unconfirmedSessions: sessions.length - preservedSessions,
      finishing: engine.hasProjectBudgetFinishing(project.id),
    },
  };
}

export function resumeProjectBudget(
  engine: Engine,
  id: string,
  owner: string,
  input: z.infer<typeof BudgetResume>,
) {
  const db = engine.database.sqlite;
  let reason = "storage_unconfirmed";
  let rejected = false;
  const reject = (why: string): never => {
    reason = why;
    rejected = true;
    throw new Error("Budget resume rejected.");
  };
  const threshold = (view: ReturnType<typeof resumeBudgetView>) =>
    view.usage && view.config
      ? budgetThreshold(view.config.allowance, view.usage.thresholdPercent)
      : null;
  try {
    const view = engine.log.transaction(() => {
      const project = requireOwner(engine, id, owner);
      const view = resumeBudgetView(engine, project);
      const { stop, usage, config } = view;
      if (!stop) return reject("stop_missing");
      if (stop.causeSeq !== input.causeSeq || stop.requestedAt !== input.requestedAt)
        return reject("stop_changed");
      if (!usage || !config || usage.truncated) return reject("usage_unverified");
      if (usage.thresholdReached) return reject("threshold_reached");
      const phase = db
        .prepare("SELECT phase FROM project_budget_stop_phase WHERE project_id=?")
        .get(id) as { phase: string } | undefined;
      if (stop.mode === "soft" && phase?.phase !== "cancel_requested" && stop.finishing)
        return reject("grace_finishing");
      for (const session of enteredSessions(engine, id)) {
        if (session.state !== null) continue;
        if (
          db
            .prepare(`INSERT INTO project_budget_session_hold
          (project_id,session_id,generation,state,cause_seq,requested_at)
          VALUES (?,?,?,'requested',?,?)`)
            .run(id, session.sessionId, session.generation, stop.causeSeq, stop.requestedAt)
            .changes !== 1
        )
          return reject("storage_unconfirmed");
      }
      const unconfirmed = enteredSessions(engine, id).filter((s) => s.state !== "preserved").length;
      if (usage.unknownCalls !== input.confirmedUnknownCalls)
        return reject("unknown_calls_changed");
      if (unconfirmed !== input.confirmedUnconfirmedSessions)
        return reject("unconfirmed_sessions_changed");
      if (
        db
          .prepare(`INSERT INTO project_budget_resume_audit
        (project_id,cause_seq,requested_at,owner_id,resumed_at,cycle_start,unit,threshold,known_used,unknown_calls,unconfirmed_sessions)
        VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
          .run(
            id,
            stop.causeSeq,
            stop.requestedAt,
            owner,
            engine.clock.iso(),
            usage.cycleStart,
            usage.unit,
            threshold(view),
            usage.knownUsed,
            usage.unknownCalls,
            unconfirmed,
          ).changes !== 1
      )
        return reject("storage_unconfirmed");
      if (
        db
          .prepare(
            "DELETE FROM project_budget_stop WHERE project_id=? AND cause_seq=? AND requested_at=?",
          )
          .run(id, stop.causeSeq, stop.requestedAt).changes !== 1
      )
        return reject("storage_unconfirmed");
      return resumeBudgetView(engine, project);
    }, "immediate");
    return { ok: true as const, view };
  } catch (error) {
    if (error instanceof ToolFailure) throw error;
    if (!rejected) console.warn("The engine could not resume a project budget.");
    const view = resumeBudgetView(engine, requireOwner(engine, id, owner));
    return {
      ok: false as const,
      view: {
        ...view,
        reason,
        threshold: threshold(view),
        error: {
          code: "conflict",
          message: "The project budget could not be resumed. Reload its current state.",
          retryable: false,
        },
      },
    };
  }
}

export const BudgetHeldCancel = z.strictObject({
  ...BudgetResume.pick({ causeSeq: true, requestedAt: true }).shape,
  state: z.enum(["requested", "preserved"]),
});
export type HeldCancelRequest = {
  id: string;
  sessionId: string;
  owner: string;
  input: z.infer<typeof BudgetHeldCancel>;
};

export async function cancelBudgetHeldRead(
  engine: Engine,
  { id, sessionId, owner, input }: HeldCancelRequest,
  boot: string,
  stop: RecoveredReadStop | undefined,
  builtin: BuiltinWorkers | undefined,
  finalizer?: WorkerFinalizer,
) {
  const db = engine.database.sqlite;
  const read = () =>
    db
      .prepare(`SELECT h.generation AS heldGeneration,h.state,h.cause_seq AS causeSeq,
    h.requested_at AS requestedAt,s.state AS sessionState,s.issue_id AS issueId,s.writes,s.branch,
    o.generation,o.phase,o.boot_id AS boot,o.checkpoint
    FROM project_budget_session_hold h JOIN agent_session s ON s.id=h.session_id
    JOIN issue i ON i.id=s.issue_id AND i.project_id=h.project_id
    LEFT JOIN read_worker_owner o ON o.project_id=i.project_id AND o.session_id=s.id AND o.role_id=s.role_id
    WHERE h.project_id=? AND h.session_id=?`)
      .get(id, sessionId) as
      | (z.infer<typeof BudgetHeldCancel> & {
          heldGeneration: number | null;
          sessionState: string;
          issueId: string;
          writes: number;
          branch: string | null;
          generation: number | null;
          phase: string | null;
          boot: string | null;
          checkpoint: number | null;
        })
      | undefined;
  const reject = (reason: string) => ({
    ok: false as const,
    view: {
      reason,
      error: new ToolFailure("conflict", "The held session could not be canceled.").error,
    },
  });
  const stopped = () => engine.board.workerBudgetBlock(id) !== undefined;
  requireOwner(engine, id, owner);
  const before = read();
  if (stopped()) return reject("project_stopped");
  if (
    !before ||
    !OPEN_SESSION_STATES.some((state) => state === before.sessionState) ||
    before.causeSeq !== input.causeSeq ||
    before.requestedAt !== input.requestedAt ||
    before.state !== input.state
  )
    return reject("hold_changed");
  if (before.writes || before.branch !== null) {
    if (!before.writes || before.branch === null || !finalizer)
      return reject("write_cancel_unavailable");
    const result = await finalizer.cancelBudgetWrite(
      { id, sessionId, owner, input },
      async (session, signal) => builtin?.settleBudgetWrite(session, signal),
    );
    if (!result.ok) return reject(result.reason);
    // The runtime is already stopped; this drops only the local run and queued prompts.
    builtin?.forgetBudgetRead(sessionId);
    return { ok: true as const, view: resumeBudgetView(engine, requireOwner(engine, id, owner)) };
  }
  if (
    before.heldGeneration === null ||
    before.generation === null ||
    (before.boot !== boot && before.phase !== "finished") ||
    before.generation < before.heldGeneration ||
    (before.generation > before.heldGeneration && before.phase !== "awaiting_approval")
  )
    return reject("owner_unconfirmed");
  const needsStop = before.state !== "preserved" || before.generation !== before.heldGeneration;
  if (needsStop && !stop) return reject("stop_unavailable");
  const signal = AbortSignal.timeout(5000);
  try {
    await builtin?.settleBudgetRead(sessionId, signal);
    signal.throwIfAborted();
    if (needsStop && stop)
      await Promise.race([
        stop(sessionId, before.issueId, signal),
        new Promise<never>((_, reject) =>
          signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
        ),
      ]);
    signal.throwIfAborted();
  } catch {
    return reject("stop_unconfirmed");
  }
  const changed = engine.log.transaction(() => {
    requireOwner(engine, id, owner);
    if (stopped() || !isDeepStrictEqual(before, read())) return false;
    const issue = engine.board.getIssue(before.issueId);
    if (!issue || issue.projectId !== id) return false;
    if (
      db
        .prepare(`UPDATE read_worker_owner SET phase='finished',expires_at=NULL
      WHERE project_id=? AND session_id=? AND boot_id=? AND generation=? AND phase=?`)
        .run(id, sessionId, before.boot, before.generation, before.phase).changes !== 1
    )
      return false;
    engine.board.setSessionState(sessionId, "canceled", {
      projectId: id,
      threadId: issue.threadId,
      actor: { kind: "human", id: owner },
      trust: "principal",
    });
    return true;
  }, "immediate");
  if (!changed) return reject("hold_changed");
  builtin?.forgetBudgetRead(sessionId);
  return { ok: true as const, view: resumeBudgetView(engine, requireOwner(engine, id, owner)) };
}
