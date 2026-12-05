import { type MessageEnvelope, MessageKind } from "@cow-harness/protocol";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createApi } from "../src/api/app.js";
import { openThread, setup } from "./helpers.js";

const OWNER = "example-owner-thread-token";
const OUTSIDER = "example-outsider-thread-token";

let s: ReturnType<typeof setup>;

beforeEach(() => {
  s = setup();
});
afterEach(async () => {
  await s.engine.close();
});

function client(otherId?: string) {
  const app = createApi(s.engine, {
    tokens: [
      { token: OWNER, personId: s.ownerId },
      ...(otherId === undefined ? [] : [{ token: OUTSIDER, personId: otherId }]),
    ],
  });
  return (threadId: string, query = "", token = OWNER) =>
    app.request(`/api/threads/${encodeURIComponent(threadId)}${query}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
}

function historyPath(id: string) {
  return `?cursor=${encodeURIComponent(id)}`;
}

function ids(messages: readonly MessageEnvelope[]) {
  return messages.map(({ id }) => id);
}

it("keeps the exact latest-100 JSON and advertises older records only on overflow", async () => {
  const { thread, call } = await openThread(s);
  const get = client();
  const initial = await get(thread.id);
  expect(initial.status).toBe(200);
  const detail = await initial.json();
  expect(Object.keys(detail)).toEqual(["thread", "decisions", "messages"]);
  expect(initial.headers.get("X-Cow-Thread-Older-Cursor")).toBeNull();
  const { messages } = detail as { messages: MessageEnvelope[] };
  const generated = s.engine.log.transaction(() =>
    Array.from({ length: 100 - messages.length }, (_, i) =>
      s.engine.messages.post({
        projectId: s.projectId,
        threadId: thread.id,
        from: call.agent,
        to: { kind: "human", id: s.ownerId },
        kind: "thread.note",
        body: { text: `Fixture note ${i}` },
        trust: "relay",
      }),
    ),
  );
  const exact = await get(thread.id);
  expect(exact.headers.get("X-Cow-Thread-Older-Cursor")).toBeNull();
  expect(await exact.json()).toEqual({ ...detail, messages: [...messages, ...generated] });

  const newer = s.engine.postThreadMessage(thread.id, s.ownerId, "Newest note");
  const overflow = await get(thread.id);
  const expected = [...messages, ...generated, newer].slice(-100);
  expect(await overflow.json()).toEqual({ ...detail, messages: expected });
  expect(overflow.headers.get("X-Cow-Thread-Older-Cursor")).toBe(expected[0]?.id);
});

it("reads bounded sequence-keyset pages chronologically without gaps or duplicates across new posts", async () => {
  const { thread, call } = await openThread(s);
  s.engine.log.transaction(() => {
    for (let i = 0; i < 212; i += 1) {
      s.engine.messages.post({
        projectId: s.projectId,
        threadId: thread.id,
        from: call.agent,
        to: { kind: "human", id: s.ownerId },
        kind: "thread.note",
        body: { text: `Fixture note ${i}` },
        trust: "relay",
      });
    }
  });
  const get = client();
  const before = s.engine.log
    .list({
      threadId: thread.id,
      types: MessageKind.options.map((kind) => `message.${kind}`),
    })
    .map(({ line }) => line.id);
  const latest = await get(thread.id);
  const cursor = latest.headers.get("X-Cow-Thread-Older-Cursor");
  if (cursor === null) throw new Error("Expected a history cursor.");
  const latestBody = (await latest.json()) as { messages: MessageEnvelope[] };
  expect(ids(latestBody.messages)).toEqual(before.slice(-100));
  const newest = s.engine.postThreadMessage(thread.id, s.ownerId, "New after first page");

  const previous = await get(thread.id, historyPath(cursor));
  expect(previous.status).toBe(200);
  const previousBody = (await previous.json()) as {
    messages: MessageEnvelope[];
    nextCursor: string;
  };
  expect(previousBody.messages).toHaveLength(100);
  expect(previousBody.nextCursor).toBe(previousBody.messages[0]?.id);
  s.engine.postThreadMessage(thread.id, s.ownerId, "New after second page");

  const oldest = await get(thread.id, historyPath(previousBody.nextCursor));
  expect(oldest.status).toBe(200);
  const oldestBody = (await oldest.json()) as { messages: MessageEnvelope[] };
  expect(oldestBody).not.toHaveProperty("nextCursor");
  const collected = [
    ...ids(oldestBody.messages),
    ...ids(previousBody.messages),
    ...ids(latestBody.messages),
  ];
  expect(collected).toEqual(before);
  expect(new Set(collected).size).toBe(collected.length);
  expect(collected).not.toContain(newest.id);
  expect(await (await get(thread.id, historyPath(before[0] ?? ""))).json()).toEqual({
    messages: [],
  });
});

it("checks ownership before the cursor, masks inaccessible threads, and rejects invalid scoped cursors", async () => {
  const { thread, chat, call } = await openThread(s);
  const marker = s.engine.log.append({
    projectId: s.projectId,
    threadId: thread.id,
    type: "thread.fixture_marker",
    actor: call.agent,
    trust: "relay",
    payload: {},
  });
  const outsider = s.engine.addPerson({ handle: "outside", displayName: "Outside" });
  const project = s.engine.createProject({ key: "OTHER", name: "Other", ownerId: outsider.id });
  const foreign = await openThread({ ...s, projectId: project.id, ownerId: outsider.id });
  const get = client(outsider.id);
  const query = historyPath("does-not-exist");
  const inaccessible = await Promise.all([
    get(thread.id, query, OUTSIDER),
    get(foreign.thread.id, query),
    get("missing", query),
  ]);
  expect(inaccessible.map(({ status }) => status)).toEqual([404, 404, 404]);
  const unseen = await Promise.all(inaccessible.map((response) => response.text()));
  expect(new Set(unseen).size).toBe(1);

  for (const invalid of [
    query,
    "?cursor=",
    "?cursor=a&cursor=b",
    historyPath(chat.id),
    historyPath(marker.id),
    historyPath(foreign.thread.openEventId),
  ]) {
    const report = await get(thread.id, invalid);
    expect(report.status).toBe(400);
    expect(await report.json()).toEqual({
      error: {
        code: "invalid_input",
        message: "The cursor is not a message of this thread.",
        retryable: false,
      },
    });
  }
  // Existing no-cursor clients retain the legacy authorization response.
  const denied = await get(thread.id, "", OUTSIDER);
  expect(denied.status).toBe(403);
  expect(await denied.json()).not.toHaveProperty("messages");
});
