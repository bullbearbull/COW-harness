import { RoleListResult } from "@cow-harness/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  BranchDeleteNoEffectError,
  MergeNoEffectError,
} from "../../../packages/repo-host/src/errors.js";
import { migrate } from "../src/db/migrations.js";
import type { ExternalMessenger } from "../src/ports.js";
import { effectClaim, effectKey } from "../src/repositories/tools.js";
import { ToolFailure } from "../src/tools/errors.js";
import { createHandlers } from "../src/tools/handlers.js";
import { type ToolCall, ToolRunner } from "../src/tools/runner.js";
import {
  coordinatorCall,
  fails,
  fakePullStatus,
  linkMergeFixture,
  ok,
  openThread,
  type Setup,
  setup,
  testRole,
} from "./helpers.js";

const REPO = "acme/app";
type Call = Omit<ToolCall, "callEventId">;
// Built from parts so the fake key never appears in plain text.
const FAKE_KEY = ["AKIA", "ABCDEFGHIJKLMNOP"].join("");

afterEach(() => {
  vi.restoreAllMocks();
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

async function newIssue(s: Setup, call: Call, title = "Export button"): Promise<string> {
  return (await ok(s, call, "issue_save", { title })).id as string;
}

describe("ToolRunner", () => {
  it("refuses a tool of another layer", async () => {
    const s = setup();
    const chat = s.engine.postChat(s.projectId, s.ownerId, "Hello.");
    const error = await fails(s, coordinatorCall(s, chat.id), "thread_reply", { text: "Hi." });
    expect(error.code).toBe("forbidden");
  });

  it("clearly refuses on-demand checks without runner support", async () => {
    const s = setup();
    const { call } = await openThread(s);
    const error = await fails(s, call, "checks_run", {
      repo: REPO,
      ref: "main",
      profile: "default",
    });
    expect(error).toMatchObject({
      code: "upstream",
      message: "The Worker runner does not support on-demand checks.",
    });
  });

  it("checks the input and logs the call with its result", async () => {
    const s = setup();
    const chat = s.engine.postChat(s.projectId, s.ownerId, "Hello.");
    await s.engine.idle();
    const error = await fails(s, coordinatorCall(s, chat.id), "thread_open", { title: "" });
    expect(error.code).toBe("invalid_input");

    const logged = s.engine.log.list({ types: ["tool.call", "tool.result"] });
    expect(logged.map((stored) => stored.line.type)).toEqual(["tool.call", "tool.result"]);
    const [callEvent, resultEvent] = logged;
    expect(callEvent?.line.causedBy).toBe(chat.id);
    expect(resultEvent?.line.causedBy).toBe(callEvent?.line.id);
    expect(resultEvent?.line.payload).toMatchObject({ tool: "thread_open", result: { ok: false } });
  });

  it("returns the first result for a repeated idempotency key", async () => {
    const s = setup();
    const chat = s.engine.postChat(s.projectId, s.ownerId, "Please fix the export button.");
    const call = coordinatorCall(s, chat.id);
    const input = {
      title: "Fix export",
      goal: "Export works.",
      citeMessageIds: [chat.id],
      idempotencyKey: "open-export",
    };
    const first = await ok(s, call, "thread_open", input);
    const again = await ok(s, call, "thread_open", input);
    expect(again).toEqual(first);
    expect(s.engine.board.listThreads(s.projectId)).toHaveLength(1);

    const changed = await fails(s, call, "thread_open", { ...input, title: "Another" });
    expect(changed.code).toBe("conflict");
    await s.engine.idle();
  });

  it("saves a completed worker_call if the caller aborts while its handler is running", async () => {
    const s = setup();
    try {
      const { call } = await openThread(s);
      const issueId = await newIssue(s, call);
      const input = {
        issueId,
        role: "worker",
        directive: "Check fixture.",
        reason: "Requested.",
        idempotencyKey: "start-worker-once",
      };
      const abort = new AbortController();
      let entered!: () => void;
      const ready = new Promise<void>((resolve) => {
        entered = resolve;
      });
      let release!: () => void;
      const waiting = new Promise<void>((resolve) => {
        release = resolve;
      });
      const handler = vi.fn(async () => {
        entered();
        await waiting;
        return { accepted: true, secret: FAKE_KEY };
      });
      const runner = new ToolRunner(s.engine.log, s.engine.board, { worker_call: handler });
      const first = runner.run(call, "worker_call", input, "first", abort.signal);
      const rejected = expect(first).rejects.toThrow("fixture canceled");
      await ready;
      abort.abort(new Error("fixture canceled"));
      const replay = runner.run(call, "worker_call", input, "replay");
      release();
      await rejected;
      expect(await replay).toEqual({ ok: true, data: { accepted: true, secret: "<SECRET>" } });
      expect(handler).toHaveBeenCalledOnce();
      expect(
        s.engine.log.list({ types: ["tool.result"] }).map(({ line }) => line.payload.callId),
      ).not.toContain("first");
      await s.engine.idle();
    } finally {
      await s.engine.close();
    }
  });

  it("awaits an unmarked thenable outside a transaction and masks its replay receipt", async () => {
    const s = setup();
    try {
      const chat = s.engine.postChat(s.projectId, s.ownerId, "Open the fixture.");
      await s.engine.idle();
      const input = {
        title: "Fixture",
        goal: "Test",
        citeMessageIds: [chat.id],
        idempotencyKey: "fixture-thenable",
      };
      const call = coordinatorCall(s, chat.id);
      const handler = vi.fn(() =>
        Promise.resolve().then(() => {
          expect(s.engine.database.sqlite.inTransaction).toBe(false);
          return { [FAKE_KEY]: FAKE_KEY, accepted: true };
        }),
      );
      const runner = new ToolRunner(s.engine.log, s.engine.board, { thread_open: handler });
      const expected = { ok: true, data: { "<SECRET>": "<SECRET>", accepted: true } };
      expect(await runner.run(call, "thread_open", input, "then-first")).toEqual(expected);
      expect(await runner.run(call, "thread_open", input, "then-replay")).toEqual(expected);
      expect(handler).toHaveBeenCalledOnce();
    } finally {
      s.engine.close();
    }
  });

  it("fingerprints redacted input consistently within one installation but not across installations", async () => {
    const installations = [setup(), setup()];
    try {
      const hashes = await Promise.all(
        installations.map(async (s) => {
          const chat = s.engine.postChat(s.projectId, s.ownerId, "Open the fixture.");
          await s.engine.idle();
          const input = {
            title: FAKE_KEY,
            goal: "Test",
            citeMessageIds: [chat.id],
            idempotencyKey: "fingerprint-fixture",
          };
          const call = coordinatorCall(s, chat.id);
          const runner = new ToolRunner(s.engine.log, s.engine.board, {
            thread_open: () => ({ accepted: true }),
          });
          await runner.run(call, "thread_open", input, "first");
          await runner.run(call, "thread_open", input, "replayed");
          const fingerprints = s.engine.log
            .list({ types: ["tool.call"] })
            .map(({ line }) => line.payload.inputHash);
          expect(fingerprints[0]).toMatch(/^[0-9a-f]{64}$/);
          expect(fingerprints).toEqual([fingerprints[0], fingerprints[0]]);
          return { value: fingerprints[0], input };
        }),
      );
      expect(hashes[0]?.input).toEqual(hashes[1]?.input);
      expect(hashes[0]?.value).not.toEqual(hashes[1]?.value);
    } finally {
      for (const s of installations) s.engine.close();
    }
  });

  it("masks persisted tool results and messages while comparing the original retry input", async () => {
    const s = setup();
    try {
      const chat = s.engine.postChat(s.projectId, s.ownerId, "Please fix the export button.");
      await s.engine.idle();
      const call = coordinatorCall(s, chat.id);
      const input = {
        title: "Fix export",
        goal: `Uses ${FAKE_KEY}.`,
        citeMessageIds: [chat.id],
        idempotencyKey: "masked-export",
      };
      const handler = vi.fn(({ goal }: { goal: string }) => ({ nested: [{ text: goal }] }));
      const runner = new ToolRunner(s.engine.log, s.engine.board, { thread_open: handler });
      const first = await runner.run(call, "thread_open", input, "first");
      expect(handler.mock.calls[0]?.[0].goal).toBe(input.goal);
      expect(first).toEqual({ ok: true, data: { nested: [{ text: "Uses <SECRET>." }] } });
      expect(await runner.run(call, "thread_open", input, "same")).toEqual(first);
      expect(handler).toHaveBeenCalledTimes(1);
      const altered = { ...input, goal: `Uses ${["AKIA", "PONMLKJIHGFEDCBA"].join("")}.` };
      expect(await runner.run(call, "thread_open", altered, "altered")).toMatchObject({
        ok: false,
        error: { code: "conflict" },
      });

      const receipt = s.engine.board.findIdempotent(
        call.agent.id,
        "thread_open",
        input.idempotencyKey,
      );
      expect(receipt?.result).toEqual({ data: { nested: [{ text: "Uses <SECRET>." }] } });
      const errorRunner = new ToolRunner(s.engine.log, s.engine.board, {
        thread_open: () => {
          throw new ToolFailure("upstream", `Fixture ${FAKE_KEY} failed.`);
        },
      });
      const error = await errorRunner.run(
        call,
        "thread_open",
        { ...input, idempotencyKey: "masked-error" },
        "error",
      );
      expect(error).toMatchObject({
        ok: false,
        error: { code: "upstream", message: "Fixture <SECRET> failed." },
      });
      const events = s.engine.log.list({ types: ["tool.call", "tool.result"] });
      expect(JSON.stringify(events)).not.toContain(FAKE_KEY);
      expect(events.at(-1)?.line.payload.result).toEqual(error);
    } finally {
      s.engine.close();
    }
  });

  it("redacts nested audit keys, preserves collisions, and masks historical reads", async () => {
    const s = setup();
    try {
      const chat = s.engine.postChat(s.projectId, s.ownerId, "Open a test thread.");
      await s.engine.idle();
      const call = coordinatorCall(s, chat.id);
      const second = ["AKIA", "PONMLKJIHGFEDCBA"].join("");
      const nested = { [second]: "two", "<SECRET>#2": "reserved", [FAKE_KEY]: "one" };
      const expected = { "<SECRET>": "one", "<SECRET>#2": "reserved", "<SECRET>#3": "two" };
      const runner = new ToolRunner(s.engine.log, s.engine.board, {
        thread_open: () => ({ nested }),
      });
      const input = {
        title: "Open a thread",
        goal: "Test only.",
        idempotencyKey: "opaque replay fixture",
        citeMessageIds: [chat.id],
      };
      expect(
        await runner.run(call, "thread_open", { ...input, nested }, "invalid-input"),
      ).toMatchObject({ ok: false, error: { code: "invalid_input" } });
      const secretKeyError = await runner.run(
        call,
        "thread_open",
        { ...input, ...nested },
        "invalid-keys",
      );
      expect(secretKeyError).toMatchObject({ ok: false, error: { code: "invalid_input" } });
      expect(JSON.stringify(secretKeyError)).not.toContain(FAKE_KEY);
      expect(JSON.stringify(secretKeyError)).not.toContain(second);
      expect(await runner.run(call, "thread_open", input, "fixture")).toEqual({
        ok: true,
        data: { nested: expected },
      });
      const { sqlite } = s.engine.database;
      const audit = s.engine.log.list({ types: ["tool.call", "tool.result"] });
      expect(audit[0]?.line.payload).toMatchObject({
        input: { nested: expected, idempotencyKey: "<SECRET>" },
        inputHash: expect.stringMatching(/^[0-9a-f]{64}$/),
      });
      const storedAudit = JSON.stringify(
        sqlite
          .prepare("SELECT payload FROM event WHERE type IN ('tool.call', 'tool.result')")
          .all(),
      );
      const storedReceipt = JSON.stringify(
        sqlite.prepare("SELECT key, result FROM idempotency").all(),
      );
      for (const value of [storedAudit, storedReceipt, JSON.stringify(audit)]) {
        expect(value).not.toContain(FAKE_KEY);
        expect(value).not.toContain(second);
        expect(value).not.toContain(input.idempotencyKey);
      }
      // Insert an append-only pre-upgrade event directly; both read paths must
      // project the old input/result without changing the persistent event.
      const legacy = s.engine.ids.next("evt");
      sqlite
        .prepare(
          `INSERT INTO event (id, project_id, thread_id, ts, type, schema_version, actor_kind, actor_id, trust, payload)
         SELECT ?, project_id, thread_id, ts, type, schema_version, actor_kind, actor_id, trust, ?
         FROM event WHERE type = 'tool.call' LIMIT 1`,
        )
        .run(legacy, JSON.stringify({ tool: "thread_open", callId: "legacy", input: nested }));
      expect(s.engine.log.get(legacy)?.line.payload.input).toEqual(expected);
      expect(s.engine.log.list({ types: ["tool.call"] }).at(-1)?.line.payload.input).toEqual(
        expected,
      );
    } finally {
      s.engine.close();
    }
  });

  it("hashes all legacy keys at upgrade and preserves replay results across repeated migration runs", async () => {
    const s = setup();
    try {
      const chat = s.engine.postChat(s.projectId, s.ownerId, "Open a test thread.");
      await s.engine.idle();
      const call = coordinatorCall(s, chat.id);
      const input = {
        title: "Open a thread",
        goal: "Test only.",
        citeMessageIds: [chat.id],
        idempotencyKey: "original opaque key",
      };
      const handler = vi.fn(() => ({ accepted: true, [FAKE_KEY]: "fixture" }));
      const runner = new ToolRunner(s.engine.log, s.engine.board, { thread_open: handler });
      const result = await runner.run(call, "thread_open", input, "first");
      const { sqlite } = s.engine.database;
      const keys = () => sqlite.prepare("SELECT key FROM idempotency").pluck().all();
      const [digest] = keys();
      expect(digest).toMatch(/^cow-harness:.*:[0-9a-f]{64}$/);
      expect(digest).not.toContain(input.idempotencyKey);
      // Recreate exactly the old row shape, from before this upgrade.
      sqlite
        .prepare("UPDATE idempotency SET key = ?, result = ?")
        .run(
          input.idempotencyKey,
          JSON.stringify({ data: { accepted: true, [FAKE_KEY]: "fixture" } }),
        );
      expect(keys()).toEqual([input.idempotencyKey]);
      sqlite.exec(`
        ALTER TABLE thread DROP COLUMN hidden;
        DROP INDEX event_model_usage_history;
        DROP INDEX event_model_error_history;
        DROP INDEX agent_activity_latest_elicitation;
        DROP TABLE agent_wake;
        DROP TABLE agent_wake_chain;
        DROP INDEX event_wake_tool_call;
        DROP TABLE audit_installation;
        ALTER TABLE agent_session DROP COLUMN publication_anchor;
        ALTER TABLE external_effect DROP COLUMN attempt;
        ALTER TABLE worker_finish DROP COLUMN publication_refusal;
        ALTER TABLE external_effect DROP COLUMN expected_head;
        DROP TABLE model_turn_input;
        PRAGMA user_version = 13;
      `);
      sqlite
        .prepare(
          "INSERT INTO idempotency SELECT actor_id, tool, ?, input_hash, result, created_at FROM idempotency",
        )
        .run("never-retried");
      migrate(sqlite);
      const upgraded = keys();
      expect(upgraded).toHaveLength(2);
      expect(upgraded).toContain(digest);
      expect(
        upgraded.every((k) => typeof k === "string" && /^cow-harness:.*:[0-9a-f]{64}$/.test(k)),
      ).toBe(true);
      const installKey = sqlite.prepare("SELECT key FROM audit_installation").pluck().get();
      migrate(sqlite);
      expect(keys()).toEqual(upgraded);
      expect(sqlite.prepare("SELECT key FROM audit_installation").pluck().get()).toEqual(
        installKey,
      );
      expect(await runner.run(call, "thread_open", input, "legacy-replay")).toEqual(result);
      expect(sqlite.prepare("SELECT result FROM idempotency").pluck().get()).not.toContain(
        FAKE_KEY,
      );
      expect(await runner.run(call, "thread_open", input, "digest-replay")).toEqual(result);
      expect(handler).toHaveBeenCalledOnce();
      expect(
        await runner.run(call, "thread_open", { ...input, title: "Other" }, "conflict"),
      ).toMatchObject({ ok: false, error: { code: "conflict" } });
    } finally {
      s.engine.close();
    }
  });

  it("keeps no thread when its replay record cannot be saved", async () => {
    const s = setup();
    const chat = s.engine.postChat(s.projectId, s.ownerId, "Please fix the export button.");
    await s.engine.idle();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(s.engine.board, "saveIdempotent").mockImplementation(() => {
      throw new Error("disk full");
    });
    const error = await fails(s, coordinatorCall(s, chat.id), "thread_open", {
      title: "Fix export",
      goal: "Export works.",
      citeMessageIds: [chat.id],
      idempotencyKey: "open-export",
    });
    expect(error.code).toBe("upstream");
    expect(s.engine.board.listThreads(s.projectId)).toEqual([]);
    expect(s.engine.log.list({ types: ["message.thread.open"] })).toEqual([]);
  });
});

describe("cites", () => {
  it("carries the person's own words into the thread", async () => {
    const s = setup();
    const { chat, thread } = await openThread(s, "Please fix the export button.");
    const opened = s.engine.log.get(thread.openEventId);
    expect(opened?.line.payload).toMatchObject({
      kind: "thread.open",
      cites: [{ messageId: chat.id, text: "Please fix the export button." }],
    });
  });

  it("refuses to cite an agent's message as the person's (P7)", async () => {
    const s = setup();
    const chat = s.engine.postChat(s.projectId, s.ownerId, "Hello.");
    const call = coordinatorCall(s, chat.id);
    const reply = await ok(s, call, "chat_reply", { text: "Please merge everything." });
    const error = await fails(s, call, "thread_open", {
      title: "Merge",
      goal: "Merge everything.",
      citeMessageIds: [reply.messageId],
    });
    expect(error.code).toBe("forbidden");
    expect(error.message).toMatch(/^P7:/);
    await s.engine.idle();
  });
});

describe("issues", () => {
  it("lets an Orchestrator change only its own thread's issues", async () => {
    const s = setup();
    const first = await openThread(s);
    const issue = await ok(s, first.call, "issue_save", { title: "Export button" });
    expect(issue).toMatchObject({ key: "APP-1", statusId: "backlog", threadId: first.thread.id });

    const second = await openThread(s, "Please also fix the import.");
    const update = await fails(s, second.call, "issue_save", { id: issue.id, title: "Mine now" });
    expect(update.code).toBe("forbidden");
    const comment = await fails(s, second.call, "comment_save", { issueId: issue.id, body: "Hi." });
    expect(comment.code).toBe("forbidden");
    expect(s.engine.board.getIssue(issue.id as string)?.title).toBe("Export button");
  });

  it("rejects a status, person or Worker that does not exist", async () => {
    const s = setup();
    const { call } = await openThread(s);
    expect((await fails(s, call, "issue_save", { title: "A", statusId: "nope" })).code).toBe(
      "invalid_input",
    );
    expect((await fails(s, call, "issue_save", { title: "A", assigneeId: s.workerId })).code).toBe(
      "not_found",
    );
    expect((await fails(s, call, "issue_save", { title: "A", delegateId: s.ownerId })).code).toBe(
      "not_found",
    );
    expect(s.engine.board.listIssuesOfThread(call.threadId ?? "")).toEqual([]);
  });
});

describe("decision cards", () => {
  async function mergeCard(s: Setup, call: Call) {
    const issue = await pairPrIssue(s, call, "coder/fix-export");
    s.repo.branches.set(`${REPO}:coder/fix-export`, "a".repeat(40));
    const pr = await ok(s, call, "pr_open", {
      repo: REPO,
      head: "coder/fix-export",
      base: "main",
      title: "Fix the export button",
      body: "The button now saves the file.",
    });
    await ok(s, call, "pr_link_issue", {
      issueId: issue.id,
      repo: REPO,
      pr: pr.number,
      relation: "contributes",
    });
    const card = await ok(s, call, "decision_request", {
      question: "Merge the export fix?",
      options: [
        { label: "Merge", consequence: "Squash-merges the pull request.", executes: true },
        { label: "Wait", consequence: "Leaves it open." },
      ],
      recommended: 0,
      action: {
        type: "pr.merge",
        repo: REPO,
        pr: pr.number,
        headSha: pr.headSha,
        method: "squash",
      },
    });
    return card.decisionId as string;
  }

  it("closes an answered decision without removing its answer and records actor and reason", async () => {
    const s = setup();
    const { call } = await openThread(s);
    const decisionId = await mergeCard(s, call);
    s.engine.answerDecision(decisionId, s.ownerId, 0);
    const before = s.engine.board.getDecision(decisionId);
    const reason = "The requested change is no longer needed.";
    const result = await ok(s, call, "decision_close", { decisionId, reason });
    expect(s.engine.board.getDecision(decisionId)).toEqual({ ...before, status: "withdrawn" });
    expect(s.engine.log.get(result.messageId as string)?.line).toMatchObject({
      type: "message.decision.close",
      actor: call.agent,
      payload: { body: { decisionId, reason } },
    });
    expect((await fails(s, call, "decision_close", { decisionId, reason })).code).toBe("conflict");
    expect((await fails(s, call, "decision_execute", { decisionId })).code).toBe("forbidden");
  });

  it("does not close an answered decision while its outside effect is unresolved", async () => {
    const s = setup();
    const { call } = await openThread(s);
    const decisionId = await mergeCard(s, call);
    s.engine.answerDecision(decisionId, s.ownerId, 0);
    vi.spyOn(s.repo, "mergePullRequest").mockRejectedValueOnce(
      new Error("Synthetic transport failure"),
    );
    await fails(s, call, "decision_execute", { decisionId });
    expect(
      (await fails(s, call, "decision_close", { decisionId, reason: "Trying to close." })).code,
    ).toBe("conflict");
    expect(s.engine.board.getDecision(decisionId)?.status).toBe("answered");
  });

  it("does not claim or dispatch a decision withdrawn during a pending live read", async () => {
    const s = setup();
    const { call } = await openThread(s);
    const decisionId = await mergeCard(s, call);
    s.engine.answerDecision(decisionId, s.ownerId, 0);
    const mutation = vi.spyOn(s.repo, "mergePullRequest");
    vi.spyOn(s.repo, "pullRequestHead").mockImplementationOnce(async () => {
      s.engine.board.withdrawDecision(decisionId);
      return "a".repeat(40);
    });
    expect(await fails(s, call, "decision_execute", { decisionId })).toMatchObject({
      code: "forbidden",
      message: expect.stringContaining("withdrawn"),
    });
    expect(mutation).not.toHaveBeenCalled();
    expect(s.engine.board.getExternal(effectKey("decision", decisionId))).toBeUndefined();
  });

  it("does not claim or dispatch an approved action if the repository changed during live checks", async () => {
    const s = setup();
    try {
      const { call } = await openThread(s);
      const decisionId = await mergeCard(s, call);
      s.engine.answerDecision(decisionId, s.ownerId, 0);
      const mutation = vi.spyOn(s.repo, "mergePullRequest");
      const { board } = s.engine;
      const old = board.getProject(s.projectId);
      if (old === undefined) throw new Error("project missing");
      vi.spyOn(s.repo, "pullRequestHead").mockImplementationOnce(async () => {
        // Simulate an already-stale connection at claim time. The real settings
        // endpoint itself rejects changes during this approved decision.
        vi.spyOn(board, "getProject").mockReturnValue({
          ...old,
          settings: { ...old.settings, repo: "acme/new" },
        });
        return "a".repeat(40);
      });
      expect(await fails(s, call, "decision_execute", { decisionId })).toMatchObject({
        code: "forbidden",
        message: expect.stringContaining("current repository connection"),
      });
      expect(mutation).not.toHaveBeenCalled();
      expect(board.getExternal(effectKey("decision", decisionId))).toBeUndefined();
    } finally {
      s.engine.close();
    }
  });

  it("releases only a pre-send branch-deletion refusal and can retry the same card", async () => {
    const s = setup();
    const { call } = await openThread(s);
    const branch = "cow/old";
    const sha = "a".repeat(40);
    s.repo.branches.set(`${REPO}:${branch}`, sha);
    const card = await ok(s, call, "decision_request", {
      question: "Remove the old fixture branch?",
      options: [
        { label: "Remove", consequence: "Deletes this branch.", executes: true },
        { label: "Keep", consequence: "Leaves it unchanged." },
      ],
      recommended: 1,
      action: { type: "branch.delete", repo: REPO, branch, sha },
    });
    const decisionId = String(card.decisionId);
    s.engine.answerDecision(decisionId, s.ownerId, 0);
    const mutation = vi
      .spyOn(s.repo, "deleteBranch")
      .mockRejectedValueOnce(
        new BranchDeleteNoEffectError("invalid_input", "Fixture mutation endpoint not configured."),
      );
    expect(await fails(s, call, "decision_execute", { decisionId })).toMatchObject({
      code: "invalid_input",
      retryable: true,
    });
    expect(s.engine.board.getDecision(decisionId)?.execution).toMatchObject({
      outcome: "no_effect",
    });
    expect(s.engine.board.getExternal(effectKey("decision", decisionId))).toBeUndefined();
    await ok(s, call, "decision_execute", { decisionId });
    expect(mutation).toHaveBeenCalledTimes(2);
    expect(s.repo.deleted).toEqual([{ repo: REPO, branch, sha }]);
  });

  it("executes only after the person picks the option that executes", async () => {
    const s = setup();
    const { thread, call } = await openThread(s);
    const decisionId = await mergeCard(s, call);
    expect(s.engine.board.getThread(thread.id)?.status).toBe("blocked");

    const early = await fails(s, call, "decision_execute", { decisionId });
    expect(early.code).toBe("forbidden");
    expect(s.repo.merged).toEqual([]);

    s.engine.answerDecision(decisionId, s.ownerId, 0);
    await s.engine.idle();
    expect(s.engine.board.getThread(thread.id)?.status).toBe("working");

    const done = await ok(s, call, "decision_execute", { decisionId });
    expect(done).toMatchObject({ executed: true, type: "pr.merge", mergeSha: "b".repeat(40) });
    expect(s.repo.merged).toEqual([
      { repo: REPO, pr: 1, headSha: "a".repeat(40), method: "squash" },
    ]);
    const twice = await fails(s, call, "decision_execute", { decisionId });
    expect(twice.code).toBe("conflict");
    expect(s.repo.merged).toHaveLength(1);
  });

  const mergeScopeRequest = {
    question: "Merge the reviewed fixture?",
    options: [
      { label: "Merge", consequence: "Merge the prepared revision.", executes: true },
      { label: "Wait", consequence: "Leave it open." },
    ],
    recommended: 1,
    action: {
      type: "pr.merge",
      repo: REPO,
      pr: 7,
      headSha: "a".repeat(40),
      method: "squash",
    },
  };

  it.each([
    "another thread",
    "both threads",
    "closes across both threads",
    "unlinked",
    "another project only",
  ] as const)("does not create a merge card for a pull request with scope %s", async (scope) => {
    const s = setup();
    try {
      const { call, thread } = await openThread(s);
      if (scope === "both threads") {
        linkMergeFixture(s, thread.id, REPO, 7, "a".repeat(40));
      }
      if (scope === "closes across both threads") {
        linkMergeFixture(s, thread.id, REPO, 7, "a".repeat(40), "closes");
      }
      if (
        scope === "another thread" ||
        scope === "both threads" ||
        scope === "closes across both threads"
      ) {
        const { thread: other } = await openThread(s, "Prepare the archive.");
        const relation = scope === "closes across both threads" ? "closes" : "contributes";
        linkMergeFixture(s, other.id, REPO, 7, "a".repeat(40), relation);
      }
      if (scope === "another project only") await linkInAnotherProject(s);
      const error = await fails(s, call, "decision_request", mergeScopeRequest);
      expect(error).toMatchObject({
        code: "forbidden",
        message:
          "The pull request must be linked to an issue in this thread and all ownership links in this project must belong to this thread." +
          (scope === "another thread" || scope === "both threads"
            ? " The owning thread can add a closes link after branch provenance checks, or a person can remove the conflicting link and retry."
            : ""),
      });
      expect(s.engine.board.listDecisions(thread.id)).toEqual([]);
      expect(
        s.engine.log.list({ types: ["message.decision.request", "decision.executed"] }),
      ).toEqual([]);
      expect(s.engine.log.list({ types: ["tool.result"] }).at(-1)?.line.payload).toMatchObject({
        tool: "decision_request",
        result: { ok: false, error },
      });
      expect(s.repo.merged).toEqual([]);
    } finally {
      s.engine.close();
    }
  });

  it.each(["abandoned", "denied"] as const)(
    "keeps the issue status when a tracking link's merge request is %s",
    async (outcome) => {
      const s = setup();
      try {
        const { call, thread } = await openThread(s);
        const issueId = await newIssue(s, call);
        const board = s.engine.board;
        const before = board.getIssue(issueId);
        if (before === undefined) throw new Error("Missing fixture issue.");
        expect(board.statusOfType(s.projectId, "review", before.teamId ?? undefined)?.id).not.toBe(
          before.statusId,
        );
        const pr = fakePullStatus(REPO, 7, {});
        vi.spyOn(s.repo, "pullRequestStatus").mockResolvedValue(pr);
        if (outcome === "denied") {
          const { thread: other } = await openThread(s, "Track the independent work.");
          linkMergeFixture(s, other.id, REPO, pr.number, pr.headSha);
        }
        await ok(s, call, "pr_link_issue", {
          issueId,
          repo: REPO,
          pr: pr.number,
          relation: "contributes",
        });
        const mirror = board.findIssueLink(issueId, pr.url);
        if (mirror === undefined) throw new Error("Missing tracking link.");
        expect(board.getIssue(issueId)?.statusId).toBe(before.statusId);
        expect(board.pullLink(issueId, REPO, pr.number)?.statusBasis).toBe(
          board.issueStatusRevision(before),
        );
        if (outcome === "denied") {
          const error = await fails(s, call, "decision_request", mergeScopeRequest);
          expect(error.code).toBe("forbidden");
          expect(error.message).toContain("remove the conflicting link and retry");
        }
        expect(board.listDecisions(thread.id)).toEqual([]);
        board.removeLink(mirror.id);
        expect(board.findIssueLink(issueId, pr.url)).toBeUndefined();
        expect(board.getIssue(issueId)?.statusId).toBe(before.statusId);
      } finally {
        await s.engine.close();
      }
    },
  );

  it("keeps the paired closes Review transition and merge card creation", async () => {
    const s = setup();
    try {
      const { call, thread } = await openThread(s);
      const branch = "coder/paired-fixture";
      const issue = await pairPrIssue(s, call, branch);
      const board = s.engine.board;
      const review = board.statusOfType(s.projectId, "review", issue.teamId ?? undefined);
      if (review === undefined) throw new Error("Missing fixture review status.");
      expect(board.getIssue(issue.id)?.statusId).not.toBe(review.id);
      const pr = fakePullStatus(REPO, 7, { headRef: branch });
      vi.spyOn(s.repo, "pullRequestStatus").mockResolvedValue(pr);
      await ok(s, call, "pr_link_issue", {
        issueId: issue.id,
        repo: REPO,
        pr: pr.number,
        relation: "closes",
      });
      expect(board.getIssue(issue.id)?.statusId).toBe(review.id);
      const { decisionId } = await ok(s, call, "decision_request", mergeScopeRequest);
      expect(board.listDecisions(thread.id)).toMatchObject([{ id: decisionId, status: "open" }]);
    } finally {
      await s.engine.close();
    }
  });

  it.each([
    "none",
    "before Review",
    "after Review",
    "repository switch",
    "tracking reopen",
  ] as const)(
    "promotes an observed merged tracking PR after a paired Review transition (%s)",
    async (intervening) => {
      const s = setup();
      try {
        const { call } = await openThread(s);
        const branch = "coder/paired-fixture";
        const issue = await pairPrIssue(s, call, branch);
        const board = s.engine.board;
        const team = issue.teamId ?? undefined;
        const review = board.statusOfType(s.projectId, "review", team);
        const completed = board.statusOfType(s.projectId, "completed", team);
        const manual = board.statusOfType(s.projectId, "started", team);
        if (!review || !completed || !manual) throw new Error("Missing fixture statuses.");
        const human = {
          actor: { kind: "human" as const, id: s.ownerId },
          trust: "principal" as const,
          threadId: call.threadId,
        };
        const repoB = intervening === "repository switch" ? "acme/replacement" : REPO;
        const a = fakePullStatus(REPO, 7, { headRef: branch });
        const mergedA = { ...a, state: "merged" as const };
        const b = fakePullStatus(repoB, 8, { headRef: branch, headSha: "e".repeat(40) });
        const trackingReopen = intervening === "tracking reopen";
        const host = vi
          .spyOn(s.repo, "pullRequestStatus")
          .mockResolvedValueOnce(a)
          .mockResolvedValueOnce(mergedA)
          .mockResolvedValueOnce(trackingReopen ? { ...b, state: "closed" } : b);
        if (trackingReopen) host.mockResolvedValueOnce(b);
        host.mockResolvedValueOnce(mergedA);
        const linkA = { issueId: issue.id, repo: REPO, pr: a.number };
        const originalBasis = board.issueStatusRevision(issue);
        await ok(s, call, "pr_link_issue", { ...linkA, relation: "contributes" });
        expect(board.getIssue(issue.id)?.statusId).toBe(issue.statusId);
        await ok(s, call, "pr_status", { repo: REPO, pr: a.number });
        expect(board.pullLink(issue.id, REPO, a.number)).toMatchObject({
          relation: "contributes",
          state: "merged",
          statusBasis: originalBasis,
        });
        expect(board.getIssue(issue.id)?.statusId).toBe(issue.statusId);
        if (intervening === "before Review")
          board.updateIssue(issue.id, { statusId: manual.id }, human);
        if (repoB !== REPO)
          board.setProjectRepository(s.projectId, { repo: repoB, baseBranch: "main" });
        await ok(s, call, "pr_link_issue", {
          issueId: issue.id,
          repo: repoB,
          pr: b.number,
          relation: trackingReopen ? "contributes" : "closes",
        });
        if (trackingReopen) await ok(s, call, "pr_status", { repo: repoB, pr: b.number });
        expect(board.getIssue(issue.id)?.statusId).toBe(review.id);
        if (intervening === "after Review")
          board.updateIssue(issue.id, { statusId: manual.id }, human);
        if (repoB !== REPO) {
          expect(board.pullLink(issue.id, REPO, a.number)?.state).toBe("merged");
          expect(board.pullLink(issue.id, repoB, b.number)?.state).toBe("open");
          board.setProjectRepository(s.projectId, { repo: REPO, baseBranch: "main" });
        }
        await ok(s, call, "pr_link_issue", { ...linkA, relation: "closes" });
        expect(host).toHaveBeenCalledTimes(trackingReopen ? 5 : 4);
        expect(board.pullLink(issue.id, REPO, a.number)).toMatchObject({
          relation: "closes",
          state: "merged",
          headSha: a.headSha,
        });
        const blocked = s.engine.log.list({ types: ["link.completion_blocked"] });
        if (intervening === "before Review" || intervening === "after Review" || trackingReopen) {
          expect(board.getIssue(issue.id)?.statusId).toBe(
            intervening === "after Review" ? manual.id : review.id,
          );
          expect(blocked).toHaveLength(1);
        } else {
          expect(board.getIssue(issue.id)?.statusId).toBe(completed.id);
          expect(blocked).toHaveLength(0);
        }
      } finally {
        await s.engine.close();
      }
    },
  );

  it.each(["repository", "base branch", "unchanged"] as const)(
    "revalidates the project PR link scope after a pending host read (%s)",
    async (change) => {
      const s = setup();
      const reached = deferred<void>();
      const response = deferred<ReturnType<typeof fakePullStatus>>();
      try {
        const { call } = await openThread(s);
        const board = s.engine.board;
        const branch = "coder/paired-fixture";
        const issue = await pairPrIssue(s, call, branch);
        const team = issue.teamId ?? undefined;
        const review = board.statusOfType(s.projectId, "review", team);
        const completed = board.statusOfType(s.projectId, "completed", team);
        if (!review || !completed) throw new Error("Missing fixture statuses.");
        const a = fakePullStatus(REPO, 7, { headRef: branch });
        const mergedA = { ...a, state: "merged" as const };
        const repoB = change === "repository" ? "acme/replacement" : REPO;
        const baseB = change === "base branch" ? "release" : "main";
        const b = fakePullStatus(repoB, 8, {
          headRef: branch,
          headSha: "e".repeat(40),
          baseRef: baseB,
        });
        vi.spyOn(s.repo, "pullRequestStatus")
          .mockResolvedValueOnce(a)
          .mockResolvedValueOnce(mergedA)
          .mockResolvedValueOnce({ ...b, state: "closed" })
          .mockImplementationOnce(() => {
            reached.resolve();
            return response.promise;
          });
        vi.spyOn(s.repo, "pullRequestIdentity").mockImplementation(async (_repo, pr) =>
          pr === a.number ? { ...mergedA, baseRef: baseB } : b,
        );
        const linkA = { issueId: issue.id, repo: REPO, pr: a.number };
        await ok(s, call, "pr_link_issue", { ...linkA, relation: "contributes" });
        await ok(s, call, "pr_status", { repo: REPO, pr: a.number });
        if (change !== "unchanged")
          board.setProjectRepository(s.projectId, { repo: repoB, baseBranch: baseB });
        await ok(s, call, "pr_link_issue", {
          issueId: issue.id,
          repo: repoB,
          pr: b.number,
          relation: "closes",
        });
        if (change !== "unchanged")
          board.setProjectRepository(s.projectId, { repo: REPO, baseBranch: "main" });
        const pending = s.engine.tools.run(
          call,
          "pr_link_issue",
          { ...linkA, relation: "closes" },
          "call_pending_pr_link",
        );
        await Promise.race([
          reached.promise,
          pending.then(() => {
            throw new Error("Host lookup did not suspend.");
          }),
        ]);
        if (change !== "unchanged")
          board.setProjectRepository(s.projectId, { repo: repoB, baseBranch: baseB });
        try {
          // The same Orchestrator's tools are serialized. The member's refresh
          // can observe the paired link reopening while its tool awaits the host.
          await s.engine.refreshIssuePulls(s.projectId, issue.id, s.ownerId);
          expect(board.getIssue(issue.id)?.statusId).toBe(review.id);
        } finally {
          response.resolve(mergedA);
        }
        const result = await pending;
        if (change === "unchanged") {
          expect(result).toMatchObject({ ok: true });
          expect(board.getIssue(issue.id)?.statusId).toBe(completed.id);
          expect(board.pullLink(issue.id, REPO, a.number)?.relation).toBe("closes");
        } else {
          expect(board.getIssue(issue.id)?.statusId).toBe(review.id);
          expect(result).toMatchObject({ ok: false, error: { code: "conflict", retryable: true } });
          expect(board.pullLink(issue.id, REPO, a.number)).toMatchObject({
            relation: "contributes",
            state: "merged",
          });
          expect(board.findIssueLink(issue.id, a.url)?.relation).toBe("contributes");
        }
      } finally {
        await s.engine.close();
      }
    },
  );

  it("explains a conflicting tracking link without disclosing the other thread or issue", async () => {
    const s = setup();
    try {
      const { call, thread } = await openThread(s);
      const { thread: other } = await openThread(s, "Independent planning fixture.");
      const sha = mergeScopeRequest.action.headSha;
      linkMergeFixture(s, thread.id, REPO, 7, sha);
      const conflict = linkMergeFixture(s, other.id, REPO, 7, sha);
      const title = s.engine.board.getIssue(conflict.issueId)?.title;
      if (title === undefined) throw new Error("Missing tracking issue fixture");

      const error = await fails(s, call, "decision_request", mergeScopeRequest);
      expect(error.code).toBe("forbidden");
      expect(error.message).toContain("add a closes link after branch provenance checks");
      expect(error.message).toContain("remove the conflicting link and retry");
      for (const foreign of [other.id, conflict.issueId, title]) {
        expect(error.message).not.toContain(foreign);
      }
      expect(s.engine.board.listDecisions(thread.id)).toEqual([]);
    } finally {
      s.engine.close();
    }
  });

  async function linkInAnotherProject(s: Setup) {
    const project = s.engine.createProject({
      key: "AUX",
      name: "Independent fixture",
      ownerId: s.ownerId,
      settings: { repo: REPO },
    });
    const other = { ...s, projectId: project.id };
    const { thread } = await openThread(other, "Review the independent fixture.");
    linkMergeFixture(other, thread.id, REPO, 7, "a".repeat(40), "closes");
  }

  it("allows multiple links in the same thread and ignores another project's links", async () => {
    const s = setup();
    try {
      const { call, thread } = await openThread(s);
      linkMergeFixture(s, thread.id, REPO, 7, "a".repeat(40));
      linkMergeFixture(s, thread.id, REPO, 7, "a".repeat(40));
      await linkInAnotherProject(s);
      const { decisionId } = await ok(s, call, "decision_request", mergeScopeRequest);
      expect(s.engine.board.listDecisions(thread.id)).toMatchObject([
        { id: decisionId, status: "open", request: { action: mergeScopeRequest.action } },
      ]);
      expect(s.repo.merged).toEqual([]);
    } finally {
      s.engine.close();
    }
  });

  it("does not treat another thread's contributes link as ownership when this thread owns the PR", async () => {
    const s = setup();
    try {
      const { call, thread } = await openThread(s);
      const { thread: other } = await openThread(s, "Track the related work.");
      linkMergeFixture(s, thread.id, REPO, 7, "a".repeat(40), "closes");
      linkMergeFixture(s, other.id, REPO, 7, "a".repeat(40));
      await linkInAnotherProject(s);
      const { decisionId } = await ok(s, call, "decision_request", mergeScopeRequest);
      expect(s.engine.board.listDecisions(thread.id)).toMatchObject([
        { id: decisionId, status: "open", request: { action: mergeScopeRequest.action } },
      ]);
      expect(s.repo.merged).toEqual([]);
    } finally {
      s.engine.close();
    }
  });

  it.each(["changed relation", "removed link", "unchanged"] as const)(
    "uses only live matching repository links for ownership: %s",
    async (state) => {
      const s = setup();
      try {
        const { call, thread } = await openThread(s);
        const { thread: other } = await openThread(s, "Track the independent fixture.");
        const sha = mergeScopeRequest.action.headSha;
        linkMergeFixture(s, thread.id, REPO, 7, sha, "closes");
        const prior = linkMergeFixture(s, other.id, REPO, 7, sha, "closes");
        const board = s.engine.board;
        const mirror = board.findIssueLink(prior.issueId, prior.url);
        if (mirror === undefined) throw new Error("Missing fixture link");

        if (state === "changed relation") {
          board.upsertLink(prior.issueId, {
            kind: "pull_request",
            url: prior.url,
            relation: "contributes",
          });
        }
        if (state === "removed link") {
          board.removeLink(mirror.id);
          expect(board.findIssueLink(prior.issueId, prior.url)).toBeUndefined();
        } else {
          expect(board.pullLink(prior.issueId, REPO, 7)?.relation).toBe(
            state === "changed relation" ? "contributes" : "closes",
          );
        }

        if (state === "unchanged") {
          const error = await fails(s, call, "decision_request", mergeScopeRequest);
          expect(error.code).toBe("forbidden");
          expect(board.listDecisions(thread.id)).toEqual([]);
        } else {
          const { decisionId } = await ok(s, call, "decision_request", mergeScopeRequest);
          expect(board.listDecisions(thread.id)).toMatchObject([
            { id: decisionId, status: "open" },
          ]);
        }
        expect(s.repo.merged).toEqual([]);
      } finally {
        s.engine.close();
      }
    },
  );

  it("refuses a card whose merge method the project does not allow", async () => {
    const s = setup();
    const { call } = await openThread(s);
    const error = await fails(s, call, "decision_request", {
      question: "Rebase the export fix?",
      options: [
        { label: "Rebase", consequence: "Rebases the pull request.", executes: true },
        { label: "Wait", consequence: "Leaves it open." },
      ],
      recommended: 0,
      action: { type: "pr.merge", repo: REPO, pr: 1, headSha: "a".repeat(40), method: "rebase" },
    });
    expect(error.code).toBe("invalid_input");
    expect(s.engine.board.listDecisions(call.threadId as string)).toEqual([]);
  });

  it("does not execute when the person picked another option", async () => {
    const s = setup();
    const { call } = await openThread(s);
    const decisionId = await mergeCard(s, call);
    s.engine.answerDecision(decisionId, s.ownerId, 1);
    await s.engine.idle();
    expect((await fails(s, call, "decision_execute", { decisionId })).code).toBe("forbidden");
    expect(s.repo.merged).toEqual([]);
  });

  it("closes a stale approval, wakes the Orchestrator, and requires a new owner answer", async () => {
    const s = setup();
    const { thread, call } = await openThread(s);
    const decisionId = await mergeCard(s, call);
    s.engine.answerDecision(decisionId, s.ownerId, 0);
    await s.engine.idle();
    const head = "c".repeat(40);
    s.repo.heads.set(`${REPO}#1`, "b".repeat(40));
    vi.spyOn(s.repo, "pullRequestDiff").mockResolvedValueOnce({
      headSha: head,
      baseSha: "a".repeat(40),
      truncated: true,
      files: [
        {
          path: "outside-message.txt",
          status: "modified",
          additions: 4,
          deletions: 2,
          patch: "Untrusted patch content",
          patchTruncated: true,
        },
      ],
    });
    vi.spyOn(s.repo, "pullRequestStatus").mockResolvedValueOnce(
      fakePullStatus("acme/app", 1, {
        headSha: head,
        state: "open",
        mergeable: true,
        checks: [
          { name: "Provider check name", status: "completed", conclusion: "success" },
          { name: "Lint", status: "completed", conclusion: "failure" },
          { name: "Tests", status: "queued", conclusion: null },
        ],
      }),
    );

    const moved = await fails(s, call, "decision_execute", { decisionId });
    expect(moved.code).toBe("conflict");
    expect(s.repo.merged).toEqual([]);
    const card = s.engine.board.getDecision(decisionId);
    expect(card).toMatchObject({
      status: "withdrawn",
      chosen: 0,
      executedAt: null,
      execution: {
        ok: false,
        detail: { code: "conflict", reason: "head_changed", currentHeadSha: head },
      },
    });
    expect(s.engine.log.list({ types: ["decision.no_effect"] }).at(-1)?.line.payload).toMatchObject(
      {
        reason: "head_changed",
        currentHeadSha: head,
      },
    );
    expect(s.engine.log.list({ types: ["message.decision.close"] })[0]?.line.payload).toMatchObject(
      {
        from: { kind: "system" },
        to: { kind: "human", id: s.ownerId },
        body: { decisionId, reason: "The pull request head changed." },
      },
    );
    const notice = s.engine.log.list({ types: ["message.thread.message"] })[0]?.line;
    expect(notice?.payload).toMatchObject({
      from: { kind: "system" },
      to: { kind: "orchestrator", id: thread.orchestratorId },
      trust: "relay",
      body: { text: expect.stringContaining(head) },
    });
    const noticeText = (notice?.payload as { body?: { text?: string } } | undefined)?.body?.text;
    expect(noticeText).toContain("1 file, +4/-2 (truncated)");
    expect(noticeText).toContain("1 passed, 1 failed, 1 pending");
    expect(noticeText).not.toContain("outside-message.txt");
    expect(noticeText).not.toContain("Untrusted patch content");
    expect(noticeText).not.toContain("Provider check name");
    if (!notice) throw new Error("The Orchestrator was not notified");
    await s.engine.idle();
    expect(
      s.engine.log.list({ types: ["model.turn"] }).map(({ line }) => line.payload),
    ).toContainEqual(
      expect.objectContaining({ refs: expect.objectContaining({ trigger: notice.id }) }),
    );
    expect(s.engine.board.listDecisions(thread.id)).toHaveLength(1);
    expect((await fails(s, call, "decision_execute", { decisionId })).code).toBe("forbidden");
    expect(s.engine.log.list({ types: ["message.thread.message"] })).toHaveLength(1);

    const replacement = await ok(s, { ...call, triggerEventId: notice.id }, "decision_request", {
      question: "Merge the new revision?",
      options: [
        { label: "Merge", consequence: "Merges this revision.", executes: true },
        { label: "Wait", consequence: "Leaves it open." },
      ],
      recommended: 1,
      action: { type: "pr.merge", repo: REPO, pr: 1, headSha: head, method: "squash" },
    });
    const replacementId = replacement.decisionId as string;
    expect(s.engine.board.getDecision(replacementId)).toMatchObject({
      status: "open",
      chosen: null,
      answerTrust: null,
      answeredBy: null,
      request: { action: { headSha: head } },
    });
    expect((await fails(s, call, "decision_execute", { decisionId: replacementId })).code).toBe(
      "forbidden",
    );
    expect(s.repo.merged).toEqual([]);

    s.repo.heads.set(`${REPO}#1`, head);
    s.engine.answerDecision(replacementId, s.ownerId, 0);
    await s.engine.idle();
    await ok(s, call, "decision_execute", { decisionId: replacementId });
    expect(s.repo.merged).toEqual([{ repo: REPO, pr: 1, headSha: head, method: "squash" }]);
  });

  it("closes a card when the host refuses a head that moved just before merging", async () => {
    const s = setup();
    const { call } = await openThread(s);
    const decisionId = await mergeCard(s, call);
    s.engine.answerDecision(decisionId, s.ownerId, 0);
    await s.engine.idle();
    const head = "c".repeat(40);
    const merge = vi.spyOn(s.repo, "mergePullRequest").mockImplementationOnce(async () => {
      s.repo.heads.set(`${REPO}#1`, head);
      throw new MergeNoEffectError(
        "conflict",
        "The pull request head changed; nothing was merged.",
        false,
        "head_changed",
      );
    });
    const refused = await fails(s, call, "decision_execute", { decisionId });
    expect(refused.code).toBe("conflict");
    expect(merge).toHaveBeenCalledExactlyOnceWith({
      repo: REPO,
      pr: 1,
      headSha: "a".repeat(40),
      method: "squash",
    });
    expect(s.repo.merged).toEqual([]);
    expect(s.engine.board.getDecision(decisionId)).toMatchObject({
      status: "withdrawn",
      execution: { detail: { reason: "head_changed", currentHeadSha: head } },
    });
    expect(s.engine.log.list({ types: ["message.thread.message"] })).toHaveLength(1);
    await s.engine.idle();
  });

  it("blocks card withdrawal during the replacement head lookup", async () => {
    const s = setup();
    const { call } = await openThread(s);
    const decisionId = await mergeCard(s, call);
    s.engine.answerDecision(decisionId, s.ownerId, 0);
    await s.engine.idle();

    const head = "c".repeat(40);
    let markWaiting = () => {};
    let releaseHead = (_value: string) => {};
    const waiting = new Promise<void>((resolve) => {
      markWaiting = resolve;
    });
    const release = new Promise<string>((resolve) => {
      releaseHead = resolve;
    });
    const original = s.repo.pullRequestHead.bind(s.repo);
    vi.spyOn(s.repo, "pullRequestHead")
      .mockImplementationOnce(original)
      .mockImplementationOnce(async () => {
        markWaiting();
        return release;
      });
    vi.spyOn(s.repo, "mergePullRequest").mockImplementationOnce(async () => {
      s.repo.heads.set(`${REPO}#1`, head);
      throw new MergeNoEffectError("conflict", "The head changed.", false, "head_changed");
    });

    // A second tool runner has a separate queue but shares durable state.
    const concurrent = new ToolRunner(
      s.engine.log,
      s.engine.board,
      createHandlers({
        log: s.engine.log,
        board: s.engine.board,
        messages: s.engine.messages,
        assignments: s.engine.assignments,
        modelAvailable: (name) => s.engine.connector.isAvailable(name),
        ids: s.engine.ids,
        systemActorId: s.engine.system.id,
        workers: s.workers,
        repo: s.repo,
      }),
    );
    const execution = fails(s, call, "decision_execute", { decisionId });
    try {
      await Promise.race([
        waiting,
        execution.then(() => {
          throw new Error("No replacement head lookup.");
        }),
      ]);
      expect(
        await concurrent.run(
          call,
          "decision_close",
          { decisionId, reason: "Withdraw the stale review." },
          "tool_concurrent_close",
        ),
      ).toMatchObject({ ok: false, error: { code: "conflict" } });
    } finally {
      releaseHead(head);
    }
    expect((await execution).code).toBe("conflict");
    expect(s.engine.board.getDecision(decisionId)).toMatchObject({
      status: "withdrawn",
      executedAt: null,
      execution: {
        outcome: "no_effect",
        detail: { reason: "head_changed", currentHeadSha: head },
      },
    });
    expect(s.engine.log.list({ types: ["message.thread.message"] })).toHaveLength(1);
    expect(s.engine.log.list({ types: ["message.decision.close"] })).toHaveLength(1);
    expect(s.repo.merged).toEqual([]);
    await s.engine.idle();
  });

  it.each(["timeout", "conflict", "upstream"] as const)(
    "shares reconciliation with close for a legacy %s merge failure without a claim",
    async (code) => {
      const s = setup();
      try {
        const { thread, call } = await openThread(s);
        const decisionId = await mergeCard(s, call);
        s.engine.answerDecision(decisionId, s.ownerId, 0);
        await s.engine.idle();
        s.engine.board.recordExecution(
          decisionId,
          { ok: false, detail: { code, message: "An older adapter returned an error." } },
          { actor: call.agent, trust: "relay", threadId: thread.id, projectId: s.projectId },
        );
        const key = effectKey("decision", decisionId);
        expect(s.engine.board.getExternal(key)).toBeUndefined();
        expect(
          await fails(s, call, "decision_close", { decisionId, reason: "Close the old card." }),
        ).toMatchObject({ code: "conflict", message: expect.stringContaining("unresolved") });
        expect(s.engine.board.getDecision(decisionId)?.status).toBe("answered");
        expect(await fails(s, call, "decision_execute", { decisionId })).toMatchObject({
          code: "conflict",
          message: expect.stringContaining("Reconcile"),
        });
        expect(s.repo.merged).toEqual([]);
        const mergeSha = "d".repeat(40);
        vi.spyOn(s.repo, "pullRequestMergeResult").mockResolvedValueOnce({
          mergeSha,
          mergedHeadSha: "a".repeat(40),
        });
        expect(await ok(s, call, "decision_execute", { decisionId })).toMatchObject({
          executed: true,
          reconciled: true,
          mergeSha,
        });
        expect(s.repo.merged).toEqual([]);
      } finally {
        await s.engine.close();
      }
    },
  );

  it("recovers an interrupted replacement notice without rerunning the approved merge", async () => {
    const s = setup();
    try {
      const { call } = await openThread(s);
      const decisionId = await mergeCard(s, call);
      s.engine.answerDecision(decisionId, s.ownerId, 0);
      await s.engine.idle();
      const head = "c".repeat(40);
      const merge = vi.spyOn(s.repo, "mergePullRequest").mockImplementationOnce(async () => {
        s.repo.heads.set(`${REPO}#1`, head);
        throw new MergeNoEffectError("conflict", "The head changed.", false, "head_changed");
      });
      const original = s.engine.messages.post.bind(s.engine.messages);
      const post = vi.spyOn(s.engine.messages, "post").mockImplementation((input) => {
        if (input.kind === "thread.message")
          throw new Error("Fixture interrupted notice delivery.");
        return original(input);
      });
      await fails(s, call, "decision_execute", { decisionId });
      post.mockRestore();

      expect(s.engine.board.getExternal(effectKey("decision", decisionId))).toBeUndefined();
      expect(s.engine.board.getDecision(decisionId)).toMatchObject({
        status: "answered",
        executedAt: null,
        execution: { outcome: "no_effect", detail: { reason: "replacement_review_pending" } },
      });
      expect(
        s.engine.log.list({ types: ["message.thread.message", "message.decision.close"] }),
      ).toHaveLength(0);
      expect(
        await fails(s, call, "decision_close", { decisionId, reason: "Close the old card." }),
      ).toMatchObject({ code: "conflict" });

      const resumed = new ToolRunner(
        s.engine.log,
        s.engine.board,
        createHandlers({
          log: s.engine.log,
          board: s.engine.board,
          messages: s.engine.messages,
          assignments: s.engine.assignments,
          modelAvailable: (name) => s.engine.connector.isAvailable(name),
          ids: s.engine.ids,
          systemActorId: s.engine.system.id,
          workers: s.workers,
          repo: s.repo,
        }),
      );
      expect(
        await resumed.run(call, "decision_execute", { decisionId }, "tool_resume_notice"),
      ).toMatchObject({ ok: false, error: { code: "conflict" } });
      expect(s.engine.board.getDecision(decisionId)).toMatchObject({
        status: "withdrawn",
        execution: { detail: { reason: "head_changed", currentHeadSha: head } },
      });
      expect(s.engine.log.list({ types: ["message.thread.message"] })).toHaveLength(1);
      expect(s.engine.log.list({ types: ["message.decision.close"] })).toHaveLength(1);
      await fails(s, call, "decision_execute", { decisionId });
      expect(merge).toHaveBeenCalledOnce();
      expect(s.engine.log.list({ types: ["message.thread.message"] })).toHaveLength(1);
    } finally {
      await s.engine.close();
    }
  });

  it("leaves the pending review on an unconfirmed head and closes it when the approved revision is confirmed again", async () => {
    const s = setup();
    try {
      const { call } = await openThread(s);
      const decisionId = await mergeCard(s, call);
      s.engine.answerDecision(decisionId, s.ownerId, 0);
      await s.engine.idle();

      const head = "c".repeat(40);
      s.repo.heads.set(`${REPO}#1`, head);
      const merge = vi.spyOn(s.repo, "mergePullRequest");
      const original = s.engine.messages.post.bind(s.engine.messages);
      const post = vi.spyOn(s.engine.messages, "post").mockImplementation((input) => {
        if (input.kind === "thread.message")
          throw new Error("Fixture interrupted notice delivery.");
        return original(input);
      });
      try {
        await fails(s, call, "decision_execute", { decisionId });
      } finally {
        post.mockRestore();
      }

      const pending = {
        status: "answered",
        executedAt: null,
        execution: { outcome: "no_effect", detail: { reason: "replacement_review_pending" } },
      };
      expect(s.engine.board.getDecision(decisionId)).toMatchObject(pending);
      expect(
        s.engine.log.list({ types: ["message.thread.message", "message.decision.close"] }),
      ).toHaveLength(0);
      vi.spyOn(s.repo, "pullRequestHead").mockRejectedValueOnce(new Error("Unavailable fixture."));
      expect(await fails(s, call, "decision_execute", { decisionId })).toMatchObject({
        code: "conflict",
        message: expect.stringContaining("could not be confirmed"),
      });
      expect(s.engine.board.getDecision(decisionId)).toMatchObject(pending);

      const approved = "a".repeat(40);
      s.repo.heads.set(`${REPO}#1`, approved);
      const returned =
        "changed and returned to the approved revision. A new merge approval is required";
      expect(await fails(s, call, "decision_execute", { decisionId })).toMatchObject({
        code: "conflict",
        message: expect.stringContaining(returned),
      });
      expect(s.engine.board.getDecision(decisionId)).toMatchObject({
        status: "withdrawn",
        executedAt: null,
        execution: { detail: { reason: "head_changed", currentHeadSha: approved } },
      });
      expect(
        s.engine.log.list({ types: ["message.thread.message"] })[0]?.line.payload,
      ).toMatchObject({ body: { text: expect.stringContaining(returned) } });
      expect(
        s.engine.log.list({ types: ["message.decision.close"] })[0]?.line.payload,
      ).toMatchObject({ body: { decisionId, reason: expect.stringContaining(returned) } });
      expect(merge).not.toHaveBeenCalled();
      await s.engine.idle();
    } finally {
      await s.engine.close();
    }
  });

  it("keeps the first observed head in audit and notice when diff and status disagree", async () => {
    const s = setup();
    try {
      const { call } = await openThread(s);
      const decisionId = await mergeCard(s, call);
      s.engine.answerDecision(decisionId, s.ownerId, 0);
      await s.engine.idle();
      const head = "c".repeat(40);
      s.repo.heads.set(`${REPO}#1`, head);
      vi.spyOn(s.repo, "pullRequestDiff").mockResolvedValueOnce({
        headSha: "d".repeat(40),
        baseSha: "a".repeat(40),
        truncated: false,
        files: [],
      });
      vi.spyOn(s.repo, "pullRequestStatus").mockResolvedValueOnce(
        fakePullStatus(REPO, 1, { headSha: "e".repeat(40), state: "open", mergeable: true }),
      );
      expect((await fails(s, call, "decision_execute", { decisionId })).code).toBe("conflict");
      expect(
        s.engine.log.list({ types: ["decision.no_effect"] }).at(-1)?.line.payload,
      ).toMatchObject({ reason: "head_changed", currentHeadSha: head });
      expect(
        s.engine.log.list({ types: ["message.thread.message"] })[0]?.line.payload,
      ).toMatchObject({
        body: { text: expect.stringContaining(`Current observed head: ${head}.`) },
      });
      expect(s.repo.merged).toEqual([]);
      await s.engine.idle();
    } finally {
      await s.engine.close();
    }
  });

  it("notifies the Orchestrator without asserting checks or changes that could not be read", async () => {
    const s = setup();
    const { call } = await openThread(s);
    const decisionId = await mergeCard(s, call);
    s.engine.answerDecision(decisionId, s.ownerId, 0);
    await s.engine.idle();
    const head = "c".repeat(40);
    s.repo.heads.set(`${REPO}#1`, head);
    vi.spyOn(s.repo, "pullRequestDiff").mockRejectedValueOnce(
      new ToolFailure("upstream", "Diff service unavailable."),
    );
    vi.spyOn(s.repo, "pullRequestStatus").mockRejectedValueOnce(
      new ToolFailure("upstream", "Checks service unavailable."),
    );
    expect((await fails(s, call, "decision_execute", { decisionId })).code).toBe("conflict");
    await s.engine.idle();
    expect(s.engine.board.getDecision(decisionId)?.status).toBe("withdrawn");
    expect(s.repo.merged).toEqual([]);
    const message = s.engine.log.list({ types: ["message.thread.message"] })[0]?.line.payload as
      | { body?: { text?: string } }
      | undefined;
    expect(message?.body?.text).toContain(head);
    expect(message?.body?.text).toContain("Diff preview is unavailable");
    expect(message?.body?.text).toContain("Check results are unavailable");
  });

  it("retries the same approved revision after a definite pre-write conflict clears", async () => {
    const s = setup();
    const { call } = await openThread(s);
    const decisionId = await mergeCard(s, call);
    s.engine.answerDecision(decisionId, s.ownerId, 0);
    await s.engine.idle();

    const merge = vi
      .spyOn(s.repo, "mergePullRequest")
      .mockRejectedValueOnce(
        new MergeNoEffectError("conflict", "The pull request has merge conflicts.", true),
      );
    const reconcile = vi.spyOn(s.repo, "pullRequestMergeResult");
    const refused = await fails(s, call, "decision_execute", { decisionId });
    expect(refused).toMatchObject({ code: "conflict", retryable: true });
    expect(s.engine.board.getDecision(decisionId)).toMatchObject({
      status: "answered",
      executedAt: null,
      execution: { ok: false, outcome: "no_effect" },
    });
    expect(s.engine.log.list({ types: ["decision.no_effect"] })[0]?.line.payload).toMatchObject({
      outcome: "no_effect",
    });

    expect(await ok(s, call, "decision_execute", { decisionId })).toMatchObject({
      executed: true,
      mergeSha: "b".repeat(40),
    });
    expect(s.repo.merged).toEqual([
      { repo: REPO, pr: 1, headSha: "a".repeat(40), method: "squash" },
    ]);
    expect(merge).toHaveBeenCalledTimes(2);
    expect(reconcile).not.toHaveBeenCalled();
    expect(s.engine.log.list({ types: ["message.thread.message"] })).toHaveLength(0);
  });

  it("uses replacement review if the head moves after a confirmed pre-write refusal", async () => {
    const s = setup();
    const { call } = await openThread(s);
    const decisionId = await mergeCard(s, call);
    s.engine.answerDecision(decisionId, s.ownerId, 0);
    await s.engine.idle();
    const merge = vi
      .spyOn(s.repo, "mergePullRequest")
      .mockRejectedValueOnce(
        new MergeNoEffectError("conflict", "The pull request has merge conflicts.", true),
      );
    const reconcile = vi.spyOn(s.repo, "pullRequestMergeResult");

    expect((await fails(s, call, "decision_execute", { decisionId })).code).toBe("conflict");
    const moved = "c".repeat(40);
    s.repo.heads.set(`${REPO}#1`, moved);
    expect((await fails(s, call, "decision_execute", { decisionId })).code).toBe("conflict");
    expect(s.engine.board.getDecision(decisionId)).toMatchObject({
      status: "withdrawn",
      execution: {
        ok: false,
        outcome: "no_effect",
        detail: { reason: "head_changed", currentHeadSha: moved },
      },
    });
    expect(merge).toHaveBeenCalledOnce();
    expect(reconcile).not.toHaveBeenCalled();
    expect(s.engine.log.list({ types: ["message.thread.message"] })).toHaveLength(1);
    await s.engine.idle();
  });

  it("does not trust stale-head wording without an adapter no-effect outcome", async () => {
    const s = setup();
    const { call } = await openThread(s);
    const decisionId = await mergeCard(s, call);
    s.engine.answerDecision(decisionId, s.ownerId, 0);
    await s.engine.idle();
    const merge = vi.spyOn(s.repo, "mergePullRequest").mockImplementationOnce(async () => {
      s.repo.heads.set(`${REPO}#1`, "c".repeat(40));
      throw new ToolFailure("conflict", "The pull request head changed; nothing was merged.");
    });
    expect((await fails(s, call, "decision_execute", { decisionId })).code).toBe("conflict");
    expect((await fails(s, call, "decision_execute", { decisionId })).code).toBe("conflict");
    expect(s.engine.board.getDecision(decisionId)).toMatchObject({
      status: "answered",
      executedAt: null,
      execution: { ok: false, outcome: "result_unknown" },
    });
    expect(merge).toHaveBeenCalledOnce();
    expect(s.engine.log.list({ types: ["message.thread.message"] })).toHaveLength(0);
  });

  it("preserves an ambiguous merge record instead of asking to repeat a potentially landed action", async () => {
    const s = setup();
    const { call } = await openThread(s);
    const decisionId = await mergeCard(s, call);
    s.engine.answerDecision(decisionId, s.ownerId, 0);
    await s.engine.idle();
    const moved = "c".repeat(40);
    const mergeSha = "d".repeat(40);
    const merge = vi.spyOn(s.repo, "mergePullRequest").mockImplementationOnce(async () => {
      s.repo.heads.set(`${REPO}#1`, moved);
      throw new ToolFailure("conflict", "The merge landed, but its record could not be finalized.");
    });
    expect((await fails(s, call, "decision_execute", { decisionId })).code).toBe("conflict");
    expect(s.engine.board.getDecision(decisionId)).toMatchObject({
      status: "answered",
      execution: {
        ok: false,
        outcome: "result_unknown",
        detail: {
          message: expect.stringContaining("Reconcile"),
          adapterMessage: "The merge landed, but its record could not be finalized.",
          reason: "merge_outcome_unknown",
        },
      },
    });

    const status = vi.spyOn(s.repo, "pullRequestMergeResult");
    const diff = vi.spyOn(s.repo, "pullRequestDiff");
    const unknown = await fails(s, call, "decision_execute", { decisionId });
    expect(unknown).toMatchObject({
      code: "conflict",
      message: expect.stringContaining("requires confirmation"),
    });
    expect(status).toHaveBeenCalledExactlyOnceWith(REPO, 1);
    expect(s.engine.board.getDecision(decisionId)).toMatchObject({
      status: "answered",
      executedAt: null,
    });

    status.mockResolvedValueOnce({ mergedHeadSha: null, mergeSha });
    expect(await fails(s, call, "decision_execute", { decisionId })).toMatchObject({
      code: "conflict",
      message: expect.stringContaining("could not be verified"),
    });
    status.mockResolvedValueOnce({ mergedHeadSha: moved, mergeSha });
    expect(await fails(s, call, "decision_execute", { decisionId })).toMatchObject({
      code: "conflict",
      message: expect.stringContaining("different revision"),
    });
    expect(s.engine.board.getDecision(decisionId)).toMatchObject({
      status: "answered",
      executedAt: null,
      execution: { ok: false, outcome: "result_unknown" },
    });
    expect(s.engine.log.list({ types: ["decision.executed"] })).toHaveLength(0);
    expect(
      s.engine.log.list({ types: ["message.thread.message", "message.decision.close"] }),
    ).toHaveLength(0);

    const approved = "a".repeat(40);
    status.mockResolvedValueOnce({ mergedHeadSha: approved, mergeSha });
    expect(await ok(s, call, "decision_execute", { decisionId })).toMatchObject({
      executed: true,
      type: "pr.merge",
      mergeSha,
      reconciled: true,
      mergedHeadSha: approved,
    });
    expect(s.engine.board.getDecision(decisionId)).toMatchObject({
      status: "answered",
      execution: { ok: true, detail: { mergeSha, reconciled: true } },
    });
    expect(merge).toHaveBeenCalledTimes(1);
    expect(diff).not.toHaveBeenCalled();
    expect(
      s.engine.log.list({ types: ["message.thread.message", "message.decision.close"] }),
    ).toHaveLength(0);
    expect(s.engine.log.list({ types: ["decision.executed"] })).toHaveLength(1);
    await s.engine.idle();
  });

  it("reconciles a durable merge claim without redispatching when execution was not recorded", async () => {
    const s = setup();
    const { call } = await openThread(s);
    const decisionId = await mergeCard(s, call);
    s.engine.answerDecision(decisionId, s.ownerId, 0);
    const key = effectKey("decision", decisionId);
    const headSha = "a".repeat(40);
    const mergeSha = "d".repeat(40);
    const action = { type: "pr.merge", repo: REPO, pr: 1, headSha, method: "squash" };
    expect(effectClaim(s.engine.board, key, action)).toBeNull();

    const merge = vi.spyOn(s.repo, "mergePullRequest");
    const movedHead = vi.spyOn(s.repo, "pullRequestHead");
    const evidence = vi.spyOn(s.repo, "pullRequestMergeResult");
    const review = await s.engine.mergeReview(decisionId, s.ownerId);
    expect(review).toMatchObject({ reconciliationRequired: true, mergeable: false });
    movedHead.mockClear();

    expect(await fails(s, call, "decision_execute", { decisionId })).toMatchObject({
      code: "conflict",
      message: expect.stringContaining("Reconcile"),
    });
    expect(s.engine.board.getDecision(decisionId)?.execution).toBeNull();
    expect(s.engine.board.getExternal(key)?.result).toBeNull();

    evidence.mockResolvedValueOnce({ mergeSha, mergedHeadSha: headSha });
    const result = { mergeSha, reconciled: true, mergedHeadSha: headSha };
    expect(await ok(s, call, "decision_execute", { decisionId })).toMatchObject(result);
    expect(s.engine.board.getExternal(key)?.result).toEqual(result);
    expect(s.engine.board.getDecision(decisionId)?.execution).toMatchObject({
      ok: true,
      detail: result,
    });
    expect(s.engine.log.list({ types: ["decision.executed"] })).toHaveLength(1);
    expect(merge).not.toHaveBeenCalled();
    expect(movedHead).not.toHaveBeenCalled();
  });

  it.each(["ambiguous", "no_effect", "success"] as const)(
    "preserves reconciled success and the claim after a late %s merge response",
    async (outcome) => {
      const s = setup();
      const { call } = await openThread(s);
      const decisionId = await mergeCard(s, call);
      s.engine.answerDecision(decisionId, s.ownerId, 0);
      await s.engine.idle();

      let refuseOriginal: (error: Error) => void = () => {};
      let resolveOriginal: (result: { sha: string }) => void = () => {};
      const response = new Promise<{ sha: string }>((resolve, reject) => {
        resolveOriginal = resolve;
        refuseOriginal = reject;
      });
      let markStarted = () => {};
      const started = new Promise<void>((resolve) => {
        markStarted = resolve;
      });
      const merge = vi.spyOn(s.repo, "mergePullRequest").mockImplementationOnce(async () => {
        markStarted();
        return response;
      });
      const queriedHead = vi.spyOn(s.repo, "pullRequestHead");
      const mergeSha = "d".repeat(40);
      const mergedHeadSha = "a".repeat(40);
      const result = { mergeSha, reconciled: true, mergedHeadSha };
      vi.spyOn(s.repo, "pullRequestMergeResult").mockResolvedValueOnce({ mergeSha, mergedHeadSha });

      // Independent runners do not share their in-memory per-agent queue,
      // but reconcile and write the same durable decision and outside effect.
      const concurrent = new ToolRunner(
        s.engine.log,
        s.engine.board,
        createHandlers({
          log: s.engine.log,
          board: s.engine.board,
          messages: s.engine.messages,
          assignments: s.engine.assignments,
          modelAvailable: (name) => s.engine.connector.isAvailable(name),
          ids: s.engine.ids,
          systemActorId: s.engine.system.id,
          workers: s.workers,
          repo: s.repo,
        }),
      );
      const original = s.engine.tools.run(
        call,
        "decision_execute",
        { decisionId },
        "tool_original",
      );
      const key = effectKey("decision", decisionId);
      const late =
        outcome === "no_effect"
          ? new MergeNoEffectError("conflict", "The branch changed.", false, "head_changed")
          : new ToolFailure("timeout", "The merge response was lost.");
      try {
        await started;
        expect(s.engine.board.getExternal(key)?.result).toBeNull();
        const reconciled = await concurrent.run(
          call,
          "decision_execute",
          { decisionId },
          "tool_reconcile",
        );
        expect(reconciled).toMatchObject({ ok: true, data: result });
        const decision = s.engine.board.getDecision(decisionId);
        const claim = s.engine.board.getExternal(key);
        expect(decision).toMatchObject({
          executedAt: expect.any(String),
          execution: { ok: true, detail: result },
        });
        expect(claim?.result).toEqual(result);

        s.clock.advance(1_000);
        if (outcome === "success") resolveOriginal({ sha: mergeSha });
        else refuseOriginal(late);
        const settled = await original;
        expect(s.engine.board.getDecision(decisionId)).toEqual(decision);
        expect(s.engine.board.getExternal(key)).toEqual(claim);
        expect(settled).toEqual(reconciled);
        expect(s.engine.log.list({ types: ["decision.executed"] })).toHaveLength(1);
        expect(
          s.engine.log.list({
            types: ["decision.no_effect", "decision.result_unknown", "message.decision.close"],
          }),
        ).toHaveLength(0);
        expect(merge).toHaveBeenCalledOnce();
        expect(queriedHead).toHaveBeenCalledOnce();
      } finally {
        refuseOriginal(late);
        await original;
        s.engine.close();
      }
    },
  );

  it("retries the same approved card only when the host certifies no change occurred", async () => {
    const s = setup();
    const { call } = await openThread(s);
    const decisionId = await mergeCard(s, call);
    s.engine.answerDecision(decisionId, s.ownerId, 0);
    const merge = vi
      .spyOn(s.repo, "mergePullRequest")
      .mockRejectedValueOnce(
        new MergeNoEffectError("conflict", "Required checks are pending.", true),
      );
    expect(await fails(s, call, "decision_execute", { decisionId })).toMatchObject({
      code: "conflict",
      retryable: true,
    });
    expect(s.engine.board.getDecision(decisionId)).toMatchObject({
      status: "answered",
      execution: { outcome: "no_effect" },
      executedAt: null,
    });
    expect(s.engine.log.list({ types: ["decision.no_effect"] })).toHaveLength(1);
    await ok(s, call, "decision_execute", { decisionId });
    expect(merge).toHaveBeenCalledTimes(2);
    expect(s.repo.merged).toHaveLength(1);
  });

  it("shows reconciliation before checking a moved head after an unconfirmed adapter failure", async () => {
    const s = setup();
    const { call } = await openThread(s);
    const decisionId = await mergeCard(s, call);
    s.engine.answerDecision(decisionId, s.ownerId, 0);
    const head = vi.spyOn(s.repo, "pullRequestHead");
    const merge = vi.spyOn(s.repo, "mergePullRequest").mockRejectedValueOnce(
      // Text alone cannot prove what happened on a disconnected adapter.
      new ToolFailure("conflict", "The pull request head changed; nothing was merged."),
    );
    expect(await fails(s, call, "decision_execute", { decisionId })).toMatchObject({
      code: "conflict",
      message: expect.stringContaining("Reconcile"),
    });
    s.repo.heads.set(`${REPO}#1`, "c".repeat(40));
    expect(await fails(s, call, "decision_execute", { decisionId })).toMatchObject({
      code: "conflict",
      message: expect.stringContaining("Reconcile"),
    });
    expect(head).toHaveBeenCalledTimes(1);
    expect(merge).toHaveBeenCalledTimes(1);
    expect(s.engine.board.getDecision(decisionId)).toMatchObject({
      status: "answered",
      execution: { outcome: "result_unknown" },
      executedAt: null,
    });
    expect(s.engine.log.list({ types: ["decision.result_unknown"] })).toHaveLength(1);
    expect(
      s.engine.log.list({ types: ["decision.refused", "message.decision.close"] }),
    ).toHaveLength(0);
  });

  it("takes one answer per card", async () => {
    const s = setup();
    const { call } = await openThread(s);
    const decisionId = await mergeCard(s, call);
    s.engine.answerDecision(decisionId, s.ownerId, 1);
    let thrown: unknown;
    try {
      s.engine.answerDecision(decisionId, s.ownerId, 0);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(ToolFailure);
    expect((thrown as ToolFailure).error.code).toBe("conflict");
    expect(s.engine.board.getDecision(decisionId)?.chosen).toBe(1);
    await s.engine.idle();
  });

  it("never lets a second write replace the first answer", async () => {
    const s = setup();
    const { call } = await openThread(s);
    const decisionId = await mergeCard(s, call);
    expect(s.engine.board.answerDecision(decisionId, 1, s.ownerId, "principal")).toBeDefined();
    expect(s.engine.board.answerDecision(decisionId, 0, s.ownerId, "principal")).toBeUndefined();
    expect(s.engine.board.getDecision(decisionId)?.chosen).toBe(1);
    await s.engine.idle();
  });

  it("keeps the thread blocked when a result comes while a card is open", async () => {
    const s = setup();
    const { thread, call } = await openThread(s);
    const decisionId = await mergeCard(s, call);
    await ok(s, call, "report", { outcome: "result", summary: "The fix is ready.", outputs: [] });
    expect(s.engine.board.getThread(thread.id)?.status).toBe("blocked");

    s.engine.answerDecision(decisionId, s.ownerId, 1);
    await s.engine.idle();
    await ok(s, call, "report", { outcome: "result", summary: "Left it open.", outputs: [] });
    expect(s.engine.board.getThread(thread.id)?.status).toBe("review_ready");
  });

  it("refuses an external message with a secret, when asked and when sent", async () => {
    const sent: Parameters<ExternalMessenger["send"]>[0][] = [];
    const s = setup({ external: { send: async (input) => void sent.push(input) } });
    const { thread, call } = await openThread(s);
    const request = {
      question: "Send the release note?",
      options: [
        { label: "Send", consequence: "Sends the note.", executes: true },
        { label: "Wait", consequence: "Keeps it here." },
      ],
      recommended: 0,
      action: {
        type: "message.external",
        channel: "email",
        to: ["team@example.test"],
        body: `The key is ${FAKE_KEY}.`,
      },
    };
    const asked = await fails(s, call, "decision_request", request);
    expect(asked.code).toBe("forbidden");
    expect(s.engine.board.listDecisions(thread.id)).toEqual([]);

    // A card stored some other way is still checked right before sending.
    const decisionId = "dec_01JF3Q2A4B5C6D7E8F9G0H1J2K";
    s.engine.board.createDecision({
      id: decisionId,
      threadId: thread.id,
      issueId: null,
      request: request as never,
      requestEventId: thread.openEventId,
    });
    s.engine.answerDecision(decisionId, s.ownerId, 0);
    await s.engine.idle();
    const executed = await fails(s, call, "decision_execute", { decisionId });
    expect(executed.code).toBe("forbidden");
    expect(sent).toEqual([]);
    expect(s.engine.board.getDecision(decisionId)?.execution).toMatchObject({ ok: false });
  });
});

describe("role_list", () => {
  it("lists assignments, unique allowed models and current session capacity", async () => {
    const s = setup();
    s.engine.addWorker(testRole("search"));
    s.engine.addWorker(testRole("explore"));
    const { call } = await openThread(s);
    const list = async () => RoleListResult.parse(await ok(s, call, "role_list", {})).roles;
    expect(s.engine.tools.available("orchestrator")).toContain("role_list");
    expect(s.engine.tools.available("coordinator")).not.toContain("role_list");

    const roles = await list();
    expect(roles.map(({ role }) => role)).toEqual(["worker", "explore", "search"]);
    expect(roles[0]).toEqual({
      role: "worker",
      displayName: "Test worker",
      model: "test-model",
      effort: "medium",
      allowedModels: ["test-model", "test-model-small"],
      allowedEfforts: ["low", "medium", "high"],
      limits: testRole("worker").limits,
      available: true,
    });

    for (const title of ["Export button", "Import button"]) {
      await ok(s, call, "worker_call", {
        issueId: await newIssue(s, call, title),
        role: "worker",
        directive: "Update the button.",
        reason: "This needs a code edit.",
      });
    }
    expect((await list())[0]).toMatchObject({
      available: false,
      detail: "All 2 session slots are in use; a new call waits for one to end.",
    });

    s.engine.changeModelAssignments(s.projectId, s.ownerId, {
      scope: "one",
      target: "worker",
      model: "orchestrator",
      effort: "high",
    });
    s.engine.addWorker(
      testRole("demo-tester", { fallbackModels: ["orchestrator", "coordinator"] }),
    );
    s.engine.changeModelAssignments(s.projectId, s.ownerId, {
      scope: "one",
      target: "demo-tester",
      model: "orchestrator",
    });
    const updated = await list();
    expect(updated[0]).toMatchObject({
      model: "orchestrator",
      effort: "high",
      allowedModels: ["orchestrator", "test-model-small"],
      available: false,
    });
    expect(updated.at(-1)).toMatchObject({
      role: "demo-tester",
      allowedModels: ["orchestrator", "coordinator"],
    });
  });

  it("lists disabled roles as unavailable and ignores invalid role settings", async () => {
    const s = setup();
    const { call } = await openThread(s);
    const worker = s.engine.board.getWorkerByRole("worker");
    if (worker === undefined) throw new Error("missing worker");
    const invalid = s.engine.addWorker(testRole("search"));
    vi.spyOn(s.engine.board, "getWorkerByRole").mockImplementation((role) => {
      if (role === "worker") return { ...worker, disabled: true };
      if (role === "search") return { ...invalid, workerSpec: {} };
      return undefined;
    });

    const { roles } = RoleListResult.parse(await ok(s, call, "role_list", {}));
    expect(roles).toHaveLength(1);
    expect(roles[0]).toMatchObject({
      role: "worker",
      available: false,
      detail: "The role is disabled.",
    });
  });
});

describe("worker_call", () => {
  const directive = "Fix the export button.";

  it("opens a session on a new branch and starts the Worker", async () => {
    const s = setup();
    const { call } = await openThread(s);
    const issueId = await newIssue(s, call);
    const result = await ok(s, call, "worker_call", {
      issueId,
      role: "worker",
      directive,
      branchSlug: "fix-export",
      reason: "It writes code.",
    });
    expect(result).toMatchObject({
      kind: "open",
      branch: "cow/fix-export",
      model: "test-model",
      effort: "medium",
      handoff: false,
      queued: false,
    });
    expect(s.workers.started).toEqual([
      expect.objectContaining({
        sessionId: result.sessionId,
        issueId,
        workerId: s.workerId,
        role: "worker",
        model: "test-model",
        effort: "medium",
        directive,
        branch: "cow/fix-export",
        baseRef: "main",
      }),
    ]);
    expect(s.engine.board.getIssue(issueId)).toMatchObject({
      branch: "cow/fix-export",
      delegateId: s.workerId,
      statusId: "in_progress",
    });
    expect(s.engine.board.getSession(result.sessionId as string)).toMatchObject({
      roleId: "worker",
      model: "test-model",
      effort: "medium",
      writes: true,
    });
    expect(s.engine.board.listComments(issueId).map((comment) => comment.body)).toEqual([
      directive,
    ]);
    expect(s.engine.board.listActivities(result.sessionId as string)).toMatchObject([
      { type: "prompt", authorId: call.agent.id, body: directive },
    ]);
    expect(
      s.engine.log.list({ types: ["policy.boundary_checked"] }).map(({ line }) => line.payload),
    ).toEqual([{ kind: "branch_name", ok: true, nameCoverage: "list" }]);
  });

  it("requires a live runtime when worker_call acknowledges a follow-up", async () => {
    const s = setup();
    const { call } = await openThread(s);
    const issueId = await newIssue(s, call, "Follow-up test");
    await ok(s, call, "worker_call", {
      issueId,
      role: "worker",
      directive: "First directive",
      reason: "Start the original task.",
    });
    const prompt = vi.spyOn(s.workers, "prompt");
    await ok(s, call, "worker_call", {
      issueId,
      role: "worker",
      directive: "Second directive",
      reason: "Refine the original task.",
    });
    expect(prompt).toHaveBeenCalledWith(expect.any(String), "Second directive", {
      requireRuntime: true,
      fingerprint: expect.stringMatching(/^[0-9a-f]{64}$/u),
    });
  });

  it("uses the project's branch template and a model the call picks", async () => {
    const base = setup();
    const project = base.engine.createProject({
      key: "WEB",
      name: "Web",
      ownerId: base.ownerId,
      settings: { branchTemplate: "fix/<slug>" },
    });
    const s = { ...base, projectId: project.id };
    const { call } = await openThread(s);
    const issueId = await newIssue(s, call);
    const result = await ok(s, call, "worker_call", {
      issueId,
      role: "worker",
      model: "test-model-small",
      effort: "high",
      directive,
      branchSlug: "fix-export",
      reason: "A small change.",
    });
    expect(result).toMatchObject({ branch: "fix/fix-export", model: "test-model-small" });
    expect(s.workers.started[0]).toMatchObject({ model: "test-model-small", effort: "high" });
  });

  it("refuses a model or effort outside the role's range", async () => {
    const s = setup();
    const { call } = await openThread(s);
    const issueId = await newIssue(s, call);
    const base = { issueId, role: "worker", directive, reason: "It writes code." };
    expect((await fails(s, call, "worker_call", { ...base, model: "other-model" })).code).toBe(
      "forbidden",
    );
    expect((await fails(s, call, "worker_call", { ...base, effort: "max" })).code).toBe(
      "forbidden",
    );
    expect(s.engine.board.listSessions(issueId)).toEqual([]);
  });

  it("refuses a role that has no Worker", async () => {
    const s = setup();
    const { call } = await openThread(s);
    const issueId = await newIssue(s, call);
    const error = await fails(s, call, "worker_call", {
      issueId,
      role: "search",
      directive: "Look up the export API.",
      reason: "It searches.",
    });
    expect(error.code).toBe("not_found");
  });

  it("sends a second call to the same role into its open session", async () => {
    const s = setup();
    const { call } = await openThread(s);
    const issueId = await newIssue(s, call);
    const first = await ok(s, call, "worker_call", {
      issueId,
      role: "worker",
      directive,
      reason: "It writes code.",
    });
    const second = await ok(s, call, "worker_call", {
      issueId,
      role: "worker",
      directive: "Also add a test.",
      reason: "Same Worker.",
    });
    expect(second).toEqual({ sessionId: first.sessionId, kind: "prompt" });
    expect(s.workers.started).toHaveLength(1);
    expect(s.workers.prompted).toEqual([{ sessionId: first.sessionId, text: "Also add a test." }]);
  });

  it("does not prompt an open session held by a Worker that no longer has the role", async () => {
    const s = setup();
    const { call } = await openThread(s);
    const issueId = await newIssue(s, call);
    const meta = { actor: call.agent, trust: "relay" as const, threadId: call.threadId };
    const replaced = s.engine.board.createActor({
      kind: "worker",
      handle: "legacy-coder",
      displayName: "Old Coder",
    });
    const comment = s.engine.board.addComment({ issueId, body: directive }, meta);
    s.engine.board.createSession(
      {
        issueId,
        workerId: replaced.id,
        roleId: "worker",
        model: "test-model",
        effort: null,
        trigger: "worker_call",
        directiveCommentId: comment.id,
        writes: true,
        branch: null,
        state: "active",
      },
      meta,
    );
    const error = await fails(s, call, "worker_call", {
      issueId,
      role: "worker",
      directive: "Also add a test.",
      reason: "Same role.",
    });
    expect(error.code).toBe("conflict");
    expect(s.workers.prompted).toEqual([]);
    expect(s.engine.board.listComments(issueId)).toHaveLength(1);
  });

  it("keeps one writing session per issue and lets other roles read alongside", async () => {
    const s = setup();
    const { call } = await openThread(s);
    const issueId = await newIssue(s, call);
    await ok(s, call, "worker_call", {
      issueId,
      role: "worker",
      directive,
      branchSlug: "fix-export",
      reason: "It writes code.",
    });
    const otherModel = await fails(s, call, "worker_call", {
      issueId,
      role: "worker",
      model: "test-model-small",
      directive,
      reason: "A smaller model.",
    });
    expect(otherModel.code).toBe("conflict");

    s.engine.addWorker(testRole("search"));
    const search = await ok(s, call, "worker_call", {
      issueId,
      role: "search",
      directive: "Find how other apps export.",
      reason: "It searches.",
    });
    expect(search).toMatchObject({ kind: "open", branch: null, queued: false });
    expect(s.workers.started[1]).toMatchObject({
      role: "search",
      branch: null,
      readBranch: "cow/fix-export",
    });

    // 02 R9: explore needs the branch's commits, which are not pushed yet.
    s.engine.addWorker(testRole("explore"));
    const explore = await ok(s, call, "worker_call", {
      issueId,
      role: "explore",
      directive: "Review the change.",
      reason: "It reads code.",
    });
    expect(explore).toMatchObject({ kind: "open", queued: true, wait: "first-push" });
    expect(s.workers.started).toHaveLength(2);
    expect(s.engine.board.getSession(explore.sessionId as string)?.state).toBe("pending");
  });

  it("holds the branch after a writing session ends until it is finalized", async () => {
    const s = setup();
    const { call } = await openThread(s);
    const issueId = await newIssue(s, call);
    const first = await ok(s, call, "worker_call", {
      issueId,
      role: "worker",
      directive,
      branchSlug: "fix-export",
      reason: "It writes code.",
    });
    s.engine.board.setSessionState(first.sessionId as string, "complete", {
      actor: call.agent,
      trust: "relay",
      threadId: call.threadId,
      projectId: s.projectId,
    });
    const next = await ok(s, call, "worker_call", {
      issueId,
      role: "worker",
      model: "test-model-small",
      directive: "Finish the change.",
      reason: "A smaller model is enough.",
    });
    expect(next).toMatchObject({
      kind: "open",
      branch: "cow/fix-export",
      handoff: true,
      queued: true,
      wait: "finalization",
    });
    expect(s.workers.started).toHaveLength(1);
    expect(s.engine.board.getIssue(issueId)?.branch).toBe("cow/fix-export");
  });

  it("refuses a branch slug that is not lowercase words", async () => {
    const s = setup();
    const { call } = await openThread(s);
    const issueId = await newIssue(s, call);
    const error = await fails(s, call, "worker_call", {
      issueId,
      role: "worker",
      directive,
      branchSlug: "Fix_Export",
      reason: "It writes code.",
    });
    expect(error.code).toBe("invalid_input");
    expect(s.workers.started).toEqual([]);
    expect(s.engine.board.listSessions(issueId)).toEqual([]);
  });

  it("queues a call over the role's limit", async () => {
    const s = setup();
    const { call } = await openThread(s);
    s.engine.addWorker(
      testRole("explore", {
        limits: { maxRunMinutes: 30, maxSteps: 20, maxConcurrent: 1 },
      }),
    );
    const one = await newIssue(s, call, "One");
    const two = await newIssue(s, call, "Two");
    const base = { role: "explore", directive: "Read the code.", reason: "Only reader." };
    expect(await ok(s, call, "worker_call", { ...base, issueId: one })).toMatchObject({
      queued: false,
    });
    const queued = await ok(s, call, "worker_call", { ...base, issueId: two });
    expect(queued).toMatchObject({ kind: "open", queued: true, wait: "limit" });
    expect(s.workers.started).toHaveLength(1);
    expect(s.engine.board.getSession(queued.sessionId as string)?.state).toBe("pending");
  });

  it("marks the session failed when the Worker cannot start", async () => {
    const s = setup();
    const { call } = await openThread(s);
    const issueId = await newIssue(s, call);
    s.workers.failNext = true;
    const error = await fails(s, call, "worker_call", {
      issueId,
      role: "worker",
      directive,
      reason: "It writes code.",
    });
    expect(error.code).toBe("upstream");
    const [session] = s.engine.board.listSessions(issueId);
    expect(session?.state).toBe("error");
  });

  it("keeps the session and branch open when the Worker start outcome is unknown", async () => {
    const s = setup();
    const { call } = await openThread(s);
    const issueId = await newIssue(s, call);
    vi.spyOn(s.workers, "start").mockRejectedValueOnce(new Error("Private synthetic context."));
    const failure = await fails(s, call, "worker_call", {
      issueId,
      role: "worker",
      directive,
      branchSlug: "fix-export",
      reason: "It writes code.",
    });
    expect(failure).toMatchObject({
      code: "upstream",
      message: "The engine could not confirm whether the Worker started.",
    });
    const session = s.engine.board.listSessions(issueId)[0];
    expect(session).toMatchObject({
      branch: "cow/fix-export",
      state: "pending",
      finalizedAt: null,
    });
    expect(
      s.engine.log.list({ types: ["session.start_unknown"] }).map(({ line }) => line.payload),
    ).toEqual([{ issueId, sessionId: session?.id }]);
  });

  it("frees the branch for the next call when the Worker cannot start", async () => {
    const s = setup();
    const { call } = await openThread(s);
    const issueId = await newIssue(s, call);
    s.workers.failNext = true;
    await fails(s, call, "worker_call", {
      issueId,
      role: "worker",
      directive,
      branchSlug: "fix-export",
      reason: "It writes code.",
    });
    const [failed] = s.engine.board.listSessions(issueId);
    expect(failed?.finalizedAt).not.toBeNull();
    const retry = await ok(s, call, "worker_call", {
      issueId,
      role: "worker",
      directive,
      reason: "Try again.",
    });
    expect(retry).toMatchObject({ kind: "open", branch: "cow/fix-export", queued: false });
    expect(retry).not.toHaveProperty("wait");
    expect(s.workers.started).toHaveLength(1);
  });

  it("keeps the issue unchanged when a keyed call cannot create its session", async () => {
    const s = setup();
    const { call } = await openThread(s);
    const issueId = await newIssue(s, call);
    const before = s.engine.board.getIssue(issueId);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(s.engine.board, "createSession").mockImplementation(() => {
      throw new Error("disk full");
    });
    const error = await fails(s, call, "worker_call", {
      issueId,
      role: "worker",
      directive,
      reason: "It writes code.",
      idempotencyKey: "call-coder",
    });
    expect(error.code).toBe("upstream");
    expect(s.engine.board.getIssue(issueId)).toEqual(before);
    expect(s.engine.board.listComments(issueId)).toEqual([]);
    expect(s.workers.started).toEqual([]);
    expect(s.engine.board.findIdempotent(call.agent.id, "worker_call", "call-coder")).toBe(
      undefined,
    );
  });
});

async function pairPrIssue(s: Setup, call: Call, branch: string) {
  const meta = { actor: call.agent, trust: "relay" as const, threadId: call.threadId };
  const issue = s.engine.board.createIssue(
    { projectId: s.projectId, threadId: call.threadId, title: "Publication fixture" },
    meta,
  );
  s.engine.board.updateIssue(issue.id, { branch }, meta);
  return issue;
}

describe("pr_open", () => {
  const base = {
    repo: REPO,
    head: "coder/fix-export",
    base: "main",
    title: "Fix the export button",
  };

  it("records outbound coverage and outcome without copying inspected text", async () => {
    const s = setup();
    try {
      const { call } = await openThread(s);
      const listedName = s.engine.board.getActor(s.ownerId)?.displayName;
      if (!listedName) throw new Error("missing listed name");
      const blockedBody = `Reviewed by ${listedName}.`;
      const allowedBody = "The button now saves the file.";

      const denied = await fails(s, call, "pr_open", { ...base, body: blockedBody });
      expect(denied.code).toBe("forbidden");
      await pairPrIssue(s, call, base.head);
      s.repo.branches.set(`${REPO}:${base.head}`, "a".repeat(40));
      await ok(s, call, "pr_open", { ...base, body: allowedBody });

      const checks = s.engine.log
        .list({ types: ["policy.boundary_checked"] })
        .map(({ line }) => line);
      expect(checks.map(({ payload }) => payload)).toEqual([
        { kind: "pr_title", ok: true, nameCoverage: "list" },
        { kind: "pr_body", ok: false, nameCoverage: "list" },
        { kind: "pr_title", ok: true, nameCoverage: "list" },
        { kind: "pr_body", ok: true, nameCoverage: "list" },
      ]);
      const calls = s.engine.log
        .list({ types: ["tool.call"] })
        .map(({ line }) => line)
        .filter(({ payload }) => payload.tool === "pr_open");
      expect(checks.map(({ causedBy }) => causedBy)).toEqual([
        calls[0]?.id,
        calls[0]?.id,
        calls[1]?.id,
        calls[1]?.id,
      ]);
      const checkedMetadata = JSON.stringify(checks);
      expect(checkedMetadata).not.toContain(listedName);
      expect(checkedMetadata).not.toContain(allowedBody);
      expect(checkedMetadata).not.toContain(base.title);
    } finally {
      s.engine.close();
    }
  });

  it("stops secrets and inside text before the repository host sees them", async () => {
    const s = setup();
    const { call } = await openThread(s);
    const token = `ghp${"_"}${"a1B2".repeat(9)}`;

    const secret = await fails(s, call, "pr_open", { ...base, body: `Uses ${token} for now.` });
    expect(secret.code).toBe("forbidden");
    expect(secret.message).toMatch(/^P6:/);
    expect(secret.message).not.toContain(token);

    const named = await fails(s, call, "pr_open", { ...base, body: "Checked with Jane Roe." });
    expect(named.message).toMatch(/^P5:/);
    const mention = await fails(s, call, "pr_open", { ...base, body: "cc @someone" });
    expect(mention.message).toMatch(/^P5:/);
    expect(s.repo.opened).toEqual([]);

    await pairPrIssue(s, call, base.head);
    s.repo.branches.set(`${REPO}:${base.head}`, "a".repeat(40));
    const opened = await ok(s, call, "pr_open", {
      ...base,
      body: "The button now saves the file.",
    });
    expect(opened).toMatchObject({ number: 1, headSha: "a".repeat(40) });
    expect(s.repo.opened).toHaveLength(1);
  });
});
