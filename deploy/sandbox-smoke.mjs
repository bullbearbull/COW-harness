import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmod, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { createServer, request } from "node:http";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Engine, sameEngine } from "/app/src/engine.ts";
import { launch } from "/app/src/launcher.ts";

const socket = "/run/cow-sandbox/launcher.sock";
const engineSocket = "/run/cow-engine.sock";
const generation = "12345678-abcd-4abc-8abc-123456789abc";
const fence = {
  "x-cow-session": "synthetic",
  "x-cow-issue": "synthetic",
  "x-cow-generation": generation,
};
const label = "dev.cow-harness.sandbox-install";
const arch = process.arch === "x64" ? "amd64" : process.arch;
const stateDir = "/var/lib/cow-sandbox";
const names = ["archive", "cancel", "restart", "bad-cwd"];

function query(path, method = "GET", body, socketPath = socket, contentType) {
  return new Promise((resolve, reject) => {
    const headers = body ? { ...fence, "content-length": body.length } : fence;
    if (contentType) headers["content-type"] = contentType;
    const req = request(
      { socketPath, path, method, headers, agent: false, signal: AbortSignal.timeout(16000) },
      (res) => {
        const parts = [];
        res.on("data", (part) => parts.push(part));
        res.on("error", reject);
        res.on("end", () => resolve({ status: res.statusCode, raw: Buffer.concat(parts) }));
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}
const json = (r) => JSON.parse(r.raw.toString());
const engineGet = (path) => query(path, "GET", undefined, engineSocket);
const docker = (path) => engineGet(path).then(json);
const job = (name, suffix = "", method = "GET", data) =>
  query(`/v1/jobs/${name}${suffix}`, method, data);
async function check(name, fn) {
  try {
    await fn();
    console.log(`PASS ${name}`);
  } catch (e) {
    console.log(`FAIL ${name}`);
    throw e;
  }
}
async function wait(fn) {
  for (let i = 0; i < 60; i++) {
    const v = await fn();
    if (v) return v;
    await delay(250);
  }
  throw Error("condition not observed");
}
async function rows() {
  const journal = JSON.parse(await readFile(join(stateDir, "journal.json"), "utf8"));
  const filter = encodeURIComponent(
    JSON.stringify({ label: [`${label}=${journal.installation}`] }),
  );
  const containers = (await docker(`/containers/json?all=1&filters=${filter}`)).filter(
    (c) => c.Labels?.[label] === journal.installation,
  );
  const volumes = (await docker(`/volumes?filters=${filter}`)).Volumes.filter(
    (v) => v.Labels?.[label] === journal.installation,
  );
  return { journal, containers, volumes };
}
async function inspect(name) {
  const { journal } = await rows();
  const identifier = journal.jobs.find((j) => j.jobId === name)?.cid;
  assert.ok(identifier);
  return docker(`/containers/${identifier}/json`);
}
function tarFile() {
  const archive = Buffer.alloc(2048);
  for (const [offset, value] of [
    [0, "probe.txt"],
    [100, "0000644\0"],
    [108, "0000000\0"],
    [116, "0000000\0"],
    [124, "00000000005\0"],
    [136, "00000000000\0"],
    [156, "0"],
    [257, "ustar\0"],
    [263, "00"],
    [512, "probe"],
  ]) {
    archive.write(value, offset);
  }
  archive.fill(32, 148, 156);
  archive.write(
    archive
      .subarray(0, 512)
      .reduce((v, b) => v + b, 0)
      .toString(8)
      .padStart(6, "0") + "\0 ",
    148,
  );
  return archive;
}
async function start(jobId, code, copy = false) {
  const spec = {
    jobId,
    sessionId: "synthetic",
    issueId: "synthetic",
    generation,
    argv: ["node", "-e", code],
    cwd: ".",
  };
  assert.equal((await query("/v1/jobs", "POST", Buffer.from(JSON.stringify(spec)))).status, 201);
  if (copy) assert.equal((await job(jobId, "/input", "PUT", tarFile())).status, 204);
  assert.equal((await job(jobId, "/start", "POST")).status, 202);
}
async function health() {
  await wait(async () => {
    try {
      return (await query("/v1/health")).status === 200;
    } catch {
      return false;
    }
  });
}
const expectedEngineId = process.argv[3];
const engineInfo = await docker("/info").catch(() => undefined);
if (!sameEngine(expectedEngineId, engineInfo?.ID)) {
  console.log("BLOCKED context and launcher socket Engine IDs differ or are unavailable");
  process.exit(2);
}
if (process.argv[2] === "identify") {
  console.log("PASS context and launcher socket Engine IDs match");
} else if (process.argv[2] === "exercise") {
  console.log(`INFO Engine swap-limit support: ${String(engineInfo.SwapLimit ?? "unknown")}`);
  await health();
  await check("Unix socket mode 0600", async () => {
    assert.equal((await stat(socket)).mode & 0o777, 0o600);
  });
  const dir = await mkdtemp(join(stateDir, "smoke-"));
  try {
    await check("stale Unix socket replaced", async () => {
      const socketPath = join(dir, "stale.sock");
      const p = spawnSync(process.execPath, [
        "-e",
        'require("node:net").createServer().listen(process.argv[1],()=>process.exit(0))',
        socketPath,
      ]);
      assert.equal(p.status, 0);
      assert.ok((await stat(socketPath)).isSocket());
      const test = await launch({
        listen: { socketPath },
        engine: { socketPath: join(dir, "missing.sock") },
        stateDir: dir,
        arch,
      });
      try {
        assert.equal((await stat(socketPath)).mode & 0o777, 0o600);
      } finally {
        test.close();
      }
    });
    await check("Engine socket absent and denied codes", async () => {
      const missing = new Engine({ socketPath: join(dir, "missing.sock") }, arch);
      await assert.rejects(() => missing.send("GET", "/version"), {
        status: 503,
        code: "engine_socket_missing",
      });
      const socketPath = join(dir, "denied.sock");
      const srv = createServer();
      await new Promise((resolve, reject) => {
        srv.once("error", reject);
        srv.listen(socketPath, resolve);
      });
      try {
        await chmod(socketPath, 0);
        await assert.rejects(() => new Engine({ socketPath }, arch).send("GET", "/version"), {
          status: 503,
          code: "engine_socket_denied",
        });
      } finally {
        srv.close();
      }
    });
    await check("Engine is reachable via Unix socketPath", async () => {
      await new Engine({ socketPath: engineSocket }, arch).verify();
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
  await check("fixed job policy and running Engine inspection", async () => {
    await start(
      "archive",
      String.raw`const a=require('node:assert/strict'),f=require('node:fs'),n=require('node:net'),o=require('node:os');
      a.equal(process.getuid(),1000); a.equal(f.statSync('probe.txt').uid,1000);
      const limits=['/sys/fs/cgroup/pids.max','/sys/fs/cgroup/pids/pids.max'];const limit=limits.find(x=>f.existsSync(x));a.ok(limit);a.equal(f.readFileSync(limit,'utf8').trim(),'96');
      const proc=f.readFileSync('/proc/self/status','utf8');a.match(proc,/CapEff:\s+0+\b/);a.match(proc,/NoNewPrivs:\s+1\b/);
      a.equal(f.readFileSync('probe.txt','utf8'),'probe');
      a.deepEqual(Object.keys(o.networkInterfaces()).sort(),['lo']);
      a.equal(f.statSync('/home/node').uid,process.getuid());a.equal(f.statSync('/home/node').mode & 0o200,0o200);
      a.throws(()=>f.writeFileSync('/home/node/read-only-probe','x'),{code:'EROFS'});
      const s=n.connect(80,'192.0.2.1');s.on('connect',()=>process.exit(3));
      s.on('error',()=>{f.writeFileSync('result.txt','isolated');a.equal(f.statSync('result.txt').uid,1000)});s.setTimeout(500,()=>process.exit(4));setTimeout(()=>{},3000)`,
      true,
    );
    const c = await inspect("archive");
    assert.equal(c.State.Running, true);
    assert.equal(c.HostConfig.NetworkMode, "none");
    assert.equal(c.HostConfig.IpcMode, "private");
    assert.equal(c.HostConfig.CgroupnsMode, "private");
    assert.equal(c.HostConfig.ShmSize, 64 * 1024 * 1024);
    console.log(
      `INFO configured container MemorySwap: ${String(c.HostConfig.MemorySwap ?? "unknown")}`,
    );
    assert.equal(c.HostConfig.ReadonlyRootfs, true);
    assert.equal(c.HostConfig.Privileged, false);
    assert.equal(c.Config.User, "1000:1000");
    assert.deepEqual(c.HostConfig.CapDrop, ["ALL"]);
    assert.equal(c.HostConfig.PidsLimit, 96);
    assert.deepEqual(
      c.Mounts.map((m) => [m.Type, m.Destination]),
      [["volume", "/workspace"]],
    );
  });
  await check("copy ownership, read-only root, no egress, confirmed archive", async () => {
    const j = await wait(async () => {
      const s = json(await job("archive"));
      return s.phase === "exited" && s;
    });
    assert.equal(j.exitCode, 0);
    assert.equal(j.evidence, "stopped");
    assert.ok(Number.isFinite(Date.parse(j.startedAt)));
    assert.ok(Number.isFinite(Date.parse(j.finishedAt)));
    assert.equal(Object.hasOwn(j, "stdout"), false);
    assert.equal((await job("archive", "/logs")).status, 200);
    const output = await job("archive", "/result");
    assert.equal(output.status, 200);
    assert.ok(output.raw.includes(Buffer.from("isolated")));
  });
  const detached = `const f=require('node:fs');if(f.existsSync('probe.txt'))process.exit(9);
    const c=require('node:child_process').spawn(process.execPath,['-e',"require('node:fs').writeFileSync('/workspace/detached.ready','child-started');setInterval(()=>{},60000)"],{stdio:'ignore',detached:true});
    c.unref();setInterval(()=>{},60000)`;
  await check("distinct container and workspace, detached descendant stops", async () => {
    await start("cancel", detached);
    const c = await inspect("cancel");
    assert.notEqual(c.Id, (await inspect("archive")).Id);
    assert.equal(c.State.Running, true);
    await wait(async () => {
      const witness = await engineGet(
        `/containers/${c.Id}/archive?path=%2Fworkspace%2Fdetached.ready`,
      );
      return witness.status === 200 && witness.raw.includes(Buffer.from("child-started"));
    });
    assert.equal((await job("cancel", "/cancel", "POST")).status, 200);
    await wait(async () => json(await job("cancel")).evidence === "stopped");
    const stopped = await inspect("cancel");
    assert.equal(stopped.State.Pid, 0);
    assert.equal(stopped.State.Running, false);
    assert.notEqual(stopped.State.FinishedAt, "0001-01-01T00:00:00Z");
  });
  await check("rejected file cwd start releases its slot with removed evidence", async () => {
    const bad = {
      jobId: "bad-cwd",
      sessionId: "synthetic",
      issueId: "synthetic",
      generation,
      argv: ["node", "--version"],
      cwd: "probe.txt",
    };
    assert.equal((await query("/v1/jobs", "POST", Buffer.from(JSON.stringify(bad)))).status, 201);
    // Docker creates the working directory at allocation. Only this smoke
    // fixture bypasses the launcher's noOverwriteDirNonDir archive protection.
    const { Id: cid } = await inspect("bad-cwd");
    assert.ok(/^[0-9a-f]{64}$/.test(cid));
    assert.equal(
      (
        await query(
          `/containers/${cid}/archive?path=%2Fworkspace`,
          "PUT",
          tarFile(),
          engineSocket,
          "application/x-tar",
        )
      ).status,
      200,
    );
    assert.equal((await job("bad-cwd", "/start", "POST")).status, 502);
    await job("bad-cwd", "/cancel", "POST");
    const proof = await wait(async () => {
      const s = json(await job("bad-cwd"));
      return s.evidence === "removed" && s;
    });
    assert.equal(proof.started, true);
    assert.equal(Object.hasOwn(proof, "startedAt") || Object.hasOwn(proof, "finishedAt"), false);
    assert.equal((await job("bad-cwd", "", "DELETE")).status, 200);
    assert.equal(json(await job("bad-cwd")).evidence, "removed");
  });
  await check("third distinct job staged for launcher restart", async () => {
    await start("restart", detached);
    assert.equal((await rows()).containers.length, 3);
    assert.equal((await inspect("restart")).State.Running, true);
  });
} else if (process.argv[2] === "restart") {
  await health();
  await check("launcher restart leaves the former running job interrupted", async () => {
    const current = await wait(async () => {
      const s = json(await job("restart"));
      return s.phase === "interrupted" && s;
    });
    assert.equal(current.phase, "interrupted");
    assert.equal(current.evidence, "stopped");
    const c = await inspect("restart");
    assert.equal(c.State.Running, false);
    assert.equal(c.State.Pid, 0);
  });
} else if (process.argv[2] === "cleanup") {
  await health();
  await check("current job containers and volumes removed", async () => {
    for (const name of names) {
      const s = await job(name);
      if (s.status === 404) continue;
      if (["prepared", "ready", "running", "unconfirmed"].includes(json(s).phase))
        await job(name, "/cancel", "POST");
      assert.equal((await job(name, "", "DELETE")).status, 200);
    }
    const { containers, volumes } = await rows();
    assert.deepEqual(containers, []);
    assert.deepEqual(volumes, []);
  });
} else throw Error("unknown smoke phase");
