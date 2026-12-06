import { expect, it } from "vitest";
import { createApi } from "../src/api/app.js";
import { openThread, setup } from "./helpers.js";

it("serves authenticated thread summaries with no-store and keeps detail unchanged", async () => {
  const fixture = setup();
  try {
    const { thread } = await openThread(fixture);
    const token = "fixture-thread-list-cache-token";
    const api = createApi(fixture.engine, { tokens: [{ token, personId: fixture.ownerId }] });
    const headers = { Authorization: `Bearer ${token}` };
    const list = await api.request(`/api/projects/${fixture.projectId}/threads`, { headers });
    expect(list.status).toBe(200);
    expect(list.headers.get("Cache-Control")).toBe("no-store");
    const detail = await api.request(`/api/threads/${thread.id}`, { headers });
    expect(detail.status).toBe(200);
    expect(detail.headers.get("Cache-Control")).toBe("no-store");
    const body = await detail.json();
    expect(Object.keys(body)).toEqual(["thread", "decisions", "messages"]);
    expect(await list.json()).toEqual({ threads: [body.thread] });
  } finally {
    await fixture.engine.close();
  }
});
