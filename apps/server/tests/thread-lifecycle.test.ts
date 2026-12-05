import { and, eq } from "drizzle-orm";
import { expect, it } from "vitest";
import { createApi } from "../src/api/app.js";
import { agentWake } from "../src/db/schema.js";
import { effectKey } from "../src/repositories/tools.js";
import { coordinatorCall, fails, ok, openThread, setup } from "./helpers.js";

const request = {
  question: "Use the draft?",
  options: [
    { label: "Use", consequence: "Use the draft." },
    { label: "Wait", consequence: "Do not use the draft." },
  ],
  recommended: 0,
} as const;
const principal = "fixture-owner-token";
const stranger = "fixture-stranger-token";

async function fixture() {
  const s = setup();
  const { engine } = s;
  const opened = await openThread(s);
  const { thread, chat } = opened;
  const other = engine.addPerson({ handle: "other", displayName: "Other person" });
  const otherProject = engine.createProject({
    key: "OTHER",
    name: "Other project",
    ownerId: other.id,
  });
  const app = createApi(engine, {
    tokens: [
      { token: principal, personId: s.ownerId },
      { token: stranger, personId: other.id },
    ],
  });
  const post = (route: string, body: unknown, token = principal) =>
    app.request(`/api/threads/${thread.id}/${route}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  const get = (route: string) =>
    app.request(route, { headers: { Authorization: `Bearer ${principal}` } });
  const lifecycle = (action: string, token = principal) => post("lifecycle", { action }, token);
  const toolCall = coordinatorCall(s, chat.id);
  return { ...s, ...opened, otherProject, app, get, post, lifecycle, toolCall };
}

it("shares blockers with the Coordinator and rejects cross-project access", async () => {
  const f = await fixture();
  try {
    const { engine, thread, projectId, toolCall } = f;
    const decision = engine.board.createDecision({
      id: engine.ids.next("dec"),
      threadId: thread.id,
      issueId: null,
      request: { ...request, options: [...request.options] },
      requestEventId: thread.openEventId,
    });
    const blockers = [{ kind: "decision", id: decision.id }];
    for (const action of ["complete", "hide"]) {
      const refused = await f.lifecycle(action);
      expect(refused.status).toBe(409);
      expect(await refused.json()).toMatchObject({ blockers });
      expect(await ok(f, toolCall, "thread_status", { threadId: thread.id, action })).toMatchObject(
        {
          accepted: false,
          blockers,
          status: "working",
        },
      );
    }
    expect((await f.lifecycle("complete", stranger)).status).toBe(403);
    expect(
      (
        await fails(f, { ...toolCall, projectId: f.otherProject.id }, "thread_status", {
          threadId: thread.id,
          action: "complete",
        })
      ).code,
    ).toBe("not_found");
    expect(engine.log.list({ projectId, types: ["thread.status_changed"] })).toHaveLength(0);
    expect(engine.log.list({ projectId, types: ["thread.lifecycle_rejected"] })).toHaveLength(4);
  } finally {
    f.engine.close();
  }
});

it.each(["pending", "active", "awaitingInput", "stale"] as const)(
  "will not complete with a %s Worker session",
  async (state) => {
    const f = await fixture();
    try {
      const { thread, engine } = f;
      const meta = { actor: f.call.agent, threadId: thread.id, trust: "relay" as const };
      const issue = engine.board.createIssue(
        {
          projectId: f.projectId,
          title: "Review",
          threadId: thread.id,
        },
        meta,
      );
      const session = engine.board.createSession(
        {
          issueId: issue.id,
          workerId: f.workerId,
          roleId: "worker",
          model: "test-model",
          effort: null,
          trigger: "fixture",
          directiveCommentId: null,
          writes: false,
          branch: null,
          state,
        },
        meta,
      );
      const response = await f.lifecycle("complete");
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({
        blockers: [{ kind: "worker_session", id: session.id }],
      });
    } finally {
      f.engine.close();
    }
  },
);

it("will not complete with queued wakes or an unfinished merge", async () => {
  const f = await fixture();
  try {
    const { thread, engine } = f;
    const wake = engine.log.append({
      projectId: f.projectId,
      threadId: thread.id,
      type: "thread.fixture",
      actor: f.call.agent,
      trust: "relay",
      payload: {},
    });
    engine.database.db
      .insert(agentWake)
      .values({
        agentId: thread.orchestratorId,
        triggerId: wake.id,
        state: "queued",
        attempts: 0,
        queuedAt: wake.ts,
      })
      .run();
    const merge = engine.board.createDecision({
      id: engine.ids.next("dec"),
      threadId: thread.id,
      issueId: null,
      request: {
        ...request,
        options: [{ ...request.options[0], executes: true }, request.options[1]],
        action: {
          type: "pr.merge",
          repo: "acme/app",
          pr: 1,
          headSha: "a".repeat(40),
          method: "squash",
        },
      },
      requestEventId: thread.openEventId,
    });
    engine.board.answerDecision(merge.id, 0, f.ownerId, "principal");
    const key = effectKey("decision", merge.id);
    engine.board.claimExternal(key, "fixture");
    const blocked = await f.lifecycle("complete");
    expect(blocked.status).toBe(409);
    expect(await blocked.json()).toMatchObject({
      blockers: [
        { kind: "merge", id: merge.id },
        { kind: "wake", id: wake.id },
      ],
    });
    engine.board.releaseExternal(key);
    engine.board.withdrawDecision(merge.id);
    engine.database.db
      .delete(agentWake)
      .where(and(eq(agentWake.triggerId, wake.id), eq(agentWake.agentId, thread.orchestratorId)))
      .run();
    expect((await f.lifecycle("complete")).status).toBe(200);
  } finally {
    f.engine.close();
  }
});

it("completes, hides and reopens without erasing history, and audits rejected work", async () => {
  const f = await fixture();
  try {
    const { thread, engine, toolCall, projectId } = f;
    const detail = `/api/threads/${thread.id}`;
    const all = `/api/projects/${projectId}/threads`;
    const initial = await (await f.get(detail)).json();
    expect((await f.lifecycle("hide")).status).toBe(409);
    expect(await (await f.lifecycle("complete")).json()).toMatchObject({ status: "done" });
    expect((await f.post("messages", { text: "Not accepted." })).status).toBe(409);
    expect(
      await ok(f, toolCall, "thread_status", { threadId: thread.id, action: "hide" }),
    ).toMatchObject({
      accepted: true,
      status: "hidden",
    });
    expect(await (await f.get(all)).json()).toEqual({ threads: [] });
    expect(await (await f.get(`${all}?status=hidden`)).json()).toMatchObject({
      threads: [{ id: thread.id, status: "hidden" }],
    });
    expect(
      (
        await fails(f, toolCall, "thread_note", {
          threadId: thread.id,
          text: "Not accepted either.",
        })
      ).code,
    ).toBe("conflict");
    expect(await (await f.lifecycle("reopen")).json()).toMatchObject({ status: "working" });
    expect(await (await f.get(detail)).json()).toMatchObject({ messages: initial.messages });
    expect((await f.post("messages", { text: "Accepted when reopened." })).status).toBe(201);
    await engine.idle();
    expect(
      engine.log
        .list({ projectId, types: ["thread.status_changed"] })
        .map(({ line }) => [line.actor.kind, line.payload.before, line.payload.after]),
    ).toEqual([
      ["human", "working", "done"],
      ["coordinator", "done", "hidden"],
      ["human", "hidden", "working"],
    ]);
    expect(
      engine.log
        .list({ projectId, types: ["thread.work_rejected"] })
        .map(({ line }) => line.payload.reason),
    ).toEqual(["thread_closed", "thread_closed"]);
  } finally {
    f.engine.close();
  }
});

it("does not journal or dispatch a new wake to a completed thread", async () => {
  const f = await fixture();
  try {
    const { engine, thread, projectId } = f;
    expect((await f.lifecycle("complete")).status).toBe(200);
    const trigger = engine.messages.post({
      projectId,
      threadId: thread.id,
      from: f.toolCall.agent,
      to: f.call.agent,
      kind: "thread.note",
      body: { text: "Residual delivery from the scheduler fixture." },
      trust: "relay",
    });
    await engine.idle();
    expect(
      engine.database.db.select().from(agentWake).where(eq(agentWake.triggerId, trigger.id)).all(),
    ).toEqual([]);
    expect(
      engine.log.list({ projectId, types: ["thread.work_rejected"] }).map(({ line }) => line),
    ).toMatchObject([
      { causedBy: trigger.id, payload: { operation: "wake", reason: "thread_closed" } },
    ]);
    expect(engine.board.getThread(thread.id)?.status).toBe("done");
  } finally {
    f.engine.close();
  }
});

it("keeps a decision answer queued even without a generic agent-wake row", async () => {
  const f = await fixture();
  const saved = f.engine.scheduler.enqueue;
  try {
    const { thread, engine } = f;
    const decision = engine.board.createDecision({
      id: engine.ids.next("dec"),
      threadId: thread.id,
      issueId: null,
      request: { ...request, options: [...request.options] },
      requestEventId: thread.openEventId,
    });
    engine.scheduler.enqueue = () => undefined;
    const answer = engine.answerDecision(decision.id, f.ownerId, 0);
    const response = await f.lifecycle("complete");
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ blockers: [{ kind: "wake", id: answer.id }] });
    engine.log.append({
      projectId: f.projectId,
      threadId: thread.id,
      actor: f.call.agent,
      trust: "relay",
      type: "decision.answer_processed",
      causedBy: answer.id,
      payload: { decisionId: decision.id },
    });
    expect((await f.lifecycle("complete")).status).toBe(200);
  } finally {
    f.engine.scheduler.enqueue = saved;
    f.engine.close();
  }
});

it("streams the committed lifecycle audit event to the owner's project", async () => {
  const f = await fixture();
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  try {
    const last = f.engine.log.list({ projectId: f.projectId }).at(-1);
    const controller = new AbortController();
    const stream = await f.app.request(
      `/api/projects/${f.projectId}/events?since=${last?.line.id}`,
      {
        headers: { Authorization: `Bearer ${principal}` },
        signal: controller.signal,
      },
    );
    expect(stream.status).toBe(200);
    reader = stream.body?.getReader();
    expect((await f.lifecycle("complete")).status).toBe(200);
    const decoder = new TextDecoder();
    let buffered = "";
    let found = false;
    while (!found) {
      const chunk = await reader?.read();
      if (chunk === undefined || chunk.done) break;
      buffered += decoder.decode(chunk.value, { stream: true });
      found =
        buffered.includes("event: thread.status_changed") && buffered.includes('"after":"done"');
    }
    expect(found).toBe(true);
    controller.abort();
  } finally {
    await reader?.cancel();
    f.engine.close();
  }
});
