import {
  type BoundaryConfig,
  checkBoundary,
  checkSecrets,
  DEFAULT_BOUNDARY_ENABLED,
  type NameDetector,
} from "@cow-harness/policy";
import { DecisionRequestShape, MemoryWriteInput, type ThreadId } from "@cow-harness/protocol";
import type { Board, ChangeMeta, DecisionRow } from "./board.js";
import { boundaryConfig } from "./settings.js";
import { maskValue } from "./tools/redact.js";

const ROOT_SUBJECT = "decisions";

export function isDecisionMemorySubject(subject: string): boolean {
  return subject === ROOT_SUBJECT || /^decisions-\d+$/u.test(subject);
}

function subjectAt(page: number): string {
  return page === 1 ? ROOT_SUBJECT : `${ROOT_SUBJECT}-${page}`;
}

function fits(content: string): boolean {
  return MemoryWriteInput.safeParse({ subject: ROOT_SUBJECT, content }).success;
}

function prefix(text: string, length: number): string {
  const result = text.slice(0, length);
  // Preserve a whole pair when the UTF-16 cut lands inside one.
  if (length < text.length && /[\uD800-\uDBFF]$/u.test(result)) return result.slice(0, -1);
  return result;
}

function shorten(question: string, label: string, render: (q: string, l: string) => string) {
  // Use the same UTF-8 validation as memory_write, including JSON escaping.
  // Give both fields space first, with any leftover available to the longer field.
  let low = 0;
  let high = Math.max(question.length, label.length);
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (fits(render(prefix(question, middle), prefix(label, middle)))) low = middle;
    else high = middle - 1;
  }
  return render(prefix(question, low), prefix(label, low));
}

function privacyBoundary(board: Board, projectId: string): BoundaryConfig {
  const people = board.listActors("human");
  const project = board.getProject(projectId);
  let config: BoundaryConfig = {
    enabled: DEFAULT_BOUNDARY_ENABLED,
    issueKeyPrefixes: [],
    boardUrls: [],
    internalNames: [],
    personNames: people.map((person) => person.displayName),
    allowedSnippets: [],
  };
  if (project !== undefined) {
    try {
      config = boundaryConfig(project, people);
    } catch {
      // An unreadable policy never opts out of names and mentions.
    }
  }
  return {
    ...config,
    enabled: {
      ...config.enabled,
      board_ref: false,
      internal_name: false,
      schedule: false,
      signature: false,
    },
  };
}

function passesPrivacy(text: string, config: BoundaryConfig, detector?: NameDetector): boolean {
  try {
    return checkBoundary(text, "pr_body", config, detector).ok;
  } catch {
    // An unavailable detector must neither disclose a value nor roll back the answer.
    return false;
  }
}

export function appendDecisionMemory(
  board: Board,
  projectId: string,
  card: DecisionRow,
  systemId: string,
  answerEventId: string,
  nameDetector?: NameDetector,
): void {
  // Withdrawn, relay and preserved-work discard cards are not principal answers through this path.
  if (
    card.status !== "answered" ||
    card.answerTrust !== "principal" ||
    card.answeredAt === null ||
    card.answeredBy === null ||
    card.chosen === null
  )
    return;

  const request = DecisionRequestShape.parse(card.request);
  if (request.action?.type === "preserved_ref.discard") return;
  const option = request.options[card.chosen];
  if (!option) throw new Error("The saved decision choice is unavailable.");

  const fields = {
    answeredAt: card.answeredAt,
    decisionId: card.id,
    threadId: card.threadId,
    personId: card.answeredBy,
    chosen: card.chosen,
    requestEventId: card.requestEventId,
    answerEventId,
  };
  const privacy = privacyBoundary(board, projectId);
  const withheld: Array<"question" | "label"> = [];
  const safeField = (name: "question" | "label", value: string): string => {
    const normalized = maskValue(value).replace(/[\p{Cc}\u2028\u2029]+/gu, " ");
    if (checkSecrets(normalized).ok && passesPrivacy(normalized, privacy, nameDetector))
      return normalized;
    withheld.push(name);
    return "[withheld]";
  };
  const question = safeField("question", request.question);
  const label = safeField("label", option.label);
  const render = (q: string, l: string, truncated = false) => {
    const row = {
      ...fields,
      question: q,
      label: l,
      ...(withheld.length === 0 ? {} : { withheld }),
      ...(truncated ? { truncated: true } : {}),
    };
    // Whitespace between JSON properties ends a scanner token at the field
    // boundary without changing any serialized values or the JSONL format.
    return `{${Object.entries(row)
      .map(([key, value]) => {
        const json = JSON.stringify(value);
        // Hide colons inside these JSON string values from the memory_read
        // header redactor, without changing the decoded text.
        const encoded =
          key === "question" || key === "label" ? json.replaceAll(":", "\\u003a") : json;
        return `${JSON.stringify(key)}: ${encoded}`;
      })
      .join(", ")}}`;
  };
  let line = render(question, label);
  if (!fits(line)) line = shorten(question, label, (q, l) => render(q, l, true));

  const subjects = new Set(board.listMemorySubjects(projectId));
  let page = 1;
  while (subjects.has(subjectAt(page + 1))) page++;
  let subject = subjectAt(page);
  const previous = board.readMemory(projectId, subject);
  const systemWritten =
    previous === undefined || board.getActor(previous.updatedBy)?.kind === "system";
  let content =
    previous === undefined
      ? line
      : `${previous.content}${previous.content.endsWith("\n") ? "" : "\n"}${line}`;
  // Leave historical agent-authored and policy-invalid pages unmodified.
  if (!systemWritten || !fits(content) || !checkSecrets(content).ok) {
    subject = subjectAt(page + 1);
    content = line;
  }
  const meta: ChangeMeta = {
    actor: { kind: "system", id: systemId },
    trust: "relay",
    threadId: card.threadId as ThreadId,
    causedBy: answerEventId,
  };
  if (!fits(content) || !checkSecrets(content).ok) {
    board.recordDecisionMemorySkipped(projectId, card.id, "memory_policy", meta);
    return;
  }

  board.writeMemory(projectId, subject, content, meta);
}
