import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { SandboxClient } from "../src/sandbox-client.js";

const clean: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const fn of clean.splice(0).reverse()) await fn();
});
const scope = {
  jobId: randomUUID(),
  issueId: "iss_test",
  sessionId: "ses_test",
  generation: randomUUID(),
};
const status = {
  ...{ jobId: scope.jobId, phase: "prepared", started: false, evidence: "unknown" },
};
const opts = { timeoutMs: 1000 };
const json = (res: ServerResponse, data: unknown, code = 200) => {
  res.writeHead(code, { "content-type": "application/json" });
  res.end(JSON.stringify(data));
};
async function fixture(handler: (req: IncomingMessage, res: ServerResponse) => void) {
  const server = createServer(handler);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  clean.push(() => {
    server.closeAllConnections();
    server.close();
  });
  const addr = server.address();
  if (!addr || typeof addr === "string") throw Error("no address");
  return new SandboxClient({ host: "127.0.0.1", port: addr.port });
}
async function files() {
  const root = await mkdtemp(path.join(os.tmpdir(), "sbx-client-"));
  clean.push(() => rm(root, { recursive: true, force: true }));
  return { input: path.join(root, "in.tar"), output: path.join(root, "out.tar") };
}
it("uses exact paths, scoped headers and no retries", async () => {
  const seen: string[] = [];
  const client = await fixture((req, res) => {
    seen.push(`${req.method} ${req.url}`);
    if (req.url === "/v1/health") return json(res, { ready: true });
    if (req.url === "/v1/jobs") {
      req.resume();
      return json(res, status, 201);
    }
    expect(req.headers["x-cow-session"]).toBe(scope.sessionId);
    expect(req.headers["x-cow-issue"]).toBe(scope.issueId);
    expect(req.headers["x-cow-generation"]).toBe(scope.generation);
    if (req.url?.endsWith("/input")) {
      req.resume();
      req.on("end", () => res.writeHead(204).end());
      return;
    }
    if (req.url?.endsWith("/logs"))
      return json(res, {
        stdout: { text: "hi", truncated: false },
        stderr: { text: "", truncated: false },
      });
    if (req.url?.endsWith("/result")) {
      res.writeHead(200, { "content-type": "application/x-tar", "content-length": "3" });
      return res.end("tar");
    }
    json(res, status, req.url?.endsWith("/start") ? 202 : 200);
  });
  const f = await files();
  await writeFile(f.input, "tar");
  expect(await client.health(opts)).toEqual({ ready: true });
  expect(
    await client.create({ ...scope, argv: ["echo", "test"], cwd: ".", timeoutMs: 50 }, opts),
  ).toEqual(status);
  await client.upload(scope, f.input, opts);
  await client.start(scope, opts);
  await client.status(scope, opts);
  await client.cancel(scope, opts);
  expect((await client.logs(scope, opts)).stdout.text).toBe("hi");
  await client.result(scope, f.output, opts);
  expect(await readFile(f.output, "utf8")).toBe("tar");
  await client.delete(scope, opts);
  expect(seen).toHaveLength(9);
});
it.each([
  ["busy", 409, "rejected"],
  ["not_found", 404, "remote"],
  ["job_conflict", 409, "remote"],
] as const)("classifies %s without interpreting it as stop proof", async (error, code, kind) => {
  let count = 0;
  const client = await fixture((_req, res) => {
    count++;
    json(res, { error }, code);
  });
  await expect(client.status(scope, opts)).rejects.toMatchObject({ kind, status: code });
  expect(count).toBe(1);
});
it.each(["disconnect", "late", "oversize", "wrong phase", "wrong evidence", "wrong id"] as const)(
  "rejects %s as an indeterminate response, never retries",
  async (kind) => {
    let count = 0;
    const client = await fixture((req, res) => {
      count++;
      if (kind === "disconnect") {
        req.socket.destroy();
        return;
      }
      if (kind === "late") {
        setTimeout(() => json(res, status), 100).unref();
        return;
      }
      if (kind === "oversize") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end("x".repeat(2000000));
        return;
      }
      json(res, {
        ...status,
        ...(kind === "wrong phase"
          ? { phase: "new" }
          : kind === "wrong evidence"
            ? { evidence: "new" }
            : { jobId: "other" }),
      });
    });
    await expect(client.status(scope, { timeoutMs: 40 })).rejects.toMatchObject({
      kind: "indeterminate",
    });
    expect(count).toBe(1);
  },
);
it("cancel signal interrupts a pending response", async () => {
  const client = await fixture(() => {});
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 20);
  await expect(client.status(scope, { ...opts, signal: controller.signal })).rejects.toMatchObject({
    kind: "indeterminate",
  });
});
it("truncated result is removed and existing destination is never removed", async () => {
  const client = await fixture((_req, res) => {
    res.writeHead(200, { "content-type": "application/x-tar", "content-length": 20 });
    res.write("short");
    setTimeout(() => res.destroy(), 10).unref();
  });
  const f = await files();
  await expect(client.result(scope, f.output, opts)).rejects.toMatchObject({
    kind: "indeterminate",
  });
  await expect(readFile(f.output)).rejects.toMatchObject({ code: "ENOENT" });
  await writeFile(f.output, "keep");
  await expect(client.result(scope, f.output, opts)).rejects.toMatchObject({ kind: "rejected" });
  expect(await readFile(f.output, "utf8")).toBe("keep");
});
it("rejects non-local transport and hides actual path on local errors", async () => {
  expect(() => new SandboxClient({ socketPath: "relative" })).toThrow();
  expect(() => new SandboxClient({ host: "example.test", port: 80 } as never)).toThrow();
  const client = await fixture(() => {});
  const f = await files();
  await expect(client.upload(scope, f.input, opts)).rejects.toMatchObject({
    kind: "rejected",
    message: expect.not.stringContaining(f.input),
  });
});
it("pre-aborted upload does not send and closes its input", async () => {
  let count = 0;
  const client = await fixture(() => {
    count++;
  });
  const f = await files();
  await writeFile(f.input, "tar");
  const signal = AbortSignal.abort();
  await expect(client.upload(scope, f.input, { ...opts, signal })).rejects.toMatchObject({
    kind: "rejected",
  });
  expect(count).toBe(0);
});
it("stalled result after headers times out and removes the partial file", async () => {
  const client = await fixture((_req, res) => {
    res.writeHead(200, { "content-type": "application/x-tar" });
    res.write("partial");
  });
  const f = await files();
  await expect(client.result(scope, f.output, { timeoutMs: 40 })).rejects.toMatchObject({
    kind: "indeterminate",
  });
  await expect(readFile(f.output)).rejects.toMatchObject({ code: "ENOENT" });
});
it("accepts removed with a durable start intent and no timestamps", async () => {
  const removed = { ...status, phase: "interrupted", started: true, evidence: "removed" };
  const client = await fixture((_req, res) => json(res, removed));
  expect(await client.status(scope, opts)).toEqual(removed);
});
it.each([
  { started: false },
  { startedAt: "2026-01-01T00:00:01Z" },
  { finishedAt: "2026-01-01T00:00:01Z" },
  { phase: "running" },
])("rejects contradictory removed evidence %j", async (bad) => {
  const client = await fixture((_req, res) =>
    json(res, { ...status, phase: "interrupted", started: true, evidence: "removed", ...bad }),
  );
  await expect(client.status(scope, opts)).rejects.toMatchObject({ kind: "indeterminate" });
});
