import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventLogLine, type SessionState } from "@cow-harness/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TOOL_DESCRIPTIONS } from "../src/agents/prompts.js";
import { createApi } from "../src/api/app.js";
import { handlesIn } from "../src/board/mentions.js";
import type { ChangeMeta, NewIssue } from "../src/board.js";
import { ReadOwnership } from "../src/db/read-ownership.js";
import { Engine } from "../src/engine.js";
import {
  unconnectedWorkers,
  type WorkerGateway,
  WorkerPromptRejected,
  WorkerStartRejected,
} from "../src/ports.js";
import {
  drainBoardDispatches,
  recoverInterruptedBoardDispatches,
  recoverReservedBoardDispatches,
  runPostDispatches,
} from "../src/tools/board-dispatch.js";
import { ToolFailure } from "../src/tools/errors.js";
import { createHandlers } from "../src/tools/handlers.js";
import { canonicalJson, ToolRunner } from "../src/tools/runner.js";
import { unconfirmedDispatch } from "../src/tools/worker-dispatch.js";
import { requestRuntimeHold } from "../src/workers/budget-hold.js";
import { workerPrompt } from "../src/workers/context.js";
import { callFingerprint } from "../src/workers/repeated-failures.js";
import {
  counterRandom,
  FakeWorkers,
  fails,
  fakePullStatus,
  ok,
  openThread,
  scriptedModel,
  setup,
  stopProjectBudget,
  testRole,
} from "./helpers.js";

const engines: ReturnType<typeof setup>["engine"][] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const engine of engines.splice(0)) engine.close();
});

function fixture(s = setup()) {
  const { engine, ownerId, projectId, workerId } = s;
  engines.push(engine);
  const board = engine.board;
  const api = createApi(engine, { tokens: [{ token: "board-test", personId: ownerId }] });
  const request = (path: string, method = "GET", body?: unknown, key?: string) =>
    api.request(`/api${path}`, {
      method,
      headers: {
        Authorization: "Bearer board-test",
        "Content-Type": "application/json",
        ...(key === undefined ? {} : { "Idempotency-Key": key }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const meta: ChangeMeta = {
    actor: { kind: "human", id: ownerId },
    trust: "principal",
    threadId: null,
  };
  const issue = (input?: Partial<NewIssue>, changeMeta = meta) =>
    board.createIssue({ projectId, title: "Example issue", threadId: null, ...input }, changeMeta);
  const session = (issueId: string, state: SessionState) =>
    board.createSession(
      {
        issueId,
        workerId,
        roleId: "worker",
        model: "test-model",
        effort: null,
        trigger: "worker_call",
        directiveCommentId: null,
        writes: true,
        branch: null,
        state,
      },
      meta,
    );
  const activity = (sessionId: string) =>
    board.addActivity({
      sessionId,
      authorId: workerId,
      type: "thought",
      body: "Checking the task.",
    });
  const issues = `/projects/${projectId}/issues`;
  return { ...s, board, request, issues, meta, issue, session, activity };
}

async function json(response: Response | Promise<Response>, status = 200) {
  const received = await response;
  expect(received.status).toBe(status);
  return received.json();
}

function deferred() {
  let resolve = () => {};
  const promise = new Promise<void>((finish) => {
    resolve = finish;
  });
  return { promise, resolve };
}

async function twoSearchIssues(s: ReturnType<typeof fixture>) {
  s.engine.addWorker(
    testRole("search", {
      limits: { maxRunMinutes: 30, maxSteps: 20, maxConcurrent: 1 },
    }),
  );
  const first = await json(
    s.request(s.issues, "POST", { title: "First", description: "@search first" }),
    201,
  );
  const pending = await json(
    s.request(s.issues, "POST", { title: "Waiting", description: "@search queued" }),
    201,
  );
  expect(pending.mentionDispatches).toMatchObject([{ status: "pending" }]);
  return { first, pending };
}

function releaseSearch(
  s: ReturnType<typeof fixture>,
  first: { mentionDispatches: { sessionId: string }[] },
) {
  const sessionId = first.mentionDispatches[0]?.sessionId;
  if (sessionId === undefined) throw new Error("Fixture missing the first Worker.");
  s.board.setSessionState(sessionId, "complete", { ...s.meta, projectId: s.projectId });
}

function closeFixture(engine: Engine) {
  engine.close();
  const index = engines.indexOf(engine);
  if (index >= 0) engines.splice(index, 1);
}

function reopen(
  s: ReturnType<typeof fixture>,
  databasePath: string,
  workers: WorkerGateway,
  pauseWorkerDispatch = false,
  recoverEphemeralReadRuntime = false,
) {
  closeFixture(s.engine);
  s.clock.advance(1000);
  const quiet = scriptedModel([]).model;
  const engine = new Engine({
    databasePath,
    workers,
    pauseWorkerDispatch,
    recoverEphemeralReadRuntime,
    repo: s.repo,
    clock: s.clock,
    random: counterRandom(),
    models: {
      coordinator: { model: quiet },
      orchestrator: { model: quiet },
      "test-model": { model: quiet },
      "test-model-small": { model: quiet },
    },
    defaults: { coordinator: "coordinator", orchestrator: "orchestrator" },
  });
  engines.push(engine);
  return engine;
}

function diagnostics(s: ReturnType<typeof fixture>) {
  return s.engine.log.list({ types: ["issue.mention_dispatched"] }).map(({ line }) => line.payload);
}

describe("board posts and Worker mentions", () => {
  it("extracts only handles in prose with ASCII case folding", () => {
    const prose = [
      "Use (@WoRkEr), @Jane.Doe, @별빛 and @K.",
      "email a@search and example+label@explore.test",
      "`inline @explore` and ``extended ` @search``",
      "```ts",
      "@explore",
      "`````",
      "- ~~~~ text",
      "  @search",
      "  ~~~~",
      "> ```",
      "> @search",
      "> ```",
      "",
      "    @hidden",
      "",
      "\\@escaped and one unmatched ` followed by @visible",
      "",
      "`",
    ].join("\n");
    expect([...handlesIn(prose)]).toEqual(["worker", "jane.doe", "별빛", "K", "visible"]);
  });

  it.each([
    ["~~~\r@worker\r~~~", []],
    ["~~~\r\n@worker\r\n~~~\n@search", ["search"]],
    ["`example`!@worker and a!@search", ["worker"]],
    ["<https://example.test/`> @worker `open` @search", ["worker", "search"]],
    ["`before <https://example.test/`> @worker <urn:test/@hidden> @search", ["worker", "search"]],
    ["~~~\n    ~~~\n@worker\n   ~~~\n@search", ["search"]],
    ["> ~~~\n> @worker\n\nPlease @search", ["search"]],
    ["~~~\n@worker\n\nPlease @search", []],
    ["- ~~~\n  @worker\n- @search", ["search"]],
    ["- `unclosed @worker\n- closing` @search", ["worker", "search"]],
    ["> - ~~~\n>   @worker\n> - @search", ["search"]],
    ["- parent\n  - child\n    - ~~~\n      @worker\n    - @search", ["search"]],
    ["- paragraph `inline\nlazy @worker` then @search", ["search"]],
    ["~~~\n> ~~~\n@worker", []],
    ["- > ~~~\n  > @worker\n  > ~~~\n- @search", ["search"]],
    ["- > ~~~\n  > @worker\n- @search", ["search"]],
    ["> - > ~~~\n>   > @worker\n>   > ~~~\n> - @search", ["search"]],
    ["> quoted `prefix\nlazy @worker` then @search", ["search"]],
    ["-     @worker\n- @search", ["search"]],
    ["\\``@worker` and @search", ["search"]],
    ["Example: `code\n    continuation\n@worker` then @search", ["search"]],
    ["Example: `a!@example @worker` then @search", ["search"]],
    ['Ask "@worker" and *@search* or @explore', ["worker", "search", "explore"]],
    [
      '<a!@worker> <{!}@worker> a$@search "literal @explore"@example.test @demo-tester',
      ["demo-tester"],
    ],
  ])("enforces Markdown fence, paragraph and email context: %s", (markup, expected) => {
    expect([...handlesIn(markup)]).toEqual(expected);
  });

  it("does not finalize a receipt for an unkeyed comment with no dispatches", async () => {
    const s = fixture();
    const issue = s.issue();
    const finalize = vi.spyOn(s.board, "finalizeBoardPostReceipt");
    const path = `/issues/${issue.id}/comments`;
    const draft = { body: "Plain text without Worker directives." };
    await json(s.request(path, "POST", draft), 201);
    expect(finalize).not.toHaveBeenCalled();
    const keyed = await json(s.request(path, "POST", draft, "indexed-receipt"), 201);
    expect(finalize).toHaveBeenCalledOnce();
    expect(await json(s.request(path, "POST", draft, "indexed-receipt"), 201)).toEqual(keyed);
  });

  it("starts one Worker per role in a person's new issue, provides only the issue directive, and records the owner inbox", async () => {
    const s = fixture();
    const search = s.engine.addWorker(testRole("search"));
    const other = s.engine.addPerson({ handle: "outsider", displayName: "Outside project" });
    const description = "@WoRkEr, @worker, @SEARCH and @Jane. `@demo-tester` a@explore @outsider";
    const response = await json(
      s.request(s.issues, "POST", { title: "Do the work", description }),
      201,
    );
    const { issue, mentionDispatches } = response;
    expect(issue).toMatchObject({ statusId: "in_progress", delegateId: null });
    expect(mentionDispatches).toMatchObject([
      { role: "worker", status: "started" },
      { role: "search", status: "started" },
    ]);
    expect(s.workers.started).toMatchObject([
      { workerId: s.workerId, directive: description },
      { workerId: search.id, directive: description },
    ]);
    const stored = s.board.getIssue(issue.id);
    const row = s.board.getSession(s.workers.started[0]?.sessionId ?? "");
    if (!stored || !row || !s.workers.started[0]) throw new Error("Missing Worker context");
    expect(row).toMatchObject({ trigger: "mention", directiveCommentId: null });
    const prompt = workerPrompt(
      s.board,
      row,
      stored,
      testRole("worker"),
      { workerCommands: [] },
      s.workers.started[0],
    );
    expect(prompt).toContain('<directive source="issue">');
    expect(prompt).not.toContain("<description>");
    expect(s.board.listActivities(row.id)).toMatchObject([{ type: "prompt", body: description }]);
    expect(s.board.listMentions(issue.id)).toMatchObject([
      { actorId: s.workerId, sessionId: row.id },
      { actorId: search.id, sessionId: s.workers.started[1]?.sessionId },
      { actorId: s.ownerId, sessionId: null },
    ]);
    expect(s.board.listInboxMentions(s.projectId, other.id)).toEqual([]);
    expect(s.board.listInboxMentions(s.projectId, s.ownerId)).toMatchObject([
      { issueId: issue.id },
    ]);
    expect(diagnostics(s)).toMatchObject(mentionDispatches);
  });

  it("reuses a delegate dispatch for the same role while preserving explicit assignment", async () => {
    const s = fixture();
    s.engine.addWorker(testRole("search"));
    const input = {
      title: "Both sources",
      description: "@Worker @WORKER @search",
      delegateId: s.workerId,
    };
    const result = await json(s.request(s.issues, "POST", input, "same-role"), 201);
    expect(result.issue.delegateId).toBe(s.workerId);
    expect(result.mentionDispatches).toMatchObject([
      { role: "worker", ...result.dispatch },
      { role: "search", status: "started" },
    ]);
    expect(await json(s.request(s.issues, "POST", input, "same-role"), 201)).toEqual(result);
    expect(s.workers.started).toHaveLength(2);
    expect(s.workers.prompted).toEqual([]);
  });

  it("dispatches a comment's original directive, then prompts the same open role without creating duplicates", async () => {
    const s = fixture();
    const issue = s.issue({ description: "Original issue body." });
    const path = `/issues/${issue.id}/comments`;
    const first = await json(
      s.request(path, "POST", { body: "Check the task @WoRkEr." }, "post-1"),
      201,
    );
    const sessionId = first.mentionDispatches[0].sessionId;
    expect(s.board.getSession(sessionId)).toMatchObject({
      trigger: "mention",
      directiveCommentId: first.comment.id,
    });
    expect(s.workers.started[0]).toMatchObject({ directive: first.comment.body });
    const follow = { body: "Now check the tests @worker @WORKER." };
    const gateway: WorkerGateway = s.workers;
    const prompt = vi.spyOn(gateway, "prompt");
    const second = await json(s.request(path, "POST", follow, "post-2"), 201);
    expect(second.mentionDispatches).toMatchObject([
      { role: "worker", sessionId, status: "prompted" },
    ]);
    expect(await json(s.request(path, "POST", follow, "post-2"), 201)).toEqual(second);
    expect(s.workers.started).toHaveLength(1);
    expect(s.workers.prompted).toEqual([{ sessionId, text: follow.body }]);
    const attempt = s.engine.log.list({
      projectId: s.projectId,
      issueId: issue.id,
      sessionId,
      types: ["session.prompt_attempted"],
      latest: 1,
    })[0]?.line;
    expect(attempt?.payload.source).toBe("mention");
    expect(prompt.mock.calls[0]?.[2]?.attemptId).toBe(attempt?.id);
    expect(s.board.listComments(issue.id)).toHaveLength(2);
    expect(s.board.listMentions(issue.id)).toMatchObject([
      { commentId: first.comment.id, sessionId },
      { commentId: second.comment.id, sessionId },
    ]);
    const third = await json(s.request(path, "POST", follow), 201);
    expect(third.comment.id).not.toBe(second.comment.id);
    expect(s.workers.prompted).toHaveLength(2);
  });

  it("cannot resend while the same HTTP post is still awaiting its gateway, and rejects changed inputs", async () => {
    const s = fixture();
    const gate = deferred();
    const entered = deferred();
    const start = vi.spyOn(s.workers, "start").mockImplementationOnce(async () => {
      entered.resolve();
      await gate.promise;
    });
    const payload = { title: "A durable post", description: "Please work @worker." };
    const sending = Promise.resolve(s.request(s.issues, "POST", payload, "retry"));
    try {
      await Promise.race([
        entered.promise,
        sending.then(() => {
          throw new Error("never dispatched");
        }),
      ]);
      const racing = await json(s.request(s.issues, "POST", payload, "retry"), 201);
      expect(racing.mentionDispatches).toMatchObject([{ status: "unknown" }]);
      expect(racing.issue.statusId).toBe("backlog");
      const conflict = await json(
        s.request(s.issues, "POST", { ...payload, title: "Other content" }, "retry"),
        409,
      );
      expect(conflict).toMatchObject({ error: { code: "conflict" } });
      expect(s.board.listIssues(s.projectId)).toHaveLength(1);
      expect(start).toHaveBeenCalledOnce();
    } finally {
      gate.resolve();
      await sending;
    }
    const result = await json(sending, 201);
    expect(result).toMatchObject({
      issue: { statusId: "backlog" },
      mentionDispatches: [{ status: "started" }],
    });
    expect(await json(s.request(s.issues, "POST", payload, "retry"), 201)).toEqual(result);
  });

  it("retains an unknown receipt when settlement fails after the gateway was called", async () => {
    const s = fixture();
    const issue = s.issue();
    const path = `/issues/${issue.id}/comments`;
    const body = { body: "Work @worker" };
    vi.spyOn(s.board, "settleBoardDispatch").mockImplementationOnce(() => {
      throw new Error("Fixture persistence failure");
    });
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const original = await json(s.request(path, "POST", body, "sticky"), 201);
    const replay = await json(s.request(path, "POST", body, "sticky"), 201);
    expect(original).toMatchObject({ mentionDispatches: [{ status: "unknown" }] });
    expect(replay).toEqual(original);
    expect(s.workers.started).toHaveLength(1);
    expect(s.board.listComments(issue.id)).toHaveLength(1);
    expect(log).toHaveBeenCalledExactlyOnceWith("The engine could not finish a board dispatch.");
  });

  it.each([true, false])(
    "recovers unsent work and classifies interrupted sends using start evidence (%s)",
    async (observed) => {
      const dir = mkdtempSync(join(tmpdir(), "cow-board-recovery-"));
      const databasePath = join(dir, "board.sqlite");
      const one = fixture(setup({ databasePath }));
      let restarted: Engine | undefined;
      try {
        one.engine.addWorker(testRole("search"));
        const issue = one.issue();
        const path = `/issues/${issue.id}/comments`;
        const synthetic = ["AKIA", "ABCDEFGHIJKLMNOP"].join("");
        const input = { body: `@worker and @search check the original. Fixture: ${synthetic}` };
        const claim = one.board.claimBoardDispatch.bind(one.board);
        const settle = one.board.settleBoardDispatch.bind(one.board);
        let claimAttempts = 0;
        vi.spyOn(one.board, "claimBoardDispatch").mockImplementation((id, bootId) => {
          if (++claimAttempts > 1 && claimAttempts <= 4)
            throw new Error("Interrupted before the second send barrier.");
          return claim(id, bootId);
        });
        vi.spyOn(one.board, "settleBoardDispatch").mockImplementationOnce(() => {
          throw new Error("Interrupted after the first may have reached the gateway.");
        });
        const silent = vi.spyOn(console, "error").mockImplementation(() => undefined);
        if (!observed)
          vi.spyOn(one.board, "advanceIssueForSession").mockImplementationOnce(() => {
            throw new Error("Fixture interruption before start evidence was recorded.");
          });
        const before = await json(one.request(path, "POST", input, "recovery"), 201);
        const receipt = (engine: Engine) =>
          engine.database.sqlite
            .prepare("SELECT key, result FROM idempotency WHERE tool LIKE 'api.comment.create:%'")
            .get() as { key: string; result: string };
        const pendingReceipt = receipt(one.engine);
        expect(pendingReceipt.key).toMatch(/^cow-harness:.*:[0-9a-f]{64}$/);
        expect(pendingReceipt.result).not.toContain(synthetic);
        expect(JSON.parse(pendingReceipt.result)).toMatchObject({
          boardPostId: before.comment.id,
          data: { comment: { id: before.comment.id } },
        });
        expect(one.workers.started.map(({ role }) => role)).toEqual(["worker"]);
        expect(one.board.listBoardDispatches(before.comment.id).map(({ phase }) => phase)).toEqual([
          "sending",
          "reserved",
        ]);
        expect(silent).toHaveBeenCalledTimes(observed ? 2 : 3);
        vi.spyOn(one.board, "settleBoardDispatch").mockImplementation(settle);
        await json(
          one.request(`/comments/${before.comment.id}`, "PATCH", {
            body: "Edited after the fact.",
          }),
        );
        one.engine.close();
        engines.splice(engines.indexOf(one.engine), 1);

        one.clock.advance(1000);
        const freshWorkers = new FakeWorkers();
        const quiet = scriptedModel([]).model;
        restarted = new Engine({
          databasePath,
          workers: freshWorkers,
          repo: one.repo,
          clock: one.clock,
          random: counterRandom(),
          models: { coordinator: { model: quiet }, orchestrator: { model: quiet } },
          defaults: { coordinator: "coordinator", orchestrator: "orchestrator" },
        });
        const two = fixture({ ...one, engine: restarted, workers: freshWorkers });
        await two.engine.recoverBoardDispatches();
        expect(freshWorkers.started.map(({ role, directive }) => ({ role, directive }))).toEqual([
          { role: "search", directive: input.body },
        ]);
        const recoveredReceipt = receipt(two.engine);
        expect(recoveredReceipt.key).toBe(pendingReceipt.key);
        expect(recoveredReceipt.result).not.toContain(synthetic);
        const saved = JSON.parse(recoveredReceipt.result);
        expect(saved).not.toHaveProperty("boardPostId");
        const replay = await json(two.request(path, "POST", input, "recovery"), 201);
        expect(replay).toEqual(saved);
        expect(replay).toMatchObject({
          comment: { id: before.comment.id },
          mentionDispatches: [
            { role: "worker", status: observed ? "started" : "unknown" },
            { role: "search", status: "started" },
          ],
        });
        expect(
          two.engine.log.list({ types: ["session.start_unknown"] }).map(({ line }) => line.payload),
        ).toMatchObject(observed ? [] : [{ reason: "interrupted_send" }]);
        const writing = two.board.getSession(replay.mentionDispatches[0].sessionId);
        expect(writing).toMatchObject({ state: "pending", finalizedAt: null });
        await two.engine.recoverBoardDispatches();
        expect(freshWorkers.started).toHaveLength(1);
      } finally {
        for (const instance of [one.engine, restarted]) {
          if (instance !== undefined && engines.includes(instance)) {
            engines.splice(engines.indexOf(instance), 1);
            instance.close();
          }
        }
        rmSync(dir, { force: true, recursive: true });
      }
    },
  );

  it("keeps the outbox unsent during main's resume lookup and sends its verified context", async () => {
    const s = fixture();
    const issue = s.issue();
    const entered = deferred();
    const read = deferred();
    const resumeFrom = "a".repeat(40);
    const resumeWorker = vi.fn(async () => {
      entered.resolve();
      await read.promise;
      return { resumeFrom };
    });
    vi.spyOn(s.engine, "boardCalls", "get").mockReturnValue({
      ...s.engine.boardCalls,
      resumeWorker,
    });
    const path = `/issues/${issue.id}/comments`;
    const response = Promise.resolve(s.request(path, "POST", { body: "Resume @worker" }, "resume"));
    try {
      await Promise.race([
        entered.promise,
        response.then(() => {
          throw new Error("Resume lookup never started");
        }),
      ]);
      const comment = s.board.listComments(issue.id)[0];
      if (comment === undefined) throw new Error("Missing authored comment");
      expect(s.board.listBoardDispatches(comment.id)).toMatchObject([{ phase: "reserved" }]);
      expect(s.workers.started).toEqual([]);
    } finally {
      read.resolve();
      await response;
    }
    expect(await json(response, 201)).toMatchObject({ mentionDispatches: [{ status: "started" }] });
    expect(s.workers.started).toMatchObject([{ resumeFrom }]);
    expect(resumeWorker).toHaveBeenCalledOnce();
  });

  it("releases a known pre-send resume failure without calling the Worker or claiming ambiguity", async () => {
    const s = fixture();
    const issue = s.issue();
    const resumeWorker = vi.fn(async () => {
      throw new ToolFailure("timeout", "Unpublished resume details.", true);
    });
    vi.spyOn(s.engine, "boardCalls", "get").mockReturnValue({
      ...s.engine.boardCalls,
      resumeWorker,
    });
    const path = `/issues/${issue.id}/comments`;
    const input = { body: "Resume @worker" };
    const result = await json(s.request(path, "POST", input, "resume-timeout"), 201);
    expect(result).toMatchObject({
      mentionDispatches: [{ status: "failed", error: { code: "timeout" } }],
    });
    expect(JSON.stringify(result)).not.toContain("Unpublished resume details.");
    expect(s.workers.started).toEqual([]);
    const outcome = result.mentionDispatches[0];
    expect(s.board.getSession(outcome.sessionId)).toMatchObject({
      state: "error",
      finalizedAt: expect.any(String),
    });
    expect(
      s.engine.log.list({ types: ["session.start_released"] }).map(({ line }) => line.payload),
    ).toMatchObject([{ reason: "resume_lookup_failed" }]);
    expect(await json(s.request(path, "POST", input, "resume-timeout"), 201)).toEqual(result);
    expect(resumeWorker).toHaveBeenCalledOnce();
  });

  it("continues proven-unsent reservations once when the same key is retried concurrently", async () => {
    const s = fixture();
    s.engine.addWorker(testRole("search"));
    const issue = s.issue();
    const path = `/issues/${issue.id}/comments`;
    const input = { body: "Ask @worker and @search to review." };
    const claim = s.board.claimBoardDispatch.bind(s.board);
    let claimAttempts = 0;
    vi.spyOn(s.board, "claimBoardDispatch").mockImplementation((id, bootId) => {
      if (++claimAttempts > 1 && claimAttempts <= 4)
        throw new Error("Fixture stops before starting the second reservation.");
      return claim(id, bootId);
    });
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const before = await json(s.request(path, "POST", input, "same-post"), 201);
    expect(before.mentionDispatches).toMatchObject([{ status: "started" }, { status: "unknown" }]);
    const replies = await Promise.all([
      json(s.request(path, "POST", input, "same-post"), 201),
      json(s.request(path, "POST", input, "same-post"), 201),
    ]);
    for (const result of replies) expect(result.comment.id).toBe(before.comment.id);
    expect(s.workers.started.map(({ role }) => role)).toEqual(["worker", "search"]);
    const after = await json(s.request(path, "POST", input, "same-post"), 201);
    expect(after.mentionDispatches).toMatchObject([{ status: "started" }, { status: "started" }]);
    expect(s.board.listComments(issue.id)).toHaveLength(1);
  });

  it("preserves retries while at capacity, then drains once on release and freezes the issue receipt", async () => {
    const s = fixture();
    const search = s.engine.addWorker(
      testRole("search", {
        limits: { maxRunMinutes: 30, maxSteps: 20, maxConcurrent: 1 },
      }),
    );
    await json(
      s.request(s.issues, "POST", {
        title: "First",
        description: "@search first",
      }),
      201,
    );
    const path = s.issues;
    const body = { title: "Second", description: "@search second" };
    const before = await json(s.request(path, "POST", body, "queued"), 201);
    expect(before.mentionDispatches).toMatchObject([{ status: "pending" }]);
    const patch = await json(
      s.request(`/issues/${before.issue.id}`, "PATCH", {
        description: "Follow-up through PATCH",
        delegateId: search.id,
      }),
    );
    expect(patch.dispatch).toMatchObject({ status: "pending" });
    expect(s.workers.prompted).toHaveLength(0);
    const otherTeam = s.board.createTeam({ projectId: s.projectId, key: "ALT", name: "Other" });
    const otherTodo = s.board.statusOfType(s.projectId, "unstarted", otherTeam.id);
    const otherStarted = s.board.statusOfType(s.projectId, "started", otherTeam.id);
    if (!otherTodo || !otherStarted) throw new Error("Missing fixture team statuses.");
    s.board.updateIssue(before.issue.id, { teamId: otherTeam.id, statusId: otherTodo.id }, s.meta);
    await s.engine.recoverBoardDispatches();
    expect(await json(s.request(path, "POST", body, "queued"), 201)).toEqual(before);
    const [first] = s.workers.started;
    expect(first).toBeDefined();
    if (!first) throw new Error("First start was not received.");
    s.board.setSessionState(first.sessionId, "complete", { ...s.meta, projectId: s.projectId });
    await s.engine.idle();
    const after = await json(s.request(path, "POST", body, "queued"), 201);
    expect(after.mentionDispatches).toMatchObject([{ status: "started" }]);
    expect(after.issue).toEqual(before.issue);
    expect(s.board.getIssue(after.issue.id)?.statusId).toBe(otherStarted.id);
    s.board.updateIssue(after.issue.id, { title: "Edited later" }, s.meta);
    expect(await json(s.request(path, "POST", body, "queued"), 201)).toEqual(after);
    expect(s.workers.started.map(({ directive }) => directive)).toEqual([
      "@search first",
      "@search second",
    ]);
    expect(s.engine.log.list({ types: ["session.start_released"] })).toHaveLength(0);
    expect(s.workers.prompted).toEqual([
      {
        sessionId: before.mentionDispatches[0].sessionId,
        text: "Follow-up through PATCH",
      },
    ]);
  });

  it("returns one live team, status and timestamp snapshot for an unkeyed issue", async () => {
    const s = fixture();
    const team = s.board.createTeam({ projectId: s.projectId, key: "ALT", name: "Other" });
    const todo = s.board.statusOfType(s.projectId, "unstarted", team.id);
    if (todo === undefined) throw new Error("Missing team status.");
    vi.spyOn(s.workers, "start").mockImplementationOnce(async (request) => {
      s.clock.advance(1000);
      s.board.updateIssue(request.issueId, { teamId: team.id, statusId: todo.id }, s.meta);
    });
    const posted = await json(
      s.request(s.issues, "POST", { title: "Move during start", description: "@worker do it" }),
      201,
    );
    const live = s.board.getIssue(posted.issue.id);
    expect(live?.teamId).toBe(team.id);
    expect(posted.issue).toMatchObject({
      teamId: team.id,
      statusId: live?.statusId,
      updatedAt: live?.updatedAt,
    });
  });

  it("settles waiting prompts durably when a queued start is unknown, without replay", async () => {
    const s = fixture();
    const { first, pending } = await twoSearchIssues(s);
    const path = `/issues/${pending.issue.id}/comments`;
    const input = { body: "@search wait for confirmation." };
    const follow = await json(s.request(path, "POST", input, "unknown-follow"), 201);
    expect(follow.mentionDispatches).toMatchObject([{ status: "pending" }]);
    const start = vi
      .spyOn(s.workers, "start")
      .mockRejectedValueOnce(new Error("Lost fixture response."));
    releaseSearch(s, first);
    await s.engine.idle();
    const replay = await json(s.request(path, "POST", input, "unknown-follow"), 201);
    expect(replay.mentionDispatches).toMatchObject([
      {
        status: "failed",
        error: {
          code: "conflict",
          message: expect.stringContaining("not delivered"),
        },
      },
    ]);
    expect(s.board.listBoardDispatches(follow.comment.id)).toMatchObject([{ phase: "settled" }]);
    expect(s.engine.log.list({ types: ["session.prompt_undelivered"] })).toMatchObject([
      {
        line: {
          payload: { sessionId: pending.mentionDispatches[0].sessionId, reason: "start_unknown" },
        },
      },
    ]);
    await s.engine.recoverBoardDispatches();
    expect(await json(s.request(path, "POST", input, "unknown-follow"), 201)).toEqual(replay);
    expect(start).toHaveBeenCalledOnce();
    expect(s.workers.prompted).toEqual([]);
  });

  it("accepts new follow-ups after late start evidence without replaying old prompts", async () => {
    const s = fixture();
    const { first, pending } = await twoSearchIssues(s);
    const sessionId = pending.mentionDispatches[0].sessionId;
    const path = `/issues/${pending.issue.id}/comments`;
    const input = { body: "@search wait for confirmation." };
    const firstPost = await json(s.request(path, "POST", input, "late-history"), 201);
    vi.spyOn(s.workers, "start").mockRejectedValueOnce(new Error("Lost fixture response."));
    releaseSearch(s, first);
    await s.engine.idle();
    const lost = await json(s.request(path, "POST", input, "late-history"), 201);
    expect(lost.mentionDispatches).toMatchObject([{ status: "failed" }]);
    const early = await json(s.request(path, "POST", { body: "@search too early." }), 201);
    expect(early.mentionDispatches).toMatchObject([{ status: "denied" }]);
    const meta = { ...s.meta, projectId: s.projectId };
    s.board.advanceIssueForSession(sessionId, meta);
    s.board.advanceIssueForSession(sessionId, meta);
    const late = await json(s.request(path, "POST", { body: "@search confirmed now." }), 201);
    expect(late.mentionDispatches).toMatchObject([{ status: "prompted" }]);
    const search = s.board.getWorkerByRole("search");
    if (search === undefined) throw new Error("Missing search Worker.");
    const direct = await json(
      s.request(`/issues/${pending.issue.id}`, "PATCH", {
        delegateId: search.id,
        description: "Fresh PATCH follow-up.",
      }),
    );
    expect(direct.dispatch).toMatchObject({ status: "prompted", sessionId });
    expect(s.workers.prompted.map(({ text }) => text)).toEqual([
      "@search confirmed now.",
      "Fresh PATCH follow-up.",
    ]);
    expect(s.engine.log.list({ types: ["session.start_observed_after_unknown"] })).toMatchObject([
      { line: { payload: { sessionId } } },
    ]);
    expect(await json(s.request(path, "POST", input, "late-history"), 201)).toEqual(lost);
    expect(s.board.listBoardDispatches(firstPost.comment.id)).toMatchObject([
      { phase: "settled", outcome: { status: "failed" } },
    ]);
  });

  it.each(["observed", "rejected", "unknown"] as const)(
    "orders follow-ups behind a waits:false start that is later %s",
    async (result) => {
      const s = fixture();
      const issue = s.issue();
      const path = `/issues/${issue.id}/comments`;
      const entered = deferred();
      const reply = deferred();
      const mock = vi.spyOn(s.workers, "start").mockImplementationOnce(async (request) => {
        entered.resolve();
        await reply.promise;
        if (result === "rejected") throw new WorkerStartRejected();
        if (result === "observed") {
          s.board.setSessionState(request.sessionId, "active", {
            ...s.meta,
            projectId: s.projectId,
          });
        }
        throw new Error("Fixture lost start acknowledgement.");
      });
      const start = json(
        s.request(path, "POST", { body: "@worker start" }, "immediate-start"),
        201,
      );
      await entered.promise;
      const follow = { body: "@worker don't overtake" };
      const before = await json(s.request(path, "POST", follow, "immediate-follow"), 201);
      expect(before.mentionDispatches).toMatchObject([{ status: "pending" }]);
      expect(s.workers.prompted).toHaveLength(0);
      reply.resolve();
      const posted = await start;
      expect(posted.mentionDispatches).toMatchObject([
        {
          status: result === "observed" ? "started" : result === "rejected" ? "failed" : "unknown",
        },
      ]);
      await s.engine.idle();
      expect(mock).toHaveBeenCalledOnce();
      expect(s.workers.prompted.map(({ text }) => text)).toEqual(
        result === "observed" ? [follow.body] : [],
      );
      expect(s.engine.log.list({ types: ["session.start_unknown"] })).toHaveLength(
        result === "unknown" ? 1 : 0,
      );
      const replay = await json(s.request(path, "POST", follow, "immediate-follow"), 201);
      expect(replay.mentionDispatches).toMatchObject([
        {
          status: result === "observed" ? "prompted" : "failed",
        },
      ]);
    },
  );

  it("rejects queued branchless exploration if an issue branch appears before dispatch", async () => {
    const s = fixture();
    s.engine.addWorker(
      testRole("explore", {
        limits: { maxRunMinutes: 30, maxSteps: 20, maxConcurrent: 1 },
      }),
    );
    const first = await json(
      s.request(s.issues, "POST", {
        title: "Occupying slot",
        description: "@explore first",
      }),
      201,
    );
    const second = await json(
      s.request(s.issues, "POST", {
        title: "Queued without a branch",
        description: "@explore later",
      }),
      201,
    );
    expect(second.mentionDispatches).toMatchObject([{ status: "pending" }]);
    expect(s.board.listBoardDispatches(second.issue.id)).toMatchObject([
      {
        recipe: { waits: true, request: { branch: null } },
      },
    ]);
    s.board.updateIssue(second.issue.id, { branch: "cow/other-branch" }, s.meta);
    releaseSearch(s, first);
    await s.engine.idle();
    expect(s.workers.started.map(({ directive }) => directive)).toEqual(["@explore first"]);
    expect(s.board.listBoardDispatches(second.issue.id)).toMatchObject([
      {
        phase: "settled",
        outcome: { status: "failed" },
      },
    ]);
    expect(s.engine.log.list({ types: ["session.start_released"] })).toMatchObject([
      {
        line: { payload: { reason: "changed_branch" } },
      },
    ]);
  });

  it("retains queued work across a recovery-mode startup despite readiness and drain events", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cow-board-paused-"));
    const db = join(dir, "board.sqlite");
    const one = fixture(setup({ databasePath: db }));
    let paused: Engine | undefined;
    try {
      const { first, pending } = await twoSearchIssues(one);
      const gateway = new FakeWorkers();
      paused = reopen(one, db, gateway, true);
      await paused.recoverBoardDispatches();
      paused.board.setSessionState(first.mentionDispatches[0].sessionId, "complete", {
        ...one.meta,
        projectId: one.projectId,
      });
      await paused.idle();
      expect(gateway.started).toEqual([]);
      expect(paused.boardCalls.dispatchPaused).toBe(true);
      expect(paused.boardCalls.dispatchCanSend?.()).toBe(false);
      expect(paused.board.listBoardDispatches(pending.issue.id)).toMatchObject([
        { phase: "reserved", outcome: null },
      ]);
    } finally {
      closeFixture(paused ?? one.engine);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each(["reserved", "sending", "unknown"] as const)(
    "only replays a provably unsent ephemeral read after a paused startup (%s)",
    async (phase) => {
      const dir = mkdtempSync(join(tmpdir(), "cow-board-paused-read-"));
      const db = join(dir, "board.sqlite");
      const gateway = Object.assign(new FakeWorkers(), { ephemeralReadRuntime: true as const });
      const one = fixture(setup({ databasePath: db, workers: gateway }));
      let engine = one.engine;
      try {
        const { first, pending } = await twoSearchIssues(one);
        const sessionId = pending.mentionDispatches[0].sessionId;
        const row = one.board.listBoardDispatches(pending.issue.id)[0];
        if (!row) throw new Error("Fixture missing the read start recipe.");
        expect(one.board.getSession(sessionId)).toMatchObject({
          state: "pending",
          writes: false,
        });
        if (phase !== "reserved") {
          expect(one.board.claimBoardDispatch(row.id, "prior-boot")).toBe(true);
          if (phase === "unknown")
            expect(
              one.board.settleBoardDispatch(row.id, "sending", unconfirmedDispatch(sessionId)),
            ).toBe(true);
        }
        const pausedGateway = new FakeWorkers();
        engine = reopen(one, db, pausedGateway, true, true);
        await engine.recoverBoardDispatches();
        engine.board.setSessionState(first.mentionDispatches[0].sessionId, "complete", {
          ...one.meta,
          projectId: one.projectId,
        });
        await engine.idle();
        expect(pausedGateway.started).toEqual([]);
        expect(engine.board.getSession(sessionId)?.state).toBe(
          phase === "reserved" ? "pending" : "error",
        );
        if (phase === "reserved")
          expect(engine.board.getBoardDispatch(row.id)).toMatchObject({
            phase: "reserved",
            sendingBootId: null,
            outcome: null,
          });

        const resumedGateway = new FakeWorkers();
        engine = reopen({ ...one, engine }, db, resumedGateway, false, true);
        await engine.recoverBoardDispatches();
        await engine.idle();
        expect(resumedGateway.started.map((request) => request.sessionId)).toEqual(
          phase === "reserved" ? [sessionId] : [],
        );
        expect(engine.board.getBoardDispatch(row.id)).toMatchObject({
          phase: "settled",
          outcome: { status: phase === "reserved" ? "started" : "unknown" },
        });
      } finally {
        closeFixture(engine);
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it("holds reservations across unconnected startups and drains on gateway readiness", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cow-board-ready-"));
    const db = join(dir, "board.sqlite");
    const one = fixture(setup({ databasePath: db }));
    try {
      const { first, pending } = await twoSearchIssues(one);
      const id = pending.issue.id;
      const off = reopen(one, db, unconnectedWorkers);
      await off.recoverBoardDispatches();
      off.board.setSessionState(first.mentionDispatches[0].sessionId, "complete", {
        ...one.meta,
        projectId: one.projectId,
      });
      await off.idle();
      expect(off.board.listBoardDispatches(id)).toMatchObject([
        { phase: "reserved", outcome: null },
      ]);

      let ready = false;
      let signalReady = () => {};
      const gateway = Object.assign(new FakeWorkers(), {
        isReady: () => ready,
        onReady: (listener: () => void) => {
          signalReady = listener;
          return () => {
            signalReady = () => {};
          };
        },
      });
      const connected = reopen({ ...one, engine: off }, db, gateway);
      await connected.recoverBoardDispatches();
      expect(gateway.started).toEqual([]);
      ready = true;
      signalReady();
      await vi.waitFor(() =>
        expect(connected.board.listBoardDispatches(id)).toMatchObject([
          { phase: "settled", outcome: { status: "started" } },
        ]),
      );
      expect(gateway.started).toHaveLength(1);
      closeFixture(connected);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("fences event-driven draining until startup recovery has completed", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cow-board-startup-"));
    const db = join(dir, "board.sqlite");
    const one = fixture(setup({ databasePath: db }));
    try {
      const { first, pending } = await twoSearchIssues(one);
      const accepted = deferred();
      const held = deferred();
      const gateway = new FakeWorkers();
      const start = vi.spyOn(gateway, "start").mockImplementation(async () => {
        accepted.resolve();
        await held.promise;
      });
      const engine = reopen(one, db, gateway);
      engine.board.setSessionState(first.mentionDispatches[0].sessionId, "complete", {
        ...one.meta,
        projectId: one.projectId,
      });
      await Promise.resolve();
      await Promise.resolve();
      expect(start).not.toHaveBeenCalled();
      const startup = engine.recoverBoardDispatches();
      await accepted.promise;
      const again = engine.recoverBoardDispatches();
      expect(await recoverInterruptedBoardDispatches(engine.boardCalls)).toBe(true);
      await Promise.resolve();
      expect(engine.board.listBoardDispatches(pending.issue.id)).toMatchObject([
        { phase: "sending", outcome: null, sendingBootId: expect.any(String) },
      ]);
      held.resolve();
      await Promise.all([startup, again]);
      expect(engine.board.listBoardDispatches(pending.issue.id)).toMatchObject([
        { phase: "settled", outcome: { status: "started" } },
      ]);
      expect(engine.log.list({ types: ["session.start_unknown"] })).toHaveLength(0);
      expect(start).toHaveBeenCalledOnce();
      closeFixture(engine);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("does not allow a retried third queued directive to pass its first or second", async () => {
    const s = fixture();
    const { first, pending } = await twoSearchIssues(s);
    const path = `/issues/${pending.issue.id}/comments`;
    const firstPrompt = deferred();
    const tail = deferred();
    const original = s.workers.prompt.bind(s.workers);
    vi.spyOn(s.workers, "prompt").mockImplementationOnce(async (id, text) => {
      await original(id, text);
      firstPrompt.resolve();
      await tail.promise;
    });
    for (const word of ["one", "two", "three"]) {
      const value = await json(s.request(path, "POST", { body: `@search ${word}` }, word), 201);
      expect(value.mentionDispatches).toMatchObject([{ status: "pending" }]);
    }
    releaseSearch(s, first);
    await firstPrompt.promise;
    const retry = await json(s.request(path, "POST", { body: "@search three" }, "three"), 201);
    expect(retry.mentionDispatches).toMatchObject([{ status: "pending" }]);
    expect(s.workers.prompted.map(({ text }) => text)).toEqual(["@search one"]);
    tail.resolve();
    await s.engine.idle();
    expect(s.workers.prompted.map(({ text }) => text)).toEqual([
      "@search one",
      "@search two",
      "@search three",
    ]);
  });

  it("drains remaining session prompts when a keyed retry settles the earlier prompt", async () => {
    const s = fixture();
    const { first, pending } = await twoSearchIssues(s);
    const path = `/issues/${pending.issue.id}/comments`;
    const a = { body: "@search earlier" };
    const b = { body: "@search later" };
    const earlier = await json(s.request(path, "POST", a, "wake-earlier"), 201);
    const later = await json(s.request(path, "POST", b, "wake-later"), 201);
    const earlierId = s.board.listBoardDispatches(earlier.comment.id)[0]?.id;
    expect(earlierId).toBeDefined();
    const wait = vi.fn(async (ms: number) => {
      s.clock.advance(ms);
    });
    vi.spyOn(s.engine, "boardCalls", "get").mockReturnValue({
      ...s.engine.boardCalls,
      dispatchRetryDelay: wait,
    });
    const claim = s.board.claimBoardDispatch.bind(s.board);
    const hold = vi.spyOn(s.board, "claimBoardDispatch").mockImplementation((id, bootId) => {
      if (id === earlierId) throw new Error("Fixture reservation temporarily unavailable.");
      return claim(id, bootId);
    });
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    releaseSearch(s, first);
    await s.engine.idle();
    expect(wait.mock.calls.flat()).toEqual([20, 40, 20, 40]);
    expect(s.board.listBoardDispatches(later.comment.id)).toMatchObject([{ phase: "reserved" }]);
    expect(s.workers.prompted).toHaveLength(0);
    hold.mockRestore();
    const retried = await json(s.request(path, "POST", a, "wake-earlier"), 201);
    expect(retried.mentionDispatches).toMatchObject([{ status: "prompted" }]);
    expect(s.board.listBoardDispatches(later.comment.id)).toMatchObject([
      { phase: "settled", outcome: { status: "prompted" } },
    ]);
    expect(s.workers.prompted.map(({ text }) => text)).toEqual([a.body, b.body]);
  });

  it.each(["marker", "lookup"] as const)(
    "recovers a refused delegate start without replay when optional %s fails",
    async (failure) => {
      const dir = mkdtempSync(join(tmpdir(), "cow-refusal-recovery-"));
      const db = join(dir, "board.sqlite");
      const s = fixture(setup({ databasePath: db }));
      let engine = s.engine;
      try {
        const { first, pending } = await twoSearchIssues(s);
        const pendingWorkers = new FakeWorkers();
        engine = reopen(s, db, pendingWorkers);
        const staged = fixture({ ...s, engine, workers: pendingWorkers });
        engines.pop();
        const issue = staged.issue();
        const path = `/issues/${issue.id}`;
        const patch = { delegateId: s.workerId, description: "Refused fixture start." };
        const sent = await json(staged.request(path, "PATCH", patch));
        expect(sent.dispatch).toMatchObject({ status: "pending" });
        const row = staged.board
          .boardDispatchesToRecover()
          .find(({ sessionId }) => sessionId === sent.dispatch.sessionId);
        if (row === undefined) throw new Error("Missing reserved fixture start.");
        expect(staged.board.claimBoardDispatch(row.id, "previous-boot")).toBe(true);
        const meta = { ...s.meta, projectId: s.projectId, causedBy: row.postEventId };
        staged.engine.log.append({
          ...meta,
          type: "session.start_refused",
          payload: { issueId: issue.id, sessionId: row.sessionId },
        });
        if (failure === "lookup") {
          // The refusal already released the lease before the process exited.
          staged.board.setSessionState(row.sessionId, "error", meta);
          staged.board.finalizeSession(row.sessionId, meta);
        }
        const workers = new FakeWorkers();
        engine = reopen(staged, db, workers);
        const api = fixture({ ...s, engine, workers });
        engines.pop();
        const log = engine.log;
        const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
        if (failure === "marker") {
          const append = log.append.bind(log);
          vi.spyOn(log, "append").mockImplementation((event) => {
            if (event.type === "session.start_rejected") throw new Error("Fixture marker failure.");
            return append(event);
          });
        } else {
          const list = log.list.bind(log);
          vi.spyOn(log, "list").mockImplementation((query) => {
            if (query?.types?.includes("session.start_refused")) {
              throw new Error("Fixture lookup failure.");
            }
            return list(query);
          });
        }
        engine.board.setSessionState(first.mentionDispatches[0].sessionId, "complete", {
          ...s.meta,
          projectId: s.projectId,
        });
        await engine.recoverBoardDispatches();
        await engine.idle();
        expect(warn).toHaveBeenCalledOnce();
        expect(log.list({ types: ["session.start_rejected"] })).toEqual([]);
        expect(engine.board.getBoardDispatch(row.id)).toMatchObject({
          phase: "settled",
          outcome: { status: failure === "marker" ? "failed" : "unknown" },
        });
        expect(engine.board.getSession(row.sessionId)).toMatchObject({
          state: "error",
          finalizedAt: expect.any(String),
        });
        expect(engine.board.listBoardDispatches(pending.issue.id)).toMatchObject([
          { phase: "settled", outcome: { status: "started" } },
        ]);
        expect(workers.started.map(({ directive }) => directive)).toEqual(["@search queued"]);
        if (failure === "lookup") {
          expect(await json(api.request(path, "PATCH", patch))).not.toHaveProperty("dispatch");
          expect(workers.started).toHaveLength(1);
        } else {
          const proof = log.list({
            types: ["session.updated"],
            issueId: issue.id,
            sessionId: row.sessionId,
            causedBy: row.postEventId,
            latest: 1,
          })[0]?.line;
          expect(proof?.payload).toMatchObject({
            confirmedStartRefusal: true,
            state: { to: "error" },
          });
          const retry = await json(api.request(path, "PATCH", patch));
          expect(retry.dispatch).toMatchObject({
            status: "started",
            sessionId: expect.any(String),
          });
          expect(retry.dispatch.sessionId).not.toBe(row.sessionId);
          expect(workers.started.map(({ directive }) => directive)).toEqual([
            "@search queued",
            patch.description,
          ]);
        }
      } finally {
        if (engines.includes(engine)) closeFixture(engine);
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it.each(["exact Worker", "different attempt", "late Worker", "late canonical"] as const)(
    "retries a settled delegate prompt only with exact refusal evidence (%s)",
    async (proof) => {
      const dir = mkdtempSync(join(tmpdir(), "cow-prompt-refusal-recovery-"));
      const db = join(dir, "board.sqlite");
      const s = fixture(setup({ databasePath: db }));
      let engine = s.engine;
      try {
        const issue = s.issue({ description: "Fixture initial request." });
        const path = `/issues/${issue.id}`;
        await json(s.request(path, "PATCH", { delegateId: s.workerId }));
        await json(s.request(path, "PATCH", { delegateId: null }));
        const patch = { delegateId: s.workerId, description: "Fixture follow-up request." };
        const sent = await json(s.request(path, "PATCH", patch));
        expect(sent.dispatch).toMatchObject({ status: "prompted" });
        const sessionId = sent.dispatch.sessionId;
        const attempt = s.engine.log.list({
          projectId: s.projectId,
          issueId: issue.id,
          sessionId,
          types: ["session.prompt_attempted"],
          latest: 1,
        })[0]?.line;
        if (attempt === undefined) throw new Error("Missing authored fixture prompt.");
        const post = s.engine.log.append({
          ...s.meta,
          projectId: s.projectId,
          type: "session.directive_queued",
          payload: { issueId: issue.id, sessionId, directive: patch.description },
        });
        // Reconstruct the durable receipt left if the old process accepted
        // the queued prompt but exited before recording its acknowledgement.
        const row = s.board.reserveBoardDispatch({
          postId: post.id,
          postEventId: post.id,
          sessionId,
          roleId: "worker",
          source: "delegate",
          mentionId: null,
          recipe: { kind: "prompt", attemptId: attempt.id, queued: true },
        });
        expect(s.board.claimBoardDispatch(row.id, "previous-boot")).toBe(true);
        expect(s.workers.prompted).toHaveLength(1);
        const late = proof.startsWith("late");
        const refusal = {
          projectId: s.projectId,
          threadId: issue.threadId,
          actor: { kind: "worker", id: s.workerId } as const,
          trust: "relay" as const,
          type: proof === "late canonical" ? "session.prompt_rejected" : "session.prompt_refused",
          causedBy: proof === "different attempt" ? row.postEventId : attempt.id,
          payload: { issueId: issue.id, sessionId, reason: "repeated_failure" },
        } as const;
        if (!late) s.engine.log.append(refusal);
        const workers = new FakeWorkers();
        const gateway: WorkerGateway = workers;
        const prompt = vi.spyOn(gateway, "prompt");
        engine = reopen(s, db, workers);
        const api = fixture({ ...s, engine, workers });
        engines.pop();
        const list = engine.log.list.bind(engine.log);
        const lookup = late
          ? vi.spyOn(engine.log, "list").mockImplementation((query) => {
              if (query?.types?.includes("session.prompt_refused"))
                throw new Error("Fixture lookup failure.");
              return list(query);
            })
          : undefined;
        if (late) vi.spyOn(console, "warn").mockImplementation(() => undefined);
        await engine.recoverBoardDispatches();
        lookup?.mockRestore();
        expect(engine.board.getBoardDispatch(row.id)).toMatchObject({
          phase: "settled",
          outcome: { status: proof === "exact Worker" ? "failed" : "unknown" },
        });
        expect(prompt).not.toHaveBeenCalled();
        if (late) {
          expect(await json(api.request(path, "PATCH", patch))).not.toHaveProperty("dispatch");
          expect(prompt).not.toHaveBeenCalled();
          engine.log.append(refusal);
        }
        const retried = await json(api.request(path, "PATCH", patch));
        if (proof !== "different attempt") {
          expect(retried).toMatchObject({
            dispatch: { status: "prompted", sessionId: row.sessionId },
          });
          expect(prompt).toHaveBeenCalledOnce();
          const next = prompt.mock.calls[0]?.[2]?.attemptId;
          expect(next).toEqual(expect.any(String));
          expect(next).not.toBe(attempt.id);
        } else {
          expect(retried).not.toHaveProperty("dispatch");
          expect(prompt).not.toHaveBeenCalled();
        }
      } finally {
        if (engines.includes(engine)) closeFixture(engine);
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it("keeps requests and drain fenced while retrying durable inherited settlement", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cow-board-recovery-write-"));
    const db = join(dir, "board.sqlite");
    const s = fixture(setup({ databasePath: db }));
    try {
      const { first, pending } = await twoSearchIssues(s);
      const issue = s.issue();
      const oldPath = `/issues/${issue.id}/comments`;
      const oldBody = { body: "@worker inherited send" };
      vi.spyOn(console, "error").mockImplementation(() => undefined);
      vi.spyOn(s.board, "settleBoardDispatch").mockImplementationOnce(() => {
        throw new Error("Fixture interrupted after calling the old gateway.");
      });
      const old = await json(s.request(oldPath, "POST", oldBody, "inherited"), 201);
      const [before] = s.board.listBoardDispatches(old.comment.id);
      expect(before).toMatchObject({ phase: "sending", sendingBootId: expect.any(String) });

      const gateway = new FakeWorkers();
      const engine = reopen(s, db, gateway);
      const api = fixture({ ...s, engine, workers: gateway });
      engines.pop(); // reopen already registered the Engine
      const held = deferred();
      const backoff = deferred();
      vi.spyOn(engine, "boardCalls", "get").mockReturnValue({
        ...engine.boardCalls,
        dispatchRetryDelay: async (ms) => {
          s.clock.advance(ms);
          backoff.resolve();
          await held.promise;
        },
      });
      vi.spyOn(engine.board, "settleBoardDispatch").mockImplementationOnce(() => {
        throw new Error("First recovery write did not commit.");
      });
      const recovered = engine.recoverBoardDispatches();
      await backoff.promise;
      engine.board.setSessionState(first.mentionDispatches[0].sessionId, "complete", {
        ...s.meta,
        projectId: s.projectId,
      });
      const newIssue = await json(
        api.request(
          api.issues,
          "POST",
          {
            title: "Fresh request during recovery",
            description: "@worker new request",
          },
          "during-recovery",
        ),
        201,
      );
      expect(newIssue.mentionDispatches).toMatchObject([{ status: "pending" }]);
      const [fresh] = engine.board.listBoardDispatches(newIssue.issue.id);
      expect(fresh).toMatchObject({ phase: "reserved", sendingBootId: null });
      expect(engine.board.listBoardDispatches(pending.issue.id)).toMatchObject([
        { phase: "reserved" },
      ]);
      engine.addWorker(testRole("explore"));
      const target = api.issue();
      const explore = engine.board.getWorkerByRole("explore");
      if (explore === undefined) throw new Error("Missing delegate.");
      const patched = await json(
        api.request(`/issues/${target.id}`, "PATCH", {
          delegateId: explore.id,
          description: "Deferred PATCH",
        }),
      );
      expect(patched.dispatch).toMatchObject({ status: "pending" });
      expect(engine.board.boardDispatchesToRecover()).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            sessionId: patched.dispatch.sessionId,
            phase: "reserved",
            sendingBootId: null,
          }),
        ]),
      );
      expect(gateway.started).toEqual([]);
      held.resolve();
      await recovered;
      expect(engine.board.listBoardDispatches(old.comment.id)).toMatchObject([
        { phase: "settled", outcome: { status: "started" }, sendingBootId: before?.sendingBootId },
      ]);
      const [after] = engine.board.listBoardDispatches(newIssue.issue.id);
      expect(after).toMatchObject({ phase: "settled", sendingBootId: expect.any(String) });
      expect(after?.sendingBootId).not.toBe(before?.sendingBootId);
      expect(gateway.started.map(({ directive }) => directive)).toEqual([
        "@search queued",
        "@worker new request",
        "Deferred PATCH",
      ]);
      closeFixture(engine);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each([true, false])(
    "keeps startup gated after exhausted settlement retries (recovery succeeds: %s)",
    async (retry) => {
      const dir = mkdtempSync(join(tmpdir(), "cow-board-recovery-timer-"));
      const db = join(dir, "board.sqlite");
      const one = fixture(setup({ databasePath: db }));
      try {
        const { first, pending } = await twoSearchIssues(one);
        const other = one.issue();
        vi.spyOn(console, "error").mockImplementation(() => undefined);
        vi.spyOn(one.board, "settleBoardDispatch").mockImplementationOnce(() => {
          throw new Error("Fixture leaves an inherited durable send.");
        });
        const ghost = await json(
          one.request(`/issues/${other.id}/comments`, "POST", {
            body: "@worker previous boot",
          }),
          201,
        );
        const gateway = new FakeWorkers();
        const engine = reopen(one, db, gateway);
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        vi.spyOn(engine, "boardCalls", "get").mockReturnValue({
          ...engine.boardCalls,
          dispatchRetryDelay: async (ms) => {
            one.clock.advance(ms);
          },
        });
        const real = engine.board.settleBoardDispatch.bind(engine.board);
        const settle = vi.spyOn(engine.board, "settleBoardDispatch");
        let writes = 0;
        settle.mockImplementation((...args) => {
          if (++writes <= 4) throw new Error("Fixture settlement write unavailable.");
          return real(...args);
        });
        engine.board.setSessionState(first.mentionDispatches[0].sessionId, "complete", {
          ...one.meta,
          projectId: one.projectId,
        });
        await engine.recoverBoardDispatches();
        expect(writes).toBe(3);
        expect(engine.board.listBoardDispatches(ghost.comment.id)).toMatchObject([
          { phase: "sending" },
        ]);
        expect(engine.board.listBoardDispatches(pending.issue.id)).toMatchObject([
          { phase: "reserved" },
        ]);
        expect(gateway.started).toHaveLength(0);
        if (retry) {
          await vi.advanceTimersByTimeAsync(99);
          expect(writes).toBe(3);
          await vi.advanceTimersByTimeAsync(1);
          await engine.idle();
          expect(writes).toBeGreaterThan(4);
          expect(engine.board.listBoardDispatches(ghost.comment.id)).toMatchObject([
            { phase: "settled" },
          ]);
          expect(gateway.started.map(({ directive }) => directive)).toEqual(["@search queued"]);
        } else {
          closeFixture(engine);
          await vi.advanceTimersByTimeAsync(1000);
          expect(writes).toBe(3);
        }
      } finally {
        vi.useRealTimers();
        for (const engine of engines.splice(0)) engine.close();
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it("resumes immediate reserved starts after readiness drops during startup", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cow-board-mid-scan-ready-"));
    const db = join(dir, "board.sqlite");
    const one = fixture(setup({ databasePath: db }));
    try {
      one.engine.addWorker(testRole("search"));
      const issue = one.issue();
      vi.spyOn(one.engine, "boardCalls", "get").mockReturnValue({
        ...one.engine.boardCalls,
        dispatchRetryDelay: async (ms) => {
          one.clock.advance(ms);
        },
      });
      vi.spyOn(one.board, "claimBoardDispatch").mockImplementation(() => {
        throw new Error("Fixture retains both known-unsent reservations.");
      });
      vi.spyOn(console, "error").mockImplementation(() => undefined);
      const before = await json(
        one.request(`/issues/${issue.id}/comments`, "POST", {
          body: "@worker and @search later",
        }),
        201,
      );
      expect(one.board.listBoardDispatches(before.comment.id)).toMatchObject([
        { phase: "reserved", recipe: { waits: false } },
        { phase: "reserved", recipe: { waits: false } },
      ]);

      let ready = true;
      let notify = () => {};
      const gateway = Object.assign(new FakeWorkers(), {
        isReady: () => ready,
        onReady: (listener: () => void) => {
          notify = listener;
          return () => {
            notify = () => {};
          };
        },
      });
      const start = gateway.start.bind(gateway);
      vi.spyOn(gateway, "start").mockImplementationOnce(async (request) => {
        await start(request);
        ready = false;
      });
      const engine = reopen(one, db, gateway);
      await engine.recoverBoardDispatches();
      expect(gateway.started.map(({ role }) => role)).toEqual(["worker"]);
      expect(engine.board.listBoardDispatches(before.comment.id)).toMatchObject([
        { phase: "settled" },
        { phase: "reserved" },
      ]);
      ready = true;
      notify();
      await engine.recoverBoardDispatches();
      expect(gateway.started.map(({ role }) => role)).toEqual(["worker", "search"]);
      closeFixture(engine);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects a second Engine for one SQLite file and releases on close and process death", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cow-engine-lease-"));
    const db = join(dir, "board.sqlite");
    const one = fixture(setup({ databasePath: db }));
    try {
      expect(() => setup({ databasePath: db })).toThrow("already open by another COW Engine");
      closeFixture(one.engine);
      // A real competing process takes the same OS-backed SQLite reservation.
      // It needs neither a TypeScript loader nor the app's data schema to hold
      // the sidecar. The Engine under test must reject while it owns the lease
      // and reopen the existing board after the OS releases it on exit.
      const child = spawn(
        process.execPath,
        [
          "-e",
          `const Database = require("better-sqlite3");
          const lease = new Database(process.argv[1], { timeout: 0, fileMustExist: true });
          lease.exec("BEGIN IMMEDIATE");
          process.on("message", () => {});
          process.send("fixture lease held");`,
          `${db}.engine-lock.sqlite`,
        ],
        { cwd: process.cwd(), stdio: ["ignore", "ignore", "pipe", "ipc"] },
      );
      const exited = once(child, "exit");
      let stderr = "";
      child.stderr?.setEncoding("utf8").on("data", (chunk: string) => {
        stderr += chunk;
      });
      try {
        const [ready] = await Promise.race([
          once(child, "message"),
          exited.then(([code, signal]) => {
            throw new Error(
              `Fixture lease process exited before readiness (${code ?? signal}): ${stderr}`,
            );
          }),
        ]);
        expect(ready).toBe("fixture lease held");
        expect(() => setup({ databasePath: db })).toThrow("already open by another COW Engine");
      } finally {
        child.kill("SIGKILL");
        await exited;
      }
      const quiet = scriptedModel([]).model;
      const survivor = new Engine({
        databasePath: db,
        models: { coordinator: { model: quiet }, orchestrator: { model: quiet } },
        defaults: { coordinator: "coordinator", orchestrator: "orchestrator" },
        repo: one.repo,
      });
      expect(survivor.board.getProject(one.projectId)).toBeDefined();
      survivor.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("retries a transient rolled-back send claim with bounded fake-clock backoff", async () => {
    const s = fixture();
    const issue = s.issue();
    const path = `/issues/${issue.id}/comments`;
    const elapsed = s.clock.now();
    const wait = vi.fn(async (ms: number) => {
      s.clock.advance(ms);
    });
    vi.spyOn(s.engine, "boardCalls", "get").mockReturnValue({
      ...s.engine.boardCalls,
      dispatchRetryDelay: wait,
    });
    const realClaim = s.board.claimBoardDispatch.bind(s.board);
    vi.spyOn(s.board, "claimBoardDispatch")
      .mockImplementationOnce((id, bootId) => {
        realClaim(id, bootId);
        throw new Error("Transient rollback of the first claim.");
      })
      .mockImplementationOnce(() => {
        throw new Error("Transient second claim.");
      });
    const posted = await json(
      s.request(path, "POST", { body: "@worker retry safely" }, "claim"),
      201,
    );
    expect(posted.mentionDispatches).toMatchObject([{ status: "started" }]);
    expect(wait.mock.calls.flat()).toEqual([20, 40]);
    expect(s.clock.now() - elapsed).toBe(60);
    expect(s.workers.started).toHaveLength(1);
  });

  it("does not retry or call the port when a claim error followed a committed send barrier", async () => {
    const s = fixture();
    const issue = s.issue();
    const path = `/issues/${issue.id}/comments`;
    const content = { body: "@worker do not resend." };
    const realClaim = s.board.claimBoardDispatch.bind(s.board);
    const realTx = s.engine.log.transaction.bind(s.engine.log);
    let interrupted = false;
    const delay = vi.fn(async () => {});
    vi.spyOn(s.engine, "boardCalls", "get").mockReturnValue({
      ...s.engine.boardCalls,
      dispatchRetryDelay: delay,
    });
    const claim = vi.spyOn(s.board, "claimBoardDispatch").mockImplementationOnce((id, bootId) => {
      interrupted = realClaim(id, bootId);
      return interrupted;
    });
    vi.spyOn(s.engine.log, "transaction").mockImplementation((fn) => {
      const result = realTx(fn);
      if (interrupted) {
        interrupted = false;
        throw new Error("The send barrier committed, but its acknowledgement was lost.");
      }
      return result;
    });
    const result = await json(s.request(path, "POST", content, "uncertain-claim"), 201);
    expect(result.mentionDispatches).toMatchObject([{ status: "unknown" }]);
    expect(s.board.listBoardDispatches(result.comment.id)).toMatchObject([{ phase: "sending" }]);
    expect(await json(s.request(path, "POST", content, "uncertain-claim"), 201)).toEqual(result);
    expect(claim).toHaveBeenCalledOnce();
    expect(delay).not.toHaveBeenCalled();
    expect(s.workers.started).toEqual([]);
  });

  it.each(["start", "prompt"] as const)(
    "refuses a claimed %s when the third matching failure arrives during claim",
    async (kind) => {
      const dir = mkdtempSync(join(tmpdir(), "cow-board-claim-recheck-"));
      const databasePath = join(dir, "board.sqlite");
      const s = fixture(setup({ databasePath }));
      try {
        const issue = s.issue();
        const path = `/issues/${issue.id}/comments`;
        if (kind === "prompt")
          await json(s.request(path, "POST", { body: "@worker fixture first" }), 201);
        const start = vi.spyOn(s.workers, "start");
        const prompt = vi.spyOn(s.workers, "prompt");
        const directive = "@worker fixture latest";
        const reserve = s.board.reserveBoardDispatch.bind(s.board);
        const claim = s.board.claimBoardDispatch.bind(s.board);
        const settle = s.board.settleBoardDispatch.bind(s.board);
        let sample: { issueId: string; sessionId: string; fingerprint: string; key: string };
        const recordSample = () =>
          s.engine.log.append({
            ...s.meta,
            projectId: s.projectId,
            type: "session.failure_sample",
            payload: sample,
          });
        vi.spyOn(s.board, "reserveBoardDispatch").mockImplementationOnce((input) => {
          const row = reserve(input);
          const session = s.board.getSession(row.sessionId);
          if (row.recipe.kind !== kind || session === undefined)
            throw new Error("Missing exact fixture dispatch");
          const fingerprint = callFingerprint(
            s.engine.log,
            s.projectId,
            issue.id,
            session.roleId,
            session.model,
            session.effort,
            directive,
          );
          if (fingerprint === undefined) throw new Error("Missing fixture fingerprint");
          sample = {
            issueId: issue.id,
            sessionId: row.sessionId,
            fingerprint,
            key: "model:provider",
          };
          recordSample();
          recordSample();
          return row;
        });
        vi.spyOn(s.board, "claimBoardDispatch").mockImplementationOnce((id, bootId) => {
          const claimed = claim(id, bootId);
          if (claimed) recordSample();
          return claimed;
        });
        vi.spyOn(s.board, "settleBoardDispatch").mockImplementation((id, phase, outcome) => {
          if (phase === "sending")
            throw new Error("Fixture interruption before receipt settlement");
          return settle(id, phase, outcome);
        });
        vi.spyOn(console, "error").mockImplementation(() => undefined);
        const result = await json(s.request(path, "POST", { body: directive }), 201);
        expect(start).not.toHaveBeenCalled();
        expect(prompt).not.toHaveBeenCalled();
        expect(s.board.listBoardDispatches(result.comment.id)).toMatchObject([
          { phase: "sending" },
        ]);
        expect(
          s.engine.log.list({
            types: [kind === "start" ? "session.start_refused" : "session.prompt_refused"],
          }),
        ).toHaveLength(1);
        const workers = new FakeWorkers();
        const engine = reopen(s, databasePath, workers);
        await engine.recoverBoardDispatches();
        expect(engine.board.listBoardDispatches(result.comment.id)).toMatchObject([
          { phase: "settled", outcome: { status: "failed" } },
        ]);
        expect(workers.started).toHaveLength(0);
        expect(workers.prompted).toHaveLength(0);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it("recovers a repeated-failure refusal as unsent and never resends an ambiguous transmission", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cow-board-repeated-recovery-"));
    const databasePath = join(dir, "board.sqlite");
    const s = fixture(setup({ databasePath }));
    try {
      const { first, pending } = await twoSearchIssues(s);
      const [reservation] = s.board.listBoardDispatches(pending.issue.id);
      if (reservation?.recipe.kind !== "start") throw new Error("Missing fixture reservation");
      const request = reservation.recipe.request;
      const fingerprint = callFingerprint(
        s.engine.log,
        s.projectId,
        pending.issue.id,
        request.role,
        request.model,
        request.effort,
        "@search queued",
      );
      expect(fingerprint).toEqual(expect.any(String));
      const scopes = { ...s.meta, projectId: s.projectId };
      for (let index = 0; index < 3; index++)
        s.engine.log.append({
          ...scopes,
          type: "session.failure_sample",
          payload: {
            sessionId: reservation.sessionId,
            issueId: pending.issue.id,
            fingerprint,
            key: "model:provider",
          },
        });
      const other = s.issue();
      const refusedIssue = s.issue();
      const start = s.workers.start.bind(s.workers);
      const send = vi.spyOn(s.workers, "start").mockImplementation(async (request) => {
        if (request.issueId === other.id) throw new Error("Fixture lost response");
        if (request.issueId === refusedIssue.id) throw new WorkerStartRejected();
        return start(request);
      });
      vi.spyOn(console, "error").mockImplementation(() => undefined);
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      const append = s.engine.log.append.bind(s.engine.log);
      vi.spyOn(s.engine.log, "append").mockImplementation((event) => {
        if (event.type === "session.start_refused") throw new Error("Private synthetic detail");
        return append(event);
      });
      const settle = s.board.settleBoardDispatch.bind(s.board);
      // This interruption leaves the other request durably in flight.
      // The queued repetition has not entered the send phase.
      vi.spyOn(s.board, "settleBoardDispatch").mockImplementation((id, phase, outcome) => {
        if (phase === "sending") throw new Error("Fixture lost acknowledgement after send");
        return settle(id, phase, outcome);
      });
      const ambiguous = await json(
        s.request(`/issues/${other.id}/comments`, "POST", {
          body: "@worker ambiguous fixture",
        }),
        201,
      );
      const refused = await json(
        s.request(`/issues/${refusedIssue.id}/comments`, "POST", {
          body: "@worker definitively refused fixture",
        }),
        201,
      );
      expect(send).toHaveBeenCalledTimes(2);
      expect(s.board.listSessions(refusedIssue.id)[0]).toMatchObject({
        state: "error",
        writes: true,
        branch: expect.any(String),
        finalizedAt: expect.any(String),
      });
      expect(warn).toHaveBeenCalledExactlyOnceWith(
        "The engine could not record the Worker start refusal.",
      );
      expect(s.board.listBoardDispatches(refused.comment.id)).toMatchObject([{ phase: "sending" }]);
      expect(s.board.listBoardDispatches(ambiguous.comment.id)).toMatchObject([
        { phase: "sending" },
      ]);
      expect(s.board.listBoardDispatches(pending.issue.id)).toMatchObject([{ phase: "reserved" }]);
      const workers = new FakeWorkers();
      const engine = reopen(s, databasePath, workers);
      engine.board.setSessionState(first.mentionDispatches[0].sessionId, "complete", scopes);
      await engine.recoverBoardDispatches();
      expect(engine.board.listBoardDispatches(pending.issue.id)).toMatchObject([
        {
          phase: "settled",
          outcome: {
            status: "failed",
            error: { code: "conflict", message: expect.stringContaining("repeatedly failed") },
          },
        },
      ]);
      expect(engine.board.listBoardDispatches(ambiguous.comment.id)).toMatchObject([
        { phase: "settled", outcome: { status: "unknown" } },
      ]);
      expect(engine.board.listBoardDispatches(refused.comment.id)).toMatchObject([
        { phase: "settled", outcome: { status: "failed" } },
      ]);
      expect(workers.started).toHaveLength(0);
      expect(workers.prompted).toHaveLength(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each(["restart", "live"] as const)(
    "retries the same delegate PATCH after a definitive start refusal recovered through %s",
    async (mode) => {
      const dir = mkdtempSync(join(tmpdir(), "cow-delegate-start-retry-"));
      const databasePath = join(dir, "board.sqlite");
      const s = fixture(setup({ databasePath }));
      try {
        const input = { delegateId: s.workerId };
        const gateway = vi
          .spyOn(s.workers, "start")
          .mockRejectedValueOnce(new WorkerStartRejected());
        const append = s.engine.log.append.bind(s.engine.log);
        let refuseRetryMarker = true;
        vi.spyOn(s.engine.log, "append").mockImplementation((event) => {
          if (refuseRetryMarker && event.type === "session.start_rejected")
            throw new Error("Private synthetic retry marker failure");
          return append(event);
        });
        vi.spyOn(console, "warn").mockImplementation(() => undefined);
        vi.spyOn(console, "error").mockImplementation(() => undefined);
        if (mode === "restart")
          vi.spyOn(s.board, "settleBoardDispatch").mockImplementationOnce(() => {
            throw new Error("Synthetic crash after causal state committed");
          });
        const { issue } = await json(
          s.request(s.issues, "POST", {
            ...input,
            title: "Delegated fixture",
            description: "Fixture delegated directive.",
          }),
          201,
        );
        const path = `/issues/${issue.id}`;
        const failed = s.board.listSessions(issue.id)[0];
        if (failed === undefined) throw new Error("Missing refused session");
        expect(failed).toMatchObject({ state: "error", finalizedAt: expect.any(String) });
        expect(
          s.engine.log.list({
            projectId: s.projectId,
            sessionId: failed.id,
            types: ["session.start_rejected"],
          }),
        ).toHaveLength(0);
        expect(
          s.engine.log
            .list({
              projectId: s.projectId,
              sessionId: failed.id,
              types: ["session.updated"],
            })
            .some(({ line }) => line.payload.confirmedStartRefusal === true),
        ).toBe(true);

        let current = s.engine;
        let request = s.request;
        const workers = new FakeWorkers();
        if (mode === "restart") {
          current = reopen(s, databasePath, workers);
          await current.recoverBoardDispatches();
          await current.recoverBoardDispatches();
          expect(workers.started).toHaveLength(0);
          const api = createApi(current, {
            tokens: [{ token: "board-test", personId: s.ownerId }],
          });
          request = (path, method = "GET", body) =>
            api.request(`/api${path}`, {
              method,
              headers: { Authorization: "Bearer board-test" },
              ...(body === undefined ? {} : { body: JSON.stringify(body) }),
            });
        }
        refuseRetryMarker = false;
        const reply = await json(request(path, "PATCH", input), 200);
        expect(reply.dispatch).toMatchObject({ status: "started" });
        expect(current.board.listSessions(issue.id)).toHaveLength(2);
        if (mode === "restart") expect(workers.started).toHaveLength(1);
        else expect(gateway).toHaveBeenCalledTimes(2);
        expect(
          current.log.list({
            projectId: s.projectId,
            sessionId: failed.id,
            types: ["session.start_rejected"],
          }),
        ).toHaveLength(1);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it("uses the same FIFO after restart for mentions and worker_call and releases their queued prompts once", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cow-board-drain-"));
    const databasePath = join(dir, "board.sqlite");
    const s = fixture(setup({ databasePath }));
    const freshWorkers = new FakeWorkers();
    try {
      s.engine.addWorker(
        testRole("search", {
          limits: { maxRunMinutes: 30, maxSteps: 20, maxConcurrent: 1 },
        }),
      );
      const first = await json(
        s.request(s.issues, "POST", {
          title: "First",
          description: "@search first",
        }),
        201,
      );
      const { thread, call } = await openThread(s);
      const direct = s.issue({ title: "Direct", threadId: thread.id });
      const invoked = await ok(s, call, "worker_call", {
        issueId: direct.id,
        role: "search",
        directive: "Call directly.",
        reason: "Check work",
      });
      expect(invoked).toMatchObject({ queued: true });
      const next = await json(
        s.request(s.issues, "POST", {
          title: "Mention",
          description: "@search third",
        }),
        201,
      );
      expect(next.mentionDispatches).toMatchObject([{ status: "pending" }]);
      await ok(s, call, "worker_call", {
        issueId: direct.id,
        role: "search",
        directive: "Direct follow-up.",
        reason: "Refine work",
      });
      const mentionInput = { body: "@search follow-up" };
      const mentionPath = `/issues/${direct.id}/comments`;
      const pending = await json(
        s.request(mentionPath, "POST", mentionInput, "pending-follow"),
        201,
      );
      expect(pending.mentionDispatches).toMatchObject([{ status: "pending" }]);
      expect(
        await json(s.request(mentionPath, "POST", mentionInput, "pending-follow"), 201),
      ).toEqual(pending);
      expect(s.workers.prompted).toHaveLength(0);

      s.engine.close();
      engines.splice(engines.indexOf(s.engine), 1);
      s.clock.advance(1000);
      const quiet = scriptedModel([]).model;
      const engine = new Engine({
        databasePath,
        workers: freshWorkers,
        repo: s.repo,
        clock: s.clock,
        random: counterRandom(),
        models: { coordinator: { model: quiet }, orchestrator: { model: quiet } },
        defaults: { coordinator: "coordinator", orchestrator: "orchestrator" },
      });
      const restarted = fixture({ ...s, engine, workers: freshWorkers });
      // Release a persisted slot before invoking normal startup recovery.
      engine.board.setSessionState(first.mentionDispatches[0].sessionId, "complete", {
        ...s.meta,
        projectId: s.projectId,
      });
      await engine.recoverBoardDispatches();
      expect(freshWorkers.started.map(({ directive }) => directive)).toEqual(["Call directly."]);
      expect(freshWorkers.prompted.map(({ text }) => text)).toEqual([
        "Direct follow-up.",
        "@search follow-up",
      ]);
      expect(
        await json(restarted.request(mentionPath, "POST", mentionInput, "pending-follow"), 201),
      ).toMatchObject({
        mentionDispatches: [{ status: "prompted" }],
      });
      engine.board.setSessionState(String(invoked.sessionId), "complete", {
        ...s.meta,
        projectId: s.projectId,
      });
      await engine.idle();
      await engine.recoverBoardDispatches();
      expect(freshWorkers.started.map(({ directive }) => directive)).toEqual([
        "Call directly.",
        "@search third",
      ]);
      expect(freshWorkers.prompted).toHaveLength(2);
      engine.close();
      engines.splice(engines.indexOf(engine), 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("dispatches Orchestrator posts using its own thread and the tool's durable request key", async () => {
    const s = fixture();
    const { thread, call } = await openThread(s);
    const draft = {
      title: "Sample",
      description: "Review @worker @WORKER.",
      idempotencyKey: "issue-1",
    };
    const created = await ok(s, call, "issue_save", draft);
    expect(created).toMatchObject({
      threadId: thread.id,
      mentionDispatches: [{ status: "started" }],
    });
    expect(await ok(s, call, "issue_save", draft)).toEqual(created);
    const issueId = String(created.id);
    const follow = {
      issueId,
      body: "Check the new requirement @WORKER.",
      idempotencyKey: "comment-1",
    };
    const comment = await ok(s, call, "comment_save", follow);
    expect(await ok(s, call, "comment_save", follow)).toEqual(comment);
    expect(comment).toMatchObject({ mentionDispatches: [{ status: "prompted" }] });
    expect(s.workers.started).toHaveLength(1);
    expect(s.workers.prompted).toHaveLength(1);
    expect(s.board.listComments(issueId)).toMatchObject([{ authorId: call.agent.id }]);
    const edited = await ok(s, call, "issue_save", {
      id: issueId,
      description: "@worker again",
      idempotencyKey: "issue-edit",
    });
    expect(edited).not.toHaveProperty("mentionDispatches");
    expect(s.workers.prompted).toHaveLength(1);
  });

  it("records Worker-written mentions and a project member notification without dispatching", async () => {
    const s = fixture();
    const meta = { ...s.meta, actor: { kind: "worker", id: s.workerId }, trust: "relay" } as const;
    const issue = s.issue({ description: "See @worker @JANE." }, meta);
    const comment = s.board.addComment({ issueId: issue.id, body: "Ask @Worker or @jane." }, meta);
    const mentions = s.board.listMentions(issue.id);
    expect(mentions).toMatchObject([
      { commentId: null, actorId: s.workerId, sessionId: null },
      { commentId: null, actorId: s.ownerId, sessionId: null },
      { commentId: comment.id, actorId: s.workerId, sessionId: null },
      { commentId: comment.id, actorId: s.ownerId, sessionId: null },
    ]);
    expect(s.workers.started).toEqual([]);
    expect(s.workers.prompted).toEqual([]);
    expect(diagnostics(s)).toEqual([]);
  });

  it("records a Worker comment's per-actor mentions only once even through both paths", () => {
    const s = fixture();
    const project = s.board.getProject(s.projectId);
    if (project === undefined) throw new Error("Missing fixture project");
    const issue = s.issue();
    const meta = { ...s.meta, actor: { kind: "worker", id: s.workerId }, trust: "relay" } as const;
    const comment = s.board.addComment(
      { issueId: issue.id, body: "@worker @WORKER and @Jane" },
      meta,
    );
    const result = s.engine.preparePostMentions(project, issue, comment.body, comment.id, meta);
    expect(result.provisional).toEqual([]);
    expect(s.board.listMentions(issue.id)).toMatchObject([
      { actorId: s.workerId },
      { actorId: s.ownerId },
    ]);
    expect(s.engine.log.list({ types: ["issue.mentions_recorded"] })).toHaveLength(1);
    expect(s.workers.started).toEqual([]);
  });

  it("replays a legacy issue_save receipt without recreating an issue or dispatching a new mention", async () => {
    const s = fixture();
    const { thread, call } = await openThread(s);
    const input = { title: "Older issue", description: "This used to be plain @worker." };
    const old = s.issue({ ...input, threadId: thread.id });
    const snapshot = { id: old.id, original: true };
    const hash = createHash("sha256").update(canonicalJson(input)).digest("hex");
    s.board.saveIdempotent(call.agent.id, "issue_save", "legacy", hash, { data: snapshot });
    expect(await ok(s, call, "issue_save", { ...input, idempotencyKey: "legacy" })).toEqual(
      snapshot,
    );
    expect(
      await fails(s, call, "issue_save", {
        ...input,
        description: "Changed @worker",
        idempotencyKey: "legacy",
      }),
    ).toMatchObject({ code: "conflict" });
    expect(s.board.listIssues(s.projectId)).toHaveLength(1);
    expect(s.workers.started).toEqual([]);
  });

  it("tells the Orchestrator that only creating a description can dispatch Worker mentions", () => {
    expect(TOOL_DESCRIPTIONS.issue_save).toContain("When creating an issue, @role");
    expect(TOOL_DESCRIPTIONS.issue_save).toContain("Editing the description does not dispatch.");
  });

  it("does not dispatch from edited text or code-only posts", async () => {
    const s = fixture();
    const created = await json(
      s.request(s.issues, "POST", {
        title: "@worker is only in the title",
        description: "`@worker` and a@worker and \n\n    @worker",
      }),
      201,
    );
    const issueId = created.issue.id;
    const comments = `/issues/${issueId}/comments`;
    const reply = await json(s.request(comments, "POST", { body: " ```\n@worker\n```" }), 201);
    expect(created).not.toHaveProperty("mentionDispatches");
    expect(reply).not.toHaveProperty("mentionDispatches");
    await json(s.request(`/comments/${reply.comment.id}`, "PATCH", { body: "Now @worker" }));
    await json(s.request(`/issues/${issueId}`, "PATCH", { description: "Changed to @worker" }));
    expect(s.workers.started).toEqual([]);
    expect(s.workers.prompted).toEqual([]);
    expect(s.board.listMentions(issueId)).toEqual([]);
  });

  it.each(["failed", "unknown", "denied"] as const)(
    "stores the comment and safely reports %s Worker calls",
    async (status) => {
      const s = fixture();
      const issue = s.issue({ statusId: "todo" });
      if (status === "failed") s.workers.failNext = true;
      if (status === "unknown")
        vi.spyOn(s.workers, "start").mockRejectedValueOnce(new Error("Raw internal exception"));
      if (status === "denied")
        vi.spyOn(s.board, "addActivity").mockImplementationOnce(() => {
          throw new ToolFailure("limit", "Internal reservation details");
        });
      const response = await json(
        s.request(`/issues/${issue.id}/comments`, "POST", { body: "Please @worker." }, "recorded"),
        201,
      );
      expect(response).toMatchObject({
        comment: { body: "Please @worker." },
        mentionDispatches: [{ status, error: { code: expect.any(String) } }],
      });
      expect(JSON.stringify(response)).not.toMatch(/Raw internal|Internal reservation/);
      expect(diagnostics(s)).toMatchObject(response.mentionDispatches);
      expect(JSON.stringify(diagnostics(s))).not.toMatch(/Raw internal|Internal reservation/);
      expect(s.board.getIssue(issue.id)).toMatchObject({ statusId: "todo" });
      expect(s.board.listComments(issue.id)).toHaveLength(1);
      expect(s.board.listSessions(issue.id)).toHaveLength(status === "denied" ? 0 : 1);
      if (status === "denied") {
        expect(s.board.getIssue(issue.id)?.branch).toBeNull();
        expect(s.engine.log.list({ types: ["session.created"] })).toEqual([]);
        expect(s.board.listMentions(issue.id)).toMatchObject([{ sessionId: null }]);
      }
    },
  );

  it.each(["failed", "unknown"] as const)(
    "reports %s prompts and never resends the same post",
    async (status) => {
      const s = fixture();
      const issue = s.issue();
      const path = `/issues/${issue.id}/comments`;
      await json(s.request(path, "POST", { body: "Get started @worker" }), 201);
      const prompt = vi
        .spyOn(s.workers, "prompt")
        .mockRejectedValueOnce(
          status === "failed" ? new WorkerPromptRejected() : new Error("Raw transport failure"),
        );
      const follow = { body: "@worker check the follow up" };
      const response = await json(s.request(path, "POST", follow, "follow"), 201);
      expect(response.mentionDispatches).toMatchObject([{ status }]);
      expect(JSON.stringify(response)).not.toContain("Raw transport failure");
      expect(await json(s.request(path, "POST", follow, "follow"), 201)).toEqual(response);
      expect(prompt).toHaveBeenCalledOnce();
      expect(s.board.listSessions(issue.id)).toHaveLength(1);
    },
  );

  it("reports a typed missing-runtime refusal as failed, not an unknown or buffered success", async () => {
    const s = fixture();
    const issue = s.issue();
    const path = `/issues/${issue.id}/comments`;
    await json(s.request(path, "POST", { body: "@worker initial task" }), 201);
    const gateway = vi
      .spyOn(s.workers, "prompt")
      .mockRejectedValueOnce(new WorkerPromptRejected("conflict"));
    const result = await json(s.request(path, "POST", { body: "@worker follow-up" }), 201);
    expect(result.mentionDispatches).toMatchObject([
      { status: "failed", error: { code: "conflict" } },
    ]);
    expect(gateway).toHaveBeenCalledWith(expect.any(String), "@worker follow-up", {
      requireRuntime: true,
      attemptId: expect.any(String),
      fingerprint: expect.stringMatching(/^[0-9a-f]{64}$/u),
    });
  });

  it("leaves queued starts in backlog until the first real Worker activity, using the current team's started status", async () => {
    const s = fixture();
    // The fixture role has two slots; keep both occupied.
    s.session(s.issue().id, "active");
    s.session(s.issue().id, "pending");
    const team = s.board.createTeam(
      { projectId: s.projectId, key: "ALT", name: "Second team" },
      s.meta,
    );
    const todo = s.board.statusOfType(s.projectId, "unstarted", team.id);
    const started = s.board.statusOfType(s.projectId, "started", team.id);
    const result = await json(
      s.request(s.issues, "POST", {
        title: "Queued",
        description: "@worker",
        teamId: team.id,
        statusId: todo?.id,
      }),
      201,
    );
    expect(result).toMatchObject({
      issue: { statusId: todo?.id },
      mentionDispatches: [{ status: "pending" }],
    });
    expect(s.workers.started).toEqual([]);
    const sessionId = result.mentionDispatches[0].sessionId;
    s.engine.log.transaction(() => {
      s.activity(sessionId);
      s.board.setSessionState(sessionId, "active", { ...s.meta, projectId: s.projectId });
    });
    expect(s.board.getIssue(result.issue.id)).toMatchObject({ statusId: started?.id });
  });

  it.each(["mention", "delegate", "worker_call"] as const)(
    "enforces the exact role directive length boundary for %s without leaking rejected text",
    async (source) => {
      const s = fixture();
      const worker = s.engine.addWorker(
        testRole("search", {
          limits: { maxRunMinutes: 10, maxSteps: 10, maxConcurrent: 3, maxDirectiveChars: 8 },
        }),
      );
      const { thread, call } = await openThread(s);
      const tooLong =
        source === "mention" ? "@search private fixture body" : "private fixture body";
      const error = {
        code: "limit",
        message:
          source === "mention"
            ? "The Worker call exceeds a configured limit."
            : "The directive exceeds the role's configured length limit.",
      };
      const requestStart = async (directive: string, tooLong: boolean) => {
        if (source === "delegate") {
          const result = await json(
            s.request(s.issues, "POST", {
              title: "Delegated issue",
              description: directive,
              delegateId: worker.id,
            }),
            tooLong ? 429 : 201,
          );
          return tooLong ? result.error : result.dispatch;
        }
        const issue = s.issue({ threadId: thread.id });
        if (source === "worker_call") {
          const input = {
            issueId: issue.id,
            role: "search",
            directive,
            reason: "Verify the configured length limit.",
          };
          if (!tooLong) return ok(s, call, "worker_call", input);
          const denial = await fails(s, call, "worker_call", input);
          expect(s.board.listSessions(issue.id)).toEqual([]);
          return denial;
        }
        const result = await json(
          s.request(`/issues/${issue.id}/comments`, "POST", { body: directive }),
          201,
        );
        const seen = result.mentionDispatches[0];
        if (!tooLong) return seen;
        expect(seen).toMatchObject({ status: "denied" });
        expect(s.board.listSessions(issue.id)).toEqual([]);
        return seen.error;
      };

      const denial = await requestStart(tooLong, true);
      expect(denial).toMatchObject(error);
      expect(JSON.stringify(denial)).not.toContain("private fixture body");
      expect(s.workers.started).toEqual([]);
      expect(s.workers.prompted).toEqual([]);

      const atLimit = source === "mention" ? "@search!" : "12345678";
      const belowLimit = source === "mention" ? "@search" : "1234567";
      for (const directive of [atLimit, belowLimit]) {
        const accepted = await requestStart(directive, false);
        expect(accepted).toMatchObject({ sessionId: expect.any(String) });
      }
      expect(s.workers.started.map(({ directive }) => directive)).toEqual([atLimit, belowLimit]);
    },
  );

  it.each(["complete", "awaitingInput", "error", "canceled"] as const)(
    "only a first response advances a pending session to Started (%s)",
    (state) => {
      const s = fixture();
      const issue = s.issue({ statusId: "todo" });
      const session = s.session(issue.id, "pending");
      if (state === "complete")
        s.board.addActivity({
          sessionId: session.id,
          authorId: s.workerId,
          type: "response",
          body: { status: "done", summary: "Verified." },
        });
      s.board.setSessionState(session.id, state, { ...s.meta, projectId: s.projectId });
      expect(s.board.getIssue(issue.id)?.statusId).toBe(
        state === "complete" || state === "awaitingInput" ? "in_progress" : "todo",
      );
    },
  );

  it("does not advance again after activation and a person manually moves the issue to Todo", async () => {
    const s = fixture();
    const issue = s.issue();
    vi.spyOn(s.workers, "start").mockImplementationOnce(async (request) => {
      s.activity(request.sessionId);
      s.board.setSessionState(request.sessionId, "active", { ...s.meta, projectId: s.projectId });
      expect(s.board.getIssue(issue.id)?.statusId).toBe("in_progress");
      s.board.updateIssue(issue.id, { statusId: "todo" }, s.meta);
    });
    await json(s.request(`/issues/${issue.id}/comments`, "POST", { body: "@worker" }), 201);
    expect(s.board.getIssue(issue.id)?.statusId).toBe("todo");
  });

  it("does not borrow a concurrent request's revision when creating a previously absent PR link", async () => {
    const s = fixture();
    const { thread, call } = await openThread(s);
    const repo = "acme/app";
    const branch = "cow/ship";
    const issue = s.issue({ threadId: thread.id, statusId: "in_progress" });
    const change = { ...s.meta, threadId: thread.id };
    s.board.updateIssue(issue.id, { branch }, change);
    const input = { repo, pr: 1, issueId: issue.id, relation: "closes" };
    const reading = deferred();
    const held = deferred();
    const original = fakePullStatus(repo, 1, { headRef: branch });
    vi.spyOn(s.repo, "pullRequestStatus")
      .mockResolvedValue(original)
      .mockImplementationOnce(async () => {
        reading.resolve();
        await held.promise;
        return { ...original, state: "merged" };
      });
    const older = ok(s, call, "pr_link_issue", input);
    await reading.promise;
    s.board.updateIssue(issue.id, { statusId: "todo" }, change);
    // A separate request runner shares SQLite without sharing the per-agent in-memory queue.
    const competing = new ToolRunner(
      s.engine.log,
      s.board,
      createHandlers({
        ...s.engine.boardCalls,
        messages: s.engine.messages,
        repo: s.repo,
        systemActorId: s.engine.system.id,
      }),
    );
    try {
      expect(await competing.run(call, "pr_link_issue", input, "competing-link")).toMatchObject({
        ok: true,
      });
      expect(s.board.getIssue(issue.id)?.statusId).toBe("in_review");
    } finally {
      held.resolve();
    }
    await older;
    expect(s.board.pullLink(issue.id, repo, 1)?.state).toBe("merged");
    expect(s.board.getIssue(issue.id)?.statusId).toBe("in_review");
  });

  it("does not overwrite a review status while Worker acceptance is in flight", async () => {
    const s = fixture();
    const issue = s.issue();
    vi.spyOn(s.workers, "start").mockImplementationOnce(async () => {
      s.board.updateIssue(issue.id, { statusId: "in_review" }, s.meta);
    });
    await json(s.request(`/issues/${issue.id}/comments`, "POST", { body: "@worker" }), 201);
    expect(s.board.getIssue(issue.id)).toMatchObject({ statusId: "in_review" });
  });
});

describe("session inactivity at read time", () => {
  it("uses a 30 minute inclusive cutoff from the last activity for REST and SSE without changing history", async () => {
    const s = fixture();
    const issue = s.issue();
    const active = s.session(issue.id, "active");
    const before = s.engine.log.list().at(-2)?.line.id;
    const path = `/sessions/${active.id}`;
    s.activity(active.id);
    s.clock.advance(30 * 60_000 - 1);
    expect(await json(s.request(path))).toMatchObject({ session: { state: "active" } });
    s.clock.advance(1);
    expect(await json(s.request(path))).toMatchObject({ session: { state: "stale" } });
    expect(await json(s.request(`/issues/${issue.id}/sessions`))).toMatchObject({
      sessions: [{ state: "stale" }],
    });
    const stream = await s.request(`/projects/${s.projectId}/events?since=${before}`);
    const reader = stream.body?.getReader();
    if (reader === undefined) throw new Error("Missing SSE body");
    try {
      const first = await reader.read();
      const frame = new TextDecoder().decode(first.value);
      const payload = JSON.parse(
        frame
          .split("\n")
          .find((line) => line.startsWith("data: "))
          ?.slice(6) ?? "{}",
      );
      expect(EventLogLine.parse(payload)).toMatchObject({
        type: "session.created",
        payload: { state: "active", sessionState: "stale" },
      });
    } finally {
      await reader.cancel();
    }
    expect(s.board.getSession(active.id)?.state).toBe("active");
    expect(s.engine.log.list({ types: ["session.created"] })[0]?.line.payload.state).toBe("active");
    s.activity(active.id);
    expect(await json(s.request(path))).toMatchObject({
      session: { state: "active", lastActivityAt: s.clock.iso() },
    });
    s.clock.advance(30 * 60_000);
    expect(await json(s.request(path))).toMatchObject({ session: { state: "stale" } });
  });

  it("never derives stale from pending, awaiting input, or terminal sessions", async () => {
    const s = fixture();
    const issue = s.issue();
    const states = ["pending", "awaitingInput", "complete", "error", "canceled"] as const;
    for (const state of states) {
      const session = s.session(issue.id, state);
      s.activity(session.id);
    }
    s.clock.advance(48 * 60 * 60_000);
    expect(await json(s.request(`/issues/${issue.id}/sessions`))).toMatchObject({
      sessions: states.map((state) => ({ state })),
    });
  });
});

it.each(["lookup", "claim", "gateway"] as const)(
  "holds a reserved Worker start when stop lands at %s",
  async (point) => {
    const s = fixture();
    const issue = s.issue();
    const realClaim = s.board.claimBoardDispatch.bind(s.board);
    const claim = vi.spyOn(s.board, "claimBoardDispatch").mockImplementation((...args) => {
      const won = realClaim(...args);
      if (won && point === "claim") stopProjectBudget(s.engine, s.projectId);
      return won;
    });
    vi.spyOn(s.engine, "boardCalls", "get").mockReturnValue({
      ...s.engine.boardCalls,
      resumeWorker: async () => {
        if (point === "lookup") stopProjectBudget(s.engine, s.projectId);
        return {};
      },
    });
    const stopAtGateway = s.engine.log.subscribe(({ line }) => {
      if (point === "gateway" && line.type === "session.call_identity")
        stopProjectBudget(s.engine, s.projectId);
    });
    const post = await json(
      s.request(`/issues/${issue.id}/comments`, "POST", { body: "@worker do work" }),
      201,
    );
    stopAtGateway();
    expect(s.workers.started).toEqual([]);
    expect(claim).toHaveBeenCalledTimes(point === "lookup" ? 0 : 1);
    expect(post.mentionDispatches).toMatchObject([{ status: "pending" }]);
    expect(s.board.listBoardDispatches(post.comment.id)).toMatchObject([
      { phase: "reserved", outcome: null, sendingBootId: null },
    ]);
    expect(s.board.listSessions(issue.id)).toMatchObject([{ state: "pending", finalizedAt: null }]);
    expect(s.engine.log.list({ types: ["session.budget_send_held"] })).toMatchObject([
      { line: { payload: { issueId: issue.id, reason: "budget_stop_requested" } } },
    ]);
  },
);

it("starts the same reserved session after a transient budget lookup failure", async () => {
  const s = fixture();
  const issue = s.issue();
  const claim = s.board.claimBoardDispatch.bind(s.board);
  const realBudget = s.board.workerBudgetBlock.bind(s.board);
  let unavailable = false;
  const claimSpy = vi.spyOn(s.board, "claimBoardDispatch").mockImplementation((...args) => {
    const won = claim(...args);
    if (won) unavailable = true;
    return won;
  });
  vi.spyOn(s.board, "workerBudgetBlock").mockImplementation((id) =>
    unavailable ? "budget_stop_unconfirmed" : realBudget(id),
  );
  const post = await json(
    s.request(`/issues/${issue.id}/comments`, "POST", { body: "@worker do work" }),
    201,
  );
  expect(post.mentionDispatches).toMatchObject([{ status: "pending" }]);
  const [held] = s.board.listBoardDispatches(post.comment.id);
  expect(held?.phase).toBe("reserved");
  expect(s.engine.log.list({ types: ["session.budget_send_held"] })).toMatchObject([
    { line: { payload: { reason: "budget_stop_unconfirmed" } } },
  ]);
  expect(s.workers.started).toEqual([]);
  unavailable = false;
  claimSpy.mockRestore();
  await recoverReservedBoardDispatches(s.engine.boardCalls);
  expect(s.workers.started).toMatchObject([{ sessionId: held?.sessionId }]);
  expect(s.board.listBoardDispatches(post.comment.id)).toMatchObject([
    { phase: "settled", outcome: { status: "started" } },
  ]);
});

it("holds a stopped project's reserved start across startup while another project drains", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cow-budget-reserved-"));
  const db = join(dir, "board.sqlite");
  const s = fixture(setup({ databasePath: db }));
  let engine = s.engine;
  try {
    const { first, pending } = await twoSearchIssues(s);
    const other = engine.createProject({ ownerId: s.ownerId, key: "NEXT", name: "Other project" });
    const otherPost = await json(
      s.request(`/projects/${other.id}/issues`, "POST", {
        title: "Other",
        description: "@search other",
      }),
      201,
    );
    stopProjectBudget(engine, s.projectId);
    const gateway = new FakeWorkers();
    engine = reopen(s, db, gateway);
    engine.board.setSessionState(first.mentionDispatches[0].sessionId, "complete", {
      ...s.meta,
      projectId: s.projectId,
    });
    await engine.recoverBoardDispatches();
    await engine.idle();
    expect(engine.board.listBoardDispatches(pending.issue.id)).toMatchObject([
      { phase: "reserved", outcome: null },
    ]);
    expect(gateway.started).toMatchObject([{ issueId: otherPost.issue.id }]);
    expect(engine.log.list({ types: ["session.budget_send_held"] })).toMatchObject([
      { line: { payload: { issueId: pending.issue.id, reason: "budget_stop_requested" } } },
    ]);
  } finally {
    closeFixture(engine);
    rmSync(dir, { recursive: true, force: true });
  }
});

it.each(["stopped", "unconfirmed"] as const)(
  "denies a new Worker start but persists the human post (%s)",
  async (state) => {
    const s = fixture();
    const issue = s.issue();
    if (state === "stopped") stopProjectBudget(s.engine, s.projectId);
    else
      s.engine.database.sqlite.exec(
        "ALTER TABLE project_budget_stop RENAME TO fixture_unavailable",
      );
    const created = await json(
      s.request(`/issues/${issue.id}/comments`, "POST", { body: "@worker do work" }),
      201,
    );
    expect(created.mentionDispatches).toMatchObject([{ status: "denied" }]);
    expect(s.board.listComments(issue.id)).toHaveLength(1);
    expect(s.board.listSessions(issue.id)).toEqual([]);
    expect(s.workers.started).toEqual([]);
    const { call, thread } = await openThread(s);
    const owned = s.issue({ threadId: thread.id });
    const denied = await fails(s, call, "worker_call", {
      issueId: owned.id,
      role: "worker",
      directive: "Inspect.",
      reason: "Fixture needs a Worker.",
    });
    expect(denied.message).toBe(
      state === "stopped" ? "budget_stop_requested" : "budget_stop_unconfirmed",
    );
    expect(s.workers.started).toEqual([]);
  },
);

it("keeps upper-layer chat active but blocks an allowed Worker fallback", async () => {
  const coordinator = scriptedModel([{ text: "Acknowledged coordinator." }]).model;
  const orchestrator = scriptedModel([{ text: "Acknowledged orchestrator." }]).model;
  const model = scriptedModel([]).model;
  const s = fixture(
    setup({
      models: {
        coordinator: { model: coordinator },
        orchestrator: { model: orchestrator },
        "test-model": { model },
        "test-model-small": { model },
      },
    }),
  );
  stopProjectBudget(s.engine, s.projectId);
  const { thread, call } = await openThread(s);
  s.engine.postThreadMessage(thread.id, s.ownerId, "Continue discussing the plan.");
  await s.engine.idle();
  expect(coordinator.doGenerateCalls.length).toBeGreaterThan(0);
  expect(orchestrator.doGenerateCalls.length).toBeGreaterThan(0);
  const issue = s.issue({ threadId: thread.id });
  const refusal = await fails(s, call, "worker_call", {
    issueId: issue.id,
    role: "worker",
    model: "test-model-small",
    directive: "Use the allowed fallback.",
    reason: "Fixture needs a Worker.",
  });
  expect(refusal.message).toBe("budget_stop_requested");
  expect(s.workers.started).toEqual([]);
});

it("keeps the boot-owned reservation known unsent when its budget hold write fails", async () => {
  const s = fixture();
  const issue = s.issue();
  const claim = s.board.claimBoardDispatch.bind(s.board);
  vi.spyOn(s.board, "claimBoardDispatch").mockImplementation((...args) => {
    const winner = claim(...args);
    if (winner) stopProjectBudget(s.engine, s.projectId);
    return winner;
  });
  const append = s.engine.log.append.bind(s.engine.log);
  const failed = vi.fn(() => {
    throw new Error("Synthetic hold storage failure");
  });
  vi.spyOn(s.engine.log, "append").mockImplementation((entry) =>
    entry.type === "session.budget_send_held" ? failed() : append(entry),
  );
  const post = await json(
    s.request(`/issues/${issue.id}/comments`, "POST", { body: "@worker do work" }),
    201,
  );
  expect(failed).toHaveBeenCalledOnce();
  expect(s.board.listBoardDispatches(post.comment.id)).toMatchObject([
    { phase: "reserved", sendingBootId: null, outcome: null },
  ]);
  expect(s.workers.started).toEqual([]);
});

it("settles a closed budget-held reservation and never sends its queued start", async () => {
  const s = fixture();
  const issue = s.issue();
  const claim = s.board.claimBoardDispatch.bind(s.board);
  vi.spyOn(s.board, "claimBoardDispatch").mockImplementation((...args) => {
    const winner = claim(...args);
    if (winner) stopProjectBudget(s.engine, s.projectId);
    return winner;
  });
  const post = await json(
    s.request(`/issues/${issue.id}/comments`, "POST", { body: "@worker do work" }),
    201,
  );
  const [reservation] = s.board.listBoardDispatches(post.comment.id);
  if (!reservation) throw new Error("Missing held start");
  expect(reservation.phase).toBe("reserved");
  s.board.setSessionState(reservation.sessionId, "canceled", { ...s.meta, projectId: s.projectId });
  await recoverReservedBoardDispatches(s.engine.boardCalls);
  expect(s.board.listBoardDispatches(post.comment.id)).toMatchObject([
    { phase: "settled", outcome: { status: "failed" } },
  ]);
  expect(s.workers.started).toEqual([]);
});

it.each(["budget before start", "gateway ambiguous"] as const)(
  "only cancels a direct dispatch when its exact non-send is confirmed (%s)",
  async (mode) => {
    const s = fixture();
    const { call, thread } = await openThread(s);
    const issue = s.issue({ threadId: thread.id });
    const gateway = vi.spyOn(s.workers, "start");
    if (mode === "gateway ambiguous")
      gateway.mockRejectedValue(new Error("Unknown gateway result"));
    const off = s.engine.log.subscribe(({ line }) => {
      if (mode === "budget before start" && line.type === "session.dispatching")
        stopProjectBudget(s.engine, s.projectId);
    });
    await fails(s, call, "worker_call", {
      issueId: issue.id,
      role: "worker",
      directive: "Inspect the requested files",
      reason: "Fixture",
    });
    off();
    const [row] = s.board.listSessions(issue.id);
    if (!row) throw new Error("Missing direct dispatch");
    expect(gateway).toHaveBeenCalledTimes(mode === "budget before start" ? 0 : 1);
    const payload = { sessionId: row.id, reason: "Explicit owner cancellation" };
    if (mode === "budget before start") {
      expect(await ok(s, call, "worker_cancel", payload)).toMatchObject({ state: "canceled" });
      expect(s.board.getSession(row.id)?.finalizedAt).not.toBeNull();
    } else {
      await fails(s, call, "worker_cancel", payload);
      expect(s.board.getSession(row.id)).toMatchObject({ state: "pending", finalizedAt: null });
    }
  },
);

function seedSlotHold(
  s: ReturnType<typeof fixture>,
  id: string,
  state: "requested" | "preserved",
  read: boolean,
) {
  const { sqlite } = s.engine.database;
  const key = { projectId: s.projectId, roleId: "search", sessionId: id };
  if (read) {
    const owner = new ReadOwnership(sqlite, "slot-fixture", () => s.clock.now()).claim(key);
    if (!owner) throw new Error("Missing synthetic read ownership.");
  }
  stopProjectBudget(s.engine, s.projectId);
  sqlite
    .prepare(
      "INSERT INTO project_budget_stop_phase VALUES (?, 'cancel_requested', 'hard_threshold', 0, ?)",
    )
    .run(s.projectId, s.clock.iso());
  const preserve = requestRuntimeHold(s.engine.log, s.projectId, id, !read);
  if (!preserve) throw new Error("Missing synthetic budget hold.");
  if (state === "preserved") preserve();
}

function readSlotFence(s: ReturnType<typeof fixture>, id: string) {
  const { sqlite } = s.engine.database;
  return {
    session: s.board.getSession(id),
    owner: sqlite.prepare("SELECT * FROM read_worker_owner WHERE session_id=?").get(id),
    hold: sqlite.prepare("SELECT * FROM project_budget_session_hold WHERE session_id=?").get(id),
  };
}

it("opens one new Worker call slot for a preserved read without touching its fence", async () => {
  const s = fixture();
  s.engine.addWorker(
    testRole("search", { limits: { maxRunMinutes: 30, maxSteps: 20, maxConcurrent: 1 } }),
  );
  const { thread, call } = await openThread(s);
  const first = s.issue({ threadId: thread.id, title: "Original read" });
  const next = s.issue({ threadId: thread.id, title: "Next read" });
  const third = s.issue({ threadId: thread.id, title: "Third read" });
  const input = (issueId: string) => ({
    issueId,
    role: "search" as const,
    directive: "Read the report.",
    reason: "Review",
  });
  await ok(s, call, "worker_call", input(first.id));
  const id = s.workers.started[0]?.sessionId;
  if (!id) throw new Error("Original Worker was not started.");
  seedSlotHold(s, id, "preserved", true);
  const before = readSlotFence(s, id);
  // Production still denies starts while the project is stopped. Mock only this
  // independent gate to exercise capacity, not the slot lookup or start path.
  expect(await fails(s, call, "worker_call", input(next.id))).toMatchObject({
    message: "budget_stop_requested",
  });
  vi.spyOn(s.board, "workerBudgetBlock").mockReturnValue(undefined);
  expect(await ok(s, call, "worker_call", input(next.id))).not.toMatchObject({ queued: true });
  expect(await ok(s, call, "worker_call", input(third.id))).toMatchObject({ queued: true });
  expect(s.workers.started.map(({ issueId }) => issueId)).toEqual([first.id, next.id]);
  expect(readSlotFence(s, id)).toEqual(before);
});

it("drains exactly one reserved Worker call when a confirmed read returns its slot", async () => {
  const s = fixture();
  const { first, pending } = await twoSearchIssues(s);
  const second = await json(
    s.request(s.issues, "POST", { title: "Second waiting", description: "@search still queued" }),
    201,
  );
  const id = first.mentionDispatches[0]?.sessionId;
  if (!id) throw new Error("Original Worker was not started.");
  seedSlotHold(s, id, "preserved", true);
  const before = readSlotFence(s, id);
  vi.spyOn(s.board, "workerBudgetBlock").mockReturnValue(undefined);
  await recoverReservedBoardDispatches(s.engine.boardCalls);
  await recoverReservedBoardDispatches(s.engine.boardCalls);
  expect(s.workers.started.map(({ issueId }) => issueId)).toEqual([
    first.issue.id,
    pending.issue.id,
  ]);
  const row = s.board.listBoardDispatches(second.issue.id)[0];
  expect(row?.phase).toBe("reserved");
  expect(readSlotFence(s, id)).toEqual(before);
});

it.each([
  "preserved read",
  "requested read",
  "requested write",
  "stale read",
  "lookup failure",
  "no hold",
] as const)(
  "applies the durable Worker slot rule for %s without an active stop",
  async (condition) => {
    const s = fixture();
    const read = condition !== "requested write";
    let id = "";
    let workerId = s.workerId;
    if (read) {
      const { first } = await twoSearchIssues(s);
      id = first.mentionDispatches[0]?.sessionId ?? "";
      workerId = s.board.getWorkerByRole("search")?.id ?? "";
    } else {
      id = s.session(s.issue().id, "active").id;
    }
    if (!id || !workerId) throw new Error("Missing slot fixture.");
    if (condition !== "no hold")
      seedSlotHold(s, id, condition.startsWith("requested") ? "requested" : "preserved", read);
    const { sqlite } = s.engine.database;
    sqlite.prepare("DELETE FROM project_budget_stop WHERE project_id=?").run(s.projectId);
    if (condition === "stale read")
      sqlite.prepare("UPDATE read_worker_owner SET generation=2 WHERE session_id=?").run(id);
    if (condition === "lookup failure")
      sqlite.exec(
        "CREATE TEMP VIEW project_budget_session_hold AS SELECT * FROM missing_hold_fixture",
      );
    // Drop the unrelated waiting reservation from this direct count fixture.
    const reserved = read
      ? s.board.boardDispatchesToRecover().find(({ sessionId }) => sessionId !== id)?.sessionId
      : undefined;
    expect(s.board.countWorkerSlots(workerId, reserved)).toBe(
      condition === "preserved read" ? 0 : 1,
    );
  },
);

function slotProject(s: ReturnType<typeof fixture>) {
  const other = s.engine.createProject({
    ownerId: s.ownerId,
    key: "SECOND",
    name: "Other Worker project",
    settings: { repo: "acme/other" },
  });
  return { ...s, projectId: other.id, issues: `/projects/${other.id}/issues` };
}

async function freshReadCall(s: ReturnType<typeof fixture>) {
  const { call, thread } = await openThread(s);
  const target = s.issue({
    projectId: s.projectId,
    title: "Read target",
    threadId: thread.id,
  });
  const result = await ok(s, call, "worker_call", {
    issueId: target.id,
    role: "search",
    directive: "Read this project's report.",
    reason: "Review",
  });
  return { target, result };
}

it("queues a fresh Worker call when another project occupies all global slots", async () => {
  const s = fixture();
  const { first } = await twoSearchIssues(s);
  const { result } = await freshReadCall(slotProject(s));
  expect(result).toMatchObject({ queued: true });
  expect(s.workers.started.map(({ issueId }) => issueId)).toEqual([first.issue.id]);
});

it("keeps a reserved Worker call pending when another project occupies all global slots", async () => {
  const s = fixture();
  const { first } = await twoSearchIssues(s);
  const other = slotProject(s);
  const post = await json(
    s.request(other.issues, "POST", { title: "Other waiting", description: "@search wait" }),
    201,
  );
  expect(post.mentionDispatches).toMatchObject([{ status: "pending" }]);
  await recoverReservedBoardDispatches(s.engine.boardCalls);
  expect(s.board.listBoardDispatches(post.issue.id)).toMatchObject([{ phase: "reserved" }]);
  expect(s.board.getSession(post.mentionDispatches[0].sessionId)?.state).toBe("pending");
  expect(s.workers.started.map(({ issueId }) => issueId)).toEqual([first.issue.id]);
});

it("lets another project use the global slot returned by a confirmed preserved read", async () => {
  const s = fixture();
  const other = slotProject(s);
  s.engine.addWorker(
    testRole("search", { limits: { maxRunMinutes: 30, maxSteps: 20, maxConcurrent: 1 } }),
  );
  const first = await json(
    s.request(other.issues, "POST", { title: "Other read", description: "@search read" }),
    201,
  );
  expect(first.mentionDispatches).toMatchObject([{ status: "started" }]);
  const id = first.mentionDispatches[0].sessionId;
  seedSlotHold(other, id, "preserved", true);
  const before = readSlotFence(s, id);
  const { result, target } = await freshReadCall(s);
  expect(result).not.toMatchObject({ queued: true });
  expect(s.workers.started.map(({ issueId }) => issueId)).toEqual([first.issue.id, target.id]);
  expect(readSlotFence(s, id)).toEqual(before);
});

it("keeps a Worker slot occupied when preservation evidence belongs to the wrong project", async () => {
  const s = fixture();
  const other = slotProject(s);
  s.engine.addWorker(
    testRole("search", { limits: { maxRunMinutes: 30, maxSteps: 20, maxConcurrent: 1 } }),
  );
  const first = await json(
    s.request(other.issues, "POST", { title: "Other read", description: "@search read" }),
    201,
  );
  expect(first.mentionDispatches).toMatchObject([{ status: "started" }]);
  const id = first.mentionDispatches[0].sessionId;
  seedSlotHold(other, id, "preserved", true);
  // Shadow the evidence in this fixture only, so production INSERT/UPDATE
  // constraints stay intact while the capacity query sees inconsistent rows.
  const { sqlite } = s.engine.database;
  sqlite.exec(`
    CREATE TEMP TABLE project_budget_session_hold AS SELECT * FROM main.project_budget_session_hold;
    CREATE TEMP TABLE read_worker_owner AS SELECT * FROM main.read_worker_owner;
  `);
  sqlite
    .prepare("UPDATE temp.project_budget_session_hold SET project_id=? WHERE session_id=?")
    .run(s.projectId, id);
  sqlite
    .prepare("UPDATE temp.read_worker_owner SET project_id=? WHERE session_id=?")
    .run(s.projectId, id);
  const before = readSlotFence(s, id);
  expect(before.hold).toMatchObject({ project_id: s.projectId, state: "preserved" });
  expect(before.owner).toMatchObject({ project_id: s.projectId });
  const { result } = await freshReadCall(s);
  expect(result).toMatchObject({ queued: true });
  expect(s.workers.started.map(({ issueId }) => issueId)).toEqual([first.issue.id]);
  expect(readSlotFence(s, id)).toEqual(before);
});

it.each(["startup first", "retry first", "permanent retry"] as const)(
  "classifies a keyed retry during startup ownership: %s",
  async (order) => {
    const dir = mkdtempSync(join(tmpdir(), "cow-boot-recheck-race-"));
    const db = join(dir, "board.sqlite");
    const s = fixture(setup({ databasePath: db }));
    const path = `/issues/${s.issue().id}/comments`;
    const input = { body: "@worker check" };
    let engine = s.engine;
    try {
      vi.spyOn(engine.board, "claimBoardDispatch")
        .mockReturnValueOnce(false)
        .mockReturnValueOnce(false);
      const blocker = s.issue();
      await json(s.request(`/issues/${blocker.id}/comments`, "POST", input), 201);
      const posted = await json(s.request(path, "POST", input, "recheck-race"), 201);
      const [row] = engine.board.listBoardDispatches(posted.comment.id);
      if (!row) throw new Error("Missing fixture reservation");
      const workers = new FakeWorkers();
      engine = reopen(s, db, workers);
      const retryRequest = fixture({ ...s, engine, workers }).request;
      const blockerEntered = deferred();
      const unblock = deferred();
      const bootEntered = deferred();
      const retryEntered = deferred();
      const bootFail = deferred();
      const retryFail = deferred();
      const unavailable = new ToolFailure("timeout", "Fixture lookup unavailable", true);
      const lookup = vi
        .fn(async () => ({}))
        .mockImplementationOnce(async () => {
          blockerEntered.resolve();
          await unblock.promise;
          return {};
        })
        .mockImplementationOnce(async () => {
          retryEntered.resolve();
          await retryFail.promise;
          if (order === "permanent retry")
            throw new ToolFailure("not_found", "Fixture permanent failure");
          throw unavailable;
        })
        .mockImplementationOnce(async () => {
          bootEntered.resolve();
          await bootFail.promise;
          throw unavailable;
        });
      vi.spyOn(engine, "boardCalls", "get").mockReturnValue({
        ...engine.boardCalls,
        resumeWorker: lookup,
      });
      vi.useFakeTimers();
      const startup = engine.recoverBoardDispatches();
      await blockerEntered.promise;
      const retry = json(retryRequest(path, "POST", input, "recheck-race"), 201);
      await retryEntered.promise;
      unblock.resolve();
      await bootEntered.promise;
      if (order === "startup first") {
        bootFail.resolve();
        await startup;
      }
      retryFail.resolve();
      expect((await retry).comment.id).toBe(posted.comment.id);
      bootFail.resolve();
      await startup;
      if (order === "permanent retry") {
        expect(engine.board.getBoardDispatch(row.id)).toMatchObject({
          phase: "settled",
          outcome: { status: "failed" },
        });
        await vi.advanceTimersByTimeAsync(100);
        expect(workers.started.map((start) => start.issueId)).toEqual([blocker.id]);
        return;
      }
      expect(engine.board.getBoardDispatch(row.id)).toMatchObject({
        phase: "reserved",
        outcome: null,
      });
      expect(workers.started.map((start) => start.issueId)).toEqual([blocker.id]);
      await vi.advanceTimersByTimeAsync(100);
      await engine.idle();
      expect(workers.started.slice(1)).toMatchObject([{ sessionId: row.sessionId }]);
      expect(engine.board.getBoardDispatch(row.id)?.outcome?.status).toBe("started");
      expect(lookup).toHaveBeenCalledTimes(4);
    } finally {
      vi.useRealTimers();
      if (engines.includes(engine)) closeFixture(engine);
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

it.each(["before resume", "at claim", "confirmed hold"] as const)(
  "keeps original starts unsent and distinguishes runtime hold evidence: %s",
  async (condition) => {
    const s = fixture();
    const issue = s.issue();
    const path = `/issues/${issue.id}/comments`;
    if (condition === "confirmed hold") {
      vi.spyOn(s.board, "workerBudgetBlock").mockReturnValue(undefined);
      const reserve = s.board.reserveBoardDispatch.bind(s.board);
      vi.spyOn(s.board, "reserveBoardDispatch").mockImplementationOnce((input) => {
        const row = reserve(input);
        seedSlotHold(s, row.sessionId, "preserved", false);
        return row;
      });
    } else {
      const db = s.engine.database.sqlite;
      const prepare = db.prepare.bind(db);
      let lookups = 0;
      vi.spyOn(db, "prepare").mockImplementation((sql) => {
        if (
          sql === "SELECT 1 FROM project_budget_session_hold WHERE project_id=? AND session_id=?" &&
          ++lookups === (condition === "before resume" ? 1 : 2)
        )
          throw Object.assign(new Error("Fixture runtime hold lookup busy"), {
            code: "SQLITE_BUSY",
          });
        return prepare(sql);
      });
    }
    const post = await json(s.request(path, "POST", { body: "@worker check" }), 201);
    const [row] = s.board.listBoardDispatches(post.comment.id);
    expect(s.workers.started).toEqual([]);
    if (condition === "confirmed hold") {
      expect(row).toMatchObject({ phase: "reserved", outcome: null });
      expect(s.board.getSession(row?.sessionId ?? "")?.state).toBe("pending");
      return;
    }
    expect(row).toMatchObject({ phase: "settled", outcome: { status: "failed" } });
    expect(post.mentionDispatches).toMatchObject([{ status: "failed" }]);
    expect(s.board.getSession(row?.sessionId ?? "")?.state).toBe("error");
    const fresh = await json(s.request(path, "POST", { body: "@worker try again" }), 201);
    expect(fresh.mentionDispatches).toMatchObject([{ status: "started" }]);
    expect(s.workers.started).toMatchObject([{ sessionId: fresh.mentionDispatches[0].sessionId }]);
  },
);

it("retains an unsent recheck when Worker readiness is lost during a retry scan", async () => {
  const s = fixture();
  const issue = s.issue();
  const claim = vi.spyOn(s.board, "claimBoardDispatch").mockReturnValue(false);
  const post = await json(
    s.request(`/issues/${issue.id}/comments`, "POST", { body: "@worker check" }),
    201,
  );
  const [row] = s.board.listBoardDispatches(post.comment.id);
  expect(row).toMatchObject({ phase: "reserved", recipe: { kind: "start", waits: false } });
  if (!row) throw new Error("Missing fixture reservation");
  claim.mockRestore();

  let ready = true;
  const lookup = vi
    .fn(async () => ({}))
    .mockImplementationOnce(async () => {
      ready = false;
      return {};
    });
  const workers = Object.assign(new FakeWorkers(), { isReady: () => ready });
  const deps = { ...s.engine.boardCalls, resumeWorker: lookup, workers };
  const rechecks = new Set([row.id]);
  expect(await recoverReservedBoardDispatches(deps, rechecks, true)).toBe(false);
  expect(rechecks.has(row.id)).toBe(true);
  expect(s.board.getBoardDispatch(row.id)).toMatchObject({ phase: "reserved", outcome: null });
  expect(workers.started).toEqual([]);

  ready = true;
  expect(await recoverReservedBoardDispatches(deps, rechecks, true)).toBe(true);
  expect(await recoverReservedBoardDispatches(deps, rechecks, true)).toBe(true);
  expect(rechecks.size).toBe(0);
  expect(workers.started).toMatchObject([{ sessionId: row.sessionId }]);
  expect(s.board.getBoardDispatch(row.id)?.outcome?.status).toBe("started");
});

it.each([
  "transient lookup",
  "transient budget",
  "transient runtime hold",
  "permanent lookup",
  "preserved",
  "legacy v28 stop",
  "unknown start",
] as const)(
  "classifies a known-unsent reservation across successive boots: %s",
  async (condition) => {
    const dir = mkdtempSync(join(tmpdir(), "cow-boot-rescan-"));
    const db = join(dir, "board.sqlite");
    const s = fixture(setup({ databasePath: db }));
    const issue = s.issue();
    let engine = s.engine;
    try {
      // Persist exactly what is left when the process exits before durable claim.
      const initialClaim = vi.spyOn(engine.board, "claimBoardDispatch").mockReturnValue(false);
      const post = await json(
        s.request(`/issues/${issue.id}/comments`, "POST", { body: "@worker check" }),
        201,
      );
      const [row] = engine.board.listBoardDispatches(post.comment.id);
      expect(row).toMatchObject({ phase: "reserved", recipe: { kind: "start", waits: false } });
      if (!row) throw new Error("Missing fixture reservation");
      initialClaim.mockRestore();
      if (condition === "unknown start") {
        expect(engine.board.claimBoardDispatch(row.id, "previous-boot")).toBe(true);
      }
      const workers = new FakeWorkers();
      engine = reopen(s, db, workers);
      const lookup = vi.fn(async () => ({}));
      if (condition === "transient lookup")
        lookup.mockRejectedValueOnce(
          new ToolFailure("timeout", "Fixture lookup unavailable", true),
        );
      if (condition === "transient budget")
        vi.spyOn(engine.board, "workerBudgetBlock").mockReturnValueOnce("budget_stop_unconfirmed");
      if (condition === "permanent lookup")
        lookup.mockRejectedValueOnce(new ToolFailure("forbidden", "Fixture permission denied"));
      if (condition === "legacy v28 stop") {
        stopProjectBudget(engine, s.projectId);
        expect(
          engine.database.sqlite
            .prepare("SELECT count(*) AS n FROM project_budget_stop_phase")
            .get(),
        ).toEqual({ n: 0 });
      }
      if (condition === "preserved") {
        seedSlotHold({ ...s, engine, board: engine.board }, row.sessionId, "preserved", false);
        // Isolate the session fence from the ordinary project budget check.
        vi.spyOn(engine.board, "workerBudgetBlock").mockReturnValue(undefined);
      }
      const sqlite = engine.database.sqlite;
      const prepare = sqlite.prepare.bind(sqlite);
      let runtimeLookups = 0;
      const checkRuntimeHold = vi.spyOn(sqlite, "prepare").mockImplementation((sql) => {
        if (
          sql === "SELECT 1 FROM project_budget_session_hold WHERE project_id=? AND session_id=?"
        ) {
          runtimeLookups++;
          if (condition === "transient runtime hold" && runtimeLookups === 1)
            throw Object.assign(new Error("Fixture runtime hold lookup busy"), {
              code: "SQLITE_BUSY",
            });
        }
        return prepare(sql);
      });
      const claim = vi.spyOn(engine.board, "claimBoardDispatch");
      vi.spyOn(engine, "boardCalls", "get").mockReturnValue({
        ...engine.boardCalls,
        resumeWorker: lookup,
      });
      vi.useFakeTimers();
      await Promise.all([engine.recoverBoardDispatches(), engine.recoverBoardDispatches()]);
      expect(workers.started).toEqual([]);
      if (
        condition === "transient lookup" ||
        condition === "transient budget" ||
        condition === "transient runtime hold"
      ) {
        const previousLookups = condition === "transient lookup" ? 1 : 0;
        expect(engine.board.getBoardDispatch(row.id)).toMatchObject({
          phase: "reserved",
          outcome: null,
        });
        await engine.recoverBoardDispatches();
        await drainBoardDispatches(engine.boardCalls);
        await runPostDispatches(engine.boardCalls, post.comment.id, "retry");
        expect(workers.started).toEqual([]);
        expect(claim).not.toHaveBeenCalled();
        expect(lookup).toHaveBeenCalledTimes(previousLookups);
        if (condition === "transient runtime hold") expect(runtimeLookups).toBe(1);
        await vi.advanceTimersByTimeAsync(100);
        await engine.idle();
        expect(workers.started).toMatchObject([{ sessionId: row.sessionId }]);
        expect(claim).toHaveBeenCalledOnce();
        expect(lookup).toHaveBeenCalledTimes(previousLookups + 1);
        expect(engine.board.getBoardDispatch(row.id)?.outcome?.status).toBe("started");
      } else if (condition === "unknown start") {
        expect(engine.board.getBoardDispatch(row.id)?.outcome?.status).toBe("unknown");
        expect(lookup).not.toHaveBeenCalled();
        expect(claim).not.toHaveBeenCalled();
      } else if (condition === "permanent lookup") {
        expect(engine.board.getBoardDispatch(row.id)?.outcome?.status).toBe("failed");
        expect(lookup).toHaveBeenCalledOnce();
      } else {
        expect(engine.board.getBoardDispatch(row.id)).toMatchObject({
          phase: "reserved",
          outcome: null,
        });
        expect(lookup).not.toHaveBeenCalled();
        expect(claim).not.toHaveBeenCalled();
      }
      if (condition === "preserved") {
        expect(engine.workerDispatchState).toBe("ready");
        expect(runtimeLookups).toBe(1);
        await vi.advanceTimersByTimeAsync(5_000);
        await engine.recoverBoardDispatches();
        expect(runtimeLookups).toBe(1);
        expect(workers.started).toEqual([]);
      }
      checkRuntimeHold.mockRestore();
      const later = new FakeWorkers();
      vi.useRealTimers();
      engine = reopen({ ...s, engine }, db, later);
      await engine.recoverBoardDispatches();
      expect(later.started).toEqual([]);
    } finally {
      vi.useRealTimers();
      if (engines.includes(engine)) closeFixture(engine);
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

it("does not replay a reserved read with stop-pending and runtime evidence", async () => {
  const s = fixture();
  const reader = s.engine.addWorker(testRole("search"));
  vi.spyOn(s.board, "claimBoardDispatch").mockReturnValueOnce(false);
  const post = await json(
    s.request(s.issues, "POST", { title: "Unconfirmed read", description: "@search check" }),
    201,
  );
  const [row] = s.board.listBoardDispatches(post.issue.id);
  if (!row) throw new Error("Missing fixture reservation");
  const meta = { projectId: s.projectId, threadId: null, trust: "relay" as const };
  const payload = { issueId: post.issue.id, sessionId: row.sessionId };
  const source = s.engine.log.append({
    ...meta,
    actor: { kind: "worker", id: reader.id },
    type: "session.read_runtime_owned",
    payload,
  });
  s.engine.log.append({
    ...meta,
    actor: { kind: "system", id: s.engine.system.id },
    type: "session.read_stop_pending",
    causedBy: source.id,
    payload: { ...payload, previousState: "pending" },
  });
  expect(await recoverReservedBoardDispatches(s.engine.boardCalls)).toBe(true);
  expect(s.board.getBoardDispatch(row.id)).toMatchObject({ phase: "reserved", outcome: null });
  expect(s.workers.started).toEqual([]);
});

it.each(["normal queue", "startup recovery"])(
  "resumes only this project's proven-unsent start reservations through the %s",
  async (mode) => {
    const s = fixture();
    const other = s.engine.createProject({ ownerId: s.ownerId, key: "OTHER", name: "Other" });
    const db = s.engine.database.sqlite;
    s.engine.addWorker(
      testRole("search", { limits: { maxRunMinutes: 30, maxSteps: 20, maxConcurrent: 5 } }),
    );
    const ids = [s.projectId, other.id];
    const settings = JSON.stringify({
      budget: { unit: "usd", allowance: 10, resetCron: "0 0 * * *" },
    });
    for (const id of ids) db.prepare("UPDATE project SET settings=? WHERE id=?").run(settings, id);
    const claim = s.board.claimBoardDispatch.bind(s.board);
    const gate = vi.spyOn(s.board, "claimBoardDispatch").mockImplementation((id, ...args) => {
      const won = claim(id, ...args);
      const reservation = s.board.getBoardDispatch(id);
      const session = reservation && s.board.getSession(reservation.sessionId);
      const issue = session && s.board.getIssue(session.issueId);
      if (
        won &&
        issue &&
        !db.prepare("SELECT 1 FROM project_budget_stop WHERE project_id=?").get(issue.projectId)
      )
        stopProjectBudget(s.engine, issue.projectId);
      return won;
    });
    const reserve = async (projectId: string) => {
      const issue = s.issue({ projectId });
      const post = await json(
        s.request(`/issues/${issue.id}/comments`, "POST", { body: "@search do work" }),
        201,
      );
      const [row] = s.board.listBoardDispatches(post.comment.id);
      if (!row) throw new Error("Missing reservation.");
      expect(row).toMatchObject({ phase: "reserved", sendingBootId: null, outcome: null });
      return { row, issue };
    };
    const target = await reserve(s.projectId);
    const unrelated = await reserve(other.id);
    db.prepare("DELETE FROM project_budget_stop WHERE project_id=?").run(s.projectId);
    const entered = await reserve(s.projectId);
    gate.mockRestore();
    if (!db.prepare("SELECT 1 FROM project_budget_stop WHERE project_id=?").get(s.projectId))
      stopProjectBudget(s.engine, s.projectId);
    s.engine.log.append({
      projectId: s.projectId,
      threadId: null,
      actor: { kind: "system", id: s.engine.system.id },
      trust: "relay",
      type: "session.start_unknown",
      payload: { sessionId: entered.row.sessionId, issueId: entered.issue.id },
    });
    if (mode === "normal queue")
      db.prepare("DELETE FROM project_budget_stop WHERE project_id=?").run(other.id);
    const pause =
      mode === "startup recovery"
        ? vi.spyOn(s.engine, "resumeBudgetDispatches").mockImplementation(() => {})
        : undefined;
    const { stop, usage } = await json(s.request(`/projects/${s.projectId}/budget`));
    expect(
      await json(
        s.request(`/projects/${s.projectId}/budget/resume`, "POST", {
          causeSeq: stop.causeSeq,
          requestedAt: stop.requestedAt,
          confirmedUnknownCalls: usage.unknownCalls,
          confirmedUnconfirmedSessions: stop.unconfirmedSessions,
        }),
      ),
    ).toMatchObject({ stop: null });
    if (mode === "startup recovery") {
      expect(s.workers.started).toEqual([]);
      pause?.mockRestore();
      expect(await recoverReservedBoardDispatches(s.engine.boardCalls)).toBe(true);
    }
    await s.engine.idle();
    expect(s.workers.started.map((r) => r.sessionId)).toEqual([target.row.sessionId]);
    expect(s.board.getBoardDispatch(unrelated.row.id)?.phase).toBe("reserved");
    expect(s.board.getBoardDispatch(entered.row.id)?.phase).toBe("reserved");
    s.engine.resumeBudgetDispatches(s.projectId);
    await s.engine.idle();
    expect(s.workers.started.map((r) => r.sessionId)).toEqual([target.row.sessionId]);
  },
);
