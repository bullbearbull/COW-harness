import { OPEN_SESSION_STATES } from "@cow-harness/policy";
import { z } from "zod";
import type { ProjectRow } from "../board.js";
import type { Engine } from "../engine.js";
import { ToolFailure } from "../tools/errors.js";
import { RUNTIME_BUDGET_ENTRY_TYPES } from "./budget-hold.js";
import { budgetThreshold, projectBudgetView } from "./project-budget.js";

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
  if (!view.stop) return { ...view, stop: null };
  const sessions = enteredSessions(engine, project.id);
  const preservedSessions = sessions.filter((s) => s.state === "preserved").length;
  return {
    ...view,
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
