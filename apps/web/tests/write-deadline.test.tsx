import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { BoardClient, type BoardIssue } from "../src/api/board";
import { ApiClient } from "../src/api/client";
import type { DecisionView } from "../src/api/types";
import { IssueDetail } from "../src/components/IssueDetail";
import { WorkspaceDecisionCard } from "../src/components/MergeDecisionCard";

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const connection = { baseUrl: "", token: "fixture", projectId: "project-1" };
const decision: DecisionView = {
  id: "decision-1",
  status: "open",
  request: {
    question: "Choose a path",
    recommended: 0,
    options: [
      { label: "Alpha", consequence: "First path" },
      { label: "Beta", consequence: "Second path" },
    ],
  },
  requestMessageId: "request-1",
  chosen: null,
  answeredAt: null,
  executedAt: null,
  execution: null,
};
const message = "저장을 확인하지 못했어요. 다시 읽은 뒤 확인해 주세요.";
const advance = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

function deferred<T>() {
  let resolve: (value: T) => void = () => {};
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function decisionFixture(first: () => Promise<Response>) {
  const fetchImpl = vi
    .fn<typeof fetch>()
    .mockImplementationOnce(first)
    .mockImplementation(async () => Response.json({ messageId: "receipt" }));
  const api = new ApiClient(connection, fetchImpl);
  const accepted = vi.fn();
  const card = () => (
    <WorkspaceDecisionCard
      api={api}
      decision={decision}
      stale={false}
      onAccepted={accepted}
      threadId="thread-1"
      revision={0}
    />
  );
  return { fetchImpl, card, accepted };
}

it.each(["fetch", "body"] as const)(
  "aborts a stuck decision %s and retries the same choice and key",
  async (phase) => {
    const hold = deferred<Response>();
    const body = deferred<object>();
    const f = decisionFixture(() => {
      if (phase === "fetch") return hold.promise;
      const response = new Response(null, { status: 201 });
      vi.spyOn(response, "json").mockReturnValue(body.promise);
      return Promise.resolve(response);
    });
    render(f.card());
    fireEvent.click(screen.getByRole("button", { name: "Choose Alpha" }));
    const [firstUrl, first] = f.fetchImpl.mock.calls[0] ?? [];
    expect(firstUrl).toBe("/api/decisions/decision-1/answer");
    const key = new Headers(first?.headers).get("Idempotency-Key");
    expect(key).toMatch(/^[0-9a-f-]{36}$/i);
    await advance(29_999);
    expect(first?.signal?.aborted).toBe(false);
    expect(screen.queryByRole("alert")).toBeNull();
    await advance(1);
    expect(first?.signal?.aborted).toBe(true);
    expect(screen.getByRole("alert").textContent).toContain("could not be confirmed");
    const alternative = screen.getByRole<HTMLButtonElement>("button", { name: "Choose Beta" });
    expect(alternative.disabled).toBe(true);
    fireEvent.click(alternative);
    expect(f.fetchImpl).toHaveBeenCalledTimes(1);
    expect(f.accepted).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Retry Alpha" }));
    await act(async () => {});
    const [, second] = f.fetchImpl.mock.calls[1] ?? [];
    expect(new Headers(second?.headers).get("Idempotency-Key")).toBe(key);
    expect(second?.body).toBe(first?.body);
    expect(screen.getByText("Answered")).toBeTruthy();
    await act(async () => {
      hold.resolve(Response.json({ messageId: "late" }));
      body.resolve({ messageId: "late" });
    });
    expect(f.accepted).toHaveBeenCalledOnce();
  },
);

it("quietly aborts a decision when its view leaves and preserves the pending key", async () => {
  const hold = deferred<Response>();
  const f = decisionFixture(() => hold.promise);
  const view = render(f.card());
  fireEvent.click(screen.getByRole("button", { name: "Choose Alpha" }));
  const [, first] = f.fetchImpl.mock.calls[0] ?? [];
  view.unmount();
  await advance(30_000);
  expect(first?.signal?.aborted).toBe(true);
  render(f.card());
  expect(screen.queryByRole("alert")).toBeNull();
  expect(f.accepted).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Retry Alpha" }));
  await act(async () => {});
  const [, second] = f.fetchImpl.mock.calls[1] ?? [];
  expect(new Headers(second?.headers).get("Idempotency-Key")).toBe(
    new Headers(first?.headers).get("Idempotency-Key"),
  );
  expect(f.accepted).toHaveBeenCalledOnce();
});

const path = "/api/issues/issue-1";
const baseline: BoardIssue = {
  id: "issue-1",
  key: "APP-1",
  teamId: "team",
  statusId: "open",
  threadId: null,
  title: "Original title",
  description: "Original body",
};

function issueFixture(firstWrite?: () => Response) {
  let issue = baseline;
  let reads = 0;
  let failRead = false;
  let nextRead: Promise<Response> | undefined;
  const writes: Array<{
    signal: AbortSignal | null | undefined;
    resolveBody: (value: object) => void;
    payload: unknown;
  }> = [];
  const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
    const url = new URL(String(input), window.location.origin).pathname;
    if (url === "/api/projects/project-1/teams")
      return Response.json({
        teams: [
          {
            id: "team",
            key: "APP",
            name: "Team",
            statuses: [
              { id: "open", teamId: "team", name: "Open", position: 0, type: "backlog" },
              { id: "working", teamId: "team", name: "Working", position: 1, type: "started" },
            ],
          },
        ],
        nextCursor: null,
      });
    if (init?.method === "PATCH" && (url === path || url === `${path}/status`)) {
      const hold = deferred<object>();
      const response = new Response(null, { status: 200 });
      vi.spyOn(response, "json").mockReturnValue(hold.promise);
      writes.push({
        signal: init.signal,
        resolveBody: hold.resolve,
        payload: JSON.parse(String(init.body)),
      });
      return firstWrite && writes.length === 1 ? firstWrite() : response;
    }
    if (url === path) {
      reads++;
      const held = nextRead;
      nextRead = undefined;
      if (held) return held;
      return failRead
        ? Response.json({ error: { message: "Fixture reread failed" } }, { status: 503 })
        : Response.json({ issue });
    }
    if (url === `${path}/preserved-refs`) return Response.json({ refs: [] });
    const key = url.split("/").at(-1);
    if (key === "comments" || key === "links" || key === "sessions")
      return Response.json({ [key]: [], nextCursor: null });
    return new Response(null, { status: 404 });
  });
  const api = new BoardClient(connection, fetchImpl);
  const view = (revision = 0) => (
    <IssueDetail
      api={api}
      revisionFor={(key) => (key === `issue:${baseline.id}` ? revision : 0)}
      id={baseline.id}
    />
  );
  return {
    writes,
    reads: () => reads,
    failRead: () => {
      failRead = true;
    },
    changeRemotely: (fields: Partial<BoardIssue>) => {
      issue = { ...issue, ...fields };
    },
    holdNextRead: () => {
      const hold = deferred<Response>();
      nextRead = hold.promise;
      return hold;
    },
    view,
    mount: () => render(view()),
  };
}

function draft() {
  const title = screen.getByRole<HTMLInputElement>("textbox", { name: "Title" });
  const description = screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Description" });
  fireEvent.change(title, { target: { value: "Draft title" } });
  fireEvent.change(description, { target: { value: "Draft body" } });
  return {
    title,
    description,
    save: screen.getByRole<HTMLButtonElement>("button", { name: "Save changes" }),
  };
}

it("unlocks both issue writes, rereads once for each timeout, and retains the edit draft", async () => {
  const f = issueFixture();
  f.mount();
  await act(async () => {});
  const select = screen.getByRole<HTMLSelectElement>("combobox", { name: "Issue status" });
  const edit = screen.getByRole<HTMLButtonElement>("button", { name: "Edit issue" });
  expect(select.disabled).toBe(false);
  fireEvent.change(select, { target: { value: "working" } });
  expect(edit.disabled).toBe(true);
  f.changeRemotely({ statusId: "working" });
  await advance(29_999);
  expect(f.reads()).toBe(1);
  expect(f.writes[0]?.signal?.aborted).toBe(false);
  await advance(1);
  expect(f.writes[0]?.signal?.aborted).toBe(true);
  expect(edit.disabled).toBe(false);
  expect(select.value).toBe("working");
  expect(
    within(screen.getByRole("region", { name: "Status" })).getByRole("alert").textContent,
  ).toBe(message);
  expect(f.reads()).toBe(2);

  fireEvent.click(edit);
  const { title, description, save } = draft();
  fireEvent.click(save);
  expect(select.disabled).toBe(true);
  await advance(30_000);
  expect(f.writes[1]?.signal?.aborted).toBe(true);
  expect(select.disabled).toBe(false);
  expect(title.value).toBe("Draft title");
  expect(description.value).toBe("Draft body");
  expect(save.matches(":disabled")).toBe(false);
  expect(
    within(screen.getByRole("form", { name: "Edit issue" })).getByRole("alert").textContent,
  ).toBe(message);
  expect(f.reads()).toBe(3);
  expect(f.writes).toHaveLength(2);
  await act(async () => {
    for (const write of f.writes)
      write.resolveBody({ issue: { ...baseline, title: "Late reply" } });
  });
  expect(f.reads()).toBe(3);
  expect(title.value).toBe("Draft title");
});

it("accepts a response before the deadline and does not schedule a later reload", async () => {
  const f = issueFixture();
  f.mount();
  await act(async () => {});
  const select = screen.getByRole<HTMLSelectElement>("combobox", { name: "Issue status" });
  fireEvent.change(select, { target: { value: "working" } });
  await advance(29_999);
  f.changeRemotely({ statusId: "working" });
  await act(async () => f.writes[0]?.resolveBody({ issue: { ...baseline, statusId: "working" } }));
  await advance(1);
  expect(f.writes[0]?.signal?.aborted).toBe(false);
  expect(select.value).toBe("working");
  expect(select.disabled).toBe(false);
  expect(f.reads()).toBe(2);
  expect(screen.queryByRole("alert")).toBeNull();
});

it.each(["status", "edit"] as const)(
  "quietly aborts issue %s when its view leaves",
  async (mode) => {
    const f = issueFixture();
    const view = f.mount();
    await act(async () => {});
    if (mode === "status") {
      fireEvent.change(screen.getByRole("combobox", { name: "Issue status" }), {
        target: { value: "working" },
      });
    } else {
      fireEvent.click(screen.getByRole("button", { name: "Edit issue" }));
      fireEvent.click(draft().save);
    }
    expect(f.writes).toHaveLength(1);
    view.unmount();
    await advance(30_000);
    expect(f.writes[0]?.signal?.aborted).toBe(true);
    expect(f.reads()).toBe(1);
    f.mount();
    await act(async () => {});
    expect(screen.queryByRole("alert")).toBeNull();
    expect(f.reads()).toBe(2);
  },
);

it.each([
  { stored: "Draft title", next: "Original title", afterward: { title: "Original title" } },
  { stored: "Original title", next: "Draft title", afterward: { title: "Draft title" } },
  { stored: "Draft title", next: "Draft title", afterward: null },
])(
  "compares the retained draft to the successful timeout reread ($stored → $next)",
  async ({ stored, next, afterward }) => {
    const f = issueFixture();
    f.mount();
    await act(async () => {});
    fireEvent.click(screen.getByRole("button", { name: "Edit issue" }));
    const title = screen.getByRole<HTMLInputElement>("textbox", { name: "Title" });
    const description = screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Description" });
    const save = screen.getByRole("button", { name: "Save changes" });
    fireEvent.change(title, { target: { value: "Draft title" } });
    fireEvent.click(save);
    expect(f.writes.map(({ payload }) => payload)).toEqual([{ title: "Draft title" }]);
    f.changeRemotely({ title: stored });
    await advance(30_000);
    expect(f.reads()).toBe(2);
    expect(f.writes).toHaveLength(1);
    expect(title.value).toBe("Draft title");
    expect(description.value).toBe("Original body");
    expect(screen.getByRole("heading", { name: `APP-1: ${stored}` })).toBeTruthy();
    fireEvent.change(title, { target: { value: next } });
    fireEvent.click(save);
    if (afterward === null) {
      expect(screen.getByRole("button", { name: "Edit issue" })).toBeTruthy();
      expect(f.writes).toHaveLength(1);
    } else {
      expect(f.writes.map(({ payload }) => payload)).toEqual([{ title: "Draft title" }, afterward]);
    }
  },
);

it("keeps the prior comparison baseline when the timeout reread fails", async () => {
  const f = issueFixture();
  f.mount();
  await act(async () => {});
  fireEvent.click(screen.getByRole("button", { name: "Edit issue" }));
  const title = screen.getByRole<HTMLInputElement>("textbox", { name: "Title" });
  fireEvent.change(title, { target: { value: "Draft title" } });
  fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
  f.changeRemotely({ title: "Draft title" });
  f.failRead();
  await advance(30_000);
  expect(screen.getByText(/Fixture reread failed/)).toBeTruthy();
  expect(title.value).toBe("Draft title");
  fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
  expect(f.writes.map(({ payload }) => payload)).toEqual([
    { title: "Draft title" },
    { title: "Draft title" },
  ]);
});

it("uses the latest successful read after timeout without replacing the draft", async () => {
  const f = issueFixture();
  const view = f.mount();
  await act(async () => {});
  fireEvent.click(screen.getByRole("button", { name: "Edit issue" }));
  const title = screen.getByRole<HTMLInputElement>("textbox", { name: "Title" });
  fireEvent.change(title, { target: { value: "Draft title" } });
  fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
  f.changeRemotely({ title: "Draft title" });
  await advance(30_000);
  expect(screen.getByRole("heading", { name: "APP-1: Draft title" })).toBeTruthy();
  f.changeRemotely({ title: "Newer title" });
  view.rerender(f.view(1));
  await advance(300);
  expect(screen.getByRole("heading", { name: "APP-1: Newer title" })).toBeTruthy();
  expect(title.value).toBe("Draft title");
  expect(f.writes).toHaveLength(1);
  fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
  expect(f.writes.map(({ payload }) => payload)).toEqual([
    { title: "Draft title" },
    { title: "Draft title" },
  ]);
});

it("does not take the baseline from a late read that began before the timeout", async () => {
  const f = issueFixture();
  const view = f.mount();
  await act(async () => {});
  fireEvent.click(screen.getByRole("button", { name: "Edit issue" }));
  const title = screen.getByRole<HTMLInputElement>("textbox", { name: "Title" });
  fireEvent.change(title, { target: { value: "Draft title" } });
  const stale = f.holdNextRead();
  view.rerender(f.view(1));
  await advance(300);
  expect(f.reads()).toBe(2);
  fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
  await advance(30_000);
  expect(f.reads()).toBe(2);
  f.failRead();
  await act(async () =>
    stale.resolve(Response.json({ issue: { ...baseline, title: "Late title" } })),
  );
  expect(f.reads()).toBe(3);
  expect(screen.getByRole("heading", { name: "APP-1: Late title" })).toBeTruthy();
  expect(screen.getByText(/Fixture reread failed/)).toBeTruthy();
  expect(title.value).toBe("Draft title");
  fireEvent.change(title, { target: { value: "Late title" } });
  fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
  expect(f.writes.map(({ payload }) => payload)).toEqual([
    { title: "Draft title" },
    { title: "Late title" },
  ]);
});

it("keeps the last successful comparison baseline after a second timeout and failed read", async () => {
  const f = issueFixture();
  f.mount();
  await act(async () => {});
  fireEvent.click(screen.getByRole("button", { name: "Edit issue" }));
  const title = screen.getByRole<HTMLInputElement>("textbox", { name: "Title" });
  const save = screen.getByRole("button", { name: "Save changes" });
  fireEvent.change(title, { target: { value: "Draft title" } });
  fireEvent.click(save);
  f.changeRemotely({ title: "Remote title" });
  await advance(30_000);
  expect(screen.getByRole("heading", { name: "APP-1: Remote title" })).toBeTruthy();
  fireEvent.click(save);
  f.failRead();
  await advance(30_000);
  expect(screen.getByText(/Fixture reread failed/)).toBeTruthy();
  fireEvent.change(title, { target: { value: "Original title" } });
  fireEvent.click(save);
  expect(f.writes.map(({ payload }) => payload)).toEqual([
    { title: "Draft title" },
    { title: "Draft title" },
    { title: "Original title" },
  ]);
});

it.each([false, true])(
  "never sends an untouched description changed elsewhere after timeout (edit title again: %s)",
  async (editAgain) => {
    const f = issueFixture();
    const view = f.mount();
    await act(async () => {});
    fireEvent.click(screen.getByRole("button", { name: "Edit issue" }));
    const title = screen.getByRole<HTMLInputElement>("textbox", { name: "Title" });
    const save = screen.getByRole("button", { name: "Save changes" });
    fireEvent.change(title, { target: { value: "Draft title" } });
    fireEvent.click(save);
    f.changeRemotely({ title: "Draft title" });
    await advance(30_000);
    expect(screen.getByRole("heading", { name: "APP-1: Draft title" })).toBeTruthy();
    f.changeRemotely({ description: "Remote body" });
    view.rerender(f.view(1));
    await advance(300);
    expect(screen.getByText("Remote body")).toBeTruthy();
    if (editAgain) fireEvent.change(title, { target: { value: "Next title" } });
    fireEvent.click(save);
    expect(f.writes.map(({ payload }) => payload)).toEqual(
      editAgain ? [{ title: "Draft title" }, { title: "Next title" }] : [{ title: "Draft title" }],
    );
    if (!editAgain) expect(screen.getByRole("button", { name: "Edit issue" })).toBeTruthy();
  },
);

it.each([false, true])(
  "preserves only the changed fields after timeout and a remote edit (title changed: %s)",
  async (keepTitleChange) => {
    const f = issueFixture();
    const view = f.mount();
    await act(async () => {});
    fireEvent.click(screen.getByRole("button", { name: "Edit issue" }));
    const { title, description, save } = draft();
    if (!keepTitleChange) {
      fireEvent.change(title, { target: { value: "Original title" } });
    }
    const expected = keepTitleChange
      ? { title: "Draft title", description: "Draft body" }
      : { description: "Draft body" };
    fireEvent.click(save);
    expect(f.writes.map(({ payload }) => payload)).toEqual([expected]);

    await advance(30_000);
    expect(f.reads()).toBe(2);
    expect(screen.getByRole("heading", { name: "APP-1: Original title" })).toBeTruthy();
    f.changeRemotely({ title: "Remote title" });
    view.rerender(f.view(1));
    await advance(300);
    expect(screen.getByRole("heading", { name: "APP-1: Remote title" })).toBeTruthy();
    expect(title.value).toBe(keepTitleChange ? "Draft title" : "Original title");
    expect(description.value).toBe("Draft body");
    expect(f.writes).toHaveLength(1);

    fireEvent.click(save);
    expect(f.writes.map(({ payload }) => payload)).toEqual([expected, expected]);
  },
);

it("does not save after all draft fields return to their opening values", async () => {
  const f = issueFixture();
  f.mount();
  await act(async () => {});
  fireEvent.click(screen.getByRole("button", { name: "Edit issue" }));
  const { title, description, save } = draft();
  fireEvent.change(title, { target: { value: "Original title" } });
  fireEvent.change(description, { target: { value: "Original body" } });
  fireEvent.click(save);
  expect(f.writes).toEqual([]);
  expect(screen.getByRole("button", { name: "Edit issue" })).toBeTruthy();
});

it.each(["network", "unreadable body"] as const)(
  "can undo a title write with an unconfirmed %s outcome after a later timeout",
  async (failure) => {
    const f = issueFixture(() => {
      if (failure === "network") throw new TypeError("Fixture response lost");
      return new Response(null, { status: 200 });
    });
    f.mount();
    await act(async () => {});
    fireEvent.click(screen.getByRole("button", { name: "Edit issue" }));
    const title = screen.getByRole<HTMLInputElement>("textbox", { name: "Title" });
    const description = screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Description" });
    const save = screen.getByRole<HTMLButtonElement>("button", { name: "Save changes" });
    fireEvent.change(title, { target: { value: "Draft title" } });
    fireEvent.click(save);
    await act(async () => {});
    expect(screen.getByRole("alert").textContent).toBe(message);
    expect(f.reads()).toBe(2);
    expect(f.writes.map(({ payload }) => payload)).toEqual([{ title: "Draft title" }]);

    // The first GET has not observed the title. The next one will.
    fireEvent.change(title, { target: { value: "Original title" } });
    fireEvent.change(description, { target: { value: "Draft body" } });
    fireEvent.click(save);
    expect(f.writes.map(({ payload }) => payload)).toEqual([
      { title: "Draft title" },
      { description: "Draft body" },
    ]);
    f.changeRemotely({ title: "Draft title", description: "Draft body" });
    await advance(30_000);
    expect(f.reads()).toBe(3);
    expect(screen.getByRole("heading", { name: "APP-1: Draft title" })).toBeTruthy();
    expect(title.value).toBe("Original title");
    expect(f.writes).toHaveLength(2);

    fireEvent.click(save);
    expect(f.writes.map(({ payload }) => payload)).toEqual([
      { title: "Draft title" },
      { description: "Draft body" },
      { title: "Original title" },
    ]);
  },
);

it.each([204, 200])("rereads after a %s response without a valid edit receipt", async (status) => {
  const f = issueFixture(() =>
    status === 204 ? new Response(null, { status }) : Response.json({ issue: {} }, { status }),
  );
  f.mount();
  await act(async () => {});
  fireEvent.click(screen.getByRole("button", { name: "Edit issue" }));
  const { title, description, save } = draft();
  f.changeRemotely({ title: "Draft title", description: "Draft body" });
  fireEvent.click(save);
  await act(async () => {});
  expect(screen.getByRole("alert").textContent).toBe(message);
  expect(f.reads()).toBe(2);
  expect(f.writes).toHaveLength(1);
  expect(title.value).toBe("Draft title");
  expect(description.value).toBe("Draft body");
  fireEvent.click(save);
  expect(f.writes).toHaveLength(1);
  expect(screen.getByRole("button", { name: "Edit issue" })).toBeTruthy();
});

it("keeps a definite edit rejection distinct and omits its reverted field from later PATCHes", async () => {
  const f = issueFixture(() =>
    Response.json({ error: { message: "Title was rejected." } }, { status: 422 }),
  );
  f.mount();
  await act(async () => {});
  fireEvent.click(screen.getByRole("button", { name: "Edit issue" }));
  const title = screen.getByRole<HTMLInputElement>("textbox", { name: "Title" });
  const description = screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Description" });
  const save = screen.getByRole<HTMLButtonElement>("button", { name: "Save changes" });
  fireEvent.change(title, { target: { value: "Draft title" } });
  fireEvent.click(save);
  await act(async () => {});
  expect(screen.getByRole("alert").textContent).toBe("Title was rejected.");
  expect(f.reads()).toBe(1);

  fireEvent.change(title, { target: { value: "Original title" } });
  fireEvent.change(description, { target: { value: "Draft body" } });
  fireEvent.click(save);
  f.changeRemotely({ title: "Remote title", description: "Draft body" });
  await advance(30_000);
  expect(f.reads()).toBe(2);
  expect(screen.getByRole("heading", { name: "APP-1: Remote title" })).toBeTruthy();
  fireEvent.click(save);
  expect(f.writes.map(({ payload }) => payload)).toEqual([
    { title: "Draft title" },
    { description: "Draft body" },
  ]);
  expect(screen.getByRole("button", { name: "Edit issue" })).toBeTruthy();
});

it("preserves the access fence after a definite issue edit denial", async () => {
  const f = issueFixture(() =>
    Response.json({ error: { message: "Issue write denied." } }, { status: 403 }),
  );
  f.mount();
  await act(async () => {});
  fireEvent.click(screen.getByRole("button", { name: "Edit issue" }));
  const { title, save } = draft();
  const nextRead = f.holdNextRead();
  fireEvent.click(save);
  await act(async () => {});
  expect(screen.getByRole("alert").textContent).toBe("Issue write denied.");
  expect(f.reads()).toBe(2);
  expect(save.matches(":disabled")).toBe(true);
  await act(async () =>
    nextRead.resolve(Response.json({ error: { message: "Issue read denied." } }, { status: 403 })),
  );
  expect(screen.getByText(/Issue read denied/)).toBeTruthy();
  expect(title.value).toBe("Draft title");
  expect(save.matches(":disabled")).toBe(true);
  fireEvent.click(save);
  expect(f.writes).toHaveLength(1);
});
