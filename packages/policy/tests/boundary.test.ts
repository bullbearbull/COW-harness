import { describe, expect, it } from "vitest";

import type { BoundaryConfig, NameDetector } from "../src/index.js";
import { checkBoundary, DEFAULT_BOUNDARY_ENABLED, SCHEDULE_PATTERNS } from "../src/index.js";

function config(overrides: Partial<BoundaryConfig> = {}): BoundaryConfig {
  return {
    enabled: DEFAULT_BOUNDARY_ENABLED,
    issueKeyPrefixes: ["app"],
    boardUrls: ["https://board.example.test/"],
    internalNames: ["Acme Internal", "Widget"],
    personNames: ["Jane Roe", "Hong Gil Dong", "Al", "홍길동"],
    allowedSnippets: [],
    ...overrides,
  };
}

function allEnabled(overrides: Partial<BoundaryConfig> = {}): BoundaryConfig {
  return config({
    enabled: { ...DEFAULT_BOUNDARY_ENABLED, board_ref: true, schedule: true, signature: true },
    ...overrides,
  });
}

function categories(text: string, cfg: BoundaryConfig, detector?: NameDetector): string[] {
  const result = checkBoundary(text, "pr_body", cfg, detector);
  return result.ok ? [] : result.findings.map((finding) => finding.category);
}

describe("defaults", () => {
  it("enables only names and mentions", () => {
    expect(DEFAULT_BOUNDARY_ENABLED).toEqual({
      person_name: true,
      mention: true,
      internal_name: true,
      board_ref: false,
      schedule: false,
      signature: false,
    });
  });

  it("lets board references, schedules and signatures through by default", () => {
    for (const text of [
      "fixes APP-12",
      "https://board.example.test/issue/9",
      "ship on 2026-03-09",
      "next week",
      "-- \nbody",
    ]) {
      expect(checkBoundary(text, "pr_body", config())).toEqual({
        ok: true,
        nameCheck: "listed",
        nameCoverage: "list",
      });
    }
  });
});

describe("name check coverage", () => {
  it.each(["off", "listed", "detector"] as const)(
    "reports %s for both passing and denied text",
    (nameCheck) => {
      let calls = 0;
      const detector: NameDetector = () => {
        calls += 1;
        return [];
      };
      const cfg = config({
        enabled: { ...DEFAULT_BOUNDARY_ENABLED, person_name: nameCheck !== "off" },
        internalNames: ["internal-only"],
      });
      const selectedDetector = nameCheck === "listed" ? undefined : detector;
      const nameCoverage = nameCheck === "detector" ? "list_and_detector" : "list";

      expect(checkBoundary("plain text", "pr_body", cfg, selectedDetector)).toEqual({
        ok: true,
        nameCheck,
        nameCoverage,
      });
      expect(checkBoundary("internal-only", "pr_body", cfg, selectedDetector)).toMatchObject({
        ok: false,
        nameCheck,
        nameCoverage,
        findings: [{ category: "internal_name" }],
      });
      expect(calls).toBe(nameCheck === "detector" ? 2 : 0);
    },
  );
});

describe("person_name", () => {
  it("denies a listed person name", () => {
    expect(checkBoundary("Jane Roe opened it", "pr_body", config())).toMatchObject({
      ok: false,
      denial: { rule: "P5", code: "forbidden", retryable: false },
    });
  });

  it("passes text without names", () => {
    expect(checkBoundary("The Worker opened a pull request", "pr_body", config())).toEqual({
      ok: true,
      nameCheck: "listed",
      nameCoverage: "list",
    });
  });

  it("matches case-insensitively", () => {
    expect(categories("jane roe wrote it", config())).toEqual(["person_name"]);
  });

  it("does not match an ASCII name inside a longer word", () => {
    expect(categories("Also fine", config())).toEqual([]);
    expect(categories("Petals fall", config())).toEqual([]);
    expect(categories("Ask Al something", config())).toEqual(["person_name"]);
  });

  it("matches a Korean name with a trailing particle", () => {
    expect(categories("홍길동님이 고쳤다", config())).toEqual(["person_name"]);
  });

  it("keeps offsets valid when an earlier character lowercases to two characters", () => {
    // U+0130 lowercases to two code units; positions must still be original ones.
    expect(categories(`\u0130 Jane Roe`, config())).toEqual(["person_name"]);
    expect(categories("I Jane Roe", config())).toEqual(["person_name"]);
    const result = checkBoundary(`\u0130 Jane Roe`, "pr_body", config());
    if (result.ok) throw new Error("expected a denial");
    const finding = result.findings[0];
    expect([finding?.start, finding?.end]).toEqual([2, 10]);
  });

  it("ignores empty list entries", () => {
    expect(
      categories("anything at all", config({ personNames: [""], internalNames: [""] })),
    ).toEqual([]);
  });
});

describe("internal_name", () => {
  it("denies a listed internal name", () => {
    expect(categories("Deploy Acme Internal now", config())).toEqual(["internal_name"]);
  });

  it("passes when the toggle is off", () => {
    const off = config({ enabled: { ...DEFAULT_BOUNDARY_ENABLED, internal_name: false } });
    expect(categories("Deploy Acme Internal now", off)).toEqual([]);
  });
});

describe("mention", () => {
  it("denies an @name outside code", () => {
    expect(checkBoundary("cc @someone please", "pr_body", config())).toMatchObject({
      ok: false,
      denial: { code: "forbidden" },
    });
  });

  it("denies @scope/name outside code", () => {
    expect(categories("use @types/express here", config())).toEqual(["mention"]);
  });

  it("denies a mention at the start of a line", () => {
    expect(categories("@someone opened it", config())).toEqual(["mention"]);
  });

  it("passes an email address", () => {
    expect(checkBoundary("mail user@example.com", "pr_body", config())).toEqual({
      ok: true,
      nameCheck: "listed",
      nameCoverage: "list",
    });
  });

  it("passes a plus-address email whose domain looks like a mention", () => {
    expect(checkBoundary("mail dev+@example.com", "pr_body", config())).toEqual({
      ok: true,
      nameCheck: "listed",
      nameCoverage: "list",
    });
  });

  it("still denies a standalone @example", () => {
    expect(categories("ping @example now", config())).toEqual(["mention"]);
  });

  it("passes inline code", () => {
    expect(checkBoundary("install `@types/node` first", "pr_body", config())).toEqual({
      ok: true,
      nameCheck: "listed",
      nameCoverage: "list",
    });
  });

  it("passes a mention inside a code fence", () => {
    expect(checkBoundary("```\n@x\n```", "pr_body", config())).toEqual({
      ok: true,
      nameCheck: "listed",
      nameCoverage: "list",
    });
    expect(
      checkBoundary("intro\n```ts\nexport const a = '@x';\n```\nafter", "commit_message", config()),
    ).toEqual({ ok: true, nameCheck: "listed", nameCoverage: "list" });
  });

  it("denies a mention after a closed fence", () => {
    expect(categories("```\ncode\n```\nping @someone", config())).toEqual(["mention"]);
  });

  it("applies to branch names and commit messages", () => {
    for (const kind of ["branch_name", "commit_message"] as const) {
      expect(checkBoundary("feat @someone", kind, config())).toMatchObject({ ok: false });
    }
  });
});

describe("board_ref", () => {
  it("reports NFC source URL ranges and line numbers after Unicode lowercase expansion", () => {
    const urls = ["HTTPS://BOARD.EXAMPLE.TEST/ISSUE/", "https://board-other.example.test/İ"];
    const text = `intro\n${"İ".repeat(64)}\n${urls[0]}\nseparator\n${urls[1]}`;
    const result = checkBoundary(
      text,
      "pr_body",
      allEnabled({ boardUrls: ["https://board.example.test/issue/", urls[1] ?? ""] }),
    );
    expect(result).toMatchObject({
      ok: false,
      denial: {
        rule: "P5",
        code: "forbidden",
        retryable: false,
        message: "The text contains a forbidden board_ref on line 3.",
      },
    });
    if (result.ok) throw new Error("expected a denial");
    expect(
      result.findings.map(({ category, start, end, line }) => ({
        category,
        start,
        end,
        line,
        excerpt: text.slice(start, end),
      })),
    ).toEqual(
      urls.map((url, index) => ({
        category: "board_ref",
        start: text.indexOf(url),
        end: text.indexOf(url) + url.length,
        line: index === 0 ? 3 : 5,
        excerpt: url,
      })),
    );
  });

  it("denies issue keys case-insensitively", () => {
    expect(categories("fixes APP-12", allEnabled())).toEqual(["board_ref"]);
    expect(categories("fixes app-12", allEnabled())).toEqual(["board_ref"]);
  });

  it("denies a branch name that carries the issue key", () => {
    expect(checkBoundary("feat-app-12", "branch_name", allEnabled())).toMatchObject({
      ok: false,
      denial: { code: "invalid_input" },
    });
  });

  it("denies a board URL", () => {
    expect(categories("see https://board.example.test/issue/12", allEnabled())).toEqual([
      "board_ref",
    ]);
  });

  it("passes text without board references", () => {
    expect(checkBoundary("fixes the parser", "pr_body", allEnabled())).toEqual({
      ok: true,
      nameCheck: "listed",
      nameCoverage: "list",
    });
  });
});

describe("schedule", () => {
  const samples = [
    "on 2026-03-09",
    "on Mar 9",
    "on September 2",
    "in Q3 2026",
    "3월 9일 배포",
    "deadline soon",
    "see ETA",
    "tomorrow",
    "next week",
    "next month",
    "마감",
    "내일",
    "다음 주",
    "다음 달",
  ];

  it("denies every schedule shape", () => {
    for (const text of samples) expect(categories(text, allEnabled())).toContain("schedule");
  });

  it("exports the patterns", () => {
    expect(SCHEDULE_PATTERNS.length).toBeGreaterThan(0);
    expect(SCHEDULE_PATTERNS.every((pattern) => pattern instanceof RegExp)).toBe(true);
  });

  it("passes ordinary text", () => {
    expect(checkBoundary("fix the parser and add tests", "pr_body", allEnabled())).toEqual({
      ok: true,
      nameCheck: "listed",
      nameCoverage: "list",
    });
  });
});

describe("signature", () => {
  const samples = [
    "-- \nbody",
    "text\n-- ",
    "text\n— sent from a phone",
    "text\n– dash",
    "text\n-- two dashes",
    "text\nSigned-off-by: A",
    "text\nsigned-off-by: A",
    "text\nCo-authored-by: A",
    "text\nRegards,",
    "text\nBest regards,",
    "text\nThanks,",
    "text\nCheers,",
  ];

  it("denies every signature shape", () => {
    for (const text of samples) expect(categories(text, allEnabled())).toContain("signature");
  });

  it("passes text with dashes inside a line", () => {
    expect(checkBoundary("use a --flag or a -x flag", "pr_body", allEnabled())).toEqual({
      ok: true,
      nameCheck: "listed",
      nameCoverage: "list",
    });
  });

  it("does not treat a markdown horizontal rule as a signature", () => {
    for (const text of ["---", "----", "before\n---\nafter", "before\n-----   "]) {
      expect(checkBoundary(text, "pr_body", allEnabled())).toEqual({
        ok: true,
        nameCheck: "listed",
        nameCoverage: "list",
      });
    }
  });

  it("denies a dash prefix followed by text", () => {
    expect(categories("text\n-- Jane Roe", allEnabled())).toContain("signature");
  });
});

describe("detector", () => {
  it("reports a candidate that is not in the lists as unknown_name", () => {
    const detector: NameDetector = () => [{ start: 0, end: 7 }];
    expect(categories("Kimberl welcomes you", config(), detector)).toEqual(["unknown_name"]);
  });

  it("does not repeat a listed person name as unknown", () => {
    const detector: NameDetector = () => [{ start: 0, end: 8 }];
    expect(categories("Jane Roe opened it", config(), detector)).toEqual(["person_name"]);
  });

  it("does not report overlaps with an internal name", () => {
    const detector: NameDetector = () => [{ start: 0, end: 13 }];
    expect(categories("Acme Internal repo", config(), detector)).toEqual(["internal_name"]);
  });

  it("does not report unknown_name over a listed name of a disabled category", () => {
    const detector: NameDetector = (text) => {
      const at = text.indexOf("Bob");
      return at === -1 ? [{ start: 0, end: 13 }] : [{ start: at, end: at + 3 }];
    };
    const off = config({
      enabled: { ...DEFAULT_BOUNDARY_ENABLED, internal_name: false },
    });
    // person_name stays on so the detector runs; the listed internal name is
    // suppressed even though its own category is off.
    expect(categories("Acme Internal repo", off, detector)).toEqual([]);
    expect(categories("Bob reviewed it", off, detector)).toEqual(["unknown_name"]);
  });

  it("does not exempt a candidate that only overlaps a listed name", () => {
    // The candidate spans [0, 8) and the listed name only covers its start.
    const detector: NameDetector = () => [{ start: 0, end: 8 }];
    const cfg = config({
      internalNames: ["Al"],
      personNames: [],
      enabled: { ...DEFAULT_BOUNDARY_ENABLED, internal_name: false },
    });
    expect(categories("Al Smith waves", cfg, detector)).toEqual(["unknown_name"]);
  });

  it("exempts a candidate that returns a listed name", () => {
    const text = "the Al robot";
    const at = text.indexOf("Al");
    const detector: NameDetector = () => [{ start: at, end: at + 2 }];
    const cfg = config({ internalNames: ["Al"], personNames: [] });
    expect(categories(text, cfg, detector)).toEqual(["internal_name"]);
  });

  it("is not called when person_name is disabled", () => {
    let calls = 0;
    const detector: NameDetector = () => {
      calls += 1;
      return [{ start: 0, end: 3 }];
    };
    const off = config({ enabled: { ...DEFAULT_BOUNDARY_ENABLED, person_name: false } });
    expect(categories("Kim", off, detector)).toEqual([]);
    expect(calls).toBe(0);
  });

  it("is not called when no detector is given", () => {
    expect(categories("Kimberl welcomes you", config())).toEqual([]);
  });

  it("finds a name that follows a rejected in-word occurrence", () => {
    const cfg = config({ internalNames: ["Bora Bora"], personNames: [] });
    const result = checkBoundary("xBora Bora Bora", "pr_body", cfg);
    if (result.ok) throw new Error("expected a denial");
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]).toMatchObject({ category: "internal_name", start: 6, end: 15 });
  });

  it("still rejects a standalone listed name", () => {
    const cfg = config({ internalNames: ["Bora Bora"], personNames: [] });
    const result = checkBoundary("Bora Bora", "pr_body", cfg);
    if (result.ok) throw new Error("expected a denial");
    expect(result.findings[0]).toMatchObject({ category: "internal_name", start: 0, end: 9 });
  });

  it("does not report a name that only occurs inside a longer word", () => {
    const cfg = config({ internalNames: ["Bora Bora"], personNames: [] });
    expect(categories("xBora Borax", cfg)).toEqual([]);
  });
});

describe("kind, snippets and message", () => {
  it("uses invalid_input for branch names and forbidden otherwise", () => {
    expect(checkBoundary("fix APP-12", "branch_name", allEnabled())).toMatchObject({
      denial: { code: "invalid_input" },
    });
    for (const kind of ["pr_title", "pr_body", "pr_comment", "commit_message"] as const) {
      expect(checkBoundary("fix APP-12", kind, allEnabled())).toMatchObject({
        denial: { code: "forbidden" },
      });
    }
  });

  it("lets allowed snippets through", () => {
    const cfg = allEnabled({ allowedSnippets: ["APP-12"] });
    expect(checkBoundary("fixes APP-12", "pr_body", cfg)).toEqual({
      ok: true,
      nameCheck: "listed",
      nameCoverage: "list",
    });
  });

  it("normalizes to NFC and keeps snippet offsets on the transformed text", () => {
    // A decomposed Korean name is the same name after normalization.
    const decomposed = "홍길동".normalize("NFD");
    expect(categories(`assign ${decomposed}`, config())).toEqual(["person_name"]);

    const text = "APP-12 then Jane Roe";
    const cfg = config({ allowedSnippets: ["APP-12"] });
    const result = checkBoundary(text, "pr_body", cfg);
    if (result.ok) throw new Error("expected a denial");
    const finding = result.findings[0];
    expect(text.slice(finding?.start, finding?.end)).toBe("Jane Roe");
  });

  it("keeps offsets and lines on the normalized text", () => {
    const result = checkBoundary("first line\nneeds Docker @someone", "pr_body", config());
    if (result.ok) throw new Error("expected a denial");
    const finding = result.findings.find((item) => item.category === "mention");
    expect(finding).toBeDefined();
    expect(finding?.line).toBe(2);
    expect("first line\nneeds Docker @someone".slice(finding?.start, finding?.end)).toBe(
      "@someone",
    );
  });

  it("reports the line of the finding", () => {
    const result = checkBoundary("one\ntwo\nthree\nJane Roe", "pr_body", config());
    if (result.ok) throw new Error("expected a denial");
    expect(result.findings[0]?.line).toBe(4);
  });

  it("never puts the offending text in the message", () => {
    const result = checkBoundary(
      "please ask Jane Roe about 2026-03-09 @someone",
      "pr_body",
      allEnabled(),
    );
    if (result.ok) throw new Error("expected a denial");
    expect(result.denial.message).not.toContain("Jane Roe");
    expect(result.denial.message).not.toContain("2026-03-09");
    expect(result.denial.message).not.toContain("@someone");
    expect(result.denial.message).toMatch(/line \d+/);
  });
});
