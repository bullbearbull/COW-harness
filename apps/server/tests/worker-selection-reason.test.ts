import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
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

it("uses the same number of selection-reason reads on large and small pages", async () => {
  const f = setup();
  const { engine, ownerId, projectId } = f;
  const { board, log } = engine;
  try {
    const seeded = await openThread(f);
    const threadId = seeded.thread.id;
    const worker = engine.addWorker(testRole("search"));
    const actor = { kind: "orchestrator" as const, id: seeded.thread.orchestratorId };
    const issue = board.createIssue(
      { projectId, threadId, title: "One page of fixture sessions" },
      { actor: { kind: "human", id: ownerId }, trust: "principal", threadId },
    );
    const rows = Array.from({ length: 12 }, (_, idx) => {
      const call = log.append({
        projectId,
        threadId,
        actor,
        trust: "relay",
        type: "tool.call",
        payload: {
          callId: `fixture-call-${idx}`,
          tool: "worker_call",
          input: { issueId: issue.id, reason: `Fixture ${idx}` },
        },
      });
      const { id } = board.createSession(
        {
          issueId: issue.id,
          workerId: worker.id,
          roleId: "search",
          model: "fixture-model",
          effort: null,
          trigger: "worker_call",
          directiveCommentId: null,
          writes: false,
          branch: null,
          state: "complete",
        },
        { actor, trust: "relay", threadId, causedBy: call.id },
      );
      return { id, cause: call.id, reason: `Fixture ${idx}` };
    });

    const invalid = rows.at(-1);
    if (!invalid) throw new Error("Missing fixture session.");
    // The latest creation is invalid even though an older event has a valid reason.
    log.append({
      projectId,
      threadId,
      actor,
      trust: "principal",
      type: "session.created",
      causedBy: invalid.cause,
      payload: { issueId: issue.id, sessionId: invalid.id },
    });

    const token = randomUUID();
    const api = createApi(engine, { tokens: [{ token, personId: ownerId }] });
    const prepare = vi.spyOn(engine.database.sqlite, "prepare");
    try {
      const read = async (limit: number, cursor?: string) => {
        prepare.mockClear();
        const params = new URLSearchParams({ limit: String(limit) });
        if (cursor) params.set("cursor", cursor);
        const response = await api.request(`/api/issues/${issue.id}/sessions?${params}`, {
          headers: { Authorization: `Bearer ${token}` },
        });
        expect(response.status).toBe(200);
        const data: {
          sessions: { id: string; selectionReason?: string }[];
          nextCursor: string | null;
        } = await response.json();
        return {
          ...data,
          eventReads: prepare.mock.calls.filter(([sql]) => /from "event"/i.test(sql)).length,
        };
      };
      // Include a valid cause in both pages so each exercises both reads.
      const small = await read(2);
      const large = await read(12);
      expect(small.sessions).toHaveLength(2);
      expect(large.sessions).toHaveLength(12);
      expect(small.eventReads).toBe(3); // Existing notice query and two selection-reason queries.
      expect(large.eventReads).toBe(small.eventReads);
      expect(small.nextCursor).not.toBeNull();
      const next = await read(12, small.nextCursor ?? undefined);
      expect([...small.sessions, ...next.sessions]).toEqual(large.sessions);
      for (const row of rows) {
        const match = large.sessions.find(({ id }) => id === row.id);
        if (row.id === invalid.id) expect(match).not.toHaveProperty("selectionReason");
        else expect(match?.selectionReason).toBe(row.reason);
      }
    } finally {
      prepare.mockRestore();
    }
  } finally {
    engine.close();
  }
});
