import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { OPEN_SESSION_STATES } from "@cow-harness/policy";
import { isClosedThread } from "@cow-harness/protocol";
import type Database from "better-sqlite3";
import type { Engine } from "../engine.js";
import {
  activeReadAttempts,
  ReadWorkerJournalResultRejected,
  readAttemptIdentity,
} from "../models/send-journal.js";
import { projectSettings, roleSpec } from "../settings.js";
import { notFound, ToolFailure } from "../tools/errors.js";
import { BUDGET_SEND_HELD, isRuntimeBudgetHeld } from "../workers/budget-hold.js";
import { roleBudgetStatus } from "../workers/budgets.js";
import {
  getReadReentryProof,
  withReadReentryConversation,
} from "../workers/read-reentry-preflight.js";
import { workerToolNames } from "../workers/tools.js";
import type { ReadOwner, ReadOwnership } from "./read-ownership.js";
import type { ResumeAttemptKey } from "./resume-store.js";

export type RecoveredRead = {
  projectId: string;
  roleId: string;
  sessionId: string;
  generation: number;
  checkpoint: number;
  expiresAt: number;
};
type Choice = "continue" | "do_not_send";
type TicketKey = Pick<RecoveredRead, "sessionId" | "generation" | "checkpoint">;
type Ticket = TicketKey & {
  roleId: string;
  expiresAt: number;
  bootId: string;
  issueId: string;
  threadId: string | null;
  sameOwner: number;
  stopConfirmed: number;
  choice: Choice | null;
  chosenAt: number | null;
  chosenBy: string | null;
  reserved: number | null;
  resultRejected: number | null;
  outcome: "completed" | "not_sent" | "unknown" | null;
};
type Batch = { id: string; bootId: string; createdAt: number };

/** Called inside the ownership transfer transaction, for newly transferred rows only. */
export function recordReadRecovery(
  db: Database.Database,
  bootId: string,
  now: number,
  reads: readonly RecoveredRead[],
): void {
  if (reads.length === 0) return;
  const eligible = db.prepare(`SELECT 1 FROM agent_session s WHERE s.id = ?
    AND (s.state IN ('pending', 'active', 'awaitingInput') OR
      (s.state = 'error' AND EXISTS (SELECT 1 FROM read_recovery_ticket t
        WHERE t.project_id = ? AND t.session_id = s.id)))
    AND NOT EXISTS (SELECT 1 FROM read_recovery_ticket t
      WHERE t.project_id = ? AND t.session_id = s.id AND t.choice = 'do_not_send')`);
  const batch = db.prepare(`INSERT INTO read_recovery_batch VALUES (?, ?, ?, ?)
    ON CONFLICT (project_id, boot_id) DO NOTHING`);
  const ticket = db.prepare(`INSERT INTO read_recovery_ticket
    (project_id, boot_id, role_id, session_id, generation, checkpoint, expires_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)`);
  const recorded = new Set<string>();
  for (const read of reads) {
    const { projectId, roleId, sessionId, generation, checkpoint, expiresAt } = read;
    if (!eligible.get(sessionId, projectId, projectId)) continue;
    if (!recorded.has(projectId)) {
      batch.run(projectId, bootId, randomUUID(), now);
      recorded.add(projectId);
    }
    ticket.run(projectId, bootId, roleId, sessionId, generation, checkpoint, expiresAt);
  }
}

const keyWhere = "t.project_id = ? AND t.session_id = ? AND t.generation = ? AND t.checkpoint = ?";
const activeSends = new WeakMap<Engine, Set<string>>();
const BUDGET_NOT_SENT = "not_sent_budget_stop";
const RECOVERY_BUDGET_HOLD = "budget_stop_requested";
const args = (project: string, key: TicketKey) => [
  project,
  key.sessionId,
  key.generation,
  key.checkpoint,
];
// B1's audit is ticket-scoped, not a 2A runtime hold for the original session.
function readBudgetDenial(engine: Engine, project: string, key: TicketKey) {
  return engine.database.sqlite
    .prepare(`SELECT 1 FROM event WHERE project_id = ? AND type = ? AND actor_kind = 'system'
      AND actor_id = ? AND trust = 'relay' AND json_extract(payload, '$.disposition') = ?
      AND json_extract(payload, '$.recoverySessionId') = ?
      AND json_extract(payload, '$.generation') = ? AND json_extract(payload, '$.checkpoint') = ?
      LIMIT 1`)
    .get(
      project,
      BUDGET_SEND_HELD,
      engine.system.id,
      BUDGET_NOT_SENT,
      key.sessionId,
      key.generation,
      key.checkpoint,
    );
}

// Only the latest trusted, causally linked stop proof can clear the Runner gate.
const select = `SELECT t.session_id AS sessionId, t.role_id AS roleId, t.generation, t.checkpoint,
  t.expires_at AS expiresAt, t.boot_id AS bootId, s.issue_id AS issueId, i.thread_id AS threadId,
  o.generation = t.generation AND o.checkpoint = t.checkpoint AND o.boot_id = t.boot_id
    AND o.phase = 'awaiting_approval' AND o.expires_at = t.expires_at AS sameOwner,
  t.choice, t.chosen_at AS chosenAt, t.chosen_by AS chosenBy,
  rs.origin_attempt AS reserved, rs.outcome,
  (SELECT json_extract(a.result_json, '$.disposition') = 'recovery_result_rejected'
    FROM resume_model_attempt a WHERE a.project_id = rs.project_id AND a.session_id = rs.session_id
    AND a.generation = rs.origin_generation AND a.request_key = rs.request_key
    AND a.attempt = rs.origin_attempt + 1) AS resultRejected,
  COALESCE((SELECT e.type = 'session.read_runtime_lost' AND e.actor_id = ?
    AND e.actor_kind = 'system' AND e.trust = 'relay'
    AND json_extract(e.payload, '$.confirmedBy') IN ('runner_stop', 'workspace_not_entered')
    AND s.state NOT IN ('complete', 'canceled')
    AND EXISTS (SELECT 1 FROM event source WHERE source.id = e.caused_by AND source.seq < e.seq
      AND source.project_id = e.project_id AND source.thread_id IS e.thread_id
      AND source.type = 'session.read_runtime_owned' AND source.actor_kind = 'worker'
      AND source.actor_id = s.worker_id AND source.trust = 'relay'
      AND json_extract(source.payload, '$.sessionId') = s.id
      AND json_extract(source.payload, '$.issueId') = s.issue_id
      AND NOT EXISTS (SELECT 1 FROM event newer WHERE newer.seq > source.seq
        AND newer.project_id = source.project_id AND newer.type = 'session.read_runtime_owned'
        AND newer.actor_kind = 'worker' AND newer.actor_id = s.worker_id AND newer.trust = 'relay'
        AND json_extract(newer.payload, '$.sessionId') = s.id
        AND json_extract(newer.payload, '$.issueId') = s.issue_id))
    FROM event e WHERE e.project_id = t.project_id
      AND json_extract(e.payload, '$.sessionId') = s.id
      AND json_extract(e.payload, '$.issueId') = s.issue_id
      AND e.type IN ('session.read_runtime_lost', 'session.read_stop_pending', 'session.cleanup_failed',
        'session.read_runtime_owned', 'session.started', 'session.preparing', 'session.prepared')
    ORDER BY e.seq DESC LIMIT 1), 0) AS stopConfirmed
  FROM read_recovery_ticket t JOIN read_worker_owner o USING (project_id, role_id, session_id)
  JOIN agent_session s ON s.id = t.session_id
  JOIN issue i ON i.id = s.issue_id AND i.project_id = t.project_id
  LEFT JOIN read_recovery_send rs ON rs.project_id = t.project_id AND rs.session_id = t.session_id
    AND rs.generation = t.generation AND rs.checkpoint = t.checkpoint`;

function status(ticket: Ticket, now: number) {
  if (ticket.choice === "do_not_send") return "declined";
  if (!ticket.sameOwner) return "superseded";
  if (ticket.choice === "continue") return "approved_waiting";
  return ticket.expiresAt <= now ? "expired" : "awaiting_approval";
}

export function listReadRecovery(engine: Engine, project: string) {
  const db = engine.database.sqlite;
  const now = engine.clock.now();
  const batches = db
    .prepare(`SELECT notice_id AS id, boot_id AS bootId, created_at AS createdAt
    FROM read_recovery_batch WHERE project_id = ? ORDER BY created_at DESC, boot_id DESC`)
    .all(project) as Batch[];
  const rows = db
    .prepare(`${select} WHERE t.project_id = ? ORDER BY t.session_id`)
    .all(engine.system.id, project) as Ticket[];
  const grouped = new Map<string, Ticket[]>();
  for (const row of rows) {
    const group = grouped.get(row.bootId);
    if (group) group.push(row);
    else grouped.set(row.bootId, [row]);
  }
  return batches.map(({ id, bootId, createdAt }) => ({
    id,
    createdAt,
    tickets: (grouped.get(bootId) ?? []).map((ticket) => {
      const {
        bootId: _boot,
        sameOwner: _owner,
        chosenBy: _by,
        reserved: _reserved,
        outcome: _outcome,
        resultRejected: _rejected,
        stopConfirmed,
        ...row
      } = ticket;
      const recovery = recoveryView(engine, project, ticket);
      return {
        ...row,
        status: status(ticket, now),
        stopConfirmed: stopConfirmed === 1,
        ...(recovery === undefined ? {} : { recovery }),
      };
    }),
  }));
}

export function chooseReadRecovery(
  engine: Engine,
  project: string,
  person: string,
  input: TicketKey & { choice: Choice },
) {
  const db = engine.database.sqlite;
  const { maySend, receipt } = db.transaction(() => {
    const now = engine.clock.now();
    const key = args(project, input);
    const row = getTicket(engine, project, input);
    if (!row) throw notFound("The read recovery ticket");
    if (
      !row.sameOwner ||
      row.expiresAt <= now ||
      (row.choice !== null && row.choice !== input.choice)
    )
      throw new ToolFailure("conflict", "The read recovery ticket is no longer actionable.");
    if (row.choice === null) {
      if (input.choice === "continue" && !row.stopConfirmed)
        throw new ToolFailure("conflict", "Runner stop is not confirmed.");
      db.prepare(`UPDATE read_recovery_ticket AS t SET choice = ?, chosen_by = ?, chosen_at = ?
        WHERE ${keyWhere} AND t.choice IS NULL`).run(input.choice, person, now, ...key);
    }
    return {
      maySend: input.choice === "continue" && !row.reserved,
      receipt: {
        sessionId: row.sessionId,
        generation: row.generation,
        checkpoint: row.checkpoint,
        choice: input.choice,
        chosenAt: row.chosenAt ?? now,
      },
    };
  })();
  if (maySend && engine.connector.readReplayEnabled) void sendRecoveredRead(engine, project, input);
  return receipt;
}

type Origin = ResumeAttemptKey & {
  completed: number;
};
function getTicket(engine: Engine, project: string, key: TicketKey) {
  return engine.database.sqlite
    .prepare(`${select} WHERE ${keyWhere}`)
    .get(engine.system.id, ...args(project, key)) as Ticket | undefined;
}

type ReentryKey = TicketKey & { projectId: string };
export type ReadReentryRequest = ReentryKey & {
  approval?: ReentryKey & { personId: string; chosenAt: number; choice: Choice };
};

/** Separate from B1 Continue; the reservation never starts a Worker or model. */
export function reserveReadReentry(
  engine: Engine,
  ownership: ReadOwnership,
  request: ReadReentryRequest,
) {
  const result = evaluateReadReentry(engine, ownership, request);
  if (result.state === "ready") throw new Error("Unexpected read reentry inspection.");
  return result;
}

/** Private read-only preflight. This does not consume the reservation or restore a runtime. */
export function inspectReadReentry(
  engine: Engine,
  ownership: ReadOwnership,
  request: ReadReentryRequest,
  reservedGeneration: number,
) {
  // Invalid input must never fall back to the reservation path.
  if (!Number.isSafeInteger(reservedGeneration) || reservedGeneration !== request.generation + 1)
    return { state: "held", reason: "reservation_unverified" } as const;
  const result = evaluateReadReentry(engine, ownership, request, reservedGeneration);
  if (result.state === "reserved") throw new Error("Unexpected read reentry reservation.");
  return result;
}

/** Internal consumption only. No Worker or adapter is started by this transition. */
export function consumeReadReentry(
  engine: Engine,
  ownership: ReadOwnership,
  proof: object,
  signal: AbortSignal,
) {
  const verified = getReadReentryProof(engine, proof);
  if (!verified || !isDeepStrictEqual(proof, verified.snapshot))
    return { state: "held", reason: "reservation_unverified" } as const;
  const aborted = () => signal.aborted || verified.signal.aborted;
  const result = evaluateReadReentry(engine, ownership, verified.request, verified.generation, {
    snapshot: verified.snapshot,
    aborted,
  });
  if (result.state === "held") return result;
  if (result.state !== "ready") throw new Error("Unexpected read reentry consumption.");
  if (!("readOwner" in result) || !result.readOwner) throw new Error("Missing read owner.");
  return {
    state: "consumed",
    generation: result.generation,
    owner: Object.freeze({
      ...(result.readOwner as ReadOwner),
      projectId: verified.request.projectId,
      sessionId: verified.request.sessionId,
      checkout: Object.freeze({ ...result.checkout }),
    }),
  } as const;
}

const reentryReads = new Set([
  "read_file",
  "list_dir",
  "search_code",
  "git_status",
  "git_diff",
  "git_log",
]);

function evaluateReadReentry(
  engine: Engine,
  ownership: ReadOwnership,
  request: ReadReentryRequest,
  reservedGeneration?: number,
  consume?: { snapshot: unknown; aborted: () => boolean },
) {
  const hold = (reason: string) => ({ state: "held" as const, reason });
  const { projectId, sessionId, generation, checkpoint, approval } = request;
  const db = engine.database.sqlite;
  if (consume?.aborted()) return hold("aborted");
  if (db.inTransaction) return hold("storage_unconfirmed");
  try {
    return engine.log.transaction(() => {
      const t = getTicket(engine, projectId, request);
      if (
        !approval ||
        approval.projectId !== projectId ||
        approval.sessionId !== sessionId ||
        approval.generation !== generation ||
        approval.checkpoint !== checkpoint ||
        approval.choice !== "continue" ||
        t?.choice !== "continue" ||
        t.chosenBy !== approval.personId ||
        t.chosenAt !== approval.chosenAt ||
        engine.board.getProject(projectId)?.ownerId !== approval.personId
      )
        return hold("approval_unverified");
      if (reservedGeneration === undefined) {
        if (!t.sameOwner || t.expiresAt <= engine.clock.now()) return hold("stale_ticket");
      } else if (
        !ownership.hasReentryReservation(
          { projectId, sessionId, roleId: t.roleId, generation: reservedGeneration, checkpoint },
          t.bootId,
        ) ||
        t.expiresAt <= engine.clock.now()
      ) {
        return hold("reservation_unverified");
      }
      if (t.outcome === "completed") return hold("approval_already_used");
      if (!t.stopConfirmed) return hold("stop_unconfirmed");
      if (engine.workerDispatchState !== "ready") return hold("dispatch_stopped");
      const block = engine.board.workerBudgetBlock(projectId);
      if (block) return hold(block);
      const row = engine.board.getSession(sessionId);
      if (row && isRuntimeBudgetHeld(engine.log, projectId, sessionId, row.issueId))
        return hold("budget_stop_requested");
      const actor = row === undefined ? undefined : engine.board.getActor(row.workerId);
      const spec = actor?.kind === "worker" && !actor.disabled ? roleSpec(actor) : undefined;
      const thread = t.threadId === null ? undefined : engine.board.getThread(t.threadId);
      if (
        !row ||
        row.model === null ||
        row.writes ||
        row.branch !== null ||
        row.roleId !== t.roleId ||
        spec?.id !== t.roleId ||
        spec.writesBranch ||
        (t.threadId !== null &&
          (!thread || thread.projectId !== projectId || isClosedThread(thread.status)))
      )
        return hold("scope_changed");
      const budget = roleBudgetStatus(engine.database.db, projectId, spec, engine.clock.now());
      if (budget?.status !== "ok" || budget.remaining === null || budget.remaining <= 0)
        return hold("budget_unproven");
      if (
        db
          .prepare(`SELECT 1 FROM read_recovery_send WHERE project_id=? AND session_id=?
        AND (outcome IS NULL OR outcome='unknown') LIMIT 1`)
          .get(projectId, sessionId)
      )
        return hold("prior_send_unconfirmed");
      const origin = db
        .prepare(`SELECT b.project_id AS projectId, b.session_id AS sessionId,
        b.generation, b.request_key AS requestKey, b.attempt, r.fingerprint
        FROM resume_model_boundary b JOIN resume_model_request r USING (project_id, session_id, generation, request_key)
        WHERE b.project_id=? AND b.session_id=? AND b.role_id=? AND b.checkpoint=?
          AND b.owner_generation<?
        ORDER BY b.owner_generation DESC, b.attempt DESC LIMIT 1`)
        .get(projectId, sessionId, t.roleId, checkpoint, generation) as
        | (ResumeAttemptKey & { fingerprint: string })
        | undefined;
      if (!origin) return hold("reentry_evidence_unverified");
      const replay = engine.connector.prepareReadReplay(origin, row.model, row.effort);
      const proof =
        replay.kind === "ready"
          ? replay.store.readReentryEvidence(origin, true, reservedGeneration !== undefined)
          : undefined;
      if (proof?.kind === "storage_unconfirmed") return hold("storage_unconfirmed");
      if (
        proof?.kind !== "found" ||
        proof.requestFingerprint !== origin.fingerprint ||
        proof.checkpoint !== checkpoint
      )
        return hold("reentry_evidence_unverified");
      if (reservedGeneration !== undefined) {
        if (proof.activeTimeProven !== true) return hold("allowance_unproven");
        const steps = Math.min(proof.limits.steps, spec.limits.maxSteps);
        if (steps <= 0 || proof.limits.millis <= 0) return hold("limits_exhausted");
        if (proof.outcome !== "completed" && proof.cleanUnsent !== true)
          return hold("model_boundary_unconfirmed");
        const available: ReadonlySet<string> = workerToolNames(spec);
        const calls = proof.calls ?? [];
        if (calls.some(({ toolName }) => !reentryReads.has(toolName) || !available.has(toolName)))
          return hold("tool_scope_changed");
        if (
          proof.ambiguousTools ||
          calls.some(
            ({ receiptState }) => receiptState !== "missing" && receiptState !== "candidate",
          )
        )
          return hold("tool_outcome_unconfirmed");
        if (proof.toolMillis === undefined) return hold("allowance_unproven");
        const millis = Math.min(
          proof.limits.millis - proof.toolMillis,
          spec.limits.maxRunMinutes * 60_000,
        );
        if (millis <= 0) return hold("limits_exhausted");
        const project = engine.board.getProject(projectId);
        const settings = project && projectSettings(project);
        if (!proof.checkout || !settings || settings.repo !== proof.checkout.repository)
          return hold("checkout_unproven");
        const ready = {
          state: "ready",
          generation: reservedGeneration,
          limits: { steps, millis },
          origin,
          calls,
          checkout: proof.checkout,
          scope: {
            workerId: row.workerId,
            model: row.model,
            effort: row.effort,
            role: spec,
            baseBranch: settings.baseBranch,
            baseHead: settings.baseHead,
          },
        } as const;
        if (consume) {
          const current = withReadReentryConversation(engine, sessionId, ready);
          if (current.state === "held") return current;
          if (!isDeepStrictEqual(current, consume.snapshot))
            return hold("reentry_evidence_changed");
          if (consume.aborted()) return hold("aborted");
          if (
            engine.board
              .listSessions(row.issueId)
              .some(
                (other) =>
                  other.id !== row.id &&
                  other.roleId === row.roleId &&
                  OPEN_SESSION_STATES.some((state) => state === other.state),
              )
          )
            return hold("role_busy");
          if (engine.board.countWorkerSlots(row.workerId, row.id) >= spec.limits.maxConcurrent)
            return hold("capacity");
          const readOwner = ownership.consumeReentry(
            { projectId, sessionId, roleId: t.roleId, generation: reservedGeneration, checkpoint },
            t.bootId,
            t.expiresAt,
          );
          if (!readOwner) return hold("reservation_unverified");
          if (replay.kind !== "ready") throw new Error("Unconfirmed consumed read binding.");
          const owner = {
            ...request,
            roleId: t.roleId,
            generation: reservedGeneration,
            bootId: t.bootId,
          };
          replay.store.saveConsumedBinding(owner, origin, approval, engine.clock.iso());
          if (row.state === "error") {
            const meta = {
              projectId,
              threadId: t.threadId,
              actor: { kind: "system" as const, id: engine.system.id },
              trust: "relay" as const,
            };
            if (
              db
                .prepare(
                  "UPDATE agent_session SET state='active',updated_at=? WHERE id=? AND state='error'",
                )
                .run(engine.clock.iso(), row.id).changes !== 1
            )
              throw new Error("Read session reopening failed.");
            engine.board.addActivity(
              {
                sessionId,
                authorId: engine.system.id,
                type: "action",
                action: "read_reentry",
                result: "Stored read session reopened by approval.",
              },
              meta,
              "flat",
            );
            engine.log.append({
              ...meta,
              type: "session.updated",
              payload: { sessionId, issueId: row.issueId, state: { from: "error", to: "active" } },
            });
          }
          // An abort observed after UPDATE must roll it back, not commit an abandoned transition.
          if (consume.aborted()) throw new Error("Read reentry was interrupted.");
          return { ...ready, readOwner };
        }
        return ready;
      }
      if (
        !ownership.reserveReentry({
          projectId,
          sessionId,
          roleId: t.roleId,
          generation,
          checkpoint,
        })
      )
        return hold("stale_ticket");
      return { state: "reserved" as const, generation: generation + 1 };
    }, "immediate");
  } catch {
    return hold(consume?.aborted() ? "aborted" : "storage_unconfirmed");
  }
}

function preflight(engine: Engine, project: string, t: Ticket) {
  const db = engine.database.sqlite;
  const hold = (reason: string) => ({ kind: "hold" as const, reason });
  if (!t.sameOwner || t.expiresAt <= engine.clock.now()) return hold("stale_ticket");
  if (!t.stopConfirmed) return hold("stop_unconfirmed");
  const row = engine.board.getSession(t.sessionId);
  const thread = t.threadId === null ? undefined : engine.board.getThread(t.threadId);
  const actor = row === undefined ? undefined : engine.board.getActor(row.workerId);
  const spec = actor?.kind === "worker" && !actor.disabled ? roleSpec(actor) : undefined;
  if (
    !row ||
    row.model === null ||
    row.writes ||
    row.branch !== null ||
    row.roleId !== t.roleId ||
    !spec ||
    spec.id !== t.roleId ||
    spec.writesBranch ||
    engine.board.getProject(project)?.ownerId !== t.chosenBy ||
    (t.threadId !== null &&
      (!thread || thread.projectId !== project || isClosedThread(thread.status)))
  )
    return hold("scope_changed");
  if (engine.workerDispatchState !== "ready") return hold("dispatch_stopped");
  const budgetBlock = engine.board.workerBudgetBlock(project);
  if (budgetBlock) return hold(budgetBlock);
  if (isRuntimeBudgetHeld(engine.log, project, row.id, row.issueId))
    return hold("budget_stop_requested");
  if (
    db
      .prepare(`SELECT 1 FROM read_worker_receipt WHERE project_id = ? AND session_id = ?
    AND role_id = ? AND outcome IN ('started','unknown') LIMIT 1`)
      .get(project, t.sessionId, t.roleId)
  )
    return hold("tool_unknown");

  const origins = db
    .prepare(`SELECT b.project_id AS projectId, b.session_id AS sessionId,
    b.generation, b.request_key AS requestKey, b.attempt,
    EXISTS (SELECT 1 FROM resume_model_attempt x WHERE x.project_id = b.project_id
      AND x.session_id = b.session_id AND x.generation = b.generation AND x.request_key = b.request_key
      AND x.outcome = 'completed') AS completed
    FROM resume_model_boundary b JOIN resume_model_attempt a USING
      (project_id, session_id, generation, request_key, attempt)
    WHERE b.project_id = ? AND b.session_id = ? AND b.role_id = ? AND b.checkpoint = ?
      AND b.owner_generation < ? AND b.attempt = (SELECT MAX(x.attempt) FROM resume_model_attempt x
        WHERE x.project_id = b.project_id AND x.session_id = b.session_id
        AND x.generation = b.generation AND x.request_key = b.request_key)
    LIMIT 2`)
    .all(project, t.sessionId, t.roleId, t.checkpoint, t.generation) as Origin[];
  const [origin, extra] = origins;
  if (!origin || extra) return hold("boundary_unverified");
  if (origin.completed) return hold("already_completed");
  if (
    db
      .prepare(`SELECT 1 FROM read_recovery_send WHERE project_id = ? AND session_id = ?
    AND origin_generation = ? AND request_key = ?`)
      .get(project, t.sessionId, origin.generation, origin.requestKey)
  )
    return hold("already_reserved");

  const budget = roleBudgetStatus(engine.database.db, project, spec, engine.clock.now());
  if (budget && (budget.status !== "ok" || budget.remaining === null || budget.remaining <= 0))
    return hold("budget_unproven");
  const replay = engine.connector.prepareReadReplay(origin, row.model, row.effort);
  if (replay.kind !== "ready") return hold(`replay_${replay.kind}`);
  const available = [
    ...workerToolNames(spec, engine.board.listVerifiedRunnerCheckpoints(row.id).length > 0),
  ];
  if (
    replay.input.tools?.some(
      (tool) => tool.type !== "function" || !available.some((name) => name === tool.name),
    )
  )
    return hold("tool_scope_changed");
  return { kind: "ready" as const, replay, origin, row };
}

function recoveryView(engine: Engine, project: string, t: Ticket) {
  if (t.choice !== "continue") return undefined;
  if (t.outcome === "completed") return { state: "recovered" };
  if (t.resultRejected) return { state: "held", reason: "result_rejected" };
  if (t.outcome === "not_sent") return { state: "held", reason: "preflight_changed" };
  if (t.outcome === "unknown") return { state: "unknown" };
  if (t.reserved)
    return {
      state:
        t.sameOwner && activeSends.get(engine)?.has(JSON.stringify(args(project, t)))
          ? "dispatching"
          : "unknown",
    };
  if (!engine.connector.readReplayEnabled) return undefined;
  try {
    const check = preflight(engine, project, t);
    if (
      (check.kind === "ready" || check.reason === "budget_stop_unconfirmed") &&
      readBudgetDenial(engine, project, t)
    )
      return { state: "held", reason: RECOVERY_BUDGET_HOLD };
    return { state: "held", reason: check.kind === "hold" ? check.reason : "not_dispatched" };
  } catch {
    return { state: "held", reason: "storage_unconfirmed" };
  }
}

async function sendRecoveredRead(engine: Engine, project: string, key: TicketKey) {
  const db = engine.database.sqlite;
  const ticketKey = args(project, key);
  const outcome = (state: "completed" | "unknown" | "not_sent") => {
    if (
      db
        .prepare(`UPDATE read_recovery_send SET outcome = ? WHERE project_id = ?
      AND session_id = ? AND generation = ? AND checkpoint = ? AND outcome IS NULL`)
        .run(state, ...ticketKey).changes !== 1
    )
      throw new Error("recovery settlement conflict");
  };
  const claim = () => {
    const t = getTicket(engine, project, key);
    if (t?.choice !== "continue" || t.reserved) return;
    const check = preflight(engine, project, t);
    if (check.kind === "hold") return;
    const { origin, replay } = check;
    // Keep the last gate and the attempt reservation under the same write lock.
    const row = engine.board.getSession(key.sessionId);
    const block =
      engine.board.workerBudgetBlock(project) ??
      (row && isRuntimeBudgetHeld(engine.log, project, row.id, row.issueId)
        ? "budget_stop_requested"
        : undefined);
    if (block) {
      engine.log.append({
        projectId: project,
        threadId: null,
        actor: { kind: "system", id: engine.system.id },
        trust: "relay",
        type: BUDGET_SEND_HELD,
        payload: {
          recoverySessionId: key.sessionId,
          generation: key.generation,
          checkpoint: key.checkpoint,
          disposition: BUDGET_NOT_SENT,
          reason: block,
        },
      });
      return;
    }
    const original = [origin.generation, origin.requestKey, origin.attempt] as const;
    db.prepare("INSERT INTO read_recovery_send VALUES (?, ?, ?, ?, ?, ?, ?, NULL)").run(
      ...ticketKey,
      ...original,
    );
    const next = { ...origin, attempt: origin.attempt + 1 };
    if (!replay.store.startAttempt(next, next.attempt, engine.clock.iso()))
      throw new Error("recovery attempt conflict");
    // The v27 reservation binds the original boundary to this sole next attempt.
    return { ...check, next };
  };
  // A failed reservation never reaches the adapter.
  const admitted = (() => {
    try {
      return engine.log.transaction(claim, "immediate");
    } catch {
      return undefined;
    }
  })();
  if (!admitted) return;
  const active = activeSends.get(engine) ?? new Set<string>();
  activeSends.set(engine, active);
  const activeKey = JSON.stringify(ticketKey);
  active.add(activeKey);
  const { next, row, replay } = admitted;
  const running = activeReadAttempts(db);
  const attemptKey = readAttemptIdentity(next);
  running.add(attemptKey);
  type Outcome = "completed" | "unknown" | "failed";
  const { store } = replay;
  const at = () => engine.clock.iso();
  const finish = (state: Outcome, usage: unknown, result: unknown, provider?: string) => {
    if (!store.finishAttempt(next, next.attempt, state, usage, at(), result, provider))
      throw new Error("recovery attempt conflict");
  };
  let sent = false;
  try {
    const t = getTicket(engine, project, key);
    const signal = AbortSignal.any([engine.readRecoverySignal, AbortSignal.timeout(30_000)]);
    if (!t?.sameOwner || !t.stopConfirmed || t.expiresAt <= engine.clock.now() || signal.aborted)
      throw new Error("recovery blocked");
    sent = true;
    const result = await replay.send(signal);
    engine.log.transaction(() => {
      if (!getTicket(engine, project, key)?.sameOwner || signal.aborted)
        throw new Error("recovery settlement fenced");
      finish("completed", result.counters, result.result, result.provider);
      engine.log.appendModelTurn(
        {
          projectId: project,
          threadId: t.threadId,
          actor: { kind: "worker", id: row.workerId },
          trust: "relay",
          payload: {
            role: t.roleId,
            refs: { sessionId: row.id, issueId: row.issueId },
            step: t.checkpoint,
            ...result.turn,
          },
        },
        undefined,
        false,
        next,
      );
      outcome("completed");
    });
  } catch (error) {
    if (!db.open) return;
    try {
      db.transaction(() => {
        finish(sent ? "unknown" : "failed", null, {
          disposition:
            error instanceof ReadWorkerJournalResultRejected
              ? "recovery_result_rejected"
              : sent
                ? "recovery_uncertain"
                : "recovery_not_sent",
        });
        outcome(sent ? "unknown" : "not_sent");
      }).immediate();
    } catch {
      // The durable reservation is never replayed, including after settlement failure.
    }
  } finally {
    active.delete(activeKey);
    running.delete(attemptKey);
  }
}
