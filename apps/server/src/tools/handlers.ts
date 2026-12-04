import {
  checkBoundary,
  checkDecisionExecute,
  checkMergeMethod,
  checkSecrets,
  type DecisionRecord,
  decideWorkerCall,
  type LiveState,
  OPEN_SESSION_STATES,
  type OutboundKind,
} from "@cow-harness/policy";
import {
  type ActorRef,
  DecisionRequestShape,
  GitSha,
  type GuardedAction,
  MessageKind,
  RoleId,
  type RoleListResult,
  type SessionState,
  type ThreadState,
  type Trust,
} from "@cow-harness/protocol";
import { MergeNoEffectError } from "../../../../packages/repo-host/src/errors.js";
import {
  type Board,
  type ChangeMeta,
  type DecisionRow,
  type IssuePatch,
  type IssueRow,
  issueView,
  type ProjectRow,
  type ThreadRow,
} from "../board.js";
import type { EventLog } from "../events/log.js";
import type { IdGenerator } from "../ids.js";
import { type MergeAction, replacementReview } from "../merge-review.js";
import type { Messages } from "../messages.js";
import type { ModelAssignments } from "../models/assignments.js";
import type { ExternalMessenger, RepoHost, WorkerGateway } from "../ports.js";
import {
  allowedFile,
  assertProjectBase,
  boundaryResult,
  effectClaim,
  effectKey,
  hostCall,
  issuePaths,
  maskValue,
  projectRepo,
  safeHostError,
  updateLinkedIssue,
} from "../repositories/tools.js";
import {
  boundaryConfig,
  branchName,
  mergeMethods,
  projectSettings,
  roleSpec,
} from "../settings.js";
import { notFound, ToolFailure } from "./errors.js";
import { createProjectHandlers } from "./project.js";
import type { ToolCall, ToolHandlers } from "./runner.js";

const UNKNOWN_EFFECT = "The first attempt's result is unknown. Reconcile it before retrying.";

function pairedPullHead(
  repo: string,
  issue: IssueRow,
  status: { headRepo: string | null; headRef: string },
): boolean {
  return status.headRepo === repo && status.headRef === issue.branch;
}

export interface HandlerDeps {
  log: EventLog;
  board: Board;
  messages: Messages;
  assignments: ModelAssignments;
  ids: IdGenerator;
  /** The engine's own actor; `thread.open` is addressed to it (03 §7). */
  systemActorId: string;
  workers: WorkerGateway;
  workerReady?: ((issueId: string) => Promise<void>) | undefined;
  repo: RepoHost;
  external?: ExternalMessenger | undefined;
}

/** 04 §5. A branch slug from `worker_call`: lowercase letters joined by `-`. */
const SLUG = /^[a-z]+(?:-[a-z]+)*$/;
const THREAD_READ_PAGE = 50;
const MESSAGE_TYPES = MessageKind.options.map((kind) => `message.${kind}`);

/**
 * The tools of the engine core (03 §5). Each handler checks what the layer
 * table and the policies (02 §7) require, changes the board in one
 * transaction, and returns the data part of the `ToolResult`.
 */
export function createHandlers(deps: HandlerDeps): ToolHandlers {
  const { log, board, messages, ids } = deps;

  function project(call: ToolCall): ProjectRow {
    const row = board.getProject(call.projectId);
    if (row === undefined) throw notFound("The project");
    return row;
  }

  function owner(row: ProjectRow): ActorRef {
    return { kind: "human", id: row.ownerId };
  }

  function meta(call: ToolCall): ChangeMeta {
    return {
      actor: call.agent,
      trust: "relay",
      threadId: call.threadId,
      causedBy: call.callEventId,
    };
  }

  function threadInProject(threadId: string, call: ToolCall): ThreadRow {
    const row = board.getThread(threadId);
    if (row === undefined || row.projectId !== call.projectId) throw notFound(`Thread ${threadId}`);
    return row;
  }

  /** 02 §3. An Orchestrator works only in its own thread. */
  function ownThread(call: ToolCall): ThreadRow {
    if (call.threadId === null) throw new ToolFailure("forbidden", "This tool needs a thread.");
    const thread = threadInProject(call.threadId, call);
    if (thread.orchestratorId !== call.agent.id)
      throw new ToolFailure("forbidden", "The Orchestrator does not own this thread.");
    return thread;
  }

  function issueInProject(issueId: string, call: ToolCall): IssueRow {
    const row = board.getIssue(issueId);
    if (row === undefined || row.projectId !== call.projectId) throw notFound(`Issue ${issueId}`);
    return row;
  }

  function ownIssue(issueId: string, call: ToolCall): IssueRow {
    const row = issueInProject(issueId, call);
    if (row.threadId !== call.threadId) {
      throw new ToolFailure(
        "forbidden",
        "An Orchestrator can only change its own thread's issues.",
      );
    }
    return row;
  }

  function ownDecision(decisionId: string, call: ToolCall): DecisionRow {
    const row = board.getDecision(decisionId);
    if (row === undefined || row.threadId !== call.threadId) {
      throw notFound(`Decision ${decisionId}`);
    }
    return row;
  }

  /** 02 §6. A thread waits on the person while one of its cards is open. */
  function settleThreadStatus(threadId: string): void {
    const open = board.listDecisions(threadId).some((card) => card.status === "open");
    const thread = board.getThread(threadId);
    if (thread === undefined) return;
    if (open && thread.status !== "blocked") board.setThreadStatus(threadId, "blocked");
    if (!open && thread.status === "blocked") board.setThreadStatus(threadId, "working");
  }

  async function pendReplacementMerge(
    call: ToolCall,
    thread: ThreadRow,
    card: DecisionRow,
    action: MergeAction,
    liveHead: string,
    message: string,
    confirmedNoEffect = false,
  ): Promise<void> {
    const actor: ActorRef = { kind: "system", id: deps.systemActorId };
    const closed = log.transaction(() => {
      const current = ownDecision(card.id, call);
      if (current.status === "withdrawn" || current.executedAt !== null) return false;
      board.withdrawDecision(card.id);
      board.recordExecution(
        card.id,
        {
          ok: false,
          ...(confirmedNoEffect ? { outcome: "no_effect" } : {}),
          detail: {
            code: "conflict",
            reason: "head_changed",
            message,
            pinnedHeadSha: action.headSha,
            currentHeadSha: liveHead,
          },
        },
        { ...meta(call), actor, projectId: call.projectId },
      );
      messages.post({
        projectId: call.projectId,
        threadId: thread.id,
        from: actor,
        to: owner(project(call)),
        kind: "decision.close",
        body: { decisionId: card.id, reason: "The pull request head changed." },
        replyTo: card.requestEventId,
        trust: "relay",
        causedBy: call.callEventId,
      });
      settleThreadStatus(thread.id);
      return true;
    });
    if (!closed) return;

    // No fresh card or approval is created here. The existing message router wakes the Orchestrator.
    const text = await replacementReview(deps.repo, action, card.id, liveHead);
    messages.post({
      projectId: call.projectId,
      threadId: thread.id,
      from: actor,
      to: { kind: "orchestrator", id: thread.orchestratorId },
      kind: "thread.message",
      body: { text },
      trust: "relay",
      causedBy: call.callEventId,
    });
  }

  /** 02 P5, P6. Text that leaves for the repository host. */
  function checkOutbound(row: ProjectRow, text: string, kind: OutboundKind, call: ToolCall): void {
    const secrets = checkSecrets(text);
    if (!secrets.ok) throw ToolFailure.fromDenial(secrets.denial);
    const boundary = checkBoundary(text, kind, boundaryConfig(row, board.listActors("human")));
    log.append({
      projectId: row.id,
      threadId: call.threadId,
      type: "policy.boundary_checked",
      actor: call.agent,
      trust: "relay",
      payload: { kind, ok: boundary.ok, nameCoverage: boundary.nameCoverage },
      causedBy: call.callEventId,
    });
    if (!boundary.ok) throw ToolFailure.fromDenial(boundary.denial);
  }

  function randomSlug(): string {
    return `task-${ids.ulid().slice(-6).toLowerCase()}`;
  }

  return {
    ...createProjectHandlers(board, messages),

    // Coordinator (03 §5)

    thread_open: (input, call) =>
      log.transaction(() => {
        const row = project(call);
        const threadId = ids.next("thr");
        const orchestrator = board.createActor({
          kind: "orchestrator",
          handle: `orchestrator-${threadId.slice(4).toLowerCase()}`,
          displayName: "Orchestrator",
        });
        const envelope = messages.post({
          projectId: row.id,
          threadId,
          from: call.agent,
          to: { kind: "system", id: deps.systemActorId },
          kind: "thread.open",
          body: {
            title: input.title,
            goal: input.goal,
            ...(input.constraints === undefined ? {} : { constraints: input.constraints }),
          },
          trust: "relay",
          citeMessageIds: input.citeMessageIds,
          causedBy: call.callEventId,
        });
        board.createThread({
          id: threadId,
          projectId: row.id,
          title: input.title,
          goal: input.goal,
          orchestratorId: orchestrator.id,
          openEventId: envelope.id,
        });
        return { threadId };
      }),

    thread_note: (input, call) => {
      const thread = threadInProject(input.threadId, call);
      const envelope = messages.post({
        projectId: call.projectId,
        threadId: thread.id,
        from: call.agent,
        to: { kind: "orchestrator", id: thread.orchestratorId },
        kind: "thread.note",
        body: { text: input.text },
        trust: "relay",
        citeMessageIds: input.citeMessageIds,
        causedBy: call.callEventId,
      });
      return { messageId: envelope.id };
    },

    thread_list: (input, call) => ({
      threads: board.listThreads(call.projectId, input.state).map((thread) => ({
        threadId: thread.id,
        title: thread.title,
        status: thread.status,
        updatedAt: thread.updatedAt,
      })),
    }),

    thread_read: (input, call) => {
      const thread = threadInProject(input.threadId, call);
      let afterSeq: number | undefined;
      if (input.cursor !== undefined) {
        const cursor = log.get(input.cursor);
        if (cursor === undefined || cursor.line.thread !== thread.id) {
          throw new ToolFailure("invalid_input", "The cursor is not a message of this thread.");
        }
        afterSeq = cursor.seq;
      }
      const page = log.list({
        threadId: thread.id,
        types: MESSAGE_TYPES,
        ...(afterSeq === undefined ? {} : { afterSeq }),
        limit: THREAD_READ_PAGE + 1,
      });
      const shown = page.slice(0, THREAD_READ_PAGE);
      return {
        title: thread.title,
        status: thread.status,
        messages: shown.map(({ line }) => {
          const payload = line.payload as { kind: string; body: unknown; cites?: unknown[] };
          return {
            messageId: line.id,
            ts: line.ts,
            kind: payload.kind,
            from: line.actor,
            body: payload.body,
            ...(payload.cites === undefined ? {} : { cites: payload.cites }),
          };
        }),
        ...(page.length > THREAD_READ_PAGE ? { nextCursor: shown.at(-1)?.line.id } : {}),
      };
    },

    chat_reply: (input, call) => {
      const envelope = messages.post({
        projectId: call.projectId,
        from: call.agent,
        to: owner(project(call)),
        kind: "chat.message",
        body: {
          text: input.text,
          ...(input.outputs === undefined ? {} : { outputs: input.outputs }),
        },
        trust: "relay",
        causedBy: call.callEventId,
      });
      return { messageId: envelope.id };
    },

    // Orchestrator (03 §5)

    thread_reply: (input, call) => {
      const thread = ownThread(call);
      const envelope = messages.post({
        projectId: call.projectId,
        threadId: thread.id,
        from: call.agent,
        to: owner(project(call)),
        kind: "thread.message",
        body: {
          text: input.text,
          ...(input.outputs === undefined ? {} : { outputs: input.outputs }),
        },
        trust: "relay",
        causedBy: call.callEventId,
      });
      return { messageId: envelope.id };
    },

    checklist_update: (input, call) =>
      log.transaction(() => {
        const thread = ownThread(call);
        const envelope = messages.post({
          projectId: call.projectId,
          threadId: thread.id,
          from: call.agent,
          to: owner(project(call)),
          kind: "checklist.update",
          body: { title: input.title, steps: input.steps },
          trust: "relay",
          causedBy: call.callEventId,
        });
        board.setChecklist(thread.id, { title: input.title, steps: input.steps });
        return { messageId: envelope.id };
      }),

    report: (input, call) =>
      log.transaction(() => {
        const thread = ownThread(call);
        const row = project(call);
        const envelope = messages.post({
          projectId: row.id,
          threadId: thread.id,
          from: call.agent,
          to: { kind: "coordinator", id: row.coordinatorId },
          kind: "thread.report",
          body: { outcome: input.outcome, summary: input.summary, outputs: input.outputs },
          trust: "relay",
          causedBy: call.callEventId,
        });
        // 02 §6: a result is ready for the person; a block or question waits on
        // them, and so does a result while a decision card is still open.
        const openCard = board.listDecisions(thread.id).some((card) => card.status === "open");
        const status: ThreadState =
          input.outcome === "result" && !openCard ? "review_ready" : "blocked";
        board.setThreadStatus(thread.id, status);
        return { messageId: envelope.id };
      }),

    issue_save: (input, call) =>
      log.transaction(() => {
        const thread = ownThread(call);
        const row = project(call);
        if (input.statusId !== undefined && board.getStatus(row.id, input.statusId) === undefined) {
          throw new ToolFailure("invalid_input", `Status ${input.statusId} does not exist.`);
        }
        if (input.assigneeId !== undefined && board.getActor(input.assigneeId)?.kind !== "human") {
          throw notFound(`Person ${input.assigneeId}`);
        }
        if (input.delegateId !== undefined && board.getActor(input.delegateId)?.kind !== "worker") {
          throw notFound(`Worker ${input.delegateId}`);
        }
        if (input.parentId !== undefined) issueInProject(input.parentId, call);

        if (input.id === undefined) {
          const created = board.createIssue(
            {
              projectId: row.id,
              title: input.title ?? "",
              description: input.description,
              statusId: input.statusId,
              priority: input.priority,
              assigneeId: input.assigneeId,
              delegateId: input.delegateId,
              parentId: input.parentId,
              threadId: thread.id,
              spec: input.spec,
            },
            meta(call),
          );
          return issueView(created, row.key);
        }

        const existing = ownIssue(input.id, call);
        if (input.parentId === existing.id) {
          throw new ToolFailure("invalid_input", "An issue cannot be its own parent.");
        }
        const patch: IssuePatch = {
          title: input.title,
          description: input.description,
          statusId: input.statusId,
          priority: input.priority,
          assigneeId: input.assigneeId,
          delegateId: input.delegateId,
          parentId: input.parentId,
          ...(input.spec === undefined ? {} : { spec: { ...input.spec } }),
        };
        return issueView(board.updateIssue(existing.id, patch, meta(call)), row.key);
      }),

    comment_save: (input, call) =>
      log.transaction(() => {
        ownThread(call);
        const issue = ownIssue(input.issueId, call);
        if (
          input.parentId !== undefined &&
          board.getComment(input.parentId)?.issueId !== issue.id
        ) {
          throw notFound(`Comment ${input.parentId}`);
        }
        const comment = board.addComment(
          { issueId: issue.id, body: input.body, parentId: input.parentId },
          meta(call),
        );
        return { commentId: comment.id };
      }),

    decision_request: (input, call) =>
      log.transaction(() => {
        const thread = ownThread(call);
        const { idempotencyKey: _key, ...request } = input;
        // 02 P6: an external message leaves the project, so its text is checked
        // before the person is asked to approve it.
        if (request.action?.type === "message.external") {
          const secrets = checkSecrets(request.action.body);
          if (!secrets.ok) throw ToolFailure.fromDenial(secrets.denial);
        }
        // 03 §4: a merge uses a method the project allows.
        if (request.action !== undefined) {
          if (request.action.type !== "message.external")
            projectRepo(project(call), request.action.repo);
          const method = checkMergeMethod(
            request.action,
            mergeMethods(projectSettings(project(call))),
          );
          if (!method.ok) throw ToolFailure.fromDenial(method);
        }
        const decisionId = ids.next("dec");
        const envelope = messages.post({
          projectId: call.projectId,
          threadId: thread.id,
          from: call.agent,
          to: owner(project(call)),
          kind: "decision.request",
          body: request,
          trust: "relay",
          causedBy: call.callEventId,
        });
        board.createDecision({
          id: decisionId,
          threadId: thread.id,
          issueId: null,
          request,
          requestEventId: envelope.id,
        });
        settleThreadStatus(thread.id);
        return { decisionId };
      }),

    decision_close: (input, call) =>
      log.transaction(() => {
        const thread = ownThread(call);
        const card = ownDecision(input.decisionId, call);
        if (card.status !== "open") {
          throw new ToolFailure("conflict", `The decision card is already ${card.status}.`);
        }
        board.withdrawDecision(card.id);
        const envelope = messages.post({
          projectId: call.projectId,
          threadId: thread.id,
          from: call.agent,
          to: owner(project(call)),
          kind: "decision.close",
          body: { decisionId: card.id, reason: input.reason },
          trust: "relay",
          causedBy: call.callEventId,
        });
        settleThreadStatus(thread.id);
        return { messageId: envelope.id };
      }),

    decision_execute: async (input, call) => {
      const thread = ownThread(call);
      const card = ownDecision(input.decisionId, call);
      const record = decisionRecord(card);
      const allowed = mergeMethods(projectSettings(project(call)));
      // First the checks that need no live state, so that an unanswered card
      // never reaches the repository host (02 P1).
      const precheck = checkDecisionExecute(record, mirrorOf(record.action), allowed);
      if (!precheck.ok) throw ToolFailure.fromDenial(precheck);
      const action = precheck.value;
      const changeMeta = { ...meta(call), projectId: call.projectId };
      if (action.type !== "message.external") projectRepo(project(call), action.repo);
      else {
        if (deps.external === undefined)
          throw new ToolFailure("upstream", "No external message channel is configured.");
        const secret = checkSecrets(action.body);
        if (!secret.ok) {
          const failure = ToolFailure.fromDenial(secret.denial);
          board.recordExecution(card.id, { ok: false, detail: { ...failure.error } }, changeMeta);
          throw failure;
        }
      }

      const key = effectKey("decision", card.id);
      const requireUnclaimed = () => {
        const prior = board.getExternal(key);
        if (prior?.result === null) {
          if (board.getDecision(card.id)?.execution?.outcome !== "result_unknown") {
            board.recordExecution(
              card.id,
              {
                ok: false,
                outcome: "result_unknown",
                detail: { code: "conflict", message: UNKNOWN_EFFECT },
              },
              changeMeta,
            );
          }
          throw new ToolFailure("conflict", UNKNOWN_EFFECT);
        }
        if (prior !== undefined) {
          throw new ToolFailure("conflict", "The decision's outside effect was already performed.");
        }
      };
      requireUnclaimed();
      const live = await hostCall(() => readLive(deps, action));
      requireUnclaimed();
      const check = checkDecisionExecute(record, live, allowed);
      if (!check.ok) {
        if (
          action.type === "pr.merge" &&
          live.type === "pr.merge" &&
          live.headSha !== action.headSha
        ) {
          await pendReplacementMerge(call, thread, card, action, live.headSha, check.message);
          throw ToolFailure.fromDenial(check);
        }
        board.recordExecution(
          card.id,
          { ok: false, detail: { code: check.code, message: check.message } },
          changeMeta,
        );
        throw ToolFailure.fromDenial(check);
      }

      // Claim before dispatch. An adapter timeout or a crash after sending
      // is not permission to repeat the once-approved effect.
      if (effectClaim(board, key, action) !== null) {
        throw new ToolFailure("conflict", "The decision's outside effect was already performed.");
      }
      let detail: Record<string, unknown>;
      try {
        detail = await perform(deps, action, card.id);
      } catch (error) {
        const failure = safeHostError(error).error;
        if (action.type === "pr.merge" && error instanceof MergeNoEffectError) {
          // Only a typed no-effect result can release the once-approved claim.
          log.transaction(() => {
            board.recordExecution(
              card.id,
              { ok: false, outcome: "no_effect", detail: { ...failure } },
              changeMeta,
            );
            board.releaseExternal(key);
          });
          if (error.reason === "head_changed") {
            const head = GitSha.safeParse(
              await deps.repo.pullRequestHead(action.repo, action.pr).catch(() => undefined),
            );
            if (head.success && head.data !== action.headSha) {
              await pendReplacementMerge(
                call,
                thread,
                card,
                action,
                head.data,
                failure.message,
                true,
              );
            }
          }
          throw new ToolFailure(failure.code, failure.message, failure.retryable);
        }
        board.recordExecution(
          card.id,
          {
            ok: false,
            outcome: "result_unknown",
            detail: {
              code: failure.code,
              message: UNKNOWN_EFFECT,
              adapterMessage: failure.message,
            },
          },
          changeMeta,
        );
        throw new ToolFailure(failure.code, UNKNOWN_EFFECT);
      }
      log.transaction(() => {
        board.recordExecution(
          card.id,
          { ok: true, detail: { type: action.type, ...detail } },
          changeMeta,
        );
        board.finishExternal(key, detail);
      });
      return { decisionId: card.id, executed: true, type: action.type, ...detail };
    },

    role_list: (_input, call): RoleListResult => {
      const roles: RoleListResult["roles"] = [];
      for (const role of RoleId.options) {
        const worker = board.getWorkerByRole(role);
        if (worker === undefined) continue;
        const spec = roleSpec(worker);
        if (spec === undefined) continue;
        const assignment = deps.assignments.current(call.projectId, role);
        if (assignment === undefined) continue;

        const limit = spec.limits.maxConcurrent;
        const detail = worker.disabled
          ? "The role is disabled."
          : board.countSessions(worker.id, OPEN_SESSION_STATES) >= limit
            ? `All ${limit} session slots are in use; a new call waits for one to end.`
            : undefined;
        roles.push({
          role,
          displayName: spec.displayName,
          model: assignment.model,
          ...(assignment.effort === null ? {} : { effort: assignment.effort }),
          allowedModels: [...new Set([assignment.model, ...spec.fallbackModels])],
          allowedEfforts: spec.effort.allowed,
          limits: spec.limits,
          available: detail === undefined,
          ...(detail === undefined ? {} : { detail }),
        });
      }
      return { roles };
    },

    worker_call: async (input, call) => {
      ownThread(call);
      ownIssue(input.issueId, call);
      await deps.workerReady?.(input.issueId);
      const row = project(call);
      const issue = ownIssue(input.issueId, call);
      const worker = board.getWorkerByRole(input.role);
      if (worker === undefined) throw notFound(`Role ${input.role}`);
      if (worker.disabled) throw new ToolFailure("forbidden", "The role is disabled.");
      const spec = roleSpec(worker);
      if (spec === undefined)
        throw new ToolFailure("forbidden", "The role has no usable settings.");
      const settings = projectSettings(row);

      let requested: string | undefined;
      if (input.branchSlug !== undefined) {
        if (!SLUG.test(input.branchSlug)) {
          throw new ToolFailure(
            "invalid_input",
            "branchSlug must be lowercase English letters joined by '-'.",
          );
        }
        requested = branchName(settings, input.branchSlug);
        checkOutbound(row, requested, "branch_name", call);
      }

      const owners = new Map<string, string>();
      if (requested !== undefined) {
        const holder = board.issueOfBranch(requested);
        if (holder !== undefined) owners.set(requested, holder.id);
      }
      const sessions = board.listSessions(issue.id);
      // Current model choices limit new sessions, not follow-ups to an open session (02 R17).
      const decided = decideWorkerCall(
        {
          issueId: issue.id,
          branch: issue.branch,
          // 04 §4 step 5: a session's head_sha is the head the engine pushed for it.
          branchPushed: sessions.some((session) => session.headSha !== null),
          sessions: sessions.map((session) => ({
            sessionId: session.id,
            roleId: session.roleId,
            model: session.model ?? "", // none on sessions recorded before roles
            ...(session.effort === null ? {} : { effort: session.effort }),
            state: session.state as SessionState,
            // 02 P2: a finished branch-writing session holds the branch until
            // its finalization record is written (04 §4 step 5).
            finalized: session.finalizedAt !== null,
          })),
        },
        {
          caller: call.agent.kind,
          role: input.role,
          ...(input.model === undefined ? {} : { model: input.model }),
          ...(input.effort === undefined ? {} : { effort: input.effort }),
          ...(requested === undefined ? {} : { branch: requested }),
        },
        deps.assignments.roleChoices(row.id, spec),
        owners,
        {
          openSessions: board.countSessions(worker.id, OPEN_SESSION_STATES),
          maxConcurrent: spec.limits.maxConcurrent,
        },
      );
      if (!decided.ok) throw ToolFailure.fromDenial(decided);
      const plan = decided.value;
      const changeMeta = meta(call);

      if (plan.kind === "prompt") {
        // 05 §1: the open session must belong to the actor that now holds the
        // role, so the directive never reaches a Worker that was replaced.
        if (board.getSession(plan.sessionId)?.workerId !== worker.id) {
          throw new ToolFailure(
            "conflict",
            "The open session of this role belongs to a Worker that no longer holds the role.",
          );
        }
        log.transaction(() =>
          board.addComment({ issueId: issue.id, body: input.directive }, changeMeta),
        );
        await deps.workers.prompt(plan.sessionId, input.directive);
        return { sessionId: plan.sessionId, kind: "prompt" };
      }

      const writes = spec.writesBranch;
      // 02 P2: a handoff keeps the issue's branch, so only a first call names one.
      const branch = writes ? (plan.branch ?? branchName(settings, randomSlug())) : null;
      // 04 §5: a branch name is checked before it is bound to the issue.
      if (branch !== null && branch !== issue.branch && branch !== requested) {
        checkOutbound(row, branch, "branch_name", call);
      }

      const session = log.transaction(() => {
        const comment = board.addComment({ issueId: issue.id, body: input.directive }, changeMeta);
        const patch: IssuePatch = { delegateId: worker.id };
        if (branch !== null) patch.branch = branch;
        // 05 §5: starting a session moves a waiting issue to In Progress.
        const status = board.getStatus(row.id, issue.statusId);
        if (status?.type === "backlog" || status?.type === "unstarted") {
          const started = board.statusOfType(row.id, "started", issue.teamId ?? undefined);
          if (started !== undefined) patch.statusId = started.id;
        }
        board.updateIssue(issue.id, patch, changeMeta);
        return board.createSession(
          {
            issueId: issue.id,
            workerId: worker.id,
            roleId: spec.id,
            model: plan.model,
            effort: plan.effort,
            trigger: "worker_call",
            directiveCommentId: comment.id,
            writes,
            branch,
            state: "pending",
          },
          changeMeta,
        );
      });

      // 04 §6, 02 P2: a session that has to wait stays pending.
      if (plan.wait === null) {
        try {
          const resume =
            writes && branch !== null && deps.workerReady !== undefined
              ? await hostCall(() => deps.repo.branchHead(projectRepo(row), branch))
              : null;
          const refs =
            writes && deps.workerReady !== undefined
              ? board.listUnpushed(issue.id).map(({ ref }) => ref)
              : [];
          await deps.workers.start({
            sessionId: session.id,
            issueId: issue.id,
            workerId: worker.id,
            role: spec.id,
            model: plan.model,
            effort: plan.effort,
            directive: input.directive,
            branch,
            baseRef: settings.baseBranch ?? "main",
            ...(resume === null ? {} : { resumeFrom: resume }),
            ...(refs.length === 0 ? {} : { unpushedRefs: refs }),
            ...(branch === null && issue.branch !== null ? { readBranch: issue.branch } : {}),
          });
        } catch (error) {
          const sessionMeta = { ...changeMeta, projectId: row.id };
          log.transaction(() => {
            board.setSessionState(session.id, "error", sessionMeta);
            // 04 §4 step 5: a Worker that never started has nothing to push,
            // so its finalization record is written now and frees the branch.
            if (writes) board.finalizeSession(session.id, sessionMeta);
          });
          throw error;
        }
      }
      return {
        sessionId: session.id,
        kind: plan.kind,
        branch,
        model: plan.model,
        effort: plan.effort,
        handoff: plan.handoff,
        queued: plan.wait !== null,
        ...(plan.wait === null ? {} : { wait: plan.wait }),
      };
    },

    repo_branch_verify: async (input, call) => {
      ownThread(call);
      const row = project(call);
      const repo = projectRepo(row, input.repo);
      assertProjectBase(row, input.base);
      const issue = board.issueOfBranch(input.branch);
      if (issue === undefined || issue.projectId !== row.id || issue.threadId !== call.threadId) {
        throw new ToolFailure("forbidden", "The branch is not paired to an issue in this thread.");
      }
      const compared = await hostCall(() =>
        deps.repo.compareBranches(repo, input.base, input.branch),
      );
      const spec = issuePaths(issue);
      const outside = [
        ...new Set(
          compared.files
            .flatMap((entry) =>
              entry.previousPath === undefined ? [entry.path] : [entry.path, entry.previousPath],
            )
            .filter(
              (file) =>
                !allowedFile(file, input.allowedPaths) ||
                (spec !== undefined && !allowedFile(file, spec)),
            ),
        ),
      ];
      const checked = [
        boundaryResult(board, row, input.branch, "branch_name"),
        ...compared.commits.map(({ message }) =>
          boundaryResult(board, row, message, "commit_message"),
        ),
      ];
      const boundary = {
        ok: !compared.commitsTruncated && checked.every((result) => result.ok),
        checks: checked.map((entry) => ({
          ok: entry.ok,
          nameCheck: entry.nameCheck,
          findings: entry.ok
            ? []
            : entry.findings.map(({ category, line }) => ({ category, line })),
        })),
      };
      return maskValue({
        ...compared,
        outsidePaths: outside,
        boundary,
        verified: boundary.ok && !compared.filesTruncated && outside.length === 0,
      });
    },

    pr_open: async (input, call) => {
      ownThread(call);
      const row = project(call);
      const repo = projectRepo(row, input.repo);
      assertProjectBase(row, input.base);
      if (input.head === input.base)
        throw new ToolFailure("forbidden", "A pull request cannot use the base as its head.");
      checkOutbound(row, input.title, "pr_title", call);
      checkOutbound(row, input.body, "pr_body", call);
      const key = effectKey("pull-open", row.id, repo, input.head, input.base);
      const prior = effectClaim(board, key, { title: input.title, body: input.body });
      if (prior !== null) return prior;
      const opened = await hostCall(() =>
        deps.repo.openPullRequest({
          repo,
          head: input.head,
          base: input.base,
          title: input.title,
          body: input.body,
        }),
      );
      const result = { number: opened.number, url: opened.url, headSha: opened.headSha };
      board.finishExternal(key, result);
      return result;
    },

    pr_link_issue: async (input, call) => {
      ownThread(call);
      const row = project(call);
      const repo = projectRepo(row, input.repo);
      ownIssue(input.issueId, call);
      const status = await hostCall(() => deps.repo.pullRequestStatus(repo, input.pr));
      assertProjectBase(row, status.baseRef);
      const change = { ...meta(call), projectId: row.id };
      return log.transaction(() => {
        const issue = ownIssue(input.issueId, call);
        if (input.relation === "closes" && !pairedPullHead(repo, issue, status)) {
          throw new ToolFailure(
            "forbidden",
            "Only the pull request for the issue's paired branch may close it.",
          );
        }
        const linked = board.linkPull(
          {
            issueId: issue.id,
            repo,
            pr: input.pr,
            url: status.url,
            relation: input.relation,
            state: status.state,
            headSha: status.headSha,
          },
          change,
        );
        updateLinkedIssue(board, issue, status, input.relation, change);
        return linked;
      });
    },

    pr_status: async (input, call) => {
      ownThread(call);
      const row = project(call);
      const repo = projectRepo(row, input.repo);
      const status = await hostCall(() => deps.repo.pullRequestStatus(repo, input.pr));
      assertProjectBase(row, status.baseRef);
      const change = { ...meta(call), projectId: row.id };
      log.transaction(() => {
        for (const link of board.listPullLinks(repo, input.pr)) {
          const issue = board.getIssue(link.issueId);
          if (issue === undefined || issue.projectId !== row.id || issue.threadId !== call.threadId)
            continue;
          if (link.headSha !== status.headSha || link.state !== status.state) {
            board.linkPull({ ...link, state: status.state, headSha: status.headSha }, change);
          }
          if (link.relation !== "closes" || pairedPullHead(repo, issue, status)) {
            updateLinkedIssue(board, issue, status, link.relation, change);
          }
        }
      });
      return maskValue({
        ...status,
        botFindings: [
          ...status.reviews.filter((review) => review.authorIsBot),
          ...status.reviewComments.filter((comment) => comment.authorIsBot),
        ],
      });
    },
  };
}

/** The P1 view of a stored card. */
export function decisionRecord(card: DecisionRow): DecisionRecord {
  const request = DecisionRequestShape.parse(card.request);
  return {
    id: card.id,
    options: request.options,
    ...(request.action === undefined ? {} : { action: request.action }),
    ...(card.chosen === null || card.answerTrust === null
      ? {}
      : { answer: { chosen: card.chosen, trust: card.answerTrust as Trust } }),
    closed: card.status === "withdrawn",
    executed: card.executedAt !== null,
  };
}

/** A live state that matches the action, for the checks that come before the live read. */
function mirrorOf(action: GuardedAction | undefined): LiveState {
  if (action?.type === "pr.merge") return { type: "pr.merge", headSha: action.headSha };
  if (action?.type === "branch.delete") return { type: "branch.delete", sha: action.sha };
  return { type: "message.external" };
}

async function readLive(deps: HandlerDeps, action: GuardedAction): Promise<LiveState> {
  switch (action.type) {
    case "pr.merge":
      return {
        type: "pr.merge",
        headSha: GitSha.parse(await deps.repo.pullRequestHead(action.repo, action.pr)),
      };
    case "branch.delete":
      return { type: "branch.delete", sha: await deps.repo.branchHead(action.repo, action.branch) };
    case "message.external":
      return { type: "message.external" };
  }
}

async function perform(
  deps: HandlerDeps,
  action: GuardedAction,
  actionId: string,
): Promise<Record<string, unknown>> {
  switch (action.type) {
    case "pr.merge": {
      const merged = await deps.repo.mergePullRequest({
        repo: action.repo,
        pr: action.pr,
        headSha: action.headSha,
        method: action.method,
      });
      return { mergeSha: merged.sha };
    }
    case "branch.delete":
      await deps.repo.deleteBranch({ repo: action.repo, branch: action.branch, sha: action.sha });
      return {};
    case "message.external": {
      if (deps.external === undefined) {
        throw new ToolFailure("upstream", "No external message channel is configured.");
      }
      // 02 P6, once more right before the text leaves.
      const secrets = checkSecrets(action.body);
      if (!secrets.ok) throw ToolFailure.fromDenial(secrets.denial);
      await deps.external.send({
        channel: action.channel,
        to: action.to,
        body: action.body,
        actionId,
      });
      return {};
    }
  }
}
