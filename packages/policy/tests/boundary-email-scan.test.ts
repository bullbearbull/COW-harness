import { describe, expect, it } from "vitest";
import { type BoundaryConfig, checkBoundary, DEFAULT_BOUNDARY_ENABLED } from "../src/index.js";

// The former expression is retained here only as an independent oracle.
const OLD_EMAIL = /[A-Za-z0-9_.+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/g;
const OLD_MENTION = /@([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))/g;
const cfg: BoundaryConfig = {
  enabled: DEFAULT_BOUNDARY_ENABLED,
  issueKeyPrefixes: [],
  boardUrls: [],
  internalNames: [],
  personNames: [],
  allowedSnippets: [],
};

function oracle(raw: string) {
  const text = raw.normalize("NFC");
  const ignore = new Set<number>();
  let open = false;
  let offset = 0;
  for (const line of text.split("\n")) {
    const fence = /^\s*```/.test(line);
    if (fence || open) {
      for (let i = offset; i <= offset + line.length; i++) ignore.add(i);
    }
    if (fence) open = !open;
    offset += line.length + 1;
  }
  for (const pattern of [OLD_EMAIL, /`[^`]*`/g]) {
    for (const match of text.matchAll(pattern)) {
      for (let i = match.index; i < match.index + match[0].length; i++) ignore.add(i);
    }
  }
  return [...text.matchAll(OLD_MENTION)].flatMap((match) => {
    const start = match.index;
    const before = text[start - 1] ?? "";
    if (ignore.has(start) || /[A-Za-z0-9_.@/-]/.test(before)) return [];
    return [
      {
        category: "mention",
        start,
        end: start + match[0].length,
        line: text.slice(0, start).split("\n").length,
      },
    ];
  });
}

function actual(text: string) {
  const result = checkBoundary(text, "pr_body", cfg);
  return result.ok ? [] : result.findings;
}

const atoms = [
  "a@b.c",
  "x@y",
  "x@y.",
  "a@b.c@d.e",
  "@name",
  "@@",
  ".",
  "+",
  "-",
  "_",
  "`",
  "```",
  "\n",
  "\r\n",
  " ",
  "a",
  "@",
  "α",
  "☃",
  "💡",
  "\u00a0",
  "e\u0301",
];

function corpus() {
  let seed = 0x4b94e2d1;
  const pick = (max: number) => {
    seed = (Math.imul(seed, 1_664_525) + 1_013_904_223) >>> 0;
    return Math.floor((seed / 0x1_0000_0000) * max);
  };
  return Array.from({ length: 20_000 }, () =>
    Array.from({ length: 1 + pick(15) }, () => atoms[pick(atoms.length)]).join(""),
  );
}

describe("email scan", () => {
  it("preserves original mention findings and offsets across a fixed corpus", () => {
    for (const text of [...atoms, ...corpus()]) {
      expect(actual(text), JSON.stringify(text)).toEqual(oracle(text));
    }
  });

  it.each(["a", "a."])("handles small repeated %s text without a quadratic scan", (unit) => {
    const input = unit.repeat((32 * 1024) / unit.length);
    const start = performance.now();
    const findings = actual(input);
    const elapsed = performance.now() - start;
    expect(findings).toEqual([]);
    expect(elapsed).toBeLessThan(500);
  });

  it.each(["a", "a."])("handles 256 KiB repeated %s text within a generous bound", (unit) => {
    const input = unit.repeat((256 * 1024) / unit.length);
    const start = performance.now();
    const findings = actual(input);
    const elapsed = performance.now() - start;
    expect(findings).toEqual([]);
    expect(elapsed).toBeLessThan(3000);
  });
});
