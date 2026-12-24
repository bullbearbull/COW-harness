import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingHttpHeaders, request, type Server } from "node:http";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SEARCH_TIMEOUT_MS } from "../src/files.js";
import {
  createRunnerHandler,
  loadRunnerConfig,
  ProcessTracker,
  RunnerClient,
  RunnerError,
  startRunner,
  Workspaces,
} from "../src/index.js";
import { currentStat, type LinuxProcess, stillRunning } from "../src/processes.js";
import { TrackedProcessJournal } from "../src/tracked-processes.js";
import { git, makeFixture, temp } from "./fixture.js";
import { fixtureRuntime } from "./fixture-runtime.js";

const servers = new Set<Server>();

async function opened(server: Server) {
  servers.add(server);
  if (!server.listening) await once(server, "listening");
  const info = server.address();
  if (!info || typeof info === "string") throw new Error("Expected a TCP listener.");
  return `http://127.0.0.1:${info.port}`;
}

async function close(server: Server) {
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
    server.closeAllConnections();
  });
  servers.delete(server);
}

afterEach(async () => {
  await Promise.all([...servers].map(close));
  vi.restoreAllMocks();
});

const issueId = "iss_service";
const sessionId = "ses_Service";

function compatibleHealth() {
  return Response.json({ ok: true, workspaceGenerations: true });
}
const branch = "cow/service";

function randomToken() {
  return randomBytes(24).toString("hex");
}

function latch() {
  let resolve = () => {};
  const promise = new Promise<void>((finish) => {
    resolve = finish;
  });
  return { promise, resolve };
}

function settle<T>(promise: Promise<T>): Promise<PromiseSettledResult<T>> {
  return promise.then(
    (value) => ({ status: "fulfilled", value }),
    (reason: unknown) => ({ status: "rejected", reason }),
  );
}

async function setup({
  commandPath,
  readToken,
  tracker = new ProcessTracker(),
}: {
  commandPath?: string;
  readToken?: string;
  tracker?: ProcessTracker;
} = {}) {
  const { root } = await temp();
  const token = randomToken();
  const workspaces = new Workspaces({ root });
  const server = createServer(
    createRunnerHandler({ workspaces, tracker, token, commandPath, readToken }),
  );
  const baseUrl = await opened(server.listen(0, "127.0.0.1"));
  const client = new RunnerClient({ baseUrl, token });
  return { root, token, server, baseUrl, client, workspaces, tracker };
}

async function seedRepo(root: string, repo: string) {
  const source = path.join(root, "source");
  await mkdir(source);
  git(source, "init", "--quiet", "--initial-branch=main");
  git(source, "config", "user.name", "Fixture Worker");
  git(source, "config", "user.email", "fixture@example.invalid");
  await writeFile(path.join(source, "tracked.txt"), "Initial content\n");
  git(source, "add", ".");
  git(source, "commit", "--quiet", "-m", "Initial fixture");
  const start = git(source, "rev-parse", "HEAD");
  git(source, "push", "--quiet", repo, "HEAD:refs/heads/main");
  return start;
}

async function prepare(fixture: { root: string; client: RunnerClient }) {
  const { path: repo } = await fixture.client.ensureRepo(issueId, "sha1");
  const start = await seedRepo(fixture.root, repo);
  const prepared = await fixture.client.prepare({ issueId, sessionId, branch, start });
  return { start, repo, ...prepared };
}

function postBytes(url: string, token: string, headers: IncomingHttpHeaders, body: Buffer) {
  return new Promise<{ status?: number; body: unknown }>((resolve, reject) => {
    const req = request(
      url,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          ...headers,
        },
      },
      (res) => {
        const chunks: string[] = [];
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => chunks.push(chunk));
        res.once("error", reject);
        res.once("end", () => {
          try {
            resolve({ status: res.statusCode, body: JSON.parse(chunks.join("")) });
          } catch (error) {
            reject(error);
          }
        });
      },
    );
    req.once("error", reject);
    req.end(body);
  });
}

function inspectFixture(onScan: number, gone = false) {
  const observed: LinuxProcess = {
    pid: 2_100_001,
    ppid: 0,
    pgrp: 2_100_001,
    state: "S",
    start: "17",
  };
  let scans = 0;
  let cwd = "";
  const table = vi.fn(async () => {
    scans++;
    return scans === onScan ? new Map([[observed.pid, observed]]) : new Map();
  });
  const readEnvironment = vi.fn(async () => {
    throw Object.assign(new Error("Fixture access denied"), { code: "EACCES" });
  });
  const readIdentity = vi.fn(async () => {
    if (gone && readIdentity.mock.calls.length > 1)
      throw Object.assign(new Error("Process exited"), { code: "ENOENT" });
    return observed;
  });
  const tracker = new ProcessTracker({
    table,
    readIdentity,
    readEnvironment,
    readUid: async () => process.geteuid?.() ?? 1000,
    async readCwd() {
      return { directory: cwd, identity: { dev: 1n, ino: 1n } };
    },
  });
  return {
    tracker,
    table,
    readIdentity,
    readEnvironment,
    setCwd: (path: string) => {
      cwd = path;
    },
  };
}

describe("runner configuration", () => {
  it("defaults to loopback and loads explicit configuration without revealing bad values", () => {
    const token = randomToken();
    expect(loadRunnerConfig({ COW_RUNNER_TOKEN: token })).toEqual({
      root: "/workspaces",
      host: "127.0.0.1",
      port: 8788,
      token,
      commandPath: undefined,
    });
    const commandPath = path.dirname(process.execPath);
    expect(
      loadRunnerConfig({
        COW_RUNNER_TOKEN: token,
        COW_RUNNER_ROOT: commandPath,
        COW_RUNNER_HOST: "::1",
        COW_RUNNER_PORT: "8765",
        COW_RUNNER_COMMAND_PATH: commandPath,
      }),
    ).toEqual({ root: commandPath, host: "::1", port: 8765, token, commandPath });
    for (const [key, value] of Object.entries({
      COW_RUNNER_ROOT: "relative-directory",
      COW_RUNNER_HOST: "invalid/host",
      COW_RUNNER_PORT: "no-port",
      COW_RUNNER_TOKEN: randomBytes(5).toString("hex"),
      COW_RUNNER_COMMAND_PATH: "foo\0bar",
    })) {
      expect(() => loadRunnerConfig({ COW_RUNNER_TOKEN: token, [key]: value })).toThrow(
        new Error(`Invalid or missing ${key}.`),
      );
    }
    expect(() => loadRunnerConfig({})).toThrow(new Error("Invalid or missing COW_RUNNER_TOKEN."));
  });

  it("requires an explicit opt-in for a non-loopback listener including programmatic startup", async () => {
    const { root } = await temp();
    const token = randomToken();
    for (const host of ["0.0.0.0", "::", "runner.private.invalid"]) {
      const env = { COW_RUNNER_TOKEN: token, COW_RUNNER_HOST: host };
      expect(() => loadRunnerConfig(env)).toThrow("COW_RUNNER_ALLOW_PRIVATE_NETWORK=1");
      expect(() => startRunner({ root, token, host, port: 0 })).toThrow(
        "COW_RUNNER_ALLOW_PRIVATE_NETWORK=1",
      );
      expect(loadRunnerConfig({ ...env, COW_RUNNER_ALLOW_PRIVATE_NETWORK: "1" })).toMatchObject({
        host,
        allowPrivateNetwork: true,
      });
    }
    expect(() =>
      loadRunnerConfig({
        COW_RUNNER_TOKEN: token,
        COW_RUNNER_ALLOW_PRIVATE_NETWORK: "yes",
      }),
    ).toThrow("Invalid or missing COW_RUNNER_ALLOW_PRIVATE_NETWORK.");
  });

  it("starts on the configured host and removes its signal handler when closed", async () => {
    const { root } = await temp();
    const token = randomToken();
    const before = new Set(process.listeners("SIGTERM"));
    const server = startRunner({ root, token, host: "127.0.0.1", port: 0 });
    const baseUrl = await opened(server);
    expect(process.listeners("SIGTERM").filter((listener) => !before.has(listener))).toHaveLength(
      1,
    );
    await expect(new RunnerClient({ baseUrl, token }).health()).resolves.toEqual({
      ok: true,
      readOnlyDetachedHead: true,
      workspaceGenerations: true,
      sessionOwnership: process.platform === "linux",
    });
    await close(server);
    expect(process.listeners("SIGTERM").filter((listener) => !before.has(listener))).toHaveLength(
      0,
    );
  });
});

describe("runner HTTP service", () => {
  it("surfaces process journal state without changing the read-only health capabilities", async () => {
    const fixture = await setup();
    const health = vi.spyOn(fixture.tracker, "journalHealth");
    health.mockReturnValue({ write: "pending", cleanup: "pending" });
    await expect(fixture.client.health()).resolves.toMatchObject({
      ok: true,
      workspaceGenerations: true,
      readOnlyDetachedHead: true,
      processJournal: { write: "pending", cleanup: "pending" },
    });
    health.mockReturnValue({ write: "failed", cleanup: "failed" });
    const response = await fetch(`${fixture.baseUrl}/v1/health`);
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      ok: true,
      processJournal: { write: "failed", cleanup: "failed" },
    });
  });

  it("keeps health public and rejects missing or incorrect tokens on other paths", async () => {
    const { baseUrl, token, client } = await setup();
    await expect(client.health()).resolves.toEqual({
      ok: true,
      workspaceGenerations: true,
      readOnlyDetachedHead: true,
      sessionOwnership: process.platform === "linux",
    });
    for (const authorization of [undefined, `Bearer ${randomToken()}`]) {
      const response = await fetch(`${baseUrl}/v1/repos/ensure`, {
        method: "POST",
        headers: authorization ? { authorization } : {},
      });
      expect(response.status).toBe(401);
      expect(await response.json()).toMatchObject({ error: { code: "forbidden" } });
    }
    const response = await fetch(`${baseUrl}/v1/health`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
    });
    expect(response.status).toBe(405);
    expect(response.headers.get("allow")).toBe("GET");
  });

  it("returns bounded JSON errors for missing paths, wrong methods and invalid bodies", async () => {
    const { baseUrl, token } = await setup();
    const authorization = `Bearer ${token}`;
    const errors = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    const missing = await fetch(`${baseUrl}/not-a-route/${token}?q=${token}`, {
      headers: { authorization },
    });
    expect(missing.status).toBe(404);
    expect(await missing.json()).toMatchObject({ error: { code: "not_found" } });
    expect(errors).toHaveBeenLastCalledWith("(unknown route) not_found\n");

    const url = `${baseUrl}/v1/repos/ensure`;
    const wrongMethod = await fetch(url, { headers: { authorization } });
    expect(wrongMethod.status).toBe(405);
    expect(wrongMethod.headers.get("allow")).toBe("POST");
    expect(await wrongMethod.json()).toMatchObject({ error: { code: "invalid_input" } });
    for (const [type, body] of [
      ["text/plain", "{}"],
      ["application/json", "not json"],
      ["application/json", "null"],
      ["application/json", "[]"],
      ["application/json", JSON.stringify({ issueId: {}, objectFormat: "sha1" })],
    ] as const) {
      const response = await fetch(url, {
        method: "POST",
        headers: { authorization, "content-type": type },
        body,
      });
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ error: { code: "invalid_input" } });
    }
  });

  it("rejects bodies over 2 MiB with or without a declared length", async () => {
    const { baseUrl, token } = await setup();
    const limit = 2 * 1024 * 1024;
    const url = `${baseUrl}/v1/repos/ensure`;
    const json = JSON.stringify({ issueId, objectFormat: "sha1" });
    const atLimit = Buffer.from(json.padEnd(limit), "utf8");
    const overLimit = Buffer.from(json.padEnd(limit + 1), "utf8");
    const success = await postBytes(
      url,
      token,
      { "content-length": atLimit.length.toString() },
      atLimit,
    );
    expect(success.status).toBe(200);
    for (const headers of [
      { "content-length": overLimit.length.toString() },
      { "transfer-encoding": "chunked" },
    ]) {
      const response = await postBytes(url, token, headers, overLimit);
      expect(response).toMatchObject({ status: 413, body: { error: { code: "limit" } } });
    }
  });

  it("ensures and prepares a real Git workspace then writes, commits, and reads its history over HTTP", async () => {
    const fixture = await setup();
    const { client } = fixture;
    const { start, repo, created, path: work, head, generation } = await prepare(fixture);
    // This transport fixture does not configure a durable process journal.
    // Supply the idle receipt for precisely this preparation, keeping the real Git assertions.
    vi.spyOn(fixture.tracker, "terminationResult").mockImplementation(
      async (session, worktree, preparedGeneration) => {
        expect([session, worktree, preparedGeneration]).toEqual([sessionId, work, generation]);
        return { state: "gone" };
      },
    );
    expect(repo).toBe(fixture.workspaces.repoPath(issueId));
    expect(work).toBe(fixture.workspaces.worktreePath(issueId));
    expect({ created, head }).toEqual({ created: true, head: start });
    expect(await client.status(issueId)).toMatchObject({ branch, head: start, clean: true });

    const file = { path: "notes.txt", content: "Written over HTTP\n" };
    const call = { issueId, sessionId };
    expect(await client.call({ ...call, tool: "write_file", input: file })).toEqual({
      result: { path: file.path, bytes: Buffer.byteLength(file.content) },
    });
    expect(
      await client.call({ ...call, tool: "read_file", input: { path: file.path } }),
    ).toMatchObject({
      result: file,
    });
    expect(await client.call({ ...call, tool: "list_dir", input: {} })).toMatchObject({
      result: { entries: expect.arrayContaining([expect.objectContaining({ name: file.path })]) },
    });
    expect(
      await client.call({ ...call, tool: "search_code", input: { query: "over HTTP" } }),
    ).toMatchObject({
      result: { matches: [{ path: file.path, line: 1, text: file.content.trimEnd() }] },
    });
    await expect(
      client.call({
        ...call,
        tool: "edit_file",
        input: {
          path: file.path,
          oldText: "Written",
          newText: "Edited",
        },
      }),
    ).resolves.toEqual({ result: { path: file.path } });

    const message = "Add release notes";
    const { result: commit } = await client.call<{ sha: string; filesChanged: string[] }>({
      ...call,
      tool: "git_commit",
      input: { message },
    });
    expect(commit.filesChanged).toEqual([file.path]);
    expect(await client.commitsSince(issueId, start)).toEqual({
      commits: [{ sha: commit.sha, subject: message }],
    });
    expect(await client.call({ ...call, tool: "git_status", input: {} })).toMatchObject({
      result: { head: commit.sha, clean: true },
    });
    expect(await client.call({ ...call, tool: "git_log", input: { max: 1 } })).toEqual({
      result: [{ sha: commit.sha, subject: message }],
    });

    expect(await client.call({ ...call, tool: "delete_file", input: { path: file.path } })).toEqual(
      { result: null },
    );
    expect(
      await client.call({ ...call, tool: "git_diff", input: { paths: [file.path] } }),
    ).toMatchObject({ result: { diff: expect.stringContaining(file.path), truncated: false } });
    expect(await client.discard(issueId)).toEqual({ paths: [file.path] });
    expect(await client.reset(issueId, start)).toEqual({});
    expect(await client.commitsSince(issueId, start)).toEqual({ commits: [] });
    expect(await client.stopAll(sessionId, issueId)).toEqual({ stopped: 0 });
    if (process.platform === "linux") {
      expect(await client.remove(issueId)).toEqual({});
      await expect(client.status(issueId)).rejects.toMatchObject({ error: { code: "not_found" } });
    } else {
      await expect(client.remove(issueId)).rejects.toMatchObject({ error: { code: "upstream" } });
      await expect(client.status(issueId)).resolves.toMatchObject({ head: start });
    }
  });

  it("does not apply a timed-out removal retry to a prepared replacement", async () => {
    const fixture = await setup();
    const { client, tracker, root } = fixture;
    const original = await prepare(fixture);
    const stop = vi
      .spyOn(tracker, "stopWorkspace")
      .mockResolvedValue({ skippedOutsideWorkspace: 0 });
    const lost = new RunnerClient({
      baseUrl: fixture.baseUrl,
      token: fixture.token,
      fetch: async (target, init) => {
        const response = await fetch(target, init);
        if (init?.method !== "POST") return response;
        expect(response.status).toBe(200);
        await response.body?.cancel();
        throw new DOMException("Fixture could not read the reply", "TimeoutError");
      },
    });
    await expect(lost.remove(issueId, original.generation)).rejects.toMatchObject({
      error: {
        code: "timeout",
        retryable: false,
        message: expect.stringContaining("outcome is unknown"),
      },
    });
    const { path: repo } = await client.ensureRepo(issueId, "sha1");
    git(path.join(root, "source"), "push", "--quiet", repo, "HEAD:refs/heads/main");
    const newWork = await client.prepare({ issueId, sessionId, branch, start: original.start });
    expect(newWork.generation).not.toBe(original.generation);
    await expect(client.remove(issueId, original.generation)).rejects.toMatchObject({
      error: { code: "conflict", message: expect.stringContaining("generation has changed") },
    });
    expect(stop).toHaveBeenCalledOnce();
    await expect(client.status(issueId)).resolves.toMatchObject({ head: original.start });
    await rm(path.join(fixture.root, ".runner-generations", `${issueId}.json`));
    await expect(client.remove(issueId, newWork.generation)).rejects.toMatchObject({
      error: { code: "conflict" },
    });
    expect(stop).toHaveBeenCalledOnce();
    // A legacy request without a generation explicitly retains the old behavior.
    await expect(client.remove(issueId)).resolves.toEqual({});
    expect(stop).toHaveBeenCalledTimes(2);
  });

  it.each(["issue", "worktree"] as const)(
    "rejects a rollback replacement of the %s before inspecting processes",
    async (directory) => {
      const fixture = await setup();
      const { client, tracker, root } = fixture;
      const { generation, path: work } = await prepare(fixture);
      const original = directory === "issue" ? path.dirname(work) : work;
      const kept = path.join(root, "retired");
      // Keep the original inode live so replacement is deterministic.
      await rename(original, kept);
      await mkdir(work, { recursive: true });
      await writeFile(path.join(work, "fixture.txt"), "replacement");
      const stop = vi.spyOn(tracker, "stopWorkspace");

      await expect(client.remove(issueId, generation)).rejects.toMatchObject({
        error: { code: "conflict", message: expect.stringContaining("generation has changed") },
      });
      expect(stop).not.toHaveBeenCalled();
      await expect(readFile(path.join(work, "fixture.txt"), "utf8")).resolves.toBe("replacement");
    },
  );

  it("reports a missing issue without claiming a generation comparison", async () => {
    const fixture = await setup();
    const { generation, path: work } = await prepare(fixture);
    await rm(path.dirname(work), { recursive: true });
    vi.spyOn(fixture.tracker, "stopWorkspace").mockResolvedValue({ skippedOutsideWorkspace: 0 });
    await expect(fixture.client.remove(issueId, generation)).resolves.toEqual({
      issueDirectoryMissing: true,
    });
  });

  it("preserves orphan pending evidence during guarded removal but repeats a genuinely missing result", async () => {
    const f = await setup();
    const { generation, path: work } = await prepare(f);
    const scope = { issueId, sessionId, generation };
    const marker = path.join(f.root, ".runner-generations", `${issueId}.json`);
    const pending = `${JSON.stringify({
      ...JSON.parse(await readFile(marker, "utf8")),
      prepareComplete: false,
    })}\n`;
    await writeFile(marker, pending);
    await rm(path.dirname(work), { recursive: true });
    vi.spyOn(f.tracker, "stopWorkspace").mockResolvedValue({ skippedOutsideWorkspace: 0 });
    for (let attempt = 0; attempt < 2; attempt += 1) {
      await expect(f.client.remove(issueId, generation, sessionId)).rejects.toMatchObject({
        error: {
          code: "conflict",
          message: "The previous workspace preparation must be reconciled.",
        },
      });
      expect(await readFile(marker, "utf8")).toBe(pending);
      expect(await f.workspaces.isPreparationSealed(issueId, sessionId, generation)).toBe(false);
    }
    vi.spyOn(f.tracker, "terminationResult").mockResolvedValue({ state: "gone" });
    await expect(f.client.sealInterruptedPreparation(scope)).resolves.toEqual({ state: "sealed" });
    await expect(readFile(marker)).rejects.toMatchObject({ code: "ENOENT" });
    for (let attempt = 0; attempt < 2; attempt += 1) {
      await expect(f.client.remove(issueId, generation, sessionId)).resolves.toEqual({
        issueDirectoryMissing: true,
      });
    }
  });

  it("transports recovery session and warns about skipped outside-workspace candidates", async () => {
    const fixture = await setup();
    const { generation } = await prepare(fixture);
    const state = path.join(fixture.root, ".runner-generations", `${issueId}.json`);
    const record = JSON.parse(await readFile(state, "utf8"));
    // Simulate a failure after pending was persisted but before prepare replied.
    await writeFile(state, `${JSON.stringify({ ...record, prepareComplete: false })}\n`);
    await expect(
      fixture.client.call({
        issueId,
        sessionId,
        tool: "run_command",
        input: { argv: ["node", "--version"] },
        allow: [{ program: "node" }],
      }),
    ).rejects.toMatchObject({
      error: {
        code: "conflict",
        message: expect.stringContaining("Recover the pending preparation or clean up"),
      },
    });
    const stop = vi.spyOn(fixture.tracker, "stopWorkspace").mockResolvedValue({
      skippedOutsideWorkspace: 2,
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await expect(fixture.client.remove(issueId, generation, "ses_Other")).rejects.toMatchObject({
        error: { code: "conflict", message: expect.stringContaining("pending preparation") },
      });
      expect(stop).not.toHaveBeenCalled();
      expect(warn).not.toHaveBeenCalled();

      await expect(fixture.client.remove(issueId, generation, sessionId)).resolves.toEqual({
        generationChecked: true,
        skippedOutsideWorkspace: 2,
      });
      expect(stop).toHaveBeenCalledOnce();
      expect(warn).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/skipped 2.*candidate/));
    } finally {
      warn.mockRestore();
    }
  });

  it("recovers a replacement generation through status after losing the prepare response", async () => {
    const fixture = await setup();
    const { client } = fixture;
    const initial = await prepare(fixture);
    const dropped = new RunnerClient({
      baseUrl: fixture.baseUrl,
      token: fixture.token,
      fetch: async (target, init) => {
        const response = await fetch(target, init);
        if (init?.method !== "POST") return response;
        expect(response.status).toBe(200);
        await response.body?.cancel();
        throw new DOMException("Fixture lost the prepared response", "TimeoutError");
      },
    });
    await expect(
      dropped.prepare({ issueId, sessionId, branch, start: initial.start }),
    ).rejects.toMatchObject({
      error: {
        code: "timeout",
        retryable: false,
        message: expect.stringContaining("outcome is unknown"),
      },
    });
    const current = await client.status(issueId);
    expect(current).toMatchObject({
      head: initial.start,
      generation: expect.any(String),
      sessionId,
      prepareComplete: true,
    });
    expect(current.generation).not.toBe(initial.generation);
    const anotherSession = "ses_Another";
    const replacement = await client.prepare({
      issueId,
      sessionId: anotherSession,
      branch,
      start: initial.start,
    });
    await expect(client.status(issueId)).resolves.toMatchObject({
      head: initial.start,
      sessionId: anotherSession,
      generation: replacement.generation,
      prepareComplete: true,
    });
    expect(replacement.generation).not.toBe(current.generation);

    await rm(path.join(fixture.root, ".runner-generations", `${issueId}.json`));
    expect(await client.status(issueId)).toEqual({
      branch,
      changed: [],
      clean: true,
      head: initial.start,
    });
  });

  it("recovers and removes a first preparation that stopped before creating a worktree", async () => {
    const fixture = await setup();
    const { client, root, tracker, workspaces } = fixture;
    const { path: repo } = await client.ensureRepo(issueId, "sha1");
    const start = await seedRepo(root, repo);
    // The branch is already checked out elsewhere in this isolated fixture:
    // preparation records its generation, then Git refuses to reset that branch.
    const occupied = path.join(root, "occupied");
    git(repo, "worktree", "add", "--quiet", "-b", branch, occupied, start);
    await expect(client.prepare({ issueId, sessionId, branch, start })).rejects.toBeInstanceOf(
      RunnerError,
    );
    const gitStatus = vi.spyOn(workspaces, "runWorktreeGit");
    const pending = await client.status(issueId);
    expect(pending).toEqual({
      worktreeMissing: true,
      generation: expect.any(String),
      sessionId,
      prepareComplete: false,
    });
    expect(gitStatus).not.toHaveBeenCalled();
    if (!pending.worktreeMissing) throw new Error("Fixture must not have a worktree.");
    const stop = vi
      .spyOn(tracker, "stopWorkspace")
      .mockResolvedValue({ skippedOutsideWorkspace: 0 });
    for (const owner of [undefined, "ses_Other"]) {
      await expect(client.remove(issueId, pending.generation, owner)).rejects.toMatchObject({
        error: { code: "conflict" },
      });
    }
    expect(stop).not.toHaveBeenCalled();
    expect(await client.remove(issueId, pending.generation, sessionId)).toEqual({
      generationChecked: true,
    });
    expect(stop).toHaveBeenCalledOnce();
    await expect(client.status(issueId)).rejects.toMatchObject({ error: { code: "not_found" } });
    expect(await readFile(path.join(occupied, "tracked.txt"), "utf8")).toBe("Initial content\n");
  });

  it("retains Git status for a corrupt generation marker without authorizing removal", async () => {
    const fixture = await setup();
    const { client, workspaces, tracker } = fixture;
    const { start, generation } = await prepare(fixture);
    await writeFile(path.join(fixture.root, ".runner-generations", `${issueId}.json`), "{");
    await expect(client.status(issueId)).resolves.toEqual({
      branch,
      head: start,
      clean: true,
      changed: [],
    });
    const stop = vi.spyOn(tracker, "stopWorkspace");
    await expect(client.remove(issueId, generation)).rejects.toMatchObject({
      error: { code: "conflict", message: "The workspace generation could not be verified." },
    });
    expect(stop).not.toHaveBeenCalled();
    expect(await workspaces.status(issueId)).toMatchObject({ head: start });
  });

  it("requires a prepared workspace and validates tool payloads", async () => {
    const fixture = await setup();
    const { client } = fixture;
    const call = {
      issueId,
      sessionId,
      tool: "write_file",
      input: { path: "file", content: "x" },
    } as const;
    await expect(client.call(call)).rejects.toMatchObject({
      error: { code: "not_found", message: "The workspace is not prepared.", retryable: false },
    });
    await prepare(fixture);
    await expect(client.call({ ...call, sessionId: "ses_invalid!" })).rejects.toMatchObject({
      error: { code: "invalid_input" },
    });
    await expect(client.call({ ...call, input: { content: [] } })).rejects.toMatchObject({
      error: { code: "invalid_input" },
    });
  });

  it("requires a well-formed command allowlist and enforces the selected rule", async () => {
    const fixture = await setup({ commandPath: path.dirname(process.execPath) });
    const { client } = fixture;
    await prepare(fixture);
    const command = {
      issueId,
      sessionId,
      tool: "run_command",
      input: { argv: ["node", "--version"] },
    } as const;
    await expect(client.call(command)).rejects.toMatchObject({ error: { code: "invalid_input" } });
    await expect(
      client.call({ ...command, allow: [{ program: "node", argsPrefix: ["--help"] }] }),
    ).rejects.toMatchObject({ error: { code: "forbidden" } });
    await expect(
      client.call({ ...command, allow: [{ program: "node", argsPrefix: ["--version"] }] }),
    ).resolves.toMatchObject({ result: { exitCode: 0, stdout: expect.stringContaining("v") } });
  });

  it("does not remove a workspace if process verification fails, and refuses new commands while waiting", async () => {
    const fixture = await setup({ commandPath: path.dirname(process.execPath) });
    const { client, tracker, workspaces } = fixture;
    const { start } = await prepare(fixture);
    const entered = latch();
    const release = latch();
    vi.spyOn(tracker, "stopWorkspace").mockImplementationOnce(async () => {
      entered.resolve();
      await release.promise;
      throw new RunnerError("upstream", "Workspace processes could not be verified.");
    });
    const remove = vi.spyOn(workspaces, "remove");
    const removal = settle(client.remove(issueId));
    await entered.promise;
    try {
      await expect(
        client.call({
          issueId,
          sessionId,
          tool: "run_command",
          input: { argv: ["node", "--version"] },
          allow: [{ program: "node" }],
        }),
      ).rejects.toMatchObject({
        error: { code: "conflict", message: "The workspace is being removed." },
      });
      expect(remove).not.toHaveBeenCalled();
    } finally {
      release.resolve();
    }
    expect(await removal).toMatchObject({
      status: "rejected",
      reason: {
        error: { code: "upstream", message: "Workspace processes could not be verified." },
      },
    });
    expect(remove).not.toHaveBeenCalled();
    await expect(client.status(issueId)).resolves.toMatchObject({ head: start });
  });

  it.each([1, 2])("preserves a candidate when environ is unreadable on scan %i", async (scan) => {
    const { tracker, table, readIdentity, readEnvironment, setCwd } = inspectFixture(scan);
    const fixture = await setup({ tracker });
    const { start, path: work } = await prepare(fixture);
    setCwd(path.join(work, "gone (deleted)"));
    const remove = vi.spyOn(fixture.workspaces, "remove");
    const removal = fixture.client.remove(issueId);
    if (process.platform !== "linux") {
      await expect(removal).rejects.toMatchObject({ error: { code: "upstream" } });
      expect(table).not.toHaveBeenCalled();
    } else {
      await expect(removal).rejects.toMatchObject({
        error: { code: "upstream", message: "Workspace processes could not be verified." },
      });
      expect(table).toHaveBeenCalledTimes(scan);
      expect(readIdentity).toHaveBeenCalledTimes(2);
      expect(readEnvironment).toHaveBeenCalledOnce();
    }
    expect(remove).not.toHaveBeenCalled();
    await expect(fixture.client.status(issueId)).resolves.toMatchObject({ head: start });
  });

  it("never opens an unrelated process environment", async () => {
    const { tracker, table, readIdentity, readEnvironment, setCwd } = inspectFixture(1);
    const fixture = await setup({ tracker });
    const { path: work } = await prepare(fixture);
    // The fake environment denies access if it is ever opened.
    setCwd(path.join(path.dirname(work), "elsewhere"));
    if (process.platform === "linux") {
      await expect(fixture.client.remove(issueId)).resolves.toEqual({});
      expect(table).toHaveBeenCalledTimes(2);
      expect(readIdentity).not.toHaveBeenCalled();
      expect(readEnvironment).not.toHaveBeenCalled();
    } else {
      await expect(fixture.client.remove(issueId)).rejects.toMatchObject({
        error: { code: "upstream" },
      });
    }
  });

  it("ignores unreadable proc data only after the candidate has actually vanished", async () => {
    const { tracker, table, readIdentity, setCwd } = inspectFixture(1, true);
    const fixture = await setup({ tracker });
    const { path: work } = await prepare(fixture);
    setCwd(path.join(work, "gone (deleted)"));
    if (process.platform === "linux") {
      await expect(fixture.client.remove(issueId)).resolves.toEqual({});
      expect(table).toHaveBeenCalledTimes(2);
      expect(readIdentity).toHaveBeenCalledTimes(2);
      await expect(fixture.client.status(issueId)).rejects.toMatchObject({
        error: { code: "not_found" },
      });
    } else {
      await expect(fixture.client.remove(issueId)).rejects.toMatchObject({
        error: { code: "upstream" },
      });
    }
  });

  it("drains admitted file work before removing the workspace and rejects new file work", async () => {
    const fixture = await setup();
    const { client, tracker, workspaces } = fixture;
    await prepare(fixture);
    const started = latch();
    const release = latch();
    const stop = vi
      .spyOn(tracker, "stopWorkspace")
      .mockResolvedValueOnce({ skippedOutsideWorkspace: 0 });
    const remove = vi.spyOn(workspaces, "remove");
    const requireWorktree = workspaces.requireWorktree.bind(workspaces);
    vi.spyOn(workspaces, "requireWorktree").mockImplementationOnce(async (...args) => {
      started.resolve();
      await release.promise;
      return requireWorktree(...args);
    });
    const file = settle(
      client.call({
        issueId,
        sessionId,
        tool: "write_file",
        input: { path: "notes.txt", content: "Accepted earlier." },
      }),
    );
    await started.promise;

    const admittedRemoval = latch();
    const worktree = workspaces.worktreePath.bind(workspaces);
    vi.spyOn(workspaces, "worktreePath").mockImplementationOnce((id) => {
      admittedRemoval.resolve();
      return worktree(id);
    });
    const removing = settle(client.remove(issueId));
    await admittedRemoval.promise;
    try {
      await expect(
        client.call({
          issueId,
          sessionId,
          tool: "read_file",
          input: { path: "tracked.txt" },
        }),
      ).rejects.toMatchObject({
        error: { code: "conflict", message: "The workspace is being removed." },
      });
      expect(stop).not.toHaveBeenCalled();
      expect(remove).not.toHaveBeenCalled();
    } finally {
      release.resolve();
    }
    expect(await file).toMatchObject({
      status: "fulfilled",
      value: { result: { path: "notes.txt" } },
    });
    expect(await removing).toEqual({ status: "fulfilled", value: {} });
    expect(stop).toHaveBeenCalledOnce();
    expect(remove).toHaveBeenCalledOnce();
  });

  it("preserves a workspace with a live deleted cwd whose process identity is unreadable", async () => {
    const live: LinuxProcess = {
      pid: 2_100_001,
      ppid: 0,
      pgrp: 2_100_001,
      start: "17",
      state: "S",
    };
    const readIdentity = vi.fn(async () => {
      throw Object.assign(new Error("Fixture identity unavailable"), { code: "EACCES" });
    });
    let deletedCwd = "";
    const tracker = new ProcessTracker({
      table: async () => new Map([[live.pid, live]]),
      readEnvironment: async () => "",
      readCwd: async () => ({ directory: deletedCwd, identity: { dev: 1n, ino: 1n } }),
      readUid: async () => process.geteuid?.() ?? 1000,
      readIdentity,
    });
    const fixture = await setup({ tracker });
    const { start, path: work } = await prepare(fixture);
    deletedCwd = path.join(work, "gone (deleted)");
    const remove = vi.spyOn(fixture.workspaces, "remove");

    await expect(fixture.client.remove(issueId)).rejects.toMatchObject({
      error: { code: "upstream", message: expect.stringMatching(/verif/) },
    });
    if (process.platform === "linux") expect(readIdentity).toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
    await expect(fixture.client.status(issueId)).resolves.toMatchObject({ head: start });
  });

  it("does not trace children from a stale process-table root identity", async () => {
    const previous: LinuxProcess = {
      pid: 2_100_021,
      ppid: 0,
      pgrp: 2_100_021,
      state: "S",
      start: "17",
    };
    const current = { ...previous, start: "18" };
    const child: LinuxProcess = {
      pid: 2_100_022,
      ppid: current.pid,
      pgrp: 2_100_022,
      state: "S",
      start: "19",
    };
    let observed = previous;
    const readIdentity = vi.fn((pid: number) => (pid === previous.pid ? observed : child));
    const readEnvironment = vi.fn(async () => "");
    const deliver = vi.fn(() => {
      throw new Error("A noncandidate must not receive a signal");
    });
    const tracker = new ProcessTracker(
      {
        table: async () => {
          // The root record is stale by the time its table's child record exists.
          observed = current;
          return new Map([
            [previous.pid, previous],
            [child.pid, child],
          ]);
        },
        readEnvironment,
        readCwd: async () => ({ directory: process.cwd(), identity: { dev: 1n, ino: 1n } }),
        readUid: async () => process.geteuid?.() ?? 1000,
        readIdentity: async (pid) => readIdentity(pid),
      },
      { readIdentity, signal: deliver },
    );
    const fixture = await setup({ tracker });
    const { path: work, generation } = await prepare(fixture);
    tracker.bindWorkspace(sessionId, work);
    tracker.track(sessionId, previous.pid);
    if (process.platform !== "linux") {
      await expect(fixture.client.remove(issueId, generation)).rejects.toMatchObject({
        error: { code: "upstream" },
      });
      return;
    }
    await expect(fixture.client.remove(issueId, generation)).resolves.toEqual({
      generationChecked: true,
    });
    expect(readIdentity.mock.calls).toEqual([[previous.pid], [previous.pid], [previous.pid]]);
    expect(readEnvironment).not.toHaveBeenCalled();
    expect(deliver).not.toHaveBeenCalled();
  });

  it.each(["same-uid denied", "same-uid unmarked", "same-uid marked", "other-uid denied"] as const)(
    "handles unreadable cwd according to process UID (%s)",
    async (mode) => {
      const live: LinuxProcess = {
        pid: 2_100_023,
        ppid: 0,
        pgrp: 2_100_023,
        state: "S",
        start: "21",
      };
      const runnerUid = process.geteuid?.() ?? 1000;
      let active = true;
      let workspace = "";
      const readIdentity = () => (active ? live : undefined);
      const readUid = vi.fn(async () => (mode === "other-uid denied" ? runnerUid + 1 : runnerUid));
      const readEnvironment = vi.fn(async () => {
        if (mode.endsWith("denied"))
          throw Object.assign(new Error("Fixture environ access denied"), { code: "EACCES" });
        return mode === "same-uid marked" ? `COW_WORKSPACE=${workspace}\0` : "";
      });
      const deliver = vi.fn(() => {
        active = false;
        return true;
      });
      const tracker = new ProcessTracker(
        {
          table: async () => (active ? new Map([[live.pid, live]]) : new Map()),
          readEnvironment,
          readCwd: async () => {
            throw Object.assign(new Error("Fixture cwd access denied"), { code: "EACCES" });
          },
          readUid,
          readIdentity: async () => readIdentity(),
        },
        { readIdentity, signal: deliver },
      );
      const fixture = await setup({ tracker });
      const { path: work, generation } = await prepare(fixture);
      workspace = work;
      const remove = vi.spyOn(fixture.workspaces, "remove");
      const removal = fixture.client.remove(issueId, generation);
      if (process.platform !== "linux" || mode === "same-uid denied") {
        await expect(removal).rejects.toMatchObject({
          error: { code: "upstream", message: expect.stringMatching(/verif/) },
        });
        expect(remove).not.toHaveBeenCalled();
      } else {
        await expect(removal).resolves.toEqual({ generationChecked: true });
        expect(remove).toHaveBeenCalledOnce();
      }
      if (process.platform === "linux") expect(readUid).toHaveBeenCalledWith(live.pid);
      if (process.platform !== "linux" || mode === "other-uid denied")
        expect(readEnvironment).not.toHaveBeenCalled();
      else expect(readEnvironment).toHaveBeenCalledWith(live.pid);
      if (process.platform === "linux" && mode === "same-uid marked")
        expect(deliver).toHaveBeenCalledWith(live.pid, "SIGTERM");
      else expect(deliver).not.toHaveBeenCalled();
    },
  );

  it("checks tracked lineage with unknown cwd and retains an unreadable candidate", async () => {
    const leader: LinuxProcess = {
      pid: 2_100_011,
      ppid: 0,
      pgrp: 2_100_011,
      state: "S",
      start: "17",
    };
    const child: LinuxProcess = {
      pid: 2_100_012,
      ppid: leader.pid,
      pgrp: 2_100_012,
      state: "S",
      start: "18",
    };
    const live = new Map([
      [child.pid, child],
      [leader.pid, leader],
    ]);
    const readIdentity = (pid: number) => live.get(pid);
    const readEnvironment = vi.fn(async (pid: number) => {
      if (pid === child.pid && denied) {
        throw Object.assign(new Error("Fixture access denied"), { code: "EACCES" });
      }
      return "";
    });
    let denied = true;
    const deliver = vi.fn((pid: number) => live.delete(pid));
    const tracker = new ProcessTracker(
      {
        table: async () => new Map(live),
        readEnvironment,
        readCwd: async (pid) => {
          if (pid === child.pid)
            throw Object.assign(new Error("Fixture cwd unavailable"), { code: "EACCES" });
          return { directory: process.cwd(), identity: { dev: 1n, ino: 1n } };
        },
        readUid: async () => (process.geteuid?.() ?? 1000) + 1,
        readIdentity: async (pid) => readIdentity(pid),
      },
      { readIdentity, signal: deliver },
    );
    const fixture = await setup({ tracker });
    const { path: work, generation } = await prepare(fixture);
    tracker.bindWorkspace(sessionId, work);
    tracker.track(sessionId, leader.pid);
    if (process.platform !== "linux") {
      await expect(fixture.client.remove(issueId, generation)).rejects.toMatchObject({
        error: { code: "upstream" },
      });
      return;
    }

    await expect(fixture.client.remove(issueId, generation)).rejects.toMatchObject({
      error: { code: "upstream", message: "Workspace processes could not be verified." },
    });
    expect(readEnvironment).toHaveBeenCalledWith(child.pid);
    expect(deliver).not.toHaveBeenCalled();

    // The same child is still live, but is no longer visible through its parent.
    live.delete(leader.pid);
    live.set(child.pid, { ...child, ppid: 0 });
    denied = false;
    await expect(fixture.client.remove(issueId, generation)).resolves.toEqual({
      generationChecked: true,
    });
    expect(readEnvironment.mock.calls).toEqual([[child.pid], [child.pid]]);
    expect(deliver.mock.calls).toEqual([[child.pid, "SIGTERM"]]);
  });

  it("verifies deleted cwd and retains the identity across a failed stop with no worktree", async () => {
    const live: LinuxProcess = {
      pid: 2_100_003,
      ppid: 0,
      pgrp: 2_100_003,
      start: "19",
      state: "S",
    };
    let present = true;
    let deletedCwd = "";
    let discovered = true;
    let workspace = "";
    let signalFails = true;
    const readIdentity = vi.fn(() => (present ? live : undefined));
    const readEnvironment = vi.fn(async () => `COW_WORKSPACE=${workspace}\0`);
    const deliver = vi.fn(() => {
      if (signalFails) throw new RunnerError("upstream", "Fixture stop failed.");
      present = false;
      return true;
    });
    const tracker = new ProcessTracker(
      {
        table: async () => (present && discovered ? new Map([[live.pid, live]]) : new Map()),
        readEnvironment,
        readCwd: async () => ({ directory: deletedCwd, identity: { dev: 1n, ino: 1n } }),
        readUid: async () => process.geteuid?.() ?? 1000,
        readIdentity: async () => readIdentity(),
      },
      { readIdentity, signal: deliver },
    );
    const fixture = await setup({ tracker, commandPath: path.dirname(process.execPath) });
    const { start, path: work, generation } = await prepare(fixture);
    workspace = work;
    if (process.platform !== "linux") {
      await expect(fixture.client.remove(issueId, generation)).rejects.toMatchObject({
        error: { code: "upstream" },
      });
      return;
    }
    const existingAdmission = tracker.commandAdmission(sessionId, work);
    deletedCwd = `${work} (deleted)`;
    await rm(work, { recursive: true });
    const remove = vi.spyOn(fixture.workspaces, "remove");

    await expect(fixture.client.remove(issueId, generation)).rejects.toMatchObject({
      error: { code: "upstream", message: "Fixture stop failed." },
    });
    expect(deliver).toHaveBeenCalledWith(live.pid, "SIGTERM");
    expect(remove).not.toHaveBeenCalled();
    expect(existingAdmission).toThrow("The workspace is stopping its commands.");
    expect(() => tracker.commandAdmission("ses_New", work)).toThrow(
      "The workspace is stopping its commands.",
    );
    await expect(
      fixture.client.prepare({ issueId, sessionId, branch, start }),
    ).rejects.toMatchObject({
      error: { code: "conflict", message: "The workspace is stopping its commands." },
    });

    const source = path.join(fixture.root, "source");
    const seedFile = path.join(fixture.root, "admission-fixture.bundle");
    git(source, "bundle", "create", seedFile, "HEAD");
    await expect(
      fixture.client.prepareBundle(
        { issueId, sessionId, branch, head: start },
        await readFile(seedFile),
      ),
    ).rejects.toMatchObject({
      error: { code: "conflict", message: "The workspace is stopping its commands." },
    });

    // No scan or cwd evidence remains; only the preserved identity can be verified.
    discovered = false;
    deletedCwd = path.dirname(work);
    signalFails = false;
    await expect(fixture.client.remove(issueId, generation)).resolves.toEqual({
      generationChecked: true,
    });
    expect(readEnvironment).toHaveBeenCalledOnce();
    expect(deliver.mock.calls).toEqual([
      [live.pid, "SIGTERM"],
      [live.pid, "SIGTERM"],
    ]);
    expect(remove).toHaveBeenCalledOnce();
    expect(existingAdmission).toThrow("The workspace is stopping its commands.");
    expect(() => tracker.commandAdmission("ses_New", work)).not.toThrow();
  });

  it("keeps command admission closed until filesystem removal finishes", async () => {
    const fixture = await setup({ commandPath: path.dirname(process.execPath) });
    const { client, tracker, workspaces } = fixture;
    await prepare(fixture);
    const entered = latch();
    const release = latch();
    vi.spyOn(tracker, "stopWorkspace").mockResolvedValueOnce({ skippedOutsideWorkspace: 0 });
    const remove = workspaces.remove.bind(workspaces);
    vi.spyOn(workspaces, "remove").mockImplementationOnce(async (id) => {
      entered.resolve();
      await release.promise;
      return remove(id);
    });
    const removing = settle(client.remove(issueId));
    await entered.promise;
    try {
      await expect(
        client.call({
          issueId,
          sessionId,
          tool: "run_command",
          input: { argv: ["node", "--version"] },
          allow: [{ program: "node" }],
        }),
      ).rejects.toMatchObject({ error: { code: "conflict" } });
    } finally {
      release.resolve();
    }
    expect(await removing).toEqual({ status: "fulfilled", value: {} });
    await expect(client.status(issueId)).rejects.toMatchObject({ error: { code: "not_found" } });
  });

  it("stops every session and verifies no old command survives workspace recreation", async () => {
    const fixture = await setup({ commandPath: path.dirname(process.execPath) });
    const { client, tracker, root, workspaces } = fixture;
    const { start, path: work } = await prepare(fixture);
    if (process.platform !== "linux") {
      await expect(client.remove(issueId)).rejects.toMatchObject({ error: { code: "upstream" } });
      expect(await client.status(issueId)).toMatchObject({ head: start });
      return;
    }

    const spawned = latch();
    const pids: number[] = [];
    const track = tracker.track.bind(tracker);
    vi.spyOn(tracker, "track").mockImplementation((id, pid) => {
      track(id, pid);
      pids.push(pid);
      if (pids.length === 2) spawned.resolve();
    });
    const sessions = [sessionId, "ses_Second"];
    const commands = sessions.map((id) =>
      client.call({
        issueId,
        sessionId: id,
        tool: "run_command",
        input: { argv: ["node", "-e", "setInterval(() => {}, 1000)"] },
        allow: [{ program: "node", argsPrefix: ["-e"] }],
      }),
    );
    const finished = Promise.allSettled(commands);
    try {
      await Promise.race([
        spawned.promise,
        Promise.race(commands).then(() => {
          throw new Error("A command ended before cleanup.");
        }),
      ]);
      expect(pids).toHaveLength(2);
      for (const pid of pids) expect(currentStat(pid)).toBeDefined();
      await expect(client.remove(issueId)).resolves.toEqual({});
      await expect(finished).resolves.toMatchObject(
        sessions.map(() => ({
          status: "fulfilled",
          value: { result: { signal: "SIGTERM" } },
        })),
      );
      const { path: repo } = await client.ensureRepo(issueId, "sha1");
      git(path.join(root, "source"), "push", "--quiet", repo, "HEAD:refs/heads/main");
      await expect(client.prepare({ issueId, sessionId, branch, start })).resolves.toEqual({
        path: workspaces.worktreePath(issueId),
        created: true,
        head: start,
        generation: expect.any(String),
      });
      for (const pid of pids) {
        const observed = currentStat(pid);
        expect(observed === undefined || !stillRunning(observed)).toBe(true);
      }
      for (const session of sessions)
        await expect(tracker.alive(session, work)).resolves.toEqual([]);
    } finally {
      await tracker.stopWorkspace(work);
      await finished;
    }
  });

  it("serializes same-issue file, Git, and workspace requests during a fault without delaying other issues", async () => {
    const fixture = await setup();
    const { client, workspaces } = fixture;
    await prepare(fixture);
    const release = latch();
    const entered = latch();
    vi.spyOn(workspaces, "status").mockImplementationOnce(async () => {
      entered.resolve();
      await release.promise;
      throw new Error("Fixture failure");
    });
    const first = settle(client.status(issueId));
    await entered.promise;
    const gitOperation = vi.spyOn(workspaces, "runWorktreeGit");
    const workspaceRead = vi.spyOn(workspaces, "requireWorktree");
    const dispatched = latch();
    const worktreePath = workspaces.worktreePath.bind(workspaces);
    let arrivals = 0;
    vi.spyOn(workspaces, "worktreePath").mockImplementation((id) => {
      if (id === issueId && ++arrivals === 2) dispatched.resolve();
      return worktreePath(id);
    });
    const second = settle(client.call({ issueId, sessionId, tool: "git_log", input: {} }));
    const read = settle(
      client.call({
        issueId,
        sessionId,
        tool: "read_file",
        input: { path: "tracked.txt" },
      }),
    );
    try {
      await dispatched.promise;
      const other = await client.ensureRepo("iss_independent", "sha1");
      expect(other.path).toBe(workspaces.repoPath("iss_independent"));
      expect(gitOperation).not.toHaveBeenCalled();
      expect(workspaceRead).not.toHaveBeenCalled();
    } finally {
      release.resolve();
    }
    expect(await first).toMatchObject({
      status: "rejected",
      reason: {
        error: { code: "upstream", message: "Internal runner error.", retryable: false },
      },
    });
    expect(await second).toMatchObject({
      status: "fulfilled",
      value: { result: [{ subject: "Initial fixture" }] },
    });
    expect(await read).toMatchObject({
      status: "fulfilled",
      value: { result: { content: "Initial content\n" } },
    });
  });
});

describe("runner HTTP client", () => {
  it("rejects non-HTTP base URLs and reports a stopped server as retryable upstream", async () => {
    const { client, server, token } = await setup();
    expect(() => new RunnerClient({ baseUrl: "file:///tmp/runner", token })).toThrow(
      "HTTP or HTTPS",
    );
    await close(server);
    await expect(client.health()).rejects.toMatchObject({
      error: { code: "upstream", message: "The runner is not reachable.", retryable: true },
    });
  });

  it("allows loopback HTTP and remote HTTPS without opting in to a private network", async () => {
    const token = randomToken();
    const mock = vi.fn<typeof globalThis.fetch>(async () => Response.json({ ok: true }));
    for (const baseUrl of [
      "http://127.0.0.1:8788",
      "http://127.18.0.10:8788",
      "http://[::1]:8788",
      "https://runner.private.invalid",
    ]) {
      await expect(new RunnerClient({ baseUrl, token, fetch: mock }).health()).resolves.toEqual({
        ok: true,
      });
    }
    for (const baseUrl of [
      "http://runner:8788",
      "http://10.1.2.3",
      "http://172.31.2.3",
      "http://192.168.2.3",
      "http://[fd00::9]",
    ]) {
      expect(() => new RunnerClient({ baseUrl, token, fetch: mock })).toThrow("Plain HTTP");
      expect(
        () => new RunnerClient({ baseUrl, token, allowPrivateNetwork: true, fetch: mock }),
      ).toThrow("Plain HTTP");
      expect(
        () => new RunnerClient({ baseUrl, token, allowPlaintextRunnerTraffic: true, fetch: mock }),
      ).toThrow("Plain HTTP");
      await expect(
        new RunnerClient({
          baseUrl,
          token,
          allowPrivateNetwork: true,
          allowPlaintextRunnerTraffic: true,
          fetch: mock,
        }).health(),
      ).resolves.toEqual({ ok: true });
    }
    for (const baseUrl of [
      "http://runner.private.invalid:8788",
      "http://192.0.2.1",
      "http://172.32.2.3",
      "http://[2001:db8::1]",
      "http://[fe80::1]",
    ]) {
      expect(
        () =>
          new RunnerClient({
            baseUrl,
            token,
            allowPrivateNetwork: true,
            allowPlaintextRunnerTraffic: true,
            fetch: mock,
          }),
      ).toThrow("Plain HTTP");
    }
    expect(mock).toHaveBeenCalledTimes(9);
  });

  it.each([{ ok: true }, { ok: true, workspaceGenerations: false }])(
    "does not mutate a runner that fails the generation capability preflight",
    async (health) => {
      const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json(health));
      const client = new RunnerClient({
        baseUrl: "http://127.0.0.1",
        token: randomToken(),
        fetch,
      });
      for (const write of [
        () => client.prepare({ issueId, sessionId, branch, start: "base" }),
        () => client.remove(issueId, "123e4567-e89b-42d3-a456-426614174000"),
        () => client.remove(issueId),
      ]) {
        await expect(write()).rejects.toMatchObject({
          error: {
            code: "upstream",
            message: expect.stringContaining("no mutation was sent"),
            retryable: false,
          },
        });
      }
      expect(fetch).toHaveBeenCalledTimes(3);
      for (const [target, init] of fetch.mock.calls) {
        expect(String(target)).toBe("http://127.0.0.1/v1/health");
        expect(init?.method).toBeUndefined();
      }
    },
  );

  it("does not send guarded mutations to legacy write routes after a successful preflight", async () => {
    const legacyMutations = vi.fn();
    const fetch = vi.fn<typeof globalThis.fetch>(async (target) => {
      const route = new URL(String(target)).pathname;
      if (route === "/v1/health") return compatibleHealth();
      if (route === "/v1/workspaces/prepare" || route === "/v1/workspaces/remove") {
        legacyMutations(route);
        return Response.json({});
      }
      return Response.json(
        { error: { code: "not_found", message: "The route does not exist.", retryable: false } },
        { status: 404 },
      );
    });
    const client = new RunnerClient({
      baseUrl: "http://127.0.0.1",
      token: randomToken(),
      fetch,
    });
    for (const mutate of [
      () => client.prepare({ issueId, sessionId, branch, start: "base" }),
      () => client.remove(issueId, "123e4567-e89b-42d3-a456-426614174000"),
    ]) {
      await expect(mutate()).rejects.toMatchObject({
        error: {
          code: "upstream",
          message: "The runner does not support this workspace operation; no mutation was made.",
          retryable: false,
        },
      });
    }
    expect(fetch.mock.calls.map(([target]) => new URL(String(target)).pathname)).toEqual([
      "/v1/health",
      "/v1/workspaces/prepare-guarded",
      "/v1/health",
      "/v1/workspaces/remove-guarded",
    ]);
    expect(legacyMutations).not.toHaveBeenCalled();
  });

  it("rejects a generation mistakenly sent to the legacy removal route", async () => {
    const fixture = await setup();
    const { generation, start } = await prepare(fixture);
    const stop = vi.spyOn(fixture.tracker, "stopWorkspace");
    const response = await fetch(`${fixture.baseUrl}/v1/workspaces/remove`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${fixture.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ issueId, generation }),
    });
    expect(response.status).toBe(400);
    await response.body?.cancel();
    expect(stop).not.toHaveBeenCalled();
    await expect(fixture.client.status(issueId)).resolves.toMatchObject({
      generation,
      head: start,
    });
  });

  it("preserves a recognized guarded route's missing-commit result", async () => {
    const fixture = await setup();
    const prepared = await prepare(fixture);
    await expect(
      fixture.client.prepare({ issueId, sessionId, branch, start: "f".repeat(40) }),
    ).rejects.toMatchObject({
      error: { code: "not_found", message: "The start commit is not in the workspace repository." },
    });
    await expect(fixture.client.status(issueId)).resolves.toMatchObject({
      generation: prepared.generation,
      prepareComplete: true,
    });
  });

  it("marks only read timeouts as retryable, even though runner tools use POST", async () => {
    const token = randomToken();
    let advertiseGenerationSupport = false;
    const mock = vi.fn<typeof globalThis.fetch>(async (target) =>
      advertiseGenerationSupport && String(target).endsWith("/v1/health")
        ? compatibleHealth()
        : new Response("Timeout", { status: 504 }),
    );
    const client = new RunnerClient({ baseUrl: "http://127.0.0.1", token, fetch: mock });
    const tool = { issueId, sessionId, input: {} };
    for (const read of [
      () => client.health(),
      () => client.status(issueId),
      () => client.commitsSince(issueId, "base"),
      () => client.call({ ...tool, tool: "read_file" }),
      () => client.call({ ...tool, tool: "git_log" }),
    ]) {
      await expect(read()).rejects.toMatchObject({
        error: { code: "timeout", retryable: true },
      });
    }
    advertiseGenerationSupport = true;
    for (const write of [
      () => client.reset(issueId, "base"),
      () => client.remove(issueId),
      () => client.discard(issueId),
      () => client.prepare({ issueId, sessionId, branch, start: "base" }),
      () => client.ensureRepo(issueId, "sha1"),
      () => client.stopAll(sessionId, issueId),
      () => client.call({ ...tool, tool: "git_commit" }),
      () => client.call({ ...tool, tool: "run_command" }),
      () => client.call({ ...tool, tool: "write_file" }),
    ]) {
      await expect(write()).rejects.toMatchObject({
        error: {
          code: "timeout",
          message: expect.stringContaining("outcome is unknown"),
          retryable: false,
        },
      });
    }
    expect(mock).toHaveBeenCalledTimes(16);
  });

  it.each([
    [
      "connection",
      async () => {
        throw new TypeError("Fixture connection closed");
      },
      "The runner is not reachable.",
    ],
    [
      "response body",
      async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.error(new Error("Fixture body failed"));
            },
          }),
        ),
      "The runner returned an invalid response.",
    ],
    [
      "unrecognized error response",
      async () => Response.json({}, { status: 502 }),
      "The runner returned an invalid response.",
    ],
  ] as const)(
    "keeps an ambiguous %s failure retryable only for reads",
    async (_, fetcher, message) => {
      const client = new RunnerClient({
        baseUrl: "http://127.0.0.1",
        token: randomToken(),
        fetch: (target) =>
          String(target).endsWith("/v1/health") ? Promise.resolve(compatibleHealth()) : fetcher(),
      });
      await expect(client.status(issueId)).rejects.toMatchObject({
        error: { code: "upstream", message, retryable: true },
      });
      for (const write of [
        () => client.remove(issueId),
        () => client.call({ issueId, sessionId, tool: "git_commit", input: {} }),
        () => client.call({ issueId, sessionId, tool: "write_file", input: {} }),
      ]) {
        await expect(write()).rejects.toMatchObject({
          error: {
            code: "upstream",
            message: expect.stringContaining("outcome is unknown"),
            retryable: false,
          },
        });
      }
    },
  );

  it.each([
    ["wrong object", () => Response.json({ ok: true })],
    ["mixed result and error", () => Response.json({ result: null, error: {} })],
    ["array", () => Response.json([])],
    ["broken JSON", () => new Response('{"result":')],
  ] as const)(
    "requires the tool result envelope for both reads and writes (%s)",
    async (_label, body) => {
      const client = new RunnerClient({
        baseUrl: "http://127.0.0.1",
        token: randomToken(),
        fetch: async () => body(),
      });
      const initial = { issueId, sessionId, input: {} };
      await expect(client.call({ ...initial, tool: "read_file" })).rejects.toMatchObject({
        error: {
          code: "upstream",
          message: "The runner returned an invalid response.",
          retryable: true,
        },
      });
      await expect(client.call({ ...initial, tool: "delete_file" })).rejects.toMatchObject({
        error: {
          code: "upstream",
          message: expect.stringContaining("outcome is unknown"),
          retryable: false,
        },
      });
    },
  );

  it("accepts null as a valid tool result", async () => {
    const client = new RunnerClient({
      baseUrl: "http://127.0.0.1",
      token: randomToken(),
      fetch: async () => Response.json({ result: null }),
    });
    await expect(
      client.call({ issueId, sessionId, tool: "delete_file", input: {} }),
    ).resolves.toEqual({
      result: null,
    });
  });

  it.each([false, true])(
    "cancels the timed-out gateway response body (cancel failure: %s)",
    async (fails) => {
      const cancel = vi.fn(() => {
        if (fails) throw new Error("Fixture cancel failed");
      });
      const response = new Response(new ReadableStream({ cancel }), { status: 504 });
      const client = new RunnerClient({
        baseUrl: "http://127.0.0.1",
        token: randomToken(),
        fetch: async (target) =>
          String(target).endsWith("/v1/health") ? compatibleHealth() : response,
      });
      await expect(client.remove(issueId)).rejects.toMatchObject({
        error: {
          code: "timeout",
          message: expect.stringContaining("outcome is unknown"),
          retryable: false,
        },
      });
      expect(cancel).toHaveBeenCalledOnce();
    },
  );

  it.each([
    ["health", { ok: false }, (c: RunnerClient) => c.health(), "read"],
    ["ensure", { path: 4 }, (c: RunnerClient) => c.ensureRepo(issueId, "sha1"), "write"],
    [
      "prepare null",
      null,
      (c: RunnerClient) => c.prepare({ issueId, sessionId, branch, start: "base" }),
      "write",
    ],
    [
      "prepare missing generation",
      { path: "/work", head: "1".repeat(40), created: false },
      (c: RunnerClient) => c.prepare({ issueId, sessionId, branch, start: "base" }),
      "write",
    ],
    [
      "status invalid record",
      {
        path: "/work",
        branch: null,
        head: "1".repeat(40),
        clean: false,
        changed: [{ path: "unsafe", kind: "unknown" }],
      },
      (c: RunnerClient) => c.status(issueId),
      "read",
    ],
    [
      "status malformed generation",
      { branch, head: "1".repeat(40), clean: true, changed: [], generation: null },
      (c: RunnerClient) => c.status(issueId),
      "read",
    ],
    [
      "status malformed preparation completion",
      {
        branch,
        head: "1".repeat(40),
        clean: true,
        changed: [],
        generation: "123e4567-e89b-42d3-a456-426614174000",
        sessionId,
        prepareComplete: "true",
      },
      (c: RunnerClient) => c.status(issueId),
      "read",
    ],
    [
      "legacy guarded remove without acknowledgment",
      {},
      (c: RunnerClient) => c.remove(issueId, "123e4567-e89b-42d3-a456-426614174000"),
      "write",
    ],
    [
      "guarded remove not acknowledged",
      { generationChecked: false },
      (c: RunnerClient) => c.remove(issueId, "123e4567-e89b-42d3-a456-426614174000"),
      "write",
    ],
    [
      "guarded removal conflicting statuses",
      { generationChecked: true, issueDirectoryMissing: true },
      (c: RunnerClient) => c.remove(issueId, "123e4567-e89b-42d3-a456-426614174000"),
      "write",
    ],
    [
      "guarded removal fractional skip count",
      { generationChecked: true, skippedOutsideWorkspace: 1.5 },
      (c: RunnerClient) => c.remove(issueId, "123e4567-e89b-42d3-a456-426614174000"),
      "write",
    ],
    ["discard", { paths: [5] }, (c: RunnerClient) => c.discard(issueId), "write"],
    ["reset", { reset: true }, (c: RunnerClient) => c.reset(issueId, "base"), "write"],
    [
      "commits",
      { commits: [{ sha: "1".repeat(40) }] },
      (c: RunnerClient) => c.commitsSince(issueId, "base"),
      "read",
    ],
    ["remove", [], (c: RunnerClient) => c.remove(issueId), "write"],
    ["stop", { stopped: -1 }, (c: RunnerClient) => c.stopAll(sessionId, issueId), "write"],
  ] as const)(
    "rejects malformed successful non-tool responses (%s)",
    async (_label, body, call, access) => {
      const client = new RunnerClient({
        baseUrl: "http://127.0.0.1",
        token: randomToken(),
        fetch: async (target) =>
          _label !== "health" && String(target).endsWith("/v1/health")
            ? compatibleHealth()
            : Response.json(body),
      });
      await expect(call(client)).rejects.toMatchObject({
        error: {
          code: "upstream",
          retryable: access === "read",
          message:
            access === "read"
              ? "The runner returned an invalid response."
              : expect.stringContaining("outcome is unknown"),
        },
      });
    },
  );

  it("times out before headers, or while waiting for an incomplete body after receiving headers", async () => {
    for (const sendHeaders of [false, true]) {
      const server = createServer((_req, res) => {
        if (sendHeaders) {
          res.writeHead(200, { "content-type": "application/json" });
          res.flushHeaders();
          res.write("{");
        }
      });
      const baseUrl = await opened(server.listen(0, "127.0.0.1"));
      for (const access of ["read", "write"] as const) {
        const received = latch();
        const client = new RunnerClient({
          baseUrl,
          token: randomToken(),
          timeoutMs: sendHeaders ? 500 : 50,
          fetch: async (target, init) => {
            const response = await fetch(target, init);
            received.resolve();
            return response;
          },
        });
        const result = settle<unknown>(
          access === "read" ? client.health() : client.reset(issueId, "base"),
        );
        if (sendHeaders) {
          await Promise.race([
            received.promise,
            result.then(() => {
              throw new Error("The fixture ended before response headers arrived.");
            }),
          ]);
        }
        expect(await result).toMatchObject({
          status: "rejected",
          reason: {
            error: {
              code: "timeout",
              retryable: access === "read",
              ...(access === "write"
                ? { message: expect.stringContaining("outcome is unknown") }
                : {}),
            },
          },
        });
      }
    }
  });
});

it("returns a typed search timeout while the workspace read is still pending", async () => {
  const f = await setup();
  const { path: work } = await prepare(f);
  const entered = latch();
  const blocked = latch();
  const actualRequire = f.workspaces.requireWorktree.bind(f.workspaces);
  const requireWorktree = vi
    .spyOn(f.workspaces, "requireWorktree")
    .mockImplementationOnce(async () => {
      entered.resolve();
      await blocked.promise;
      return work;
    });
  const requestSearch = (query: string) =>
    postBytes(
      `${f.baseUrl}/v1/tools/search_code`,
      f.token,
      {},
      Buffer.from(
        JSON.stringify({
          issueId,
          sessionId,
          input: { query, timeoutMs: 60_000, maxResults: 100_000, maxOutputBytes: 1024 * 1024 },
        }),
      ),
    );
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const timed = requestSearch("initial");
    await entered.promise;
    await vi.advanceTimersByTimeAsync(SEARCH_TIMEOUT_MS);
    await expect(timed).resolves.toMatchObject({
      status: 504,
      body: { error: { code: "timeout" } },
    });
    expect(requireWorktree).toHaveBeenCalledTimes(1);
  } finally {
    blocked.resolve();
    vi.useRealTimers();
  }
  requireWorktree.mockImplementation(actualRequire);
  await expect(requestSearch("Initial")).resolves.toMatchObject({ status: 200 });
});

it.runIf(process.platform === "linux")(
  "rejects a different preparation owner and recovers cancellation evidence after a lost response and restart",
  async () => {
    const { root } = await temp({ freshRoot: true });
    const token = randomToken();
    const trackerFor = fixtureRuntime();
    const start = async () => {
      const server = startRunner({ root, token, host: "127.0.0.1", port: 0 }, trackerFor(root));
      const baseUrl = await opened(server);
      return { root, server, baseUrl, client: new RunnerClient({ baseUrl, token }) };
    };
    const first = await start();
    const { generation, start: head } = await prepare(first);
    const scope = { issueId, sessionId, generation };
    const wrongSession = { ...scope, sessionId: "ses_Other" };
    const wrongGeneration = { ...scope, generation: "87654321-4321-4321-8765-876543218765" };
    for (const wrong of [wrongSession, wrongGeneration]) {
      await expect(first.client.cancelPreparation(wrong)).rejects.toMatchObject({
        error: { code: "conflict" },
      });
      await expect(first.client.terminationStatus(wrong)).resolves.toEqual({ state: "unknown" });
      await expect(first.client.status(issueId)).resolves.toMatchObject({ generation, head });
    }
    await expect(first.client.preparationStatus(scope)).resolves.toEqual({ state: "present" });
    await expect(first.client.terminationStatus(scope)).resolves.toEqual({ state: "gone" });
    let cancelStatus: number | undefined;
    const dropResponse: typeof fetch = async (input, init) => {
      const response = await fetch(input, init);
      cancelStatus = response.status;
      await response.body?.cancel();
      throw new Error("Fixture lost the successful response.");
    };
    const disconnected = new RunnerClient({ baseUrl: first.baseUrl, token, fetch: dropResponse });
    await expect(disconnected.cancelPreparation(scope)).rejects.toMatchObject({
      error: { code: "upstream" },
    });
    expect(cancelStatus).toBe(200);
    await expect(first.client.preparationStatus(scope)).resolves.toEqual({ state: "absent" });
    await close(first.server);
    const restarted = await start();
    await expect(restarted.client.preparationStatus(scope)).resolves.toEqual({ state: "absent" });
    await expect(restarted.client.cancelPreparation(scope)).rejects.toMatchObject({
      error: { code: "conflict" },
    });
  },
);

it.runIf(process.platform === "linux")(
  "confirms termination separately from a lost stop reply, including after restart",
  async () => {
    const { root } = await temp({ freshRoot: true });
    const token = randomToken();
    const trackerFor = fixtureRuntime();
    const start = async () => {
      const server = startRunner(
        {
          root,
          token,
          host: "127.0.0.1",
          port: 0,
          commandPath: path.dirname(process.execPath),
        },
        trackerFor(root),
      );
      const baseUrl = await opened(server);
      return { root, server, baseUrl, client: new RunnerClient({ baseUrl, token }) };
    };
    const first = await start();
    const { generation } = await prepare(first);
    const scope = { issueId, sessionId, generation };
    const command = settle(
      first.client.call({
        issueId,
        sessionId,
        tool: "run_command",
        input: { argv: ["node", "-e", "setInterval(() => {}, 1000)"], timeoutMs: 4000 },
        allow: [{ program: "node" }],
      }),
    );
    try {
      await vi.waitFor(async () => {
        await expect(first.client.terminationStatus(scope)).resolves.toEqual({ state: "live" });
      });
      const staleTracker = vi
        .spyOn(ProcessTracker.prototype, "terminationResult")
        .mockResolvedValueOnce({ state: "gone" });
      try {
        await expect(first.client.terminationStatus(scope)).resolves.toEqual({ state: "unknown" });
      } finally {
        staleTracker.mockRestore();
      }
      await expect(first.client.cancelPreparation(scope)).rejects.toMatchObject({
        error: { code: "conflict" },
      });
      let stopStatus: number | undefined;
      const disconnected = new RunnerClient({
        baseUrl: first.baseUrl,
        token,
        fetch: async (input, init) => {
          const response = await fetch(input, init);
          stopStatus = response.status;
          await response.body?.cancel();
          throw new Error("Fixture lost the successful stop response.");
        },
      });
      await expect(disconnected.stopAll(sessionId, issueId)).rejects.toMatchObject({
        error: { code: "upstream" },
      });
      expect(stopStatus).toBe(200);
      await expect(first.client.terminationStatus(scope)).resolves.toEqual({ state: "gone" });
    } finally {
      await first.client.stopAll(sessionId, issueId).catch(() => {});
      await command;
      await close(first.server);
    }
    const restarted = await start();
    await expect(restarted.client.terminationStatus(scope)).resolves.toEqual({ state: "gone" });
  },
);

it.runIf(process.platform === "linux")(
  "cancels only the owner of a pending generation with no worktree",
  async () => {
    const { root } = await temp({ freshRoot: true });
    const token = randomToken();
    const trackerFor = fixtureRuntime();
    const server = startRunner({ root, token, host: "127.0.0.1", port: 0 }, trackerFor(root));
    const client = new RunnerClient({ baseUrl: await opened(server), token });
    const { path: repo } = await client.ensureRepo(issueId, "sha1");
    const start = await seedRepo(root, repo);
    const occupied = path.join(root, "other-checkout");
    git(repo, "worktree", "add", "--quiet", "-b", branch, occupied, start);
    await expect(client.prepare({ issueId, sessionId, branch, start })).rejects.toBeInstanceOf(
      RunnerError,
    );
    const pending = await client.status(issueId);
    if (!pending.worktreeMissing) throw new Error("Expected pending preparation.");
    const scope = { issueId, sessionId, generation: pending.generation };
    await expect(client.preparationStatus(scope)).resolves.toEqual({ state: "present" });
    await expect(client.cancelPreparation(scope)).resolves.toEqual({});
    await expect(client.preparationStatus(scope)).resolves.toEqual({ state: "absent" });
    expect(await readFile(path.join(occupied, "tracked.txt"), "utf8")).toBe("Initial content\n");
  },
);

it.runIf(process.platform === "linux")(
  "retires an absent session durably before late bundle and guarded prepare can arrive",
  async () => {
    const { root } = await temp({ freshRoot: true });
    const token = randomToken();
    const trackerFor = fixtureRuntime();
    const restart = async () => {
      const server = startRunner({ root, token, host: "127.0.0.1", port: 0 }, trackerFor(root));
      const client = new RunnerClient({ baseUrl: await opened(server), token });
      return { client, server };
    };
    const scope = { issueId, sessionId };
    const first = await restart();
    await expect(first.client.inspectInterruptedPreparation(scope)).resolves.toEqual({
      state: "absent",
    });
    await expect(first.client.sealInterruptedPreparation(scope)).resolves.toEqual({
      state: "sealed",
    });
    await close(first.server);

    const second = await restart();
    const head = "a".repeat(40);
    await expect(
      second.client.prepareBundle({ ...scope, branch, head }, Buffer.from("fixture")),
    ).rejects.toMatchObject({
      error: { code: "conflict", message: expect.stringContaining("already retired") },
    });
    await expect(second.client.prepare({ ...scope, branch, start: head })).rejects.toMatchObject({
      error: { code: "conflict", message: expect.stringContaining("already retired") },
    });
    await expect(second.client.sealInterruptedPreparation(scope)).resolves.toEqual({
      state: "sealed",
    });
    await expect(second.client.inspectInterruptedPreparation(scope)).resolves.toEqual({
      state: "absent",
    });
  },
);

it("verifies only an existing null-generation seal with full auth and stopped processes", async () => {
  const readToken = randomToken();
  const f = await setup({ readToken });
  const read = new RunnerClient({ baseUrl: f.baseUrl, token: readToken });
  const scope = { issueId, sessionId };
  const termination = vi.spyOn(f.tracker, "terminationResult").mockResolvedValue({ state: "gone" });
  const sealing = vi.spyOn(f.workspaces, "sealPreparation");
  const stateDir = path.join(f.root, ".runner-generations");
  const sealFile = path.join(stateDir, `${issueId}.${sessionId}.sealed.json`);
  await expect(f.client.verifyPreparationSeal(scope)).resolves.toEqual({ state: "unknown" });
  await expect(read.verifyPreparationSeal(scope)).rejects.toMatchObject({
    error: { code: "forbidden" },
  });
  await expect(readFile(sealFile)).rejects.toMatchObject({ code: "ENOENT" });
  expect(termination).not.toHaveBeenCalled();
  expect(sealing).not.toHaveBeenCalled();
  await expect(f.client.sealInterruptedPreparation(scope)).resolves.toEqual({ state: "sealed" });
  const sealed = await readFile(sealFile);
  termination.mockClear();
  termination.mockResolvedValueOnce({ state: "live" });
  await expect(f.client.verifyPreparationSeal(scope)).resolves.toEqual({ state: "unknown" });
  await expect(
    f.client.verifyPreparationSeal({ issueId, sessionId: "ses_other" }),
  ).resolves.toEqual({ state: "unknown" });
  const dirs = await readdir(stateDir);
  for (let n = 0; n < 2; n++) {
    await expect(f.client.verifyPreparationSeal(scope)).resolves.toEqual({ state: "sealed" });
  }
  expect(termination).toHaveBeenCalledTimes(3);
  expect(termination).toHaveBeenLastCalledWith(
    sessionId,
    f.workspaces.worktreePath(issueId),
    undefined,
    false,
  );
  expect(sealing).toHaveBeenCalledOnce();
  expect(await readFile(sealFile)).toEqual(sealed);
  expect(await readdir(stateDir)).toEqual(dirs);
  const { path: repo } = await f.client.ensureRepo(issueId, "sha1");
  const start = await seedRepo(f.root, repo);
  await f.client.prepare({ issueId, sessionId: "ses_other", start, branch });
  await expect(f.client.verifyPreparationSeal(scope)).resolves.toEqual({ state: "unknown" });
  expect(termination).toHaveBeenCalledTimes(3);
});

it("retains completed preparations and seals only the exact pending generation", async () => {
  const f = await setup();
  const complete = await prepare(f);
  const scope = { issueId, sessionId, generation: complete.generation };
  const termination = vi.spyOn(f.tracker, "terminationResult").mockResolvedValue({ state: "gone" });
  await expect(f.client.inspectInterruptedPreparation({ issueId, sessionId })).resolves.toEqual({
    state: "complete",
  });
  await expect(f.client.sealInterruptedPreparation(scope)).rejects.toMatchObject({
    error: { code: "conflict" },
  });
  expect(termination).not.toHaveBeenCalled();
  await expect(f.client.status(issueId)).resolves.toMatchObject({
    generation: complete.generation,
    clean: true,
  });
  const marker = path.join(f.root, ".runner-generations", `${issueId}.json`);
  const metadata = JSON.parse(await readFile(marker, "utf8"));
  await writeFile(marker, `${JSON.stringify({ ...metadata, prepareComplete: false })}\n`);
  // Simulate interruption after its directory was removed but before its marker was cleared.
  await rm(path.dirname(f.workspaces.worktreePath(issueId)), { recursive: true });
  await expect(f.client.inspectInterruptedPreparation({ issueId, sessionId })).resolves.toEqual({
    state: "pending",
    generation: complete.generation,
  });
  await expect(
    f.client.sealInterruptedPreparation({ ...scope, sessionId: "ses_other" }),
  ).rejects.toMatchObject({
    error: { code: "conflict" },
  });
  // Crash boundary: the old writer durably sealed intake but the marker survived.
  await f.workspaces.sealPreparation(issueId, sessionId, complete.generation);
  await expect(f.client.verifyPreparationSeal(scope)).resolves.toEqual({ state: "unknown" });
  expect(await readFile(marker, "utf8")).toContain(complete.generation);
  termination.mockResolvedValue({ state: "unknown" });
  await expect(f.client.sealInterruptedPreparation(scope)).rejects.toMatchObject({
    error: { code: "conflict" },
  });
  expect(await readFile(marker, "utf8")).toContain(complete.generation);
  termination.mockResolvedValue({ state: "gone" });
  const syncRetirement = f.workspaces.confirmPreparationRetirement.bind(f.workspaces);
  const observeRetirement = vi.spyOn(f.workspaces, "confirmPreparationRetirement");
  for (let attempt = 0; attempt < 2; attempt += 1) {
    observeRetirement.mockImplementationOnce(async () => {
      await expect(readFile(marker)).rejects.toMatchObject({ code: "ENOENT" });
      throw new RunnerError("upstream", "The preparation seal could not be saved.");
    });
    await expect(f.client.sealInterruptedPreparation(scope)).rejects.toMatchObject({
      error: { code: "upstream" },
    });
  }
  observeRetirement.mockImplementation(syncRetirement);
  await expect(f.client.sealInterruptedPreparation(scope)).resolves.toEqual({ state: "sealed" });
  expect(observeRetirement).toHaveBeenCalledTimes(3);
  await expect(readFile(marker, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
  await expect(f.client.inspectInterruptedPreparation({ issueId, sessionId })).resolves.toEqual({
    state: "absent",
  });
  termination.mockClear();
  await expect(f.client.verifyPreparationSeal(scope)).resolves.toEqual({ state: "sealed" });
  await expect(f.client.verifyPreparationSeal({ issueId, sessionId })).resolves.toEqual({
    state: "sealed",
  });
  await expect(
    f.client.verifyPreparationSeal({
      ...scope,
      generation: "00000000-0000-4000-8000-000000000000",
    }),
  ).resolves.toEqual({ state: "unknown" });
  expect(termination).toHaveBeenCalledTimes(2);
  expect(termination).toHaveBeenLastCalledWith(
    sessionId,
    f.workspaces.worktreePath(issueId),
    complete.generation,
    false,
  );
});

it("does not create a workspace for a prepare upload already in flight when recovery seals it", async () => {
  const f = await setup();
  vi.spyOn(f.tracker, "requireIdleWorkspaceForCancellation").mockResolvedValue(undefined);
  vi.spyOn(f.tracker, "terminationResult").mockResolvedValue({ state: "gone" });
  vi.spyOn(f.tracker, "canConfirmRuntimeAbsence").mockReturnValue(true);
  const scope = { issueId, sessionId };
  let upload: ReturnType<typeof request> | undefined;
  const reply = new Promise<number | undefined>((resolve, reject) => {
    upload = request(
      `${f.baseUrl}/v1/workspaces/prepare-bundle`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${f.token}`,
          "content-type": "application/octet-stream",
          "content-length": "2",
          "cow-issue": issueId,
          "cow-session": sessionId,
          "cow-branch": branch,
          "cow-head": "a".repeat(40),
        },
      },
      (response) => {
        response.resume();
        resolve(response.statusCode);
      },
    );
    upload.on("error", reject);
    upload.write("x");
  });
  void reply.catch(() => {});
  try {
    await vi.waitFor(async () => {
      expect((await readdir(f.root)).some((file) => file.startsWith(".runner-bundle-"))).toBe(true);
    });
    await expect(f.client.sealInterruptedPreparation(scope)).resolves.toEqual({ state: "sealed" });
    upload?.end("y");
    await expect(reply).resolves.toBe(409);
    await expect(f.client.inspectInterruptedPreparation(scope)).resolves.toEqual({
      state: "absent",
    });
  } finally {
    upload?.destroy();
  }
});

it("checks a bundle upload's removal flag again after its idle wait", async () => {
  const f = await setup();
  const entered = latch();
  const resume = latch();
  vi.spyOn(f.tracker, "canConfirmRuntimeAbsence").mockReturnValue(true);
  vi.spyOn(f.tracker, "requireIdleWorkspaceForCancellation").mockImplementationOnce(async () => {
    entered.resolve();
    await resume.promise;
  });
  vi.spyOn(f.tracker, "stopWorkspace").mockResolvedValue({ skippedOutsideWorkspace: 0 });
  const prepare = vi.spyOn(f.workspaces, "beginBundlePreparation");
  const upload = settle(
    f.client.prepareBundle(
      { issueId, sessionId, branch, head: "a".repeat(40) },
      Buffer.from("fixture"),
    ),
  );
  await entered.promise;
  const dispatch = vi.spyOn(f.workspaces, "worktreePath");
  try {
    const removal = settle(f.client.remove(issueId));
    await vi.waitFor(() => expect(dispatch).toHaveBeenCalled());
    resume.resolve();
    expect(await upload).toMatchObject({
      status: "rejected",
      reason: {
        error: { code: "conflict", message: "Workspace removal was requested during upload." },
      },
    });
    await removal;
    expect(prepare).not.toHaveBeenCalled();
  } finally {
    resume.resolve();
  }
});

it("retries only the exact orphaned marker with independent termination evidence", async () => {
  const { client, root, tracker, workspaces } = await setup();
  const first = await prepare({ client, root });
  const scope = { issueId, sessionId, generation: first.generation };
  const directory = path.dirname(workspaces.worktreePath(issueId));
  const marker = path.join(root, ".runner-generations", `${issueId}.json`);
  const original = await readFile(marker);
  // Model the durable state after directory removal with the sidecar retained.
  await rm(directory, { recursive: true });
  await expect(client.preparationStatus(scope)).resolves.toEqual({ state: "present" });
  await expect(
    client.cancelPreparation({ ...scope, sessionId: "ses_Other" }),
  ).rejects.toMatchObject({
    error: { code: "conflict" },
  });
  expect(await readFile(marker)).toEqual(original);
  const termination = vi
    .spyOn(tracker, "terminationResult")
    .mockResolvedValue({ state: "unknown" });
  await expect(client.cancelPreparation(scope)).rejects.toMatchObject({
    error: { code: "conflict" },
  });
  expect(await readFile(marker)).toEqual(original);
  termination.mockResolvedValue({ state: "gone" });
  await expect(client.cancelPreparation(scope)).resolves.toEqual({});
  await expect(client.preparationStatus(scope)).resolves.toEqual({ state: "absent" });

  const nextRepo = (await client.ensureRepo(issueId, "sha1")).path;
  git(path.join(root, "source"), "push", "--quiet", nextRepo, "HEAD:refs/heads/main");
  const next = await client.prepare({ issueId, sessionId, branch, start: first.start });
  expect(next.generation).not.toBe(first.generation);
  await expect(client.terminationStatus(scope)).resolves.toEqual({ state: "unknown" });
  await expect(client.cancelPreparation(scope)).rejects.toMatchObject({
    error: { code: "conflict" },
  });
  await expect(client.status(issueId)).resolves.toMatchObject({
    generation: next.generation,
    head: first.start,
    clean: true,
  });
});

it.runIf(process.platform === "linux")(
  "proves absence on a newly created root but not after losing the journal on a used root",
  async () => {
    const { root } = await temp({ freshRoot: true });
    const token = randomToken();
    const trackerFor = fixtureRuntime();
    const boot = async () => {
      const server = startRunner({ root, token, host: "127.0.0.1", port: 0 }, trackerFor(root));
      const client = new RunnerClient({ baseUrl: await opened(server), token });
      return { root, server, client };
    };
    const initial = await boot();
    const prepared = await prepare(initial);
    const scope = { issueId, sessionId, generation: prepared.generation };
    const journal = path.join(root, ".runner-processes", "tracked.json");
    await expect(initial.client.terminationStatus(scope)).resolves.toEqual({ state: "gone" });
    expect(JSON.parse(await readFile(journal, "utf8")).entries).toEqual([]);
    await close(initial.server);

    await rm(journal);
    const lostFile = await boot();
    await expect(lostFile.client.terminationStatus(scope)).resolves.toEqual({ state: "unknown" });
    await close(lostFile.server);

    await rm(path.dirname(journal), { recursive: true });
    const lostDirectory = await boot();
    await expect(lostDirectory.client.terminationStatus(scope)).resolves.toEqual({
      state: "unknown",
    });
    await expect(lostDirectory.client.status(issueId)).resolves.toMatchObject({
      generation: scope.generation,
    });
  },
);

it("rejects queued workspace tools after an authorized removal and replacement", async () => {
  const fixture = await setup();
  const { client, root, tracker, workspaces } = fixture;
  const initial = await prepare(fixture);
  const entered = latch();
  const release = latch();
  const originalCheck = workspaces.workspaceForRemoval.bind(workspaces);
  vi.spyOn(workspaces, "workspaceForRemoval").mockImplementationOnce(async (...args) => {
    entered.resolve();
    await release.promise;
    return originalCheck(...args);
  });
  vi.spyOn(tracker, "stopWorkspace").mockResolvedValue({ skippedOutsideWorkspace: 0 });
  const originalRemove = workspaces.remove.bind(workspaces);
  vi.spyOn(workspaces, "remove").mockImplementationOnce(async (...args) => {
    const outcome = await originalRemove(...args);
    const repo = await workspaces.ensureRepo(issueId, "sha1");
    git(path.join(root, "source"), "push", "--quiet", repo, "HEAD:refs/heads/main");
    return outcome;
  });
  const removal = settle(client.remove(issueId, initial.generation, sessionId));
  await entered.promise;
  const dispatch = vi.spyOn(workspaces, "worktreePath");
  try {
    const next = settle(
      client.prepare({
        issueId,
        sessionId: "ses_Replacement",
        branch,
        start: initial.start,
      }),
    );
    await vi.waitFor(() => expect(dispatch).toHaveBeenCalledTimes(1));
    const oldTool = settle(
      client.call({
        issueId,
        sessionId,
        tool: "write_file",
        input: { path: "fixture-note.txt", content: "Old workspace write." },
      }),
    );
    await vi.waitFor(() => expect(dispatch).toHaveBeenCalledTimes(2));
    release.resolve();
    expect(await removal).toMatchObject({ status: "fulfilled" });
    expect(await next).toMatchObject({ status: "fulfilled" });
    expect(await oldTool).toMatchObject({
      status: "rejected",
      reason: {
        error: {
          code: "conflict",
          message: expect.stringContaining("after this tool was admitted"),
        },
      },
    });
    await expect(client.status(issueId)).resolves.toMatchObject({
      clean: true,
      changed: [],
      sessionId: "ses_Replacement",
    });
  } finally {
    release.resolve();
  }
});

it("refuses ordinary bundles without coverage and permits them after consuming a valid handoff", async () => {
  const { ws, repo, issueId, branch, first, second } = await makeFixture();
  const root = path.resolve(repo, "../../..");
  const journalDir = path.join(root, ".runner-processes");
  const handoff = path.join(journalDir, "coverage-recovery.handoff");
  await mkdir(journalDir, { mode: 0o700 });
  await writeFile(
    path.join(journalDir, "tracked.json"),
    JSON.stringify({
      version: 1,
      boot: "fixture-boot",
      namespace: "old-runtime",
      entries: [],
      incompleteCoverage: true,
    }),
    { mode: 0o600 },
  );
  const journal = (namespace: string) => new TrackedProcessJournal(root, "fixture-boot", namespace);
  const token = randomToken();
  const activeSession = "ses_coverageFixture";
  const prepared = await ws.prepareBranch({
    issueId,
    sessionId: activeSession,
    branch,
    start: second,
  });
  const exporter = {
    issueId,
    sessionId: activeSession,
    generation: prepared.generation,
    branch,
    base: first,
    head: second,
  };
  const otherId = "iss_bundleCoverageReceiver";
  const receiverRepo = await ws.ensureRepo(otherId, "sha1");
  git(repo, "push", "--quiet", receiverRepo, `${first}:refs/heads/main`);
  const receiver = await ws.prepareBranch({
    issueId: otherId,
    sessionId: activeSession,
    branch,
    start: first,
  });
  const importer = { ...exporter, issueId: otherId, generation: receiver.generation };
  const launch = async () => {
    const tracker = new ProcessTracker(undefined, undefined, journal("normal-runtime"), true);
    const server = createServer(
      createRunnerHandler({ workspaces: ws, tracker, token, runtimePid: 2 }),
    );
    const client = new RunnerClient({
      baseUrl: await opened(server.listen(0, "127.0.0.1")),
      token,
    });
    return { client, server, tracker };
  };

  const blocked = await launch();
  await expect(blocked.client.health()).resolves.toMatchObject({ ok: true });
  const expected = {
    error: {
      code: "absence_unverified",
      message: "The runner cannot verify process coverage.",
    },
  };
  await expect(blocked.client.exportBundle(exporter)).rejects.toMatchObject(expected);
  await expect(blocked.client.importBundle(importer, Buffer.from("fixture"))).rejects.toMatchObject(
    expected,
  );
  expect(blocked.tracker.canConfirmRuntimeAbsence()).toBe(false);
  expect(await ws.status(otherId)).toMatchObject({ head: first, clean: true });
  await close(blocked.server);

  const offline = journal("recovery-runtime");
  await offline.restore(() => "gone");
  await offline.recoverCoverage(true, async () => true, true);
  await expect(readFile(handoff)).resolves.toBeInstanceOf(Buffer);
  const recovered = await launch();
  const bytes = await recovered.client.exportBundle(exporter);
  expect(recovered.tracker.canConfirmRuntimeAbsence()).toBe(true);
  await expect(readFile(handoff)).rejects.toMatchObject({ code: "ENOENT" });
  await expect(recovered.client.importBundle(importer, bytes)).resolves.toEqual({ head: second });
  await expect(ws.status(otherId)).resolves.toMatchObject({ head: second, clean: true });
});

it("registers a prepare upload before awaiting its first seal check", async () => {
  const f = await setup();
  const entered = latch();
  const resume = latch();
  vi.spyOn(f.tracker, "canConfirmRuntimeAbsence").mockReturnValue(true);
  const check = vi.spyOn(f.workspaces, "isPreparationSealed").mockImplementationOnce(async () => {
    entered.resolve();
    await resume.promise;
    return false;
  });
  vi.spyOn(f.tracker, "stopWorkspace").mockResolvedValue({ skippedOutsideWorkspace: 0 });
  const prepare = vi.spyOn(f.workspaces, "beginBundlePreparation");
  const upload = settle(
    f.client.prepareBundle(
      { issueId, sessionId, branch, head: "a".repeat(40) },
      Buffer.from("fixture"),
    ),
  );
  try {
    await entered.promise;
    await f.client.remove(issueId);
    resume.resolve();
    expect(await upload).toMatchObject({
      status: "rejected",
      reason: {
        error: { code: "conflict", message: "Workspace removal was requested during upload." },
      },
    });
    expect(check).toHaveBeenCalledOnce();
    expect(prepare).not.toHaveBeenCalled();
  } finally {
    resume.resolve();
  }
});
