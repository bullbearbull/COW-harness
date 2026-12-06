import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createApi } from "../src/api/app.js";
import { withWebUi } from "../src/web-static.js";
import { openThread, setup } from "./helpers.js";

let fixture: ReturnType<typeof setup>;
const authorization = { Authorization: "Bearer fixture-conversation-cache-owner-token" };

beforeEach(() => {
  fixture = setup();
});

afterEach(async () => {
  await fixture.engine.close();
});

function app() {
  return createApi(fixture.engine, {
    tokens: [
      { token: authorization.Authorization.slice("Bearer ".length), personId: fixture.ownerId },
    ],
  });
}

it("does not allow caching either legacy or cursor-based thread history", async () => {
  const { thread } = await openThread(fixture);
  const note = fixture.engine.postThreadMessage(thread.id, fixture.ownerId, "Fixture history.");
  const api = app();
  const pathname = `/api/threads/${thread.id}`;
  const legacy = await api.request(pathname, { headers: authorization });
  expect(legacy.status).toBe(200);
  expect(legacy.headers.get("cache-control")).toBe("no-store");
  expect(await legacy.json()).toMatchObject({
    thread: { id: thread.id },
    decisions: [],
    messages: expect.arrayContaining([expect.objectContaining({ id: note.id })]),
  });

  const older = await api.request(`${pathname}?cursor=${encodeURIComponent(note.id)}`, {
    headers: authorization,
  });
  expect(older.status).toBe(200);
  expect(older.headers.get("cache-control")).toBe("no-store");
  const page = await older.json();
  expect(Object.keys(page)).toEqual(["messages"]);
  expect(page.messages).not.toContainEqual(expect.objectContaining({ id: note.id }));
});

it("does not allow storage of project chat replay and preserves SSE transport headers", async () => {
  const { engine, ownerId, projectId } = fixture;
  const previous = engine.postChat(projectId, ownerId, "Earlier fixture message.");
  const chat = engine.postChat(projectId, ownerId, "Replay only this fixture message.");
  await engine.idle();
  const api = app();
  const response = await api.request(`/api/projects/${projectId}/events`, {
    headers: { ...authorization, "Last-Event-ID": previous.id },
  });
  const reader = response.body?.getReader();
  if (reader === undefined) throw new Error("Missing project event stream.");
  try {
    expect(response.status).toBe(200);
    expect(
      response.headers
        .get("cache-control")
        ?.split(",")
        .map((value) => value.trim()),
    ).toEqual(["no-cache", "no-store"]);
    expect(response.headers.get("content-type")).toBe("text/event-stream");
    expect(response.headers.get("connection")).toBe("keep-alive");
    expect(response.headers.get("transfer-encoding")).toBe("chunked");
    const first = await reader.read();
    const replay = new TextDecoder().decode(first.value);
    expect(replay).toContain("event: message.chat.message");
    expect(replay).toContain(`id: ${chat.id}\n`);
    expect(replay).toContain("Replay only this fixture message.");
    expect(replay).not.toContain("Earlier fixture message.");
  } finally {
    await reader.cancel();
  }
});

it("leaves anonymous health and static asset cache behavior unchanged", async () => {
  const folder = await mkdtemp(join(tmpdir(), "cow-read-cache-"));
  try {
    await mkdir(join(folder, "assets"));
    await writeFile(join(folder, "index.html"), "<!doctype html><title>Cache fixture</title>");
    await writeFile(join(folder, "assets", "fixture.js"), "export const fixture = true;");
    const fetchWeb = await withWebUi(app().fetch, folder);
    const asset = await fetchWeb(new Request("http://localhost/assets/fixture.js"));
    expect(asset.status).toBe(200);
    expect(asset.headers.get("cache-control")).toBe("no-cache");
    expect(await asset.text()).toBe("export const fixture = true;");
    const health = await fetchWeb(new Request("http://localhost/api/health"));
    expect(health.status).toBe(200);
    expect(health.headers.get("cache-control")).toBeNull();
    expect(await health.json()).toEqual({ ok: true });
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});
