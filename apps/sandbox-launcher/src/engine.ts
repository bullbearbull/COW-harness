import { type IncomingMessage, request } from "node:http";
import { type Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { archiveBytes, imageLabel, imageTag, marker } from "./policy.ts";

export type Transport = { socketPath: string } | { host: "127.0.0.1"; port: number };
export class Problem extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string) {
    super(code);
    this.status = status;
    this.code = code;
  }
}
export interface Inspection {
  Id: string;
  Config?: { Labels?: Record<string, string> };
  State?: {
    Status?: string;
    Running?: boolean;
    Pid?: number;
    StartedAt?: string;
    FinishedAt?: string;
    ExitCode?: number;
  };
}
const name = "[A-Za-z0-9_.-]+";
const paths = [
  /^GET \/(?:version|info)$/,
  /^GET \/images\/cow-harness-sandbox%3Alocal\/json$/,
  /^POST \/(?:volumes\/create|containers\/create)$/,
  new RegExp(`^GET /containers/${name}/(?:json|logs|archive)$`),
  new RegExp(`^POST /containers/${name}/(?:start|stop|kill|wait)$`),
  new RegExp(`^PUT /containers/${name}/archive$`),
  new RegExp(`^DELETE /containers/${name}$`),
  new RegExp(`^(?:GET|DELETE) /volumes/${name}$`),
];
export function bounded(limit: number) {
  let bytes = 0;
  return new Transform({
    transform(chunk: Buffer, _encoding, done) {
      bytes += chunk.length;
      if (bytes > limit) done(new Problem(413, "payload_too_large"));
      else done(null, chunk);
    },
  });
}
async function bytes(stream: IncomingMessage, limit: number) {
  const data: Buffer[] = [];
  let size = 0;
  for await (const part of stream) {
    size += part.length;
    if (size > limit) throw new Problem(502, "engine_response_too_large");
    data.push(part);
  }
  return Buffer.concat(data);
}
interface EngineInfo {
  ID: string;
  Labels?: string[];
  SecurityOptions?: string[];
  MemoryLimit?: boolean;
  PidsLimit?: boolean;
  CpuCfsQuota?: boolean;
  CpuCfsPeriod?: boolean;
}

export function sameEngine(expected: unknown, observed: unknown) {
  return typeof expected === "string" && expected.length > 0 && observed === expected;
}

export class Engine {
  readonly transport: Transport;
  readonly architecture: string;
  private version = "";
  identity?: string;
  image?: string;
  constructor(transport: Transport, architecture: string) {
    this.transport = transport;
    this.architecture = architecture;
  }
  async send(
    method: string,
    path: string,
    body?: object | Readable,
    max?: number,
    timeout = 30_000,
    cancel?: AbortSignal,
  ) {
    if (!paths.some((p) => p.test(`${method} ${path.split("?")[0]}`)))
      throw new Problem(500, "engine_route_denied");
    const json = body !== undefined && max === undefined ? JSON.stringify(body) : undefined;
    return new Promise<IncomingMessage>((resolve, reject) => {
      const req = request(
        {
          ...this.transport,
          agent: false,
          method,
          path: (path === "/version" ? "" : this.version) + path,
          signal: cancel
            ? AbortSignal.any([cancel, AbortSignal.timeout(timeout)])
            : AbortSignal.timeout(timeout),
          headers: max
            ? { "content-type": "application/x-tar" }
            : json
              ? { "content-type": "application/json", "content-length": Buffer.byteLength(json) }
              : undefined,
        },
        (res) => {
          if ((res.statusCode ?? 500) < 400) resolve(res);
          else {
            res.resume();
            reject(new Problem(res.statusCode === 404 ? 404 : 502, "engine_operation_failed"));
          }
        },
      );
      req.on("error", (e: NodeJS.ErrnoException) =>
        reject(
          new Problem(
            503,
            e.code === "ENOENT"
              ? "engine_socket_missing"
              : e.code === "EACCES" || e.code === "EPERM"
                ? "engine_socket_denied"
                : "engine_unavailable",
          ),
        ),
      );
      if (max) void pipeline(body as Readable, bounded(max), req).catch(reject);
      else req.end(json);
    });
  }
  async json<T>(method: string, path: string, body?: object, timeout?: number): Promise<T> {
    const data = await bytes(await this.send(method, path, body, undefined, timeout), 1_048_576);
    return (data.length ? JSON.parse(data.toString()) : null) as T;
  }
  async dedicated() {
    if (!this.version) {
      const v = await this.json<{ ApiVersion: string; MinAPIVersion: string }>("GET", "/version");
      if (
        !/^1\.\d+$/.test(v.ApiVersion) ||
        Number(v.ApiVersion.slice(2)) < 44 ||
        Number(v.MinAPIVersion?.slice(2) ?? 0) > 44
      )
        throw new Problem(503, "engine_api_unsupported");
      this.version = "/v1.44";
    }
    const info = await this.json<EngineInfo>("GET", "/info");
    if (!info.ID || !info.Labels?.includes(marker) || (this.identity && this.identity !== info.ID))
      throw new Problem(503, "engine_not_dedicated");
    this.identity ??= info.ID;
    return info;
  }
  async verify() {
    const info = await this.dedicated();
    if (
      !Array.isArray(info.SecurityOptions) ||
      !info.SecurityOptions.includes("name=seccomp,profile=builtin") ||
      info.MemoryLimit !== true ||
      info.PidsLimit !== true ||
      info.CpuCfsQuota !== true ||
      info.CpuCfsPeriod !== true
    )
      throw new Problem(503, "engine_policy_unsupported");
    const image = await this.json<{
      Id: string;
      Architecture: string;
      Os: string;
      Config?: { Labels?: Record<string, string> };
    }>("GET", `/images/${encodeURIComponent(imageTag)}/json`).catch((e: unknown) => {
      if (e instanceof Problem && e.status === 404) throw new Problem(503, "image_not_ready");
      throw e;
    });
    if (
      !/^sha256:[a-f0-9]{64}$/.test(image.Id) ||
      image.Architecture !== this.architecture ||
      image.Os !== "linux" ||
      image.Config?.Labels?.[imageLabel] !== "1" ||
      (this.image && image.Id !== this.image)
    )
      throw new Problem(503, "image_not_ready");
    this.image ??= image.Id;
    return image.Id;
  }
  async upload(id: string, stream: Readable, cancel?: AbortSignal) {
    const path = `/containers/${id}/archive?path=%2Fworkspace&copyUIDGID=1&noOverwriteDirNonDir=1`;
    await bytes(await this.send("PUT", path, stream, archiveBytes, 30_000, cancel), 1_048_576);
  }
  async logs(id: string, cancel?: AbortSignal) {
    const raw = await bytes(
      await this.send(
        "GET",
        `/containers/${id}/logs?stdout=1&stderr=1`,
        undefined,
        undefined,
        30_000,
        cancel,
      ),
      4_194_304,
    );
    const tail = (channel: number) => {
      let output = Buffer.alloc(0);
      let truncated = false;
      for (let i = 0; i + 8 <= raw.length; ) {
        const end = i + 8 + raw.readUInt32BE(i + 4);
        if (end > raw.length) break;
        if (raw[i] === channel) {
          const segment = raw.subarray(i + 8, end);
          truncated ||= output.length + segment.length > 65536;
          output =
            segment.length >= 65536
              ? segment.subarray(-65536)
              : Buffer.concat([output, segment]).subarray(-65536);
        }
        i = end;
      }
      return { text: output.toString(), truncated };
    };
    return { stdout: tail(1), stderr: tail(2) };
  }
}
