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
import type { SetupStatus } from "../src/api/setup";
import type { DecisionView, ThreadDetail } from "../src/api/types";
import { CARD, COMPLETE_SETUP, eventId, PROJECT, streamEntry, THREAD, TS } from "./fixtures";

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
const activity: BoardActivity = {
  id: "activity-first",
  sessionId: session.id,
  authorId: ACTOR,
  type: "thought",
  body: "Drafting first.",
};
const firstPrompt: BoardActivity = {
  ...activity,
  id: "activity-prompt",
  type: "prompt",
  body: "Use the configured credential <SECRET> for the draft.",
};

function withPage<T, C = null>(name: string, rows: T[], nextCursor: C | null = null) {
  return Response.json({ [name]: rows, nextCursor });
}

function fakeBoardServer(initialSetup: SetupStatus = COMPLETE_SETUP) {
  let setup = initialSetup;
  let stream: ReadableStreamDefaultController<Uint8Array> | undefined;
  let currentIssue = { ...issue };
  let currentLink = { ...link };
  let issueCursor: number | string = 2;
  let commentCursorVersion = 1;
  const commentCursor = (id: string) => `page +/=${commentCursorVersion}:${id}`;
  const comments = [
    firstComment,
    { ...firstComment, id: "comment-mention", body: "The mention is on the second page." },
    { ...firstComment, id: "comment-final", body: "A third comment." },
  ];
  let decision = { ...DECISION };
  let serial = 10;
  let issueFailure = false;
  const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
    expect(new Headers(init?.headers).get("Authorization")).toBe(`Bearer ${token}`);
    const url = new URL(String(input), "http://localhost");
    const { pathname: path, searchParams: query } = url;
    const more = query.has("cursor");
    if (path === "/api/setup/status") return Response.json(setup);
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
    for (const [endpoint, key] of [
      ["models", "models"],
      ["model-assignments", "assignments"],
      ["model-groups", "groups"],
      ["provider-accounts", "accounts"],
    ] as const) {
      if (path === `/api/projects/${PROJECT}/${endpoint}`) return Response.json({ [key]: [] });
    }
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
      if (more && query.get("cursor") !== String(issueCursor)) {
        return Response.json(
          { error: { message: "Expected the server cursor." } },
          { status: 400 },
        );
      }
      return more ? withPage("issues", [second]) : withPage("issues", [currentIssue], issueCursor);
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
      const page =
        cursor === null
          ? 0
          : comments.findIndex((comment) => commentCursor(comment.id) === cursor) + 1;
      if (page === 0 && cursor !== null)
        return Response.json(
          { error: { message: "Expected the current cursor." } },
          { status: 400 },
        );
      const entry = comments[page];
      return withPage(
        "comments",
        entry ? [entry] : [],
        comments[page + 1] && entry ? commentCursor(entry.id) : null,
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
      return withPage("activities", [firstPrompt, activity]);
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
    completeSetup() {
      setup = COMPLETE_SETUP;
    },
    commentCursor,
    setIssueCursor(cursor: number | string) {
      issueCursor = cursor;
    },
    moveMentionToFirstPage() {
      const mentionIndex = comments.findIndex(({ id }) => id === "comment-mention");
      const [mention] = comments.splice(mentionIndex, 1);
      if (mention === undefined) throw new Error("Missing mention.");
      comments.unshift({ ...mention, body: "The mention moved to page one." });
      commentCursorVersion++;
    },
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
  await user.click(await screen.findByRole("button", { name: "Board" }));
  return user;
}

describe("web project board", () => {
  it("unlocks Board and Models together once first-run setup is complete", async () => {
    const server = fakeBoardServer({
      ...COMPLETE_SETUP,
      steps: { ...COMPLETE_SETUP.steps, providers: false },
      nextStep: "providers",
      providers: [{ envName: "FIXTURE_KEY", present: false }],
    });
    const user = userEvent.setup();
    render(<App fetchImpl={server.fetchImpl} />);
    expect(await screen.findByRole("heading", { name: "First-run setup" })).toBeTruthy();
    expect(screen.getByText("FIXTURE_KEY")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Board" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Models" })).toBeNull();
    expect(server.requests()).toEqual([`/api/setup/status?projectId=${PROJECT}`]);

    server.completeSetup();
    await user.click(screen.getByRole("button", { name: "Check again" }));
    await user.click(await screen.findByRole("button", { name: "Board" }));
    expect(await screen.findByRole("button", { name: /Write the first draft/ })).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Models" }));
    expect(await screen.findByRole("heading", { name: "Assignments" })).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Project chat" }));
    expect(await screen.findByRole("heading", { name: "Project chat" })).toBeTruthy();
  });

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
    const prompt = within(sessions).getByText(firstPrompt.body);
    const timeline = prompt.closest("ol");
    if (timeline === null) throw new Error("Missing activity timeline.");
    expect(prompt.closest("li")).toBe(within(timeline).getAllByRole("listitem")[0]);
    expect(within(timeline).queryByText(/Write one concise draft/)).toBeNull();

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
    const query = new URLSearchParams({ cursor: server.commentCursor("comment-first") });
    expect(server.requests()).toContain(`/api/issues/${issue.id}/comments?${query}`);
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
    const cursor = "opaque issue page +/=:2";
    server.setIssueCursor(cursor);
    server.editIssue({ title: "Refreshed draft" });
    await user.click(screen.getByRole("button", { name: "Refresh issues" }));
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
    expect(screen.getByRole("button", { name: /Refreshed draft/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: /Review the outline/ })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Write the first draft/ })).toBeNull();
    const query = new URLSearchParams({ cursor });
    expect(server.requests()).toContain(`/api/projects/${PROJECT}/issues?${query}`);
    expect(screen.queryByRole("button", { name: "Load more issues" })).toBeNull();
  });

  it("keeps pages expanded by a mention after reloading from fresh cursors", async () => {
    const server = fakeBoardServer();
    const user = await openBoard(server);
    await user.click(screen.getByRole("button", { name: "Inbox" }));
    await user.click(await screen.findByRole("button", { name: "Open mentioned comment" }));
    expect(await screen.findByText("The mention is on the second page.")).toBeTruthy();
    expect(screen.getByText("Start with the draft.")).toBeTruthy();
    expect(screen.queryByText("A third comment.")).toBeNull();
    await act(async () => {
      server.moveMentionToFirstPage();
      server.emit("comment.edited");
    });
    expect(await screen.findByText("The mention moved to page one.")).toBeTruthy();
    expect(screen.getByText("Start with the draft.")).toBeTruthy();
    expect(screen.queryByText("The mention is on the second page.")).toBeNull();
    expect(screen.queryByText("A third comment.")).toBeNull();
    const query = new URLSearchParams({ cursor: server.commentCursor("comment-mention") });
    expect(server.requests()).toContain(`/api/issues/${issue.id}/comments?${query}`);
  });

  it("keeps Board, Models, and Project chat navigation independent", async () => {
    const server = fakeBoardServer();
    const user = await openBoard(server);
    const board = screen.getByRole("button", { name: "Board" });
    const models = screen.getByRole("button", { name: "Models" });
    const chat = screen.getByRole("button", { name: "Project chat" });
    await screen.findByRole("button", { name: /Write the first draft/ });
    expect(board.getAttribute("aria-pressed")).toBe("true");

    await user.click(models);
    expect(await screen.findByRole("heading", { name: "Assignments" })).toBeTruthy();
    expect(board.getAttribute("aria-pressed")).toBe("false");
    expect(models.getAttribute("aria-pressed")).toBe("true");

    await user.click(board);
    expect(await screen.findByRole("button", { name: /Write the first draft/ })).toBeTruthy();
    expect(models.getAttribute("aria-pressed")).toBe("false");

    await user.click(chat);
    expect(chat.getAttribute("aria-pressed")).toBe("true");
    expect(screen.queryByRole("region", { name: "Project board" })).toBeNull();
    expect(screen.queryByRole("heading", { name: "Assignments" })).toBeNull();
  });
});
