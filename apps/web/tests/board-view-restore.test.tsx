import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it } from "vitest";
import { App } from "../src/App";
import { COMPLETE_SETUP, TS } from "./fixtures";

const FIRST = "project-one";
const SECOND = "project-two";
const TEAM = "design-team";
const STUDIO = "studio-team";
const LABEL = "research-label";
const ISSUE = "first-issue";
const title = "DES-1: Review notes";
const team = {
  id: TEAM,
  key: "DES",
  name: "Design",
  statuses: [{ id: "open", teamId: TEAM, name: "Open", type: "backlog", position: 0 }],
};
const studio = {
  id: STUDIO,
  key: "STD",
  name: "Studio",
  statuses: [{ id: "studio-open", teamId: STUDIO, name: "Open", type: "backlog", position: 0 }],
};
const label = { id: LABEL, teamId: TEAM, name: "Research", color: "blue" };
const issue = {
  id: ISSUE,
  key: "DES-1",
  title: "Review notes",
  description: "Fixture issue",
  teamId: TEAM,
  statusId: "open",
  threadId: null,
};

beforeEach(() => {
  window.history.replaceState(null, "", "/");
  sessionStorage.clear();
  sessionStorage.setItem(
    "cow.connection",
    JSON.stringify({ baseUrl: "", token: "fixture-token", projectId: FIRST }),
  );
});
afterEach(cleanup);

const page = (key: string, rows: unknown[]) => Response.json({ [key]: rows, nextCursor: null });
const fail = (message: string, status: number) => Response.json({ error: { message } }, { status });

function server() {
  let teamExists = true;
  let labelExists = true;
  let labelsFailed = false;
  let issueReadable = true;
  const requests: URL[] = [];
  const creates: string[] = [];
  let completeCreate: (() => void) | undefined;
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = new URL(String(input), "https://fixture.invalid");
    requests.push(url);
    const path = url.pathname;
    if (path === "/api/setup/status") return Response.json(COMPLETE_SETUP);
    if (path === `/api/teams/${TEAM}/labels`)
      return labelsFailed
        ? fail("Label lookup temporarily failed.", 503)
        : page("labels", labelExists ? [label] : []);
    if (path === `/api/issues/${ISSUE}`)
      return issueReadable ? Response.json({ issue }) : fail("This issue is unavailable.", 404);
    if (path.endsWith("/teams")) return page("teams", teamExists ? [team, studio] : [studio]);
    if (path.endsWith("/issues")) {
      if (init?.method === "POST") {
        const payload = JSON.parse(String(init.body)) as Pick<
          typeof issue,
          "title" | "teamId" | "statusId"
        >;
        creates.push(payload.teamId);
        return new Promise<Response>((resolve) => {
          completeCreate = () =>
            resolve(
              Response.json(
                { issue: { ...issue, ...payload, id: "created-issue", key: "DES-2" } },
                { status: 201 },
              ),
            );
        });
      }
      return page("issues", [issue]);
    }
    if (path.endsWith("/comments")) return page("comments", []);
    if (path.endsWith("/sessions")) return page("sessions", []);
    if (path.endsWith("/links")) return page("links", []);
    if (path.endsWith("/preserved-refs")) return Response.json({ refs: [] });
    if (path.endsWith("/threads")) return Response.json({ threads: [] });
    if (path.endsWith("/events")) return new Response(new ReadableStream());
    if (path.endsWith("/inbox"))
      return page("items", [
        {
          kind: "mention",
          id: "mention-1",
          issue: { id: ISSUE, key: "DES-1", title: "Review notes" },
          threadId: null,
          commentId: null,
          createdAt: TS,
        },
      ]);
    return fail("Unknown fixture route", 404);
  };
  return {
    fetchImpl,
    creates,
    releaseCreate: () => {
      if (!completeCreate) throw new Error("Expected a pending create request.");
      completeCreate();
    },
    listReads: (project = FIRST) =>
      requests.filter(({ pathname }) => pathname === `/api/projects/${project}/issues`),
    removeTeam: () => {
      teamExists = false;
    },
    removeLabel: () => {
      labelExists = false;
    },
    failLabels: (failed: boolean) => {
      labelsFailed = failed;
    },
    restrictIssue: () => {
      issueReadable = false;
    },
  };
}

const board = () => within(screen.getByRole("region", { name: "Project board" }));
const press = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
const select = (name: string) => board().getByLabelText<HTMLSelectElement>(name, { exact: true });

async function openBoard() {
  fireEvent.click(await screen.findByRole("button", { name: "Board" }));
}
async function pickFilters() {
  await board().findByRole("option", { name: "Design" });
  fireEvent.change(select("Team"), { target: { value: TEAM } });
  await board().findByRole("option", { name: "Research" });
  fireEvent.change(select("Label"), { target: { value: LABEL } });
  press("List");
}

it("restores team, label and list layout when switching away and back", async () => {
  const f = server();
  render(<App fetchImpl={f.fetchImpl} />);
  await openBoard();
  await pickFilters();
  press("Project chat");
  expect(screen.queryByRole("region", { name: "Project board" })).toBeNull();
  const before = f.listReads().length;
  await openBoard();
  await board().findByRole("option", { name: "Research" });
  expect(select("Team").value).toBe(TEAM);
  expect(select("Label").value).toBe(LABEL);
  expect(board().getByRole("button", { name: "List", pressed: true })).toBeTruthy();
  expect(
    f
      .listReads()
      .slice(before)
      .map(({ search }) => search),
  ).toEqual([`?teamId=${TEAM}&labelIds=${LABEL}`]);
});

it("restores inbox and its issue detail, reusing the detail's permission error when needed", async () => {
  const f = server();
  render(<App fetchImpl={f.fetchImpl} />);
  await openBoard();
  press("Inbox");
  expect(await board().findByRole("button", { name: "Open mentioned issue" })).toBeTruthy();
  press("Project chat");
  await openBoard();
  fireEvent.click(await board().findByRole("button", { name: "Open mentioned issue" }));
  expect(await board().findByRole("heading", { name: title })).toBeTruthy();
  press("Project chat");
  await openBoard();
  expect(await board().findByRole("heading", { name: title })).toBeTruthy();
  expect(board().getByRole("button", { name: "Back to inbox" })).toBeTruthy();
  press("Project chat");
  f.restrictIssue();
  await openBoard();
  expect((await board().findByRole("alert")).textContent).toBe("This issue is unavailable.");
  expect(board().getByRole("button", { name: "Back to inbox" })).toBeTruthy();
});

it("starts at default board state on connecting to a new project and remounting", async () => {
  const f = server();
  const app = render(<App fetchImpl={f.fetchImpl} />);
  await openBoard();
  await pickFilters();
  press("Inbox");
  press("Disconnect");
  fireEvent.change(screen.getByLabelText("API token"), { target: { value: "fixture-token" } });
  fireEvent.change(screen.getByLabelText("Project ID"), { target: { value: SECOND } });
  press("Connect");
  await openBoard();
  await board().findByRole("option", { name: "Design" });
  expect(select("Team").value).toBe("");
  expect(board().getByRole("button", { name: "Kanban", pressed: true })).toBeTruthy();
  expect(board().getByRole("button", { name: "Issues", pressed: true })).toBeTruthy();
  expect(f.listReads(SECOND).map(({ search }) => search)).toEqual([""]);
  await pickFilters();
  app.unmount();
  render(<App fetchImpl={f.fetchImpl} />);
  await openBoard();
  await board().findByRole("option", { name: "Design" });
  expect(select("Team").value).toBe("");
  expect(board().getByRole("button", { name: "Kanban", pressed: true })).toBeTruthy();
});

it("does not clear a remembered tag on a failed read, but clears it after a successful absence", async () => {
  const f = server();
  render(<App fetchImpl={f.fetchImpl} />);
  await openBoard();
  await pickFilters();
  press("Project chat");
  f.failLabels(true);
  const before = f.listReads().length;
  await openBoard();
  expect(await board().findByText("Label lookup temporarily failed.")).toBeTruthy();
  expect(
    f
      .listReads()
      .slice(before)
      .map(({ search }) => search),
  ).toEqual([`?teamId=${TEAM}&labelIds=${LABEL}`]);
  f.failLabels(false);
  f.removeLabel();
  press("Refresh labels");
  await waitFor(() => expect(f.listReads().at(-1)?.search).toBe(`?teamId=${TEAM}`));
  expect(select("Team").value).toBe(TEAM);
  expect(select("Label").value).toBe("");
  expect(board().getByRole("button", { name: "List", pressed: true })).toBeTruthy();
});

it("clears both remembered filters when a successful project-team read no longer includes the team", async () => {
  const f = server();
  render(<App fetchImpl={f.fetchImpl} />);
  await openBoard();
  await pickFilters();
  press("Project chat");
  f.removeTeam();
  const before = f.listReads().length;
  await openBoard();
  await waitFor(() => {
    expect(
      f
        .listReads()
        .slice(before)
        .map(({ search }) => search),
    ).toContain("");
  });
  expect(select("Team").value).toBe("");
  expect(board().queryByLabelText("Label", { exact: true })).toBeNull();
});

it.each([
  { leave: true, change: true },
  { leave: true, change: false },
  { leave: false, change: true },
])(
  "does not overwrite filters when a pending create completes (left: $leave, changed: $change)",
  async ({ leave, change }) => {
    const f = server();
    render(<App fetchImpl={f.fetchImpl} />);
    await openBoard();
    await pickFilters();
    press("New issue");
    fireEvent.change(board().getByLabelText("Issue title"), {
      target: { value: "Pending new issue" },
    });
    press("Create issue");
    expect(f.creates).toEqual([TEAM]);
    if (leave) {
      press("Project chat");
      await openBoard();
    }
    await within(select("Team")).findByRole("option", { name: "Studio" });
    if (change) fireEvent.change(select("Team"), { target: { value: STUDIO } });
    else await board().findByRole("option", { name: "Research" });
    const expectedTeam = change ? STUDIO : TEAM;
    expect(select("Team").value).toBe(expectedTeam);
    await act(async () => f.releaseCreate());
    expect(select("Team").value).toBe(expectedTeam);
    expect(f.listReads().at(-1)?.search).toBe(
      change ? `?teamId=${STUDIO}` : `?teamId=${TEAM}&labelIds=${LABEL}`,
    );
    expect(f.creates).toEqual([TEAM]);
  },
);

it("still clears the starting tag filter and shows the created row when nothing changed", async () => {
  const f = server();
  render(<App fetchImpl={f.fetchImpl} />);
  await openBoard();
  await pickFilters();
  press("New issue");
  fireEvent.change(board().getByLabelText("Issue title"), {
    target: { value: "Pending new issue" },
  });
  press("Create issue");
  await act(async () => f.releaseCreate());
  expect(select("Team").value).toBe(TEAM);
  expect(select("Label").value).toBe("");
  expect(await board().findByRole("button", { name: "DES-2: Pending new issue" })).toBeTruthy();
  expect(f.creates).toEqual([TEAM]);
});
