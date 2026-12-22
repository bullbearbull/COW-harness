import { createPrivateKey, sign } from "node:crypto";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { configuredApi } from "./configured-host.js";

const KEY_LIMIT = 32 * 1024;
const BODY_LIMIT = 256 * 1024;
const TOKEN_LIMIT = 8 * 1024;
const TTL = 65 * 60 * 1000;
type Purpose = "push" | "pull_request";
type Failure =
  | "invalid_config"
  | "invalid_key"
  | "unauthorized"
  | "forbidden"
  | "not_found"
  | "unprocessable"
  | "rate_limited"
  | "upstream_error"
  | "timeout"
  | "redirect"
  | "response_too_large"
  | "invalid_response"
  | "request_failed";
const STATUS: Partial<Record<number, Failure>> = {
  401: "unauthorized",
  403: "forbidden",
  404: "not_found",
  422: "unprocessable",
  429: "rate_limited",
};

export class GitHubAppAuthError extends Error {
  constructor(readonly code: Failure) {
    super(code);
  }
}

function invalidResponse(): never {
  throw new GitHubAppAuthError("invalid_response");
}

class InstallationToken {
  #token: string | undefined;
  constructor(
    token: string,
    readonly expiresAt: number,
  ) {
    this.#token = token;
  }
  /** Transfer the secret once. Do not pass the returned value to logs or storage. */
  take(): string | undefined {
    const value = this.#token;
    this.#token = undefined;
    return value;
  }
}

async function jwt(path: string, id: number, now: number): Promise<string> {
  const raw = Buffer.alloc(KEY_LIMIT + 1);
  try {
    const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
    let length = 0;
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.size > KEY_LIMIT) throw new Error();
      while (length < raw.length) {
        const { bytesRead } = await file.read(raw, length, raw.length - length, length);
        if (bytesRead === 0) break;
        length += bytesRead;
      }
    } finally {
      await file.close();
    }
    if (!length || length > KEY_LIMIT) throw new Error();
    const key = createPrivateKey(raw.subarray(0, length));
    if (key.asymmetricKeyType !== "rsa") throw new Error();
    const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
    const seconds = Math.floor(now / 1000);
    const content = `${encode({ alg: "RS256", typ: "JWT" })}.${encode({ iss: String(id), iat: seconds - 60, exp: seconds + 540 })}`;
    return `${content}.${sign("RSA-SHA256", Buffer.from(content), key).toString("base64url")}`;
  } catch {
    throw new GitHubAppAuthError("invalid_key");
  } finally {
    raw.fill(0);
  }
}

async function readBody(response: Response): Promise<unknown> {
  const body = response.body?.getReader();
  if (!body) return invalidResponse();
  try {
    const chunks: Buffer[] = [];
    let length = 0;
    for (;;) {
      const { done, value } = await body.read();
      if (done) break;
      length += value.byteLength;
      if (length > BODY_LIMIT) throw new GitHubAppAuthError("response_too_large");
      chunks.push(Buffer.from(value));
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
  } finally {
    void body.cancel().catch(() => {});
  }
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function validate(value: unknown, id: number, permission: string, now: number): InstallationToken {
  const payload = record(value);
  if (!payload) return invalidResponse();
  const { repositories, permissions, token, expires_at } = payload;
  if (
    !Array.isArray(repositories) ||
    repositories.length !== 1 ||
    record(repositories[0])?.id !== id
  ) {
    return invalidResponse();
  }
  const granted = record(permissions);
  if (
    granted?.[permission] !== "write" ||
    Object.entries(granted).some(
      ([key, level]) => key !== permission && (key !== "metadata" || level !== "read"),
    )
  )
    return invalidResponse();
  const expires = typeof expires_at === "string" ? Date.parse(expires_at) : NaN;
  if (!Number.isFinite(expires) || expires <= now || expires > now + TTL) return invalidResponse();
  // Treat the provider-issued token as opaque.
  if (
    typeof token !== "string" ||
    !token.trim() ||
    token.length > TOKEN_LIMIT ||
    Array.from(token).some((c) => /\p{Cc}/u.test(c))
  )
    return invalidResponse();
  return new InstallationToken(token, expires);
}

/** Deliberately not wired into server startup or publication. */
export function githubAppTokenIssuer(
  env: Readonly<Record<string, string | undefined>>,
  fetcher: typeof fetch = globalThis.fetch,
  clock = Date.now,
  timeoutMs = 10_000,
): ((purpose: Purpose) => Promise<InstallationToken>) | undefined {
  const values = [
    env.COW_GITHUB_APP_ID,
    env.COW_GITHUB_APP_INSTALLATION_ID,
    env.COW_GITHUB_APP_REPOSITORY_ID,
    env.COW_GITHUB_APP_PRIVATE_KEY_FILE,
  ];
  if (values.every((v) => v === undefined || v === "")) return undefined;
  const [app, installation, repo, path] = values;
  const positive = (v: string | undefined) =>
    v && /^[1-9]\d*$/u.test(v) && Number.isSafeInteger(Number(v));
  if (!positive(app) || !positive(installation) || !positive(repo) || !path || !isAbsolute(path)) {
    throw new GitHubAppAuthError("invalid_config");
  }
  let endpoint: string;
  try {
    const base =
      configuredApi(env.COW_GITHUB_API_URL, "COW_GITHUB_API_URL") ?? "https://api.github.com";
    endpoint = `${base.replace(/\/+$/u, "")}/app/installations/${installation}/access_tokens`;
  } catch {
    throw new GitHubAppAuthError("invalid_config");
  }
  return async (purpose) => {
    if (purpose !== "push" && purpose !== "pull_request")
      throw new GitHubAppAuthError("invalid_config");
    const permission = purpose === "push" ? "contents" : "pull_requests";
    const bearer = await jwt(path, Number(app), clock());
    const signal = AbortSignal.timeout(timeoutMs);
    try {
      const response = await fetcher(endpoint, {
        method: "POST",
        redirect: "manual",
        signal,
        headers: {
          Accept: "application/vnd.github+json",
          Authorization: `Bearer ${bearer}`,
          "Content-Type": "application/json",
          "X-GitHub-Api-Version": "2022-11-28",
          "User-Agent": "cow-harness",
        },
        body: JSON.stringify({
          repository_ids: [Number(repo)],
          permissions: { [permission]: "write" },
        }),
      });
      if (response.status !== 201) {
        void response.body?.cancel().catch(() => {});
        throw new GitHubAppAuthError(
          STATUS[response.status] ??
            (response.status >= 500
              ? "upstream_error"
              : response.status >= 300 && response.status < 400
                ? "redirect"
                : "request_failed"),
        );
      }
      let payload: unknown;
      try {
        payload = await readBody(response);
      } catch (error) {
        if (error instanceof GitHubAppAuthError || signal.aborted) throw error;
        return invalidResponse();
      }
      return validate(payload, Number(repo), permission, clock());
    } catch (error) {
      if (error instanceof GitHubAppAuthError) throw error;
      throw new GitHubAppAuthError(signal.aborted ? "timeout" : "request_failed");
    }
  };
}
