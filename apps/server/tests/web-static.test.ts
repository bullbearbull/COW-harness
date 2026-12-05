import { randomUUID } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  type open,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { createServer, request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getRequestListener } from "@hono/node-server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApi } from "../src/api/app.js";
import { type WebUiHealth, withWebUi } from "../src/web-static.js";
import { setup } from "./helpers.js";

const pending: string[] = [];
const INDEX = "<!doctype html><title>Static UI fixture</title>";
const SCRIPT = "export const label = 'fixture';";
const ORIGIN = "http://localhost";

function expectBrowserSecurityHeaders(response: Response) {
  expect(response.headers.get("content-security-policy")?.split("; ")).toEqual([
    "default-src 'self'",
    "script-src 'self'",
    "connect-src 'self'",
    "img-src 'self' data:",
    "object-src 'none'",
    "base-uri 'none'",
    "frame-ancestors 'none'",
    "form-action 'self'",
  ]);
  expect(response.headers.get("x-content-type-options")).toBe("nosniff");
  expect(response.headers.get("referrer-policy")).toBe("no-referrer");
}

async function fixture(withDist = true) {
  const state = setup();
  const token = randomUUID();
  const api = createApi(state.engine, {
    tokens: [{ token, personId: state.ownerId }],
    setup: { credentialStatus: () => [{ envName: "MISSING_FIXTURE_KEY", present: false }] },
  });
  const folder = await mkdtemp(join(tmpdir(), "cow-web-"));
  pending.push(folder);
  const dist = join(folder, "dist");
  if (withDist) {
    await mkdir(join(dist, "assets"), { recursive: true });
    await writeFile(join(dist, "index.html"), INDEX);
    await writeFile(join(dist, "assets", "bundle.js"), SCRIPT);
  }
  return { api, token, folder, dist, state, fetch: await withWebUi(api.fetch, dist) };
}

afterEach(async () => {
  await Promise.all(
    pending.splice(0).map((folder) => rm(folder, { recursive: true, force: true })),
  );
});

describe("same-origin web build", () => {
  it("serves a built asset with its media type and a bodyless HEAD", async () => {
    const { fetch } = await fixture();
    const target = `${ORIGIN}/assets/bundle.js?cache=0`;
    const response = await fetch(new Request(target));
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toMatch(/javascript/);
    expectBrowserSecurityHeaders(response);
    expect(await response.text()).toBe(SCRIPT);
    const head = await fetch(new Request(target, { method: "HEAD" }));
    expect(head.status).toBe(200);
    expect(head.headers.get("content-length")).toBe(String(Buffer.byteLength(SCRIPT)));
    expect(head.body).toBeNull();
    expectBrowserSecurityHeaders(head);
  });

  it("uses the SPA index for missing routes and directories, never directory listings", async () => {
    const { fetch } = await fixture();
    for (const path of ["/", "/projects/example/issues", "/assets/"]) {
      const response = await fetch(new Request(ORIGIN + path));
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toMatch(/^text\/html/);
      expectBrowserSecurityHeaders(response);
      expect(await response.text()).toBe(INDEX);
    }
    expect(
      (await fetch(new Request(`${ORIGIN}/projects/example`, { method: "POST" }))).status,
    ).toBe(404);
  });

  it("does not serve an external symlink but can serve one that resolves inside the build", async () => {
    const { fetch, dist, folder } = await fixture();
    const privateFile = join(folder, "private.txt");
    await writeFile(privateFile, "outside build fixture");
    await symlink(privateFile, join(dist, "external.txt"));
    await symlink(join(dist, "assets"), join(dist, "internal"));
    const denied = await fetch(new Request(`${ORIGIN}/external.txt`));
    expect(denied.status).toBe(404);
    expectBrowserSecurityHeaders(denied);
    expect(await denied.text()).toBe("");
    const internal = await fetch(new Request(`${ORIGIN}/internal/bundle.js`));
    expect(await internal.text()).toBe(SCRIPT);
  });

  it("preserves API precedence, authentication, and missing API routes", async () => {
    const { fetch, token, state } = await fixture();
    const health = await fetch(new Request(`${ORIGIN}/api/health`));
    expect(health.headers.get("content-type")).toContain("application/json");
    expectBrowserSecurityHeaders(health);
    expect(await health.json()).toEqual({ ok: true });

    const threads = `${ORIGIN}/api/projects/${state.projectId}/threads`;
    const unauthorized = await fetch(new Request(threads));
    expect(unauthorized.status).toBe(401);
    expectBrowserSecurityHeaders(unauthorized);
    const authorized = await fetch(
      new Request(threads, { headers: { Authorization: `Bearer ${token}` } }),
    );
    expect(authorized.status).toBe(200);
    expectBrowserSecurityHeaders(authorized);
    expect(await authorized.json()).toEqual({ threads: [] });
    for (const key of ["/api", "/api/oops", "/%61pi/oops"]) {
      const missing = await fetch(
        new Request(ORIGIN + key, { headers: { Authorization: `Bearer ${token}` } }),
      );
      expect(missing.status).toBe(404);
      expectBrowserSecurityHeaders(missing);
      expect(await missing.text()).not.toContain(INDEX);
    }
  });

  it("serves first-run UI and its authenticated missing-key status from one origin", async () => {
    const { fetch, token, state } = await fixture();
    const ui = await fetch(new Request(ORIGIN));
    expect(ui.status).toBe(200);
    expect(await ui.text()).toBe(INDEX);

    const statusUrl = `${ORIGIN}/api/setup/status`;
    expect((await fetch(new Request(statusUrl))).status).toBe(401);
    const headers = { Authorization: `Bearer ${token}` };
    const status = await fetch(new Request(statusUrl, { headers }));
    expect(status.status).toBe(200);
    expect(status.headers.get("content-type")).toMatch(/^application\/json/);
    expect(await status.json()).toMatchObject({
      steps: { owner: true, repository: true, providers: true },
      repositoryDeferred: true,
      providers: [{ envName: "MISSING_FIXTURE_KEY", present: false }],
    });

    const issues = await fetch(
      new Request(`${ORIGIN}/api/projects/${state.projectId}/issues`, { headers }),
    );
    expect(issues.status).toBe(200);
    expect(issues.headers.get("content-type")).toMatch(/^application\/json/);
  });

  it("passes through to the API unchanged when a web build is absent", async () => {
    const { api, fetch } = await fixture(false);
    expect(fetch).toBe(api.fetch);
    expect(await (await fetch(new Request(`${ORIGIN}/api/health`))).json()).toEqual({ ok: true });
    expect((await fetch(new Request(`${ORIGIN}/projects/example`))).status).toBe(404);
  });

  it.each(["/", "/projects/fixture"] as const)(
    "degrades health if the index vanishes at runtime (%s)",
    async (route) => {
      const { dist, state } = await fixture();
      let web: WebUiHealth = { status: "ready" };
      const api = createApi(state.engine, {
        tokens: [],
        serviceHealth: () => ({ runner: { status: "not_configured" }, web }),
      });
      try {
        const onStatus = vi.fn((health: WebUiHealth) => {
          web = health;
        });
        const fetch = await withWebUi(api.fetch, dist, { onStatus });
        expect((await fetch(new Request(`${ORIGIN}/assets/missing.js`))).status).toBe(200);
        expect(web).toEqual({ status: "ready" });
        await rm(join(dist, "index.html"));
        expect((await fetch(new Request(`${ORIGIN}${route}`))).status).toBe(404);
        expect(onStatus.mock.calls.map(([health]) => health)).toEqual([
          { status: "ready" },
          { status: "api_only", reason: "missing_build" },
        ]);
        expect(await (await fetch(new Request(`${ORIGIN}/api/health`))).json()).toMatchObject({
          web: { status: "api_only", reason: "missing_build" },
        });
      } finally {
        state.engine.close();
      }
    },
  );

  it.each([
    ["EACCES", "access_denied"],
    ["EIO", "io_error"],
  ])("falls back to API-only when opening the index throws %s", async (code, reason) => {
    const { dist, state } = await fixture();
    let web: WebUiHealth = { status: "ready" };
    const api = createApi(state.engine, {
      tokens: [],
      serviceHealth: () => ({ runner: { status: "not_configured" }, web }),
    });
    try {
      const status = vi.fn((health: WebUiHealth) => {
        web = health;
      });
      const files = {
        realpath,
        stat,
        open: vi.fn<typeof open>(async () => {
          throw Object.assign(new Error("sensitive filesystem path"), { code });
        }),
      };
      const fetch = await withWebUi(api.fetch, dist, { files, onStatus: status });
      expect(fetch).toBe(api.fetch);
      expect(status).toHaveBeenCalledWith({ status: "api_only", reason });
      const health = await fetch(new Request(`${ORIGIN}/api/health`));
      expect(health.status).toBe(200);
      expect(await health.json()).toEqual({
        ok: true,
        runner: { status: "not_configured" },
        web: { status: "api_only", reason },
      });
      expect((await fetch(new Request(`${ORIGIN}/`))).status).toBe(404);
    } finally {
      state.engine.close();
    }
  });

  it("rejects unsafe raw paths over HTTP before URL normalization can hide them", async () => {
    const { fetch } = await fixture();
    const listener = getRequestListener((req, { incoming }) => fetch(req, incoming.url), {
      overrideGlobalObjects: false,
    });
    const server = createServer(listener);
    try {
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", resolve);
      });
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("No static fixture port.");
      for (const path of [
        "/assets/../index.html",
        "/assets/%2E%2e/index.html",
        "/assets/%252e%252e/index.html",
        "/assets/..%2findex.html",
        "/assets/%5cindex.html",
      ]) {
        const response = await new Promise<number>((resolve, reject) => {
          const req = request({ hostname: "127.0.0.1", port: address.port, path }, (res) => {
            res.resume();
            res.on("end", () => resolve(res.statusCode ?? 0));
          });
          req.once("error", reject);
          req.end();
        });
        expect(response, path).toBe(400);
      }
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
