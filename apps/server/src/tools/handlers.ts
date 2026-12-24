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
  isClosedThread,
  MessageKind,
  RoleId,
  type RoleListResult,
  type ThreadState,
  type Trust,
} from "@cow-harness/protocol";
import {
  BranchDeleteNoEffectError,
  MergeNoEffectError,
} from "../../../../packages/repo-host/src/errors.js";
import {
  type Board,
  type ChangeMeta,
  type DecisionRow,
  type IssuePatch,
  type IssueRow,
  issueView,
  type ProjectRow,
  type SessionRow,
  type ThreadRow,
} from "../board.js";
import type { EventLog } from "../events/log.js";
import type { IdGenerator } from "../ids.js";
import { listDiffComments, requireMergeDecision } from "../merge-line-comments.js";
import {
  MERGE_OUTCOME_UNKNOWN,
  type MergeAction,
  mergeNeedsReconciliation,
  observedMerge,
  RECONCILIATION_REQUIRED,
  replacementReview,
  replacementReviewPending,
} from "../merge-review.js";
import type { Messages } from "../messages.js";
import type { ModelAssignments } from "../models/assignments.js";
import type { ExternalMessenger, RepoHost, WorkerGateway } from "../ports.js";
import { openPublicationPull } from "../repositories/publication.js";
import { beginPullObservation } from "../repositories/pull-observation.js";
import { applyLinkedPullStatus, pairedPullHead } from "../repositories/pull-refresh.js";
import {
  allowedFile,
  assertProjectBase,
  boundaryResult,
  effectClaim,
  effectKey,
  hostCall,
  issuePaths,
  projectRepo,
  safeHostError,
  updateLinkedIssue,
} from "../repositories/tools.js";
import { mergeMethods, projectSettings, roleSpec } from "../settings.js";
import { isRuntimeBudgetHeld, WorkerBudgetHeld } from "../workers/budget-hold.js";
import { assertWorkerCallNotRepeated, callFingerprint } from "../workers/repeated-failures.js";
import {
  cancelUnstartedWorker,
  isReadStopPending,
  type LegacyWriteWorkspaceAbsent,
} from "../workers/unstarted.js";
import { preparePostMentions, runBoardPost } from "./board-post.js";
import { notFound, ToolFailure } from "./errors.js";
import { checkOutbound, recordBoundaryCheck } from "./outbound.js";
import { createProjectHandlers } from "./project.js";
import { maskValue } from "./redact.js";
import type { ToolCall, ToolHandlers } from "./runner.js";
import { requireOwnedIssue, requireOwnedThread } from "./thread-ownership.js";
import {
  assertStoredWorkerModel,
  prepareWorkerCall,
  type WorkerResume,
} from "./worker-dispatch.js";

const UNKNOWN_EFFECT = "The first attempt's result is unknown. Reconcile it before retrying.";

export interface HandlerDeps {
  log: EventLog;
  board: Board;
  messages: Messages;
  assignments: ModelAssignments;
  modelAvailable: (model: string) => boolean;
  ids: IdGenerator;
  /** The engine's own actor; `thread.open` is addressed to it (03 §7). */
  systemActorId: string;
  workers: WorkerGateway;
  resumeWorker?: WorkerResume | undefined;
  dispatchCanSend?: () => boolean;
  dispatchPaused?: boolean;
  dispatchBootId?: string;
  cancelHeld?: ((row: SessionRow) => Promise<boolean>) | undefined;
  workerReady?: ((issueId: string) => Promise<void>) | undefined;
  legacyWriteWorkspaceAbsent?: LegacyWriteWorkspaceAbsent | undefined;
  repo: RepoHost;
  external?: ExternalMessenger | undefined;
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
  function ownThread(call: ToolCall, operation: "wake" | "decision_request" = "wake"): ThreadRow {
    const thread = requireOwnedThread(board, call);
    board.requireOpenThread(thread, meta(call), operation);
    return thread;
  }

  function issueInProject(issueId: string, call: ToolCall): IssueRow {
    const row = board.getIssue(issueId);
    if (row === undefined || row.projectId !== call.projectId) throw notFound(`Issue ${issueId}`);
    return row;
  }

  function ownIssue(issueId: string, call: ToolCall): IssueRow {
    return requireOwnedIssue(board, issueId, call);
  }

  function ownSession(sessionId: string, call: ToolCall) {
    ownThread(call);
    const session = board.getSession(sessionId);
    if (session === undefined) throw notFound("The Worker session");
    ownIssue(session.issueId, call);
    return session;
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

  function closeReplacedMerge(
    call: ToolCall,
    thread: ThreadRow,
    card: DecisionRow,
    action: MergeAction,
    head: string,
    message: string,
    text: string,
    closeReason = "The pull request head changed.",
  ): void {
    const actor: ActorRef = { kind: "system", id: deps.systemActorId };
    // The pending marker remains until the audit and both notices commit.
    log.transaction(() => {
      const current = ownDecision(card.id, call);
      if (
        current.status !== "answered" ||
        current.executedAt !== null ||
        !replacementReviewPending(current.execution) ||
        mergeNeedsReconciliation(
          current.execution,
          board.getExternal(effectKey("decision", card.id))?.result === null,
        )
      )
        return;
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
            currentHeadSha: head,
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
        body: { decisionId: card.id, reason: closeReason },
        replyTo: card.requestEventId,
        trust: "relay",
        causedBy: call.callEventId,
      });
      // No fresh card or approval is created here. The existing message router wakes the Orchestrator.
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
      settleThreadStatus(thread.id);
    });
  }

  async function finishReplacementReview(
    call: ToolCall,
    thread: ThreadRow,
    card: DecisionRow,
    action: MergeAction,
  ): Promise<never> {
    const head = GitSha.safeParse(
      await deps.repo.pullRequestHead(action.repo, action.pr).catch(() => undefined),
    );
    if (!head.success)
      throw new ToolFailure(
        "conflict",
        "The replacement pull request head could not be confirmed.",
      );
    const message = "The pull request head changed. A new merge approval is required.";
    if (head.data === action.headSha) {
      const returned =
        "The pull request head changed and returned to the approved revision. A new merge approval is required.";
      closeReplacedMerge(
        call,
        thread,
        card,
        action,
        head.data,
        returned,
        `Merge decision ${card.id} was closed. ${returned} Current observed head: ${head.data}.`,
        returned,
      );
      throw new ToolFailure("conflict", returned);
    }
    const review = await replacementReview(deps.repo, action, card.id, head.data);
    closeReplacedMerge(call, thread, card, action, review.headSha, message, review.text);
    throw new ToolFailure("conflict", message);
  }

  async function reconcileMerge(
    call: ToolCall,
    decisionId: string,
    action: MergeAction,
    key: string,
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
      const prior = board.getExternal(key);
      if (
        current.status !== "answered" ||
        current.executedAt !== null ||
        (prior !== undefined && prior.result !== null) ||
        !mergeNeedsReconciliation(current.execution, prior?.result === null)
      ) {
        throw new ToolFailure("conflict", "The decision changed during merge reconciliation.");
      }
      if (prior === undefined) effectClaim(board, key, action);
      board.recordExecution(
        decisionId,
        { ok: true, detail: { type: action.type, ...detail } },
        changeMeta,
      );
      board.finishExternal(key, detail);
      return { decisionId, executed: true, type: action.type, ...detail };
    });
  }

  return {
    ...createProjectHandlers(board, messages, log, deps.systemActorId),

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
      board.requireOpenThread(thread, meta(call), "message");
      const trigger = log.get(call.triggerEventId)?.line;
      if (
        trigger?.project === call.projectId &&
        trigger.trust === "principal" &&
        trigger.actor.kind === "human" &&
        MESSAGE_TYPES.includes(trigger.type) &&
        !input.citeMessageIds?.length
      ) {
        throw new ToolFailure(
          "invalid_input",
          "A note sent on a person's turn must cite a person's original message from this project.",
        );
      }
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

    thread_status: (input, call) => {
      const thread = threadInProject(input.threadId, call);
      return {
        threadId: thread.id,
        ...board.changeThreadLifecycle(thread.id, input.action, meta(call)),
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

    checklist_update: (input, call) => {
      const thread = ownThread(call);
      return log.transaction(() => {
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
      });
    },

    report: (input, call) => {
      const thread = ownThread(call);
      return log.transaction(() => {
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
      });
    },

    issue_save: async (input, call) => {
      const thread = requireOwnedThread(board, call);
      const row = project(call);
      const validateReferences = () => {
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
      };

      if (input.id === undefined) {
        const changeMeta = meta(call);
        const { idempotencyKey, ...payload } = input;
        return runBoardPost(
          deps,
          {
            actorId: call.agent.id,
            scope: `tool.issue.create:${row.id}:${thread.id}`,
            key: idempotencyKey,
            input: payload,
            writeGate: {
              permitted: () => {
                if (isClosedThread(thread.status)) return false;
                validateReferences();
                return true;
              },
              reject: () => {
                board.recordClosedThreadRejection(thread, changeMeta, "wake");
                throw new ToolFailure("conflict", "Reopen this thread before sending new work.");
              },
            },
            replayLegacy: (data) => {
              const created = typeof data.id === "string" ? board.getIssue(data.id) : undefined;
              return created?.projectId === row.id && created.threadId === thread.id;
            },
          },
          () => {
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
              changeMeta,
            );
            const mentions = preparePostMentions(
              deps,
              row,
              created,
              created.description,
              null,
              changeMeta,
            );
            return {
              postId: mentions.postId,
              provisional: {
                ...issueView(board.getIssue(created.id) ?? created, row.key),
                ...(mentions.provisional.length === 0
                  ? {}
                  : { mentionDispatches: mentions.provisional }),
              },
            };
          },
        );
      }

      board.requireOpenThread(thread, meta(call), "wake");
      validateReferences();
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
    },

    comment_save: async (input, call) => {
      ownThread(call);
      const issue = ownIssue(input.issueId, call);
      const row = project(call);
      const changeMeta = meta(call);
      const { idempotencyKey, ...payload } = input;
      return runBoardPost(
        deps,
        {
          actorId: call.agent.id,
          scope: `tool.comment.create:${issue.id}`,
          key: idempotencyKey,
          input: payload,
        },
        () => {
          if (
            input.parentId !== undefined &&
            board.getComment(input.parentId)?.issueId !== issue.id
          ) {
            throw notFound(`Comment ${input.parentId}`);
          }
          const comment = board.addComment(
            { issueId: issue.id, body: input.body, parentId: input.parentId },
            changeMeta,
          );
          const mentions = preparePostMentions(
            deps,
            row,
            issue,
            comment.body,
            comment.id,
            changeMeta,
          );
          return {
            postId: mentions.postId,
            provisional: {
              commentId: comment.id,
              ...(mentions.provisional.length === 0
                ? {}
                : { mentionDispatches: mentions.provisional }),
            },
          };
        },
      );
    },

    decision_request: (input, call) => {
      const thread = ownThread(call, "decision_request");
      return log.transaction(() => {
        const { idempotencyKey: _key, ...request } = input;
        // 02 P6: an external message leaves the project, so its text is checked
        // before the person is asked to approve it.
        if (request.action?.type === "message.external") {
          const secrets = checkSecrets(request.action.body);
          if (!secrets.ok) throw ToolFailure.fromDenial(secrets.denial);
        }
        // 03 §4: a merge uses a method the project allows.
        if (request.action?.type === "preserved_ref.discard")
          throw new ToolFailure(
            "forbidden",
            "Only the project owner can request preserved work discard.",
          );
        if (request.action !== undefined) {
          if (request.action.type !== "message.external")
            projectRepo(project(call), request.action.repo);
          const method = checkMergeMethod(
            request.action,
            mergeMethods(projectSettings(project(call))),
          );
          if (!method.ok) throw ToolFailure.fromDenial(method);
        }
        const action = request.action;
        if (action?.type === "pr.merge") {
          const links = board.listPullLinks(action.repo, action.pr).flatMap((link) => {
            const issue = board.getIssue(link.issueId);
            if (issue?.projectId !== call.projectId) return [];
            // An earlier repository association is eligible only while its board link matches.
            const liveLink = board.findIssueLink(link.issueId, link.url);
            return liveLink?.kind === "pull_request" && liveLink.relation === link.relation
              ? [{ link, issue }]
              : [];
          });
          const closes = links.filter(({ link }) => link.relation === "closes");
          const ownerLinks = closes.length > 0 ? closes : links;
          if (
            ownerLinks.length === 0 ||
            ownerLinks.some(({ issue }) => issue.threadId !== thread.id)
          ) {
            const remedy =
              closes.length === 0 &&
              links.some(
                ({ link, issue }) =>
                  link.relation === "contributes" && issue.threadId !== thread.id,
              )
                ? " The owning thread can add a closes link after branch provenance checks, or a person can remove the conflicting link and retry."
                : "";
            throw new ToolFailure(
              "forbidden",
              "The pull request must be linked to an issue in this thread and all ownership links in this project must belong to this thread." +
                remedy,
            );
          }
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
      });
    },

    decision_close: (input, call) => {
      const thread = ownThread(call);
      return log.transaction(() => {
        const card = ownDecision(input.decisionId, call);
        const action = decisionRecord(card).action;
        if (action?.type === "preserved_ref.discard")
          throw new ToolFailure("forbidden", "Preserved work is managed by the project owner.");
        if (card.status !== "open" && card.status !== "answered") {
          throw new ToolFailure("conflict", `The decision card is already ${card.status}.`);
        }
        if (
          card.status === "answered" &&
          (card.executedAt !== null ||
            card.execution?.outcome === "result_unknown" ||
            (action?.type === "pr.merge" &&
              (mergeNeedsReconciliation(card.execution, false) ||
                replacementReviewPending(card.execution))) ||
            board.getExternal(effectKey("decision", card.id)) !== undefined)
        ) {
          throw new ToolFailure(
            "conflict",
            "This decision already has an execution or an unresolved outside effect.",
          );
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
      });
    },

    decision_diff_comments: (input, call) => {
      const thread = requireOwnedThread(board, call);
      const card = ownDecision(input.decisionId, call);
      requireMergeDecision(card);
      return listDiffComments(log, thread, card.id, input.before);
    },

    decision_execute: async (input, call) => {
      const thread = ownThread(call);
      const card = ownDecision(input.decisionId, call);
      const record = decisionRecord(card);
      if (record.action?.type === "preserved_ref.discard")
        throw new ToolFailure("forbidden", "Preserved work is managed by the project owner.");
      const allowed = mergeMethods(projectSettings(project(call)));
      // First the checks that need no live state, so that an unanswered card
      // never reaches the repository host (02 P1).
      const precheck = checkDecisionExecute(record, mirrorOf(record.action), allowed);
      if (!precheck.ok) throw ToolFailure.fromDenial(precheck);
      const action = precheck.value;
      const changeMeta = { ...meta(call), projectId: call.projectId };
      const repository =
        action.type === "message.external" || action.type === "preserved_ref.discard"
          ? undefined
          : { projectId: call.projectId, repo: projectRepo(project(call), action.repo) };
      if (action.type === "message.external") {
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
      const reconcileIfNeeded = (current: DecisionRow) => {
        if (action.type !== "pr.merge") return undefined;
        const prior = board.getExternal(key);
        return mergeNeedsReconciliation(current.execution, prior?.result === null)
          ? reconcileMerge(call, card.id, action, key, changeMeta)
          : undefined;
      };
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
      const priorReconciliation = reconcileIfNeeded(card);
      if (priorReconciliation !== undefined) return priorReconciliation;
      requireUnclaimed();
      if (action.type === "pr.merge" && replacementReviewPending(card.execution))
        return finishReplacementReview(call, thread, card, action);
      const live = await hostCall(() => readLive(deps, action));
      const fresh = ownDecision(card.id, call);
      if (fresh.status === "withdrawn") {
        throw new ToolFailure(
          "forbidden",
          "The decision card was withdrawn during its live check.",
        );
      }
      const freshReconciliation = reconcileIfNeeded(fresh);
      if (freshReconciliation !== undefined) return freshReconciliation;
      requireUnclaimed();
      if (action.type === "pr.merge" && replacementReviewPending(fresh.execution))
        return finishReplacementReview(call, thread, fresh, action);
      const check = checkDecisionExecute(decisionRecord(fresh), live, allowed);
      if (!check.ok) {
        if (
          action.type === "pr.merge" &&
          live.type === "pr.merge" &&
          live.headSha !== action.headSha
        ) {
          // Persist that the approval became stale before awaiting review reads.
          // If notice delivery fails, retry can finish the notice but cannot merge.
          board.recordExecution(
            card.id,
            {
              ok: false,
              outcome: "no_effect",
              detail: {
                code: "conflict",
                reason: "replacement_review_pending",
                message: check.message,
                pinnedHeadSha: action.headSha,
                currentHeadSha: live.headSha,
              },
            },
            changeMeta,
          );
          const review = await replacementReview(deps.repo, action, card.id, live.headSha);
          closeReplacedMerge(
            call,
            thread,
            card,
            action,
            review.headSha,
            check.message,
            review.text,
          );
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
      if (effectClaim(board, key, action, repository) !== null) {
        throw new ToolFailure("conflict", "The decision's outside effect was already performed.");
      }
      // Check within the settlement transaction: reconciliation can finish
      // while the original adapter call is still waiting for its response.
      const completedResult = () => {
        if (ownDecision(card.id, call).executedAt === null) return undefined;
        return {
          ...board.getExternal(key)?.result,
          decisionId: card.id,
          executed: true,
          type: action.type,
        };
      };
      const dispatch = async () => {
        let detail: Record<string, unknown>;
        try {
          detail = await perform(deps, action, card.id);
        } catch (error) {
          const failure = safeHostError(error).error;
          const recordFailure = (
            execution: Parameters<typeof board.recordExecution>[1],
            releaseClaim = false,
          ) =>
            log.transaction(() => {
              const completed = completedResult();
              if (completed !== undefined) return completed;
              board.recordExecution(card.id, execution, changeMeta);
              if (releaseClaim) board.releaseExternal(key);
              return undefined;
            });
          if (
            (action.type === "pr.merge" && error instanceof MergeNoEffectError) ||
            (action.type === "branch.delete" && error instanceof BranchDeleteNoEffectError)
          ) {
            const replaceReview =
              action.type === "pr.merge" &&
              error instanceof MergeNoEffectError &&
              error.reason === "head_changed";
            // Write the recovery marker in the same transaction that releases
            // the effect claim, before any replacement head or diff reads.
            const preserved = recordFailure(
              {
                ok: false,
                outcome: "no_effect",
                detail: {
                  ...failure,
                  ...(replaceReview ? { reason: "replacement_review_pending" } : {}),
                },
              },
              true,
            );
            if (preserved !== undefined) return preserved;
            if (replaceReview) return finishReplacementReview(call, thread, card, action);
            throw new ToolFailure(failure.code, failure.message, failure.retryable);
          }
          const merge = action.type === "pr.merge";
          const message = merge ? RECONCILIATION_REQUIRED : UNKNOWN_EFFECT;
          const preserved = recordFailure({
            ok: false,
            outcome: "result_unknown",
            detail: {
              code: failure.code,
              message,
              adapterMessage: failure.message,
              ...(merge ? { reason: MERGE_OUTCOME_UNKNOWN } : {}),
            },
          });
          if (preserved !== undefined) return preserved;
          throw new ToolFailure(failure.code, message);
        }
        return log.transaction(() => {
          const completed = completedResult();
          if (completed !== undefined) return completed;
          board.recordExecution(
            card.id,
            { ok: true, detail: { type: action.type, ...detail } },
            changeMeta,
          );
          board.finishExternal(key, detail);
          return { decisionId: card.id, executed: true, type: action.type, ...detail };
        });
      };
      return action.type === "pr.merge" ? board.withMergeDispatch(card.id, dispatch) : dispatch();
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
          : !deps.modelAvailable(assignment.model)
            ? "The selected Worker model is unavailable."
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
      return prepareWorkerCall(
        deps,
        project(call),
        ownIssue(input.issueId, call),
        input,
        meta(call),
        "worker_call",
      ).run();
    },

    worker_prompt: async (input, call) => {
      if (deps.dispatchPaused)
        throw new ToolFailure("forbidden", "Worker dispatch is paused for operator recovery.");
      const initial = ownSession(input.sessionId, call);
      await deps.workerReady?.(initial.issueId);
      const session = ownSession(input.sessionId, call);
      if (isReadStopPending(log, call.projectId, session.id)) {
        throw new ToolFailure(
          "conflict",
          "The interrupted read Worker is waiting for runner cleanup.",
        );
      }
      if (input.text.trim() === "")
        throw new ToolFailure("invalid_input", "A Worker prompt must not be blank.");
      if (!OPEN_SESSION_STATES.some((state) => state === session.state)) {
        throw new ToolFailure("conflict", "The Worker session is closed.");
      }
      assertStoredWorkerModel(session, deps.modelAvailable);
      const fingerprint = callFingerprint(
        log,
        call.projectId,
        session.issueId,
        session.roleId,
        session.model,
        session.effort,
        input.text,
      );
      assertWorkerCallNotRepeated(log, call.projectId, session.issueId, fingerprint);
      await deps.workers.prompt(
        session.id,
        input.text,
        fingerprint === undefined ? undefined : { fingerprint },
      );
      return { sessionId: session.id };
    },

    worker_cancel: async (input, call) => {
      let session = ownSession(input.sessionId, call);
      if (isRuntimeBudgetHeld(log, call.projectId, session.id, session.issueId))
        throw new WorkerBudgetHeld("budget_stop_requested");
      await deps.workerReady?.(session.issueId);
      session = ownSession(input.sessionId, call);
      if (isRuntimeBudgetHeld(log, call.projectId, session.id, session.issueId))
        throw new WorkerBudgetHeld("budget_stop_requested");
      if (isReadStopPending(log, call.projectId, session.id)) {
        if (await deps.cancelHeld?.(session)) return { sessionId: session.id, state: "canceled" };
        throw new ToolFailure(
          "conflict",
          "The interrupted read Worker is waiting for runner cleanup.",
        );
      }
      if (session.state === "canceled") return { sessionId: session.id, state: session.state };
      if (deps.workers.cancel !== undefined) {
        await deps.workers.cancel(session.id, input.reason);
      } else if (
        !(await cancelUnstartedWorker(
          board,
          log,
          session,
          {
            ...meta(call),
            projectId: call.projectId,
          },
          deps.legacyWriteWorkspaceAbsent,
          true,
        ))
      ) {
        if (!(await deps.cancelHeld?.(session)))
          throw new ToolFailure(
            "upstream",
            "The Worker runner could not verify this session can be canceled.",
          );
      }
      return { sessionId: session.id, state: board.getSession(session.id)?.state ?? session.state };
    },

    checks_run: async (input, call) => {
      ownThread(call);
      const row = project(call);
      const repo = projectRepo(row, input.repo);
      if (deps.workers.checks === undefined) {
        throw new ToolFailure("upstream", "The Worker runner does not support on-demand checks.");
      }
      const config = projectSettings(row);
      if (config.checkProfile !== input.profile) {
        throw new ToolFailure("forbidden", "The check profile is not configured for this project.");
      }
      const issue = board.issueOfBranch(input.ref);
      if (
        input.ref !== (config.baseBranch ?? "main") &&
        (issue === undefined || issue.projectId !== row.id || issue.threadId !== call.threadId)
      ) {
        throw new ToolFailure(
          "forbidden",
          "The ref is not the project base or a branch owned by this thread.",
        );
      }
      const checked = await deps.workers.checks({ repo, ref: input.ref, profile: input.profile });
      return {
        checks: checked.checks.map(({ exitCode, outputTail }) => ({
          exitCode,
          outputTail: maskValue(outputTail).slice(-4000),
        })),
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
      const branchBoundary = boundaryResult(board, row, input.branch, "branch_name");
      const audit = (ok: boolean) =>
        recordBoundaryCheck(
          log,
          row,
          "branch_name",
          { ok, nameCoverage: branchBoundary.nameCoverage },
          meta(call),
        );
      const compared = await hostCall(() =>
        deps.repo.compareBranches(repo, input.base, input.branch),
      ).catch((error: unknown) => {
        try {
          audit(false);
        } catch {
          console.warn(
            "Could not record the boundary audit after repository branch verification failed.",
          );
        }
        throw error;
      });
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
        branchBoundary,
        ...compared.commits.map(({ message }) =>
          boundaryResult(board, row, message, "commit_message"),
        ),
      ];
      const boundary = {
        ok: !compared.commitsTruncated && checked.every((result) => result.ok),
        checks: checked.map((entry) => ({
          ok: entry.ok,
          nameCheck: entry.nameCheck,
          nameCoverage: entry.nameCoverage,
          findings: entry.ok
            ? []
            : entry.findings.map(({ category, line }) => ({ category, line })),
        })),
      };
      audit(boundary.ok);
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
      checkOutbound(board, log, row, input.title, "pr_title", meta(call));
      checkOutbound(board, log, row, input.body, "pr_body", meta(call));
      const issue = board.issueOfBranch(input.head);
      if (
        issue?.branch !== input.head ||
        issue.projectId !== row.id ||
        issue.threadId !== call.threadId
      ) {
        throw new ToolFailure("forbidden", "The branch is not paired to an issue in this thread.");
      }
      const opened = await openPublicationPull({
        board,
        log,
        host: deps.repo,
        call,
        input: { ...input, repo },
        projectId: row.id,
        issueId: issue.id,
        legacyRepo: input.repo,
      });
      return opened.draft === true
        ? { ...opened, note: "Opened as a draft. Verified-head promotion is not available." }
        : opened.legacyNonDraft
          ? { ...opened, note: "Non-draft PR (pre-upgrade request)." }
          : opened;
    },

    pr_link_issue: async (input, call) => {
      ownThread(call);
      const row = project(call);
      const repo = projectRepo(row, input.repo);
      const baseBranch = projectSettings(row).baseBranch;
      const startingIssue = ownIssue(input.issueId, call);
      const firstBasis = board.issueStatusRevision(startingIssue);
      const startingLink = board.pullLink(startingIssue.id, repo, input.pr);
      const startedAfter = board.linkChangeCursor(row.id);
      const observation = beginPullObservation(board, row.id, repo, input.pr);
      try {
        const status = await hostCall(() => deps.repo.pullRequestStatus(repo, input.pr));
        assertProjectBase(row, status.baseRef);
        const change = { ...meta(call), projectId: row.id };
        const result = log.transaction(() => {
          const current = projectSettings(project(call));
          if (current.repo !== repo || current.baseBranch !== baseBranch) {
            throw new ToolFailure(
              "conflict",
              "The project repository or base branch changed during the read. Try again.",
              true,
            );
          }
          const issue = ownIssue(input.issueId, call);
          const previous = board.pullLink(issue.id, repo, input.pr);
          const refreshed = observation.refreshed.has(issue.id);
          const relationEdited = previous?.relation !== input.relation;
          if (
            observation.refreshChanged.has(issue.id) ||
            (refreshed &&
              (observation.relationEdited.has(issue.id) ||
                previous === undefined ||
                previous.url !== status.url ||
                startingLink === undefined ||
                previous.relation !== startingLink.relation ||
                previous.state !== startingLink.state ||
                previous.headSha !== startingLink.headSha)) ||
            board.pullLinkQualificationChangedAfter(issue, status.url, startedAfter) ||
            (startingLink !== undefined &&
              startingLink.url !== status.url &&
              board.pullLinkQualificationChangedAfter(issue, startingLink.url, startedAfter))
          ) {
            throw new ToolFailure("conflict", "The pull request link changed during the read.");
          }
          if (
            refreshed &&
            relationEdited &&
            previous !== undefined &&
            (status.state !== previous.state || status.headSha !== previous.headSha) &&
            (status.state === "open" ||
              previous.state === "open" ||
              (input.relation === "closes" &&
                (status.state === "merged" || previous.state === "merged")))
          ) {
            throw new ToolFailure(
              "conflict",
              "The pull request observation differs from the refreshed state or head. Try again.",
              true,
            );
          }
          if (input.relation === "closes" && !pairedPullHead(deps.repo, repo, issue, status)) {
            throw new ToolFailure(
              "forbidden",
              "Only the pull request for the issue's paired branch may close it.",
            );
          }
          // A check-only refresh is newer evidence; apply the relation, not an older
          // response's state or head.
          const linked = board.linkPull(
            {
              issueId: issue.id,
              repo,
              pr: input.pr,
              url: status.url,
              relation: input.relation,
              state: refreshed && previous !== undefined ? previous.state : status.state,
              headSha: refreshed && previous !== undefined ? previous.headSha : status.headSha,
            },
            change,
          );
          if (linked.relation === "closes") {
            updateLinkedIssue(
              board,
              issue,
              linked,
              previous,
              firstBasis,
              change,
              startingLink === undefined,
            );
          } else if (previous === undefined && firstBasis !== undefined) {
            // A tracking link is not a status change. Keep its initial revision
            // for later, independently observed PR status transitions.
            board.setPullStatusBasis(issue.id, linked.repo, linked.pr, firstBasis);
          }
          return { linked, relationEdited };
        });
        observation.applied(startingIssue.id, result.relationEdited ? "relationEdit" : undefined);
        return result.linked;
      } finally {
        observation.finish();
      }
    },

    pr_status: async (input, call) => {
      ownThread(call);
      const row = project(call);
      const repo = projectRepo(row, input.repo);
      const startedAfter = board.linkChangeCursor(row.id);
      const observation = beginPullObservation(board, row.id, repo, input.pr);
      try {
        const status = await hostCall(() => deps.repo.pullRequestStatus(repo, input.pr));
        assertProjectBase(row, status.baseRef);
        const change = { ...meta(call), projectId: row.id };
        const applied: string[] = [];
        log.transaction(() => {
          for (const link of board.listPullLinks(repo, input.pr)) {
            const issue = board.getIssue(link.issueId);
            if (
              issue === undefined ||
              issue.projectId !== row.id ||
              issue.threadId !== call.threadId
            )
              continue;
            if (
              observation.superseded.has(issue.id) ||
              board.linkRemovedAfter(issue, link.url, startedAfter)
            )
              continue;
            if (applyLinkedPullStatus(board, deps.repo, issue, link, status, change))
              applied.push(issue.id);
          }
        });
        for (const issueId of applied) observation.applied(issueId);
        return maskValue({
          ...status,
          botFindings: [
            ...status.reviews.filter((review) => review.authorIsBot),
            ...status.reviewComments.filter((comment) => comment.authorIsBot),
          ],
        });
      } finally {
        observation.finish();
      }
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
    case "preserved_ref.discard":
      throw new ToolFailure("forbidden", "Preserved work is managed by the project owner.");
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
    case "preserved_ref.discard":
      throw new ToolFailure("forbidden", "Preserved work is managed by the project owner.");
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
