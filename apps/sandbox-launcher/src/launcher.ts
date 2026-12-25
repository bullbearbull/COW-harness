import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createConnection } from "node:net";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { bounded, Engine, type Inspection, Problem, type Transport } from "./engine.ts";
import {
  activeLimit,
  archiveBytes,
  connectionLimit,
  installLabel,
  jobLabel,
  journalLimit,
  payload,
} from "./policy.ts";

const id = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const cid = /^[a-f0-9]{64}$/;
const generationPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
function isGeneration(value: unknown): value is string {
  return typeof value === "string" && value.length === 36 && generationPattern.test(value);
}
function validCwd(value: unknown): value is string {
  return (
    typeof value === "string" &&
    Buffer.byteLength(value) <= 1024 &&
    (value === "." ||
      value
        .split("/")
        .every(
          (part) =>
            part !== "" &&
            part !== "." &&
            part !== ".." &&
            part.toLowerCase() !== ".git" &&
            !/[\\\p{Cc}]/u.test(part),
        ))
  );
}
const specKeys = ["jobId", "sessionId", "issueId", "generation", "argv", "cwd", "timeoutMs"];
type Phase =
  | "allocating"
  | "prepared"
  | "uploading"
  | "ready"
  | "starting"
  | "running"
  | "unconfirmed"
  | "exited"
  | "cancelled"
  | "timed_out"
  | "interrupted"
  | "deleting"
  | "deleted";
type Evidence = "never_started" | "stopped" | "removed" | "unknown";
type Reason = "cancelled" | "timed_out" | "interrupted";
interface Spec {
  jobId: string;
  sessionId: string;
  issueId: string;
  generation: string;
  argv: string[];
  cwd: string;
  timeoutMs: number;
}
interface Job extends Omit<Spec, "argv" | "cwd"> {
  digest: string;
  name: string;
  phase: Phase;
  cid?: string;
  exitCode?: number;
  proven?: boolean;
  evidence?: Evidence;
  startedAt?: string;
  finishedAt?: string;
  startIntent?: boolean;
  removalIntent?: boolean;
  startUnverified?: boolean;
  reason?: Reason;
}
interface Journal {
  installation: string;
  engine?: string;
  jobs: Job[];
}
interface Options {
  listen: Transport;
  engine: Transport;
  stateDir: string;
  arch: string;
}
const occupies = (job: Job) =>
  !["exited", "cancelled", "timed_out", "interrupted", "deleted"].includes(job.phase);
const validTime = (value: unknown): value is string =>
  typeof value === "string" && !value.startsWith("0001-") && Number.isFinite(Date.parse(value));
const neverStarted = (inspection: Inspection) => {
  const s = inspection.State;
  const zero = (value: unknown) =>
    value === undefined || (typeof value === "string" && value.startsWith("0001-"));
  return (
    s?.Status === "created" &&
    s.Running === false &&
    s.Pid === 0 &&
    zero(s.StartedAt) &&
    zero(s.FinishedAt)
  );
};
const finished = (inspection: Inspection) => {
  const s = inspection.State;
  return (
    !!s &&
    s.Running === false &&
    s.Pid === 0 &&
    ["exited", "dead"].includes(s.Status ?? "") &&
    validTime(s.FinishedAt)
  );
};
const fail = (status: number, code: string): never => {
  throw new Problem(status, code);
};
async function parse(req: IncomingMessage): Promise<Spec> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 16_384) fail(413, "payload_too_large");
    chunks.push(chunk);
  }
  let input: unknown;
  try {
    input = JSON.parse(Buffer.concat(chunks).toString());
  } catch {
    fail(400, "invalid_request");
  }
  if (
    !input ||
    typeof input !== "object" ||
    Array.isArray(input) ||
    Object.keys(input).some((k) => !specKeys.includes(k))
  )
    fail(400, "invalid_request");
  const {
    jobId,
    sessionId,
    issueId,
    generation,
    argv,
    cwd = ".",
    timeoutMs = 120_000,
  } = input as Spec;
  if (
    ![jobId, sessionId, issueId].every((x) => typeof x === "string" && id.test(x)) ||
    !isGeneration(generation) ||
    !Number.isSafeInteger(timeoutMs) ||
    timeoutMs < 1 ||
    timeoutMs > 600_000 ||
    !Array.isArray(argv) ||
    !argv.length ||
    argv.length > 128 ||
    !argv.every((a) => typeof a === "string" && !a.includes("\0")) ||
    !id.test(argv[0] ?? "") ||
    ["sh", "bash", "dash", "ash", "zsh", "ksh", "fish", "csh", "tcsh"].includes(argv[0] ?? "") ||
    Buffer.byteLength(JSON.stringify(argv)) > 8192 ||
    !validCwd(cwd)
  )
    fail(400, "invalid_request");
  return { jobId, sessionId, issueId, generation, argv, cwd, timeoutMs };
}
const compressionPrefixes = ["1f8b08", "425a68", "fd377a585a00", "28b52ffd"].map((hex) =>
  Buffer.from(hex, "hex"),
);
function uncompressedTarHeader(header: Buffer) {
  const zstdSkippable = (header.readUInt32LE(0) & 0xfffffff0) === 0x184d2a50;
  if (
    zstdSkippable ||
    compressionPrefixes.some((prefix) => header.subarray(0, prefix.length).equals(prefix)) ||
    !header.subarray(257, 263).equals(Buffer.from("ustar\0"))
  )
    return false;
  const recorded = header
    .subarray(148, 156)
    .toString("latin1")
    .replace(/^[ ]+|[\0 ]+$/g, "");
  const sum = header.reduce(
    (total, byte, offset) => total + (offset >= 148 && offset < 156 ? 32 : byte),
    0,
  );
  return /^[0-7]{1,7}$/.test(recorded) && Number.parseInt(recorded, 8) === sum;
}
async function tarInput(req: IncomingMessage) {
  const input = req.iterator({ destroyOnReturn: false });
  const header = Buffer.alloc(512);
  let seen = 0;
  let remainder: Buffer | undefined;
  const deadline = setTimeout(() => req.destroy(), 5000);
  deadline.unref();
  try {
    while (seen < header.length) {
      const part = await input.next();
      if (part.done) fail(400, "invalid_tar_header");
      const chunk = part.value as Buffer;
      const copied = chunk.copy(header, seen);
      seen += copied;
      if (chunk.length > copied) remainder = chunk.subarray(copied);
    }
    if (!uncompressedTarHeader(header)) fail(400, "invalid_tar_header");
  } catch (error) {
    await input.return?.();
    req.resume();
    throw error;
  } finally {
    clearTimeout(deadline);
  }
  return Readable.from(
    (async function* () {
      try {
        yield header;
        if (remainder) yield remainder;
        for (;;) {
          const part = await input.next();
          if (part.done) return;
          yield part.value;
        }
      } finally {
        await input.return?.();
      }
    })(),
  );
}
function abandoned(req: IncomingMessage, res: ServerResponse) {
  return req.socket.destroyed || res.destroyed;
}
async function stale(socket: string) {
  if (!existsSync(socket)) return;
  if (!lstatSync(socket).isSocket()) throw new Error("socket path occupied");
  await new Promise<void>((resolve, reject) => {
    const conn = createConnection(socket);
    conn.once("connect", () => {
      conn.destroy();
      reject(new Error("launcher already active"));
    });
    conn.once("error", (e: NodeJS.ErrnoException) => {
      if (e.code !== "ECONNREFUSED") reject(e);
      else {
        unlinkSync(socket);
        resolve();
      }
    });
  });
}
async function missing<T>(promise: Promise<T>) {
  try {
    return await promise;
  } catch (e) {
    if (e instanceof Problem && e.status === 404) return undefined;
    throw e;
  }
}
function respond(res: ServerResponse, status: number, data: object) {
  res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(data));
}

export async function launch(opts: Options) {
  if ("socketPath" in opts.listen) await stale(opts.listen.socketPath);
  mkdirSync(opts.stateDir, { recursive: true, mode: 0o700 });
  const file = join(opts.stateDir, "journal.json");
  const journal: Journal = existsSync(file)
    ? JSON.parse(readFileSync(file, "utf8"))
    : { installation: randomUUID(), jobs: [] };
  if (
    !/^[a-f0-9-]{36}$/.test(journal.installation) ||
    !Array.isArray(journal.jobs) ||
    journal.jobs.length > journalLimit ||
    journal.jobs.some((j) => !j || !isGeneration(j.generation))
  )
    throw new Error("invalid journal");
  const jobs = new Map(journal.jobs.map((j) => [j.jobId, j]));
  const engine = new Engine(opts.engine, opts.arch);
  const queues = new Map<string, Promise<unknown>>();
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const retries = new Map<string, ReturnType<typeof setTimeout>>();
  const transfers = new Map<string, AbortController>();
  const cancellations = new Map<string, Promise<void>>();
  let closed = false;
  let storageFailed = false;
  function save() {
    if (storageFailed) fail(503, "journal_unavailable");
    try {
      const temp = `${file}.next`;
      const fd = openSync(temp, "w", 0o600);
      try {
        writeFileSync(fd, JSON.stringify({ ...journal, jobs: [...jobs.values()] }));
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      renameSync(temp, file);
      const dir = openSync(opts.stateDir, "r");
      try {
        fsyncSync(dir);
      } finally {
        closeSync(dir);
      }
    } catch {
      storageFailed = true;
      fail(503, "journal_unavailable");
    }
  }
  function saveBestEffort() {
    try {
      save();
    } catch {
      // Admission stays closed, but Engine termination remains available.
    }
  }
  saveBestEffort();
  function lock<T>(key: string, fn: () => Promise<T>) {
    const run = (queues.get(key) ?? Promise.resolve()).catch(() => undefined).then(fn);
    queues.set(key, run);
    void run
      .finally(() => {
        if (queues.get(key) === run) queues.delete(key);
      })
      .catch(() => undefined);
    return run;
  }
  function later(fn: () => void, ms: number) {
    if (closed) return;
    const t = setTimeout(() => {
      timers.delete(t);
      if (!closed) fn();
    }, ms);
    t.unref();
    timers.add(t);
    return t;
  }
  function labels(j: Job) {
    return { [installLabel]: journal.installation, [jobLabel]: j.name };
  }
  function own(j: Job, l?: Record<string, string>) {
    if (!Object.entries(labels(j)).every(([k, v]) => l?.[k] === v))
      fail(409, "resource_unverified");
  }
  async function inspect(j: Job, persist = true) {
    const seen = await engine.json<Inspection>("GET", `/containers/${j.cid ?? j.name}/json`);
    own(j, seen.Config?.Labels);
    if (!cid.test(seen.Id) || (j.cid && j.cid !== seen.Id)) fail(409, "resource_unverified");
    if (!j.cid) {
      j.cid = seen.Id;
      if (persist) save();
      else saveBestEffort();
    }
    return seen;
  }
  const container = (j: Job) => `/containers/${j.cid}`;
  const view = (j: Job) => ({
    jobId: j.jobId,
    phase: j.phase,
    exitCode: j.exitCode,
    started: j.startIntent === true,
    evidence: storageFailed ? "unknown" : (j.evidence ?? "unknown"),
    ...(!storageFailed && j.evidence === "stopped"
      ? { startedAt: j.startedAt, finishedAt: j.finishedAt }
      : {}),
  });
  async function transfer<T>(j: Job, action: (signal: AbortSignal) => Promise<T>) {
    const controller = new AbortController();
    transfers.set(j.jobId, controller);
    try {
      return await action(controller.signal);
    } finally {
      transfers.delete(j.jobId);
    }
  }
  function questionStart(j: Job) {
    j.startUnverified = true;
    j.evidence = "unknown";
    j.proven = false;
    saveBestEffort();
  }
  async function requireCreated(j: Job) {
    if (j.startUnverified || !neverStarted(await inspect(j))) {
      questionStart(j);
      fail(409, "job_state_conflict");
    }
  }
  function confirm(j: Job, s: Inspection) {
    if (!finished(s)) fail(409, "termination_unconfirmed");
    j.phase = j.reason ?? "exited";
    j.proven = true;
    j.exitCode = s.State?.ExitCode;
    j.evidence = "stopped";
    j.startedAt = validTime(s.State?.StartedAt) ? s.State.StartedAt : undefined;
    j.finishedAt = s.State?.FinishedAt;
    clearRetry(j);
    saveBestEffort();
  }
  function clearRetry(j: Job) {
    const pending = retries.get(j.jobId);
    if (pending) {
      clearTimeout(pending);
      timers.delete(pending);
      retries.delete(j.jobId);
    }
  }
  function uncertain(j: Job, attempt = 0) {
    j.phase = "unconfirmed";
    j.proven = false;
    j.evidence = "unknown";
    saveBestEffort();
    if (retries.has(j.jobId)) return;
    const pending = later(
      () => {
        void lock(j.jobId, async () => {
          retries.delete(j.jobId);
          if (closed || j.phase !== "unconfirmed") return;
          if (j.reason) await stop(j, attempt + 1);
          else
            try {
              confirm(j, await inspect(j, false));
            } catch {
              uncertain(j, attempt + 1);
            }
        }).catch(() => undefined);
      },
      Math.min(15_000, 250 * 2 ** Math.min(attempt, 6)),
    );
    if (pending) retries.set(j.jobId, pending);
  }
  function confirmRemoved(j: Job) {
    j.reason ??= "interrupted";
    j.phase = j.reason;
    j.proven = false;
    j.evidence = "removed";
    clearRetry(j);
    saveBestEffort();
  }
  async function stop(j: Job, attempt = 0, force = false) {
    try {
      await dedicated();
      const s = await missing(inspect(j, false));
      if (!j.startIntent && !j.startUnverified && (!s || neverStarted(s))) {
        j.reason ??= "interrupted";
        j.phase = j.reason;
        j.proven = false;
        // Only this launcher can start, after persisting startIntent. Persist
        // the closing reason and proof together; absence alone proves nothing.
        j.evidence = "never_started";
        clearRetry(j);
        saveBestEffort();
        return;
      }
      if (!s) {
        if (j.startIntent && j.removalIntent === true && !j.startUnverified)
          return confirmRemoved(j);
        return fail(409, "termination_unconfirmed");
      }
      if (!j.startIntent) questionStart(j);
      if (!finished(s)) {
        if (!force && !attempt && j.reason !== "interrupted")
          await engine.json("POST", `${container(j)}/stop?t=5`).catch(() => undefined);
        if (force || !finished(await inspect(j, false)))
          await engine.json("POST", `${container(j)}/kill?signal=SIGKILL`).catch(() => undefined);
        const after = await inspect(j, false);
        // A late start and non-force Engine deletion serialize at the container.
        if (j.startIntent && neverStarted(after)) {
          j.reason ??= "interrupted";
          j.removalIntent = true;
          save();
          await engine.json("DELETE", container(j));
          if (await missing(inspect(j, false))) fail(409, "removal_unconfirmed");
          return confirmRemoved(j);
        }
        if (after.State?.Running !== false) fail(409, "termination_unconfirmed");
        await engine.json("POST", `${container(j)}/wait?condition=not-running`, undefined, 10_000);
      }
      confirm(j, await inspect(j, false));
    } catch {
      uncertain(j, attempt);
    }
  }
  async function remove(j: Job) {
    const s = await missing(inspect(j));
    if (s) {
      if (
        ((j.startIntent || j.startUnverified || !neverStarted(s)) && !finished(s)) ||
        (j.evidence === "never_started" && !neverStarted(s)) ||
        j.evidence === "removed"
      ) {
        questionStart(j);
        fail(409, "termination_unconfirmed");
      }
      await engine.json("DELETE", container(j));
      if (await missing(inspect(j))) fail(409, "removal_unconfirmed");
    }
    const path = `/volumes/${j.name}`;
    const volume = await missing(
      engine.json<{ Name: string; Labels?: Record<string, string> }>("GET", path),
    );
    if (volume) {
      own(j, volume.Labels);
      if (volume.Name !== j.name) fail(409, "resource_unverified");
      await engine.json("DELETE", path);
      if (await missing(engine.json("GET", path))) fail(409, "removal_unconfirmed");
    }
    j.phase = "deleted";
    j.proven = false;
    save();
  }
  function observe(j: Job) {
    const timer = later(() => {
      void lock(j.jobId, async () => {
        if (!["starting", "running", "unconfirmed"].includes(j.phase)) return;
        j.reason ??= "timed_out";
        saveBestEffort();
        await stop(j);
      }).catch(() => undefined);
    }, j.timeoutMs);
    void engine
      .json("POST", `${container(j)}/wait?condition=not-running`, undefined, 620_000)
      .then(
        () =>
          lock(j.jobId, async () => {
            if (!closed && ["running", "unconfirmed"].includes(j.phase))
              try {
                confirm(j, await inspect(j, false));
              } catch {
                uncertain(j);
              }
          }),
        () =>
          lock(j.jobId, async () => {
            if (!closed && j.phase === "running") uncertain(j);
          }),
      )
      .catch(() => undefined)
      .finally(() => {
        if (timer && !occupies(j)) {
          clearTimeout(timer);
          timers.delete(timer);
        }
      });
  }
  let recovery: Promise<void> | undefined;
  async function dedicated() {
    await engine.dedicated();
    if (journal.engine && journal.engine !== engine.identity) fail(503, "engine_not_dedicated");
  }
  function recover() {
    if (recovery) return recovery;
    recovery = (async () => {
      await dedicated();
      if (!journal.engine) {
        journal.engine = engine.identity;
        saveBestEffort();
      }
      await Promise.all(
        [...jobs.values()]
          .filter((j) => occupies(j) && j.phase !== "deleting")
          .map((j) =>
            lock(j.jobId, async () => {
              if (closed || !occupies(j) || j.phase === "deleting") return;
              j.reason ??= "interrupted";
              saveBestEffort();
              await stop(j, 0, true);
            }),
          ),
      );
    })().catch((error) => {
      recovery = undefined;
      throw error;
    });
    return recovery;
  }
  function startup(attempt = 0) {
    if (closed) return;
    void recover().catch(() => {
      later(() => startup(attempt + 1), Math.min(15_000, 250 * 2 ** Math.min(attempt, 6)));
    });
  }
  async function ready() {
    if (closed) fail(503, "launcher_unavailable");
    if (storageFailed) fail(503, "journal_unavailable");
    await recover();
    if (closed) fail(503, "launcher_unavailable");
    if (storageFailed) fail(503, "journal_unavailable");
    await dedicated();
  }
  async function create(spec: Spec, req: IncomingMessage, res: ServerResponse) {
    await ready();
    await engine.verify();
    return lock(spec.jobId, async () => {
      if (abandoned(req, res)) return;
      if (closed) fail(503, "launcher_unavailable");
      const digest = createHash("sha256").update(JSON.stringify(spec)).digest("hex");
      const existing = jobs.get(spec.jobId);
      if (existing) {
        if (existing.digest !== digest) fail(409, "job_conflict");
        return respond(res, 200, view(existing));
      }
      if (jobs.size >= journalLimit) fail(503, "journal_full");
      if (
        [...jobs.values()].filter((j) => occupies(j) && j.phase !== "deleting").length >=
        activeLimit
      )
        fail(409, "busy");
      const { argv, cwd, ...metadata } = spec;
      const j: Job = { ...metadata, digest, name: `cow-sbx-${randomUUID()}`, phase: "allocating" };
      jobs.set(j.jobId, j);
      save();
      try {
        await engine.json("POST", "/volumes/create", {
          Name: j.name,
          Driver: "local",
          Labels: labels(j),
        });
        const v = await engine.json<{ Name: string; Labels?: Record<string, string> }>(
          "GET",
          `/volumes/${j.name}`,
        );
        own(j, v.Labels);
        if (v.Name !== j.name) fail(409, "resource_unverified");
        const image = await engine.verify();
        const result = await engine.json<{ Id: string }>(
          "POST",
          `/containers/create?name=${j.name}`,
          payload(image, argv, cwd, j.name, labels(j)),
        );
        if (!cid.test(result.Id)) fail(502, "engine_response_invalid");
        j.cid = result.Id;
        await inspect(j);
        j.phase = "prepared";
        save();
        respond(res, 201, view(j));
      } catch (e) {
        j.reason ??= "interrupted";
        uncertain(j);
        throw e;
      }
    });
  }
  async function cancelJob(j: Job, res: ServerResponse) {
    transfers.get(j.jobId)?.abort();
    if (!occupies(j) || j.phase === "deleting") return respond(res, 200, view(j));
    j.reason ??= "cancelled";
    saveBestEffort();
    const busy = queues.has(j.jobId);
    let task = cancellations.get(j.jobId);
    if (!task) {
      task = lock(j.jobId, async () => {
        if (!closed && occupies(j) && j.phase !== "deleting") await stop(j);
      }).finally(() => cancellations.delete(j.jobId));
      cancellations.set(j.jobId, task);
      void task.catch(() => undefined);
    }
    // Starting and stopping stay serialized; do not wait for upload, start
    // acknowledgement, download, or log operations before acknowledging intent.
    if (!busy) await task;
    return respond(res, 200, view(j));
  }
  async function route(req: IncomingMessage, res: ServerResponse) {
    if (closed) fail(503, "launcher_unavailable");
    if (req.method === "GET" && req.url === "/v1/health") {
      await ready();
      await engine.verify();
      return respond(res, 200, { ready: true });
    }
    if (req.method === "POST" && req.url === "/v1/jobs") return create(await parse(req), req, res);
    const match =
      /^\/v1\/jobs\/([A-Za-z0-9][A-Za-z0-9_.-]{0,63})(?:\/(input|start|cancel|result|logs))?$/.exec(
        req.url ?? "",
      );
    const jobId = match?.[1];
    const j = (jobId ? jobs.get(jobId) : undefined) ?? fail(404, "not_found");
    if (
      req.headers["x-cow-session"] !== j.sessionId ||
      req.headers["x-cow-issue"] !== j.issueId ||
      req.headers["x-cow-generation"] !== j.generation
    )
      fail(409, "job_conflict");
    if (req.method === "GET" && match?.[2] === undefined) return respond(res, 200, view(j));
    if (req.method === "POST" && match?.[2] === "cancel") return cancelJob(j, res);
    await ready();
    return lock(j.jobId, async () => {
      if (abandoned(req, res)) return;
      if (closed) fail(503, "launcher_unavailable");
      switch (`${req.method}:${match?.[2] ?? ""}`) {
        case "PUT:input": {
          if (j.phase !== "prepared" || j.reason) break;
          if (Number(req.headers["content-length"] ?? 0) > archiveBytes)
            fail(413, "payload_too_large");
          await requireCreated(j);
          if (j.reason) break;
          return transfer(j, async (signal) => {
            const abort = () => {
              if (!req.complete) req.destroy();
            };
            signal.addEventListener("abort", abort, { once: true });
            try {
              const stream = await tarInput(req);
              if (signal.aborted || j.reason) fail(409, "job_state_conflict");
              j.phase = "uploading";
              save();
              try {
                await engine.upload(j.cid ?? "", stream, signal);
                if (signal.aborted || j.reason) fail(409, "job_state_conflict");
                j.phase = "ready";
                save();
                res.writeHead(204).end();
              } catch (e) {
                if (!j.reason) {
                  j.reason = "interrupted";
                  // Let stop determine and durably record no-start evidence.
                  await stop(j);
                }
                throw e;
              }
            } finally {
              signal.removeEventListener("abort", abort);
            }
          });
        }
        case "POST:start":
          if (!["ready", "prepared"].includes(j.phase) || j.reason) break;
          await engine.verify();
          await requireCreated(j);
          if (j.reason) break;
          j.startIntent = true;
          j.phase = "starting";
          save();
          try {
            await engine.json("POST", `${container(j)}/start`);
          } catch (e) {
            j.reason ??= "interrupted";
            uncertain(j);
            throw e;
          }
          j.phase = "running";
          observe(j);
          saveBestEffort();
          return respond(res, 202, view(j));
        case "GET:logs":
        case "GET:result": {
          if (!j.proven || j.phase === "deleted") break;
          if (storageFailed) fail(503, "journal_unavailable");
          return transfer(j, async (signal) => {
            if (!finished(await inspect(j)) || signal.aborted) fail(409, "job_state_conflict");
            if (storageFailed) fail(503, "journal_unavailable");
            if (match?.[2] === "logs") {
              const logs = await engine.logs(j.cid ?? "", signal);
              if (signal.aborted) fail(409, "job_state_conflict");
              return respond(res, 200, logs);
            }
            const stream = await engine.send(
              "GET",
              `${container(j)}/archive?path=%2Fworkspace`,
              undefined,
              undefined,
              30_000,
              signal,
            );
            if (Number(stream.headers["content-length"] ?? 0) > archiveBytes) {
              stream.destroy();
              return fail(413, "payload_too_large");
            }
            res.setHeader("content-type", "application/x-tar");
            await pipeline(stream, bounded(archiveBytes), res, { signal });
          });
        }
        case "DELETE:":
          if (j.phase === "deleted") return respond(res, 200, view(j));
          if (occupies(j) && j.phase !== "deleting") break;
          j.phase = "deleting";
          save();
          await remove(j);
          return respond(res, 200, view(j));
        default:
          return fail(404, "not_found");
      }
      fail(409, "job_state_conflict");
    });
  }
  const srv = createServer((req, res) => {
    void route(req, res).catch((e: unknown) => {
      if (res.headersSent || res.destroyed) res.destroy();
      else {
        const p = e instanceof Problem ? e : new Problem(503, "launcher_unavailable");
        respond(res, p.status, { error: p.code });
      }
    });
  });
  srv.maxConnections = connectionLimit;
  srv.maxRequestsPerSocket = 1;
  await new Promise<void>((resolve, reject) => {
    srv.once("error", reject);
    if ("socketPath" in opts.listen) srv.listen(opts.listen.socketPath, resolve);
    else srv.listen(opts.listen.port, opts.listen.host, resolve);
  });
  if ("socketPath" in opts.listen) chmodSync(opts.listen.socketPath, 0o600);
  startup();
  function close() {
    closed = true;
    for (const t of timers) clearTimeout(t);
    timers.clear();
    retries.clear();
    for (const transfer of transfers.values()) transfer.abort();
    srv.close();
    srv.closeAllConnections();
  }
  return {
    address: srv.address(),
    close,
    async shutdown() {
      close();
      await Promise.all(
        [...jobs.values()].filter(occupies).map((j) =>
          lock(j.jobId, async () => {
            if (!occupies(j) || j.phase === "deleting") return;
            j.reason ??= "interrupted";
            saveBestEffort();
            await stop(j, 0, true);
          }),
        ),
      );
      return ![...jobs.values()].some((j) => occupies(j) && j.phase !== "deleting");
    },
  };
}
