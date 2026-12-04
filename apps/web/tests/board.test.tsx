import type { EventLogLine } from "@cow-harness/protocol";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App";
import type {
  BoardActivity,
  BoardComment,
  BoardIssue,
  BoardLink,
  BoardSession,
  BoardTeam,
} from "../src/api/board";
import type { DecisionView, ThreadDetail } from "../src/api/types";
import { CARD, eventId, PROJECT, streamEntry, THREAD, TS } from "./fixtures";

const issue: BoardIssue = {
  id: "fixture-first-issue",
  teamId: "team-design",
  key: "APP-2",
  title: "Write the first draft",
  description: "Write one concise draft.\nIt should cover the main points.",
  statusId: "design-queued",
  threadId: THREAD,
};
const second: BoardIssue = {
  ...issue,
  id: "fixture-next-issue",
  key: "APP-1",
  title: "Review the outline",
  statusId: "design-review",
  threadId: null,
};
const teams: BoardTeam[] = [
  {
    id: "team-design",
    key: "DSN",
    name: "Design team",
    statuses: [
      { id: "design-review", teamId: "team-design", name: "Review", type: "started", position: 2 },
      { id: "design-queued", teamId: "team-design", name: "Queued", type: "backlog", position: 1 },
    ],
  },
  { id: "team-studio", key: "STD", name: "Studio team", statuses: [] },
];
const DECISION: DecisionView = {
  id: CARD,
  status: "open",
  request: {
    question: "Which outline should we use?",
    options: [
      { label: "Brief outline", consequence: "Keep the essentials." },
      { label: "Full outline", consequence: "Keep all proposed sections." },
    ],
    recommended: 0,
  },
  requestMessageId: eventId(9),
  chosen: null,
  answeredAt: null,
  executedAt: null,
  execution: null,
};
const ACTOR = "act_01JF3Q2A4B5C6D7E8F9G0H1J2K";
const token = "board-fixture";
const firstComment: BoardComment = {
  id: "comment-first",
  parentId: null,
  authorId: ACTOR,
  body: "Start with the draft.",
  createdAt: TS,
  editedAt: null,
};
const link: BoardLink = {
  id: "pr-link",
  kind: "pull_request",
  url: "https://example.test/changes/1",
  relation: "contributes",
  externalState: { state: "open", head: "draft-tip" },
};
const session: BoardSession = {
  id: "draft-session",
  roleId: "worker",
  model: "test model",
  effort: "low",
  state: "active",
  createdAt: TS,
};
const activity: BoardActivity = { id: "activity-first", type: "thought", body: "Drafting first." };

function withPage<T, C = null>(name: string, rows: T[], nextCursor: C | null = null) {
  return Response.json({ [name]: rows, nextCursor });
}

function fakeBoardServer() {
  let stream: ReadableStreamDefaultController<Uint8Array> | undefined;
  let currentIssue = { ...issue };
  let currentLink = { ...link };
  const comments = [
    firstComment,
    { ...firstComment, id: "comment-mention", body: "The mention is on the second page." },
  ];
  let decision = { ...DECISION };
  let serial = 10;
  let issueFailure = false;
  const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
    expect(new Headers(init?.headers).get("Authorization")).toBe(`Bearer ${token}`);
    const url = new URL(String(input), "http://localhost");
    const { pathname: path, searchParams: query } = url;
    const more = query.has("cursor");
    if (path === `/api/projects/${PROJECT}/events`) {
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            stream = controller;
          },
        }),
      );
    }
    if (path === `/api/projects/${PROJECT}/threads`) return Response.json({ threads: [] });
    if (path === `/api/projects/${PROJECT}/teams`) {
      return more ? withPage("teams", [teams[1]]) : withPage("teams", [teams[0]], "team-design");
    }
    if (path === "/api/teams/team-design/labels") {
      return withPage("labels", [
        { id: "label-research", teamId: "team-design", name: "Research", color: "blue" },
      ]);
    }
    if (path === "/api/teams/team-studio/labels") return withPage("labels", []);
    if (path === `/api/projects/${PROJECT}/issues`) {
      if (issueFailure) {
        return Response.json(
          {
            error: {
              code: "upstream",
              message: "Issues are temporarily unavailable.",
              retryable: true,
            },
          },
          { status: 503 },
        );
      }
      if (query.get("teamId") === "team-studio") return withPage("issues", []);
      if (query.get("labelIds") === "label-research") return withPage("issues", [second]);
      return more ? withPage("issues", [second]) : withPage("issues", [currentIssue], 2);
    }
    if (path === `/api/issues/${issue.id}`) return Response.json({ issue: currentIssue });
    if (path === `/api/issues/${second.id}`) return Response.json({ issue: second });
    if (path === `/api/issues/${issue.id}/comments`) {
      if (init?.method === "POST") {
        const { body } = JSON.parse(String(init.body)) as { body: string };
        const saved = { ...firstComment, id: "comment-posted", body };
        comments.splice(0, 0, saved);
        return Response.json({ comment: saved }, { status: 201 });
      }
      const cursor = query.get("cursor");
      const page = cursor === null ? 0 : comments.findIndex((comment) => comment.id === cursor) + 1;
      const entry = comments[page];
      return withPage(
        "comments",
        entry ? [entry] : [],
        comments[page + 1] && entry ? entry.id : null,
      );
    }
    if (path === `/api/issues/${second.id}/comments`) return withPage("comments", []);
    if (path.endsWith("/links")) {
      return withPage(
        "links",
        path.includes(issue.id)
          ? [
              currentLink,
              {
                ...link,
                id: "unrecorded-link",
                url: "https://example.test/changes/2",
                externalState: null,
              },
              { ...link, id: "unsafe-link", kind: "url", url: "javascript:void(0)" },
            ]
          : [],
      );
    }
    if (path.endsWith("/sessions"))
      return withPage("sessions", path.includes(issue.id) ? [session] : []);
    if (path === `/api/sessions/${session.id}/activities`)
      return withPage("activities", [activity]);
    if (path === `/api/threads/${THREAD}`) {
      return Response.json({ decisions: [decision], messages: [] } satisfies Omit<
        ThreadDetail,
        "thread"
      >);
    }
    if (path === `/api/decisions/${CARD}/answer` && init?.method === "POST") {
      const { chosen } = JSON.parse(String(init.body)) as { chosen: number };
      decision = { ...decision, status: "answered", chosen };
      return Response.json({ messageId: eventId(9) }, { status: 201 });
    }
    if (path === `/api/projects/${PROJECT}/inbox`) {
      return withPage("mentions", [
        { id: "mention-first", issueId: issue.id, commentId: "comment-mention", createdAt: TS },
        { id: "mention-body", issueId: second.id, commentId: null, createdAt: TS },
      ]);
    }
    return new Response(null, { status: 404 });
  });
  return {
    fetchImpl,
    requests: () => fetchImpl.mock.calls.map(([path]) => String(path)),
    editIssue(changed: Partial<BoardIssue>) {
      currentIssue = { ...currentIssue, ...changed };
    },
    editComment(text: string) {
      const top = comments[0];
      if (top !== undefined) comments[0] = { ...top, body: text, editedAt: TS };
    },
    editLink(state: string, head: string) {
      currentLink = { ...link, externalState: { state, head } };
    },
    failIssues(fail: boolean) {
      issueFailure = fail;
    },
    emit(type: string) {
      const line: EventLogLine = {
        id: `evt_01JF3Q2A4B5C6D7E8F9G0H1J${serial++}`,
        ts: TS,
        project: PROJECT,
        thread: null,
        type,
        schema: 2,
        actor: { kind: "human", id: ACTOR },
        trust: "principal",
        payload: { issueId: issue.id },
      };
      stream?.enqueue(new TextEncoder().encode(streamEntry(line)));
    },
  };
}

beforeEach(() => {
  sessionStorage.clear();
  sessionStorage.setItem(
    "cow.connection",
    JSON.stringify({ baseUrl: "", token, projectId: PROJECT }),
  );
});

afterEach(() => cleanup());

async function openBoard(server: ReturnType<typeof fakeBoardServer>) {
  const user = userEvent.setup();
  render(<App fetchImpl={server.fetchImpl} />);
  await user.click(screen.getByRole("button", { name: "Board" }));
  return user;
}

describe("web project board", () => {
  it("lists statuses in Kanban order, loads cursor pages, and can use a list view", async () => {
    const server = fakeBoardServer();
    const user = await openBoard(server);
    const team = await screen.findByRole("region", { name: "Design team" });
    const headings = within(team).getAllByRole("heading", { level: 4 });
    expect(headings.map((heading) => heading.textContent)).toEqual(["Queued", "Review"]);
    expect(await within(team).findByRole("button", { name: /Write the first draft/ })).toBeTruthy();
    expect(screen.getByRole("option", { name: "Studio team" })).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Load more issues" }));
    const review = within(team).getByRole("region", { name: "Review" });
    expect(await within(review).findByRole("button", { name: /Review the outline/ })).toBeTruthy();
    expect(server.requests()).toContain(`/api/projects/${PROJECT}/issues?cursor=2`);
    await user.click(screen.getByRole("button", { name: "List" }));
    expect(screen.queryByRole("region", { name: "Review" })).toBeNull();
    expect(screen.getByRole("button", { name: /Review the outline/ })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Load more issues" })).toBeNull();
  });

  it("uses the selected team and label on the server and clears the label when teams change", async () => {
    const server = fakeBoardServer();
    const user = await openBoard(server);
    await screen.findByRole("option", { name: "Design team" });
    await user.selectOptions(screen.getByLabelText("Team"), "team-design");
    const label = screen.getByLabelText("Label");
    await within(label).findByRole("option", { name: "Research" });
    await user.selectOptions(label, "label-research");
    expect(await screen.findByRole("button", { name: /Review the outline/ })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Write the first draft/ })).toBeNull();
    expect(server.requests()).toContain(
      `/api/projects/${PROJECT}/issues?teamId=team-design&labelIds=label-research`,
    );
    await user.selectOptions(screen.getByLabelText("Team"), "team-studio");
    expect(await screen.findByText("No issues match the selected filters.")).toBeTruthy();
    expect((screen.getByLabelText("Label") as HTMLSelectElement).value).toBe("");
    expect(server.requests()).toContain(`/api/projects/${PROJECT}/issues?teamId=team-studio`);
  });

  it("shows issue details, posts comments, opens activity, and reuses decisions", async () => {
    const server = fakeBoardServer();
    const user = await openBoard(server);
    await user.click(await screen.findByRole("button", { name: /Write the first draft/ }));
    expect(await screen.findByText(/Write one concise draft/)).toBeTruthy();
    expect(await screen.findByText("Start with the draft.")).toBeTruthy();
    expect(await screen.findByText(/Stored PR state: open/)).toBeTruthy();
    expect(screen.getByText(/Stored head: draft-tip/)).toBeTruthy();
    expect(screen.getByText(/Stored head: Not recorded/)).toBeTruthy();
    expect(screen.queryByRole("link", { name: "javascript:void(0)" })).toBeNull();
    expect(await screen.findByText("Plan: Not available from the API.")).toBeTruthy();
    expect(screen.getByText("Usage: Not available from the API.")).toBeTruthy();
    const sessions = screen.getByRole("region", { name: "Session timeline" });
    await user.click(within(sessions).getByText(/worker: active/));
    expect(await screen.findByText("Drafting first.")).toBeTruthy();

    await user.type(screen.getByLabelText("Issue comment"), "Ready to review.");
    await user.click(screen.getByRole("button", { name: "Send" }));
    expect(await screen.findByText("Ready to review.")).toBeTruthy();
    expect(server.fetchImpl).toHaveBeenCalledWith(
      `/api/issues/${issue.id}/comments`,
      expect.objectContaining({ method: "POST", body: '{"body":"Ready to review."}' }),
    );

    const decisions = screen.getByRole("region", { name: "Decisions in this issue’s thread" });
    await user.click(
      await within(decisions).findByRole("button", { name: "Choose Brief outline" }),
    );
    expect(await within(decisions).findByText("Answered")).toBeTruthy();
    expect(server.fetchImpl).toHaveBeenCalledWith(
      `/api/decisions/${CARD}/answer`,
      expect.objectContaining({ method: "POST", body: '{"chosen":0}' }),
    );
  });

  it("follows inbox mentions to the exact comment and labels unavailable categories", async () => {
    const server = fakeBoardServer();
    const user = await openBoard(server);
    await user.click(screen.getByRole("button", { name: "Inbox" }));
    expect(screen.getByText("Pending decisions are not available from the API.")).toBeTruthy();
    expect(screen.getByText("Blocked sessions are not available from the API.")).toBeTruthy();
    await user.click(await screen.findByRole("button", { name: "Open mentioned comment" }));
    expect(await screen.findByText("Mentioned comment.")).toBeTruthy();
    expect(screen.getByText("The mention is on the second page.")).toBeTruthy();
    expect(server.requests()).toContain(`/api/issues/${issue.id}/comments?cursor=comment-first`);
    await user.click(screen.getByRole("button", { name: "Back to inbox" }));
    await user.click(await screen.findByRole("button", { name: "Open mentioned issue" }));
    expect(await screen.findByText("This issue is not in a thread.")).toBeTruthy();
  });

  it("refreshes visible issue, comment, and link data from the project event stream", async () => {
    const server = fakeBoardServer();
    const user = await openBoard(server);
    await user.click(await screen.findByRole("button", { name: /Write the first draft/ }));
    await screen.findByText("Start with the draft.");
    await act(async () => {
      server.editIssue({ title: "Draft ready for review" });
      server.editComment("The initial comment was edited.");
      server.editLink("merged", "new-tip");
      server.emit("issue.updated");
      server.emit("comment.edited");
      server.emit("link.state_updated");
    });
    expect(await screen.findByRole("heading", { name: /Draft ready for review/ })).toBeTruthy();
    expect(await screen.findByText("The initial comment was edited.")).toBeTruthy();
    expect(await screen.findByText(/Stored PR state: merged/)).toBeTruthy();
    expect(screen.getByText(/Stored head: new-tip/)).toBeTruthy();
    expect(server.requests().filter((path) => path.endsWith("/events"))).toEqual([
      `/api/projects/${PROJECT}/events`,
    ]);
  });

  it("preserves loaded pages on a live refresh and retries failed reads", async () => {
    const server = fakeBoardServer();
    const user = await openBoard(server);
    await user.click(await screen.findByRole("button", { name: "Load more issues" }));
    await screen.findByRole("button", { name: /Review the outline/ });
    await act(async () => {
      server.failIssues(true);
      server.emit("issue.updated");
    });
    expect((await screen.findByRole("alert")).textContent).toBe(
      "Issues are temporarily unavailable.",
    );
    expect(screen.getByRole("button", { name: /Review the outline/ })).toBeTruthy();

    server.failIssues(false);
    server.editIssue({ title: "Refreshed draft" });
    await user.click(screen.getByRole("button", { name: "Refresh issues" }));
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
    expect(screen.getByRole("button", { name: /Refreshed draft/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: /Review the outline/ })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Load more issues" })).toBeNull();
  });
});
