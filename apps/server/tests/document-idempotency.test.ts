import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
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
    const stored = engine.board.findIdempotent(ownerId, `api.document.create:${projectId}`, key);
    expect(stored?.result).not.toHaveProperty("boardPostId");
    expect(stored?.result).toEqual(receipt);
    const dispatchReads = vi.spyOn(engine.board, "listBoardDispatches").mockImplementation(() => {
      throw new Error("Document replay and unkeyed creation must not read dispatches.");
    });
    const retry = await post("Original", key);
    expect(retry.status).toBe(201);
    expect(await retry.json()).toEqual(receipt);
    expect((await post("Changed", key)).status).toBe(409);
    const list = () => app.request(path, { headers });
    expect(await (await list()).json()).toEqual({
      documents: [receipt.document],
      nextCursor: null,
    });
    const unkeyed = await post("No key");
    expect(unkeyed.status).toBe(201);
    const unkeyedReceipt = await unkeyed.json();
    expect(unkeyedReceipt).toEqual({
      document: expect.objectContaining({
        id: expect.any(String),
        title: "No key",
        body: "Document content.",
      }),
    });
    expect((await post("No key")).status).toBe(201);
    expect((await (await list()).json()).documents).toHaveLength(3);
    expect(dispatchReads).not.toHaveBeenCalled();
    dispatchReads.mockRestore();
  } finally {
    engine.close();
  }
});
