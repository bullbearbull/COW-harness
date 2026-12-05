import { checkSecrets } from "@cow-harness/policy";
import { DecisionRequestShape, MemoryWriteInput, type ThreadId } from "@cow-harness/protocol";
import type { Board, DecisionRow } from "./board.js";
import { maskValue } from "./tools/redact.js";

const ROOT_SUBJECT = "decisions";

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

export function appendDecisionMemory(
  board: Board,
  projectId: string,
  card: DecisionRow,
  systemId: string,
  answerEventId: string,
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
  const question = maskValue(request.question);
  const label = maskValue(option.label);
  let line = JSON.stringify({ ...fields, question, label });
  if (!fits(line)) {
    line = shorten(question, label, (q, l) =>
      JSON.stringify({ ...fields, question: q, label: l, truncated: true }),
    );
  }

  const subjects = new Set(board.listMemorySubjects(projectId));
  let page = 1;
  while (subjects.has(subjectAt(page + 1))) page++;
  let subject = subjectAt(page);
  const previous = board.readMemory(projectId, subject)?.content;
  let content =
    previous === undefined ? line : `${previous}${previous.endsWith("\n") ? "" : "\n"}${line}`;
  // Don't rewrite or propagate an existing entry that already fails memory policy.
  if (!fits(content) || !checkSecrets(content).ok) {
    subject = subjectAt(page + 1);
    content = line;
  }
  if (!checkSecrets(content).ok)
    throw new Error("The masked decision memory is not safe to store.");

  board.writeMemory(projectId, subject, content, {
    actor: { kind: "system", id: systemId },
    trust: "relay",
    threadId: card.threadId as ThreadId,
    causedBy: answerEventId,
  });
}
