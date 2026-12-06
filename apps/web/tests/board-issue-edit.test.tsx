import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { BoardClient, type BoardIssue } from "../src/api/board";
import { BoardView } from "../src/components/BoardView";
import { IssueDetail } from "../src/components/IssueDetail";

afterEach(cleanup);

const issueId = "issue-1";
const issuePath = `/api/issues/${issueId}`;
const projectPath = "/api/projects/project-1";

function fixture() {
  let issue: BoardIssue = {
    id: issueId,
    teamId: "team",
    statusId: "open",
    key: "APP-1",
    title: "Old title",
    description: "Old description",
    threadId: null,
  };
  let readStatus = 200;
  let accept: (status: number) => void = () => {
    throw new Error("No edit pending");
  };
  const edits: unknown[] = [];
  const error = (message: string, status: number) =>
    Response.json({ error: { code: "invalid_input", message } }, { status });
  const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
    const url = new URL(String(input), "http://localhost").pathname;
    if (url === `${projectPath}/teams`)
      return Response.json({
        teams: [
          {
            id: "team",
            key: "APP",
            name: "Team",
            statuses: [{ id: "open", teamId: "team", name: "Open", position: 0, type: "backlog" }],
          },
        ],
        nextCursor: null,
      });
    if (url === `${projectPath}/issues`)
      return Response.json({ issues: [issue], nextCursor: null });
    if (url === issuePath && init?.method === "PATCH") {
      const fields = JSON.parse(String(init.body)) as Pick<BoardIssue, "title" | "description">;
      edits.push(fields);
      return new Promise<Response>((resolve) => {
        accept = (status) => {
          if (status === 200) issue = { ...issue, ...fields };
          resolve(status === 200 ? Response.json({ issue }) : error("Edit rejected.", status));
        };
      });
    }
    if (url === issuePath) {
      if (readStatus === 0) throw new Error("Network unavailable");
      return readStatus === 200
        ? Response.json({ issue })
        : error(`Issue read failed: ${readStatus}.`, readStatus);
    }
    if (url === `${issuePath}/preserved-refs`) return Response.json({ refs: [] });
    const resource = url.split("/").at(-1);
    if (resource === "comments" || resource === "links" || resource === "sessions") {
      return Response.json({ [resource]: [], nextCursor: null });
    }
    return new Response(null, { status: 404 });
  });
  return {
    api: new BoardClient({ baseUrl: "", token: "fixture", projectId: "project-1" }, fetchImpl),
    edits,
    accept: (status: number) => accept(status),
    failRead: (status: number) => {
      readStatus = status;
    },
  };
}

const editor = () => within(screen.getByRole("region", { name: "Description" }));

it("sends only the title and description once and shows the saved text in detail and board", async () => {
  const { api, edits, accept } = fixture();
  const user = userEvent.setup();
  render(<BoardView api={api} revisionFor={() => 0} onThread={() => {}} setupReady />);
  await user.click(await screen.findByRole("button", { name: /APP-1.*Old title/ }));
  await user.click(await screen.findByRole("button", { name: "Edit issue" }));
  const title = editor().getByRole("textbox", { name: "Title" });
  const description = editor().getByRole("textbox", { name: "Description" });
  await user.clear(title);
  await user.type(title, "New title");
  await user.clear(description);
  await user.type(description, "<b>literal</b>");
  const save = editor().getByRole<HTMLButtonElement>("button", { name: "Save changes" });
  await user.click(save);
  expect(save.matches(":disabled")).toBe(true);
  await user.click(save);
  expect(edits).toEqual([{ title: "New title", description: "<b>literal</b>" }]);
  await act(async () => accept(200));
  expect(await screen.findByRole("heading", { name: "APP-1: New title" })).toBeTruthy();
  expect(editor().getByText("<b>literal</b>").querySelector("b")).toBeNull();
  await user.click(screen.getByRole("button", { name: "Back to issues" }));
  expect(await screen.findByRole("button", { name: /APP-1.*New title/ })).toBeTruthy();
});

it("does not send a whitespace title and preserves both fields on failure", async () => {
  const { api, edits, accept } = fixture();
  const user = userEvent.setup();
  render(<IssueDetail api={api} revisionFor={() => 0} id={issueId} />);
  await user.click(await screen.findByRole("button", { name: "Edit issue" }));
  const title = editor().getByRole<HTMLInputElement>("textbox", { name: "Title" });
  const description = editor().getByRole<HTMLTextAreaElement>("textbox", { name: "Description" });
  const save = editor().getByRole<HTMLButtonElement>("button", { name: "Save changes" });
  await user.clear(title);
  await user.type(title, " ");
  expect(save.disabled).toBe(true);
  await user.click(save);
  expect(edits).toEqual([]);
  await user.clear(title);
  await user.type(title, "Keep my title");
  await user.clear(description);
  await user.type(description, "Keep this draft");
  await user.click(save);
  await act(async () => accept(400));
  expect(editor().getByRole("alert").textContent).toContain("Edit rejected.");
  expect(title.value).toBe("Keep my title");
  expect(description.value).toBe("Keep this draft");
  expect(save.disabled).toBe(false);
});

it.each([0, 500])(
  "keeps write controls after a transient read failure, but locks them after 403 (%s)",
  async (transient) => {
    const { api, failRead } = fixture();
    const viewFor = (rev: number) => (
      <IssueDetail
        api={api}
        revisionFor={(key) => (key === `issue:${issueId}` ? rev : 0)}
        id={issueId}
      />
    );
    const view = render(viewFor(0));
    const status = await screen.findByRole<HTMLSelectElement>("combobox", { name: "Issue status" });
    const comment = screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Issue comment" });
    const edit = screen.getByRole<HTMLButtonElement>("button", { name: "Edit issue" });
    await waitFor(() => expect(status.disabled).toBe(false));
    failRead(transient);
    view.rerender(viewFor(1));
    await screen.findByRole("alert");
    expect(status.disabled).toBe(false);
    expect(comment.disabled).toBe(false);
    expect(edit.disabled).toBe(false);
    expect(screen.getByRole("heading", { name: "APP-1: Old title" })).toBeTruthy();
    failRead(403);
    view.rerender(viewFor(2));
    await screen.findByText("Issue read failed: 403.");
    expect(status.disabled).toBe(true);
    expect(comment.disabled).toBe(true);
    expect(edit.disabled).toBe(true);
    failRead(500);
    view.rerender(viewFor(3));
    await screen.findByText("Issue read failed: 500.");
    expect(edit.disabled).toBe(true);
    failRead(200);
    view.rerender(viewFor(4));
    await waitFor(() => expect(status.disabled).toBe(false));
    expect(comment.disabled).toBe(false);
    expect(edit.disabled).toBe(false);
  },
);
