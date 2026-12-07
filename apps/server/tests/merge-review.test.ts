import { createHash, randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { describe, expect, it, vi } from "vitest";
import { createApi } from "../src/api/app.js";
import { agentWake } from "../src/db/schema.js";
import { ToolFailure } from "../src/tools/errors.js";
import { fails, fakePullStatus, linkMergeFixture, ok, openThread, setup } from "./helpers.js";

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
  linkMergeFixture(s, thread.thread.id, repo, 5, approved);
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

  it.each(["checkRuns", "combinedStatuses"] as const)(
    "marks incomplete %s in live merge review without changing eligibility",
    async (source) => {
      const s = await fixture();
      try {
        s.repo.heads.set(`${repo}#5`, approved);
        vi.spyOn(s.repo, "pullRequestStatus").mockResolvedValue(
          fakePullStatus(repo, 5, {
            headSha: approved,
            mergeable: true,
            checks: [{ name: "Tests", status: "completed", conclusion: "success" }],
            partial: {
              checkRuns: source === "checkRuns",
              combinedStatuses: source === "combinedStatuses",
              reviews: false,
              reviewComments: false,
            },
          }),
        );

        const response = await s.get();
        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({
          currentHeadSha: approved,
          headChanged: false,
          mergeable: true,
          checks: [{ name: "Tests", state: "passed" }],
          checksPartial: true,
        });
        expect(s.repo.merged).toEqual([]);
      } finally {
        s.engine.close();
      }
    },
  );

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

describe("revision-pinned diff line comments", () => {
  const file = {
    path: "notes.txt",
    status: "modified" as const,
    additions: 1,
    deletions: 1,
    patch: "@@ -10,2 +20,2 @@\n shared\n-before\n+after",
    patchTruncated: false,
  };

  async function lineFixture() {
    const s = await fixture();
    let head = approved;
    let baseSha = base;
    const diff = vi.spyOn(s.repo, "pullRequestDiff").mockImplementation(async () => ({
      headSha: head,
      baseSha,
      files: [file],
      truncated: false,
    }));
    vi.spyOn(s.repo, "pullRequestStatus").mockImplementation(async () =>
      fakePullStatus(repo, 5, { headSha: head, mergeable: true }),
    );
    const path = `${s.path}/comments`;
    const body = {
      headSha: approved,
      baseSha: base,
      path: file.path,
      side: "new",
      line: 21,
      body: "Could this note be shorter? @worker",
    };
    const post = (overrides: Record<string, unknown> = {}, token = s.ownerToken, key?: string) =>
      s.api.request(path, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
          ...(key === undefined ? {} : { "Idempotency-Key": key }),
        },
        body: JSON.stringify({ ...body, ...overrides }),
      });
    const lifecycle = (action: "complete" | "hide" | "reopen") =>
      s.api.request(`/api/threads/${s.thread.id}/lifecycle`, {
        method: "POST",
        headers: { Authorization: `Bearer ${s.ownerToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ action }),
      });
    const closeCard = () =>
      ok(s, s.call, "decision_close", {
        decisionId: s.decisionId,
        reason: "Finish the fixture review.",
      });
    return {
      ...s,
      diff,
      post,
      lifecycle,
      closeCard,
      commentsPath: path,
      body,
      move(next: string, against = base) {
        head = next;
        baseSha = against;
      },
    };
  }

  it("records an owner comment and delivers one durable wake only to that thread", async () => {
    const s = await lineFixture();
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    try {
      const { log } = s.engine;
      const last = log.list({ projectId: s.projectId }).at(-1);
      const stream = await s.get(`/api/projects/${s.projectId}/events?since=${last?.line.id}`);
      reader = stream.body?.getReader();
      const response = await s.post({}, s.ownerToken, "fixture-review-1");
      expect(response.status).toBe(201);
      const { comment } = await response.json();
      expect(comment).toMatchObject({ ...s.body, authorId: s.ownerId, decisionId: s.decisionId });
      expect(await (await s.post({}, s.ownerToken, "fixture-review-1")).json()).toEqual({
        comment,
      });
      expect((await s.post({ body: "different" }, s.ownerToken, "fixture-review-1")).status).toBe(
        409,
      );
      expect((await s.get(s.commentsPath)).headers.get("Cache-Control")).toBe("no-store");
      expect(await (await s.get(s.commentsPath)).json()).toMatchObject({
        comments: [{ ...comment, previousRevision: false }],
      });
      const firstChunk = await reader?.read();
      expect(new TextDecoder().decode(firstChunk?.value)).toContain(
        "event: decision.diff_comment_created",
      );
      expect(
        await ok(s, s.call, "decision_diff_comments", { decisionId: s.decisionId }),
      ).toMatchObject({
        comments: [comment],
        nextCursor: null,
      });
      const other = await openThread(s, "Separate planning thread.");
      expect(
        (await fails(s, other.call, "decision_diff_comments", { decisionId: s.decisionId })).code,
      ).toBe("not_found");
      await s.engine.idle();
      expect(
        log.list({ types: ["decision.diff_comment_created"] }).map(({ line }) => line),
      ).toMatchObject([
        {
          id: comment.id,
          thread: s.thread.id,
          project: s.projectId,
          actor: { id: s.ownerId, kind: "human" },
          trust: "principal",
          schema: 5,
        },
      ]);
      expect(
        s.engine.database.db
          .select()
          .from(agentWake)
          .where(eq(agentWake.triggerId, comment.id))
          .all(),
      ).toMatchObject([{ agentId: s.thread.orchestratorId, state: "done", attempts: 1 }]);
      expect(s.workers.started).toEqual([]);
      expect(s.repo.merged).toEqual([]);
      expect(s.engine.board.getDecision(s.decisionId)?.status).toBe("open");
    } finally {
      await reader?.cancel();
      await s.engine.close();
    }
  });

  it("replays the original display-only comment after the masking credential rotates", async () => {
    const s = await lineFixture();
    const token = "FixtureHostMarkerAlphaForRotation";
    const originalPath = `notes/${token}.txt`;
    const key = "fixture-rotated-path-receipt";
    try {
      vi.stubEnv("COW_MCP_READ_TOKEN", token);
      s.diff.mockResolvedValue({
        headSha: approved,
        baseSha: base,
        files: [{ ...file, path: originalPath }],
        truncated: false,
      });
      const response = await s.post({ path: originalPath }, s.ownerToken, key);
      expect(response.status).toBe(201);
      const saved = await response.json();
      expect(saved).toMatchObject({ comment: { path: "/<SECRET>/notes/<SECRET>.txt" } });
      vi.stubEnv("COW_MCP_READ_TOKEN", "FixtureHostMarkerBravoForRotation");
      const replay = await s.post({ path: originalPath }, s.ownerToken, key);
      expect(replay.status).toBe(201);
      expect(await replay.json()).toEqual(saved);
      expect(s.diff).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllEnvs();
      await s.engine.close();
    }
  });

  it("re-masks marked receipt labels using the same current rule as the event log", async () => {
    const s = await lineFixture();
    const initial = "FixtureRegisteredNameBeforeRotation";
    const rotated = "FixtureRemainingNameAfterRotation";
    const originalPath = `notes/${initial}/${rotated}.txt`;
    const key = "fixture-path-receipt-newly-masked";
    try {
      vi.stubEnv("COW_MCP_READ_TOKEN", initial);
      s.diff.mockResolvedValue({
        headSha: approved,
        baseSha: base,
        files: [{ ...file, path: originalPath }],
        truncated: false,
      });
      const created = await s.post({ path: originalPath }, s.ownerToken, key);
      expect(created.status).toBe(201);
      const { comment } = await created.json();
      expect(comment.path).toBe(`/<SECRET>/notes/<SECRET>/${rotated}.txt`);

      vi.stubEnv("COW_MCP_READ_TOKEN", rotated);
      const replay = await s.post({ path: originalPath }, s.ownerToken, key);
      expect(replay.status).toBe(201);
      const { comment: refreshed } = await replay.json();
      const safePath = "/<SECRET>/notes/<SECRET>/<SECRET>.txt";
      expect(refreshed).toEqual({ ...comment, path: safePath });
      expect(s.diff).toHaveBeenCalledTimes(1);
      expect(s.engine.log.get(comment.id)?.line.payload.path).toBe(safePath);
      expect(await (await s.get(s.commentsPath)).json()).toMatchObject({
        comments: [refreshed],
      });
    } finally {
      vi.unstubAllEnvs();
      await s.engine.close();
    }
  });

  it("masks a sensitive comment path in physical storage, REST and the event stream", async () => {
    const s = await lineFixture();
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    try {
      const fixtureToken = `ghp_${"x".repeat(36)}`;
      const originalPath = `notes/${fixtureToken}.txt`;
      const safePath = "/<SECRET>/notes/<SECRET>.txt";
      s.diff.mockResolvedValue({
        headSha: approved,
        baseSha: base,
        files: [{ ...file, path: originalPath }],
        truncated: false,
      });
      expect((await s.post({ path: safePath })).status).toBe(400);
      const last = s.engine.log.list({ projectId: s.projectId }).at(-1);
      const stream = await s.get(`/api/projects/${s.projectId}/events?since=${last?.line.id}`);
      reader = stream.body?.getReader();
      const key = "fixture-path-receipt";
      const response = await s.post({ path: originalPath }, s.ownerToken, key);
      expect(response.status).toBe(201);
      const { comment } = await response.json();
      expect(comment.path).toBe(safePath);
      expect(await (await s.get(s.commentsPath)).json()).toMatchObject({ comments: [comment] });
      const wire = new TextDecoder().decode((await reader?.read())?.value);
      expect(wire).toContain("event: decision.diff_comment_created");
      expect(wire).toContain(safePath);
      expect(wire).not.toContain(fixtureToken);
      const sqlite = s.engine.database.sqlite;
      const stored = sqlite
        .prepare("SELECT payload FROM event WHERE id = ?")
        .pluck()
        .get(comment.id);
      expect(String(stored)).not.toContain(fixtureToken);
      expect(JSON.parse(String(stored))).toMatchObject({ path: safePath });
      const scope = `review.diff-comment:${s.decisionId}`;
      const saved = s.engine.board.findIdempotent(s.ownerId, scope, key);
      const canonical = JSON.stringify({
        baseSha: base,
        headSha: approved,
        path: originalPath,
        side: "new",
        line: 21,
        body: s.body.body,
      });
      const oldHash = createHash("sha256").update(canonical).digest("hex");
      expect(saved?.inputHash).toBe(`h1:${s.engine.board.auditInputFingerprint(canonical)}`);
      expect(saved?.inputHash).not.toContain(oldHash);
      expect(JSON.stringify(saved?.result)).not.toContain(fixtureToken);
      expect(await (await s.post({ path: originalPath }, s.ownerToken, key)).json()).toEqual({
        comment,
      });
      expect(
        (await s.post({ path: originalPath, body: "Different note" }, s.ownerToken, key)).status,
      ).toBe(409);

      // An old receipt masks the visible result but kept an unkeyed input digest.
      const legacyKey = "fixture-legacy-path";
      s.engine.board.saveIdempotent(s.ownerId, scope, legacyKey, oldHash, {
        ...comment,
        path: originalPath,
      });
      const calls = s.diff.mock.calls.length;
      expect(await (await s.post({ path: originalPath }, s.ownerToken, legacyKey)).json()).toEqual({
        comment,
      });
      expect(
        (await s.post({ path: originalPath, body: "Different note" }, s.ownerToken, legacyKey))
          .status,
      ).toBe(409);
      expect(s.diff).toHaveBeenCalledTimes(calls);
      expect(s.engine.log.list({ types: ["decision.diff_comment_created"] })).toHaveLength(1);

      // Seed an old row through SQLite, without rewriting the append-only event log.
      const legacyEventId = s.engine.ids.next("evt");
      sqlite
        .prepare(
          "INSERT INTO event (id, project_id, thread_id, ts, type, schema_version, actor_kind, actor_id, trust, payload) " +
            "SELECT ?, project_id, thread_id, ts, type, schema_version, actor_kind, actor_id, trust, ? FROM event WHERE id = ?",
        )
        .run(
          legacyEventId,
          JSON.stringify({ ...s.body, path: originalPath, decisionId: s.decisionId }),
          comment.id,
        );
      expect(await (await s.get(s.commentsPath)).json()).toMatchObject({
        comments: [comment, { ...comment, id: legacyEventId }],
      });
      expect(s.engine.log.get(legacyEventId)?.line.payload.path).toBe(safePath);
    } finally {
      await reader?.cancel();
      await s.engine.close();
    }
  });

  it.each(["done", "hidden"] as const)(
    "rejects and audits new line comments and residual wake hints for a %s thread",
    async (status) => {
      const s = await lineFixture();
      try {
        const key = "fixture-replay";
        const accepted = await s.post({}, s.ownerToken, key);
        expect(accepted.status).toBe(201);
        const { comment } = await accepted.json();
        await s.engine.idle();
        await s.closeCard();
        expect((await s.lifecycle("complete")).status).toBe(200);
        if (status === "hidden") expect((await s.lifecycle("hide")).status).toBe(200);
        const before = s.diff.mock.calls.length;
        const rejected = await s.post({ body: "New work on a closed thread." });
        expect(rejected.status).toBe(409);
        expect(await rejected.json()).toMatchObject({
          error: { code: "conflict", message: "Reopen this thread before sending new work." },
        });
        expect(s.diff.mock.calls.length).toBe(before);
        expect(await (await s.post({}, s.ownerToken, key)).json()).toEqual({ comment });
        expect(await (await s.get(s.commentsPath)).json()).toMatchObject({ comments: [comment] });
        expect(
          await ok(s, s.call, "decision_diff_comments", { decisionId: s.decisionId }),
        ).toMatchObject({ comments: [comment], nextCursor: null });
        expect(
          (
            await fails(
              s,
              { ...s.call, agent: { kind: "orchestrator", id: s.ownerId } },
              "decision_diff_comments",
              { decisionId: s.decisionId },
            )
          ).code,
        ).toBe("forbidden");

        const residual = s.engine.log.append({
          projectId: s.projectId,
          threadId: s.thread.id,
          type: "decision.diff_comment_created",
          actor: { kind: "human", id: s.ownerId },
          trust: "principal",
          payload: { ...s.body, decisionId: s.decisionId },
        });
        await s.engine.idle();
        expect(s.engine.board.getThread(s.thread.id)?.status).toBe(status);
        const { db } = s.engine.database;
        expect(
          db.select().from(agentWake).where(eq(agentWake.triggerId, residual.id)).all(),
        ).toEqual([]);
        expect(
          s.engine.log
            .list({ threadId: s.thread.id, types: ["thread.work_rejected"] })
            .map(({ line }) => line),
        ).toMatchObject([
          { payload: { operation: "message", status, reason: "thread_closed" } },
          {
            causedBy: residual.id,
            payload: { operation: "wake", status, reason: "thread_closed" },
          },
        ]);
      } finally {
        await s.engine.close();
      }
    },
  );

  it("audits the rejection if the thread closes while its diff is in flight", async () => {
    const s = await lineFixture();
    const entered = gate();
    const release = gate();
    try {
      s.diff.mockImplementationOnce(async () => {
        entered.resolve();
        await release.promise;
        return { headSha: approved, baseSha: base, files: [file], truncated: false };
      });
      const pending = s.post();
      await entered.promise;
      await s.closeCard();
      expect((await s.lifecycle("complete")).status).toBe(200);
      release.resolve();
      expect((await pending).status).toBe(409);
      expect(s.engine.log.list({ types: ["decision.diff_comment_created"] })).toHaveLength(0);
      expect(
        s.engine.log
          .list({ threadId: s.thread.id, types: ["thread.work_rejected"] })
          .map(({ line }) => line.payload),
      ).toEqual([{ operation: "message", status: "done", reason: "thread_closed" }]);
    } finally {
      release.resolve();
      await s.engine.close();
    }
  });

  it("defers a pre-existing queued line comment wake until explicit reopening", async () => {
    const s = await lineFixture();
    try {
      const hold = vi.spyOn(s.engine.scheduler, "enqueue").mockImplementationOnce(() => undefined);
      const created = await s.post();
      expect(created.status).toBe(201);
      const { comment } = await created.json();
      hold.mockRestore();
      // Emulate a pre-lifecycle completion that didn't inspect pending work.
      s.engine.board.setThreadStatus(s.thread.id, "done");
      const readWake = () =>
        s.engine.database.db
          .select()
          .from(agentWake)
          .where(eq(agentWake.triggerId, comment.id))
          .get();
      s.engine.scheduler.enqueue(s.thread.orchestratorId, comment.id);
      await s.engine.idle();
      expect(readWake()).toMatchObject({ state: "queued", attempts: 0 });
      expect(s.engine.board.getThread(s.thread.id)?.status).toBe("done");
      expect(s.engine.log.list({ types: ["thread.work_rejected"] })).toHaveLength(0);
      expect((await s.lifecycle("reopen")).status).toBe(200);
      await s.engine.idle();
      expect(readWake()).toMatchObject({ state: "done", attempts: 1 });
    } finally {
      await s.engine.close();
    }
  });

  it("rejects absent lines, wrong sides, truncated tails, stale revisions and unrelated people", async () => {
    const s = await lineFixture();
    try {
      const before = s.diff.mock.calls.length;
      expect((await s.post({}, s.visitorToken)).status).toBe(403);
      expect((await s.get(s.commentsPath, s.visitorToken)).status).toBe(403);
      expect(s.diff).toHaveBeenCalledTimes(before);
      expect((await s.post({ line: 22 })).status).toBe(400);
      expect((await s.post({ side: "old", line: 21 })).status).toBe(400);
      expect((await s.post({ path: "other.txt" })).status).toBe(400);
      expect((await s.post({ headSha: current })).status).toBe(409);
      expect((await s.post({ baseSha: current })).status).toBe(409);
      s.diff.mockResolvedValueOnce({
        headSha: approved,
        baseSha: base,
        files: [{ ...file, patchTruncated: true }],
        truncated: true,
      });
      expect((await s.post()).status).toBe(400);
      expect(s.engine.log.list({ types: ["decision.diff_comment_created"] })).toHaveLength(0);
      expect((await s.post({ side: "old", line: 11 })).status).toBe(201);
    } finally {
      await s.engine.close();
    }
  });

  it("returns stored comments when the host is unavailable or status and diff disagree", async () => {
    const s = await lineFixture();
    try {
      const created = await s.post();
      expect(created.status).toBe(201);
      const { comment } = await created.json();
      const stored = {
        comments: [{ ...comment, previousRevision: null }],
        nextCursor: null,
        liveReview: "unavailable",
        baseSha: null,
        headSha: null,
      };
      s.diff.mockRejectedValueOnce(new ToolFailure("upstream", "The fixture host is unavailable."));
      const unavailable = await s.get(s.commentsPath);
      expect(unavailable.status).toBe(200);
      expect(unavailable.headers.get("Cache-Control")).toBe("no-store");
      expect(await unavailable.json()).toEqual(stored);
      s.diff.mockResolvedValueOnce({
        headSha: current,
        baseSha: base,
        files: [file],
        truncated: false,
      });
      const mismatched = await s.get(s.commentsPath);
      expect(mismatched.status).toBe(200);
      expect(await mismatched.json()).toEqual(stored);
      const recovered = await s.get(s.commentsPath);
      expect(await recovered.json()).toMatchObject({
        liveReview: "available",
        baseSha: base,
        headSha: approved,
        comments: [{ ...comment, previousRevision: false }],
      });
    } finally {
      await s.engine.close();
    }
  });

  it("does not downgrade authorization or missing-card errors to archived success", async () => {
    const s = await lineFixture();
    try {
      expect((await s.post()).status).toBe(201);
      const hostCalls = s.diff.mock.calls.length;
      expect((await s.get(s.commentsPath, s.visitorToken)).status).toBe(403);
      expect((await s.get(s.commentsPath.replace(s.decisionId, "missing"))).status).toBe(404);
      expect(s.diff.mock.calls.length).toBe(hostCalls);
      s.diff.mockRejectedValueOnce(new ToolFailure("forbidden", "Review host access was denied."));
      expect(await (await s.get(s.commentsPath)).json()).toMatchObject({
        liveReview: "unavailable",
      });
      s.diff.mockRejectedValueOnce(new ToolFailure("not_found", "Review was not found."));
      const archived = await s.get(s.commentsPath);
      expect(archived.status).toBe(200);
      expect(await archived.json()).toMatchObject({
        liveReview: "unavailable",
        comments: [{ previousRevision: null }],
      });
    } finally {
      await s.engine.close();
    }
  });

  it("reads saved comments after switching repositories on a completed thread", async () => {
    const s = await lineFixture();
    try {
      const { comment } = await (await s.post()).json();
      await s.engine.idle();
      await s.closeCard();
      expect((await s.lifecycle("complete")).status).toBe(200);
      s.engine.board.setProjectRepository(s.projectId, {
        repo: "acme/replacement",
        baseBranch: "main",
        baseHead: base,
      });
      const hostCalls = s.diff.mock.calls.length;
      const archived = await s.get(s.commentsPath);
      expect(archived.status).toBe(200);
      expect(await archived.json()).toMatchObject({
        liveReview: "unavailable",
        comments: [{ ...comment, previousRevision: null }],
      });
      expect(s.diff).toHaveBeenCalledTimes(hostCalls);
    } finally {
      await s.engine.close();
    }
  });

  it("does not read the live host for an older review comment page", async () => {
    const s = await lineFixture();
    try {
      const { comment } = await (await s.post({ body: "Original fixture" })).json();
      const { comment: anchor } = await (await s.post({ body: "Cursor fixture" })).json();
      const reads = s.diff.mock.calls.length;
      const review = vi.spyOn(s.engine, "mergeReview");
      const response = await s.get(`${s.commentsPath}?before=${anchor.id}`);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        liveReview: "skipped",
        baseSha: null,
        headSha: null,
        nextCursor: null,
        comments: [{ ...comment, previousRevision: null }],
      });
      expect(review).not.toHaveBeenCalled();
      expect(s.diff).toHaveBeenCalledTimes(reads);
    } finally {
      await s.engine.close();
    }
  });

  it("retains prior anchors at the original base and head without transferring equal line numbers", async () => {
    const s = await lineFixture();
    try {
      const first = await (await s.post({ body: "Review at the original revision." })).json();
      s.move(current);
      expect((await s.post()).status).toBe(409);
      const second = await (
        await s.post({ headSha: current, body: "Review at the new revision." })
      ).json();
      expect(await (await s.get(s.commentsPath)).json()).toMatchObject({
        comments: [
          { ...first.comment, line: 21, previousRevision: true },
          { ...second.comment, line: 21, previousRevision: false },
        ],
      });
      s.move(current, "d".repeat(40));
      expect(await (await s.get(s.commentsPath)).json()).toMatchObject({
        comments: [
          { ...first.comment, previousRevision: true },
          { ...second.comment, previousRevision: true },
        ],
      });
    } finally {
      await s.engine.close();
    }
  });
});
