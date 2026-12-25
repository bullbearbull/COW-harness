import { constants } from "node:fs";
import { open, unlink } from "node:fs/promises";
import { type IncomingMessage, request } from "node:http";
import path from "node:path";
import { type Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { isGeneration, isRunnerSessionId, type SessionGeneration } from "./generation.js";

const ARCHIVE_LIMIT = 256 * 1024 * 1024;
const JSON_LIMIT = 1024 * 1024;
const phases =
  "allocating prepared uploading ready starting running unconfirmed exited cancelled timed_out interrupted deleting deleted".split(
    " ",
  );
const evidence = ["never_started", "stopped", "removed", "unknown"] as const;
type Transport = { socketPath: string } | { host: "127.0.0.1"; port: number };
export type SandboxScope = SessionGeneration & { jobId: string };
export type SandboxSpec = SandboxScope & { argv: string[]; cwd: string; timeoutMs: number };
export type SandboxRequestOptions = { timeoutMs: number; signal?: AbortSignal };
export interface SandboxStatus {
  jobId: string;
  phase: string;
  evidence: (typeof evidence)[number];
  started: boolean;
  exitCode?: number;
  startedAt?: string;
  finishedAt?: string;
}
type Log = { text: string; truncated: boolean };
export class SandboxClientError extends Error {
  constructor(
    readonly kind: "rejected" | "remote" | "indeterminate",
    readonly status?: number,
    readonly code?: string,
  ) {
    super(`Sandbox launcher ${kind}.`);
  }
}
const invalid = (): never => {
  throw new SandboxClientError("indeterminate");
};
const reject = (): never => {
  throw new SandboxClientError("rejected");
};
function object(input: unknown, keys: readonly string[]): Record<string, unknown> {
  if (
    !input ||
    typeof input !== "object" ||
    Array.isArray(input) ||
    Object.keys(input).some((k) => !keys.includes(k))
  )
    invalid();
  return input as Record<string, unknown>;
}
function validTime(value: unknown): boolean {
  return (
    typeof value === "string" && !value.startsWith("0001-") && Number.isFinite(Date.parse(value))
  );
}
function parseStatus(value: unknown, scope: SandboxScope): SandboxStatus {
  const r = object(value, "jobId phase evidence started exitCode startedAt finishedAt".split(" "));
  if (
    r.jobId !== scope.jobId ||
    !(phases as readonly unknown[]).includes(r.phase) ||
    !(evidence as readonly unknown[]).includes(r.evidence) ||
    typeof r.started !== "boolean" ||
    (r.exitCode !== undefined && !Number.isSafeInteger(r.exitCode)) ||
    (r.evidence === "never_started" && r.started) ||
    (r.evidence === "removed" &&
      (!r.started ||
        !["interrupted", "cancelled", "timed_out", "deleting", "deleted"].includes(
          r.phase as string,
        ))) ||
    (r.evidence === "stopped"
      ? !validTime(r.finishedAt) ||
        (r.startedAt !== undefined && !validTime(r.startedAt)) ||
        (typeof r.startedAt === "string" &&
          Date.parse(r.startedAt) > Date.parse(r.finishedAt as string))
      : r.startedAt !== undefined || r.finishedAt !== undefined)
  )
    invalid();
  return r as unknown as SandboxStatus;
}
function parseLog(value: unknown): Log {
  const r = object(value, ["text", "truncated"]);
  if (
    typeof r.text !== "string" ||
    Buffer.byteLength(r.text) > 3 * 65536 ||
    typeof r.truncated !== "boolean"
  )
    invalid();
  return r as Log;
}
function scopePath(s: SandboxScope, suffix = "") {
  if (
    !isGeneration(s.jobId) ||
    !isGeneration(s.generation) ||
    !isRunnerSessionId(s.sessionId) ||
    !/^iss_[0-9A-Za-z]{1,64}$/u.test(s.issueId)
  )
    reject();
  return `/v1/jobs/${s.jobId}${suffix}`;
}
function cap(limit: number) {
  let size = 0;
  return new Transform({
    transform(chunk: Buffer, _encoding, done) {
      size += chunk.length;
      done(size > limit ? new SandboxClientError("indeterminate") : null, chunk);
    },
  });
}
async function readJson(res: IncomingMessage) {
  if (res.headers["content-type"]?.split(";")[0] !== "application/json") invalid();
  let length = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of res) {
    length += chunk.length;
    if (length > JSON_LIMIT) invalid();
    chunks.push(chunk);
  }
  if (!res.complete) invalid();
  return JSON.parse(
    new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)),
  ) as unknown;
}
async function check(res: IncomingMessage, expected: number[]) {
  const status = res.statusCode;
  if (status !== undefined && expected.includes(status)) return;
  if (status === undefined || status < 400 || status > 599) invalid();
  const data = object(await readJson(res), ["error"]);
  const code =
    typeof data.error === "string" && /^[a-z][a-z_]{0,40}$/u.test(data.error)
      ? data.error
      : undefined;
  if (!code) invalid();
  throw new SandboxClientError(
    status === 409 && code === "busy" ? "rejected" : "remote",
    status,
    code,
  );
}
export class SandboxClient {
  private readonly transport: Transport;
  constructor(transport: Transport) {
    if ("socketPath" in transport) {
      if (!path.isAbsolute(transport.socketPath) || transport.socketPath.includes("\0")) reject();
      this.transport = { socketPath: transport.socketPath };
    } else {
      const { host, port } = transport;
      if (host !== "127.0.0.1" || !Number.isInteger(port) || port < 1 || port > 65535) reject();
      this.transport = { host, port };
    }
  }
  private async send<T>(
    method: string,
    url: string,
    opts: SandboxRequestOptions,
    expected: number[],
    consume: (res: IncomingMessage) => Promise<T>,
    scope?: SandboxScope,
    body?: { value: Buffer | Readable; length: number; type: string },
  ): Promise<T> {
    if (
      !Number.isSafeInteger(opts.timeoutMs) ||
      opts.timeoutMs < 1 ||
      opts.timeoutMs > 960000 ||
      opts.signal?.aborted
    )
      reject();
    const deadline = AbortSignal.timeout(opts.timeoutMs);
    const signal = opts.signal ? AbortSignal.any([opts.signal, deadline]) : deadline;
    let res: IncomingMessage | undefined;
    let outgoing: ReturnType<typeof request> | undefined;
    let uploaded: Promise<void> | undefined;
    const headers: Record<string, string | number> = {};
    if (scope) {
      headers["x-cow-session"] = scope.sessionId;
      headers["x-cow-issue"] = scope.issueId;
      headers["x-cow-generation"] = scope.generation;
    }
    if (body) {
      headers["content-type"] = body.type;
      headers["content-length"] = body.length;
    }
    try {
      res = await new Promise<IncomingMessage>((resolve, failure) => {
        const req = request(
          { ...this.transport, method, path: url, agent: false, signal, headers },
          resolve,
        );
        outgoing = req;
        req.once("error", failure);
        if (body && !Buffer.isBuffer(body.value)) {
          uploaded = pipeline(body.value, req, { signal });
          void uploaded.catch(failure);
        } else req.end(body?.value);
      });
      await check(res, expected);
      await uploaded;
      const result = await consume(res);
      if (!res.complete || signal.aborted) invalid();
      return result;
    } catch (error) {
      res?.destroy();
      outgoing?.destroy();
      if (error instanceof SandboxClientError) throw error;
      return invalid();
    }
  }
  async health(opts: SandboxRequestOptions) {
    const data = await this.send("GET", "/v1/health", opts, [200], readJson);
    if (object(data, ["ready"]).ready !== true) invalid();
    return { ready: true as const };
  }
  async create(spec: SandboxSpec, opts: SandboxRequestOptions) {
    scopePath(spec);
    if (
      Object.keys(spec).some(
        (k) => !"jobId issueId sessionId generation argv cwd timeoutMs".split(" ").includes(k),
      )
    )
      reject();
    const value = Buffer.from(JSON.stringify(spec));
    if (value.length > JSON_LIMIT) reject();
    const body = { value, length: value.length, type: "application/json" };
    const data = await this.send("POST", "/v1/jobs", opts, [200, 201], readJson, spec, body);
    return parseStatus(data, spec);
  }
  private async scoped(
    method: string,
    scope: SandboxScope,
    suffix: string,
    opts: SandboxRequestOptions,
    expected: number[],
  ) {
    const data = await this.send(method, scopePath(scope, suffix), opts, expected, readJson, scope);
    return parseStatus(data, scope);
  }
  status(scope: SandboxScope, opts: SandboxRequestOptions) {
    return this.scoped("GET", scope, "", opts, [200]);
  }
  start(scope: SandboxScope, opts: SandboxRequestOptions) {
    return this.scoped("POST", scope, "/start", opts, [202]);
  }
  cancel(scope: SandboxScope, opts: SandboxRequestOptions) {
    return this.scoped("POST", scope, "/cancel", opts, [200]);
  }
  delete(scope: SandboxScope, opts: SandboxRequestOptions) {
    return this.scoped("DELETE", scope, "", opts, [200]);
  }
  async logs(scope: SandboxScope, opts: SandboxRequestOptions) {
    const data = await this.send("GET", scopePath(scope, "/logs"), opts, [200], readJson, scope);
    const r = object(data, ["stdout", "stderr"]);
    return { stdout: parseLog(r.stdout), stderr: parseLog(r.stderr) };
  }
  async upload(scope: SandboxScope, file: string, opts: SandboxRequestOptions) {
    const url = scopePath(scope, "/input");
    const fd = await open(
      file,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    ).catch(reject);
    try {
      const stat = await fd.stat().catch(reject);
      if (!stat.isFile() || stat.size > ARCHIVE_LIMIT || stat.size < 1) reject();
      const value = fd.createReadStream({ end: stat.size - 1 });
      const body = { value, length: stat.size, type: "application/x-tar" };
      const consume = async (res: IncomingMessage) => {
        for await (const _ of res) invalid();
      };
      await this.send("PUT", url, opts, [204], consume, scope, body);
    } finally {
      await fd.close().catch(() => undefined);
    }
  }
  async result(scope: SandboxScope, file: string, opts: SandboxRequestOptions) {
    const url = scopePath(scope, "/result");
    const fd = await open(
      file,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      0o600,
    ).catch(reject);
    let complete = false;
    try {
      const receive = async (res: IncomingMessage) => {
        if (
          res.headers["content-type"] !== "application/x-tar" ||
          Number(res.headers["content-length"] ?? 0) > ARCHIVE_LIMIT
        )
          invalid();
        await pipeline(res, cap(ARCHIVE_LIMIT), fd.createWriteStream());
      };
      await this.send("GET", url, opts, [200], receive, scope);
      complete = true;
    } finally {
      await fd.close().catch(() => undefined);
      if (!complete) await unlink(file).catch(invalid);
    }
  }
}
