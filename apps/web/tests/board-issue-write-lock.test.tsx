import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { BoardClient, type BoardIssue } from "../src/api/board";
import { IssueDetail } from "../src/components/IssueDetail";

afterEach(cleanup);

const id = "issue-1";
const path = "/api/issues/issue-1";
const fields = { title: "Old title", description: "Old description" };

function fixture() {
  let issue: BoardIssue = {
    id,
    key: "APP-1",
    teamId: "team",
    statusId: "open",
    threadId: null,
    ...fields,
  };
  let failRead = false;
  const requests: Array<{
    url: string;
    body: Record<string, string>;
    finish: (ok: boolean) => void;
  }> = [];
  const status = (statusId: string, name: string, position: number) => ({
    id: statusId,
    teamId: "team",
    name,
    position,
    type: position ? "started" : "backlog",
  });
  const error = (message: string, code: number) =>
    Response.json({ error: { code: "invalid_input", message } }, { status: code });
  const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
    const url = new URL(String(input), "http://localhost").pathname;
    if (url === "/api/projects/project-1/teams")
      return Response.json({
        teams: [
          {
            id: "team",
            name: "Team",
            key: "APP",
            statuses: [status("open", "Open", 0), status("working", "Working", 1)],
          },
        ],
        nextCursor: null,
      });
    if ([path, path + "/status"].includes(url) && init?.method === "PATCH") {
      const body = JSON.parse(String(init.body)) as Record<string, string>;
      const earlier = { ...issue, ...body };
      return new Promise<Response>((resolve) => {
        requests.push({
          url,
          body,
          finish: (ok) => {
            if (ok) issue = { ...issue, ...body };
            // The delayed receipt can carry unrelated fields from an earlier snapshot.
            resolve(ok ? Response.json({ issue: earlier }) : error("Write failed.", 400));
          },
        });
      });
    }
    if (url === path) return failRead ? error("Unavailable.", 500) : Response.json({ issue });
    if (url === path + "/preserved-refs") return Response.json({ refs: [] });
    const resource = url.split("/").at(-1);
    if (resource === "links" || resource === "sessions" || resource === "comments")
      return Response.json({ [resource]: [], nextCursor: null });
    return new Response(null, { status: 404 });
  });
  const api = new BoardClient({ baseUrl: "", token: "fixture", projectId: "project-1" }, fetchImpl);
  return {
    api,
    requests,
    changeRemotely: (changed: Partial<BoardIssue>) => {
      issue = { ...issue, ...changed };
    },
    stopReads: () => {
      failRead = true;
    },
  };
}

function detail(f: ReturnType<typeof fixture>, revision = 0) {
  return (
    <IssueDetail
      api={f.api}
      revisionFor={(key) => (key === "issue:" + id ? revision : 0)}
      id={id}
    />
  );
}

async function statusControl() {
  const select = await screen.findByRole<HTMLSelectElement>("combobox", { name: "Issue status" });
  await waitFor(() => expect(select.disabled).toBe(false));
  return select;
}

async function edit(user: ReturnType<typeof userEvent.setup>) {
  await user.click(await screen.findByRole("button", { name: "Edit issue" }));
  return {
    title: screen.getByRole<HTMLInputElement>("textbox", { name: "Title" }),
    description: screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Description" }),
    save: screen.getByRole<HTMLButtonElement>("button", { name: "Save changes" }),
  };
}

it("serializes status changes and edits in both directions and releases the lock on failure", async () => {
  const f = fixture();
  const user = userEvent.setup();
  render(detail(f));
  const select = await statusControl();
  const { title, save } = await edit(user);
  await user.clear(title);
  await user.type(title, "Draft title");

  await user.selectOptions(select, "working");
  expect(save.matches(":disabled")).toBe(true);
  fireEvent.submit(screen.getByRole("form", { name: "Edit issue" }));
  expect(f.requests.map(({ url }) => url)).toEqual([path + "/status"]);
  await act(async () => f.requests[0]?.finish(false));
  expect(save.matches(":disabled")).toBe(false);

  await user.click(save);
  expect(select.disabled).toBe(true);
  await user.selectOptions(select, "working");
  expect(f.requests.map(({ url }) => url)).toEqual([path + "/status", path]);
  await act(async () => f.requests[1]?.finish(false));
  expect(title.value).toBe("Draft title");
  expect(select.disabled).toBe(false);
  await user.selectOptions(select, "working");
  expect(f.requests).toHaveLength(3);
  await act(async () => f.requests[2]?.finish(true));
  expect(select.value).toBe("working");
});

it("keeps a title and description read after a newer edit when a stale status receipt arrives later", async () => {
  const f = fixture();
  const user = userEvent.setup();
  const view = render(detail(f));
  const select = await statusControl();
  await user.selectOptions(select, "working");
  f.changeRemotely({ title: "Newer title", description: "Newer description" });
  view.rerender(detail(f, 1));
  expect(await screen.findByRole("heading", { name: "APP-1: Newer title" })).toBeTruthy();
  f.stopReads();
  await act(async () => f.requests[0]?.finish(true));
  await screen.findByText("Unavailable.");
  expect(screen.getByRole("heading", { name: "APP-1: Newer title" })).toBeTruthy();
  expect(screen.getByText("Newer description")).toBeTruthy();
  expect(select.value).toBe("working");
  const { title } = await edit(user);
  expect(title.value).toBe("Newer title");
});

it("only patches edited fields and closes the editor without a request when nothing changed", async () => {
  const f = fixture();
  const user = userEvent.setup();
  const view = render(detail(f));
  let form = await edit(user);
  await user.click(form.save);
  expect(await screen.findByRole("button", { name: "Edit issue" })).toBeTruthy();
  expect(f.requests).toHaveLength(0);

  form = await edit(user);
  f.changeRemotely({ description: "Remote description" });
  view.rerender(detail(f, 1));
  expect(await screen.findByText("Remote description")).toBeTruthy();
  await user.clear(form.title);
  await user.type(form.title, "Only title");
  await user.click(form.save);
  expect(f.requests[0]?.body).toEqual({ title: "Only title" });
  await act(async () => f.requests[0]?.finish(true));
  expect(screen.getByText("Remote description")).toBeTruthy();

  form = await edit(user);
  await user.clear(form.description);
  await user.type(form.description, "Only description");
  await user.click(form.save);
  expect(f.requests[1]?.body).toEqual({ description: "Only description" });
  await act(async () => f.requests[1]?.finish(true));
  expect(screen.getByText("Only description")).toBeTruthy();
});
