// @vitest-environment-options {"url":"http://localhost:8787/"}
import { expect, it, vi } from "vitest";
import { BoardClient } from "../src/api/board";
import { ApiClient, ApiError } from "../src/api/client";

it("uses the bearer header and exact paths and bodies", async () => {
  const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async (input) => {
    const body = String(input).includes("threads?") ? { threads: [] } : { messageId: "evt" };
    return Response.json(body);
  });
  const api = new ApiClient(
    { baseUrl: "http://localhost:8787/", token: "example", projectId: "p" },
    fetchImpl,
  );
  await expect(api.postChat("Hello")).resolves.toEqual({ messageId: "evt" });
  await expect(api.listThreads("review_ready")).resolves.toEqual([]);
  await api.postThreadMessage("thread id", "A follow-up");
  await api.answerDecision("card", 1);

  const requests = fetchImpl.mock.calls.map(([url, init]) => ({
    url,
    method: init?.method,
    token: new Headers(init?.headers).get("Authorization"),
    body: init?.body,
  }));
  expect(requests).toEqual([
    {
      url: "http://localhost:8787/api/projects/p/chat",
      method: "POST",
      token: "Bearer example",
      body: '{"text":"Hello"}',
    },
    {
      url: "http://localhost:8787/api/projects/p/threads?status=review_ready",
      method: "GET",
      token: "Bearer example",
      body: undefined,
    },
    {
      url: "http://localhost:8787/api/threads/thread%20id/messages",
      method: "POST",
      token: "Bearer example",
      body: '{"text":"A follow-up"}',
    },
    {
      url: "http://localhost:8787/api/decisions/card/answer",
      method: "POST",
      token: "Bearer example",
      body: '{"chosen":1}',
    },
  ]);
});

it("returns a typed API error from the server", async () => {
  const fetchImpl = vi
    .fn<typeof fetch>()
    .mockResolvedValue(
      Response.json(
        { error: { code: "conflict", message: "Already answered", retryable: true } },
        { status: 409 },
      ),
    );
  const api = new ApiClient({ baseUrl: "", token: "example", projectId: "p" }, fetchImpl);
  const result = api.answerDecision("card", 0);
  await expect(result).rejects.toBeInstanceOf(ApiError);
  await expect(result).rejects.toMatchObject({
    status: 409,
    code: "conflict",
    retryable: true,
    message: "Already answered",
  });
});

it("uses upstream for non-JSON failures and never reflects the token in an error message", async () => {
  const fetchImpl = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(new Response("Bad Gateway", { status: 502 }))
    .mockResolvedValueOnce(
      Response.json(
        { error: { code: "forbidden", message: "Rejected credential example", retryable: false } },
        { status: 403 },
      ),
    );
  const api = new ApiClient({ baseUrl: "", token: "example", projectId: "p" }, fetchImpl);
  await expect(api.listThreads()).rejects.toMatchObject({ status: 502, code: "upstream" });
  await expect(api.listThreads()).rejects.toMatchObject({
    message: "Rejected credential [redacted]",
  });
});

it("keeps mentions and their pagination when an older inbox server omits items", async () => {
  const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async () =>
    Response.json({
      mentions: [
        {
          id: "mention",
          issueId: "issue",
          commentId: "comment",
          createdAt: "2026-01-01T00:00:00Z",
        },
      ],
      nextCursor: "next-mention",
    }),
  );
  const api = new BoardClient(
    { baseUrl: "http://localhost:8787/", token: "example", projectId: "p" },
    fetchImpl,
  );
  await expect(api.listInbox("prior-mention")).resolves.toEqual({
    rows: [
      {
        id: "mention",
        kind: "mention",
        issue: { id: "issue", key: null, title: null },
        commentId: "comment",
        threadId: null,
        createdAt: "2026-01-01T00:00:00Z",
      },
    ],
    nextCursor: "next-mention",
  });
  expect(fetchImpl.mock.calls[0]?.[0]).toBe(
    "http://localhost:8787/api/projects/p/inbox?view=all&cursor=prior-mention",
  );
});
