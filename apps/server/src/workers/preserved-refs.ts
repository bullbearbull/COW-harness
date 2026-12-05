import {
  DecisionRequest,
  DecisionRequestShape,
  type GitSha,
  type ThreadId,
} from "@cow-harness/protocol";
import type { Board, DecisionRow, IssueRow } from "../board.js";
import type { EventLog } from "../events/log.js";
import type { IdGenerator } from "../ids.js";
import type { Messages } from "../messages.js";
import { effectKey, projectRepo } from "../repositories/tools.js";
import { notFound, ToolFailure } from "../tools/errors.js";
import type { FinalizationGit, FinalizationWorkspace } from "./finalization-ports.js";

const reasons = ["push_not_confirmed", "model_failed", "repository_mismatch"] as const;
const pattern = /^refs\/cow\/unpushed\/(ses_[\da-z]{26})$/iu;
const sessionIdOf = (ref: string) => pattern.exec(ref)?.[1];

type Ports = { git: FinalizationGit; workspace: FinalizationWorkspace };
type PreservedAction = {
  type: "preserved_ref.discard";
  issueId: string;
  repo: string;
  ref: string;
  sha: GitSha;
};

function actionOf(card: DecisionRow | undefined) {
  const request = DecisionRequestShape.safeParse(card?.request);
  const action = request.success ? request.data.action : undefined;
  return action?.type === "preserved_ref.discard" ? action : undefined;
}

function conflict(message: string) {
  return new ToolFailure("conflict", message);
}

/** Local vault effects are bound to issue, session, expected SHA, and a human-owned card. */
export class PreservedRefs {
  constructor(
    private readonly board: Board,
    private readonly log: EventLog,
    private readonly ids: IdGenerator,
    private readonly messages: Messages,
    private readonly systemActorId: string,
    private readonly ports?: Ports,
  ) {}

  list(issue: IssueRow, personId: string) {
    const owner = this.board.getProject(issue.projectId)?.ownerId === personId;
    const cards =
      issue.threadId === null || !owner ? [] : this.board.listDecisions(issue.threadId).reverse();
    return this.board.listUnpushed(issue.id).map(({ ref, sha }) => {
      const sessionId = sessionIdOf(ref);
      const session = sessionId === undefined ? undefined : this.board.getSession(sessionId);
      const reason =
        sessionId === undefined
          ? "retained_without_publication"
          : (this.log.list({
              projectId: issue.projectId,
              sessionId,
              types: ["session.push_deferred"],
              latest: 1,
            })[0]?.line.payload.reason ?? "retained_without_publication");
      const decision = cards.find((card) => {
        const action = actionOf(card);
        return (
          card.issueId === issue.id &&
          action?.ref === ref &&
          action.sha === sha &&
          (card.status === "open" ||
            (card.status === "answered" && card.chosen === 1 && card.executedAt === null))
        );
      });
      return {
        issueId: issue.id,
        ref,
        sha,
        branch: session?.issueId === issue.id ? session.branch : null,
        reason: reasons.find((value) => value === reason) ?? "retained_without_publication",
        canDiscard: owner && issue.threadId !== null && this.ports?.git.dropExpected !== undefined,
        decision: decision === undefined ? null : { id: decision.id, status: decision.status },
      };
    });
  }

  request(issue: IssueRow, personId: string, ref: string, sha: GitSha) {
    this.#requireOwner(issue, personId);
    const threadId = issue.threadId;
    if (threadId === null) throw conflict("The preserved work's issue has no decision thread.");
    this.#requirePorts();
    return this.log.transaction(() => {
      const row = this.#retained(issue, ref);
      if (row?.sha !== sha) throw conflict("The recorded preserved commit changed.");
      this.#session(issue, ref);
      const open = this.list(issue, personId).find((entry) => entry.ref === ref)?.decision;
      if (open !== null && open !== undefined) return open.id;
      const action: PreservedAction = {
        type: "preserved_ref.discard",
        issueId: issue.id,
        repo: projectRepo(this.#requireOwner(issue, personId)),
        ref,
        sha,
      };
      const request = DecisionRequest.parse({
        question: "Discard this locally preserved work?",
        options: [
          { label: "Keep", consequence: "Leave the local copy untouched." },
          {
            label: "Discard preserved work",
            consequence: `Remove the local copy of commit ${sha}. No remote branch is deleted.`,
            executes: true,
          },
        ],
        recommended: 0,
        action,
      });
      const envelope = this.messages.post({
        projectId: issue.projectId,
        threadId,
        from: { kind: "system", id: this.systemActorId },
        to: { kind: "human", id: personId },
        kind: "decision.request",
        body: request,
        trust: "relay",
      });
      const id = this.ids.next("dec");
      this.board.createDecision({
        id,
        threadId,
        issueId: issue.id,
        request,
        requestEventId: envelope.id,
      });
      return id;
    });
  }

  choose(issue: IssueRow, personId: string, decisionId: string, chosen: 0 | 1) {
    this.#requireOwner(issue, personId);
    const meta = this.#meta(issue, personId);
    return this.log.transaction(() => {
      const { card } = this.#card(issue, decisionId);
      if (
        card.status === "answered" &&
        card.answerTrust === "principal" &&
        card.answeredBy === personId &&
        card.chosen === chosen
      )
        return;
      if (
        card.status !== "open" ||
        this.board.answerDecision(card.id, chosen, personId, "principal") === undefined
      )
        throw conflict("This decision was already answered or withdrawn.");
      this.board.unblockThreadWithoutOpenDecisions(card.threadId);
      // This owner-only local decision does not start an agent/tool execution.
      this.log.append({
        ...meta,
        type: "decision.preserved_ref_answered",
        payload: { issueId: issue.id, decisionId, chosen },
      });
    });
  }

  async execute(issue: IssueRow, personId: string, decisionId: string) {
    this.#requireOwner(issue, personId);
    const { card, action } = this.#card(issue, decisionId);
    const detail = card.execution?.detail;
    if (
      card.status === "withdrawn" &&
      typeof detail === "object" &&
      detail !== null &&
      "reason" in detail &&
      detail.reason === "preserved_ref_already_cleared"
    )
      return { discarded: false as const, alreadyCleared: true as const };
    if (
      card.status !== "answered" ||
      card.answerTrust !== "principal" ||
      card.answeredBy !== personId ||
      card.chosen !== 1
    )
      throw new ToolFailure(
        "forbidden",
        "Approve this exact preserved commit before discarding it.",
      );
    const { projectId } = issue;
    const key = effectKey("preserved-ref-discard", projectId, issue.id, action.ref, action.sha);
    const hash = effectKey("approved-card", decisionId);
    let result: { discarded: true } | { discarded: false; alreadyCleared: true } | undefined;

    await this.board.withClosedRecovery(issue.id, async () => {
      const previous = this.board.getExternal(key);
      if (previous !== undefined && previous.inputHash !== hash)
        throw conflict("Another decision already claimed this exact preserved commit.");
      if (previous?.result?.discarded === true) {
        result = { discarded: true };
        return;
      }
      const recorded = this.#retained(issue, action.ref);
      if (recorded === undefined && previous === undefined) {
        this.log.transaction(() => {
          this.board.closeClearedPreservedDecision(
            card,
            action.ref,
            action.sha,
            this.#meta(issue, personId),
          );
        });
        result = { discarded: false, alreadyCleared: true };
        return;
      }
      if (recorded !== undefined && recorded.sha !== action.sha)
        throw conflict("The recorded preserved commit changed.");
      projectRepo(this.#requireOwner(issue, personId), action.repo);
      const ports = this.#requirePorts();
      const session = this.#session(issue, action.ref);
      if (this.board.listSessions(issue.id).some((row) => row.writes && row.finalizedAt === null))
        throw conflict("Wait for this issue's write sessions to finish first.");
      const live = await ports.git.retained(projectId, action.ref);
      const reconcile = live === null && previous?.result === null;
      if ((!reconcile && live !== action.sha) || (recorded === undefined && !reconcile))
        throw conflict("The preserved Git ref moved or is no longer present.");

      // Reconcile a crash after Git CAS but before the SQL commit. The durable
      // claim was written only after verifying the exact ref; no alternate ref is tried.
      if (live !== null) {
        const state = await ports.workspace.inspect(session.id);
        const finish = this.board.getFinish(session.id);
        const reset = finish?.plan?.resetHead;
        if (
          state !== null &&
          (state.branch !== session.branch ||
            (state.head !== action.sha && (typeof reset !== "string" || state.head !== reset)) ||
            state.dirtyPaths.length !== 0 ||
            (await ports.workspace.running(session.id)) !== 0)
        ) {
          throw conflict("The recorded session workspace is no longer safe to remove.");
        }
        projectRepo(this.#requireOwner(issue, personId), action.repo);
        if ((await ports.git.retained(projectId, action.ref)) !== action.sha)
          throw conflict("The preserved Git ref moved before cleanup.");
        if (state !== null) {
          await ports.workspace.discardPreparation(session.id);
          if ((await ports.workspace.inspect(session.id)) !== null)
            throw conflict("The runner did not verify removal of the recorded session workspace.");
        }
        // Only the Git operation is in this receipt's uncertainty window.
        // A crash during workspace removal retries by inspecting the same session.
        projectRepo(this.#requireOwner(issue, personId), action.repo);
        if ((await ports.git.retained(projectId, action.ref)) !== action.sha)
          throw conflict("The preserved Git ref moved before deletion.");
        this.board.claimExternal(key, hash);
        try {
          await ports.dropExpected(projectId, action.ref, action.sha);
        } catch (error) {
          if (error instanceof ToolFailure && error.error.code === "conflict")
            this.board.releaseExternal(key);
          throw error;
        }
      }
      this.log.transaction(() => {
        const current = this.#retained(issue, action.ref);
        if (current?.sha !== action.sha && !(current === undefined && reconcile))
          throw conflict("The recorded preserved commit changed during cleanup.");
        this.board.clearUnpushed(issue.id, [action.ref]);
        this.board.finishExternal(key, { discarded: true });
        this.board.recordExecution(
          card.id,
          {
            ok: true,
            detail: { issueId: issue.id, ref: action.ref, sha: action.sha, sessionId: session.id },
          },
          this.#meta(issue, personId),
        );
      });
      result = { discarded: true };
    });

    if (result === undefined) throw conflict("Another cleanup or workspace preparation is active.");
    return result;
  }

  #retained(issue: IssueRow, ref: string) {
    return this.board.listUnpushed(issue.id).find((entry) => ref === entry.ref);
  }

  #session(issue: IssueRow, ref: string) {
    const id = sessionIdOf(ref);
    const session = id === undefined ? undefined : this.board.getSession(id);
    if (session?.issueId !== issue.id || !session.writes || session.finalizedAt === null)
      throw conflict("There is no finalized write session that owns this preserved ref.");
    return session;
  }

  #requirePorts() {
    const ports = this.ports;
    if (ports?.git.dropExpected === undefined)
      throw new ToolFailure("upstream", "Preserved work cleanup is not connected.");
    return { ...ports, dropExpected: ports.git.dropExpected.bind(ports.git) };
  }

  #card(issue: IssueRow, decisionId: string) {
    const card = this.board.getDecision(decisionId);
    const action = actionOf(card);
    if (
      card?.issueId !== issue.id ||
      card.threadId !== issue.threadId ||
      action?.issueId !== issue.id
    )
      throw notFound("The preserved work decision card");
    return { card, action };
  }

  #requireOwner(issue: IssueRow, personId: string) {
    const project = this.board.getProject(issue.projectId);
    if (project?.ownerId !== personId)
      throw new ToolFailure("forbidden", "Only the project owner may discard preserved work.");
    return project;
  }

  #meta(issue: IssueRow, personId: string) {
    return {
      projectId: issue.projectId,
      threadId: issue.threadId as ThreadId | null,
      actor: { kind: "human" as const, id: personId },
      trust: "principal" as const,
    };
  }
}
