import { afterEach, expect, it, vi } from "vitest";
import { createApi } from "../src/api/app.js";
import type { ChangeMeta } from "../src/board.js";
import { FakeRepo, fakePullStatus, setup } from "./helpers.js";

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
  const makeIssue = () => {
    const initial = board.createIssue({ projectId, title: "Refresh sample", threadId: null }, meta);
    return board.updateIssue(initial.id, { branch: `cow/${initial.number}` }, meta);
  };
  const request = (issueId: string, token = OWNER, ownerProject = projectId) =>
    api.request(`/api/projects/${ownerProject}/issues/${issueId}/links/refresh`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
    });
  const view = (issueId: string) =>
    api.request(`/api/issues/${issueId}/links`, {
      headers: { Authorization: `Bearer ${OWNER}` },
    });
  const link = (
    issue: ReturnType<typeof makeIssue>,
    pr: number,
    relation: "closes" | "contributes",
  ) => {
    const url = `https://example.test/${REPO}/pull/${pr}`;
    board.linkPull(
      {
        issueId: issue.id,
        repo: REPO,
        pr,
        relation,
        url,
        state: "open",
        headSha: "a".repeat(40),
      },
      meta,
    );
    board.setPullStatusBasis(issue.id, REPO, pr, board.issueStatusRevision(issue));
  };
  const merged = (issue: ReturnType<typeof makeIssue>, pr: number) =>
    fakePullStatus(REPO, pr, { state: "merged", headRef: issue.branch ?? "unpaired" });
  return { ...s, board, host, meta, foreign, makeIssue, request, view, link, merged };
}

it("uses the shared paired-PR transition and stores a human-attributed check time with the link evidence", async () => {
  const f = fixture();
  const closes = f.makeIssue();
  const contributes = f.makeIssue();
  const foreignHead = f.makeIssue();
  f.link(closes, 1, "closes");
  f.link(contributes, 2, "contributes");
  f.link(foreignHead, 3, "closes");
  vi.spyOn(f.host, "pullRequestStatus")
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
    .spyOn(f.host, "pullRequestStatus")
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
  vi.spyOn(f.host, "pullRequestStatus")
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
  const probe = vi.spyOn(f.host, "pullRequestStatus");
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
  const probe = vi.spyOn(f.host, "pullRequestStatus").mockImplementation(() => hold.promise);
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
