import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { createApi } from "../src/api/app.js";
import { ToolFailure } from "../src/tools/errors.js";
import { fakePullStatus, ok, openThread, setup } from "./helpers.js";

const repo = "acme/app";
const approved = "a".repeat(40);
const current = "b".repeat(40);
const base = "c".repeat(40);

function gate() {
  let release = () => {};
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, resolve: () => release() };
}

async function fixture() {
  const s = setup();
  const thread = await openThread(s);
  const other = s.engine.addPerson({ handle: "visitor", displayName: "Visitor" });
  const ownerToken = randomUUID();
  const visitorToken = randomUUID();
  const api = createApi(s.engine, {
    tokens: [
      { personId: s.ownerId, token: ownerToken },
      { personId: other.id, token: visitorToken },
    ],
  });
  const options = [
    { label: "Merge", consequence: "Merge this revision.", executes: true },
    { label: "Wait", consequence: "Leave it open." },
  ];
  const card = await ok(s, thread.call, "decision_request", {
    question: "Merge the reviewed revision?",
    options,
    recommended: 1,
    action: { type: "pr.merge", repo, pr: 5, headSha: approved, method: "squash" },
  });
  const decisionId = card.decisionId as string;
  const path = `/api/decisions/${decisionId}/merge-review`;
  const get = (url = path, token = ownerToken) =>
    api.request(url, { headers: { Authorization: `Bearer ${token}` } });
  return { ...s, ...thread, api, get, path, decisionId, ownerToken, visitorToken, options };
}

describe("merge review API", () => {
  it("serves a read-only merge review and a delegated board issue on the same engine", async () => {
    const s = await fixture();
    try {
      s.repo.heads.set(`${repo}#5`, approved);
      const directive = "Prepare notes for review.";
      const created = await s.api.request(`/api/projects/${s.projectId}/issues`, {
        method: "POST",
        headers: { Authorization: `Bearer ${s.ownerToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          title: "Review notes",
          description: directive,
          delegateId: s.workerId,
        }),
      });
      expect(created.status).toBe(201);
      const { issue, dispatch } = await created.json();
      expect(issue).toMatchObject({ description: directive, delegateId: s.workerId });
      expect(dispatch).toMatchObject({ status: "started" });
      expect(s.workers.started).toMatchObject([
        { sessionId: dispatch.sessionId, issueId: issue.id, directive },
      ]);
      expect(s.engine.board.listActivities(dispatch.sessionId)).toMatchObject([
        { type: "prompt", body: directive, authorId: s.ownerId },
      ]);
      expect(
        s.engine.log.list({ types: ["policy.boundary_checked"] }).map(({ line }) => line.payload),
      ).toEqual([{ kind: "branch_name", ok: true, nameCoverage: "list" }]);

      const eventCount = s.engine.log.list().length;
      const review = await s.get();
      expect(review.status).toBe(200);
      expect(await review.json()).toMatchObject({
        decisionId: s.decisionId,
        currentHeadSha: approved,
        headChanged: false,
        mergeable: true,
      });
      expect(s.engine.log.list()).toHaveLength(eventCount);
      expect(s.repo.merged).toEqual([]);
      expect(s.engine.board.getDecision(s.decisionId)?.status).toBe("open");
    } finally {
      s.engine.close();
    }
  });

  it("returns bounded current files and normalized checks for the exact approved head, without changing state", async () => {
    const s = await fixture();
    const files = [
      {
        path: "notes.txt",
        status: "modified" as const,
        additions: 2,
        deletions: 1,
        patch: "@@ -1 +1,2 @@\\n+new",
        patchTruncated: true,
      },
    ];
    const diff = vi.spyOn(s.repo, "pullRequestDiff").mockResolvedValueOnce({
      headSha: approved,
      baseSha: base,
      files,
      truncated: true,
    });
    const status = vi.spyOn(s.repo, "pullRequestStatus").mockResolvedValueOnce(
      fakePullStatus(repo, 5, {
        headSha: approved,
        state: "open",
        mergeable: true,
        checks: [
          { name: "Typecheck", status: "completed", conclusion: "success" },
          { name: "Tests", status: "completed", conclusion: "failure" },
          { name: "Review", status: "queued", conclusion: null },
        ],
      }),
    );
    const before = s.engine.log.list().length;
    const response = await s.get();
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({
      decisionId: s.decisionId,
      pinnedHeadSha: approved,
      currentHeadSha: approved,
      baseSha: base,
      headChanged: false,
      mergeable: true,
      checks: [
        { name: "Typecheck", state: "passed" },
        { name: "Tests", state: "failed" },
        { name: "Review", state: "pending" },
      ],
      files,
      truncated: true,
    });
    expect(status).toHaveBeenCalledExactlyOnceWith(repo, 5);
    expect(diff).toHaveBeenCalledExactlyOnceWith(repo, 5);
    expect(s.repo.merged).toEqual([]);
    expect(s.engine.board.getDecision(s.decisionId)?.status).toBe("open");
    expect(s.engine.log.list()).toHaveLength(before);
  });

  it("shows the current revision as stale when the card is pinned to an older head", async () => {
    const s = await fixture();
    s.repo.heads.set(`${repo}#5`, current);
    const response = await s.get();
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      pinnedHeadSha: approved,
      currentHeadSha: current,
      headChanged: true,
      mergeable: false,
      checks: [],
    });
    expect(s.repo.merged).toEqual([]);
    expect(s.engine.board.getDecision(s.decisionId)?.status).toBe("open");
  });

  it("does not show a card that completed during host reads as mergeable", async () => {
    const s = await fixture();
    s.engine.answerDecision(s.decisionId, s.ownerId, 0);
    vi.spyOn(s.repo, "pullRequestStatus").mockResolvedValueOnce(
      fakePullStatus(repo, 5, { headSha: approved, state: "open", mergeable: true }),
    );
    vi.spyOn(s.repo, "pullRequestDiff").mockImplementationOnce(async () => {
      s.engine.board.recordExecution(
        s.decisionId,
        { ok: true, detail: { mergeSha: base } },
        {
          actor: { kind: "system", id: s.engine.system.id },
          threadId: s.call.threadId,
          projectId: s.projectId,
          trust: "relay",
        },
      );
      return { headSha: approved, baseSha: base, files: [], truncated: false };
    });
    const response = await s.get();
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ headChanged: false, mergeable: false });
  });

  it("reports an answered hold as ineligible even at the approved revision", async () => {
    const s = await fixture();
    s.repo.heads.set(`${repo}#5`, approved);
    s.engine.answerDecision(s.decisionId, s.ownerId, 1);
    await s.engine.idle();
    const response = await s.get();
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ headChanged: false, mergeable: false });
    expect(s.repo.merged).toEqual([]);
  });

  it("rechecks a concurrent wait answer after the repository finishes reading", async () => {
    const s = await fixture();
    const started = gate();
    const finish = gate();
    try {
      s.repo.heads.set(`${repo}#5`, approved);
      vi.spyOn(s.repo, "pullRequestDiff").mockImplementationOnce(async () => {
        started.resolve();
        await finish.promise;
        return { headSha: approved, baseSha: base, files: [], truncated: false };
      });
      const pending = s.get();
      await started.promise;
      s.engine.answerDecision(s.decisionId, s.ownerId, 1);
      finish.resolve();
      const response = await pending;
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        headChanged: false,
        currentHeadSha: approved,
        mergeable: false,
      });
      await s.engine.idle();
      expect(s.repo.merged).toEqual([]);
    } finally {
      finish.resolve();
      s.engine.close();
    }
  });

  it.each([
    { code: "timeout", reason: "merge_outcome_unknown" },
    { code: "conflict", message: "The merge record could not be finalized." },
  ])("keeps an ambiguous merge ineligible for replacement review: %j", async (detail) => {
    const s = await fixture();
    try {
      s.repo.heads.set(`${repo}#5`, approved);
      s.engine.answerDecision(s.decisionId, s.ownerId, 0);
      s.engine.board.recordExecution(
        s.decisionId,
        { ok: false, detail },
        { projectId: s.projectId, threadId: s.thread.id, actor: s.call.agent, trust: "relay" },
      );
      const result = await s.get();
      expect(result.status).toBe(200);
      expect(await result.json()).toMatchObject({
        headChanged: false,
        reconciliationRequired: true,
        mergeable: false,
      });
      await s.engine.idle();
      expect(s.repo.merged).toEqual([]);
      expect(s.engine.board.getDecision(s.decisionId)?.status).toBe("answered");
    } finally {
      s.engine.close();
    }
  });

  it("returns no diff if the checks and file preview are from different revisions", async () => {
    const s = await fixture();
    s.repo.heads.set(`${repo}#5`, current);
    vi.spyOn(s.repo, "pullRequestDiff").mockResolvedValueOnce({
      headSha: approved,
      baseSha: base,
      files: [],
      truncated: false,
    });
    const response = await s.get();
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: { code: "conflict", retryable: true } });
  });

  it("shows reconciliation even when the current review looks mergeable", async () => {
    const s = await fixture();
    s.engine.answerDecision(s.decisionId, s.ownerId, 0);
    vi.spyOn(s.repo, "pullRequestHead").mockResolvedValue(approved);
    vi.spyOn(s.repo, "mergePullRequest").mockRejectedValueOnce(
      new ToolFailure("timeout", "Receipt lost."),
    );
    const result = await s.engine.tools.run(
      s.call,
      "decision_execute",
      { decisionId: s.decisionId },
      "tool_reconcile_fixture",
    );
    expect(result.ok).toBe(false);
    vi.spyOn(s.repo, "pullRequestStatus").mockResolvedValueOnce(
      fakePullStatus(repo, 5, { headSha: approved }),
    );
    vi.spyOn(s.repo, "pullRequestDiff").mockResolvedValueOnce({
      headSha: approved,
      baseSha: base,
      files: [],
      truncated: false,
    });
    expect(await (await s.get()).json()).toMatchObject({
      headChanged: false,
      reconciliationRequired: true,
      mergeable: false,
    });
  });

  it("requires the owner before making repository reads and reports missing records", async () => {
    const s = await fixture();
    const diff = vi.spyOn(s.repo, "pullRequestDiff");
    expect((await s.api.request(s.path)).status).toBe(401);
    expect((await s.get(s.path, s.visitorToken)).status).toBe(403);
    expect((await s.get("/api/decisions/missing/merge-review")).status).toBe(404);
    const card = await ok(s, s.call, "decision_request", {
      question: "Choose a direction.",
      recommended: 0,
      options: [
        { label: "Continue", consequence: "Continue drafting." },
        { label: "Wait", consequence: "Do not proceed." },
      ],
    });
    expect((await s.get(`/api/decisions/${card.decisionId}/merge-review`)).status).toBe(404);
    expect(diff).not.toHaveBeenCalled();
    s.repo.heads.set(`${repo}#5`, approved);
    diff.mockRejectedValueOnce(new ToolFailure("not_found", "The pull request was not found."));
    expect((await s.get()).status).toBe(404);
  });
});
