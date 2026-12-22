import { generateKeyPairSync, verify } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspect } from "node:util";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { githubAppTokenIssuer } from "../src/repositories/github-app-auth.js";
import { isReservedServerSecretEnv } from "../src/settings.js";

const now = Date.parse("2026-12-22T00:00:00Z");
const key = generateKeyPairSync("rsa", { modulusLength: 2048 });
let dir: string;
const env: Record<string, string> = {
  COW_GITHUB_APP_ID: "12",
  COW_GITHUB_APP_INSTALLATION_ID: "34",
  COW_GITHUB_APP_REPOSITORY_ID: "56",
};
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "app-auth-"));
  env.COW_GITHUB_APP_PRIVATE_KEY_FILE = join(dir, "key.pem");
  await writeFile(
    env.COW_GITHUB_APP_PRIVATE_KEY_FILE,
    key.privateKey.export({ type: "pkcs1", format: "pem" }),
    { mode: 0o600 },
  );
});
afterAll(async () => rm(dir, { force: true, recursive: true }));

const result = (fields: object = {}) => ({
  token: "t".repeat(520),
  repositories: [{ id: 56 }],
  permissions: { contents: "write", metadata: "read" },
  expires_at: new Date(now + 3600_000).toISOString(),
  ...fields,
});
const reply = (fields: object = {}) => Response.json(result(fields), { status: 201 });

it("does not issue when disabled; validates and reserves every setting", () => {
  const fetcher = vi.fn();
  expect(githubAppTokenIssuer({}, fetcher)).toBeUndefined();
  expect(fetcher).not.toHaveBeenCalled();
  for (const setting of Object.keys(env)) {
    expect(isReservedServerSecretEnv(setting.toLowerCase())).toBe(true);
    expect(() => githubAppTokenIssuer({ ...env, [setting]: "" }, fetcher)).toThrow(
      "invalid_config",
    );
  }
  for (const value of [
    "http://example.org",
    "https://user@example.org",
    "https://example.org?a",
    "https://example.org/#x",
  ]) {
    expect(() => githubAppTokenIssuer({ ...env, COW_GITHUB_API_URL: value }, fetcher)).toThrow(
      "invalid_config",
    );
  }
});

it.each(["push", "pull_request"] as const)(
  "signs and scopes %s, using private one-shot token",
  async (purpose) => {
    const permission = purpose === "push" ? "contents" : "pull_requests";
    const token = purpose === "push" ? "t".repeat(520) : "s".repeat(40);
    const fetcher = vi.fn<typeof fetch>(async () =>
      reply({ token, permissions: { [permission]: "write" } }),
    );
    const issue = githubAppTokenIssuer(
      { ...env, COW_GITHUB_API_URL: "https://example.org/api/v3/" },
      fetcher,
      () => now,
    );
    const credential = await issue?.(purpose);
    expect(fetcher).toHaveBeenCalledTimes(1);
    const [url, options] = fetcher.mock.calls[0] ?? [];
    expect(url).toBe("https://example.org/api/v3/app/installations/34/access_tokens");
    expect(options?.redirect).toBe("manual");
    expect(new Headers(options?.headers).get("x-github-api-version")).toBe("2022-11-28");
    expect(new Headers(options?.headers).get("user-agent")).toBe("cow-harness");
    expect(JSON.parse(String(options?.body))).toEqual({
      repository_ids: [56],
      permissions: { [permission]: "write" },
    });
    const bearer = new Headers(options?.headers).get("authorization")?.replace("Bearer ", "") ?? "";
    const [header, payload, signature] = bearer.split(".");
    expect(JSON.parse(Buffer.from(header ?? "", "base64url").toString())).toMatchObject({
      alg: "RS256",
    });
    expect(JSON.parse(Buffer.from(payload ?? "", "base64url").toString())).toEqual({
      iss: "12",
      iat: now / 1000 - 60,
      exp: now / 1000 + 540,
    });
    expect(
      verify(
        "RSA-SHA256",
        Buffer.from(`${header}.${payload}`),
        key.publicKey,
        Buffer.from(signature ?? "", "base64url"),
      ),
    ).toBe(true);
    for (const repr of [JSON.stringify(credential), inspect(credential, { showHidden: true })]) {
      expect(repr).not.toContain(token);
      expect(repr).not.toContain(bearer);
      expect(repr).not.toContain(dir);
    }
    expect(credential?.take()).toBe(token);
    expect(credential?.take()).toBeUndefined();
    await issue?.(purpose);
    expect(fetcher).toHaveBeenCalledTimes(2);
  },
);

it.each([
  { repositories: [{ id: 57 }] },
  { repositories: [{ id: 56 }, { id: 57 }] },
  { permissions: { contents: "write", metadata: "write" } },
  { permissions: { contents: "write", issues: "read" } },
  { permissions: { contents: "read" } },
  { expires_at: new Date(now - 1).toISOString() },
  { expires_at: new Date(now + 3900_001).toISOString() },
  { token: "" },
  { token: "a\nb" },
  { token: "x".repeat(8193) },
])("rejects untrusted responses without releasing contents", async (fields) => {
  const fetcher = vi.fn<typeof fetch>(async () => reply(fields));
  await expect(githubAppTokenIssuer(env, fetcher, () => now)?.("push")).rejects.toThrow(
    /^invalid_response$/,
  );
  expect(fetcher).toHaveBeenCalledTimes(1);
});

it.each([
  [401, "unauthorized"],
  [403, "forbidden"],
  [404, "not_found"],
  [422, "unprocessable"],
  [429, "rate_limited"],
  [500, "upstream_error"],
  [302, "redirect"],
] as const)("returns only a fixed code for status %d", async (status, expected) => {
  const fetcher = vi.fn<typeof fetch>(async () => new Response("provider-private", { status }));
  await expect(githubAppTokenIssuer(env, fetcher, () => now)?.("push")).rejects.toThrow(
    new RegExp(`^${expected}$`),
  );
  expect(fetcher).toHaveBeenCalledTimes(1);
});

it("caps bytes and time, and contains underlying failures", async () => {
  const oversized = vi.fn<typeof fetch>(
    async () => new Response("x".repeat(256 * 1024 + 1), { status: 201 }),
  );
  const stalled = vi.fn<typeof fetch>(
    async (_, init) =>
      new Promise((_, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new Error("opaque provider details")));
      }),
  );
  await expect(githubAppTokenIssuer(env, oversized, () => now)?.("push")).rejects.toThrow(
    /^response_too_large$/,
  );
  await expect(githubAppTokenIssuer(env, stalled, () => now, 5)?.("push")).rejects.toThrow(
    /^timeout$/,
  );
  expect(oversized).toHaveBeenCalledTimes(1);
  expect(stalled).toHaveBeenCalledTimes(1);
});

it("loads only valid RSA key files on demand without exposing the path", async () => {
  const fakeKey = join(dir, "bad.pem");
  await writeFile(fakeKey, "not a private key");
  for (const path of [dir, fakeKey, join(dir, "missing")]) {
    const fetcher = vi.fn<typeof fetch>();
    const issue = githubAppTokenIssuer({ ...env, COW_GITHUB_APP_PRIVATE_KEY_FILE: path }, fetcher);
    await expect(issue?.("push")).rejects.toThrow(/^invalid_key$/);
    expect(fetcher).not.toHaveBeenCalled();
  }
});

it("allows up to five minutes of installation-token clock skew", async () => {
  const fetcher = vi.fn<typeof fetch>(async () =>
    reply({ expires_at: new Date(now + 3660_000).toISOString() }),
  );
  const issue = githubAppTokenIssuer(env, fetcher, () => now);
  expect((await issue?.("push"))?.expiresAt).toBe(now + 3660_000);
});

it.each(["EC", "oversized"] as const)("rejects %s key material with no request", async (kind) => {
  const path = join(dir, kind);
  const keyData =
    kind === "EC"
      ? generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey.export({
          type: "pkcs8",
          format: "pem",
        })
      : "x".repeat(32 * 1024 + 1);
  await writeFile(path, keyData, { mode: 0o600 });
  const fetcher = vi.fn<typeof fetch>();
  const issue = githubAppTokenIssuer({ ...env, COW_GITHUB_APP_PRIVATE_KEY_FILE: path }, fetcher);
  await expect(issue?.("push")).rejects.toThrow(/^invalid_key$/);
  expect(fetcher).not.toHaveBeenCalled();
});
