import { afterEach, expect, it, vi } from "vitest";
import { createApi } from "../src/api/app.js";
import type { ChangeMeta } from "../src/board.js";
import { createHandlers } from "../src/tools/handlers.js";
import { ToolRunner } from "../src/tools/runner.js";
import { FakeRepo, fails, fakePullStatus, ok, openThread, setup } from "./helpers.js";

const REPO = "acme/app";
const OWNER = "example-owner-token";
const OTHER = "example-visitor-token";
const engines: ReturnType<typeof setup>["engine"][] = [];

afterEach(async () => {
  for (const engine of engines.splice(0)) await engine.close();
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

function fixture() {
  const host = new FakeRepo();
  const s = setup({ repo: host });
  const { engine, ownerId, projectId } = s;
  engines.push(engine);
  const outsider = engine.addPerson({ handle: "outsider", displayName: "Outsider" });
  const foreign = engine.createProject({
    key: "OTHER",
    name: "Other project",
    ownerId: outsider.id,
  });
  const board = engine.board;
  const api = createApi(engine, {
    tokens: [
      { token: OWNER, personId: ownerId },
      { token: OTHER, personId: outsider.id },
    ],
  });
  const meta: ChangeMeta & { projectId: typeof projectId } = {
    projectId,
    actor: { kind: "human", id: ownerId },
    trust: "principal",
    threadId: null,
  };
  const makeIssue = (threadId: string | null = null) => {
    const initial = board.createIssue({ projectId, title: "Refresh sample", threadId }, meta);
    return board.updateIssue(initial.id, { branch: `cow/${initial.number}` }, meta);
  };
  const request = (issueId: string, token = OWNER, ownerProject = projectId) =>
    api.request(`/api/projects/${ownerProject}/issues/${issueId}/links/refresh`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
    });
  const view = (issueId: string, query = "") =>
    api.request(`/api/issues/${issueId}/links${query}`, {
      headers: { Authorization: `Bearer ${OWNER}` },
    });
  const link = (
    issue: ReturnType<typeof makeIssue>,
    pr: number,
    relation: "closes" | "contributes",
    state: "open" | "closed" | "merged" = "open",
    checkedAt?: string,
  ) => {
    const url = `https://example.test/${REPO}/pull/${pr}`;
    board.linkPull(
      {
        issueId: issue.id,
        repo: REPO,
        pr,
        relation,
        url,
        state,
        headSha: "a".repeat(40),
      },
      meta,
      checkedAt,
    );
    board.setPullStatusBasis(issue.id, REPO, pr, board.issueStatusRevision(issue));
  };
  const merged = (issue: ReturnType<typeof makeIssue>, pr: number) =>
    fakePullStatus(REPO, pr, { state: "merged", headRef: issue.branch ?? "unpaired" });
  return { ...s, api, board, host, meta, foreign, makeIssue, request, view, link, merged };
}

it("uses the shared paired-PR transition and stores a human-attributed check time with the link evidence", async () => {
  const f = fixture();
  const closes = f.makeIssue();
  const contributes = f.makeIssue();
  const foreignHead = f.makeIssue();
  f.link(closes, 1, "closes");
  f.link(contributes, 2, "contributes");
  f.link(foreignHead, 3, "closes");
  vi.spyOn(f.host, "pullRequestIdentity")
    .mockResolvedValueOnce(f.merged(closes, 1))
    .mockResolvedValueOnce(f.merged(contributes, 2))
    .mockResolvedValueOnce({ ...f.merged(foreignHead, 3), headRepo: "foreign/app" });
  for (const issue of [closes, contributes, foreignHead]) {
    const response = await f.request(issue.id);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ checkedAt: f.clock.iso() });
  }
  const done = f.board.getIssue(closes.id);
  expect(f.board.getStatus(f.projectId, done?.statusId ?? "")?.type).toBe("completed");
  expect(f.board.getIssue(contributes.id)?.statusId).toBe(contributes.statusId);
  expect(f.board.getIssue(foreignHead.id)?.statusId).toBe(foreignHead.statusId);
  expect(await (await f.view(closes.id)).json()).toMatchObject({
    links: [{ refreshable: true, externalState: { checkedAt: f.clock.iso(), state: "merged" } }],
  });
  expect(f.engine.log.list({ projectId: f.projectId }).map(({ line }) => line)).toContainEqual(
    expect.objectContaining({
      type: "issue.pull_linked",
      actor: { kind: "human", id: f.ownerId },
      payload: expect.objectContaining({ issueId: closes.id, checkedAt: f.clock.iso() }),
    }),
  );
});

it("joins concurrent requests, honors the inclusive cooldown boundary, and preserves a human edit during the read", async () => {
  const f = fixture();
  const issue = f.makeIssue();
  f.link(issue, 1, "closes");
  const hold = deferred<ReturnType<typeof f.merged>>();
  const probe = vi
    .spyOn(f.host, "pullRequestIdentity")
    .mockImplementationOnce(() => hold.promise)
    .mockResolvedValue(f.merged(issue, 1));
  const first = f.request(issue.id);
  const second = f.request(issue.id);
  await vi.waitFor(() => expect(probe).toHaveBeenCalledExactlyOnceWith(REPO, 1));
  const review = f.board.statusOfType(f.projectId, "review", issue.teamId ?? undefined);
  if (review === undefined) throw new Error("No review fixture status.");
  f.board.updateIssue(issue.id, { statusId: review.id }, f.meta);
  hold.resolve(f.merged(issue, 1));
  for (const result of await Promise.all([first, second])) {
    expect(result.status).toBe(200);
    expect(await result.json()).toEqual({ checkedAt: f.clock.iso() });
  }
  expect(f.board.getIssue(issue.id)?.statusId).toBe(review.id);
  const checkedAt = f.clock.iso();
  f.clock.advance(59_999);
  expect(await (await f.request(issue.id)).json()).toEqual({ checkedAt });
  expect(probe).toHaveBeenCalledTimes(1);
  f.clock.advance(1);
  expect(await (await f.request(issue.id)).json()).toEqual({ checkedAt: f.clock.iso() });
  expect(probe).toHaveBeenCalledTimes(2);
  expect(f.board.getIssue(issue.id)?.statusId).toBe(review.id);
});

it("returns one fixed failure and leaves every stored link and the issue untouched if any read fails", async () => {
  const f = fixture();
  const issue = f.makeIssue();
  f.link(issue, 1, "closes");
  f.link(issue, 2, "contributes");
  const before = f.board.listLinks(issue.id);
  const events = f.engine.log.list({ projectId: f.projectId });
  vi.spyOn(f.host, "pullRequestIdentity")
    .mockResolvedValueOnce(f.merged(issue, 1))
    .mockRejectedValueOnce(new Error("Authorization: Bearer synthetic-token at /tmp/fixture-path"));
  const response = await f.request(issue.id);
  expect(response.status).toBe(502);
  expect(await response.json()).toEqual({
    error: {
      code: "upstream",
      message: "Linked pull request status could not be verified.",
      retryable: true,
    },
  });
  expect(f.board.listLinks(issue.id)).toEqual(before);
  expect(f.board.getIssue(issue.id)).toEqual(issue);
  expect(f.engine.log.list({ projectId: f.projectId })).toEqual(events);
});

it("makes wrong project, wrong member, and missing issue indistinguishable without reading a host", async () => {
  const f = fixture();
  const issue = f.makeIssue();
  f.link(issue, 1, "closes");
  const probe = vi.spyOn(f.host, "pullRequestIdentity");
  const replies = await Promise.all([
    f.request(issue.id, OTHER),
    f.request(issue.id, OTHER, f.foreign.id),
    f.request("nonexistent"),
  ]);
  expect(replies.map((r) => r.status)).toEqual([404, 404, 404]);
  const bodies = await Promise.all(replies.map((reply) => reply.text()));
  expect(new Set(bodies).size).toBe(1);
  expect(probe).not.toHaveBeenCalled();
});

it("does not revive an unlinked PR or use a manually entered URL or cooldown value", async () => {
  const f = fixture();
  const issue = f.makeIssue();
  f.link(issue, 1, "closes");
  const hold = deferred<ReturnType<typeof f.merged>>();
  const probe = vi.spyOn(f.host, "pullRequestIdentity").mockImplementation(() => hold.promise);
  const pending = f.request(issue.id);
  await vi.waitFor(() => expect(probe).toHaveBeenCalledOnce());
  const original = f.board.listLinks(issue.id)[0];
  if (original === undefined) throw new Error("Missing PR fixture.");
  f.board.removeLink(original.id, f.meta);
  hold.resolve(f.merged(issue, 1));
  expect((await pending).status).toBe(409);
  expect(f.board.getIssue(issue.id)?.statusId).toBe(issue.statusId);
  expect(f.board.listLinks(issue.id)).toEqual([]);
  f.board.upsertLink(
    issue.id,
    {
      kind: "pull_request",
      url: "https://example.test/other/repo/pull/99",
      relation: "closes",
      externalState: { repo: REPO, pr: 99, checkedAt: f.clock.iso() },
    },
    f.meta,
  );
  expect(await (await f.request(issue.id)).json()).toEqual({ checkedAt: null });
  expect(probe).toHaveBeenCalledTimes(1);
});

function saveLink(f: ReturnType<typeof fixture>, issueId: string, body: object) {
  return f.api.request(`/api/issues/${issueId}/links`, {
    method: "POST",
    headers: { Authorization: `Bearer ${OWNER}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

function managed(f: ReturnType<typeof fixture>, issueId: string, pr: number) {
  const url = `https://example.test/${REPO}/pull/${pr}`;
  const link = f.board.findIssueLink(issueId, url);
  if (link === undefined) throw new Error("Missing managed link.");
  return link;
}

it("preserves omitted link state, clears explicit null, and reserves checkedAt", async () => {
  const f = fixture();
  const issue = f.makeIssue();
  const link = { kind: "pull_request", relation: "closes", url: "https://example.test/new/pull/1" };
  const current = { state: "open", headSha: "a".repeat(40) };
  expect(
    await (
      await saveLink(f, issue.id, {
        ...link,
        externalState: {
          ...current,
          checkedAt: f.clock.iso(),
        },
      })
    ).json(),
  ).toMatchObject({ link: { externalState: current } });
  expect(await (await saveLink(f, issue.id, link)).json()).toMatchObject({
    link: { externalState: current },
  });
  expect(
    await (await saveLink(f, issue.id, { ...link, externalState: null })).json(),
  ).toMatchObject({
    link: { externalState: null },
  });
});

it("keeps the host-written timestamp through HTTP saves, pr_status changes and pr_link_issue", async () => {
  const f = fixture();
  const { thread, call } = await openThread(f);
  const issue = f.makeIssue(thread.id);
  f.link(issue, 1, "closes");
  const checkedAt = f.clock.iso();
  const open = fakePullStatus(REPO, 1, { headRef: issue.branch ?? "unpaired" });
  vi.spyOn(f.host, "pullRequestIdentity").mockResolvedValue(open);
  const probe = vi.spyOn(f.host, "pullRequestStatus").mockResolvedValue(open);
  expect((await f.request(issue.id)).status).toBe(200);
  const { url } = managed(f, issue.id, 1);
  await saveLink(f, issue.id, { kind: "pull_request", relation: "closes", url });
  expect(managed(f, issue.id, 1).externalState).toMatchObject({ checkedAt, state: "open" });
  await saveLink(f, issue.id, {
    kind: "pull_request",
    relation: "closes",
    url,
    externalState: { checkedAt: "untrusted-value", state: "open" },
  });
  expect(managed(f, issue.id, 1).externalState).toEqual({ checkedAt, state: "open" });
  await saveLink(f, issue.id, {
    kind: "pull_request",
    relation: "closes",
    url,
    externalState: null,
  });
  expect(managed(f, issue.id, 1).externalState).toEqual({ checkedAt });

  probe.mockResolvedValue({ ...open, state: "closed", headSha: "b".repeat(40) });
  await ok(f, call, "pr_status", { repo: REPO, pr: 1 });
  expect(managed(f, issue.id, 1).externalState).toMatchObject({
    checkedAt,
    state: "closed",
    headSha: "b".repeat(40),
  });
  probe.mockResolvedValue({ ...open, headSha: "c".repeat(40) });
  await ok(f, call, "pr_link_issue", { repo: REPO, pr: 1, issueId: issue.id, relation: "closes" });
  expect(managed(f, issue.id, 1).externalState).toMatchObject({
    checkedAt,
    state: "open",
    headSha: "c".repeat(40),
  });
});

it("keeps a board downgrade when a waiting pr_status observes a new head", async () => {
  const f = fixture();
  const { thread, call } = await openThread(f);
  const issue = f.makeIssue(thread.id);
  f.link(issue, 1, "closes");
  const initial = managed(f, issue.id, 1);
  const next = fakePullStatus(REPO, 1, {
    headRef: issue.branch ?? "unpaired",
    headSha: "b".repeat(40),
  });
  const hold = deferred<typeof next>();
  const probe = vi.spyOn(f.host, "pullRequestStatus").mockImplementation(() => hold.promise);
  const pending = ok(f, call, "pr_status", { repo: REPO, pr: 1 });
  await vi.waitFor(() => expect(probe).toHaveBeenCalledOnce());
  const edit = await saveLink(f, issue.id, {
    kind: "pull_request",
    relation: "contributes",
    url: initial.url,
  });
  hold.resolve(next);
  await pending;
  expect(edit.status).toBe(200);
  expect(f.board.pullLink(issue.id, REPO, 1)).toMatchObject({
    relation: "contributes",
    headSha: next.headSha,
  });
  expect(managed(f, issue.id, 1)).toMatchObject({
    relation: "contributes",
    externalState: { headSha: next.headSha },
  });
});

it.each([
  { kind: "url", relation: "links" },
  { kind: "pull_request", relation: "links" },
] as const)("drops the managed association for $kind with $relation", async (link) => {
  const f = fixture();
  const { thread, call } = await openThread(f);
  const issue = f.makeIssue(thread.id);
  f.link(issue, 1, "closes");
  const { url } = managed(f, issue.id, 1);
  const edit = await saveLink(f, issue.id, { ...link, url });
  expect(edit.status).toBe(200);
  expect(f.board.pullLink(issue.id, REPO, 1)).toBeUndefined();
  vi.spyOn(f.host, "pullRequestStatus").mockResolvedValue(
    fakePullStatus(REPO, 1, { headSha: "b".repeat(40) }),
  );
  await ok(f, call, "pr_status", { repo: REPO, pr: 1 });
  expect(f.board.findIssueLink(issue.id, url)).toMatchObject(link);
  expect(f.board.pullLink(issue.id, REPO, 1)).toBeUndefined();
});

it("does not turn a board edit into a branch-verified closes association", async () => {
  const f = fixture();
  const { thread, call } = await openThread(f);
  const issue = f.makeIssue(thread.id);
  f.link(issue, 1, "contributes");
  const { url } = managed(f, issue.id, 1);
  const edit = await saveLink(f, issue.id, { kind: "pull_request", relation: "closes", url });
  expect(edit.status).toBe(200);
  const verified = fakePullStatus(REPO, 1, {
    headRef: issue.branch ?? "unpaired",
    headSha: "b".repeat(40),
  });
  vi.spyOn(f.host, "pullRequestStatus").mockResolvedValue(verified);
  await ok(f, call, "pr_status", { repo: REPO, pr: 1 });
  expect(f.board.findIssueLink(issue.id, url)?.relation).toBe("closes");
  expect(f.board.pullLink(issue.id, REPO, 1)).toMatchObject({
    relation: "contributes",
    headSha: "a".repeat(40),
  });

  await ok(f, call, "pr_link_issue", { issueId: issue.id, repo: REPO, pr: 1, relation: "closes" });
  expect(f.board.pullLink(issue.id, REPO, 1)).toMatchObject({
    relation: "closes",
    headSha: verified.headSha,
  });
});

it("shows the current host observation only, even after rechecking at the same timestamp", async () => {
  const f = fixture();
  const issue = f.makeIssue();
  f.link(issue, 1, "contributes");
  const open = fakePullStatus(REPO, 1, { headRef: issue.branch ?? "unpaired" });
  const identity = vi.spyOn(f.host, "pullRequestIdentity").mockResolvedValue(open);
  const read = async () => {
    const response = await f.view(issue.id);
    expect(response.status).toBe(200);
    return (await response.json()).links[0];
  };
  expect((await f.request(issue.id)).status).toBe(200);
  const link = managed(f, issue.id, 1);
  const initial = { repo: REPO, pr: 1, state: "open", headSha: open.headSha };
  const checkedAt = f.clock.iso();
  expect(await read()).toMatchObject({ checkedAt, externalState: { ...initial, checkedAt } });
  const patch = async (externalState: object | null) => {
    const response = await f.api.request(`/api/links/${link.id}`, {
      method: "PATCH",
      headers: { Authorization: `Bearer ${OWNER}`, "Content-Type": "application/json" },
      body: JSON.stringify({ externalState }),
    });
    expect(response.status).toBe(200);
    expect(managed(f, issue.id, 1).externalState?.checkedAt).toBe(checkedAt);
  };

  // A caller may re-save equal host fields (or change unrelated metadata).
  await patch({ ...initial, note: "Manual annotation" });
  expect(await read()).toMatchObject({ checkedAt });
  for (const change of [
    { state: "closed" },
    { headSha: "b".repeat(40) },
    { repo: "fixture/other" },
    { pr: 2 },
  ]) {
    const edited = { ...initial, ...change };
    await patch(edited);
    const view = await read();
    expect(view).not.toHaveProperty("checkedAt");
    expect(view.externalState).toEqual(edited);
  }
  await patch(null);
  const cleared = await read();
  expect(cleared.externalState).toEqual({});
  expect(cleared).not.toHaveProperty("checkedAt");

  identity.mockResolvedValue({ ...open, state: "closed", headSha: "b".repeat(40) });
  expect(await (await f.request(issue.id)).json()).toEqual({ checkedAt });
  expect(identity).toHaveBeenCalledTimes(2);
  expect(await read()).toMatchObject({
    checkedAt,
    externalState: { ...initial, state: "closed", headSha: "b".repeat(40), checkedAt },
  });

  // The old observation matches these values and shares the timestamp but is superseded.
  await patch(initial);
  expect(await read()).not.toHaveProperty("checkedAt");
});

it("accepts an adjacent legacy check missing observed values but not over a newer same-time check", async () => {
  const f = fixture();
  const issue = f.makeIssue();
  const checkedAt = f.clock.iso();
  f.link(issue, 1, "contributes");
  const link = managed(f, issue.id, 1);
  f.engine.database.sqlite
    .prepare(
      "UPDATE link SET external_state = json_set(external_state, '$.checkedAt', ?) WHERE id = ?",
    )
    .run(checkedAt, link.id);
  f.engine.log.transaction(() => {
    f.board.upsertLink(
      issue.id,
      { kind: link.kind, relation: link.relation, url: link.url },
      f.meta,
    );
    f.engine.log.append({
      ...f.meta,
      type: "issue.pull_linked",
      payload: { issueId: issue.id, repo: REPO, pr: 1, url: link.url, checkedAt },
    });
  });
  const historicalEdit = { ...link.externalState, state: "closed" };
  f.board.updateLinkState(link.id, historicalEdit, f.meta);
  expect(await (await f.view(issue.id)).json()).toMatchObject({
    links: [{ checkedAt, externalState: { state: "closed", checkedAt } }],
  });

  vi.spyOn(f.host, "pullRequestIdentity").mockResolvedValue(fakePullStatus(REPO, 1, {}));
  expect(await (await f.request(issue.id)).json()).toEqual({ checkedAt });
  expect(await (await f.view(issue.id)).json()).toMatchObject({
    links: [{ checkedAt, externalState: { state: "open", checkedAt } }],
  });
  f.board.updateLinkState(link.id, historicalEdit, f.meta);
  const { links } = await (await f.view(issue.id)).json();
  expect(links[0]).not.toHaveProperty("checkedAt");
  expect(links[0].externalState).toEqual(historicalEdit);
});

it("does not use a recent stored checkedAt as process-local host-read evidence", async () => {
  const f = fixture();
  const issue = f.makeIssue();
  f.link(issue, 1, "closes", "open", f.clock.iso());
  expect(managed(f, issue.id, 1).externalState?.checkedAt).toBe(f.clock.iso());
  const probe = vi.spyOn(f.host, "pullRequestIdentity").mockResolvedValue(f.merged(issue, 1));
  expect((await f.request(issue.id)).status).toBe(200);
  expect(probe).toHaveBeenCalledExactlyOnceWith(REPO, 1);
  expect(managed(f, issue.id, 1).externalState?.state).toBe("merged");
});

it("does not revive deleted management on a manual link, but supports agent re-linking", async () => {
  const f = fixture();
  const { thread, call } = await openThread(f);
  const issue = f.makeIssue(thread.id);
  f.link(issue, 1, "closes");
  const { id, url, kind, relation } = managed(f, issue.id, 1);
  const response = await f.api.request(`/api/links/${id}`, {
    method: "DELETE",
    headers: { Authorization: `Bearer ${OWNER}` },
  });
  expect(response.status).toBe(204);
  expect(f.board.pullLink(issue.id, REPO, 1)).toBeUndefined();
  expect((await saveLink(f, issue.id, { url, kind, relation })).status).toBe(201);
  expect(managed(f, issue.id, 1).id).not.toBe(id);
  const probe = vi
    .spyOn(f.host, "pullRequestStatus")
    .mockResolvedValue(fakePullStatus(REPO, 1, { headRef: issue.branch ?? "unpaired" }));
  const refresh = vi
    .spyOn(f.host, "pullRequestIdentity")
    .mockResolvedValue(fakePullStatus(REPO, 1, { headRef: issue.branch ?? "unpaired" }));
  expect(await (await f.request(issue.id)).json()).toEqual({ checkedAt: null });
  expect(probe).not.toHaveBeenCalled();
  const { links } = (await (await f.view(issue.id)).json()) as { links: Record<string, unknown>[] };
  expect(links[0]).not.toHaveProperty("refreshable");
  await ok(f, call, "pr_link_issue", { repo: REPO, pr: 1, issueId: issue.id, relation: "closes" });
  expect(await (await f.view(issue.id)).json()).toMatchObject({ links: [{ refreshable: true }] });
  expect((await f.request(issue.id)).status).toBe(200);
  expect(probe).toHaveBeenCalledTimes(1);
  expect(refresh).toHaveBeenCalledTimes(1);
});

it("applies a paired closes merge before a lower-numbered PR reopening", async () => {
  const f = fixture();
  const issue = f.makeIssue();
  f.link(issue, 1, "closes", "closed");
  f.link(issue, 2, "closes");
  const probe = vi
    .spyOn(f.host, "pullRequestIdentity")
    .mockResolvedValueOnce(fakePullStatus(REPO, 1, { headRef: issue.branch ?? "unpaired" }))
    .mockResolvedValueOnce(f.merged(issue, 2));
  expect((await f.request(issue.id)).status).toBe(200);
  expect(probe.mock.calls).toEqual([
    [REPO, 1],
    [REPO, 2],
  ]);
  expect(f.board.getStatus(f.projectId, f.board.getIssue(issue.id)?.statusId ?? "")?.type).toBe(
    "completed",
  );
});

it("limits link-list management lookup to eligible rows on the returned page", async () => {
  const f = fixture();
  const issue = f.makeIssue();
  f.link(issue, 1, "closes");
  f.link(issue, 2, "contributes");
  const query = vi.spyOn(f.board, "listIssuePulls");
  const scan = vi.spyOn(f.board, "listLinks");
  const response = await f.view(issue.id, "?limit=1");
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({
    links: [{ url: managed(f, issue.id, 1).url, refreshable: true }],
    nextCursor: expect.any(String),
  });
  expect(query).toHaveBeenCalledExactlyOnceWith(issue.id, REPO, [managed(f, issue.id, 1).url]);
  expect(scan).not.toHaveBeenCalled();
});

it("moves reopened PRs to Review through both the agent tool and human refresh", async () => {
  const f = fixture();
  const { thread, call } = await openThread(f);
  const agent = f.makeIssue(thread.id);
  const human = f.makeIssue(thread.id);
  f.link(agent, 1, "closes", "closed");
  f.link(human, 2, "closes", "closed");
  vi.spyOn(f.host, "pullRequestStatus").mockResolvedValueOnce(
    fakePullStatus(REPO, 1, { headRef: agent.branch ?? "unpaired" }),
  );
  vi.spyOn(f.host, "pullRequestIdentity").mockResolvedValueOnce(
    fakePullStatus(REPO, 2, { headRef: human.branch ?? "unpaired" }),
  );
  await ok(f, call, "pr_status", { repo: REPO, pr: 1 });
  expect((await f.request(human.id)).status).toBe(200);
  for (const issue of [agent, human])
    expect(f.board.getStatus(f.projectId, f.board.getIssue(issue.id)?.statusId ?? "")?.type).toBe(
      "review",
    );
});

it.each([false, true])(
  "advances sibling closes revisions through separate refreshes (human edit: %s)",
  async (humanEdit) => {
    const f = fixture();
    const issue = f.makeIssue();
    f.link(issue, 1, "closes", "closed");
    f.link(issue, 2, "closes", "open");
    const open = (pr: number) => fakePullStatus(REPO, pr, { headRef: issue.branch ?? "unpaired" });
    const host = vi.spyOn(f.host, "pullRequestIdentity");
    host.mockImplementation(async (_repo, pr) => open(pr));
    expect((await f.request(issue.id)).status).toBe(200);
    const review = f.board.getIssue(issue.id);
    expect(f.board.getStatus(f.projectId, review?.statusId ?? "")?.type).toBe("review");
    if (humanEdit) f.board.updateIssue(issue.id, { statusId: issue.statusId }, f.meta);
    f.clock.advance(60_000);
    host.mockImplementation(async (_repo, pr) => (pr === 2 ? f.merged(issue, pr) : open(pr)));
    expect((await f.request(issue.id)).status).toBe(200);
    const final = f.board.getIssue(issue.id);
    if (humanEdit) expect(final?.statusId).toBe(issue.statusId);
    else expect(f.board.getStatus(f.projectId, final?.statusId ?? "")?.type).toBe("completed");
  },
);

it("fences an older agent observation, preserves its public response, and invalidates cached state and head", async () => {
  const f = fixture();
  const { thread, call } = await openThread(f);
  const issue = f.makeIssue(thread.id);
  f.link(issue, 1, "closes");
  const older = deferred<ReturnType<typeof f.merged>>();
  const agent = vi.spyOn(f.host, "pullRequestStatus").mockImplementationOnce(() => older.promise);
  const lean = vi.spyOn(f.host, "pullRequestIdentity").mockResolvedValue(f.merged(issue, 1));
  const args = { repo: REPO, pr: 1 };
  const ongoing = ok(f, call, "pr_status", args);
  await vi.waitFor(() => expect(agent).toHaveBeenCalledOnce());
  expect((await f.request(issue.id)).status).toBe(200);
  older.resolve(fakePullStatus(REPO, 1, { state: "closed", headSha: "b".repeat(40) }));
  expect(await ongoing).toMatchObject({ state: "closed", botFindings: [], checks: [] });
  expect(managed(f, issue.id, 1).externalState?.state).toBe("merged");
  expect((await f.request(issue.id)).status).toBe(200);
  expect(lean).toHaveBeenCalledTimes(1);

  agent.mockResolvedValue({ ...f.merged(issue, 1), headSha: "c".repeat(40) });
  await ok(f, call, "pr_status", args);
  expect(managed(f, issue.id, 1).externalState?.headSha).toBe("c".repeat(40));
  expect((await f.request(issue.id)).status).toBe(200);
  expect(lean).toHaveBeenCalledTimes(2);

  agent.mockResolvedValue({ ...f.merged(issue, 1), state: "closed" });
  await ok(f, call, "pr_status", args);
  expect((await f.request(issue.id)).status).toBe(200);
  expect(lean).toHaveBeenCalledTimes(3);

  // Returning to the original tuple does not make the previous check current again.
  agent.mockResolvedValue({ ...f.merged(issue, 1), state: "closed" });
  await ok(f, call, "pr_status", args);
  agent.mockResolvedValue(f.merged(issue, 1));
  await ok(f, call, "pr_status", args);
  expect((await f.request(issue.id)).status).toBe(200);
  expect(lean).toHaveBeenCalledTimes(4);
});

it.each([false, true])(
  "does not resurrect a link deleted during pr_link_issue (existing management: %s)",
  async (managedBefore) => {
    const f = fixture();
    const { thread, call } = await openThread(f);
    const issue = f.makeIssue(thread.id);
    if (managedBefore) f.link(issue, 1, "closes");
    else
      await saveLink(f, issue.id, {
        kind: "pull_request",
        relation: "closes",
        url: f.merged(issue, 1).url,
      });
    const delayed = deferred<ReturnType<typeof f.merged>>();
    const host = vi
      .spyOn(f.host, "pullRequestStatus")
      .mockImplementationOnce(() => delayed.promise);
    const args = { repo: REPO, pr: 1, issueId: issue.id, relation: "closes" };
    const pending = fails(f, call, "pr_link_issue", args);
    await vi.waitFor(() => expect(host).toHaveBeenCalledOnce());
    const deleted = await f.api.request(`/api/links/${managed(f, issue.id, 1).id}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${OWNER}` },
    });
    expect(deleted.status).toBe(204);
    delayed.resolve(f.merged(issue, 1));
    expect(await pending).toMatchObject({ code: "conflict" });
    expect(f.board.listLinks(issue.id)).toEqual([]);
    expect(f.board.pullLink(issue.id, REPO, 1)).toBeUndefined();

    host.mockResolvedValue(f.merged(issue, 1));
    await ok(f, call, "pr_link_issue", args);
    expect(managed(f, issue.id, 1).externalState?.state).toBe("merged");
  },
);

it.each(["relation", "kind restored", "metadata only"] as const)(
  "fences pr_link_issue only after a board qualification edit: %s",
  async (edit) => {
    const f = fixture();
    const { thread, call } = await openThread(f);
    const issue = f.makeIssue(thread.id);
    f.link(issue, 1, "closes");
    const status = fakePullStatus(REPO, 1, { headRef: issue.branch ?? "unpaired" });
    const hold = deferred<typeof status>();
    const host = vi.spyOn(f.host, "pullRequestStatus").mockImplementationOnce(() => hold.promise);
    const args = { repo: REPO, pr: 1, issueId: issue.id, relation: "closes" };
    const pending =
      edit === "metadata only"
        ? ok(f, call, "pr_link_issue", args)
        : fails(f, call, "pr_link_issue", args);
    try {
      await vi.waitFor(() => expect(host).toHaveBeenCalledOnce());
      const url = managed(f, issue.id, 1).url;
      if (edit === "metadata only") {
        const unchanged = await saveLink(f, issue.id, {
          kind: "pull_request",
          relation: "closes",
          url,
          externalState: { state: "open" },
        });
        expect(unchanged.status).toBe(200);
      } else if (edit === "relation") {
        const changed = await saveLink(f, issue.id, {
          kind: "pull_request",
          relation: "contributes",
          url,
        });
        expect(changed.status).toBe(200);
      } else {
        const changed = await saveLink(f, issue.id, { kind: "url", relation: "closes", url });
        expect(changed.status).toBe(200);
        const restored = await saveLink(f, issue.id, {
          kind: "pull_request",
          relation: "closes",
          url,
        });
        expect(restored.status).toBe(200);
      }
    } finally {
      hold.resolve(status);
    }
    if (edit === "metadata only") {
      expect(await pending).toMatchObject({ relation: "closes" });
      return;
    }
    expect(await pending).toMatchObject({ code: "conflict" });
    expect(f.board.pullLink(issue.id, REPO, 1)?.relation).toBe(
      edit === "relation" ? "contributes" : undefined,
    );
    host.mockResolvedValue(status);
    await ok(f, call, "pr_link_issue", args);
    expect(f.board.pullLink(issue.id, REPO, 1)?.relation).toBe("closes");
  },
);

it("reads one identity per pull and limits failed retries and active issues while allowing joins", async () => {
  const f = fixture();
  const issues = Array.from({ length: 5 }, (_, i) => {
    const issue = f.makeIssue();
    f.link(issue, i + 1, "contributes");
    return issue;
  });
  const waiters = issues.map(() => deferred<ReturnType<typeof f.merged>>());
  const full = vi.spyOn(f.host, "pullRequestStatus");
  const lean = vi.spyOn(f.host, "pullRequestIdentity").mockImplementation(async (_repo, pr) => {
    const pending = waiters[pr - 1];
    if (pending === undefined) throw new Error("Unexpected PR.");
    return pending.promise;
  });
  const running = issues.slice(0, 4).map(({ id }) => f.request(id));
  const first = issues[0];
  const excess = issues[4];
  if (first === undefined || excess === undefined) throw new Error("Missing fixture.");
  await vi.waitFor(() => expect(lean).toHaveBeenCalledTimes(4));
  expect((await f.request(excess.id)).status).toBe(429);
  const joined = f.request(first.id);
  for (const [i, issue] of issues.entries()) {
    waiters[i]?.resolve(f.merged(issue, i + 1));
  }
  expect((await Promise.all([...running, joined])).map((r) => r.status)).toEqual([
    200, 200, 200, 200, 200,
  ]);
  expect(lean.mock.calls.map(([, pr]) => pr).sort()).toEqual([1, 2, 3, 4]);

  lean.mockRejectedValueOnce(new Error("synthetic failure"));
  expect((await f.request(excess.id)).status).toBe(502);
  f.clock.advance(2_999);
  expect((await f.request(excess.id)).status).toBe(429);
  expect(lean).toHaveBeenCalledTimes(5);
  f.clock.advance(1);
  expect((await f.request(excess.id)).status).toBe(200);
  expect(lean).toHaveBeenCalledTimes(6);
  expect(full).not.toHaveBeenCalled();
});

it("excludes a forged legacy check from the issue link view and accepts real legacy and current evidence", async () => {
  const f = fixture();
  const issue = f.makeIssue();
  const checkedAt = f.clock.iso();
  f.link(issue, 1, "contributes");
  const link = managed(f, issue.id, 1);
  const db = f.engine.database.sqlite;
  db.prepare(
    "UPDATE link SET external_state = json_set(external_state, '$.checkedAt', ?) WHERE id = ?",
  ).run(checkedAt, link.id);
  expect(managed(f, issue.id, 1).externalState?.checkedAt).toBe(checkedAt);
  const initial = (await (await f.view(issue.id)).json()) as { links: { externalState: object }[] };
  expect(initial.links[0]?.externalState).not.toHaveProperty("checkedAt");
  expect(initial.links[0]).not.toHaveProperty("checkedAt");

  vi.spyOn(f.host, "pullRequestIdentity").mockResolvedValue(f.merged(issue, 1));
  expect((await f.request(issue.id)).status).toBe(200);
  expect(await (await f.view(issue.id)).json()).toMatchObject({
    links: [{ refreshable: true, externalState: { checkedAt } }],
  });

  // Recreate the older server's adjacent pair without editing the append-only log.
  f.link(issue, 2, "contributes");
  const historical = managed(f, issue.id, 2);
  db.prepare(
    "UPDATE link SET external_state = json_set(external_state, '$.checkedAt', ?) WHERE id = ?",
  ).run(checkedAt, historical.id);
  f.engine.log.transaction(() => {
    f.board.upsertLink(
      issue.id,
      { kind: historical.kind, relation: historical.relation, url: historical.url },
      f.meta,
    );
    f.engine.log.append({
      ...f.meta,
      threadId: null,
      type: "issue.pull_linked",
      payload: { ...f.board.pullLink(issue.id, REPO, 2), checkedAt },
    });
  });
  expect(await (await f.view(issue.id)).json()).toMatchObject({
    links: [
      { refreshable: true, checkedAt },
      { refreshable: true, checkedAt, externalState: { checkedAt } },
    ],
  });
});

it.each([false, true])(
  "orders refresh fencing by the individual identity read (agent starts after PR 2: %s)",
  async (agentAfterSecondRead) => {
    const f = fixture();
    const { thread, call } = await openThread(f);
    const issue = f.makeIssue(thread.id);
    f.link(issue, 1, "contributes");
    f.link(issue, 2, "closes");
    const first = deferred<ReturnType<typeof f.merged>>();
    const second = deferred<ReturnType<typeof f.merged>>();
    const agentResult = deferred<ReturnType<typeof f.merged>>();
    const identity = vi
      .spyOn(f.host, "pullRequestIdentity")
      .mockImplementationOnce(() => first.promise)
      .mockImplementationOnce(() => second.promise);
    const full = vi
      .spyOn(f.host, "pullRequestStatus")
      .mockImplementation(() => agentResult.promise);
    const linkArgs = { repo: REPO, pr: 2, issueId: issue.id, relation: "closes" };

    const refreshing = f.request(issue.id);
    await vi.waitFor(() => expect(identity).toHaveBeenCalledExactlyOnceWith(REPO, 1));
    const advanceToSecond = async () => {
      first.resolve({ ...f.merged(issue, 1), state: "closed" });
      await vi.waitFor(() => expect(identity).toHaveBeenNthCalledWith(2, REPO, 2));
    };
    if (agentAfterSecondRead) await advanceToSecond();
    const agent = agentAfterSecondRead
      ? ok(f, call, "pr_link_issue", linkArgs)
      : fails(f, call, "pr_link_issue", linkArgs);
    await vi.waitFor(() => expect(full).toHaveBeenCalledExactlyOnceWith(REPO, 2));
    if (!agentAfterSecondRead) await advanceToSecond();

    second.resolve({ ...f.merged(issue, 2), state: "closed" });
    expect((await refreshing).status).toBe(200);
    expect(managed(f, issue.id, 2).externalState?.state).toBe("closed");
    agentResult.resolve({ ...f.merged(issue, 2), state: "open" });
    if (agentAfterSecondRead) {
      expect(await agent).toMatchObject({ state: "open" });
      expect(managed(f, issue.id, 2).externalState?.state).toBe("open");
    } else {
      expect(await agent).toMatchObject({ code: "conflict" });
      expect(managed(f, issue.id, 2).externalState?.state).toBe("closed");
    }
  },
);

it("accepts a PR 2 status write while only PR 1 is being read and then verifies PR 2", async () => {
  const f = fixture();
  const { thread, call } = await openThread(f);
  const issue = f.makeIssue(thread.id);
  f.link(issue, 1, "contributes");
  f.link(issue, 2, "closes", "closed");
  const first = deferred<ReturnType<typeof f.merged>>();
  const identity = vi
    .spyOn(f.host, "pullRequestIdentity")
    .mockImplementationOnce(() => first.promise)
    .mockResolvedValueOnce(f.merged(issue, 2));
  vi.spyOn(f.host, "pullRequestStatus").mockResolvedValue({
    ...f.merged(issue, 2),
    state: "open",
    headSha: "b".repeat(40),
  });

  const refreshing = f.request(issue.id);
  await vi.waitFor(() => expect(identity).toHaveBeenCalledExactlyOnceWith(REPO, 1));
  await ok(f, call, "pr_status", { repo: REPO, pr: 2 });
  expect(managed(f, issue.id, 2).externalState?.state).toBe("open");
  first.resolve({ ...f.merged(issue, 1), state: "closed" });
  expect((await refreshing).status).toBe(200);
  expect(identity).toHaveBeenNthCalledWith(2, REPO, 2);
  expect(managed(f, issue.id, 2).externalState?.state).toBe("merged");
  expect(f.board.getStatus(f.projectId, f.board.getIssue(issue.id)?.statusId ?? "")?.type).toBe(
    "completed",
  );
});

it("does not supersede a waiting refresh when a newer pr_status does not write", async () => {
  const f = fixture();
  const { thread, call } = await openThread(f);
  const issue = f.makeIssue(thread.id);
  f.link(issue, 1, "closes");
  const held = deferred<ReturnType<typeof f.merged>>();
  const identity = vi
    .spyOn(f.host, "pullRequestIdentity")
    .mockImplementationOnce(() => held.promise);
  vi.spyOn(f.host, "pullRequestStatus").mockResolvedValue({
    ...f.merged(issue, 1),
    headSha: "a".repeat(40),
    state: "open",
  });
  const refresh = f.request(issue.id);
  await vi.waitFor(() => expect(identity).toHaveBeenCalledExactlyOnceWith(REPO, 1));
  const before = managed(f, issue.id, 1);
  await ok(f, call, "pr_status", { repo: REPO, pr: 1 });
  expect(managed(f, issue.id, 1)).toEqual(before);
  held.resolve(f.merged(issue, 1));
  expect((await refresh).status).toBe(200);
  expect(managed(f, issue.id, 1).externalState?.state).toBe("merged");
  expect((await f.request(issue.id)).status).toBe(200);
  expect(identity).toHaveBeenCalledTimes(1);
});

it("rechecks after a managed link PATCH and restore but not after an unrelated link edit", async () => {
  const f = fixture();
  const issue = f.makeIssue();
  f.link(issue, 1, "contributes");
  const unrelated = f.board.upsertLink(
    issue.id,
    { kind: "url", relation: "links", url: "https://example.test/reference" },
    f.meta,
  );
  const identity = vi.spyOn(f.host, "pullRequestIdentity").mockResolvedValue({
    ...f.merged(issue, 1),
    headSha: "a".repeat(40),
    state: "open",
  });
  const patch = (linkId: string, externalState: object) =>
    f.api.request(`/api/links/${linkId}`, {
      method: "PATCH",
      headers: { Authorization: `Bearer ${OWNER}`, "Content-Type": "application/json" },
      body: JSON.stringify({ externalState }),
    });
  expect((await f.request(issue.id)).status).toBe(200);
  const link = managed(f, issue.id, 1);
  expect((await patch(unrelated.id, { state: "closed" })).status).toBe(200);
  expect((await f.request(issue.id)).status).toBe(200);
  expect(identity).toHaveBeenCalledTimes(1);

  expect(
    (await patch(link.id, { ...link.externalState, state: "closed", headSha: "b".repeat(40) }))
      .status,
  ).toBe(200);
  expect((await patch(link.id, { ...link.externalState })).status).toBe(200);
  expect(managed(f, issue.id, 1).externalState).toEqual(link.externalState);
  expect((await f.request(issue.id)).status).toBe(200);
  expect(identity).toHaveBeenCalledTimes(2);
  expect((await f.request(issue.id)).status).toBe(200);
  expect(identity).toHaveBeenCalledTimes(2);
});

it("limits link check evidence to the indexed project and PR event type", async () => {
  const f = fixture();
  const issue = f.makeIssue();
  const checkedAt = f.clock.iso();
  f.link(issue, 1, "closes", "open", checkedAt);
  f.engine.log.transaction(() => {
    for (let i = 0; i < 3_000; i += 1)
      f.engine.log.append({ ...f.meta, type: "issue.updated", payload: { counter: i } });
  });
  const db = f.engine.database.sqlite;
  const prepare = vi.spyOn(db, "prepare");
  expect(await (await f.view(issue.id)).json()).toMatchObject({
    links: [{ checkedAt, externalState: { checkedAt } }],
  });
  const queries = prepare.mock.calls.filter(([query]) => query.includes("event AS checked"));
  expect(queries).toHaveLength(1);
  const query = queries[0]?.[0];
  if (!query) throw new Error("Missing check-evidence query.");
  const plan = db
    .prepare(`EXPLAIN QUERY PLAN ${query}`)
    .all(...Array.from({ length: query.split("?").length - 1 }, () => issue.id));
  expect(plan).toContainEqual(
    expect.objectContaining({
      detail: expect.stringMatching(
        /SEARCH checked (?:EXISTS )?USING INDEX .*\(project_id=\? AND type=\?\)/,
      ),
    }),
  );
});

it.each(["check-only", "state", "head"] as const)(
  "commits an older relation edit only when refresh is %s evidence",
  async (mode) => {
    const f = fixture();
    const { thread, call } = await openThread(f);
    const issue = f.makeIssue(thread.id);
    f.link(issue, 1, "closes");
    const hold = deferred<ReturnType<typeof f.merged>>();
    const full = vi.spyOn(f.host, "pullRequestStatus").mockImplementationOnce(() => hold.promise);
    const newer = fakePullStatus(REPO, 1, {
      headRef: issue.branch ?? "unpaired",
      state: mode === "state" ? "closed" : "open",
      headSha: (mode === "head" ? "b" : "a").repeat(40),
    });
    vi.spyOn(f.host, "pullRequestIdentity").mockResolvedValue(newer);
    const args = { repo: REPO, pr: 1, issueId: issue.id, relation: "contributes" };
    const edit =
      mode === "check-only"
        ? ok(f, call, "pr_link_issue", args)
        : fails(f, call, "pr_link_issue", args);
    await vi.waitFor(() => expect(full).toHaveBeenCalledOnce());
    expect((await f.request(issue.id)).status).toBe(200);
    hold.resolve(fakePullStatus(REPO, 1, { state: "open", headSha: "a".repeat(40) }));
    if (mode === "check-only")
      expect(await edit).toMatchObject({
        relation: "contributes",
        state: "open",
        headSha: "a".repeat(40),
      });
    else expect(await edit).toMatchObject({ code: "conflict" });
    expect(managed(f, issue.id, 1)).toMatchObject({
      relation: mode === "check-only" ? "contributes" : "closes",
      externalState: { checkedAt: f.clock.iso(), state: newer.state, headSha: newer.headSha },
    });
  },
);

it.each(["contributes", "closes"] as const)(
  "advances a paired sibling status basis only when %s caused the Review transition",
  async (relation) => {
    const f = fixture();
    const issue = f.makeIssue();
    f.link(issue, 1, relation, "closed");
    f.link(issue, 2, "closes");
    const before = f.board.issueStatusRevision(issue);
    vi.spyOn(f.host, "pullRequestIdentity").mockImplementation(async (_repo, pr) =>
      fakePullStatus(REPO, pr, { headRef: issue.branch ?? "unpaired" }),
    );
    expect((await f.request(issue.id)).status).toBe(200);
    const reviewed = f.board.getIssue(issue.id);
    if (!reviewed) throw new Error("Missing fixture issue.");
    expect(f.board.getStatus(f.projectId, reviewed.statusId)?.type).toBe("review");
    const after = f.board.issueStatusRevision(reviewed);
    expect(after).not.toBe(before);
    expect(f.board.pullLink(issue.id, REPO, 2)?.statusBasis).toBe(
      relation === "closes" ? after : before,
    );
  },
);

it("rejects an older relation edit after a check-only refresh and a newer relation edit", async () => {
  const f = fixture();
  const { thread, call } = await openThread(f);
  const issue = f.makeIssue(thread.id);
  f.link(issue, 1, "closes");
  const older = deferred<ReturnType<typeof f.merged>>();
  const same = fakePullStatus(REPO, 1, {
    headRef: issue.branch ?? "unpaired",
    state: "open",
    headSha: "a".repeat(40),
  });
  const full = vi
    .spyOn(f.host, "pullRequestStatus")
    .mockImplementationOnce(() => older.promise)
    .mockResolvedValueOnce(same);
  vi.spyOn(f.host, "pullRequestIdentity").mockResolvedValue(same);
  const args = { repo: REPO, pr: 1, issueId: issue.id };
  // Use independent queues over the same engine state to exercise the
  // overlapping storage fences rather than deadlocking the normal agent queue.
  const concurrent = new ToolRunner(
    f.engine.log,
    f.board,
    createHandlers({
      log: f.engine.log,
      board: f.board,
      messages: f.engine.messages,
      assignments: f.engine.assignments,
      ids: f.engine.ids,
      systemActorId: f.engine.system.id,
      modelAvailable: (name) => f.engine.connector.isAvailable(name),
      workers: f.workers,
      repo: f.host,
    }),
  );
  const pending = fails(f, call, "pr_link_issue", { ...args, relation: "closes" });
  try {
    await vi.waitFor(() => expect(full).toHaveBeenCalledOnce());
    expect((await f.request(issue.id)).status).toBe(200);
    expect(
      await concurrent.run(
        call,
        "pr_link_issue",
        { ...args, relation: "contributes" },
        "newer_link",
      ),
    ).toMatchObject({ ok: true });
  } finally {
    older.resolve(same);
  }
  expect(await pending).toMatchObject({ code: "conflict" });
  expect(managed(f, issue.id, 1)).toMatchObject({
    relation: "contributes",
    externalState: { checkedAt: f.clock.iso(), state: "open", headSha: "a".repeat(40) },
  });
});

it.each(["state", "head"] as const)(
  "returns a retryable conflict when a state-changing link edit disagrees with refreshed %s",
  async (difference) => {
    const f = fixture();
    const { thread, call } = await openThread(f);
    const issue = f.makeIssue(thread.id);
    f.link(issue, 1, "contributes");
    const older = deferred<ReturnType<typeof f.merged>>();
    const same = fakePullStatus(REPO, 1, {
      headRef: issue.branch ?? "unpaired",
      state: "open",
      headSha: "a".repeat(40),
    });
    const full = vi.spyOn(f.host, "pullRequestStatus").mockImplementationOnce(() => older.promise);
    vi.spyOn(f.host, "pullRequestIdentity").mockResolvedValue(same);
    const pending = fails(f, call, "pr_link_issue", {
      repo: REPO,
      pr: 1,
      issueId: issue.id,
      relation: "closes",
    });
    await vi.waitFor(() => expect(full).toHaveBeenCalledOnce());
    expect((await f.request(issue.id)).status).toBe(200);
    older.resolve(
      difference === "state" ? { ...same, state: "merged" } : { ...same, headSha: "b".repeat(40) },
    );
    expect(await pending).toMatchObject({ code: "conflict", retryable: true });
    expect(managed(f, issue.id, 1)).toMatchObject({
      relation: "contributes",
      externalState: { checkedAt: f.clock.iso(), state: "open", headSha: "a".repeat(40) },
    });
  },
);

it("records and exposes only the paired PR completion refusal after a contributor moved the issue", async () => {
  const f = fixture();
  const issue = f.makeIssue();
  f.link(issue, 1, "contributes", "closed");
  f.link(issue, 2, "closes");
  const host = vi
    .spyOn(f.host, "pullRequestIdentity")
    .mockImplementation(async (_repo, pr) =>
      fakePullStatus(REPO, pr, { headRef: issue.branch ?? "unpaired" }),
    );
  expect((await f.request(issue.id)).status).toBe(200);
  const reviewStatus = f.board.getIssue(issue.id)?.statusId;
  expect(f.board.getStatus(f.projectId, reviewStatus ?? "")?.type).toBe("review");
  f.clock.advance(60_000);
  host.mockImplementation(async (_repo, pr) => f.merged(issue, pr));
  expect((await f.request(issue.id)).status).toBe(200);
  expect(f.board.getIssue(issue.id)?.statusId).toBe(reviewStatus);
  const contributor = managed(f, issue.id, 1);
  const closer = managed(f, issue.id, 2);
  const { links } = (await (await f.view(issue.id)).json()) as {
    links: { id: string; completionBlocked?: string }[];
  };
  expect(links.find(({ id }) => id === contributor.id)).not.toHaveProperty("completionBlocked");
  expect(links.find(({ id }) => id === closer.id)?.completionBlocked).toBe("issue_status_changed");
  f.clock.advance(60_000);
  expect((await f.request(issue.id)).status).toBe(200);
  const review = f.board.getIssue(issue.id);
  if (!review) throw new Error("Missing issue.");
  const receipts = f.engine.log.list({
    projectId: f.projectId,
    types: ["link.completion_blocked"],
  });
  expect(receipts.map(({ line }) => line.payload)).toEqual([
    {
      issueId: issue.id,
      linkId: closer.id,
      statusRevision: f.board.issueStatusRevision(review),
      reason: "issue_status_changed",
    },
  ]);
});

it.each(["completed", "canceled"] as const)(
  "hides the completion block after a human moves the issue to %s, without deleting its receipt",
  async (type) => {
    const f = fixture();
    const issue = f.makeIssue();
    f.link(issue, 1, "closes");
    const review = f.board.statusOfType(f.projectId, "review", issue.teamId ?? undefined);
    const terminal = f.board.statusOfType(f.projectId, type, issue.teamId ?? undefined);
    if (!review || !terminal) throw new Error("Missing fixture statuses.");
    f.board.updateIssue(issue.id, { statusId: review.id }, f.meta);
    vi.spyOn(f.host, "pullRequestIdentity").mockResolvedValue(f.merged(issue, 1));
    expect((await f.request(issue.id)).status).toBe(200);
    const getLinks = async () =>
      ((await (await f.view(issue.id)).json()) as { links: Record<string, unknown>[] }).links;
    expect((await getLinks())[0]).toHaveProperty("completionBlocked", "issue_status_changed");
    const getReceipts = () =>
      f.engine.log.list({ projectId: f.projectId, types: ["link.completion_blocked"] });
    const before = getReceipts();
    expect(before).toHaveLength(1);
    // The normal cancellation flow requires unlinking the pull request first.
    if (type === "canceled") f.board.removeLink(managed(f, issue.id, 1).id, f.meta);
    const terminalIssue = f.board.updateIssue(issue.id, { statusId: terminal.id }, f.meta);
    expect(getReceipts()).toEqual(before);
    if (type === "canceled") {
      expect(await getLinks()).toEqual([]);
      // Model a retained link and a matching terminal-revision audit without
      // relaxing the cancellation guard or invoking an actual host.
      f.link(terminalIssue, 1, "closes", "merged");
      f.board.recordPullCompletionBlocked(
        terminalIssue,
        managed(f, issue.id, 1).url,
        f.board.issueStatusRevision(terminalIssue),
        f.meta,
      );
      expect(getReceipts()).toHaveLength(2);
    }
    expect((await getLinks())[0]).not.toHaveProperty("completionBlocked");
  },
);

it("hides a stale completion block even after returning to the same status, then shows a new refusal", async () => {
  const f = fixture();
  const issue = f.makeIssue();
  f.link(issue, 1, "closes");
  const review = f.board.statusOfType(f.projectId, "review", issue.teamId ?? undefined);
  if (!review) throw new Error("Missing review fixture status.");
  const firstReview = f.board.updateIssue(issue.id, { statusId: review.id }, f.meta);
  vi.spyOn(f.host, "pullRequestIdentity").mockResolvedValue(f.merged(issue, 1));
  expect((await f.request(issue.id)).status).toBe(200);
  const getLinks = async () =>
    ((await (await f.view(issue.id)).json()) as { links: Record<string, unknown>[] }).links;
  expect((await getLinks())[0]).toHaveProperty("completionBlocked", "issue_status_changed");
  const firstRevision = f.board.issueStatusRevision(firstReview);

  const active = f.board.updateIssue(issue.id, { statusId: issue.statusId }, f.meta);
  expect((await getLinks())[0]).not.toHaveProperty("completionBlocked");
  const rereview = f.board.updateIssue(issue.id, { statusId: review.id }, f.meta);
  expect((await getLinks())[0]).not.toHaveProperty("completionBlocked");

  f.link(rereview, 1, "closes");
  const next = f.board.updateIssue(issue.id, { statusId: active.statusId }, f.meta);
  const nextRevision = f.board.issueStatusRevision(next);
  f.clock.advance(60_000);
  expect((await f.request(issue.id)).status).toBe(200);
  expect((await getLinks())[0]).toHaveProperty("completionBlocked", "issue_status_changed");
  const receipts = f.engine.log.list({
    projectId: f.projectId,
    types: ["link.completion_blocked"],
  });
  expect(
    receipts.map(({ line }) => (line.payload as { statusRevision: string }).statusRevision),
  ).toEqual([firstRevision, nextRevision]);
});
