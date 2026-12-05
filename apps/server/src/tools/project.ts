import { checkBoundary, checkSecrets, OPEN_SESSION_STATES } from "@cow-harness/policy";
import {
  isClosedThread,
  MemoryReadInput,
  MemoryWriteInput,
  RequestThreadInput,
} from "@cow-harness/protocol";
import type { TeamRow } from "../board/data.js";
import type { Board, ChangeMeta, IssueRow, ProjectRow } from "../board.js";
import { decisionMemoryNotice, isDecisionMemorySubject } from "../decision-memory.js";
import type { EventLog } from "../events/log.js";
import type { Messages } from "../messages.js";
import { boundaryConfig } from "../settings.js";
import { notFound, ToolFailure } from "./errors.js";
import { maskValue } from "./redact.js";
import type { ToolCall, ToolHandlers } from "./runner.js";

const ISSUE_PAGE = 20;
const RECENT_COMMENTS = 20;

function requireProject(board: Board, projectId: string): ProjectRow {
  const project = board.getProject(projectId);
  if (project === undefined) throw notFound("The project");
  return project;
}

function requireTeam(teams: readonly TeamRow[], reference: string): TeamRow {
  const team = teams.find((row) => row.id === reference || row.key === reference);
  if (team === undefined) throw notFound("The team");
  return team;
}

function getIssue(board: Board, project: ProjectRow, reference: string): IssueRow {
  const keyPrefix = `${project.key}-`;
  const issue = reference.startsWith(keyPrefix)
    ? board.getIssueByNumber(project.id, Number(reference.slice(keyPrefix.length)))
    : board.getIssue(reference);
  if (issue === undefined || issue.projectId !== project.id) throw notFound("The issue");
  return issue;
}

const RESULT_ACTIVITY_LIMIT = 128;
const SUMMARY_MAX_BYTES = 2048;
const QUESTION_MAX_BYTES = 1024;
const QUESTION_LIMIT = 5;

function resultExcerpt(value: string, maxBytes: number): string {
  const masked = maskValue(value).trim();
  let size = 0;
  let end = 0;
  for (const character of masked) {
    size += Buffer.byteLength(character);
    if (size > maxBytes) break;
    end += character.length;
  }
  return masked.slice(0, end);
}

/**
 * Result visibility follows the durable session origin, never a decision link
 * or the issue's current owning thread. Missing and denied results look alike.
 */
function readWorkerResult(
  board: Board,
  log: EventLog,
  systemActorId: string,
  project: ProjectRow,
  call: ToolCall,
  issueReference: string,
  sessionId: string,
) {
  const absent = () => notFound("The session result");
  if (call.layer !== "orchestrator" || call.agent.kind !== "orchestrator" || call.threadId === null)
    throw absent();
  const thread = board.getThread(call.threadId);
  if (
    thread?.projectId !== project.id ||
    thread.orchestratorId !== call.agent.id ||
    isClosedThread(thread.status) ||
    thread.status === "failed" ||
    thread.status === "stopped"
  )
    throw absent();

  const reference = `${project.key}-`;
  const issue = issueReference.startsWith(reference)
    ? board.getIssueByNumber(project.id, Number(issueReference.slice(reference.length)))
    : board.getIssue(issueReference);
  const session = board.getSession(sessionId);
  if (
    issue?.projectId !== project.id ||
    session?.issueId !== issue.id ||
    !["complete", "error", "awaitingInput"].includes(session.state)
  )
    throw absent();

  const [origin, duplicate] = log.list({
    projectId: project.id,
    types: ["session.created"],
    sessionId,
    limit: 2,
  });
  if (
    origin === undefined ||
    duplicate !== undefined ||
    origin.line.trust !== "relay" ||
    (origin.line.thread !== null && origin.line.thread !== thread.id) ||
    origin.line.actor.kind !== "orchestrator" ||
    origin.line.actor.id !== call.agent.id ||
    origin.line.payload.issueId !== issue.id ||
    origin.line.payload.workerId !== session.workerId
  )
    throw absent();

  const status = session.state;
  const structured = session.result;
  if (
    status === "awaitingInput" &&
    structured?.status === "needs_input" &&
    typeof structured.summary === "string" &&
    Array.isArray(structured.questions)
  ) {
    return {
      status,
      summary: resultExcerpt(structured.summary, SUMMARY_MAX_BYTES),
      questions: structured.questions
        .slice(0, QUESTION_LIMIT)
        .filter((question): question is string => typeof question === "string")
        .map((question) => resultExcerpt(question, QUESTION_MAX_BYTES)),
      trust: "external",
    };
  }

  const kind =
    status === "awaitingInput" ? "elicitation" : status === "complete" ? "response" : "error";
  const activity = log
    .list({
      projectId: project.id,
      activitySessionId: session.id,
      afterSeq: origin.seq,
      latest: RESULT_ACTIVITY_LIMIT,
    })
    .flatMap(({ line }) => {
      const { payload } = line;
      const nested = payload.activity;
      let record = payload;
      if (nested !== undefined) {
        if (
          nested === null ||
          typeof nested !== "object" ||
          Array.isArray(nested) ||
          payload.issueId !== issue.id ||
          payload.sessionId !== undefined
        )
          return [];
        record = nested as Record<string, unknown>;
      }
      if (record.sessionId !== session.id || record.type !== kind) return [];
      // Finalizer and startup recovery use system/relay terminal records,
      // potentially against the issue's current thread, not the session origin.
      const trusted =
        line.actor.kind === "system"
          ? kind !== "elicitation" &&
            line.actor.id === systemActorId &&
            record.authorId === systemActorId &&
            line.trust === "relay"
          : (line.thread === null || line.thread === thread.id) &&
            line.actor.kind === "worker" &&
            line.actor.id === session.workerId &&
            record.authorId === session.workerId &&
            line.trust === (kind === "response" ? "external" : "relay");
      return trusted ? [record] : [];
    })
    .at(-1);
  const body = activity?.body;
  // Legacy elicitation stored only one display string. Its line breaks do
  // not reliably delimit individual questions or a separate summary.
  return {
    status,
    summary:
      kind === "response" &&
      body !== null &&
      typeof body === "object" &&
      "summary" in body &&
      typeof body.summary === "string"
        ? resultExcerpt(body.summary, SUMMARY_MAX_BYTES)
        : kind === "error" && typeof body === "string"
          ? resultExcerpt(body, SUMMARY_MAX_BYTES)
          : null,
    questions:
      kind === "elicitation" && typeof body === "string"
        ? [resultExcerpt(body, QUESTION_MAX_BYTES)]
        : [],
    trust: "external",
  };
}

function teamView(team: TeamRow) {
  return { id: team.id, key: team.key, name: team.name };
}

function issueSummary(
  board: Board,
  issue: IssueRow,
  project: ProjectRow,
  teams: readonly TeamRow[],
  callingThreadId: string | null,
) {
  const thread = issue.threadId === null ? undefined : board.getThread(issue.threadId);
  const owningThreadId = thread?.projectId === project.id ? thread.id : null;
  const status = board.getStatus(project.id, issue.statusId);
  const team = teams.find((row) => row.id === issue.teamId);
  return {
    key: `${project.key}-${issue.number}`,
    title: issue.title,
    owningThreadId,
    isOwnThread: owningThreadId !== null && owningThreadId === callingThreadId,
    status: status === undefined ? null : { id: status.id, name: status.name, type: status.type },
    team: team === undefined ? null : teamView(team),
    labels: board
      .listIssueLabels(issue.id)
      .filter((label) => label.teamId === team?.id)
      .map(({ id, name, color }) => ({ id, name, color })),
    assigneeId: issue.assigneeId,
    delegateId: issue.delegateId,
    updatedAt: issue.updatedAt,
  };
}

function meta(call: ToolCall): ChangeMeta {
  return { actor: call.agent, trust: "relay", threadId: call.threadId, causedBy: call.callEventId };
}

function checkMemory(subject: string, content?: string): void {
  if (!checkSecrets(subject).ok || (content !== undefined && !checkSecrets(content).ok)) {
    throw new ToolFailure("invalid_input", "P6: Project memory must not contain secrets.");
  }
}

/** Raw tool projection; callers on display surfaces must apply the tool's result mask. */
export function readProjectMemory(board: Board, log: EventLog, projectId: string, subject: string) {
  checkMemory(subject);
  const memory = board.readMemory(projectId, subject);
  if (memory === undefined) throw notFound("The memory subject");
  const provenance = isDecisionMemorySubject(subject)
    ? decisionMemoryNotice(board, log, memory)
    : undefined;
  return {
    subject: memory.subject,
    content: memory.content,
    ...(provenance === undefined ? {} : { decisionMemoryProvenance: provenance }),
  };
}

function checkRequest(board: Board, project: ProjectRow, text: string): void {
  if (!checkSecrets(text).ok) {
    throw new ToolFailure("invalid_input", "P6: A thread request must not contain secrets.");
  }
  const boundary = checkBoundary(
    text,
    "pr_body",
    boundaryConfig(project, board.listActors("human")),
  );
  if (!boundary.ok) throw ToolFailure.fromDenial(boundary.denial);
}

/**
 * Keep valid call arguments for replay, but never write arguments for requests
 * whose sensitive text failed validation or policy. The actual handlers still
 * check the input before storing memory or sending a message.
 */
export function projectToolAuditInput(
  board: Board,
  projectId: string,
  tool: string,
  input: unknown,
): unknown {
  try {
    if (tool === "memory_read") {
      const parsed = MemoryReadInput.parse(input);
      if (parsed.subject !== undefined) checkMemory(parsed.subject);
      return parsed;
    }
    if (tool === "memory_write") {
      const parsed = MemoryWriteInput.parse(input);
      if (isDecisionMemorySubject(parsed.subject)) return { subject: parsed.subject };
      checkMemory(parsed.subject, parsed.content);
      return parsed;
    }
    if (tool === "request_thread") {
      const parsed = RequestThreadInput.parse(input);
      checkRequest(board, requireProject(board, projectId), parsed.text);
      return parsed;
    }
  } catch {
    return null;
  }
  return input ?? null;
}

export function createProjectHandlers(
  board: Board,
  messages: Messages,
  log: EventLog,
  systemActorId: string,
): ToolHandlers {
  return {
    board_query: ({ filter }, call) => {
      if (filter.kind === "issue" && filter.sessionId !== undefined) {
        const project = board.getProject(call.projectId);
        if (project === undefined) throw notFound("The session result");
        return readWorkerResult(
          board,
          log,
          systemActorId,
          project,
          call,
          filter.issue,
          filter.sessionId,
        );
      }
      const project = requireProject(board, call.projectId);
      const teams = board.listTeams(project.id);
      switch (filter.kind) {
        case "teams":
          return { teams: teams.map(teamView) };
        case "labels": {
          const team = requireTeam(teams, filter.team);
          return {
            labels: board.listLabels(team.id).map(({ id, name, color }) => ({ id, name, color })),
          };
        }
        case "issues": {
          const team = filter.team === undefined ? undefined : requireTeam(teams, filter.team);
          if (filter.labels !== undefined) {
            const labelIds = new Set(
              (team === undefined ? teams : [team]).flatMap((team) =>
                board.listLabels(team.id).map((label) => label.id),
              ),
            );
            if (filter.labels.some((id) => !labelIds.has(id))) throw notFound("A label");
          }
          const limit = filter.limit ?? ISSUE_PAGE;
          const page = board.listIssues(project.id, {
            ...(team === undefined ? {} : { teamId: team.id }),
            ...(filter.statusTypes === undefined ? {} : { statusTypes: filter.statusTypes }),
            ...(filter.labels === undefined ? {} : { labelIds: filter.labels }),
            ...(filter.assignee === undefined ? {} : { assigneeId: filter.assignee }),
            ...(filter.delegate === undefined ? {} : { delegateId: filter.delegate }),
            ...(filter.text === undefined ? {} : { text: filter.text }),
            ...(filter.cursor === undefined ? {} : { cursor: filter.cursor }),
            limit: limit + 1,
          });
          const shown = page.slice(0, limit);
          return {
            issues: shown.map((issue) => issueSummary(board, issue, project, teams, call.threadId)),
            nextCursor: page.length > limit ? (shown.at(-1)?.number ?? null) : null,
          };
        }
        case "issue": {
          const issue = getIssue(board, project, filter.issue);
          return {
            issue: {
              ...issueSummary(board, issue, project, teams, call.threadId),
              id: issue.id,
              description: issue.description,
              comments: board.listComments(issue.id, RECENT_COMMENTS),
              links: board.listLinks(issue.id),
              relations: board.listRelations(issue.id),
              sessions: board
                .listSessions(issue.id)
                .filter((session) => OPEN_SESSION_STATES.some((state) => state === session.state))
                .map(({ id, workerId, roleId, state, model, effort, updatedAt }) => ({
                  id,
                  workerId,
                  roleId,
                  state,
                  model,
                  effort,
                  updatedAt,
                })),
            },
          };
        }
      }
    },

    memory_read: ({ subject }, call) => {
      requireProject(board, call.projectId);
      if (subject === undefined) return { subjects: board.listMemorySubjects(call.projectId) };
      return readProjectMemory(board, log, call.projectId, subject);
    },

    memory_write: ({ subject, content }, call) => {
      requireProject(board, call.projectId);
      if (isDecisionMemorySubject(subject))
        throw new ToolFailure(
          "reserved_subject",
          "This project memory subject is reserved for the system.",
        );
      checkMemory(subject, content);
      board.writeMemory(call.projectId, subject, content, meta(call));
      return { subject };
    },

    request_thread: ({ text, citeMessageIds }, call) => {
      const project = requireProject(board, call.projectId);
      if (call.threadId === null) {
        throw new ToolFailure("forbidden", "This tool needs a thread.");
      }
      const thread = board.getThread(call.threadId);
      if (thread === undefined || thread.projectId !== project.id) throw notFound("The thread");
      if (thread.orchestratorId !== call.agent.id) {
        throw new ToolFailure("forbidden", "An Orchestrator can only request from its own thread.");
      }
      checkRequest(board, project, text);
      try {
        const envelope = messages.post({
          projectId: project.id,
          threadId: thread.id,
          from: call.agent,
          to: { kind: "coordinator", id: project.coordinatorId },
          kind: "thread.request",
          body: { text },
          trust: "relay",
          citeMessageIds,
          causedBy: call.callEventId,
        });
        return { messageId: envelope.id };
      } catch (error) {
        // Messages.post only raises ToolFailure for an unusable citation.
        if (!(error instanceof ToolFailure)) throw error;
        throw new ToolFailure(
          "invalid_input",
          "Citations must name human messages in this project.",
        );
      }
    },
  };
}
