import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { createApi } from "../src/api/app.js";
import { ok, openThread, setup, testRole } from "./helpers.js";

it("returns the masked opening tool reason for immediate and later-started calls, not mentions", async () => {
  const f = setup();
  const { engine, ownerId, projectId } = f;
  const { board, log } = engine;
  try {
    engine.addWorker(
      testRole("search", {
        limits: { maxRunMinutes: 30, maxSteps: 20, maxConcurrent: 1 },
      }),
    );
    const token = randomUUID();
    const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
    const app = createApi(engine, { tokens: [{ token, personId: ownerId }] });
    const seeded = await openThread(f);
    const direct = await openThread(f, "Inspect a related fixture.");
    const meta = { actor: { id: ownerId, kind: "human" as const }, trust: "principal" as const };
    const immediateIssue = board.createIssue(
      { projectId, title: "Immediate", threadId: seeded.thread.id },
      { ...meta, threadId: seeded.thread.id },
    );
    const queuedIssue = board.createIssue(
      { projectId, title: "Queued", threadId: direct.thread.id },
      { ...meta, threadId: direct.thread.id },
    );
    const credential = ["ghp", "_", "fakeOnly9".repeat(5)].join("");
    const base = { role: "search", directive: "Inspect the fixture." };
    const immediate = await ok(f, seeded.call, "worker_call", {
      ...base,
      issueId: immediateIssue.id,
      reason: `Read-only assignment. Authorization: Bearer ${credential}`,
    });
    expect(immediate).toMatchObject({ kind: "open", queued: false });
    const pending = await ok(f, direct.call, "worker_call", {
      ...base,
      issueId: queuedIssue.id,
      reason: "Compare the related fixture after capacity frees.",
    });
    expect(pending).toMatchObject({ kind: "open", queued: true, wait: "limit" });
    const read = async (issueId: string) => {
      const response = await app.request(`/api/issues/${issueId}/sessions`, { headers });
      expect(response.status).toBe(200);
      return response.json();
    };
    for (const [issue, receipt] of [
      [immediateIssue, immediate],
      [queuedIssue, pending],
    ] as const) {
      const [created] = log.list({
        types: ["session.created"],
        sessionId: String(receipt.sessionId),
      });
      expect(created?.line.payload.issueId).toBe(issue.id);
      const call = log.get(String(created?.line.causedBy));
      expect(call?.line).toMatchObject({ type: "tool.call", payload: { tool: "worker_call" } });
    }
    const immediateResult = await read(immediateIssue.id);
    expect(immediateResult.sessions).toMatchObject([
      { id: immediate.sessionId, selectionReason: expect.stringContaining("<SECRET>") },
    ]);
    expect(immediateResult.sessions[0].selectionReason).toContain("Read-only assignment.");
    expect(JSON.stringify(immediateResult)).not.toContain(credential);

    const queuedResult = await read(queuedIssue.id);
    expect(queuedResult.sessions).toMatchObject([
      {
        id: pending.sessionId,
        selectionReason: "Compare the related fixture after capacity frees.",
      },
    ]);
    expect(f.workers.started.map(({ sessionId }) => sessionId)).toEqual([immediate.sessionId]);
    board.setSessionState(String(immediate.sessionId), "complete", {
      ...meta,
      projectId,
      threadId: seeded.thread.id,
    });
    await engine.idle();
    expect(f.workers.started.map(({ sessionId }) => sessionId)).toEqual([
      immediate.sessionId,
      pending.sessionId,
    ]);
    expect((await read(queuedIssue.id)).sessions).toMatchObject([
      {
        id: pending.sessionId,
        selectionReason: "Compare the related fixture after capacity frees.",
      },
    ]);

    const mention = await app.request(`/api/projects/${projectId}/issues`, {
      method: "POST",
      headers,
      body: JSON.stringify({ title: "Mentioned", description: "@worker Read the fixture." }),
    });
    expect(mention.status).toBe(201);
    const { issue } = await mention.json();
    const mentioned = await read(issue.id);
    expect(mentioned.sessions).toHaveLength(1);
    expect(mentioned.sessions[0]).not.toHaveProperty("selectionReason");
  } finally {
    engine.close();
  }
});
