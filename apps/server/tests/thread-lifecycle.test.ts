import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { and, eq } from "drizzle-orm";
import { expect, it, vi } from "vitest";
import { WakeStore } from "../src/agents/wakes.js";
import { createApi } from "../src/api/app.js";
import { agentWake } from "../src/db/schema.js";
import { Engine, type EngineOptions } from "../src/engine.js";
import { effectKey } from "../src/repositories/tools.js";
import { canonicalJson } from "../src/tools/runner.js";
import { coordinatorCall, fails, ok, openThread, scriptedModel, setup } from "./helpers.js";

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

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function fixture(options?: Partial<EngineOptions>) {
  const s = setup(options);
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

it.each(["done", "hidden"] as const)(
  "retains the keyed message rejection audit after a thread is %s",
  async (status) => {
    const f = await fixture();
    try {
      const { app, engine, ownerId, projectId, thread } = f;
      const send = (key: string) =>
        app.request(`/api/threads/${thread.id}/messages`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${principal}`,
            "Content-Type": "application/json",
            "Idempotency-Key": key,
          },
          body: JSON.stringify({ text: "A fixture thread message." }),
        });

      const original = await send("original-message");
      expect(original.status).toBe(201);
      const receipt = await original.json();
      await engine.idle();
      expect((await f.lifecycle("complete")).status).toBe(200);
      if (status === "hidden") expect((await f.lifecycle("hide")).status).toBe(200);

      const replay = await send("original-message");
      expect(replay.status).toBe(201);
      expect(await replay.json()).toEqual(receipt);
      expect((await send("new-closed-message")).status).toBe(409);
      expect(
        engine.log.list({ projectId, types: ["thread.work_rejected"] }).map(({ line }) => ({
          actor: line.actor,
          thread: line.thread,
          payload: line.payload,
        })),
      ).toEqual([
        {
          actor: { kind: "human", id: ownerId },
          thread: thread.id,
          payload: { operation: "message", status, reason: "thread_closed" },
        },
      ]);
    } finally {
      f.engine.close();
    }
  },
);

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

it.each([false, true])(
  "settles a failed live principal answer once, with unresolved merge claim: %s",
  async (unresolved) => {
    const f = await fixture();
    try {
      const { engine, thread, call } = f;
      const card = engine.board.createDecision({
        id: engine.ids.next("dec"),
        threadId: thread.id,
        issueId: null,
        request: unresolved
          ? {
              ...request,
              options: [{ ...request.options[0], executes: true }, request.options[1]],
              action: {
                type: "pr.merge",
                repo: "acme/app",
                pr: 1,
                headSha: "a".repeat(40),
                method: "squash",
              },
            }
          : { ...request, options: [...request.options] },
        requestEventId: thread.openEventId,
      });
      const key = effectKey("decision", card.id);
      const run = vi.spyOn(engine.connector, "run").mockImplementationOnce(async () => {
        if (unresolved) engine.board.claimExternal(key, "fixture");
        throw new Error("Fixture model failed");
      });
      const answer = engine.answerDecision(card.id, f.ownerId, 0);
      await engine.idle();
      const marks = engine.log.list({
        threadId: thread.id,
        types: ["decision.answer_started", "decision.answer_processed"],
      });
      expect(marks.map(({ line }) => [line.type, line.causedBy, line.payload.reason])).toEqual([
        ["decision.answer_started", answer.id, undefined],
        ["decision.answer_processed", answer.id, "failed"],
      ]);
      // Even a duplicate delivery of this exact answer cannot run the model again.
      engine.scheduler.enqueue(call.agent.id, answer.id, false);
      await engine.idle();
      expect(run).toHaveBeenCalledTimes(1);
      const result = await f.lifecycle("complete");
      if (unresolved) {
        expect(engine.board.getExternal(key)?.result).toBeNull();
        expect(result.status).toBe(409);
        expect(await result.json()).toMatchObject({ blockers: [{ kind: "merge", id: card.id }] });
      } else {
        expect(result.status).toBe(200);
      }
    } finally {
      await f.engine.close();
    }
  },
);

it("blocks completion until the principal-answer model move settles after a successful effect", async () => {
  const f = await fixture();
  const finish = deferred();
  try {
    const { engine, thread, call } = f;
    const card = engine.board.createDecision({
      id: engine.ids.next("dec"),
      threadId: thread.id,
      issueId: null,
      request: { ...request, options: [...request.options] },
      requestEventId: thread.openEventId,
    });
    const entered = deferred();
    const next = engine.connector.run.bind(engine.connector);
    vi.spyOn(engine.connector, "run").mockImplementationOnce(async (input) => {
      engine.board.recordExecution(
        card.id,
        { ok: true, detail: { fixture: true } },
        { actor: call.agent, trust: "relay", projectId: f.projectId, threadId: thread.id },
      );
      entered.resolve();
      await finish.promise;
      return next(input);
    });
    const answer = engine.answerDecision(card.id, f.ownerId, 0);
    await entered.promise;
    expect(engine.board.getDecision(card.id)?.executedAt).not.toBeNull();
    const result = await f.lifecycle("complete");
    expect(result.status).toBe(409);
    expect(await result.json()).toMatchObject({ blockers: [{ kind: "wake", id: answer.id }] });
    finish.resolve();
    await engine.idle();
    expect((await f.lifecycle("complete")).status).toBe(200);
  } finally {
    finish.resolve();
    await f.engine.close();
  }
});

it("commits the rejection audit for each transactional Orchestrator tool", async () => {
  const f = await fixture();
  try {
    const { engine, thread, call } = f;
    expect((await f.lifecycle("complete")).status).toBe(200);
    for (const [tool, input] of [
      ["checklist_update", { title: "New list", steps: [{ text: "Review", state: "todo" }] }],
      ["report", { outcome: "result", summary: "Completed work.", outputs: [] }],
      ["decision_request", request],
      ["decision_close", { decisionId: engine.ids.next("dec"), reason: "No longer needed." }],
    ] as const) {
      expect((await fails(f, call, tool, input)).code).toBe("conflict");
    }
    const audit = engine.log.list({ threadId: thread.id, types: ["thread.work_rejected"] });
    expect(audit).toHaveLength(4);
    expect(audit.map(({ line }) => line.payload)).toEqual(
      ["wake", "wake", "decision_request", "wake"].map((operation) => ({
        operation,
        status: "done",
        reason: "thread_closed",
      })),
    );
  } finally {
    await f.engine.close();
  }
});

it("retains a pre-upgrade queued wake on a closed thread across restart until explicit reopening", async () => {
  const directory = mkdtempSync(join(tmpdir(), "thread-life-"));
  const databasePath = join(directory, "engine.sqlite");
  const quiet = scriptedModel([]);
  const options = {
    databasePath,
    models: { fixture: { model: quiet.model } },
    defaults: { coordinator: "fixture", orchestrator: "fixture" },
  };
  const f = await fixture(options);
  let reopened: Engine | undefined;
  try {
    const { engine, thread } = f;
    const watcher = vi.spyOn(engine.scheduler, "enqueue").mockImplementationOnce(() => undefined);
    const trigger = engine.messages.post({
      projectId: f.projectId,
      threadId: thread.id,
      from: f.toolCall.agent,
      to: f.call.agent,
      kind: "thread.note",
      body: { text: "Accepted before the upgrade." },
      trust: "relay",
    });
    watcher.mockRestore();
    // Emulate the old application where completion did not inspect queued wakes.
    engine.board.setThreadStatus(thread.id, "done");
    const store = new WakeStore(engine.database.db, f.clock);
    expect(store.start(thread.orchestratorId, trigger.id)).toBeUndefined();
    expect(store.forTrigger(trigger.id)).toMatchObject([{ state: "queued", attempts: 0 }]);
    await engine.close();
    const legacy = new Database(databasePath);
    try {
      legacy.exec(`
        ALTER TABLE thread DROP COLUMN hidden;
        DROP INDEX event_model_usage_history;
        DROP INDEX event_model_error_history;
        DROP INDEX agent_activity_latest_elicitation;
        PRAGMA user_version = 18;
      `);
    } finally {
      legacy.close();
    }

    const next = new Engine({ ...options, repo: f.repo, clock: f.clock });
    reopened = next;
    await next.idle();
    const read = () =>
      next.database.db.select().from(agentWake).where(eq(agentWake.triggerId, trigger.id)).get();
    expect(read()).toMatchObject({ state: "queued", attempts: 0 });
    expect(next.log.list({ threadId: thread.id, types: ["thread.work_rejected"] })).toHaveLength(0);
    const app = createApi(next, { tokens: [{ token: principal, personId: f.ownerId }] });
    const result = await app.request(`/api/threads/${thread.id}/lifecycle`, {
      method: "POST",
      headers: { Authorization: `Bearer ${principal}`, "Content-Type": "application/json" },
      body: JSON.stringify({ action: "reopen" }),
    });
    expect(result.status).toBe(200);
    await next.idle();
    expect(read()).toMatchObject({ state: "done", attempts: 1 });
    expect(
      next.log
        .list({ threadId: thread.id, types: ["agent.wake_completed"] })
        .filter(({ line }) => line.causedBy === trigger.id),
    ).toHaveLength(1);
  } finally {
    await f.engine.close();
    await reopened?.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

it.each([false, true])(
  "retries only terminal persistence, with commit-before-error: %s",
  async (commitFirst) => {
    const f = await fixture();
    try {
      const { engine, thread } = f;
      const card = engine.board.createDecision({
        id: engine.ids.next("dec"),
        threadId: thread.id,
        issueId: null,
        request: { ...request, options: [...request.options] },
        requestEventId: thread.openEventId,
      });
      const model = vi.spyOn(engine.connector, "run");
      const realAppend = engine.log.append.bind(engine.log);
      let terminalAttempts = 0;
      vi.spyOn(engine.log, "append").mockImplementation((input) => {
        if (input.type !== "decision.answer_processed") return realAppend(input);
        // A direct transaction calls the original append once, rather than
        // counting its internal recursive write as another attempt.
        const persist = () => engine.log.transaction(() => realAppend(input));
        if (++terminalAttempts !== 1) return persist();
        if (commitFirst) persist();
        throw new Error("Fixture transient terminal write failure");
      });
      const answer = engine.answerDecision(card.id, f.ownerId, 0);
      await engine.idle();
      expect(model).toHaveBeenCalledTimes(1);
      expect(terminalAttempts).toBe(commitFirst ? 1 : 2);
      expect(
        engine.log
          .list({ types: ["decision.answer_started", "decision.answer_processed"] })
          .map(({ line }) => [line.type, line.causedBy]),
      ).toEqual([
        ["decision.answer_started", answer.id],
        ["decision.answer_processed", answer.id],
      ]);
      expect((await f.lifecycle("complete")).status).toBe(200);
    } finally {
      await f.engine.close();
      vi.restoreAllMocks();
    }
  },
);

it("retains the start fence for boot recovery if terminal persistence remains unavailable", async () => {
  const f = await fixture();
  try {
    const { engine, thread } = f;
    const card = engine.board.createDecision({
      id: engine.ids.next("dec"),
      threadId: thread.id,
      issueId: null,
      request: { ...request, options: [...request.options] },
      requestEventId: thread.openEventId,
    });
    const model = vi.spyOn(engine.connector, "run");
    const realAppend = engine.log.append.bind(engine.log);
    let terminalAttempts = 0;
    vi.spyOn(engine.log, "append").mockImplementation((input) => {
      if (input.type === "decision.answer_processed") {
        terminalAttempts++;
        throw new Error("Fixture unavailable terminal storage");
      }
      return realAppend(input);
    });
    const answer = engine.answerDecision(card.id, f.ownerId, 0);
    await engine.idle();
    expect(terminalAttempts).toBe(3);
    expect(model).toHaveBeenCalledTimes(1);
    expect(
      engine.log.hasDecisionAnswerMarker(f.projectId, thread.id, answer.id, [
        "decision.answer_started",
      ]),
    ).toBe(true);
    expect(
      engine.log.hasDecisionAnswerMarker(f.projectId, thread.id, answer.id, [
        "decision.answer_processed",
      ]),
    ).toBe(false);
    engine.scheduler.enqueue(thread.orchestratorId, answer.id, false);
    await engine.idle();
    expect(model).toHaveBeenCalledTimes(1);
  } finally {
    await f.engine.close();
    vi.restoreAllMocks();
  }
});

function deferThreadWake(f: Awaited<ReturnType<typeof fixture>>, state: "queued" | "running") {
  const { engine, thread } = f;
  const queue = vi.spyOn(engine.scheduler, "enqueue").mockImplementation(() => {});
  const trigger = engine.postThreadMessage(thread.id, f.ownerId, "Fixture queued message.");
  queue.mockRestore();
  if (state === "running") {
    engine.database.db
      .update(agentWake)
      .set({
        state: "running",
        attempts: 1,
        startedAt: trigger.ts,
      })
      .where(eq(agentWake.triggerId, trigger.id))
      .run();
  }
  return () =>
    engine.database.db.select().from(agentWake).where(eq(agentWake.triggerId, trigger.id)).get();
}

function busyLookup(): never {
  throw new Error("Fixture lookup wrapper", {
    cause: Object.assign(new Error("Fixture SQLite write lock"), { code: "SQLITE_BUSY" }),
  });
}

it("automatically rechecks a reopened or blocked thread without executing claimed wakes", async () => {
  const f = await fixture();
  try {
    const { engine, thread } = f;
    const queued = deferThreadWake(f, "queued");
    const running = deferThreadWake(f, "running");
    engine.board.setThreadStatus(thread.id, "done");
    const lookup = vi
      .spyOn(WakeStore.prototype, "queuedForThread")
      .mockImplementationOnce(busyLookup);
    expect(await (await f.lifecycle("reopen")).json()).toMatchObject({
      changed: true,
      status: "working",
    });
    expect(queued()).toMatchObject({ state: "queued", attempts: 0 });
    engine.board.setThreadStatus(thread.id, "blocked");
    await engine.idle();
    expect(lookup).toHaveBeenCalledTimes(2);
    expect(engine.board.getThread(thread.id)?.status).toBe("blocked");
    expect(queued()).toMatchObject({ state: "done", attempts: 1 });
    expect(running()).toMatchObject({ state: "running", attempts: 1 });
    expect(await (await f.lifecycle("reopen")).json()).toMatchObject({
      changed: false,
      status: "blocked",
    });
    await engine.idle();
    expect(queued()).toMatchObject({ state: "done", attempts: 1 });
    expect(running()).toMatchObject({ state: "running", attempts: 1 });
    expect(lookup).toHaveBeenCalledTimes(3);
  } finally {
    await f.engine.close();
    vi.restoreAllMocks();
  }
});

it("stops after four lookup retries and permits a later reopen request", async () => {
  const f = await fixture();
  try {
    const queued = deferThreadWake(f, "queued");
    f.engine.board.setThreadStatus(f.thread.id, "done");
    const lookup = vi.spyOn(WakeStore.prototype, "queuedForThread").mockImplementation(busyLookup);
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect((await f.lifecycle("reopen")).status).toBe(200);
    await f.engine.idle();
    expect(lookup).toHaveBeenCalledTimes(5);
    expect(queued()).toMatchObject({ state: "queued", attempts: 0 });
    lookup.mockRestore();
    f.engine.board.setThreadStatus(f.thread.id, "blocked");
    expect(await (await f.lifecycle("reopen")).json()).toMatchObject({
      changed: false,
      status: "blocked",
    });
    await f.engine.idle();
    expect(queued()).toMatchObject({ state: "done", attempts: 1 });
    expect(f.engine.board.getThread(f.thread.id)?.status).toBe("blocked");
  } finally {
    await f.engine.close();
    vi.restoreAllMocks();
  }
});

it("drops a lookup retry if the thread has become closed", async () => {
  const f = await fixture();
  try {
    const queued = deferThreadWake(f, "queued");
    f.engine.board.setThreadStatus(f.thread.id, "done");
    const lookup = vi
      .spyOn(WakeStore.prototype, "queuedForThread")
      .mockImplementationOnce(busyLookup);
    expect((await f.lifecycle("reopen")).status).toBe(200);
    f.engine.board.setThreadStatus(f.thread.id, "hidden");
    await f.engine.idle();
    expect(lookup).toHaveBeenCalledTimes(1);
    expect(queued()).toMatchObject({ state: "queued", attempts: 0 });
  } finally {
    await f.engine.close();
    vi.restoreAllMocks();
  }
});

it("blocks on replacement-review notice only until the pending merge card is withdrawn", async () => {
  const f = await fixture();
  try {
    const { engine, thread, call } = f;
    const makeCard = (pr: number, reason: string) => {
      const card = engine.board.createDecision({
        id: engine.ids.next("dec"),
        threadId: thread.id,
        issueId: null,
        request: {
          ...request,
          options: [{ ...request.options[0], executes: true }, request.options[1]],
          action: {
            type: "pr.merge",
            repo: "acme/app",
            pr,
            headSha: "a".repeat(40),
            method: "squash",
          },
        },
        requestEventId: thread.openEventId,
      });
      engine.board.answerDecision(card.id, 0, f.ownerId, "principal");
      engine.board.recordExecution(
        card.id,
        { ok: false, outcome: "no_effect", detail: { reason } },
        { projectId: f.projectId, threadId: thread.id, actor: call.agent, trust: "relay" },
      );
      return card;
    };
    const pending = makeCard(1, "replacement_review_pending");
    makeCard(2, "confirmed_no_effect");
    const blocked = await f.lifecycle("complete");
    expect(blocked.status).toBe(409);
    expect(await blocked.json()).toMatchObject({ blockers: [{ kind: "merge", id: pending.id }] });
    engine.log.transaction(() => {
      engine.board.withdrawDecision(pending.id);
      engine.messages.post({
        projectId: f.projectId,
        threadId: thread.id,
        from: call.agent,
        to: { kind: "human", id: f.ownerId },
        kind: "thread.note",
        body: { text: "A new review is needed for the replacement revision." },
        trust: "relay",
      });
    });
    expect((await f.lifecycle("complete")).status).toBe(200);
  } finally {
    await f.engine.close();
  }
});

it("replays only completed scoped issue receipts on a closed thread, without dispatch", async () => {
  const f = await fixture();
  try {
    const { engine, thread, call } = f;
    const create = { title: "Original receipt", idempotencyKey: "create" };
    const created = await ok(f, call, "issue_save", create);
    const update = { id: created.id, title: "Edited", idempotencyKey: "edit" };
    const edited = await ok(f, call, "issue_save", update);
    const waiting = { title: "Waiting receipt", description: "Fixture pending @worker" };
    engine.board.saveIdempotent(
      call.agent.id,
      `tool.issue.create:${f.projectId}:${thread.id}`,
      "waiting",
      createHash("sha256").update(canonicalJson(waiting)).digest("hex"),
      { boardPostId: created.id, data: created },
    );
    const other = await openThread(f, "Separate ownership.");
    expect((await f.lifecycle("complete")).status).toBe(200);
    expect(await ok(f, call, "issue_save", create)).toEqual(created);
    expect(await ok(f, call, "issue_save", update)).toEqual(edited);
    expect(
      (await fails(f, call, "issue_save", { ...waiting, idempotencyKey: "waiting" })).code,
    ).toBe("conflict");
    expect((await fails(f, call, "issue_save", { title: "Fresh issue" })).code).toBe("conflict");
    expect((await fails(f, call, "issue_save", { id: created.id, title: "Fresh edit" })).code).toBe(
      "conflict",
    );
    const replay = vi.spyOn(engine.board, "findIdempotent");
    const forged = { ...call, threadId: other.thread.id };
    expect((await fails(f, forged, "issue_save", create)).code).toBe("forbidden");
    expect((await fails(f, forged, "issue_save", update)).code).toBe("forbidden");
    expect(replay).not.toHaveBeenCalled();
    expect(f.workers.started).toEqual([]);
    expect(f.workers.prompted).toEqual([]);
    expect(engine.board.listIssues(f.projectId)).toMatchObject([
      { id: created.id, title: "Edited" },
    ]);
    expect(engine.log.list({ threadId: thread.id, types: ["thread.work_rejected"] })).toHaveLength(
      3,
    );
  } finally {
    await f.engine.close();
    vi.restoreAllMocks();
  }
});

function makeMergeCard(
  f: Awaited<ReturnType<typeof fixture>>,
  { pr = 1, choose }: { pr?: number; choose?: number } = {},
) {
  const { engine, thread } = f;
  const card = engine.board.createDecision({
    id: engine.ids.next("dec"),
    threadId: thread.id,
    issueId: null,
    request: {
      ...request,
      options: [{ ...request.options[0], executes: true }, request.options[1]],
      action: { type: "pr.merge", repo: "acme/app", pr, headSha: "a".repeat(40), method: "squash" },
    },
    requestEventId: thread.openEventId,
  });
  if (choose !== undefined) engine.board.answerDecision(card.id, choose, f.ownerId, "principal");
  return card;
}

function recordHost(
  f: Awaited<ReturnType<typeof fixture>>,
  id: string,
  hostOutcome: unknown,
  token = principal,
) {
  return f.app.request(`/api/decisions/${id}/host-outcome`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ hostOutcome }),
  });
}

it.each(["merged", "not_merged"])(
  "lets only the owner record %s for an unresolved merge, without any host operation",
  async (outcome) => {
    const f = await fixture();
    try {
      const { engine, thread, call, repo } = f;
      const card = makeMergeCard(f, { choose: 0 });
      const key = effectKey("decision", card.id);
      engine.board.claimExternal(key, "fixture");
      const merge = vi.spyOn(repo, "mergePullRequest");
      const read = vi.spyOn(repo, "pullRequestMergeResult");
      const head = vi.spyOn(repo, "pullRequestHead");
      expect((await f.lifecycle("complete")).status).toBe(409);
      expect(await (await f.get(`/api/threads/${thread.id}`)).json()).toMatchObject({
        decisions: [{ id: card.id, canRecordMergeHostOutcome: true }],
      });
      expect((await recordHost(f, card.id, outcome, stranger)).status).toBe(403);
      expect((await recordHost(f, card.id, "retry")).status).toBe(400);
      // Orchestrators and Workers have no tool for recording a host result.
      expect(
        (
          await fails(f, call, "record_merge_host_outcome", {
            decisionId: card.id,
            hostOutcome: outcome,
          })
        ).code,
      ).toBe("forbidden");
      const response = await recordHost(f, card.id, outcome);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ hostOutcome: outcome });
      expect((await recordHost(f, card.id, outcome)).status).toBe(200);
      expect(
        (await recordHost(f, card.id, outcome === "merged" ? "not_merged" : "merged")).status,
      ).toBe(409);
      expect(engine.board.getExternal(key)?.result).toMatchObject({
        reason: "merge_host_outcome_recorded",
        hostOutcome: outcome,
      });
      expect(engine.board.getDecision(card.id)).toMatchObject({
        status: "withdrawn",
        executedAt: null,
      });
      expect(
        engine.log
          .list({ threadId: thread.id, types: ["decision.merge_outcome_recorded"] })
          .map(({ line }) => line),
      ).toMatchObject([
        {
          actor: { kind: "human", id: f.ownerId },
          trust: "principal",
          causedBy: card.requestEventId,
          payload: {
            decisionId: card.id,
            hostOutcome: outcome,
            pr: 1,
            pinnedHeadSha: "a".repeat(40),
          },
        },
      ]);
      expect((await fails(f, call, "decision_execute", { decisionId: card.id })).code).toBe(
        "forbidden",
      );
      expect(merge).not.toHaveBeenCalled();
      expect(read).not.toHaveBeenCalled();
      expect(head).not.toHaveBeenCalled();
      expect((await f.lifecycle("complete")).status).toBe(200);
      expect((await f.lifecycle("hide")).status).toBe(200);
    } finally {
      await f.engine.close();
      vi.restoreAllMocks();
    }
  },
);

it("corrects only a recorded not-merged decision from same-revision host evidence without resending", async () => {
  const f = await fixture();
  try {
    const card = makeMergeCard(f, { choose: 0 });
    const key = effectKey("decision", card.id);
    f.engine.board.claimExternal(key, "fixture");
    expect((await recordHost(f, card.id, "not_merged")).status).toBe(200);
    const stored = f.engine.board.getDecision(card.id);
    const read = vi.spyOn(f.repo, "pullRequestMergeResult").mockResolvedValue(null);
    const merge = vi.spyOn(f.repo, "mergePullRequest");
    const recheck = (token = principal) =>
      f.app.request(`/api/decisions/${card.id}/host-outcome/recheck`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
      });
    expect(await (await f.get(`/api/threads/${f.thread.id}`)).json()).toMatchObject({
      decisions: [{ id: card.id, canRecheckMergeHostOutcome: true }],
    });
    expect((await recheck(stranger)).status).toBe(403);
    expect(read).not.toHaveBeenCalled();
    expect(await (await recheck()).json()).toEqual({ hostOutcome: "not_merged", corrected: false });
    read.mockResolvedValueOnce({ mergeSha: "b".repeat(40), mergedHeadSha: "c".repeat(40) });
    expect(await (await recheck()).json()).toEqual({ hostOutcome: "not_merged", corrected: false });
    expect(f.engine.board.getDecision(card.id)).toEqual(stored);
    expect(f.engine.log.list({ types: ["decision.merge_outcome_corrected"] })).toEqual([]);
    await f.lifecycle("complete");
    const evidence = { mergeSha: "b".repeat(40), mergedHeadSha: "a".repeat(40) };
    read.mockResolvedValueOnce(evidence);
    expect(await (await recheck()).json()).toEqual({ hostOutcome: "merged", corrected: true });
    expect(await (await recheck()).json()).toEqual({ hostOutcome: "merged", corrected: true });
    expect(read).toHaveBeenCalledTimes(3);
    expect(merge).not.toHaveBeenCalled();
    const original = f.engine.log.list({ types: ["decision.merge_outcome_recorded"] })[0]?.line.id;
    expect(
      f.engine.log.list({ types: ["decision.merge_outcome_corrected"] }).map(({ line }) => line),
    ).toMatchObject([
      {
        causedBy: original,
        payload: { decisionId: card.id, previousRecordId: original, evidence },
      },
    ]);
    const corrected = f.engine.board.getDecision(card.id);
    expect(corrected).toMatchObject({ status: "answered", execution: { ok: true } });
    expect(corrected?.executedAt).not.toBeNull();
    expect(f.engine.board.getExternal(key)?.result).toMatchObject({ hostOutcome: "not_merged" });
    expect((await fails(f, f.call, "decision_execute", { decisionId: card.id })).code).toBe(
      "conflict",
    );
    expect(merge).not.toHaveBeenCalled();
  } finally {
    await f.engine.close();
    vi.restoreAllMocks();
  }
});

it("records legacy uncertain evidence but never replaces a clean answer, refusal, or executed merge", async () => {
  const f = await fixture();
  try {
    const { engine, thread, call } = f;
    const meta = {
      actor: call.agent,
      trust: "relay" as const,
      threadId: thread.id,
      projectId: f.projectId,
    };
    const uncertain = makeMergeCard(f, { choose: 0 });
    engine.board.recordExecution(uncertain.id, { ok: false, detail: { code: "timeout" } }, meta);
    expect((await recordHost(f, uncertain.id, "not_merged")).status).toBe(200);
    const fresh = makeMergeCard(f, { choose: 0 });
    const open = makeMergeCard(f);
    const wait = makeMergeCard(f, { choose: 1 });
    const refused = makeMergeCard(f, { choose: 0 });
    engine.board.recordExecution(
      refused.id,
      {
        ok: false,
        outcome: "no_effect",
        detail: { retryable: true },
      },
      meta,
    );
    const executed = makeMergeCard(f, { choose: 0 });
    engine.board.recordExecution(executed.id, { ok: true, detail: {} }, meta);
    for (const card of [fresh, open, wait, refused, executed])
      expect((await recordHost(f, card.id, "merged")).status).toBe(409);
  } finally {
    await f.engine.close();
  }
});

it("rejects a manual record while the host call is still running, then accepts its uncertain result", async () => {
  const f = await fixture();
  const release = deferred();
  try {
    const { engine, repo, call } = f;
    const card = makeMergeCard(f, { choose: 0 });
    repo.heads.set("acme/app#1", "a".repeat(40));
    const dispatched = deferred();
    const merge = vi.spyOn(repo, "mergePullRequest").mockImplementation(async () => {
      dispatched.resolve();
      await release.promise;
      throw new Error("Fixture lost response.");
    });
    const execute = fails(f, call, "decision_execute", { decisionId: card.id });
    await dispatched.promise;
    expect((await recordHost(f, card.id, "not_merged")).status).toBe(409);
    release.resolve();
    await execute;
    expect(engine.board.getDecision(card.id)?.execution?.outcome).toBe("result_unknown");
    expect((await recordHost(f, card.id, "not_merged")).status).toBe(200);
    expect(merge).toHaveBeenCalledTimes(1);
  } finally {
    release.resolve();
    await f.engine.close();
    vi.restoreAllMocks();
  }
});

it("blocks on retryable no-effect until the merge succeeds or is withdrawn", async () => {
  const f = await fixture();
  try {
    const { engine, thread, call, repo } = f;
    const meta = {
      projectId: f.projectId,
      threadId: thread.id,
      actor: call.agent,
      trust: "relay" as const,
    };
    const retry = [
      makeMergeCard(f, { pr: 1, choose: 0 }),
      makeMergeCard(f, { pr: 2, choose: 0 }),
    ] as const;
    const finished = makeMergeCard(f, { pr: 3, choose: 0 });
    for (const card of [...retry, finished])
      engine.board.recordExecution(
        card.id,
        {
          ok: false,
          outcome: "no_effect",
          detail: { retryable: card.id !== finished.id },
        },
        meta,
      );
    const result = await f.lifecycle("complete");
    expect(result.status).toBe(409);
    expect(await result.json()).toMatchObject({
      blockers: retry.map(({ id }) => ({ kind: "merge", id })),
    });
    const [succeeds, withdrawn] = retry;
    repo.heads.set("acme/app#1", "a".repeat(40));
    await ok(f, call, "decision_execute", { decisionId: succeeds.id });
    await ok(f, call, "decision_close", {
      decisionId: withdrawn.id,
      reason: "No further retry needed.",
    });
    expect((await f.lifecycle("complete")).status).toBe(200);
  } finally {
    await f.engine.close();
  }
});

it.each(["done", "hidden"])(
  "durably audits fresh keyed and unkeyed decision requests rejected by a %s thread",
  async (status) => {
    const f = await fixture();
    try {
      const { engine, thread, call } = f;
      const replay = { ...request, idempotencyKey: "completed" };
      const made = await ok(f, call, "decision_request", replay);
      await ok(f, call, "decision_close", {
        decisionId: made.decisionId,
        reason: "Fixture cleanup.",
      });
      expect((await f.lifecycle("complete")).status).toBe(200);
      if (status === "hidden") expect((await f.lifecycle("hide")).status).toBe(200);
      expect(await ok(f, call, "decision_request", replay)).toEqual(made);
      for (const input of [request, { ...request, idempotencyKey: "fresh" }]) {
        expect(await fails(f, call, "decision_request", input)).toMatchObject({
          code: "conflict",
          retryable: false,
          message: "Reopen this thread before sending new work.",
        });
      }
      const audits = engine.log.list({ threadId: thread.id, types: ["thread.work_rejected"] });
      expect(audits).toHaveLength(2);
      for (const { line } of audits) {
        expect(line.payload).toEqual({
          operation: "decision_request",
          status,
          reason: "thread_closed",
        });
        expect(engine.log.get(line.causedBy ?? "")?.line.payload.tool).toBe("decision_request");
      }
      expect(engine.board.listDecisions(thread.id)).toHaveLength(1);
      expect(
        engine.board.findIdempotent(call.agent.id, "decision_request", "fresh"),
      ).toBeUndefined();
      expect((await f.lifecycle("reopen")).status).toBe(200);
      expect(
        await ok(f, call, "decision_request", { ...request, idempotencyKey: "fresh" }),
      ).toHaveProperty("decisionId");
    } finally {
      await f.engine.close();
    }
  },
);
