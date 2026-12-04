import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdir, writeFile } from "node:fs/promises";
import { createServer, type IncomingHttpHeaders, request, type Server } from "node:http";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createRunnerHandler,
  loadRunnerConfig,
  ProcessTracker,
  RunnerClient,
  startRunner,
  Workspaces,
} from "../src/index.js";
import { git, temp } from "./fixture.js";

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
const branch = "cow/service";

function randomToken() {
  return randomBytes(24).toString("hex");
}

async function setup(options: { commandPath?: string } = {}) {
  const { root } = await temp();
  const token = randomToken();
  const workspaces = new Workspaces({ root });
  const tracker = new ProcessTracker();
  const server = createServer(createRunnerHandler({ workspaces, tracker, token, ...options }));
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

async function prepare(fixture: Awaited<ReturnType<typeof setup>>) {
  const { path: repo } = await fixture.client.ensureRepo(issueId, "sha1");
  const start = await seedRepo(fixture.root, repo);
  const prepared = await fixture.client.prepare({ issueId, branch, start });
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

  it("starts on the configured host and removes its signal handler when closed", async () => {
    const { root } = await temp();
    const token = randomToken();
    const before = new Set(process.listeners("SIGTERM"));
    const server = startRunner({ root, token, host: "127.0.0.1", port: 0 });
    const baseUrl = await opened(server);
    expect(process.listeners("SIGTERM").filter((listener) => !before.has(listener))).toHaveLength(
      1,
    );
    await expect(new RunnerClient({ baseUrl, token }).health()).resolves.toEqual({ ok: true });
    await close(server);
    expect(process.listeners("SIGTERM").filter((listener) => !before.has(listener))).toHaveLength(
      0,
    );
  });
});

describe("runner HTTP service", () => {
  it("keeps health public and rejects missing or incorrect tokens on other paths", async () => {
    const { baseUrl, token, client } = await setup();
    await expect(client.health()).resolves.toEqual({ ok: true });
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
    const { start, repo, created, path: work, head } = await prepare(fixture);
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
    expect(await client.remove(issueId)).toEqual({});
    await expect(client.status(issueId)).rejects.toMatchObject({ error: { code: "not_found" } });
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

  it("serializes Git and workspace requests by issue during a fault without delaying file tools", async () => {
    const fixture = await setup();
    const { client, workspaces } = fixture;
    await prepare(fixture);
    let release = () => {};
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    let started = () => {};
    const entered = new Promise<void>((resolve) => {
      started = resolve;
    });
    vi.spyOn(workspaces, "status").mockImplementationOnce(async () => {
      started();
      await hold;
      throw new Error("Fixture failure");
    });
    const first = expect(client.status(issueId)).rejects.toMatchObject({
      error: { code: "upstream", message: "Internal runner error.", retryable: false },
    });
    await entered;
    const gitOperation = vi.spyOn(workspaces, "runWorktreeGit");
    const second = client.call({ issueId, sessionId, tool: "git_log", input: {} });
    try {
      const read = await client.call({
        issueId,
        sessionId,
        tool: "read_file",
        input: { path: "tracked.txt" },
      });
      expect(read).toMatchObject({ result: { content: "Initial content\n" } });
      const other = await client.ensureRepo("iss_independent", "sha1");
      expect(other.path).toBe(workspaces.repoPath("iss_independent"));
      expect(gitOperation).not.toHaveBeenCalled();
    } finally {
      release();
    }
    await first;
    await expect(second).resolves.toMatchObject({ result: [{ subject: "Initial fixture" }] });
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

  it("times out when a connected server does not send headers or complete the body", async () => {
    for (const sendHeaders of [false, true]) {
      const server = createServer((_req, res) => {
        if (sendHeaders) {
          res.writeHead(200, { "content-type": "application/json" });
          res.write("{");
        }
      });
      const baseUrl = await opened(server.listen(0, "127.0.0.1"));
      const client = new RunnerClient({ baseUrl, token: randomToken(), timeoutMs: 50 });
      await expect(client.health()).rejects.toMatchObject({
        error: { code: "timeout", retryable: true },
      });
    }
  });
});
