import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { BoardClient, type BoardIssue } from "../src/api/board";
import { BoardView } from "../src/components/BoardView";
import { IssueDetail } from "../src/components/IssueDetail";

const issueId = "issue-1";
const path = `/api/issues/${issueId}`;
const project = "/api/projects/project-1";
const makeStatus = (teamId: string, id: string, name: string, position: number) => ({
  id,
  teamId,
  name,
  position,
  type: position === 0 ? "backlog" : "started",
});
const teams = [
  {
    id: "other",
    name: "Other",
    key: "OTH",
    statuses: [makeStatus("other", "ignored", "Ignore", 0)],
  },
  {
    id: "active",
    name: "Active",
    key: "APP",
    statuses: [
      makeStatus("active", "working", "Working", 1),
      makeStatus("active", "queued", "Queued", 0),
    ],
  },
];

function fixture({
  mention,
  rejectComment = false,
  noAccess = false,
  loseWriteAccess = false,
  denyComments = false,
  dispatches,
}: {
  mention?: string;
  rejectComment?: boolean;
  noAccess?: boolean;
  loseWriteAccess?: boolean;
  denyComments?: boolean;
  dispatches?: unknown[];
} = {}) {
  let issue: BoardIssue = {
    id: issueId,
    teamId: "active",
    key: "APP-1",
    title: "Fixture",
    description: "",
    statusId: "queued",
    threadId: null,
  };
  const comments: unknown[] = [];
  let denyIssue = noAccess;
  let denyCommentList = denyComments;
  let holdIssue = false;
  let issueReads = 0;
  const issueResponses: Array<() => void> = [];
  let finish: (ok: boolean, status?: number) => void = () => {
    throw new Error("No PATCH in flight");
  };
  const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
    const url = new URL(String(input), "http://localhost");
    const method = init?.method ?? "GET";
    const pathname = url.pathname;
    const apiError = (message: string, status: number) =>
      Response.json({ error: { code: "invalid_input", message } }, { status });
    if (pathname === `${project}/teams`) return Response.json({ teams, nextCursor: null });
    if (pathname === `${project}/issues`)
      return Response.json({ issues: [issue], nextCursor: null });
    if (pathname === path) {
      issueReads++;
      if (denyIssue)
        return apiError(noAccess ? "Project access denied." : "Issue read denied.", 403);
      const snapshot = issue;
      if (holdIssue)
        return new Promise<Response>((resolve) => {
          issueResponses.push(() => resolve(Response.json({ issue: snapshot })));
        });
      return Response.json({ issue: snapshot });
    }
    if (pathname === `${path}/status` && method === "PATCH") {
      const { statusId } = JSON.parse(String(init?.body)) as { statusId: string };
      return new Promise<Response>((resolve) => {
        finish = (ok, status = 400) => {
          if (ok) issue = { ...issue, statusId };
          resolve(ok ? Response.json({ issue }) : apiError("Status invalid.", status));
        };
      });
    }
    if (pathname === `${path}/comments` && method === "POST") {
      if (loseWriteAccess) {
        denyIssue = true;
        return apiError("Project access denied.", 403);
      }
      if (rejectComment) return apiError("Comment not accepted.", 400);
      const { body } = JSON.parse(String(init?.body)) as { body: string };
      const comment = {
        id: "comment-1",
        authorId: "owner",
        body,
        createdAt: "2026-01-01",
        editedAt: null,
        parentId: null,
      };
      comments.push(comment);
      return Response.json(
        {
          comment,
          mentionDispatches: dispatches ?? [
            {
              status: mention,
              error: {
                code: mention === "invalid" ? "secret-code" : "timeout",
                message: "PRIVATE UPSTREAM TEXT",
              },
            },
          ],
        },
        { status: 201 },
      );
    }
    if (pathname === `${path}/comments`)
      return denyCommentList
        ? apiError("Comment list denied.", 403)
        : Response.json({ comments, nextCursor: null });
    if (pathname === `${path}/preserved-refs`) return Response.json({ refs: [] });
    const resource = pathname.split("/").at(-1);
    if (resource === "links" || resource === "sessions")
      return Response.json({ [resource]: [], nextCursor: null });
    return new Response(null, { status: 404 });
  });
  const api = new BoardClient({ baseUrl: "", token: "fixture", projectId: "project-1" }, fetchImpl);
  const writes = () =>
    fetchImpl.mock.calls
      .filter(([, init]) => init?.method === "PATCH" || init?.method === "POST")
      .map(([url, init]) => ({
        url,
        method: init?.method,
        body: JSON.parse(String(init?.body)) as unknown,
      }));
  return {
    api,
    writes,
    finish: (ok: boolean, status?: number) => finish(ok, status),
    hangIssueReads: () => {
      holdIssue = true;
    },
    issueReads: () => issueReads,
    releaseIssue: () => {
      const next = issueResponses.shift();
      if (!next) throw new Error("No issue read in flight");
      next();
    },
    allowComments: () => {
      denyCommentList = false;
    },
  };
}

afterEach(cleanup);

async function open(f: ReturnType<typeof fixture>) {
  const user = userEvent.setup();
  render(<BoardView api={f.api} revisionFor={() => 0} onThread={() => {}} setupReady />);
  await user.click(await screen.findByRole("button", { name: /APP-1.*Fixture/ }));
  return user;
}

it("patches once, uses team status order, and refreshes detail and list", async () => {
  const f = fixture();
  const user = await open(f);
  const select = await screen.findByRole<HTMLSelectElement>("combobox", { name: "Issue status" });
  await waitFor(() => expect(select.disabled).toBe(false));
  expect(Array.from(select.options, (option) => option.text)).toEqual(["Queued", "Working"]);
  await user.selectOptions(select, "working");
  expect(select.disabled).toBe(true);
  await user.selectOptions(select, "queued");
  expect(f.writes()).toEqual([
    { url: `${path}/status`, method: "PATCH", body: { statusId: "working" } },
  ]);
  f.finish(true);
  await waitFor(() => expect(select.disabled).toBe(false));
  expect(select.value).toBe("working");
  await user.click(screen.getByRole("button", { name: "Back to issues" }));
  expect(
    await within(screen.getByRole("region", { name: "Working" })).findByRole("button", {
      name: /APP-1.*Fixture/,
    }),
  ).toBeTruthy();
  expect(
    within(screen.getByRole("region", { name: "Queued" })).queryByRole("button", {
      name: /APP-1.*Fixture/,
    }),
  ).toBeNull();
});

it("restores the earlier status and reports a rejected PATCH", async () => {
  const f = fixture();
  const user = await open(f);
  const select = await screen.findByRole<HTMLSelectElement>("combobox", { name: "Issue status" });
  await waitFor(() => expect(select.disabled).toBe(false));
  await user.selectOptions(select, "working");
  expect(select.value).toBe("working");
  f.finish(false);
  expect((await screen.findByRole("alert")).textContent).toContain(
    "Issue status could not be changed.",
  );
  expect(select.value).toBe("queued");
  expect(select.disabled).toBe(false);
  expect(f.writes()).toHaveLength(1);
});

it.each([
  ["started", "Worker call started."],
  ["prompted", "Worker received the prompt."],
  ["denied", "Worker call was denied (timeout)."],
  ["failed", "Worker call failed (timeout)."],
  ["unknown", "Worker call delivery could not be confirmed (timeout)."],
  ["invalid", "Worker call delivery could not be confirmed."],
])("keeps a saved comment separate from %s dispatch", async (mention, result) => {
  const f = fixture({ mention });
  const user = await open(f);
  const section = within(await screen.findByRole("region", { name: "Comments" }));
  const draft = section.getByRole<HTMLTextAreaElement>("textbox", { name: "Issue comment" });
  await user.type(draft, "@worker please check");
  await user.click(section.getByRole("button", { name: "Send" }));
  expect(await section.findByText(`Comment saved. ${result}`)).toBeDefined();
  expect(await section.findByText("@worker please check")).toBeDefined();
  expect(draft.value).toBe("");
  expect(section.queryByText(/PRIVATE UPSTREAM TEXT|secret-code/)).toBeNull();
  expect(f.writes()).toEqual([
    { url: `${path}/comments`, method: "POST", body: { body: "@worker please check" } },
  ]);
});

it("retains the draft and shows a different error if the comment was not saved", async () => {
  const f = fixture({ rejectComment: true });
  const user = await open(f);
  const section = within(await screen.findByRole("region", { name: "Comments" }));
  const draft = section.getByRole<HTMLTextAreaElement>("textbox", { name: "Issue comment" });
  await user.type(draft, "Retain this draft");
  await user.click(section.getByRole("button", { name: "Send" }));
  expect((await section.findByRole("alert")).textContent).toContain("Comment not accepted.");
  expect(draft.value).toBe("Retain this draft");
  expect(section.queryByText(/Comment saved\./)).toBeNull();
  expect(f.writes()).toHaveLength(1);
});

it("does not expose status or comment mutations without issue access", async () => {
  const f = fixture({ noAccess: true });
  await open(f);
  expect(await screen.findByText("Project access denied.")).toBeDefined();
  expect(screen.queryByRole("combobox", { name: "Issue status" })).toBeNull();
  expect(screen.queryByRole("textbox", { name: "Issue comment" })).toBeNull();
  expect(f.writes()).toEqual([]);
});

it("disables both mutations when access is lost after the issue opens", async () => {
  const f = fixture({ loseWriteAccess: true });
  const user = await open(f);
  const select = await screen.findByRole<HTMLSelectElement>("combobox", { name: "Issue status" });
  await waitFor(() => expect(select.disabled).toBe(false));
  const section = within(await screen.findByRole("region", { name: "Comments" }));
  const draft = section.getByRole<HTMLTextAreaElement>("textbox", { name: "Issue comment" });
  await user.type(draft, "Keep this draft");
  await user.click(section.getByRole("button", { name: "Send" }));
  expect(await section.findByText("Project access denied.")).toBeDefined();
  expect(draft.value).toBe("Keep this draft");
  expect(draft.disabled).toBe(true);
  expect(select.disabled).toBe(true);
  expect(f.writes()).toHaveLength(1);
});

it("keeps the draft locked through a pre-denial issue read and restores both writes after a fresh read", async () => {
  const f = fixture();
  const user = userEvent.setup();
  const detail = (revision: number) => (
    <IssueDetail
      api={f.api}
      id={issueId}
      revisionFor={(key) => (key === `issue:${issueId}` ? revision : 0)}
    />
  );
  const view = render(detail(0));
  const select = await screen.findByRole<HTMLSelectElement>("combobox", { name: "Issue status" });
  const draft = screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Issue comment" });
  await waitFor(() => expect(select.disabled).toBe(false));
  await user.type(draft, "Draft survives");
  f.hangIssueReads();
  view.rerender(detail(1));
  await waitFor(() => expect(f.issueReads()).toBe(2));
  await user.selectOptions(select, "working");
  await act(async () => f.finish(false, 403));
  expect(select.disabled).toBe(true);
  expect(draft.disabled).toBe(true);
  await act(async () => f.releaseIssue());
  await waitFor(() => expect(f.issueReads()).toBe(3));
  expect(select.disabled).toBe(true);
  expect(draft.disabled).toBe(true);
  expect(draft.value).toBe("Draft survives");
  await act(async () => f.releaseIssue());
  await waitFor(() => expect(select.disabled).toBe(false));
  expect(draft.disabled).toBe(false);
  expect(draft.value).toBe("Draft survives");
});

it("locks both writes after a comment-list denial until access is restored", async () => {
  const f = fixture({ denyComments: true });
  const user = await open(f);
  await screen.findByText("Comment list denied.");
  const select = await screen.findByRole<HTMLSelectElement>("combobox", { name: "Issue status" });
  const draft = screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Issue comment" });
  await waitFor(() => expect(select.disabled).toBe(true));
  expect(draft.disabled).toBe(true);
  f.allowComments();
  await user.click(screen.getByRole("button", { name: "Refresh comments" }));
  await waitFor(() => expect(select.disabled).toBe(false));
  expect(draft.disabled).toBe(false);
  expect(f.writes()).toEqual([]);
});

it("labels each returned Worker result without exposing invalid role or error values", async () => {
  const f = fixture({
    dispatches: [
      { role: "reviewer", status: "started" },
      { role: "worker", status: "denied", error: { code: "timeout" } },
      { role: { text: "HIDDEN" }, status: "denied", error: { code: "PRIVATE-CODE" } },
    ],
  });
  const user = await open(f);
  await user.type(
    screen.getByRole("textbox", { name: "Issue comment" }),
    "@reviewer @worker check",
  );
  await user.click(screen.getByRole("button", { name: "Send" }));
  expect(
    await screen.findByText(
      "Comment saved. reviewer: Worker call started. worker: Worker call was denied (timeout). Worker call was denied.",
    ),
  ).toBeTruthy();
  expect(screen.queryByText(/HIDDEN|PRIVATE-CODE/)).toBeNull();
});
