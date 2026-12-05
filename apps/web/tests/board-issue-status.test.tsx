import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { BoardClient, type BoardIssue } from "../src/api/board";
import { BoardView } from "../src/components/BoardView";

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
}: {
  mention?: string;
  rejectComment?: boolean;
  noAccess?: boolean;
  loseWriteAccess?: boolean;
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
  let finish: (ok: boolean) => void = () => {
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
    if (pathname === path)
      return noAccess ? apiError("Project access denied.", 403) : Response.json({ issue });
    if (pathname === `${path}/status` && method === "PATCH") {
      const { statusId } = JSON.parse(String(init?.body)) as { statusId: string };
      return new Promise<Response>((resolve) => {
        finish = (ok) => {
          if (ok) issue = { ...issue, statusId };
          resolve(ok ? Response.json({ issue }) : apiError("Status invalid.", 400));
        };
      });
    }
    if (pathname === `${path}/comments` && method === "POST") {
      if (loseWriteAccess) return apiError("Project access denied.", 403);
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
          mentionDispatches: [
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
    if (pathname === `${path}/comments`) return Response.json({ comments, nextCursor: null });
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
  return { api, writes, finish: (ok: boolean) => finish(ok) };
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
  expect((await section.findByRole("alert")).textContent).toContain("Project access denied.");
  expect(draft.value).toBe("Keep this draft");
  expect(draft.disabled).toBe(true);
  expect(select.disabled).toBe(true);
  expect(f.writes()).toHaveLength(1);
});
