import { RoleId } from "@cow-harness/protocol";
import type { ActorRow, Board, ProjectRow } from "../board.js";

function asciiLower(value: string): string {
  return value.replace(/[A-Z]/g, (letter) => letter.toLowerCase());
}

/** Extract handles from prose, never from a fenced block or matched code span. */
export function handlesIn(body: string): Set<string> {
  const result = new Set<string>();
  let fence: string | undefined;
  let prose: string[] = [];
  const flush = () => {
    scanProse(prose.join("\n"), result);
    prose = [];
  };
  for (const line of body.split(/\r?\n/)) {
    // Recognize fences inside simple Markdown quotes as well as top-level ones.
    const text = line.replace(/^(?: {0,3}>[ \t]?)+/, "");
    const delimiter = (
      fence === undefined
        ? /^ {0,3}(?:(?:[-+*]|\d{1,9}[.)]) +)?(`{3,}|~{3,})(.*)$/
        : /^[ \t]*(`{3,}|~{3,})(.*)$/
    ).exec(text);
    const marker = delimiter?.[1];
    const rest = delimiter?.[2] ?? "";
    if (fence !== undefined) {
      if (
        marker !== undefined &&
        marker[0] === fence[0] &&
        marker.length >= fence.length &&
        rest.trim() === ""
      ) {
        fence = undefined;
      }
      continue;
    }
    if (marker !== undefined && (marker[0] !== "`" || !rest.includes("`"))) {
      flush();
      fence = marker;
    } else if (text.trim() === "" || /^(?: {4}| {0,3}\t)/.test(text)) {
      flush();
    } else {
      prose.push(line);
    }
  }
  flush();
  return result;
}

function escaped(text: string, at: number): boolean {
  let slashes = 0;
  while (text[at - slashes - 1] === "\\") slashes++;
  return slashes % 2 === 1;
}

function scanProse(text: string, result: Set<string>): void {
  // An unmatched backtick run is literal prose. Precompute equal-width ends
  // so even adversarially long Markdown does not trigger repeated rescans.
  const runs = [...text.matchAll(/`+/g)];
  const ends = new Map<number, number>();
  const next = new Map<number, number>();
  for (const run of runs.reverse()) {
    const length = run[0].length;
    const end = next.get(length);
    if (end !== undefined && !escaped(text, run.index)) ends.set(run.index, end + length);
    next.set(length, run.index);
  }
  const token = /`+|@([\p{L}\p{M}\p{N}_-]+(?:\.[\p{L}\p{M}\p{N}_-]+)*)/gu;
  for (let match = token.exec(text); match !== null; match = token.exec(text)) {
    if (match[1] === undefined) {
      token.lastIndex = ends.get(match.index) ?? token.lastIndex;
      continue;
    }
    // Ignore a local part of an email address (including a quoted local part),
    // escaped literal @ symbols, and handles embedded in larger words.
    if (
      escaped(text, match.index) ||
      /[\p{L}\p{M}\p{N}._%+@'"-]$/u.test(text.slice(Math.max(0, match.index - 2), match.index)) ||
      /^[\p{L}\p{M}\p{N}_-]/u.test(text.slice(token.lastIndex, token.lastIndex + 2))
    ) {
      continue;
    }
    result.add(asciiLower(match[1]));
  }
}

export function mentionedActors(board: Board, project: ProjectRow, body: string): ActorRow[] {
  const handles = handlesIn(body);
  if (handles.size === 0) return [];
  // Until there is a project membership table, Board API permits only the
  // project owner to act or receive project inbox notifications.
  const owner = board.getActor(project.ownerId);
  const targets: ActorRow[] = [];
  for (const handle of handles) {
    if (owner?.kind === "human" && asciiLower(owner.handle) === handle) targets.push(owner);
    const role = RoleId.safeParse(handle);
    const worker = role.success ? board.getWorkerByRole(role.data) : undefined;
    if (worker !== undefined) targets.push(worker);
  }
  return targets;
}
