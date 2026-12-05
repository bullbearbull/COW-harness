import {
  type BoundaryConfig,
  checkBoundary,
  checkSecrets,
  DEFAULT_BOUNDARY_ENABLED,
  type NameDetector,
} from "@cow-harness/policy";
import {
  ActorId,
  type AliasTable,
  DecisionId,
  DecisionRequestShape,
  EventId,
  MemoryWriteInput,
  MessageEnvelope,
  ThreadId,
  Timestamp,
} from "@cow-harness/protocol";
import { z } from "zod";
import type { MemoryRow } from "./board/data.js";
import type { Board, ChangeMeta, DecisionRow } from "./board.js";
import type { EventLog } from "./events/log.js";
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

function serializeDecisionLine(row: Record<string, unknown>): string {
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
}

const decisionIdFields = [
  "decisionId",
  "threadId",
  "personId",
  "requestEventId",
  "answerEventId",
] as const;
const DecisionLine = z.strictObject({
  answeredAt: Timestamp,
  decisionId: DecisionId,
  threadId: ThreadId,
  personId: ActorId,
  chosen: z.int().nonnegative(),
  requestEventId: EventId,
  answerEventId: EventId,
  question: z.string(),
  label: z.string(),
  withheld: z.array(z.enum(["question", "label"])).optional(),
  truncated: z.literal(true).optional(),
});
type Origin = "automatic" | "non_system" | "unknown";
type Notice = {
  source: "non_system" | "unknown" | "mixed";
  nonAutomaticLines?: Array<{ line: number; source: "non_system" | "unknown" }>;
};
type Evidence = { origins: Origin[]; rows: Map<number, z.infer<typeof DecisionLine>> };

function decisionRow(
  board: Board,
  log: EventLog,
  memory: MemoryRow,
  content: string,
  change: ReturnType<EventLog["list"]>[number],
) {
  if (content.includes("\n") || change.line.actor.kind !== "system") return undefined;
  try {
    const result = DecisionLine.safeParse(JSON.parse(content));
    if (!result.success) return undefined;
    const row = result.data;
    const answer = log.get(row.answerEventId);
    if (
      change.line.causedBy !== row.answerEventId ||
      answer === undefined ||
      answer.seq >= change.seq ||
      answer.line.type !== "message.decision.answer" ||
      answer.line.project !== memory.projectId ||
      answer.line.thread !== row.threadId ||
      answer.line.actor.kind !== "human" ||
      answer.line.actor.id !== row.personId ||
      answer.line.trust !== "principal" ||
      change.line.thread !== row.threadId
    )
      return undefined;
    const message = MessageEnvelope.safeParse(answer.line.payload);
    if (
      !message.success ||
      message.data.kind !== "decision.answer" ||
      message.data.replyTo !== row.requestEventId ||
      message.data.body.decisionId !== row.decisionId ||
      message.data.body.chosen !== row.chosen
    )
      return undefined;
    const card = board.getDecision(row.decisionId);
    if (
      card === undefined ||
      card.threadId !== row.threadId ||
      card.answeredBy !== row.personId ||
      card.requestEventId !== row.requestEventId ||
      card.answeredAt !== row.answeredAt ||
      card.chosen !== row.chosen ||
      card.answerTrust !== "principal"
    )
      return undefined;
    // The writer is the server's append path only when the exact answer and
    // appended segment match. JSON syntax or a system last-writer alone isn't proof.
    return row;
  } catch {
    return undefined;
  }
}

function decisionMemoryEvidence(board: Board, log: EventLog, memory: MemoryRow): Evidence {
  const lines = memory.content.split("\n");
  const origins: Origin[] = lines.map(() => "unknown");
  const rows: Evidence["rows"] = new Map();
  const writer = board.getActor(memory.updatedBy);
  if (writer !== undefined && writer.kind !== "system") {
    return { origins: lines.map(() => "non_system"), rows };
  }

  // Values are overwritten in-place. The append-only events retain writer,
  // previous/new UTF-16 lengths and the cause, but not earlier page contents.
  // Walk backwards only over a proven chain of one-line automatic appends.
  let writes: ReturnType<EventLog["list"]>;
  try {
    writes = log.list({
      projectId: memory.projectId,
      types: ["memory.updated"],
      memoryId: memory.id,
      latest: 128,
    });
  } catch {
    return { origins, rows };
  }
  if (writes.at(-1)?.line.actor.id !== memory.updatedBy) return { origins, rows };

  const offsets = new Map<number, number>();
  let offset = 0;
  for (const [index, line] of lines.entries()) {
    offsets.set(offset, index);
    offset += line.length + 1;
  }

  let end = memory.content.length;
  for (const change of writes.reverse()) {
    const { line } = change;
    const { subject, previousLength, newLength } = line.payload;
    if (subject !== memory.subject || newLength !== end) break;
    if (line.actor.kind !== "system") {
      for (const [start, index] of offsets) {
        if (start <= end && !rows.has(index)) origins[index] = "non_system";
      }
      break;
    }
    if (
      typeof previousLength !== "number" ||
      !Number.isSafeInteger(previousLength) ||
      previousLength < 0 ||
      previousLength >= end
    )
      break;
    const start = memory.content[previousLength] === "\n" ? previousLength + 1 : previousLength;
    const index = offsets.get(start);
    if (index === undefined) break;
    const parsed = decisionRow(board, log, memory, memory.content.slice(start, end), change);
    if (parsed === undefined) break;
    origins[index] = "automatic";
    rows.set(index, parsed);
    end = previousLength;
    if (end === 0) break;
  }
  return { origins, rows };
}

export function decisionMemoryNotice(
  board: Board,
  log: EventLog,
  memory: MemoryRow,
): Notice | undefined {
  const { origins } = decisionMemoryEvidence(board, log, memory);
  const distinct = new Set(origins);
  if (distinct.size === 1 && distinct.has("automatic")) return undefined;
  const source =
    distinct.size > 1 ? "mixed" : distinct.has("non_system") ? "non_system" : "unknown";
  if (source !== "mixed") return { source };
  const nonAutomaticLines = origins.flatMap((value, index) =>
    value === "automatic" ? [] : [{ line: index + 1, source: value }],
  );
  // Masking can remove embedded newlines from a legacy text block. In that
  // case retain the page warning, but do not report mismatched line numbers.
  return {
    source,
    ...(maskValue(memory.content).split("\n").length === origins.length
      ? { nonAutomaticLines }
      : {}),
  };
}

export function aliasDecisionMemoryResult(
  board: Board,
  log: EventLog,
  projectId: string,
  result: unknown,
  aliases: AliasTable,
): unknown {
  if (result === null || typeof result !== "object" || !("data" in result)) return result;
  const { data } = result;
  if (
    data === null ||
    typeof data !== "object" ||
    !("subject" in data) ||
    !("content" in data) ||
    typeof data.subject !== "string" ||
    typeof data.content !== "string" ||
    !isDecisionMemorySubject(data.subject)
  )
    return result;
  const memory = board.readMemory(projectId, data.subject);
  if (memory === undefined || maskValue(memory.content) !== data.content) return result;
  const { rows } = decisionMemoryEvidence(board, log, memory);
  if (rows.size === 0) return result;
  const content = memory.content
    .split("\n")
    .map((line, index) => {
      const row = rows.get(index);
      if (row === undefined) return line;
      for (const field of decisionIdFields) row[field] = aliases.alias(row[field]);
      return serializeDecisionLine(row);
    })
    .join("\n");
  return { ...result, data: { ...data, content: maskValue(content) } };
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
    return serializeDecisionLine(row);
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
