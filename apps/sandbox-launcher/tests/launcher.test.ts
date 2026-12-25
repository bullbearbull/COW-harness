import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, request, type ServerResponse } from "node:http";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { gzipSync } from "node:zlib";
import { afterEach, expect, test } from "vitest";
import { Engine, sameEngine, type Transport } from "../src/engine.ts";
import { launch } from "../src/launcher.ts";
import {
  archiveBytes,
  connectionLimit,
  imageLabel,
  installLabel,
  jobLabel,
  marker,
} from "../src/policy.ts";
import { productionOptions, unixPath } from "../src/production.ts";

const clear: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const fn of clear.splice(0).reverse()) await fn();
});
const host = "127.0.0.1";
const generation = "12345678-abcd-4abc-8abc-123456789abc";
const otherGeneration = "12345678-abcd-4abc-8abc-123456789abd";
const fence = {
  "x-cow-session": "session",
  "x-cow-issue": "issue",
  "x-cow-generation": generation,
};
const spec = {
  jobId: "job",
  sessionId: "session",
  issueId: "issue",
  generation,
  argv: ["node", "--version"],
  cwd: ".",
};
const live = {
  Status: "running",
  Running: true,
  Pid: 123,
  FinishedAt: "0001-01-01T00:00:00Z",
  ExitCode: 0,
};
const dead = {
  Status: "exited",
  Running: false,
  Pid: 0,
  StartedAt: "2025-12-31T23:59:59Z",
  FinishedAt: "2026-01-01T00:00:00Z",
  ExitCode: 17,
};
const fresh = {
  Status: "created",
  Running: false,
  Pid: 0,
  FinishedAt: "0001-01-01T00:00:00Z",
  ExitCode: 0,
};

async function reply(
  endpoint: Transport,
  path: string,
  method = "GET",
  data?: object | Buffer,
  other: Record<string, string> = {},
) {
  const blob =
    data === undefined
      ? undefined
      : Buffer.isBuffer(data)
        ? data
        : Buffer.from(JSON.stringify(data));
  return new Promise<{ status: number; body: Buffer; json: () => Record<string, unknown> }>(
    (resolve, reject) => {
      const req = request(
        {
          ...endpoint,
          path,
          method,
          agent: false,
          signal: AbortSignal.timeout(3000),
          headers: {
            ...fence,
            ...(blob ? { "content-length": String(blob.length) } : {}),
            ...other,
          },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (chunk) => {
            chunks.push(chunk);
          });
          res.on("error", reject);
          res.on("end", () => {
            const body = Buffer.concat(chunks);
            resolve({ status: res.statusCode ?? 0, body, json: () => JSON.parse(body.toString()) });
          });
        },
      );
      req.on("error", reject);
      req.end(blob);
    },
  );
}
interface Resource {
  Id: string;
  name: string;
  Config: { Labels?: Record<string, string> };
  state: typeof fresh & { StartedAt?: string };
}
async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), "sbx-test-"));
  clear.push(() => rm(dir, { recursive: true, force: true }));
  const containers = new Map<string, Resource>();
  const volumes = new Map<string, { Name: string; Labels: Record<string, string> }>();
  const calls: string[] = [];
  const waiters = new Map<string, ServerResponse>();
  const policy: Record<string, unknown>[] = [];
  const state = {
    dedicated: marker as string | undefined,
    image: true,
    counter: 0,
    arch: "arm64",
    changingImage: false,
    ignoreKill: false,
    killState: dead,
    disconnectWait: false,
    disconnectStart: false,
    failStart: 0,
    failDelete: false,
    lateStartOnDelete: false,
    holdDelete: undefined as Promise<void> | undefined,
    afterDelete: undefined as (() => Promise<void>) | undefined,
    failCreate: false,
    failVolumeDelete: false,
    holdUpload: undefined as Promise<void> | undefined,
    holdStart: undefined as Promise<void> | undefined,
    holdResult: undefined as Promise<void> | undefined,
    holdLogs: undefined as Promise<void> | undefined,
    holdInspect: undefined as Promise<void> | undefined,
    info: {
      MemoryLimit: true,
      PidsLimit: true,
      CpuCfsQuota: true,
      CpuCfsPeriod: true,
      SecurityOptions: ["name=seccomp,profile=builtin"],
      SwapLimit: false,
    },
    volumes,
    containers,
  };
  const send = (r: ServerResponse, x: unknown) => r.end(JSON.stringify(x));
  async function handle(req: IncomingMessage, res: ServerResponse) {
    const url = new URL(req.url ?? "/", "http://mock");
    const path = url.pathname.replace(/^\/v1\.44/, "");
    calls.push(`${req.method} ${path}`);
    let raw = "";
    for await (const b of req) raw += b;
    if (path === "/version") return send(res, { ApiVersion: "1.55", MinAPIVersion: "1.44" });
    if (path === "/info")
      return send(res, {
        ID: "dedicated-fake",
        Labels: state.dedicated ? [state.dedicated] : [],
        ...state.info,
      });
    if (path.startsWith("/images/") && state.image)
      return send(res, {
        Id: "sha256:" + (state.changingImage ? "c" : "b").repeat(64),
        Architecture: state.arch,
        Os: "linux",
        Config: { Labels: { [imageLabel]: "1" } },
      });
    if (path === "/volumes/create") {
      if (state.failCreate) {
        res.statusCode = 500;
        return send(res, {});
      }
      const v = JSON.parse(raw);
      volumes.set(v.Name, v);
      return send(res, { Name: v.Name });
    }
    if (path.startsWith("/volumes/")) {
      const name = path.split("/")[2] ?? "";
      const v = volumes.get(name);
      if (v) {
        if (req.method === "DELETE") {
          if (state.failVolumeDelete) {
            res.statusCode = 500;
            return send(res, {});
          }
          volumes.delete(name);
        }
        return send(res, v);
      }
    }
    if (path === "/containers/create") {
      const name = url.searchParams.get("name") ?? "";
      const body = JSON.parse(raw);
      policy.push(body);
      const node = {
        Id: String(++state.counter).padStart(64, "0"),
        name,
        Config: { Labels: body.Labels },
        state: fresh,
      };
      containers.set(name, node);
      return send(res, { Id: node.Id });
    }
    const [, , identifier, op] = path.split("/");
    const c = [...containers.values()].find((x) => x.Id === identifier || x.name === identifier);
    if (c) {
      if (req.method === "DELETE") {
        await state.holdDelete;
        expect(url.searchParams.has("force")).toBe(false);
        if (state.lateStartOnDelete) {
          c.state = live;
          state.lateStartOnDelete = false;
          state.ignoreKill = false;
        }
        if (state.failDelete || c.state.Running) {
          res.statusCode = 409;
          return send(res, {});
        }
        containers.delete(c.name);
        await state.afterDelete?.();
        return send(res, {});
      }
      if (op === "json") {
        await state.holdInspect;
        return send(res, { ...c, State: c.state });
      }
      if (op === "archive") {
        if (req.method !== "PUT") {
          await state.holdResult;
          return res.end("archive");
        }
        await state.holdUpload;
        return send(res, {});
      }
      if (op === "start") {
        await state.holdStart;
        if (state.disconnectStart) {
          res.destroy();
          return;
        }
        if (state.failStart) {
          c.state = { ...fresh, ExitCode: 127 };
          res.statusCode = state.failStart;
          return send(res, {});
        }
        c.state = live;
        return send(res, {});
      }
      if (op === "stop") return send(res, {});
      if (op === "kill") {
        if (!state.ignoreKill) c.state = state.killState;
        const waiter = waiters.get(c.Id);
        if (waiter && c.state.Running === false) {
          send(waiter, { StatusCode: c.state.ExitCode });
          waiters.delete(c.Id);
        }
        return send(res, {});
      }
      if (op === "wait") {
        if (state.disconnectWait) {
          res.destroy();
          return;
        }
        if (!c.state.Running) return send(res, { StatusCode: c.state.ExitCode });
        waiters.set(c.Id, res);
        return;
      }
      if (op === "logs") {
        await state.holdLogs;
        const header = Buffer.alloc(8);
        header[0] = 1;
        header.writeUInt32BE(70_000, 4);
        return res.end(Buffer.concat([header, Buffer.alloc(70_000, 65)]));
      }
    }
    res.statusCode = 404;
    return send(res, {});
  }
  const mock = createServer((req, res) => {
    void handle(req, res).catch(() => res.destroy());
  });
  await new Promise<void>((resolve, reject) => {
    mock.once("error", reject);
    mock.listen(0, host, resolve);
  });
  const mockAddress = mock.address();
  if (!mockAddress || typeof mockAddress === "string") throw Error("fake address missing");
  clear.push(() => {
    mock.closeAllConnections();
    mock.close();
  });
  const engine = { host, port: mockAddress.port } as const;
  const boot = async () => {
    const app = await launch({ listen: { host, port: 0 }, engine, stateDir: dir, arch: "arm64" });
    if (!app.address || typeof app.address === "string") throw Error("launcher address missing");
    const endpoint = { host, port: app.address.port } as const;
    clear.push(app.close);
    return { endpoint, close: app.close, shutdown: app.shutdown };
  };
  const app = await boot();
  return {
    app,
    boot,
    engine,
    calls,
    policy,
    state,
    journalFile: join(dir, "journal.json"),
    blockJournalWrites: () => mkdir(join(dir, "journal.json.next")),
    finish() {
      for (const c of containers.values()) {
        c.state = dead;
        const w = waiters.get(c.Id);
        if (w) {
          send(w, { StatusCode: c.state.ExitCode });
          waiters.delete(c.Id);
        }
      }
    },
  };
}
function job(
  endpoint: Transport,
  tail = "",
  method = "GET",
  data?: object | Buffer,
  other?: Record<string, string>,
) {
  return reply(endpoint, `/v1/jobs/job${tail}`, method, data, other);
}
test("production options accept only absolute Unix socket paths", () => {
  expect(productionOptions("arm64")).toEqual({
    listen: { socketPath: "/run/cow-sandbox/launcher.sock" },
    engine: { socketPath: "/run/cow-engine.sock" },
    stateDir: "/var/lib/cow-sandbox",
    arch: "arm64",
  });
  for (const bad of [
    "tcp://127.0.0.1:99",
    "http://127.0.0.1",
    "127.0.0.1:99",
    "foo.sock",
    "/tmp/../sock",
    "//tmp/sock",
  ])
    expect(() => unixPath(bad)).toThrow("absolute Unix");
});
test("fixed policy, validation, per-job identity and at-most-once reservation", async () => {
  const {
    app: { endpoint },
    calls,
    policy,
  } = await fixture();
  expect((await reply(endpoint, "/v1/jobs", "POST", { ...spec, Image: "unapproved" })).status).toBe(
    400,
  );
  const duplicate = await Promise.all([
    reply(endpoint, "/v1/jobs", "POST", spec),
    reply(endpoint, "/v1/jobs", "POST", spec),
  ]);
  expect(duplicate.map((r) => r.status).sort()).toEqual([200, 201]);
  expect(policy).toHaveLength(1);
  expect(policy[0]).toMatchObject({
    Image: "sha256:" + "b".repeat(64),
    User: "1000:1000",
    Entrypoint: ["/usr/bin/env"],
    Cmd: [
      "-i",
      "PATH=/usr/local/bin:/usr/bin:/bin",
      "HOME=/tmp",
      "LANG=C.UTF-8",
      "CI=1",
      "node",
      "--version",
    ],
    HostConfig: {
      NetworkMode: "none",
      IpcMode: "private",
      CgroupnsMode: "private",
      ShmSize: 64 * 1024 * 1024,
      ReadonlyRootfs: true,
      CapDrop: ["ALL"],
      SecurityOpt: ["no-new-privileges"],
      Privileged: false,
      Init: true,
      AutoRemove: false,
      RestartPolicy: { Name: "no" },
      PidsLimit: 96,
      Memory: 536870912,
      MemorySwap: 536870912,
      NanoCpus: 1000000000,
      Mounts: [{ Type: "volume", Target: "/workspace" }],
    },
  });
  expect(
    (await reply(endpoint, "/v1/jobs", "POST", { ...spec, generation: otherGeneration })).status,
  ).toBe(409);
  expect(
    (await job(endpoint, "", "GET", undefined, { "x-cow-generation": otherGeneration })).status,
  ).toBe(409);
  expect((await reply(endpoint, "/v1/jobs", "POST", { ...spec, jobId: "second" })).status).toBe(
    201,
  );
  expect(
    (await reply(endpoint, "/v1/jobs", "POST", { ...spec, jobId: "third" })).json().error,
  ).toBe("busy");
  expect(calls.filter((c) => c === "POST /containers/create")).toHaveLength(2);
});
test("generation accepts only the exact lowercase UUID v4 format", async () => {
  const {
    app: { endpoint },
    policy,
  } = await fixture();
  for (const invalid of [
    1,
    generation.toUpperCase(),
    generation.replace("-4abc-", "-3abc-"),
    generation.replace("-8abc-", "-7abc-"),
    `${generation}\n`,
  ]) {
    const r = await reply(endpoint, "/v1/jobs", "POST", { ...spec, generation: invalid });
    expect([r.status, r.json().error]).toEqual([400, "invalid_request"]);
  }
  expect(policy).toHaveLength(0);
  const created = await reply(endpoint, "/v1/jobs", "POST", spec);
  expect(created.status).toBe(201);
  for (const invalid of [otherGeneration, "1", generation.toUpperCase()]) {
    const r = await job(endpoint, "", "GET", undefined, { "x-cow-generation": invalid });
    expect([r.status, r.json().error]).toEqual([409, "job_conflict"]);
  }
});

test("old integer generation journal refuses startup without Engine calls", async () => {
  const f = await fixture();
  await expect.poll(async () => (await reply(f.app.endpoint, "/v1/health")).status).toBe(200);
  f.app.close();
  const journal = JSON.parse(await readFile(f.journalFile, "utf8"));
  journal.jobs = [{ ...spec, generation: 1 }];
  const legacy = JSON.stringify(journal);
  await writeFile(f.journalFile, legacy);
  const count = f.calls.length;
  await expect(f.boot()).rejects.toThrow("invalid journal");
  expect(f.calls).toHaveLength(count);
  expect(await readFile(f.journalFile, "utf8")).toBe(legacy);
});

test("cwd paths are strictly relative, byte-bounded and preserve valid folder names", async () => {
  const {
    app: { endpoint },
    policy,
  } = await fixture();
  for (const cwd of [
    "",
    "..",
    "a//b",
    ".git",
    ".GIT/x",
    "a/.git/x",
    "a/./b",
    "/a",
    "a/",
    "a\\b",
    "a/\u0000b",
    "a/\u0085b",
    "한".repeat(342),
  ]) {
    const r = await reply(endpoint, "/v1/jobs", "POST", { ...spec, cwd });
    expect([r.status, r.json().error]).toEqual([400, "invalid_request"]);
  }
  expect(policy).toHaveLength(0);
  for (const [index, cwd] of [
    ".",
    "apps/_shared",
    "packages/@scope/x",
    ".github",
    "한글 폴더",
    `${"한".repeat(341)}x`,
  ].entries()) {
    const jobId = `cwd${index}`;
    expect((await reply(endpoint, "/v1/jobs", "POST", { ...spec, jobId, cwd })).status).toBe(201);
    expect(policy.at(-1)?.WorkingDir).toBe(`/workspace/${cwd}`);
    expect((await reply(endpoint, `/v1/jobs/${jobId}/cancel`, "POST")).status).toBe(200);
  }
});

test("started remains false through never-started cancellation, deletion and restart", async () => {
  const f = await fixture();
  expect((await reply(f.app.endpoint, "/v1/jobs", "POST", spec)).json().started).toBe(false);
  expect((await job(f.app.endpoint)).json().started).toBe(false);
  expect((await job(f.app.endpoint, "/cancel", "POST")).json()).toMatchObject({
    started: false,
    evidence: "never_started",
  });
  expect((await job(f.app.endpoint, "", "DELETE")).json()).toMatchObject({
    started: false,
    evidence: "never_started",
  });
  f.app.close();
  const restarted = await f.boot();
  expect((await job(restarted.endpoint)).json()).toMatchObject({
    phase: "deleted",
    started: false,
    evidence: "never_started",
  });
  expect((await reply(restarted.endpoint, "/v1/jobs", "POST", spec)).json().started).toBe(false);
});

test("rejects unsupported Engine operations before dispatch", async () => {
  const f = await fixture();
  const engine = new Engine(f.engine, "arm64");
  const count = f.calls.length;
  await expect(engine.send("POST", "/images/create")).rejects.toMatchObject({
    code: "engine_route_denied",
  });
  await expect(engine.send("POST", "/containers/test/exec")).rejects.toMatchObject({
    code: "engine_route_denied",
  });
  await expect(engine.send("POST", "/system/prune")).rejects.toMatchObject({
    code: "engine_route_denied",
  });
  expect(f.calls.length).toBe(count);
});
test("requires dedicated label and pinned local image on every new job", async () => {
  const {
    app: { endpoint },
    state,
    policy,
  } = await fixture();
  expect((await reply(endpoint, "/v1/health")).status).toBe(200);
  for (const label of [undefined, "dev.cow-harness.sandbox-engine=shared"]) {
    state.dedicated = label;
    expect((await reply(endpoint, "/v1/jobs", "POST", spec)).json().error).toBe(
      "engine_not_dedicated",
    );
  }
  state.dedicated = marker;
  for (const change of [
    { image: false },
    { image: true, arch: "amd64" },
    { arch: "arm64", changingImage: true },
  ]) {
    Object.assign(state, change);
    expect((await reply(endpoint, "/v1/jobs", "POST", spec)).json().error).toBe("image_not_ready");
  }
  expect(policy).toHaveLength(0);
});
test("archives only after observed exit and keeps bounded output", async () => {
  const {
    app: { endpoint },
    finish,
    state,
  } = await fixture();
  expect((await reply(endpoint, "/v1/jobs", "POST", spec)).status).toBe(201);
  expect(
    (
      await job(endpoint, "/input", "PUT", undefined, {
        "content-length": String(archiveBytes + 1),
      })
    ).status,
  ).toBe(413);
  expect((await job(endpoint, "/input", "PUT", rawTar())).status).toBe(204);
  const started = await job(endpoint, "/start", "POST");
  expect(started.status).toBe(202);
  expect(started.json().started).toBe(true);
  expect((await job(endpoint, "/result")).status).toBe(409);
  finish();
  await expect
    .poll(async () => (await job(endpoint)).json())
    .toMatchObject({ phase: "exited", exitCode: 17, started: true });
  expect((await job(endpoint)).json()).toMatchObject({
    evidence: "stopped",
    startedAt: dead.StartedAt,
    finishedAt: dead.FinishedAt,
  });
  expect((await job(endpoint)).json()).not.toHaveProperty("stdout");
  const stdout = (await job(endpoint, "/logs")).json().stdout as {
    text: string;
    truncated: boolean;
  };
  expect(stdout.text).toHaveLength(65536);
  expect(stdout.truncated).toBe(true);
  expect((await job(endpoint, "/result")).body.toString()).toBe("archive");
  expect((await job(endpoint, "", "DELETE")).json()).toMatchObject({
    phase: "deleted",
    started: true,
    evidence: "stopped",
    startedAt: dead.StartedAt,
    finishedAt: dead.FinishedAt,
  });
  expect(state.containers.size + state.volumes.size).toBe(0);
  expect((await reply(endpoint, "/v1/jobs", "POST", spec)).json().phase).toBe("deleted");
  expect(state.counter).toBe(1);
});
test("cancellation remains unconfirmed without independent termination evidence", async () => {
  const {
    app: { endpoint },
    state,
    calls,
  } = await fixture();
  state.ignoreKill = true;
  state.disconnectWait = true;
  await reply(endpoint, "/v1/jobs", "POST", spec);
  await job(endpoint, "/start", "POST");
  expect((await job(endpoint, "/cancel", "POST")).json()).toMatchObject({
    phase: "unconfirmed",
    started: true,
  });
  expect(calls.some((c) => c.endsWith("/kill"))).toBe(true);
  expect((await job(endpoint, "/result")).status).toBe(409);
  expect((await job(endpoint, "", "DELETE")).status).toBe(409);
  expect(state.volumes.size).toBe(1);
});
test("restart interrupts, verifies both labels, and cannot replay a known job", async () => {
  const f = await fixture();
  await reply(f.app.endpoint, "/v1/jobs", "POST", spec);
  await job(f.app.endpoint, "/start", "POST");
  const original = [...f.state.containers.values()][0];
  if (!original) throw Error("missing fixture container");
  const saved = original.Config.Labels;
  original.Config.Labels = { [installLabel]: "other-install", [jobLabel]: original.name };
  f.app.close();
  const restarted = await f.boot();
  await expect.poll(async () => (await job(restarted.endpoint)).json().phase).toBe("unconfirmed");
  expect(f.calls.some((c) => c.endsWith("/kill"))).toBe(false);
  original.Config.Labels = saved;
  await expect.poll(async () => (await job(restarted.endpoint)).json().phase).toBe("interrupted");
  expect((await reply(restarted.endpoint, "/v1/jobs", "POST", spec)).json()).toMatchObject({
    phase: "interrupted",
    started: true,
  });
  expect(f.state.counter).toBe(1);
});

test("timeout enforces cancellation, while a completed or never-started job is not killed", async () => {
  const {
    app: { endpoint },
    calls,
    state,
  } = await fixture();
  await reply(endpoint, "/v1/jobs", "POST", { ...spec, timeoutMs: 20 });
  await job(endpoint, "/start", "POST");
  await expect.poll(async () => (await job(endpoint)).json().phase).toBe("timed_out");
  const count = calls.filter((c) => c.endsWith("/kill")).length;
  expect(count).toBe(1);
  expect((await job(endpoint, "/cancel", "POST")).json().phase).toBe("timed_out");
  expect((await job(endpoint, "", "DELETE")).status).toBe(200);
  await reply(endpoint, "/v1/jobs", "POST", { ...spec, jobId: "unused" });
  expect((await reply(endpoint, "/v1/jobs/unused/cancel", "POST")).json().phase).toBe("cancelled");
  expect(calls.filter((c) => c.endsWith("/kill"))).toHaveLength(count);
  expect(state.counter).toBe(2);
});

test("wait response alone cannot prove termination when Engine reports a nonzero PID", async () => {
  const {
    app: { endpoint },
    state,
  } = await fixture();
  state.killState = { ...dead, Pid: 123 };
  await reply(endpoint, "/v1/jobs", "POST", spec);
  await job(endpoint, "/start", "POST");
  await job(endpoint, "/cancel", "POST");
  expect((await job(endpoint)).json().phase).toBe("unconfirmed");
  expect((await job(endpoint, "/result")).status).toBe(409);
  expect(state.volumes.size).toBe(1);
});

test("an unacknowledged start needs confirmed removal, not a created snapshot", async () => {
  const f = await fixture();
  f.state.disconnectStart = true;
  f.state.ignoreKill = true;
  f.state.failDelete = true;
  await reply(f.app.endpoint, "/v1/jobs", "POST", spec);
  expect((await job(f.app.endpoint, "/start", "POST")).status).toBe(503);
  expect((await job(f.app.endpoint)).json()).toMatchObject({ started: true, evidence: "unknown" });
  await job(f.app.endpoint, "/cancel", "POST");
  expect((await job(f.app.endpoint)).json()).toMatchObject({
    phase: "unconfirmed",
    evidence: "unknown",
  });
  expect((await job(f.app.endpoint, "", "DELETE")).status).toBe(409);
  f.app.close();
  f.state.failDelete = false;
  const restarted = await f.boot();
  await expect
    .poll(async () => (await job(restarted.endpoint)).json())
    .toMatchObject({ phase: "interrupted", started: true, evidence: "removed" });
  expect((await job(restarted.endpoint, "", "DELETE")).json()).toMatchObject({
    phase: "deleted",
    evidence: "removed",
  });
  expect(f.state.volumes.size).toBe(0);
});

test.each([400, 500])(
  "failed start %i releases allocation only after non-force removal",
  async (code) => {
    const f = await fixture();
    f.state.failStart = code;
    f.state.ignoreKill = true;
    await createJob(f.app.endpoint);
    expect((await job(f.app.endpoint, "/start", "POST")).status).toBe(502);
    expect((await job(f.app.endpoint)).json().evidence).toBe("unknown");
    await job(f.app.endpoint, "/cancel", "POST");
    await expect
      .poll(async () => (await job(f.app.endpoint)).json())
      .toMatchObject({ phase: "interrupted", started: true, evidence: "removed" });
    expect((await job(f.app.endpoint, "/result")).status).toBe(409);
    expect((await job(f.app.endpoint, "", "DELETE")).json()).toMatchObject({
      phase: "deleted",
      evidence: "removed",
    });
    expect(f.state.containers.size + f.state.volumes.size).toBe(0);
  },
);
test("two rejected starts free both slots without removing volumes until cleanup", async () => {
  const f = await fixture();
  f.state.failStart = 400;
  f.state.ignoreKill = true;
  for (const id of ["one", "two"]) {
    await reply(f.app.endpoint, "/v1/jobs", "POST", { ...spec, jobId: id });
    expect((await reply(f.app.endpoint, "/v1/jobs/" + id + "/start", "POST")).status).toBe(502);
    await reply(f.app.endpoint, "/v1/jobs/" + id + "/cancel", "POST");
  }
  for (const id of ["one", "two"])
    await expect
      .poll(async () => (await reply(f.app.endpoint, "/v1/jobs/" + id)).json().evidence)
      .toBe("removed");
  expect(f.state.volumes.size).toBe(2);
  expect(
    (await reply(f.app.endpoint, "/v1/jobs", "POST", { ...spec, jobId: "third" })).status,
  ).toBe(201);
});
test("late start defeats non-force delete; retry kills and proves stopped", async () => {
  const f = await fixture();
  f.state.disconnectStart = true;
  f.state.ignoreKill = true;
  f.state.lateStartOnDelete = true;
  await createJob(f.app.endpoint);
  expect((await job(f.app.endpoint, "/start", "POST")).status).toBe(503);
  await job(f.app.endpoint, "/cancel", "POST");
  expect((await job(f.app.endpoint)).json().evidence).toBe("unknown");
  await expect
    .poll(async () => (await job(f.app.endpoint)).json())
    .toMatchObject({ phase: "interrupted", evidence: "stopped" });
  expect(f.state.containers.size).toBe(1);
});
test("unpersisted removal intent never sends delete", async () => {
  const f = await fixture();
  f.state.failStart = 400;
  f.state.ignoreKill = true;
  await createJob(f.app.endpoint);
  await job(f.app.endpoint, "/start", "POST");
  await f.blockJournalWrites();
  await job(f.app.endpoint, "/cancel", "POST");
  expect((await job(f.app.endpoint)).json().evidence).toBe("unknown");
  expect(f.state.containers.size).toBe(1);
  expect(f.calls.some((c) => c.startsWith("DELETE /containers/"))).toBe(false);
  f.app.close();
  await rm(f.journalFile + ".next", { recursive: true });
  const restarted = await f.boot();
  await expect.poll(async () => (await job(restarted.endpoint)).json().evidence).toBe("removed");
});
test("durable removal intent and absence survive failed proof fsync and restart", async () => {
  const f = await fixture();
  f.state.failStart = 400;
  f.state.ignoreKill = true;
  await createJob(f.app.endpoint);
  await job(f.app.endpoint, "/start", "POST");
  f.state.afterDelete = async () => {
    await f.blockJournalWrites();
  };
  await job(f.app.endpoint, "/cancel", "POST");
  await expect.poll(() => f.state.containers.size).toBe(0);
  expect((await job(f.app.endpoint)).json().evidence).toBe("unknown");
  const record = JSON.parse(await readFile(f.journalFile, "utf8")).jobs[0];
  expect(record.removalIntent).toBe(true);
  f.app.close();
  await rm(f.journalFile + ".next", { recursive: true });
  const restarted = await f.boot();
  await expect
    .poll(async () => (await job(restarted.endpoint)).json())
    .toMatchObject({ evidence: "removed", started: true });
});
test("restart after writing removal intent but before deletion retries deletion", async () => {
  const f = await fixture();
  f.state.failStart = 400;
  f.state.ignoreKill = true;
  f.state.failDelete = true;
  await createJob(f.app.endpoint);
  await job(f.app.endpoint, "/start", "POST");
  await job(f.app.endpoint, "/cancel", "POST");
  expect(JSON.parse(await readFile(f.journalFile, "utf8")).jobs[0].removalIntent).toBe(true);
  expect(f.state.containers.size).toBe(1);
  expect((await job(f.app.endpoint)).json().evidence).toBe("unknown");
  f.app.close();
  f.state.failDelete = false;
  const restarted = await f.boot();
  await expect.poll(async () => (await job(restarted.endpoint)).json().evidence).toBe("removed");
});
test("contradictory created or no start intent cannot authorize removal", async () => {
  const f = await fixture();
  f.state.ignoreKill = true;
  await createJob(f.app.endpoint);
  const c = [...f.state.containers.values()][0]!;
  c.state = { ...fresh, Pid: 123 };
  await job(f.app.endpoint, "/cancel", "POST");
  c.state = fresh;
  await job(f.app.endpoint, "/cancel", "POST");
  expect((await job(f.app.endpoint)).json().evidence).toBe("unknown");
  expect(f.state.containers.size).toBe(1);
  expect(f.calls.some((c) => c.startsWith("DELETE /containers/"))).toBe(false);
});
const activePhases = ["timed_out", "cancelled", "interrupted"];
const createJob = (endpoint: Transport, timeoutMs = 5000) =>
  reply(endpoint, "/v1/jobs", "POST", { ...spec, timeoutMs });
const kills = (calls: string[]) => calls.filter((call) => call.endsWith("/kill")).length;

test("failed allocation releases its slot and uses the first reason", async () => {
  const { app, state } = await fixture();
  state.failCreate = true;
  expect((await createJob(app.endpoint)).status).toBeGreaterThanOrEqual(500);
  expect((await job(app.endpoint, "/cancel", "POST")).json()).toMatchObject({
    phase: "interrupted",
    evidence: "never_started",
  });
  expect((await job(app.endpoint, "", "DELETE")).json()).toMatchObject({
    phase: "deleted",
    evidence: "never_started",
  });
  state.failCreate = false;
  expect((await reply(app.endpoint, "/v1/jobs", "POST", { ...spec, jobId: "other" })).status).toBe(
    201,
  );
});

test.each(["deadline", "operator cancellation", "startup recovery"])(
  "terminal Engine confirmation is independent of journal writes: %s",
  async (path) => {
    const { app, boot, state, calls, blockJournalWrites } = await fixture();
    const timeoutMs = path === "deadline" ? 150 : 5000;
    expect((await createJob(app.endpoint, timeoutMs)).status).toBe(201);
    expect((await job(app.endpoint, "/start", "POST")).status).toBe(202);
    await blockJournalWrites();
    let current = app;
    if (path === "operator cancellation") {
      const response = await job(current.endpoint, "/cancel", "POST");
      expect(response.json().phase).toBe("cancelled");
    }
    if (path === "startup recovery") {
      app.close();
      current = await boot();
    }
    await expect.poll(() => kills(calls)).toBe(1);
    await expect.poll(() => [...state.containers.values()][0]?.state).toMatchObject(dead);
    expect((await createJob(current.endpoint)).status).toBe(503);
    expect((await job(current.endpoint, "/result")).status).toBe(503);
    expect((await job(current.endpoint)).json().evidence).toBe("unknown");
  },
);

test("graceful shutdown closes admission and confirms active work through the Engine", async () => {
  const { app, calls, state } = await fixture();
  expect((await createJob(app.endpoint)).status).toBe(201);
  expect((await job(app.endpoint, "/start", "POST")).status).toBe(202);
  expect(await app.shutdown()).toBe(true);
  expect(kills(calls)).toBe(1);
  expect([...state.containers.values()][0]?.state).toMatchObject(dead);
  await expect(createJob(app.endpoint)).rejects.toThrow();
});

test("shutdown does not claim success when Engine termination is unconfirmed", async () => {
  const { app, calls, state } = await fixture();
  expect((await createJob(app.endpoint)).status).toBe(201);
  expect((await job(app.endpoint, "/start", "POST")).status).toBe(202);
  state.ignoreKill = true;
  expect(await app.shutdown()).toBe(false);
  expect(kills(calls)).toBe(1);
});

test("startup retries Engine validation without a client request", async () => {
  const { app, boot, calls, state } = await fixture();
  expect((await createJob(app.endpoint)).status).toBe(201);
  expect((await job(app.endpoint, "/start", "POST")).status).toBe(202);
  app.close();
  state.dedicated = undefined;
  const info = () => calls.filter((call) => call === "GET /info").length;
  const before = info();
  await boot();
  await expect.poll(info).toBeGreaterThan(before);
  expect(kills(calls)).toBe(0);
  state.dedicated = marker;
  await expect.poll(() => kills(calls)).toBe(1);
});

test("repeated cancel retains only one delayed termination retry per job", async () => {
  const { app, calls, state } = await fixture();
  expect((await createJob(app.endpoint)).status).toBe(201);
  expect((await job(app.endpoint, "/start", "POST")).status).toBe(202);
  state.ignoreKill = true;
  for (let i = 0; i < 4; i++) {
    expect((await job(app.endpoint, "/cancel", "POST")).json().phase).toBe("unconfirmed");
  }
  const count = kills(calls);
  await new Promise((resolve) => setTimeout(resolve, 400));
  expect(kills(calls)).toBe(count + 1);
});

test("cancel preserves deletion in progress and allows cleanup to be retried", async () => {
  const { app, state } = await fixture();
  expect((await createJob(app.endpoint)).status).toBe(201);
  expect(activePhases).toContain((await job(app.endpoint, "/cancel", "POST")).json().phase);
  state.failVolumeDelete = true;
  expect((await job(app.endpoint, "", "DELETE")).status).toBeGreaterThanOrEqual(500);
  expect((await job(app.endpoint, "/cancel", "POST")).json().phase).toBe("deleting");
  state.failVolumeDelete = false;
  expect((await job(app.endpoint, "", "DELETE")).json().phase).toBe("deleted");
});

function rawTar() {
  const tar = Buffer.alloc(1536);
  for (const [offset, value] of [
    [0, "fixture.txt"],
    [100, "0000644\0"],
    [108, "0000000\0"],
    [116, "0000000\0"],
    [124, "00000000000\0"],
    [136, "00000000000\0"],
    [156, "0"],
    [257, "ustar\0"],
    [263, "00"],
  ] as const)
    tar.write(value, offset);
  tar.fill(32, 148, 156);
  const sum = tar.subarray(0, 512).reduce((n, byte) => n + byte, 0);
  tar.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148);
  return tar;
}
function deferred() {
  let release = () => {};
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}
const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 50));

test("smoke launch requires the selected Engine and socket to report the same non-empty ID", () => {
  expect(sameEngine("expected-engine", "expected-engine")).toBe(true);
  expect(sameEngine("expected-engine", "other-engine")).toBe(false);
  expect(sameEngine("expected-engine", undefined)).toBe(false);
  expect(sameEngine("", "")).toBe(false);
});

test("offline smoke fails if interfaces include another device or a write lacks EROFS", async () => {
  const source = await readFile(
    new URL("../../../deploy/sandbox-smoke.mjs", import.meta.url),
    "utf8",
  );
  const script = source.match(
    /String.raw`(const a=require[\s\S]*?setTimeout\(\(\)=>\{\},3000\))`/,
  )?.[1];
  expect(script).toBeTruthy();
  async function run(interfaces: string[], error: string) {
    const assertions = (await import("node:assert")).strict;
    const fakeSocket = { on: (_event: string, _fn: unknown) => fakeSocket, setTimeout() {} };
    const fs = {
      existsSync: () => true,
      readFileSync: (path: string) =>
        path === "/proc/self/status"
          ? "CapEff: 0\nNoNewPrivs: 1\n"
          : path === "probe.txt"
            ? "probe"
            : "96",
      statSync: () => ({ uid: 1000, mode: 0o755 }),
      writeFileSync: () => {
        throw Object.assign(Error("test"), { code: error });
      },
    };
    const stubs: Record<string, unknown> = {
      "node:assert/strict": assertions,
      "node:fs": fs,
      "node:net": { connect: () => fakeSocket },
      "node:os": {
        networkInterfaces: () => Object.fromEntries(interfaces.map((key) => [key, []])),
      },
    };
    runInNewContext(script ?? "", {
      require: (key: string) => stubs[key],
      process: { getuid: () => 1000 },
      setTimeout() {},
    });
  }
  await expect(run(["lo"], "EROFS")).resolves.toBeUndefined();
  await expect(run(["lo", "other"], "EROFS")).rejects.toThrow();
  await expect(run(["lo"], "EACCES")).rejects.toThrow();
});

test("input rejects short and invalid tar headers without dispatching to the Engine", async () => {
  const { app, calls } = await fixture();
  expect((await createJob(app.endpoint)).status).toBe(201);
  const corrupted = rawTar();
  corrupted[0] = 0;
  for (const invalid of [Buffer.alloc(511), Buffer.alloc(512), corrupted, gzipSync(rawTar())]) {
    const reply = await job(app.endpoint, "/input", "PUT", invalid);
    expect(reply.status).toBe(400);
    expect(reply.json().error).toBe("invalid_tar_header");
  }
  expect(calls.filter((line) => line.startsWith("PUT "))).toHaveLength(0);
  expect((await job(app.endpoint, "/input", "PUT", rawTar())).status).toBe(204);
});

test("Engine admission requires builtin seccomp and CPU, PID and memory limits but not swap", async () => {
  const { app, state, calls } = await fixture();
  expect((await reply(app.endpoint, "/v1/health")).status).toBe(200);
  for (const key of ["MemoryLimit", "PidsLimit", "CpuCfsQuota", "CpuCfsPeriod"] as const) {
    state.info[key] = false;
    expect((await createJob(app.endpoint)).json().error).toBe("engine_policy_unsupported");
    state.info[key] = true;
  }
  state.info.SecurityOptions = ["name=seccomp,profile=unconfined"];
  expect((await createJob(app.endpoint)).json().error).toBe("engine_policy_unsupported");
  expect(calls).not.toContain("POST /containers/create");
});

test("disconnected queued starts are dropped, while disconnected cancellation still runs", async () => {
  const { app, state, calls } = await fixture();
  expect((await createJob(app.endpoint)).status).toBe(201);
  const upload = deferred();
  state.holdUpload = upload.promise;
  const submitted = job(app.endpoint, "/input", "PUT", rawTar());
  await expect.poll(() => calls.some((c) => c.startsWith("PUT "))).toBe(true);
  async function disconnect(tail: string) {
    const req = request({
      ...app.endpoint,
      path: `/v1/jobs/job${tail}`,
      method: "POST",
      agent: false,
      headers: fence,
    });
    req.on("error", () => undefined);
    req.end();
    await tick();
    req.destroy();
    await tick();
  }
  await disconnect("/start");
  upload.release();
  expect((await submitted).status).toBe(204);
  expect((await job(app.endpoint)).json().phase).toBe("ready");
  expect(calls.some((c) => c.endsWith("/start"))).toBe(false);

  const start = deferred();
  state.holdStart = start.promise;
  const starting = job(app.endpoint, "/start", "POST");
  await expect.poll(() => calls.some((c) => c.endsWith("/start"))).toBe(true);
  await disconnect("/cancel");
  start.release();
  expect((await starting).status).toBe(202);
  await expect.poll(async () => (await job(app.endpoint)).json().phase).toBe("cancelled");
});

test("listener caps simultaneous connections", async () => {
  const { app } = await fixture();
  const connect = () => createConnection(app.endpoint);
  for (let i = 0; i < connectionLimit; i++) {
    const socket = connect();
    clear.push(() => {
      socket.destroy();
    });
    await new Promise<void>((resolve, reject) => {
      socket.once("connect", resolve);
      socket.once("error", reject);
    });
  }
  const extra = connect();
  clear.push(() => {
    extra.destroy();
  });
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(Error("excess connection admitted")), 1000);
    extra.on("error", () => undefined);
    extra.on("close", () => {
      clearTimeout(timer);
      resolve();
    });
  });
});

test("restart leaves deleting jobs eligible for cleanup without reserving execution slots", async () => {
  const { app, boot, state } = await fixture();
  for (const jobId of ["job", "second"]) {
    const path = `/v1/jobs/${jobId}`;
    expect((await reply(app.endpoint, "/v1/jobs", "POST", { ...spec, jobId })).status).toBe(201);
    expect((await reply(app.endpoint, `${path}/cancel`, "POST")).status).toBe(200);
    state.failVolumeDelete = true;
    expect((await reply(app.endpoint, path, "DELETE")).status).toBeGreaterThanOrEqual(500);
  }
  app.close();
  const current = await boot();
  expect((await job(current.endpoint)).json().phase).toBe("deleting");
  expect(
    (await reply(current.endpoint, "/v1/jobs", "POST", { ...spec, jobId: "third" })).status,
  ).toBe(201);
  expect(
    (await reply(current.endpoint, "/v1/jobs", "POST", { ...spec, jobId: "fourth" })).status,
  ).toBe(201);
  expect(
    (await reply(current.endpoint, "/v1/jobs", "POST", { ...spec, jobId: "fifth" })).json().error,
  ).toBe("busy");
  state.failVolumeDelete = false;
  expect((await job(current.endpoint, "", "DELETE")).json().phase).toBe("deleted");
});

test("status and cancellation bypass upload awaiting Engine response", async () => {
  const { app, state, calls } = await fixture();
  await createJob(app.endpoint);
  const upload = deferred();
  state.holdUpload = upload.promise;
  const pending = job(app.endpoint, "/input", "PUT", rawTar()).catch(() => undefined);
  try {
    await expect.poll(() => calls.some((line) => line.startsWith("PUT "))).toBe(true);
    expect((await job(app.endpoint)).json().phase).toBe("uploading");
    expect((await job(app.endpoint, "/cancel", "POST")).status).toBe(200);
    // The Engine response is still blocked: aborting the stream must not wait for it.
    await pending;
    await expect
      .poll(async () => (await job(app.endpoint)).json())
      .toMatchObject({ phase: "cancelled", evidence: "never_started" });
    expect((await job(app.endpoint, "/start", "POST")).status).toBe(409);
    expect(calls.some((line) => line.endsWith("/start"))).toBe(false);
  } finally {
    upload.release();
  }
});
test("cancel intent during pre-start inspection prevents Engine start", async () => {
  const { app, state, calls } = await fixture();
  await createJob(app.endpoint);
  const inspect = deferred();
  state.holdInspect = inspect.promise;
  const before = calls.filter((c) => c.endsWith("/json")).length;
  const starting = job(app.endpoint, "/start", "POST").catch(() => undefined);
  try {
    await expect
      .poll(() => calls.filter((c) => c.endsWith("/json")).length)
      .toBeGreaterThan(before);
    expect((await job(app.endpoint, "/cancel", "POST")).status).toBe(200);
    inspect.release();
    expect((await starting)?.status).toBe(409);
    expect(calls.some((line) => line.endsWith("/start"))).toBe(false);
    await expect
      .poll(async () => (await job(app.endpoint)).json())
      .toMatchObject({ phase: "cancelled", evidence: "never_started" });
  } finally {
    inspect.release();
  }
});
test("cancel while Engine start is awaiting acknowledgement returns before start completes", async () => {
  const { app, state, calls } = await fixture();
  await createJob(app.endpoint);
  const start = deferred();
  state.holdStart = start.promise;
  const starting = job(app.endpoint, "/start", "POST").catch(() => undefined);
  try {
    await expect.poll(() => calls.some((line) => line.endsWith("/start"))).toBe(true);
    expect((await job(app.endpoint, "/cancel", "POST")).json().evidence).toBe("unknown");
    expect((await job(app.endpoint)).json().evidence).toBe("unknown");
    expect(calls.some((line) => line.endsWith("/kill"))).toBe(false);
    start.release();
    await starting;
    await expect
      .poll(async () => (await job(app.endpoint)).json())
      .toMatchObject({ phase: "cancelled", evidence: "stopped" });
  } finally {
    start.release();
  }
});
test.each(["result", "logs"] as const)(
  "status and cancel do not wait for a stalled %s",
  async (kind) => {
    const { app, state, calls, finish } = await fixture();
    await createJob(app.endpoint);
    await job(app.endpoint, "/start", "POST");
    finish();
    await expect.poll(async () => (await job(app.endpoint)).json().phase).toBe("exited");
    const hold = deferred();
    if (kind === "result") state.holdResult = hold.promise;
    else state.holdLogs = hold.promise;
    const waiting = job(app.endpoint, `/${kind}`).catch(() => undefined);
    try {
      await expect
        .poll(() =>
          calls.some(
            (line) =>
              line.startsWith("GET ") && line.endsWith(kind === "result" ? "/archive" : "/logs"),
          ),
        )
        .toBe(true);
      expect((await job(app.endpoint)).json().evidence).toBe("stopped");
      expect((await job(app.endpoint, "/cancel", "POST")).status).toBe(200);
      await waiting;
    } finally {
      hold.release();
    }
  },
);

test("terminal proof and Engine timestamps survive deletion and a restart", async () => {
  const f = await fixture();
  await createJob(f.app.endpoint);
  await job(f.app.endpoint, "/start", "POST");
  f.finish();
  const wanted = { evidence: "stopped", startedAt: dead.StartedAt, finishedAt: dead.FinishedAt };
  await expect.poll(async () => (await job(f.app.endpoint)).json()).toMatchObject(wanted);
  expect((await job(f.app.endpoint, "", "DELETE")).json()).toMatchObject(wanted);
  f.app.close();
  const restarted = await f.boot();
  expect((await job(restarted.endpoint)).json()).toMatchObject({ ...wanted, phase: "deleted" });
});
test("missing container after an accepted start is not proof", async () => {
  const f = await fixture();
  await createJob(f.app.endpoint);
  await job(f.app.endpoint, "/start", "POST");
  f.state.containers.clear();
  expect((await job(f.app.endpoint, "/cancel", "POST")).json()).toMatchObject({
    phase: "unconfirmed",
    evidence: "unknown",
  });
  expect((await job(f.app.endpoint, "", "DELETE")).status).toBe(409);
});

test("cancellation interrupts an incomplete tar header without waiting for the sender", async () => {
  const { app, calls } = await fixture();
  await createJob(app.endpoint);
  const partial = request({
    ...app.endpoint,
    path: "/v1/jobs/job/input",
    method: "PUT",
    agent: false,
    headers: fence,
  });
  partial.on("error", () => undefined);
  clear.push(() => {
    partial.destroy();
  });
  partial.write(rawTar().subarray(0, 32));
  const before = calls.filter((line) => line.endsWith("/json")).length;
  await expect
    .poll(() => calls.filter((line) => line.endsWith("/json")).length)
    .toBeGreaterThan(before);
  expect((await job(app.endpoint, "/cancel", "POST")).status).toBe(200);
  await expect
    .poll(async () => (await job(app.endpoint)).json())
    .toMatchObject({ phase: "cancelled", evidence: "never_started" });
  expect(calls.some((line) => line.startsWith("PUT "))).toBe(false);
});

test.each([
  { ...fresh, Running: true },
  { ...fresh, Pid: 123 },
  { ...fresh, StartedAt: dead.StartedAt },
  { ...fresh, FinishedAt: dead.FinishedAt },
])(
  "contradictory created snapshot cannot prove never-started or admit a start",
  async (snapshot) => {
    const f = await fixture();
    await createJob(f.app.endpoint);
    const resource = [...f.state.containers.values()][0];
    if (!resource) throw Error("missing fixture container");
    resource.state = snapshot;
    f.state.ignoreKill = true;
    expect((await job(f.app.endpoint, "/start", "POST")).status).toBe(409);
    expect(f.calls.some((line) => line.endsWith("/start"))).toBe(false);
    expect((await job(f.app.endpoint, "/cancel", "POST")).json().evidence).toBe("unknown");
    expect((await job(f.app.endpoint, "", "DELETE")).status).toBe(409);
  },
);
test("contradictory created snapshot invalidates no-start proof before delete", async () => {
  const f = await fixture();
  await createJob(f.app.endpoint);
  expect((await job(f.app.endpoint, "/cancel", "POST")).json().evidence).toBe("never_started");
  const resource = [...f.state.containers.values()][0];
  if (!resource) throw Error("missing fixture container");
  resource.state = { ...fresh, Running: true, Pid: 123 };
  expect((await job(f.app.endpoint, "", "DELETE")).status).toBe(409);
  expect((await job(f.app.endpoint)).json().evidence).toBe("unknown");
  expect(f.state.containers.size).toBe(1);
});

test("durable no-start intent and missing container prove never started", async () => {
  const f = await fixture();
  await createJob(f.app.endpoint);
  f.state.containers.clear();
  expect((await job(f.app.endpoint, "/cancel", "POST")).json()).toMatchObject({
    evidence: "never_started",
    started: false,
  });
  expect((await job(f.app.endpoint, "", "DELETE")).json().evidence).toBe("never_started");
});
test("a contradictory created snapshot remains unconfirmed after restart and absence", async () => {
  const f = await fixture();
  await createJob(f.app.endpoint);
  const resource = [...f.state.containers.values()][0];
  if (!resource) throw Error("missing fixture container");
  resource.state = { ...fresh, Pid: 123 };
  f.state.ignoreKill = true;
  expect((await job(f.app.endpoint, "/cancel", "POST")).json().evidence).toBe("unknown");
  f.app.close();
  f.state.containers.clear();
  const restarted = await f.boot();
  expect((await job(restarted.endpoint, "/cancel", "POST")).json().evidence).toBe("unknown");
  expect((await job(restarted.endpoint, "", "DELETE")).status).toBe(409);
});

test("failed creation retains no-start proof after delete and restart", async () => {
  const f = await fixture();
  f.state.failCreate = true;
  expect((await createJob(f.app.endpoint)).status).toBeGreaterThanOrEqual(500);
  expect((await job(f.app.endpoint, "/cancel", "POST")).json().evidence).toBe("never_started");
  expect((await job(f.app.endpoint, "", "DELETE")).json().evidence).toBe("never_started");
  f.app.close();
  const restarted = await f.boot();
  expect((await job(restarted.endpoint)).json()).toMatchObject({
    phase: "deleted",
    evidence: "never_started",
    started: false,
  });
});
test("missing container after durable start intent remains unknown", async () => {
  const f = await fixture();
  await createJob(f.app.endpoint);
  await job(f.app.endpoint, "/start", "POST");
  f.state.containers.clear();
  expect((await job(f.app.endpoint, "/cancel", "POST")).json().evidence).toBe("unknown");
});

test("pending non-force removal never yields proof before the Engine responds", async () => {
  const f = await fixture();
  f.state.failStart = 400;
  f.state.ignoreKill = true;
  let release = () => {};
  f.state.holdDelete = new Promise<void>((resolve) => {
    release = resolve;
  });
  await createJob(f.app.endpoint);
  await job(f.app.endpoint, "/start", "POST");
  const pending = job(f.app.endpoint, "/cancel", "POST");
  try {
    await expect.poll(() => f.calls.some((c) => c.startsWith("DELETE /containers/"))).toBe(true);
    expect((await job(f.app.endpoint)).json().evidence).toBe("unknown");
    expect(f.state.containers.size).toBe(1);
  } finally {
    release();
  }
  await pending;
  await expect.poll(async () => (await job(f.app.endpoint)).json().evidence).toBe("removed");
});
test("restart after durable start intent before the request removes a created container", async () => {
  const f = await fixture();
  f.state.ignoreKill = true;
  await createJob(f.app.endpoint);
  f.app.close();
  // Model the exact on-disk intent boundary before the Engine start request.
  const journal = JSON.parse(await readFile(f.journalFile, "utf8"));
  journal.jobs[0].phase = "starting";
  journal.jobs[0].startIntent = true;
  await writeFile(f.journalFile, JSON.stringify(journal));
  const restarted = await f.boot();
  await expect
    .poll(async () => (await job(restarted.endpoint)).json())
    .toMatchObject({ phase: "interrupted", started: true, evidence: "removed" });
  expect(f.calls.some((c) => c.endsWith("/start"))).toBe(false);
});
