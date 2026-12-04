import { RoleId } from "@cow-harness/protocol";
import type { ActorRow, Board, ProjectRow } from "../board.js";

function asciiLower(value: string): string {
  return value.replace(/[A-Z]/g, (letter) => letter.toLowerCase());
}

/** Extract handles from prose, never from a fenced block or matched code span. */
export function handlesIn(body: string): Set<string> {
  const result = new Set<string>();
  let fence: { marker: string; quoteDepth: number; listIndent: number } | undefined;
  let prose: string[] = [];
  let lastQuote = 0;
  let lastOuterQuote = 0;
  const listIndents: number[] = [];
  const listIndent = () => listIndents.at(-1) ?? 0;
  const flush = () => {
    scanProse(prose.join("\n"), result);
    prose = [];
  };
  for (const line of body.split(/\r\n|[\r\n]/)) {
    const expanded = expandTabs(line);
    // A quote aligned within a list is inner content, not a new outer quote.
    const retained = listIndent() > 0 ? stripQuotes(expanded, lastOuterQuote) : undefined;
    const outer =
      retained?.depth === lastOuterQuote &&
      (/^ */.exec(retained.rest)?.[0].length ?? 0) >= listIndent()
        ? retained
        : stripQuotes(expanded);
    let text = outer.rest;
    const blank = text.trim() === "";
    const indentation = /^ */.exec(text)?.[0].length ?? 0;
    const newItem = /^( *(?:[-+*]|\d{1,9}[.)]))( +)(?=\S)/.exec(text);
    const blockLead = /^ {0,3}(?:#{1,6}(?:[ \t]|$)|`{3,}|~{3,})/;

    if (fence !== undefined) {
      const inside = stripQuotes(text.slice(fence.listIndent));
      const depth = outer.depth + inside.depth;
      if (!blank && (depth < fence.quoteDepth || indentation < fence.listIndent)) {
        fence = undefined;
      } else {
        const close = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(inside.rest)?.[1];
        if (
          depth === fence.quoteDepth &&
          close !== undefined &&
          close[0] === fence.marker[0] &&
          close.length >= fence.marker.length
        )
          fence = undefined;
        continue;
      }
    }

    // A plain continuation of a quoted paragraph may omit the quote prefix.
    // A blank, another container, or an actual block opener still separates it.
    const lazyOuter =
      outer.depth < lastOuterQuote &&
      prose.length > 0 &&
      !blank &&
      newItem === null &&
      !blockLead.test(text);
    if (outer.depth !== lastOuterQuote && !lazyOuter) listIndents.length = 0;
    if (!lazyOuter) lastOuterQuote = outer.depth;

    if (newItem !== null && indentation <= listIndent() + 3) {
      while (listIndent() > indentation) listIndents.pop();
      if (indentation <= listIndent() + 3) {
        flush();
        const padding = newItem[2]?.length ?? 0;
        // More than four spaces after a marker means indented code.
        listIndents.push((newItem[1]?.length ?? 0) + (padding > 4 ? 1 : padding));
        text = text.slice(listIndent());
      }
    } else if (listIndent() > 0 && indentation >= listIndent()) {
      text = text.slice(listIndent());
    } else if (listIndent() > 0 && !blank && (prose.length === 0 || blockLead.test(text))) {
      flush();
      while (listIndent() > indentation) listIndents.pop();
      text = text.slice(listIndent());
    }

    // List items can contain a quote, and a quote can contain the fence.
    const nested = listIndent() > 0 ? stripQuotes(text) : { depth: 0, rest: text };
    text = nested.rest;
    const quoteDepth = outer.depth + nested.depth;
    const lazy =
      quoteDepth < lastQuote &&
      !blank &&
      prose.length > 0 &&
      newItem === null &&
      !blockLead.test(text);
    if (quoteDepth !== lastQuote && !lazy) {
      flush();
      lastQuote = quoteDepth;
    }
    const delimiter = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(text);
    const marker = delimiter?.[1];
    const rest = delimiter?.[2] ?? "";
    if (marker !== undefined && (marker[0] !== "`" || !rest.includes("`"))) {
      flush();
      fence = { marker, quoteDepth, listIndent: listIndent() };
    } else if (text.trim() === "") {
      flush();
    } else if (/^ {0,3}(?:#{1,6}(?:[ \t]|$)|(?:- *- *-+|_ *_ *_+|\* *\* *\*+) *$)/.test(text)) {
      flush();
      scanProse(text, result);
    } else if (prose.length > 0 || !/^ {4}/.test(text)) {
      prose.push(text);
    }
  }
  flush();
  return result;
}

function stripQuotes(
  line: string,
  limit = Number.POSITIVE_INFINITY,
): { depth: number; rest: string } {
  const prefix = / {0,3}>[ \t]?/y;
  let depth = 0;
  let offset = 0;
  while (depth < limit && prefix.exec(line) !== null) {
    depth++;
    offset = prefix.lastIndex;
  }
  return { depth, rest: line.slice(offset) };
}

function expandTabs(line: string): string {
  let column = 0;
  return line.replace(/[^\t]+|\t/g, (part) => {
    const width = part === "\t" ? 4 - (column % 4) : part.length;
    column += width;
    return part === "\t" ? " ".repeat(width) : part;
  });
}

function escaped(text: string, at: number): boolean {
  let slashes = 0;
  while (text[at - slashes - 1] === "\\") slashes++;
  return slashes % 2 === 1;
}

type TextRange = { index: number; end: number; autolink?: true };

function emailRanges(text: string, code: readonly TextRange[] = []): TextRange[] {
  // Match domains from each actual @, rather than searching an unanchored
  // local-part expression across a long line with no @.
  const local = /[a-z0-9.!#$%&'*+/=?^_`{|}~-]/i;
  const domain =
    /[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*/iy;
  const quotes = new Map<number, number>();
  for (const quoted of text.matchAll(/"(?:[^"\\\r\n]|\\[^\r\n])+"/g)) {
    quotes.set(quoted.index + quoted[0].length, quoted.index);
  }
  const ranges: TextRange[] = [];
  let span = 0;
  for (const at of text.matchAll(/@(?=[a-z0-9])/gi)) {
    for (
      let range = code[span];
      range !== undefined && range.end <= at.index;
      range = code[++span]
    ) {}
    const boundary = code[span - 1]?.end ?? 0;
    const enclosing = code[span];
    if (enclosing !== undefined && enclosing.index <= at.index) continue;
    domain.lastIndex = at.index + 1;
    if (domain.exec(text) === null) continue;
    const end = domain.lastIndex;
    const quoted = quotes.get(at.index);
    if (quoted !== undefined && quoted >= boundary) {
      ranges.push({ index: quoted, end });
      continue;
    }
    let start = at.index;
    let hasLetter = false;
    while (start > boundary && local.test(text[start - 1] ?? "")) {
      hasLetter ||= /[a-z0-9]/i.test(text[start - 1] ?? "");
      start--;
    }
    if (start === at.index) continue; // A standalone @handle.
    if (text[start - 1] === "<" && text[end] === ">") {
      ranges.push({ index: start - 1, end: end + 1, autolink: true });
    } else if (hasLetter) {
      // Bare forms with a word-like local part include a@b and a!@b.
      // Punctuation-only local parts are only special inside autolinks,
      // so emphasized Markdown such as *@worker* still dispatches.
      ranges.push({ index: start, end });
    }
  }
  return ranges.sort((a, b) => a.index - b.index);
}

function scanProse(text: string, result: Set<string>): void {
  // An unmatched backtick run is literal prose. Precompute equal-width ends
  // so even adversarially long Markdown does not trigger repeated rescans.
  const runs = [...text.matchAll(/`+/g)];
  const ends = new Map<number, number>();
  const next = new Map<number, number>();
  for (const run of runs.reverse()) {
    const length = run[0].length;
    // Outside code a backslash consumes exactly the first tick. Inside
    // an open span the closing delimiter is still the entire raw run.
    const openWidth = length - (escaped(text, run.index) ? 1 : 0);
    const end = next.get(openWidth);
    if (end !== undefined) ends.set(run.index, end + openWidth);
    next.set(length, run.index);
  }
  const uris = [...text.matchAll(/<[a-z][a-z0-9+.-]{1,31}:[^<>\s\p{Cc}]*>/giu)]
    .filter((match) => !escaped(text, match.index))
    .map((match) => ({ index: match.index, end: match.index + match[0].length }));
  const autolinks = [
    ...emailRanges(text).filter(({ autolink }) => autolink === true),
    ...uris,
  ].sort((a, b) => a.index - b.index || b.end - a.end);
  const code: TextRange[] = [];
  let link = 0;
  let proseStart = 0;
  for (const run of runs.reverse()) {
    if (run.index < proseStart) continue;
    for (
      let range = autolinks[link];
      range !== undefined && range.end <= run.index;
      range = autolinks[++link]
    ) {}
    const enclosing = autolinks[link];
    if (
      enclosing !== undefined &&
      enclosing.index >= proseStart &&
      enclosing.index <= run.index &&
      run.index < enclosing.end
    )
      continue;
    const end = ends.get(run.index);
    if (end === undefined) continue;
    code.push({ index: run.index, end });
    proseStart = end;
  }

  let span = 0;
  const proseUris = uris.filter(({ index }) => {
    for (let range = code[span]; range !== undefined && range.end <= index; range = code[++span]) {}
    const enclosing = code[span];
    return enclosing === undefined || index < enclosing.index;
  });
  const excluded = [...emailRanges(text, code), ...code, ...proseUris].sort(
    (a, b) => a.index - b.index,
  );
  let nextRange = 0;
  let excludedEnd = 0;
  const token = /@([\p{L}\p{M}\p{N}_-]+(?:\.[\p{L}\p{M}\p{N}_-]+)*)/gu;
  for (const match of text.matchAll(token)) {
    for (
      let range = excluded[nextRange];
      range !== undefined && range.index <= match.index;
      range = excluded[++nextRange]
    ) {
      excludedEnd = Math.max(excludedEnd, range.end);
    }
    if (match.index < excludedEnd) continue;
    // Ignore escaped literal @ symbols and handles embedded in larger words.
    if (
      escaped(text, match.index) ||
      /[\p{L}\p{M}\p{N}._%+@-]$/u.test(text.slice(Math.max(0, match.index - 2), match.index)) ||
      /^[\p{L}\p{M}\p{N}_-]/u.test(
        text.slice(match.index + match[0].length, match.index + match[0].length + 2),
      )
    ) {
      continue;
    }
    if (match[1] !== undefined) result.add(asciiLower(match[1]));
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
