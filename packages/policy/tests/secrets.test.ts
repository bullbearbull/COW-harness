import { describe, expect, it } from "vitest";

import {
  checkSecrets,
  ENTROPY_BASE64_MIN_LENGTH,
  ENTROPY_BASE64_THRESHOLD,
  ENTROPY_HEX_MIN_LENGTH,
  ENTROPY_HEX_THRESHOLD,
  redactSecrets,
  scanSecrets,
} from "../src/index.js";
import { scanSecrets as scanLegacySecrets } from "./fixtures/legacy-secrets.js";

// Fake values are built by concatenation so that no scanner, hook or reviewer
// mistakes them for live credentials.
// biome-ignore-start lint/style/useTemplate: concatenation keeps each fake value out of plain text.
const GITHUB_TOKEN = "ghp" + "_" + "a1B2".repeat(9);
const GITHUB_PAT = "github" + "_pat_" + "Ab1".repeat(8);
const ANTHROPIC_KEY = "sk-ant-" + "api03-abcDEF123456789012345";
const OPENAI_KEY = "sk-proj-" + "abcDEF1234567890abcdefGHIJ";
const AWS_KEY = "AKIA" + "ABCDEFGHIJKLMNOP";
const SLACK_TOKEN = "xo" + "xb-" + "1234567890-abcdef";
const GOOGLE_KEY = "AIza" + "ZXhhbXBsZS1nb29nbGUtYXBpLWtleS1wbGFjZWhvbGRlcg";
const LINEAR_KEY = "lin" + "_api_" + "Ab1".repeat(11);
// biome-ignore-end lint/style/useTemplate: end of fake values.
const PRIVATE_KEY = "-----BEGIN RSA PRIVATE KEY-----\nMIIabc\n-----END RSA PRIVATE KEY-----";
const JWT = [
  "eyJ" + "hbGciOiJIUzI1NiJ9",
  "eyJzdWIiOiIxMjM0NTY3ODkwIn0",
  "dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U",
].join(".");
const URL_CREDENTIAL = "https://user:" + "hunter2pass" + "@example.test/repo";
const ASSIGNMENT = "password=" + "abc12345XYZ";
const HIGH_ENTROPY = "Xk9mP2vQ8nR4tW7yZ1bC5dF3gH6jK0";
const HEX_40 = "0123456789abcdef0123456789abcdef01234567";
const HEX_64 = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

describe("scanSecrets formats", () => {
  const cases: [string, string][] = [
    ["github_token", GITHUB_TOKEN],
    ["github_token", GITHUB_PAT],
    ["anthropic_key", ANTHROPIC_KEY],
    ["openai_key", OPENAI_KEY],
    ["aws_access_key", AWS_KEY],
    ["slack_token", SLACK_TOKEN],
    ["google_api_key", GOOGLE_KEY],
    ["linear_api_key", LINEAR_KEY],
    ["private_key", PRIVATE_KEY],
    ["jwt", JWT],
    ["url_credentials", URL_CREDENTIAL],
    ["assignment", ASSIGNMENT],
    ["high_entropy", HIGH_ENTROPY],
  ];

  it.each(cases)("finds %s", (kind, text) => {
    expect(scanSecrets(text).map((finding) => finding.kind)).toContain(kind);
  });

  it("denies with rule P6 and the finding only", () => {
    const result = checkSecrets(`token is ${GITHUB_TOKEN} here`);
    expect(result).toMatchObject({
      ok: false,
      denial: { rule: "P6", code: "forbidden", retryable: false },
    });
    if (result.ok) throw new Error("expected a denial");
    expect(result.denial.message).not.toContain(GITHUB_TOKEN);
    expect(result.denial.message).toMatch(/line 1/);
  });

  it("passes text with no secret", () => {
    expect(checkSecrets("fix the parser and add tests")).toEqual({ ok: true });
    expect(scanSecrets("fix the parser and add tests")).toEqual([]);
  });

  it("exports the entropy constants", () => {
    expect(ENTROPY_BASE64_MIN_LENGTH).toBe(20);
    expect(ENTROPY_BASE64_THRESHOLD).toBe(4.5);
    expect(ENTROPY_HEX_MIN_LENGTH).toBe(32);
    expect(ENTROPY_HEX_THRESHOLD).toBe(3.0);
  });
});

describe("scanSecrets assignments", () => {
  it("ignores a variable reference", () => {
    // biome-ignore lint/suspicious/noTemplateCurlyInString: the literal placeholder is the point.
    expect(scanSecrets("password=${DB_PASS}")).toEqual([]);
  });

  it("ignores a value that has only letters or only digits", () => {
    expect(scanSecrets("token=abcdefghijklmnop")).toEqual([]);
    expect(scanSecrets("token=1234567890123456")).toEqual([]);
  });

  it("ignores dotted code after a key", () => {
    expect(scanSecrets("token: options.value")).toEqual([]);
  });

  it("finds a quoted value", () => {
    expect(scanSecrets("  api_key: 'a1B2c3D4e5F6g7H8'")[0]?.kind).toBe("assignment");
  });
});

describe("scanSecrets high entropy exclusions", () => {
  it("lets git shas through", () => {
    expect(scanSecrets(HEX_40)).toEqual([]);
    expect(scanSecrets(HEX_64)).toEqual([]);
  });

  it("lets a protocol id through", () => {
    expect(scanSecrets("prj_01JF3Q2A4B5C6D7E8F9G0H1J2K")).toEqual([]);
  });

  it("lets an integrity value through", () => {
    expect(scanSecrets("sha512-" + "Ab1cD2eF3gH4iJ5kL6mN7oP8qR9sT0uV1wX")).toEqual([]);
  });

  it("lets a UUID through", () => {
    expect(scanSecrets("550e8400-e29b-41d4-a716-446655440000")).toEqual([]);
  });

  it("lets a lowercase-only alphabet string through", () => {
    expect(scanSecrets("abcdefghijklmnopqrstuvwxyz")).toEqual([]);
  });

  it("lets a sha in a repository blob path through", () => {
    const url = `https://github.com/org/repo/blob/${HEX_40}/packages/a/src/b.ts`;
    expect(scanSecrets(url)).toEqual([]);
  });

  it("still finds a secret in the query string of a URL", () => {
    expect(scanSecrets(`https://example.test/cb?token=${HIGH_ENTROPY}`)[0]?.kind).toBe(
      "assignment",
    );
  });

  it("lets a commit URL with an uppercase org and repo path through", () => {
    const url = `https://github.com/MyOrg/Repo/commit/${HEX_40}`;
    expect(scanSecrets(url)).toEqual([]);
  });

  it("lets a pull request files URL followed by a sha through", () => {
    const url = `https://github.com/MyOrg/Repo/pull/8/files/${HEX_40}`;
    expect(scanSecrets(url)).toEqual([]);
  });

  it("reports only the high-entropy path piece, not the whole chunk", () => {
    const url = `https://github.com/MyOrg/Repo/blob/main/${HIGH_ENTROPY}`;
    const findings = scanSecrets(url);
    expect(findings).toHaveLength(1);
    const finding = findings[0];
    expect(finding?.kind).toBe("high_entropy");
    expect(url.slice(finding?.start, finding?.end)).toBe(HIGH_ENTROPY);
  });

  it("finds a hex value that is not a sha and is random enough", () => {
    const hex = "a3f5c91e7b2d4860f1e9a4c7b3d82f60";
    expect(scanSecrets(hex)[0]?.kind).toBe("high_entropy");
  });
});

describe("scanSecrets ordering and redaction", () => {
  it("sorts findings by start", () => {
    const text = `${GITHUB_TOKEN} and ${ANTHROPIC_KEY}`;
    const findings = scanSecrets(text);
    expect(findings).toHaveLength(2);
    expect(findings[0]?.start).toBeLessThan(findings[1]?.start ?? 0);
  });

  it("reports the line of each finding", () => {
    const findings = scanSecrets(`first\nsecond ${AWS_KEY}\n`);
    expect(findings[0]?.line).toBe(2);
  });

  it("replaces values with <SECRET> and keeps no original value", () => {
    const text = `a=${GITHUB_TOKEN}\nb=${AWS_KEY}\nc: ${HIGH_ENTROPY}`;
    const result = redactSecrets(text);
    expect(result.text).toBe("a=<SECRET>\nb=<SECRET>\nc: <SECRET>");
    for (const value of [GITHUB_TOKEN, AWS_KEY, HIGH_ENTROPY]) {
      expect(result.text).not.toContain(value);
    }
  });

  it("redacts the password, not an identical username, in a URL", () => {
    const value = "same" + "Cred" + "99";
    const text = "https://" + value + ":" + value + "@example.test/repo";
    const result = redactSecrets(text);
    expect(result.text).toBe("https://" + value + ":<SECRET>@example.test/repo");
    expect(result.text).not.toContain(":" + value + "@");
    const finding = result.findings[0];
    expect(finding?.kind).toBe("url_credentials");
    expect(text.slice(finding?.start, finding?.end)).toBe(value);
  });

  it("masks the whole password when a known format overlaps its start", () => {
    const start = "AKIA" + "ABCDEFGHIJKLMNOP";
    const tail = "Tq6wE9rT3yU7iO1pA5sD";
    const text = "https://user:" + start + tail + "@example.test/repo";
    const result = redactSecrets(text);
    expect(result.text).toBe("https://user:<SECRET>@example.test/repo");
    expect(result.text).not.toContain(tail);
    expect(result.text).not.toContain(start);
  });

  it("keeps findings that only touch separate", () => {
    // Two known tokens that touch are two spans, not one merged span.
    const text = `${AWS_KEY}${GITHUB_TOKEN}`;
    const findings = scanSecrets(text);
    expect(findings.map((finding) => finding.kind)).toEqual(["aws_access_key", "github_token"]);
    const [first, second] = findings;
    expect(first?.end).toBe((first?.start ?? 0) + AWS_KEY.length);
    expect(first?.end).toBe(second?.start);
    expect(redactSecrets(text).text).toBe("<SECRET><SECRET>");
  });

  it("keeps findings free of values", () => {
    const text = `x ${GITHUB_TOKEN}`;
    const result = checkSecrets(text);
    if (result.ok) throw new Error("expected a denial");
    const serialized = JSON.stringify(result.findings) + result.denial.message;
    expect(serialized).not.toContain(GITHUB_TOKEN);
  });
});

describe("scanSecrets partial overlap with a known format", () => {
  // biome-ignore-start lint/style/useTemplate: keep the synthetic overlap fixtures split into fragments.
  const tail = "Tq6wE9rT3yU7iO" + "1pA5sDgH8jK0mN2";
  const head = "Zx7Lm2Np8Qr4St6" + "Uv0WaYb3Cd5Ef7G";
  // biome-ignore-end lint/style/useTemplate: end of fake values.

  it("redacts a high-entropy tail that follows an AWS key", () => {
    const text = AWS_KEY + tail;
    const result = redactSecrets(text);
    // Touching findings stay separate spans, so each gets its own marker.
    expect(result.text).toBe("<SECRET><SECRET>");
    expect(result.text).not.toContain(tail);
    const entropy = result.findings.find((finding) => finding.kind === "high_entropy");
    expect(entropy?.start).toBe(AWS_KEY.length);
    expect(entropy?.end).toBe(text.length);
    expect(text.slice(entropy?.start, entropy?.end)).toBe(tail);
  });

  it("redacts a high-entropy head that comes right before an AWS key", () => {
    const text = head + AWS_KEY;
    const result = redactSecrets(text);
    expect(result.text).toBe("<SECRET><SECRET>");
    expect(result.text).not.toContain(head);
    const entropy = result.findings.find((finding) => finding.kind === "high_entropy");
    expect(entropy?.start).toBe(0);
    expect(entropy?.end).toBe(head.length);
    expect(text.slice(entropy?.start, entropy?.end)).toBe(head);
  });

  it("adds no extra finding when the leftover sub-range is too short or not random", () => {
    const text = AWS_KEY + "_backup";
    const findings = scanSecrets(text);
    expect(findings.map((finding) => finding.kind)).toEqual(["aws_access_key"]);
    expect(findings[0]?.start).toBe(0);
    expect(findings[0]?.end).toBe(AWS_KEY.length);
  });
});

describe("scanSecrets indexed ranges", () => {
  it("preserves the legacy result on seeded inputs, including nested URL candidates and crossing spans", () => {
    let state = 0x54c8fba1;
    const next = (size: number) => {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      return (state >>> 8) % size;
    };
    const glyphs = "abcdefghijklmnopABCDEFGHJKNOPQRSTUV0123456789-_";
    const entropy = () => {
      let result = "";
      const length = 6 + next(60);
      for (let index = 0; index < length; index += 1) result += glyphs[next(glyphs.length)];
      return result;
    };
    const parts = [
      () => GITHUB_TOKEN,
      () => ANTHROPIC_KEY,
      () => OPENAI_KEY,
      () => URL_CREDENTIAL,
      () => HIGH_ENTROPY,
      () => PRIVATE_KEY,
      () => ASSIGNMENT,
      () => `password=${OPENAI_KEY}!${entropy()}`,
      () => `apiKey: ${GITHUB_TOKEN}${entropy()}`,
      () =>
        `http://example.test/${entropy()}/nested+http://host.test/${entropy()}/${GITHUB_TOKEN}?${entropy()}`,
      () => `HTTPS://outer.test//${entropy()}+http://inner.test/${entropy()}?${entropy()}`,
      () => `scheme://user:${GITHUB_TOKEN}@example.test/${entropy()}`,
      () => entropy(),
      () => "plain text",
      () => ":// user:pw@ HTTP://user:pw@host",
      () => "1.2http://user:pw@host 12.34://user:pw@host",
      () => "eyJaaaaaaaa.bbbbbbbb eyJaaaaaaaa.bbbbbbbb.cccccccc",
      () => "eyJaaaaaaaa.bbbbbbbb.cccccccc.dddddddd",
      () => "eyJaaaaaaaaeyJdddddddd.bbbbbbbb eyJaaaaaaaa.bbbbbbbb.cccccccc",
    ];
    const separators = ["", " ", " : ", "\n", "\r\n", ",", "/", "🍃", "?"];
    const inputs = [
      `password=${ANTHROPIC_KEY}!${GITHUB_TOKEN}!${OPENAI_KEY}\n${SLACK_TOKEN}`,
      `scheme://user:${GITHUB_TOKEN}@example.test/${HIGH_ENTROPY}\n${AWS_KEY}${GOOGLE_KEY}`,
    ];
    for (let collection = 0; collection < 400; collection += 1) {
      let input = "";
      const length = 3 + next(32);
      for (let index = 0; index < length; index += 1) {
        input +=
          (parts[next(parts.length)]?.() ?? "") + (separators[next(separators.length)] ?? "");
      }
      inputs.push(input);
    }
    for (const input of inputs) {
      expect(JSON.stringify(scanSecrets(input))).toBe(JSON.stringify(scanLegacySecrets(input)));
    }
  });

  it("scans thousands of overlapping inline values within a generous time bound", () => {
    const count = 12_000;
    const prefix = "password=";
    const suffix = "!synthetic42";
    const credential = OPENAI_KEY + suffix;
    const line = `${prefix}${credential}\n`;
    const started = performance.now();
    const findings = scanSecrets(line.repeat(count));
    const elapsed = performance.now() - started;
    expect(findings).toHaveLength(count);
    expect(findings[0]).toEqual({
      kind: "openai_key",
      start: prefix.length,
      end: prefix.length + credential.length,
      line: 1,
    });
    const finalStart = (count - 1) * line.length + prefix.length;
    expect(findings.at(-1)).toEqual({
      kind: "openai_key",
      start: finalStart,
      end: finalStart + credential.length,
      line: count,
    });
    expect(elapsed).toBeLessThan(2_500);
  });
});

it.each(["separate", "nested"] as const)("limits scanning work across %s URL pieces", (kind) => {
  const count = 12_000;
  const piece = `https://example.test/plain/${HIGH_ENTROPY}/stable`;
  const separator = kind === "nested" ? "/" : "\n";
  const sample = Array(35).fill(piece).join(separator);
  expect(JSON.stringify(scanSecrets(sample))).toBe(JSON.stringify(scanLegacySecrets(sample)));
  const text = Array(count).fill(piece).join(separator);
  const start = performance.now();
  const findings = scanSecrets(text);
  const elapsed = performance.now() - start;
  expect(findings).toHaveLength(count);
  expect(findings.at(-1)).toMatchObject({
    kind: "high_entropy",
    line: kind === "nested" ? 1 : count,
  });
  expect(elapsed).toBeLessThan(2_500);
});

describe("stateless installation token masking", () => {
  const prefix = ["ghs", "1234567", ""].join("_");
  const token =
    prefix + [["eyJ", "H".repeat(29)].join(""), "p".repeat(134), "s".repeat(340)].join(".");

  const oldToken = ["ghp", "a1B2".repeat(9)].join("_");
  it.each(
    ["x", "9", "_", "-", "prefix_", oldToken].flatMap((before) =>
      ["", "_", ".", "/"].map((after) => [before, after] as const),
    ),
  )("masks the whole adjacent installation token (%j … %j)", (before, after) => {
    const { findings } = redactSecrets(before + token + after);
    expect(
      findings.some(
        ({ start, end }) => start <= before.length && end >= before.length + token.length,
      ),
    ).toBe(true);
  });

  it("retains the full mask when an OpenAI-shaped key touches an installation token", () => {
    expect(redactSecrets(["sk", "a".repeat(21)].join("-") + token).text).toBe("<SECRET>");
  });

  it.each([
    ["", ""],
    ["a token ", " in a sentence"],
    ["the trailing token ", ""],
    ["before ", ", next"],
    ["https://x-access-token:", "@example.test/repo"],
    ["token=", ""],
    ["Authorization: Bearer ", ""],
  ])("redacts the entire credential with prefix %j and suffix %j", (before, after) => {
    const input = before + token + after;
    expect(redactSecrets(input).text).toBe([before, "<SECRET>", after].join(""));
    expect(checkSecrets(input).ok).toBe(false);
  });

  it.each(["ghp", "gho", "ghu", "ghs", "ghr"])("preserves detection for %s", (kind) => {
    const old = [kind, "a1B2".repeat(9)].join("_");
    expect(scanSecrets(old)).toEqual(scanLegacySecrets(old));
    expect(redactSecrets(old).text).toBe("<SECRET>");
  });

  it.each(["example", "eyJabcdefghijk"])("does not match a short lookalike %s", (suffix) => {
    const input = ["ghs", "123", suffix].join("_");
    expect(scanSecrets(input)).toEqual([]);
  });

  it("bounds full scanning of a 256 KiB GitHub prefix-only input", () => {
    const prefixOnly = ["ghs", "1", "eyJaaaaaaaa"].join("_");
    const input = prefixOnly
      .repeat(Math.ceil((256 * 1024) / prefixOnly.length))
      .slice(0, 256 * 1024);
    const start = performance.now();
    expect(scanSecrets(input).some((finding) => finding.kind === "github_token")).toBe(false);
    const duration = performance.now() - start;
    expect(duration).toBeLessThan(1_500);
  });
});

it.each([
  ["lowercase", "a"],
  ["lowercase hex", "0123456789abcdef"],
  ["base64", "AbcDef456+/Z"],
  ["JWT prefix", "eyJaaaaaaaa"],
  ["URL delimiter", "a://"],
])("bounds full scanning of 1 MiB of %s", (_name, unit) => {
  const size = 1024 * 1024;
  const input = unit.repeat(Math.ceil(size / unit.length)).slice(0, size);
  const started = performance.now();
  scanSecrets(input);
  expect(performance.now() - started).toBeLessThan(3_000);
});
