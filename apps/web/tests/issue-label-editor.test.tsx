import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { BoardClient, type BoardIssue, type BoardLabel } from "../src/api/board";
import { IssueDetail } from "../src/components/IssueDetail";

const connection = { baseUrl: "", projectId: "project-1", token: "fixture" };
const teamId = "team-1";
const issue: BoardIssue = {
  id: "issue-1",
  key: "APP-1",
  title: "Example issue",
  description: "Example",
  teamId,
  statusId: "open",
  threadId: null,
};
const markup = '<img src="fixture"><em>Literal</em>';
const labels: BoardLabel[] = [
  { id: "a", teamId, name: "Attached", color: "#001000" },
  { id: "b", teamId, name: "Available", color: "#001001" },
  { id: "x", teamId, name: "Concurrent", color: "#001002" },
  { id: "markup", teamId, name: markup, color: "#001003" },
];
const outsider: BoardLabel = { id: "other", teamId: "team-2", name: "Other team", color: "" };
const issueUrl = `/api/issues/${issue.id}`;

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});
const advance = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
const section = () => within(screen.getByRole("region", { name: "Labels" }));
const edit = async () => {
  fireEvent.click(section().getByRole("button", { name: "Edit labels" }));
  await advance(0);
};
const save = () => fireEvent.click(section().getByRole("button", { name: "Save labels" }));
const check = (name: string) => section().getByRole<HTMLInputElement>("checkbox", { name });

function fixture({
  team = teamId as string | null,
  initial = ["a"],
  failure,
}: {
  team?: string | null;
  initial?: string[];
  failure?: "refused" | "timeout";
} = {}) {
  let attached = initial;
  const pageReads: (string | null)[] = [];
  const teamReads: string[] = [];
  const writes: { body: { labelIds: string[] }; signal: AbortSignal | null | undefined }[] = [];
  function page(rows: BoardLabel[], cursor: string | null) {
    return Response.json({
      labels: cursor === null ? rows.slice(0, 1) : rows.slice(1),
      nextCursor: cursor === null && rows.length > 1 ? "one" : null,
    });
  }

  const fetchImpl: typeof fetch = async (input, init) => {
    const url = new URL(String(input), "https://fixture.invalid");
    const cursor = url.searchParams.get("cursor");
    if (url.pathname === issueUrl) return Response.json({ issue: { ...issue, teamId: team } });
    if (url.pathname === `${issueUrl}/labels`) {
      if (init?.method === "PUT") {
        const body = JSON.parse(String(init.body));
        writes.push({ body, signal: init.signal });
        if (failure === "refused")
          return Response.json({ error: { message: "Labels were rejected." } }, { status: 422 });
        if (failure === "timeout") return new Promise<Response>(() => {});
        attached = body.labelIds;
        return Response.json({ labels: labels.filter((row) => attached.includes(row.id)) });
      }
      pageReads.push(cursor);
      return page(
        labels.filter((row) => attached.includes(row.id)),
        cursor,
      );
    }
    if (url.pathname === `/api/teams/${teamId}/labels`) {
      teamReads.push(url.pathname);
      return page([...labels, outsider], cursor);
    }
    if (url.pathname.endsWith("/teams")) return Response.json({ teams: [], nextCursor: null });
    if (url.pathname.endsWith("/preserved-refs")) return Response.json({ refs: [] });
    const key = url.pathname.split("/").at(-1);
    return Response.json({ [key ?? ""]: [], nextCursor: null });
  };
  const api = new BoardClient(connection, fetchImpl);
  const view = (revision = 0) => (
    <IssueDetail
      api={api}
      revisionFor={(scope) => (scope === `issue:${issue.id}` ? revision : 0)}
      id={issue.id}
    />
  );
  return { view, writes, pageReads, teamReads, change: (next: string[]) => (attached = next) };
}

it("displays paged attached labels and replaces them with current-team selections", async () => {
  const f = fixture({ initial: ["a", "markup"] });
  render(f.view());
  await advance(0);
  expect(section().getByText("Attached")).toBeTruthy();
  expect(section().getByText(markup)).toBeTruthy();
  expect(screen.getByRole("region", { name: "Labels" }).querySelector("img, em")).toBeNull();
  expect(f.pageReads).toEqual([null, "one"]);
  await edit();
  expect(section().queryByText("Other team")).toBeNull();
  expect(check("Attached").checked).toBe(true);
  expect(check(markup).checked).toBe(true);
  expect(screen.getByRole("region", { name: "Labels" }).querySelector("img, em")).toBeNull();
  fireEvent.click(check("Attached"));
  fireEvent.click(check("Available"));
  save();
  await advance(0);
  expect(f.writes.map(({ body }) => body)).toEqual([{ labelIds: ["markup", "b"] }]);
  expect(section().getByText("Available")).toBeTruthy();
  expect(section().queryByText("Attached")).toBeNull();
  expect(section().queryByRole("form", { name: "Edit labels" })).toBeNull();
});

it("keeps the checked draft and shows the refusal after a failed save", async () => {
  const f = fixture({ failure: "refused" });
  render(f.view());
  await advance(0);
  await edit();
  fireEvent.click(check("Available"));
  save();
  await advance(0);
  expect(check("Available").checked).toBe(true);
  expect(section().getByRole("alert").textContent).toBe("Labels were rejected.");
  expect(f.writes.map(({ body }) => body)).toEqual([{ labelIds: ["a", "b"] }]);
});

it("rereads after timeout without automatically resending the uncertain PUT", async () => {
  const f = fixture({ failure: "timeout" });
  render(f.view());
  await advance(0);
  await edit();
  fireEvent.click(check("Available"));
  save();
  f.change(["a", "b"]);
  await advance(30_000);
  expect(f.writes).toHaveLength(1);
  expect(f.writes[0]?.signal?.aborted).toBe(true);
  expect(f.pageReads).toEqual([null, null, "one"]);
  expect(section().getByRole("alert").textContent).toContain("저장을 확인하지 못했어요.");
  expect(check("Available").checked).toBe(true);
  expect(within(section().getByRole("list")).getByText("Available")).toBeTruthy();
  await advance(30_000);
  expect(f.writes).toHaveLength(1);
});

it("retains concurrent additions from a revision-triggered read while applying draft intent", async () => {
  const f = fixture();
  const mounted = render(f.view());
  await advance(0);
  await edit();
  fireEvent.click(check("Attached"));
  fireEvent.click(check("Available"));
  f.change(["a", "x"]);
  mounted.rerender(f.view(1));
  await advance(300);
  expect(check("Concurrent").checked).toBe(true);
  expect(check("Attached").checked).toBe(false);
  save();
  await advance(0);
  expect(f.writes.map(({ body }) => body)).toEqual([{ labelIds: ["x", "b"] }]);
  expect(section().getByText("Concurrent")).toBeTruthy();
});

it("shows labels read-only for a teamless issue without requesting team options", async () => {
  const f = fixture({ team: null });
  render(f.view());
  await advance(0);
  expect(section().getByText("Attached")).toBeTruthy();
  expect(section().queryByRole("button", { name: "Edit labels" })).toBeNull();
  expect(f.teamReads).toHaveLength(0);
});
