import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { createApi } from "../src/api/app.js";
import { setup } from "./helpers.js";

it("replays a keyed document POST without creating another document", async () => {
  const { engine, projectId, ownerId } = setup();
  try {
    const token = randomUUID();
    const key = randomUUID();
    const app = createApi(engine, { tokens: [{ token, personId: ownerId }] });
    const path = `/api/projects/${projectId}/documents`;
    const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
    const post = (title: string, idempotencyKey?: string) =>
      app.request(path, {
        method: "POST",
        headers: {
          ...headers,
          ...(idempotencyKey === undefined ? {} : { "Idempotency-Key": idempotencyKey }),
        },
        body: JSON.stringify({ title, body: "Document content." }),
      });
    const first = await post("Original", key);
    expect(first.status).toBe(201);
    const receipt = await first.json();
    const retry = await post("Original", key);
    expect(retry.status).toBe(201);
    expect(await retry.json()).toEqual(receipt);
    expect((await post("Changed", key)).status).toBe(409);
    const list = () => app.request(path, { headers });
    expect(await (await list()).json()).toEqual({
      documents: [receipt.document],
      nextCursor: null,
    });
    expect((await post("No key")).status).toBe(201);
    expect((await post("No key")).status).toBe(201);
    expect((await (await list()).json()).documents).toHaveLength(3);
  } finally {
    engine.close();
  }
});
