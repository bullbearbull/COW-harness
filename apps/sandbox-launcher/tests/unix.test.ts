import { spawnSync } from "node:child_process";
import { chmod, mkdtemp, rm, stat } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, expect, test } from "vitest";
import { Engine } from "../src/engine.ts";
import { launch } from "../src/launcher.ts";

const dir = await mkdtemp(join(tmpdir(), "sbx-unix-"));
afterAll(() => rm(dir, { recursive: true, force: true }));
const probe = createServer();
const reason = await new Promise<string | undefined>((resolve) => {
  probe.once("error", (err: NodeJS.ErrnoException) => resolve(err.code));
  probe.listen(join(dir, "probe.sock"), () => probe.close(() => resolve(undefined)));
});
if (reason && (reason !== "EPERM" || process.env.COW_REQUIRE_UNIX_SOCKET_TESTS === "1"))
  throw new Error(`Required Unix socket probe failed: ${reason}`);
if (reason) process.stderr.write(`SKIP Unix socket transport: ${reason} (four tests)\n`);
const unix = test.skipIf(reason !== undefined);
const enginePath = join(dir, "engine.sock");

unix("Unix socket mode is 0600", async () => {
  const socketPath = join(dir, "mode.sock");
  const app = await launch({
    listen: { socketPath },
    engine: { socketPath: enginePath },
    stateDir: dir,
    arch: "arm64",
  });
  try {
    expect((await stat(socketPath)).mode & 0o777).toBe(0o600);
  } finally {
    app.close();
  }
});
unix("stale Unix socket is replaced", async () => {
  const socketPath = join(dir, "stale.sock");
  const child = new URL("node:net");
  const result = spawnSync(process.execPath, [
    "--input-type=module",
    "-e",
    "import {createServer} from " +
      JSON.stringify(child.href) +
      ";createServer().listen(process.argv[1],()=>process.exit(0));",
    socketPath,
  ]);
  expect(result.status).toBe(0);
  expect((await stat(socketPath)).isSocket()).toBe(true);
  const app = await launch({
    listen: { socketPath },
    engine: { socketPath: enginePath },
    stateDir: dir,
    arch: "arm64",
  });
  try {
    expect((await stat(socketPath)).mode & 0o777).toBe(0o600);
  } finally {
    app.close();
  }
});
unix("missing and inaccessible Unix Engine sockets return fixed codes", async () => {
  const missing = new Engine({ socketPath: join(dir, "missing.sock") }, "arm64");
  await expect(missing.send("GET", "/version")).rejects.toMatchObject({
    status: 503,
    code: "engine_socket_missing",
  });
  const socketPath = join(dir, "denied.sock");
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, resolve);
  });
  try {
    if (process.getuid?.() === 0) throw Error("Socket permission check must run without root");
    await chmod(socketPath, 0o000);
    await expect(new Engine({ socketPath }, "arm64").send("GET", "/version")).rejects.toMatchObject(
      { status: 503, code: "engine_socket_denied" },
    );
  } finally {
    server.close();
  }
});
unix("Engine uses socketPath without TCP options", async () => {
  const server = createServer((_req, res) => res.end("{}"));
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(enginePath, resolve);
  });
  try {
    await expect(
      new Engine({ socketPath: enginePath }, "arm64").json("GET", "/version"),
    ).resolves.toEqual({});
  } finally {
    server.close();
  }
});
