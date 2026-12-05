import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { createApi, scopedMcpBearer } from "../src/api/app.js";
import { isReservedServerSecretEnv } from "../src/settings.js";
import { maskValue } from "../src/tools/redact.js";
import { withWebUi } from "../src/web-static.js";
import { setup } from "./helpers.js";

const version = "2026-07-28";
const versionKey = "io.modelcontextprotocol/protocolVersion";
const origin = "http://127.0.0.1:8787";
const readToken = "zzfake_zzfake_zzfake_zzfake_zzfake";
const readAuth = { Authorization: `Bearer ${readToken}` };
const engines: ReturnType<typeof setup>["engine"][] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const engine of engines.splice(0)) await engine.close();
});

function fixture(enabled = true, configured = false) {
  const state = setup();
  const { engine, ownerId, projectId } = state;
  engines.push(engine);
  const owner = randomUUID();
  const outsider = engine.addPerson({ handle: "mcp-fixture", displayName: "Fixture" });
  const other = engine.createProject({ key: "OTHER", name: "Fixture", ownerId: outsider.id });
  const api = createApi(engine, {
    tokens: [{ token: owner, personId: ownerId }],
    ...(configured ? { mcpReadToken: { token: readToken, personId: ownerId } } : {}),
    ...(enabled ? { mcp: { listenerPort: 8787 } } : {}),
  });
  const auth = { Authorization: `Bearer ${owner}` };
  const call = (
    method: string,
    params: Record<string, unknown> = {},
    headers: Record<string, string> = {},
  ) =>
    api.request(`${origin}/mcp`, {
      method: "POST",
      headers: {
        ...auth,
        Accept: "application/json, text/event-stream",
        "Content-Type": "application/json",
        "MCP-Protocol-Version": version,
        "Mcp-Method": method,
        ...(typeof params.name === "string" ? { "Mcp-Name": params.name } : {}),
        ...headers,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method,
        params: { _meta: { [versionKey]: version }, ...params },
      }),
    });
  const invoke = (name: string, args: object) => call("tools/call", { name, arguments: args });
  const rest = (path: string) => api.request(`${origin}/api${path}`, { headers: auth });
  const meta = {
    actor: { id: ownerId, kind: "human" } as const,
    trust: "principal" as const,
    threadId: null,
  };
  const issue = (id = projectId) =>
    engine.board.createIssue({ projectId: id, title: "Example issue", threadId: null }, meta);
  return { ...state, api, auth, call, invoke, rest, other, issue, meta };
}

it("is off by default and uses the existing Bearer check when enabled", async () => {
  expect((await fixture(false).call("server/discover")).status).toBe(404);
  expect((await fixture().call("server/discover", {}, { Authorization: "" })).status).toBe(401);
});

it("serves discovery without sessions and advertises only the three read tools", async () => {
  const { call } = fixture();
  const discovery = await call("server/discover", {}, { "Mcp-Session-Id": "unused" });
  expect(discovery.status).toBe(200);
  expect(discovery.headers.get("content-type")).toMatch(/^application\/json/);
  expect(discovery.headers.get("Mcp-Session-Id")).toBeNull();
  expect(await discovery.json()).toMatchObject({
    jsonrpc: "2.0",
    id: 1,
    result: {
      resultType: "complete",
      supportedVersions: [version],
      capabilities: { tools: {} },
      _meta: { "io.modelcontextprotocol/serverInfo": { name: "cow-harness" } },
    },
  });
  const { result } = await (await call("tools/list")).json();
  expect(result.tools.map(({ name }: { name: string }) => name)).toEqual([
    "board_list_issues",
    "board_get_issue",
    "board_list_comments",
  ]);
  for (const definition of result.tools) {
    expect(definition).toMatchObject({
      annotations: { readOnlyHint: true },
      inputSchema: { type: "object", required: expect.arrayContaining(["projectId"]) },
    });
  }
  expect((await call("ping")).status).toBe(200);
});

it("reads the same filtered and paginated issue/comment results as REST", async () => {
  const f = fixture();
  const first = f.issue();
  f.issue();
  const status = first.statusId;
  const team = first.teamId;
  f.engine.board.addComment({ issueId: first.id, body: "First fixture reply" }, f.meta);
  f.engine.board.addComment({ issueId: first.id, body: "Second fixture reply" }, f.meta);
  const compare = async (name: string, data: object, path: string) => {
    const response = await f.invoke(name, { projectId: f.projectId, ...data });
    const { result } = await response.json();
    expect(response.status).toBe(200);
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toEqual(await (await f.rest(path)).json());
    expect(result.content).toHaveLength(1);
    expect(result.content[0].type).toBe("text");
    expect(JSON.parse(result.content[0].text)).toEqual(result.structuredContent);
    return result.structuredContent;
  };
  const issues = `/projects/${f.projectId}/issues?teamId=${team}&statusIds=${status}&limit=1`;
  const listed = await compare("board_list_issues", { teamId: team, status, limit: 1 }, issues);
  expect(listed.nextCursor).toBeTypeOf("number");
  await compare(
    "board_list_issues",
    { teamId: team, status, limit: 1, cursor: listed.nextCursor },
    `${issues}&cursor=${listed.nextCursor}`,
  );
  await compare("board_get_issue", { issueId: first.id }, `/issues/${first.id}`);
  const comments = `/issues/${first.id}/comments?limit=1`;
  const page = await compare("board_list_comments", { issueId: first.id, limit: 1 }, comments);
  expect(page.nextCursor).toBeTypeOf("string");
  await compare(
    "board_list_comments",
    { issueId: first.id, limit: 1, cursor: page.nextCursor },
    `${comments}&cursor=${page.nextCursor}`,
  );
});

it("does not reveal the difference between missing and unowned projects or issue IDs", async () => {
  const f = fixture();
  const issue = f.issue(f.other.id);
  const guard = vi.spyOn(f.engine, "requireMember");
  for (const name of ["board_list_issues", "board_get_issue", "board_list_comments"]) {
    const args = name === "board_list_issues" ? {} : { issueId: issue.id };
    const denied = await f.invoke(name, { projectId: f.other.id, ...args });
    const absent = await f.invoke(name, { projectId: "missing-fixture", ...args });
    expect(denied.status).toBe(200);
    const body = await denied.text();
    expect(body).toBe(await absent.text());
    expect(JSON.parse(body)).toMatchObject({
      result: {
        isError: true,
        structuredContent: { error: { code: "not_found" } },
      },
    });
  }
  expect(guard).toHaveBeenCalledWith(f.other.id, f.ownerId);
  expect(guard).toHaveBeenCalledWith("missing-fixture", f.ownerId);
  const wrongScope = (
    await f.invoke("board_get_issue", { projectId: f.projectId, issueId: issue.id })
  ).clone();
  const missing = await f.invoke("board_get_issue", {
    projectId: f.projectId,
    issueId: "missing-issue",
  });
  expect(await wrongScope.text()).toBe(await missing.text());
  expect((await f.rest(`/projects/${f.other.id}/issues`)).status).toBe(403);
  expect((await f.rest("/projects/missing-fixture/issues")).status).toBe(404);
});

it("checks supplied Origins without trusting arbitrary request hosts", async () => {
  const { call, api, auth } = fixture();
  expect((await call("ping", {}, { Origin: origin })).status).toBe(200);
  expect((await call("ping", {}, { Origin: "https://example.invalid" })).status).toBe(403);
  expect((await call("ping", {}, { Origin: "null" })).status).toBe(403);
  expect(
    (
      await api.request("http://wrong.invalid:8787/mcp", {
        method: "POST",
        headers: { ...auth, Origin: "http://wrong.invalid:8787" },
      })
    ).status,
  ).toBe(403);
});

it("enforces modern metadata and reports unknown methods with HTTP 404", async () => {
  const { call } = fixture();
  for (const failure of [
    await call("server/discover", { _meta: {} }),
    await call("server/discover", {}, { "MCP-Protocol-Version": "" }),
    await call("server/discover", {}, { "Mcp-Method": "ping" }),
    await call("tools/call", { name: "board_list_issues" }, { "Mcp-Name": "wrong" }),
  ]) {
    expect(failure.status).toBe(400);
    expect(await failure.json()).toMatchObject({ error: { code: -32020 } });
  }
  const unsupported = await call(
    "ping",
    { _meta: { [versionKey]: "2025-11-25" } },
    { "MCP-Protocol-Version": "2025-11-25" },
  );
  expect(unsupported.status).toBe(400);
  expect(await unsupported.json()).toMatchObject({
    error: { code: -32022, data: { supported: [version], requested: "2025-11-25" } },
  });
  const unknown = await call("initialize");
  expect(unknown.status).toBe(404);
  expect(await unknown.json()).toMatchObject({ error: { code: -32601 } });
});

it("distinguishes malformed RPC, tool protocol errors, and tool execution errors", async () => {
  const f = fixture();
  for (const [body, code] of [
    ["{", -32700],
    [JSON.stringify([{ jsonrpc: "2.0", method: "ping", id: 2 }]), -32600],
    [JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }), -32600],
  ] as const) {
    const res = await f.api.request("/mcp", { method: "POST", headers: f.auth, body });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: { code } });
  }
  for (const res of [
    await f.invoke("unknown", {}),
    await f.call("tools/call", { name: "board_list_issues", arguments: "bad" }),
  ]) {
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: { code: -32602 } });
  }
  const invalidArgs = await f.invoke("board_list_issues", { projectId: f.projectId, limit: 201 });
  expect(invalidArgs.status).toBe(200);
  expect(await invalidArgs.json()).toMatchObject({
    result: { isError: true, structuredContent: { error: { code: "invalid_input" } } },
  });
});

it("bounds bodies by actual bytes before processing JSON", async () => {
  const { api, auth } = fixture();
  for (const headers of [auth, { ...auth, "Content-Length": "1" }]) {
    const res = await api.request("/mcp", {
      method: "POST",
      headers,
      body: "가".repeat(350_000),
    });
    expect(res.status).toBe(413);
  }
});

it("does not serve the SPA instead of built MCP routes", async () => {
  const dist = await mkdtemp(join(tmpdir(), "cow-mcp-web-"));
  try {
    await writeFile(join(dist, "index.html"), "<html></html>");
    for (const [enabled, status] of [
      [true, 405],
      [false, 404],
    ] as const) {
      const { api } = fixture(enabled);
      const fetch = await withWebUi(api.fetch, dist);
      for (const method of ["GET", "DELETE"]) {
        const response = await fetch(new Request(`${origin}/mcp`, { method }));
        expect(response.status).toBe(status);
        if (enabled) expect(response.headers.get("Allow")).toBe("POST");
      }
    }
  } finally {
    await rm(dist, { recursive: true, force: true });
  }
});

it("bounds tool calls per authenticated token without creating an MCP session", async () => {
  const f = fixture();
  const time = vi.spyOn(performance, "now").mockReturnValue(1000);
  const call = () => f.invoke("board_list_issues", { projectId: f.projectId });
  for (let count = 0; count < 120; count++) expect((await call()).status).toBe(200);
  const limited = await call();
  expect(limited.status).toBe(429);
  expect(limited.headers.get("Retry-After")).toBe("59");
  expect(limited.headers.get("Mcp-Session-Id")).toBeNull();
  expect((await f.call("ping")).status).toBe(200);
  time.mockReturnValue(60_000);
  expect((await call()).status).toBe(200);
});

it("allows only enabled MCP discovery and read tools with the owner's actual membership", async () => {
  const f = fixture(true, true);
  const row = f.issue();
  for (const method of ["server/discover", "tools/list"]) {
    expect((await f.call(method, {}, readAuth)).status).toBe(200);
  }
  for (const name of ["board_list_issues", "board_get_issue", "board_list_comments"]) {
    const argumentsFor = (projectId: string) => ({
      projectId,
      ...(name === "board_list_issues" ? {} : { issueId: row.id }),
    });
    const read = (projectId: string) =>
      f.call("tools/call", { name, arguments: argumentsFor(projectId) }, readAuth);
    const response = await read(f.projectId);
    expect(response.status).toBe(200);
    expect((await response.json()).result.isError).toBeUndefined();
    const remoteProject = await read(f.other.id);
    const missingProject = await read("fixture-missing");
    expect(await remoteProject.text()).toBe(await missingProject.text());
  }
  expect((await f.call("ping", {}, readAuth)).status).toBe(401);
  expect((await f.call("ping")).status).toBe(200);
  expect((await fixture(false, true).call("server/discover", {}, readAuth)).status).toBe(404);
  expect((await fixture(false, true).call("server/discover")).status).toBe(404);
});

it("rejects a read bearer for REST reads and writes, SSE, health, and the served UI", async () => {
  const f = fixture(true, true);
  const dist = await mkdtemp(join(tmpdir(), "cow-read-bearer-web-"));
  try {
    await writeFile(join(dist, "index.html"), "<html>Fixture dashboard</html>");
    const serveWeb = await withWebUi(f.api.fetch, dist);
    const isScoped = scopedMcpBearer(readToken, true);
    const fetch = (request: Request) =>
      isScoped(request) ? f.api.fetch(request) : serveWeb(request);
    for (const path of [
      "/",
      "/api/health",
      "/api/projects",
      `/api/projects/${f.projectId}/events`,
      `/api/projects/${f.projectId}/issues`,
    ]) {
      const response = await fetch(
        new Request(`${origin}${path}`, { headers: { ...readAuth, Accept: "text/event-stream" } }),
      );
      expect(response.status, path).toBe(401);
      expect(await response.text()).not.toContain(readToken);
    }
    const response = await fetch(
      new Request(`${origin}/api/projects/${f.projectId}/issues`, {
        method: "POST",
        headers: { ...readAuth, "Content-Type": "application/json" },
        body: JSON.stringify({ title: "Must not be written" }),
      }),
    );
    expect(response.status).toBe(401);
    expect(f.engine.board.listIssues(f.projectId)).toHaveLength(0);
    expect((await fetch(new Request(`${origin}/`))).status).toBe(200);
    expect((await f.rest("/health")).status).toBe(200);
  } finally {
    await rm(dist, { recursive: true, force: true });
  }
});

it("treats a configured disabled MCP bearer like an unknown bearer on API and UI paths", async () => {
  const f = fixture(false, true);
  const dist = await mkdtemp(join(tmpdir(), "cow-disabled-bearer-web-"));
  try {
    await writeFile(join(dist, "index.html"), "<html>Fixture dashboard</html>");
    const web = await withWebUi(f.api.fetch, dist);
    const isScoped = scopedMcpBearer(readToken, false);
    const request = (path: string, token: string) =>
      new Request(`${origin}${path}`, { headers: { Authorization: `Bearer ${token}` } });
    const fetch = (req: Request) => (isScoped(req) ? f.api.fetch(req) : web(req));
    for (const [path, status] of [
      ["/", 200],
      ["/api/health", 200],
      ["/api/projects", 401],
      ["/mcp", 404],
    ] as const) {
      const configured = request(path, readToken);
      expect(isScoped(configured)).toBe(false);
      const known = await fetch(configured);
      const unknown = await fetch(request(path, "fixture-unrecognized-token"));
      expect(known.status, path).toBe(status);
      expect(known.status, path).toBe(unknown.status);
      expect(await known.text(), path).toBe(await unknown.text());
    }
  } finally {
    await rm(dist, { recursive: true, force: true });
  }
});

it("uses an independent bounded rate window for each credential", async () => {
  const f = fixture(true, true);
  const time = vi.spyOn(performance, "now").mockReturnValue(1000);
  const call = (headers = readAuth) =>
    f.call(
      "tools/call",
      { name: "board_list_issues", arguments: { projectId: f.projectId } },
      headers,
    );
  for (let count = 0; count < 120; count++) expect((await call()).status).toBe(200);
  expect((await call()).status).toBe(429);
  expect((await call(f.auth)).status).toBe(200);
  time.mockReturnValue(60_000);
  expect((await call()).status).toBe(200);
});

it("treats the configured value and environment as secret in audit redaction", async () => {
  const f = fixture(true, true);
  vi.stubEnv("COW_MCP_READ_TOKEN", readToken);
  expect(isReservedServerSecretEnv("cow_mcp_read_token")).toBe(true);
  expect(maskValue({ COW_MCP_READ_TOKEN: readToken, detail: `Failure: ${readToken}` })).toEqual({
    COW_MCP_READ_TOKEN: "<SECRET>",
    detail: "Failure: <SECRET>",
  });
  await f.call("server/discover", {}, readAuth);
  f.engine.log.append({
    projectId: f.projectId,
    threadId: null,
    actor: { kind: "system", id: f.engine.system.id },
    trust: "relay",
    type: "tool.result",
    payload: {
      callId: "fixture",
      result: {
        ok: false,
        error: { code: "forbidden", message: `Failure: ${readToken}`, retryable: false },
      },
    },
  });
  const snapshot = JSON.stringify(f.engine.log.list({ projectId: f.projectId }));
  expect(snapshot).not.toContain(readToken);
  expect(snapshot).toContain("Failure: <SECRET>");
});
