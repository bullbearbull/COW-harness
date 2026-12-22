import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import * as redaction from "../src/redaction.js";
import * as context from "../src/workers/context.js";

const OLD_URL = /\b[a-z][a-z0-9+.-]*:\/\/[^\s<>"'`]+/gi;
const OLD_FENCE = /^\x60{3}(?:json)?\s*([\s\S]+?)\s*\x60{3}$/i;
const FENCE = "`".repeat(3);
const DONE = JSON.stringify({ status: "done", summary: "Fixture." });
const N = 12_000;

function generator(seed: number) {
  return (limit: number) => {
    seed = (Math.imul(seed, 1_664_525) + 1_013_904_223) >>> 0;
    return Math.floor((seed / 0x1_0000_0000) * limit);
  };
}

function corpus(seed: number, atoms: readonly string[], build: (raw: string, i: number) => string) {
  const pick = generator(seed);
  return Array.from({ length: N }, (_, i) => {
    const raw = Array.from({ length: 1 + pick(12) }, () => atoms[pick(atoms.length)]).join("");
    return build(raw, i);
  });
}

const urls = corpus(
  0x937f4d12,
  [
    "a",
    "1",
    ".",
    "-",
    "+",
    "_",
    "HTTP",
    "http",
    "://",
    "://",
    "a://",
    "user:pw@",
    "x",
    "?q=2",
    "#frag",
    "'",
    '"',
    "<",
    ">",
    "`",
    "$1",
    "$&",
    " ",
    "\u00a0",
    "\ufeff",
    "\u2028",
  ],
  (raw, i) => [raw, `http://${raw}`, `a.${raw}://x/y?q=1`, `1._${raw}`][i % 4] ?? raw,
);
const fences = corpus(
  0x491fc31d,
  [
    "a",
    "`",
    FENCE,
    "json",
    "JSON",
    "jSoN",
    " ",
    "\t",
    "\r",
    "\n",
    "\u00a0",
    "\ufeff",
    "\u2028",
    "\u2029",
    "$1",
    "$&",
    "{",
    "}",
    DONE,
  ],
  (raw, i) =>
    [
      raw,
      `${FENCE}${raw}${FENCE}`,
      `${FENCE}json${raw}${FENCE}`,
      `${FENCE}JSON ${raw}`,
      ` \n${FENCE}${raw}${FENCE}\u00a0`,
    ][i % 5] ?? raw,
);

function oldFence(text: string): string {
  return text.trim().replace(OLD_FENCE, "$1");
}

function time<T>(action: () => T): { value: T; elapsed: number } {
  const started = performance.now();
  const value = action();
  return { value, elapsed: performance.now() - started };
}

describe("linear text scans", () => {
  it("matches the old URL intervals and callback text across a fixed corpus", () => {
    const replacement = (url: string) => `<fixture:${url}>`;
    for (const raw of urls) {
      const expected = raw.replace(OLD_URL, replacement);
      expect(redaction.replaceUrlText(raw, replacement)).toBe(expected);
    }
  });

  it("keeps the pre-change complete redaction output for both address preservation modes", () => {
    const digest = createHash("sha256");
    for (const raw of urls) {
      for (const preserve of [true, false]) {
        digest.update(JSON.stringify(redaction.redactText(raw, undefined, preserve)));
        digest.update("\n");
      }
    }
    // This digest was produced using the unmodified complete redaction pipeline.
    expect(digest.digest("hex")).toBe(
      "31673d6bb39c220626c41f4f6d1c549bc8bcf963f907feb411c18ea6819b3451",
    );
  });

  it("keeps the old fenced text exactly, including empty and Unicode-whitespace cases", () => {
    for (const raw of [
      FENCE,
      FENCE + FENCE,
      `${FENCE}json${FENCE}`,
      `${FENCE}JSON ${FENCE}`,
      `${FENCE}\t\u00a0\ufeff\u2028${FENCE}`,
      ...fences,
    ]) {
      expect(context.stripFence(raw.trim())).toBe(oldFence(raw));
    }
  });

  it.each(["a.", "a-"])("redacts a small repeated %s line without a quadratic scan", (part) => {
    const input = part.repeat(16 * 1024);
    const result = time(() => redaction.redactText(input));
    expect(result.value).toBe(input);
    expect(result.elapsed).toBeLessThan(500);
  });

  it.each(["a.", "a-"])("redacts a 256 KiB repeated %s line within a generous bound", (part) => {
    const input = part.repeat(128 * 1024);
    const result = time(() => redaction.redactText(input));
    expect(result.value).toBe(input);
    expect(result.elapsed).toBeLessThan(3_000);
  });

  it("rejects a small unterminated whitespace fence without backtracking", () => {
    const input = `${FENCE}${" ".repeat(1_600)}x`;
    const result = time(() => context.readWorkerResult(input, false));
    expect(result.value).toBeUndefined();
    expect(result.elapsed).toBeLessThan(500);
  });

  it("rejects an unterminated fence with 1 MiB of whitespace within a generous bound", () => {
    const input = `${FENCE}${" ".repeat(1024 * 1024)}x`;
    const result = time(() => context.readWorkerResult(input, false));
    expect(result.value).toBeUndefined();
    expect(result.elapsed).toBeLessThan(3_000);
  });

  it("accepts a fenced 1 MiB whitespace-padded JSON result within a generous bound", () => {
    const input = `${FENCE}json\n${DONE}${" ".repeat(1024 * 1024)}${FENCE}`;
    const result = time(() => context.readWorkerResult(input, false));
    expect(result.value).toEqual({ status: "done", summary: "Fixture." });
    expect(result.elapsed).toBeLessThan(3_000);
  });
});
