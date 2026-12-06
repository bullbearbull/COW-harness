import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it } from "vitest";
import { BoardClient, type BoardIssue, type BoardSession } from "../src/api/board";
import { IssueDetail } from "../src/components/IssueDetail";

afterEach(cleanup);

const issue: BoardIssue = {
  id: "issue-fixture",
  teamId: "team-fixture",
  key: "APP-1",
  title: "Fixture",
  description: "",
  statusId: "status-fixture",
  threadId: null,
};

function viewSessions(sessions: BoardSession[]) {
  const api = new BoardClient(
    { baseUrl: "", projectId: "project-fixture", token: "fixture" },
    async (input) => {
      const path = new URL(String(input), "http://localhost").pathname;
      switch (path) {
        case "/api/projects/project-fixture/teams":
          return Response.json({ teams: [], nextCursor: null });
        case "/api/issues/issue-fixture":
          return Response.json({ issue });
        case "/api/issues/issue-fixture/comments":
          return Response.json({ comments: [], nextCursor: null });
        case "/api/issues/issue-fixture/links":
          return Response.json({ links: [], nextCursor: null });
        case "/api/issues/issue-fixture/sessions":
          return Response.json({ sessions, nextCursor: null });
        case "/api/issues/issue-fixture/preserved-refs":
          return Response.json({ refs: [] });
        default:
          return new Response(null, { status: 404 });
      }
    },
  );
  render(<IssueDetail api={api} id={issue.id} revisionFor={() => 0} />);
}

const worker: BoardSession = {
  id: "worker-fixture",
  roleId: "worker",
  model: null,
  effort: null,
  state: "running",
  createdAt: "2026-01-01",
};

it("shows a plain-text selection reason only on the matching session row", async () => {
  const reason = "Use <b>review</b> with the masked value <SECRET>.";
  viewSessions([
    { ...worker, selectionReason: reason },
    { ...worker, id: "legacy-fixture", roleId: "reviewer", state: "done" },
  ]);
  const timeline = within(await screen.findByRole("region", { name: "Session timeline" }));
  await timeline.findByText(/reviewer: done/);
  const [withReason, withoutReason] = timeline.getAllByRole("listitem");
  expect(withReason?.textContent).toContain("고른 이유:");
  expect(withReason?.textContent).toContain(reason);
  expect(withReason?.querySelector("b, secret")).toBeNull();
  expect(withoutReason?.textContent).not.toContain("고른 이유");
  expect(timeline.queryByRole("button", { name: "고른 이유 더 보기" })).toBeNull();
});

it("previews a long reason, then expands and collapses the unchanged text", async () => {
  const preview = `처음${"😀".repeat(118)}`;
  const rest = " 마지막 부분 <b>문자 그대로</b> <SECRET>.";
  const reason = preview + rest;
  viewSessions([{ ...worker, selectionReason: reason }]);
  const timeline = within(await screen.findByRole("region", { name: "Session timeline" }));
  const more = await timeline.findByRole("button", { name: "고른 이유 더 보기" });
  expect(more.getAttribute("aria-expanded")).toBe("false");
  expect(timeline.getByText(`${preview}…`)).toBeTruthy();
  expect(timeline.queryByText(reason)).toBeNull();

  const user = userEvent.setup();
  await user.click(more);
  const less = timeline.getByRole("button", { name: "고른 이유 접기" });
  expect(less.getAttribute("aria-expanded")).toBe("true");
  expect(timeline.getByText(reason).textContent).toBe(reason);
  expect(timeline.getAllByRole("listitem")[0]?.querySelector("b, secret")).toBeNull();

  await user.click(less);
  expect(timeline.getByText(`${preview}…`)).toBeTruthy();
  expect(timeline.queryByText(reason)).toBeNull();
});
