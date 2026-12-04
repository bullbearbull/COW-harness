import {
  checkDecisionExecute,
  checkMergeMethod,
  checkSecrets,
  type DecisionRecord,
  type LiveState,
  OPEN_SESSION_STATES,
} from "@cow-harness/policy";
import {
  type ActorRef,
  DecisionRequestShape,
  GitSha,
  type GuardedAction,
  MessageKind,
  RoleId,
  type RoleListResult,
  type ThreadState,
  ToolError,
  type Trust,
} from "@cow-harness/protocol";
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
import {
  MERGE_OUTCOME_UNKNOWN,
  type MergeAction,
  mergeNeedsReconciliation,
  observedMerge,
  RECONCILIATION_REQUIRED,
  replacementReview,
} from "../merge-review.js";
import type { Messages } from "../messages.js";
import type { ModelAssignments } from "../models/assignments.js";
import type { ExternalMessenger, RepoHost, WorkerGateway } from "../ports.js";
import { mergeMethods, projectSettings, roleSpec } from "../settings.js";
import { notFound, ToolFailure } from "./errors.js";
import { checkOutbound } from "./outbound.js";
import { createProjectHandlers } from "./project.js";
import { type ToolCall, type ToolHandlers, toToolError } from "./runner.js";
import { prepareWorkerCall } from "./worker-dispatch.js";

export interface HandlerDeps {
  log: EventLog;
  board: Board;
  messages: Messages;
  assignments: ModelAssignments;
  ids: IdGenerator;
  /** The engine's own actor; `thread.open` is addressed to it (03 §7). */
  systemActorId: string;
  workers: WorkerGateway;
  repo: RepoHost;
  external?: ExternalMessenger | undefined;
}

// A structural port discriminant keeps the server independent of adapter runtime
// modules. Only adapters that can prove no effect attach this trusted marker.
function confirmedMergeRefusal(error: unknown): "head_changed" | "merge_refused" | undefined {
  if (
    !(error instanceof Error) ||
    !("outcome" in error) ||
    error.outcome !== "no_effect" ||
    !("reason" in error)
  )
    return undefined;
  return error.reason === "head_changed" || error.reason === "merge_refused"
    ? error.reason
    : undefined;
}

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
    return threadInProject(call.threadId, call);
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
  ): Promise<void> {
    const actor: ActorRef = { kind: "system", id: deps.systemActorId };
    const closed = log.transaction(() => {
      const current = ownDecision(card.id, call);
      if (
        current.status === "withdrawn" ||
        current.executedAt !== null ||
        mergeNeedsReconciliation(current.execution)
      )
        return false;
      board.withdrawDecision(card.id);
      board.recordExecution(
        card.id,
        {
          ok: false,
          outcome: "no_effect",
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

  async function reconcileMerge(
    call: ToolCall,
    decisionId: string,
    action: MergeAction,
    changeMeta: ChangeMeta & { projectId: string },
  ) {
    const result = await observedMerge(deps.repo, action);
    if (result.kind !== "same_revision") {
      const message =
        result.kind === "different_revision"
          ? "The pull request merged a different revision. The approved action requires human confirmation."
          : result.kind === "unverified_revision"
            ? "The pull request was merged, but the merged revision could not be verified. Human confirmation is required."
            : RECONCILIATION_REQUIRED;
      throw new ToolFailure("conflict", message);
    }
    const detail = {
      mergeSha: result.mergeSha,
      reconciled: true,
      mergedHeadSha: result.mergedHeadSha,
    };
    return log.transaction(() => {
      const current = ownDecision(decisionId, call);
      if (
        current.status !== "answered" ||
        current.executedAt !== null ||
        !mergeNeedsReconciliation(current.execution)
      ) {
        throw new ToolFailure("conflict", "The decision changed during merge reconciliation.");
      }
      board.recordExecution(
        decisionId,
        { ok: true, detail: { type: action.type, ...detail } },
        changeMeta,
      );
      return { decisionId, executed: true, type: action.type, ...detail };
    });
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

      if (action.type === "pr.merge" && mergeNeedsReconciliation(card.execution)) {
        return reconcileMerge(call, card.id, action, changeMeta);
      }
      const live = await readLive(deps, action);
      const current = ownDecision(card.id, call);
      if (action.type === "pr.merge" && mergeNeedsReconciliation(current.execution)) {
        return reconcileMerge(call, card.id, action, changeMeta);
      }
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

      let detail: Record<string, unknown>;
      try {
        detail = await perform(deps, action);
      } catch (error) {
        const reported = ToolError.safeParse(
          error instanceof Error && "error" in error ? error.error : undefined,
        );
        const failure = reported.data ?? toToolError(error);
        const refusal =
          action.type === "pr.merge" && reported.success ? confirmedMergeRefusal(error) : undefined;
        const uncertainMerge = action.type === "pr.merge" && refusal === undefined;
        board.recordExecution(
          card.id,
          {
            ok: false,
            ...(refusal !== undefined ? { outcome: "no_effect" } : {}),
            ...(uncertainMerge ? { outcome: "result_unknown" } : {}),
            detail: {
              code: failure.code,
              message: failure.message,
              ...(uncertainMerge ? { reason: MERGE_OUTCOME_UNKNOWN } : {}),
            },
          },
          changeMeta,
        );
        if (action.type === "pr.merge" && refusal === "head_changed") {
          const head = GitSha.safeParse(
            await deps.repo.pullRequestHead(action.repo, action.pr).catch(() => undefined),
          );
          if (head.success && head.data !== action.headSha) {
            await pendReplacementMerge(call, thread, card, action, head.data, failure.message);
          }
        }
        if (uncertainMerge) throw new ToolFailure(failure.code, RECONCILIATION_REQUIRED);
        throw new ToolFailure(failure.code, failure.message, failure.retryable);
      }
      board.recordExecution(
        card.id,
        { ok: true, detail: { type: action.type, ...detail } },
        changeMeta,
      );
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
      return prepareWorkerCall(
        deps,
        project(call),
        ownIssue(input.issueId, call),
        input,
        meta(call),
        "worker_call",
      )();
    },

    pr_open: async (input, call) => {
      ownThread(call);
      const row = project(call);
      const changeMeta = meta(call);
      checkOutbound(board, log, row, input.title, "pr_title", changeMeta);
      checkOutbound(board, log, row, input.body, "pr_body", changeMeta);
      const opened = await deps.repo.openPullRequest({
        repo: input.repo,
        head: input.head,
        base: input.base,
        title: input.title,
        body: input.body,
      });
      return { number: opened.number, url: opened.url, headSha: opened.headSha };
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

async function perform(deps: HandlerDeps, action: GuardedAction): Promise<Record<string, unknown>> {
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
      await deps.external.send({ channel: action.channel, to: action.to, body: action.body });
      return {};
    }
  }
}
