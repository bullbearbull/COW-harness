import { describe, expect, it } from "vitest";

import {
  Activity,
  ActorRef,
  AnyToolResult,
  ChecklistUpdateInput,
  DecisionRequestInput,
  ErrorCode,
  GuardedAction,
  IssueSaveInput,
  OutputRef,
  ThreadOpenInput,
  ThreadOpenResult,
  Timestamp,
  ToolError,
  ToolInputs,
  ToolResult,
  Trust,
  WorkerCallInput,
  WorkerResult,
} from "../src/index.js";

const SHA40 = "a".repeat(40);
const SHA64 = "b".repeat(64);
const SHA256 = "c".repeat(64);

const ACT = "act_01JF3Q2C0RD1NAT0R00000000A";
const SESSION = "ses_01JF3Q2A4B5C6D7E8F9G0H1J2K";
const ISSUE = "iss_01JF3Q2A4B5C6D7E8F9G0H1J2K";
const ACTIVITY = "acv_01JF3Q2A4B5C6D7E8F9G0H1J2K";

describe("common", () => {
  it("parses the 06 §1 actor and trust", () => {
    expect(ActorRef.parse({ kind: "coordinator", id: ACT }).kind).toBe("coordinator");
    expect(ActorRef.safeParse({ kind: "bot", id: ACT }).success).toBe(false);
    for (const trust of ["principal", "cited", "relay", "external"]) {
      expect(Trust.safeParse(trust).success).toBe(true);
    }
    expect(Trust.safeParse("owner").success).toBe(false);
  });

  it("accepts only UTC ISO-8601 timestamps", () => {
    expect(Timestamp.safeParse("2026-12-04T06:29:40Z").success).toBe(true);
    expect(Timestamp.safeParse("2026-12-04T06:29:40.123Z").success).toBe(true);
    expect(Timestamp.safeParse("2026-12-04T06:29:40+09:00").success).toBe(false);
    expect(Timestamp.safeParse("2026-12-04T06:29:40").success).toBe(false);
  });

  it("accepts 40 and 64 character lowercase git shas", () => {
    expect(
      GuardedAction.safeParse({ type: "branch.delete", repo: "o/n", branch: "b", sha: SHA40 })
        .success,
    ).toBe(true);
    expect(
      GuardedAction.safeParse({ type: "branch.delete", repo: "o/n", branch: "b", sha: SHA64 })
        .success,
    ).toBe(true);
    expect(
      GuardedAction.safeParse({
        type: "branch.delete",
        repo: "o/n",
        branch: "b",
        sha: "A".repeat(40),
      }).success,
    ).toBe(false);
    expect(
      GuardedAction.safeParse({
        type: "branch.delete",
        repo: "o/n",
        branch: "b",
        sha: "a".repeat(41),
      }).success,
    ).toBe(false);
  });

  it("requires a non-empty output ref", () => {
    expect(OutputRef.safeParse({ kind: "pr", ref: "https://github.com/o/n/pull/1" }).success).toBe(
      true,
    );
    expect(OutputRef.safeParse({ kind: "pr", ref: "" }).success).toBe(false);
    expect(OutputRef.safeParse({ kind: "url", ref: "x" }).success).toBe(false);
  });
});

describe("WorkerResult (04 §3)", () => {
  it("accepts a done result with checks and sha256", () => {
    const result = {
      status: "done",
      summary: "Fixed it",
      branch: "claude-code/safari",
      headSha: SHA40,
      filesChanged: ["src/export.ts"],
      checks: [{ command: "pnpm test", exitCode: 0, note: "ok" }],
      risks: [],
      patch: { attachmentId: "att_1", sha256: SHA256 },
    };
    expect(WorkerResult.safeParse(result).success).toBe(true);
  });

  it("requires questions when status is needs_input", () => {
    expect(
      WorkerResult.safeParse({ status: "needs_input", summary: "?", questions: ["Which?"] })
        .success,
    ).toBe(true);
    expect(WorkerResult.safeParse({ status: "needs_input", summary: "?" }).success).toBe(false);
    expect(
      WorkerResult.safeParse({ status: "needs_input", summary: "?", questions: [] }).success,
    ).toBe(false);
    // questions may be omitted for other statuses
    expect(WorkerResult.safeParse({ status: "done", summary: "ok" }).success).toBe(true);
  });

  it("requires a branch or a patch when filesChanged is non-empty", () => {
    expect(
      WorkerResult.safeParse({ status: "done", summary: "x", filesChanged: ["src/a.ts"] }).success,
    ).toBe(false);
    // patch only passes
    expect(
      WorkerResult.safeParse({
        status: "done",
        summary: "x",
        filesChanged: ["src/a.ts"],
        patch: { attachmentId: "att_1", sha256: SHA256 },
      }).success,
    ).toBe(true);
    // branch only passes
    expect(
      WorkerResult.safeParse({
        status: "done",
        summary: "x",
        filesChanged: ["src/a.ts"],
        branch: "claude-code/safari",
      }).success,
    ).toBe(true);
    // no files changed needs neither
    expect(WorkerResult.safeParse({ status: "done", summary: "x", filesChanged: [] }).success).toBe(
      true,
    );
  });

  it("rejects unknown statuses, empty summaries and bad hashes", () => {
    expect(WorkerResult.safeParse({ status: "cancelled", summary: "x" }).success).toBe(false);
    expect(WorkerResult.safeParse({ status: "done", summary: "" }).success).toBe(false);
    expect(
      WorkerResult.safeParse({
        status: "done",
        summary: "x",
        patch: { attachmentId: "a", sha256: SHA256.toUpperCase() },
      }).success,
    ).toBe(false);
    expect(
      WorkerResult.safeParse({
        status: "done",
        summary: "x",
        checks: [{ command: "x", exitCode: 0.5 }],
      }).success,
    ).toBe(false);
  });
});

describe("activity (05 §2)", () => {
  const base = { id: ACTIVITY, sessionId: SESSION, authorId: ACT };

  it("accepts each activity kind with its documented body", () => {
    expect(Activity.safeParse({ ...base, type: "thought", body: "hmm" }).success).toBe(true);
    expect(Activity.safeParse({ ...base, type: "action", action: "edit" }).success).toBe(true);
    expect(
      Activity.safeParse({
        ...base,
        type: "action",
        action: "edit",
        parameter: "a.ts",
        result: "ok",
      }).success,
    ).toBe(true);
    expect(Activity.safeParse({ ...base, type: "elicitation", body: "?" }).success).toBe(true);
    expect(Activity.safeParse({ ...base, type: "error", body: "boom" }).success).toBe(true);
    expect(Activity.safeParse({ ...base, type: "prompt", body: "go" }).success).toBe(true);
    expect(
      Activity.safeParse({
        ...base,
        type: "response",
        body: { status: "done", summary: "s" },
      }).success,
    ).toBe(true);
  });

  it("rejects a response whose body is not a WorkerResult", () => {
    expect(Activity.safeParse({ ...base, type: "response", body: "text" }).success).toBe(false);
  });

  it("rejects ephemeral on kinds that do not carry it", () => {
    expect(
      Activity.safeParse({ ...base, type: "elicitation", body: "?", ephemeral: true }).success,
    ).toBe(false);
  });

  it("rejects an empty body, an unknown kind and a bad id prefix", () => {
    expect(Activity.safeParse({ ...base, type: "thought", body: "" }).success).toBe(false);
    expect(Activity.safeParse({ ...base, type: "plan", body: "x" }).success).toBe(false);
    expect(
      Activity.safeParse({
        ...base,
        id: "ses_01JF3Q2A4B5C6D7E8F9G0H1J2K",
        type: "error",
        body: "x",
      }).success,
    ).toBe(false);
  });
});

describe("tool inputs and results (03 §5-6)", () => {
  it("accepts a thread_open input with citation ids", () => {
    const input = {
      title: "Fix the export button on Safari",
      goal: "Export works on Safari 18 and the fix has a test.",
      citeMessageIds: ["evt_01JF3Q7Y6X5W4V3T2S1R0Q9P8N"],
    };
    expect(ThreadOpenInput.safeParse(input).success).toBe(true);
    expect(ThreadOpenInput.safeParse({ ...input, title: "" }).success).toBe(false);
    expect(ThreadOpenInput.safeParse({ title: "t", goal: "g" }).success).toBe(false);
  });

  it("requires at least one cite on thread_open", () => {
    expect(
      ToolInputs.shape.thread_open.safeParse({
        title: "t",
        goal: "g",
        citeMessageIds: [],
        idempotencyKey: "k1",
      }).success,
    ).toBe(false);
    expect(
      ToolInputs.shape.thread_open.safeParse({
        title: "t",
        goal: "g",
        citeMessageIds: ["evt_01JF3Q7Y6X5W4V3T2S1R0Q9P8N"],
        idempotencyKey: "k1",
      }).success,
    ).toBe(true);
  });

  it("takes an optional idempotencyKey on creating tools", () => {
    const input = {
      issueId: ISSUE,
      workerId: ACT,
      directive: "do it",
      reason: "best fit",
    };
    expect(WorkerCallInput.safeParse(input).success).toBe(true);
    expect(WorkerCallInput.safeParse({ ...input, reason: "" }).success).toBe(false);
    expect(WorkerCallInput.safeParse({ ...input, workerId: "claude-code" }).success).toBe(false);
    expect(ToolInputs.shape.worker_call.safeParse({ ...input, idempotencyKey: "k1" }).success).toBe(
      true,
    );
    expect(
      ToolInputs.shape.worker_call.safeParse({ ...input, idempotencyKey: "x".repeat(129) }).success,
    ).toBe(false);
  });

  it("requires a title only when issue_save has no id", () => {
    expect(IssueSaveInput.safeParse({ title: "New issue" }).success).toBe(true);
    expect(IssueSaveInput.safeParse({ id: ISSUE, statusId: "status-1" }).success).toBe(true);
    expect(IssueSaveInput.safeParse({ description: "no title or id" }).success).toBe(false);
    expect(
      ToolInputs.shape.issue_save.safeParse({
        title: "New issue",
        spec: { allowedPaths: ["src/**"], doNot: ["main"], reportItems: ["summary"] },
      }).success,
    ).toBe(true);
    expect(ToolInputs.shape.issue_save.safeParse({ title: "t", priority: -1 }).success).toBe(false);
  });

  it("validates checklist steps and pr_link_issue relations", () => {
    expect(
      ChecklistUpdateInput.safeParse({ title: "t", steps: [{ text: "s", state: "doing" }] })
        .success,
    ).toBe(true);
    expect(
      ChecklistUpdateInput.safeParse({ title: "t", steps: [{ text: "s", state: "waiting" }] })
        .success,
    ).toBe(false);
    expect(
      ToolInputs.shape.pr_link_issue.safeParse({
        repo: "o/n",
        pr: 3,
        issueId: ISSUE,
        relation: "links",
      }).success,
    ).toBe(false);
  });

  it("filters thread_list by ThreadState", () => {
    expect(ToolInputs.shape.thread_list.safeParse({ state: "review_ready" }).success).toBe(true);
    expect(ToolInputs.shape.thread_list.safeParse({ state: "open" }).success).toBe(false);
  });

  it("carries the decision card as the decision_request input", () => {
    const input = {
      question: "Merge?",
      options: [
        { label: "Merge", consequence: "Lands", executes: true },
        { label: "Wait", consequence: "Idle" },
      ],
      recommended: 0,
      action: { type: "pr.merge", repo: "o/n", pr: 1, headSha: SHA40, method: "squash" },
    };
    expect(DecisionRequestInput.safeParse(input).success).toBe(true);
    expect(ToolInputs.shape.decision_request.safeParse(input).success).toBe(true);
    // The card's cross-field rules still apply.
    expect(ToolInputs.shape.decision_request.safeParse({ ...input, recommended: 2 }).success).toBe(
      false,
    );
    expect(
      ToolInputs.shape.decision_request.safeParse({ ...input, idempotencyKey: "k1" }).success,
    ).toBe(true);
  });

  it("wraps data or an error in ToolResult", () => {
    const result = ToolResult(WorkerResult);
    expect(result.safeParse({ ok: true, data: { status: "done", summary: "s" } }).success).toBe(
      true,
    );
    expect(
      result.safeParse({
        ok: false,
        error: { code: "conflict", message: "head moved", retryable: true },
      }).success,
    ).toBe(true);
    expect(AnyToolResult.safeParse({ ok: true, data: { any: "thing" } }).success).toBe(true);
    for (const code of [
      "invalid_input",
      "not_found",
      "forbidden",
      "conflict",
      "limit",
      "upstream",
      "timeout",
    ]) {
      expect(ErrorCode.safeParse(code).success).toBe(true);
    }
    expect(ErrorCode.safeParse("oops").success).toBe(false);
    expect(ToolError.safeParse({ code: "conflict", message: "", retryable: false }).success).toBe(
      false,
    );
  });

  it("accepts a thread_open result", () => {
    const result = ToolResult(ThreadOpenResult);
    expect(
      result.safeParse({
        ok: true,
        data: { threadId: "thr_01JF3Q2A4B5C6D7E8F9G0H1J2K" },
      }).success,
    ).toBe(true);
    expect(result.safeParse({ ok: true, data: { threadId: "t_1" } }).success).toBe(false);
  });
});
