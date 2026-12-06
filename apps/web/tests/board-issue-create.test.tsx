import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { App } from "../src/App";
import type { BoardIssue } from "../src/api/board";
import { COMPLETE_SETUP, chatEvent, PROJECT, streamEntry } from "./fixtures";

const prefix = `/api/projects/${PROJECT}`;
const issuePath = `${prefix}/issues`;
const connection = { baseUrl: "", token: "fixture", projectId: PROJECT };
const groups = [
  {
    id: "team-design",
    key: "DES",
    name: "Design",
    statuses: [
      { id: "design-queue", teamId: "team-design", name: "Queued", type: "backlog", position: 0 },
      {
        id: "design-active",
        teamId: "team-design",
        name: "In progress",
        type: "started",
        position: 1,
      },
    ],
  },
  {
    id: "team-writing",
    key: "WRT",
    name: "Writing",
    statuses: [
      { id: "writing-queue", teamId: "team-writing", name: "To do", type: "backlog", position: 0 },
    ],
  },
];
type Draft = Pick<BoardIssue, "title" | "teamId" | "statusId" | "description">;
type Mode = "ok" | "lose" | "reject";

function fixture({
  mode = "ok",
  access = true,
  setup = true,
  hideCreated = false,
}: {
  mode?: Mode;
  access?: boolean;
  setup?: boolean;
  hideCreated?: boolean;
} = {}) {
  const receipts = new Map<string, BoardIssue>();
  const writes: { key: string; draft: Draft }[] = [];
  let hidden = hideCreated;
  let stream: ReadableStreamDefaultController<Uint8Array> | undefined;
  let revisions = 0;
  const api = vi.fn<typeof fetch>(async (input, init) => {
    const path = String(input).split("?")[0];
    if (path === "/api/setup/status")
      return Response.json(setup ? COMPLETE_SETUP : { ...COMPLETE_SETUP, nextStep: "providers" });
    if (path === `${prefix}/teams`)
      return access
        ? Response.json({ teams: groups, nextCursor: null })
        : Response.json(
            { error: { code: "forbidden", message: "Project access denied." } },
            { status: 403 },
          );
    if (path === issuePath && init?.method === "POST") {
      const key = new Headers(init.headers).get("Idempotency-Key");
      if (key === null) return new Response(null, { status: 400 });
      const draft = JSON.parse(String(init.body)) as Draft;
      writes.push({ key, draft });
      if (mode === "reject")
        return Response.json(
          { error: { code: "invalid_input", message: "That status is no longer available." } },
          { status: 400 },
        );
      const prior = receipts.get(key);
      if (prior) return Response.json({ issue: prior }, { status: 201 });
      const count = receipts.size + 1;
      const issue = { ...draft, id: `issue-${count}`, key: `APP-${count}`, threadId: null };
      receipts.set(key, issue);
      if (mode === "lose" && count === 1) throw new TypeError("Fixture response lost");
      return Response.json({ issue }, { status: 201 });
    }
    if (path === issuePath) {
      const teamId = new URL(String(input), window.location.origin).searchParams.get("teamId");
      return Response.json({
        issues: hidden
          ? []
          : [...receipts.values()].filter((issue) => teamId === null || issue.teamId === teamId),
        nextCursor: null,
      });
    }
    if (path === `${prefix}/events`)
      return new Response(
        new ReadableStream({
          start(controller) {
            stream = controller;
          },
        }),
      );
    if (path === `${prefix}/threads`) return Response.json({ threads: [] });
    if (path?.startsWith("/api/issues/")) {
      const [, , , id, resource] = path.split("/");
      const issue = [...receipts.values()].find((row) => row.id === id);
      if (!resource) return Response.json({ issue });
      return Response.json({ [resource]: [], nextCursor: null });
    }
    if (path?.endsWith("/model-assignments")) return Response.json({ assignments: [] });
    return new Response(null, { status: 404 });
  });
  return {
    api,
    writes,
    receipts,
    publishIssue(change: Partial<Draft>) {
      const first = [...receipts.entries()][0];
      if (first === undefined) throw new Error("No created issue");
      const [key, before] = first;
      const after = { ...before, ...change };
      receipts.set(key, after);
      hidden = false;
      const event = {
        ...chatEvent(++revisions, "Issue updated"),
        type: "issue.updated",
        payload: {
          issueId: before.id,
          teamId: after.teamId,
          changes: { teamId: { from: before.teamId, to: after.teamId } },
        },
      };
      stream?.enqueue(new TextEncoder().encode(streamEntry(event)));
    },
  };
}

beforeEach(() => {
  sessionStorage.clear();
  sessionStorage.setItem("cow.connection", JSON.stringify(connection));
});
afterEach(cleanup);

async function openBoard(f: ReturnType<typeof fixture>, setup = true) {
  const user = userEvent.setup();
  render(<App fetchImpl={f.api} />);
  if (!setup) await user.click(await screen.findByRole("button", { name: "작업 공간으로 가기" }));
  await user.click(await screen.findByRole("button", { name: "Board" }));
  return user;
}

async function openForm(user: ReturnType<typeof userEvent.setup>) {
  const button = await screen.findByRole<HTMLButtonElement>("button", { name: "New issue" });
  await waitFor(() => expect(button.disabled).toBe(false));
  await user.click(button);
  return within(screen.getByRole("form", { name: "New issue" }));
}

it("creates one issue with the selected team and initial status, then opens it from the list", async () => {
  const f = fixture();
  const user = await openBoard(f);
  const form = await openForm(user);
  await user.type(form.getByLabelText("Issue title"), "Write the brief");
  await user.type(form.getByLabelText("Issue description"), "Include the latest numbers.");
  await user.selectOptions(form.getByLabelText("Initial status"), "design-active");
  await user.click(form.getByRole("button", { name: "Create issue" }));

  expect(f.writes).toEqual([
    {
      key: expect.stringMatching(/^[a-z0-9-]+$/i),
      draft: {
        teamId: "team-design",
        title: "Write the brief",
        description: "Include the latest numbers.",
        statusId: "design-active",
      },
    },
  ]);
  await user.click(await screen.findByRole("button", { name: "APP-1: Write the brief" }));
  expect(await screen.findByRole("heading", { name: "APP-1: Write the brief" })).toBeTruthy();
});

it("reuses the exact key after an ambiguous response, and a new issue has a new key", async () => {
  const f = fixture({ mode: "lose" });
  const user = await openBoard(f);
  const form = await openForm(user);
  await user.selectOptions(form.getByLabelText("Issue team"), "team-writing");
  expect(form.getByLabelText<HTMLSelectElement>("Initial status").value).toBe("writing-queue");
  await user.type(form.getByLabelText("Issue title"), "One issue");
  await user.click(form.getByRole("button", { name: "Create issue" }));
  expect(await form.findByRole("alert")).toHaveProperty(
    "textContent",
    expect.stringContaining("could not be confirmed"),
  );
  expect(form.getByLabelText<HTMLInputElement>("Issue title").value).toBe("One issue");
  expect(f.writes).toHaveLength(1);
  await user.click(form.getByRole("button", { name: "Retry issue creation" }));
  expect(await screen.findByRole("button", { name: "APP-1: One issue" })).toBeTruthy();
  expect(f.writes[1]).toEqual(f.writes[0]);
  expect(f.receipts.size).toBe(1);

  const another = await openForm(user);
  await user.type(another.getByLabelText("Issue title"), "One issue");
  await user.click(another.getByRole("button", { name: "Create issue" }));
  expect(await screen.findByRole("button", { name: "APP-2: One issue" })).toBeTruthy();
  expect(f.writes).toHaveLength(3);
  expect(f.writes[2]?.key).not.toBe(f.writes[1]?.key);
  expect(f.receipts.size).toBe(2);
});

it("displays a definite server error and retains the title and description", async () => {
  const f = fixture({ mode: "reject" });
  const user = await openBoard(f);
  const form = await openForm(user);
  await user.type(form.getByLabelText("Issue title"), "Keep my draft");
  await user.type(form.getByLabelText("Issue description"), "Keep these details too.");
  await user.click(form.getByRole("button", { name: "Create issue" }));
  expect((await form.findByRole("alert")).textContent).toBe("That status is no longer available.");
  expect(form.getByLabelText<HTMLInputElement>("Issue title").value).toBe("Keep my draft");
  expect(form.getByLabelText<HTMLTextAreaElement>("Issue description").value).toBe(
    "Keep these details too.",
  );
  expect(f.writes).toHaveLength(1);
  expect(f.receipts.size).toBe(0);
});

it("does not send an empty or whitespace-only required title", async () => {
  const f = fixture();
  const user = await openBoard(f);
  const form = await openForm(user);
  const button = form.getByRole<HTMLButtonElement>("button", { name: "Create issue" });
  expect(button.disabled).toBe(true);
  await user.type(form.getByLabelText("Issue title"), "   ");
  expect(button.disabled).toBe(true);
  fireEvent.submit(screen.getByRole("form", { name: "New issue" }));
  expect(f.writes).toEqual([]);
});

it.each([
  [{ access: false }, "Project access could not be verified."],
  [{ setup: false }, "Complete first-run setup to create an issue."],
] as const)("blocks issue creation when %j", async (options, reason) => {
  const f = fixture(options);
  const user = await openBoard(f, !("setup" in options));
  expect(await screen.findByText(reason)).toBeTruthy();
  const button = screen.getByRole<HTMLButtonElement>("button", { name: "New issue" });
  expect(button.disabled).toBe(true);
  await user.click(button);
  expect(screen.queryByRole("form", { name: "New issue" })).toBeNull();
  expect(f.writes).toEqual([]);
});

it.each(["trailing spaces", "change and restore", "different value", "close and reopen"] as const)(
  "uses the correct request key after an unconfirmed create: %s",
  async (change) => {
    const f = fixture({ mode: "lose" });
    const user = await openBoard(f);
    let form = await openForm(user);
    const original = "Unconfirmed issue";
    await user.type(form.getByLabelText("Issue title"), original);
    await user.click(form.getByRole("button", { name: "Create issue" }));
    expect(await form.findByRole("alert")).toBeTruthy();
    if (change === "close and reopen") {
      await user.click(form.getByRole("button", { name: "Cancel" }));
      form = await openForm(user);
      await user.clear(form.getByLabelText("Issue title"));
      await user.type(form.getByLabelText("Issue title"), original);
    } else if (change === "trailing spaces") {
      await user.type(form.getByLabelText("Issue title"), " ");
    } else {
      const title = form.getByLabelText("Issue title");
      await user.clear(title);
      await user.type(title, "Changed");
      if (change === "change and restore") {
        await user.clear(title);
        await user.type(title, original);
      }
    }
    await user.click(form.getByRole("button", { name: /^(Create issue|Retry issue creation)$/ }));
    expect(f.writes).toHaveLength(2);
    if (change === "different value") {
      expect(f.writes[1]?.key).not.toBe(f.writes[0]?.key);
      expect(f.writes[1]?.draft.title).toBe("Changed");
      expect(f.receipts.size).toBe(2);
    } else {
      expect(f.writes[1]).toEqual(f.writes[0]);
      expect(f.receipts.size).toBe(1);
    }
  },
);

it("shows a created issue immediately, then stops using its snapshot after the list confirms it", async () => {
  const f = fixture({ hideCreated: true });
  const user = await openBoard(f);
  await screen.findByRole("option", { name: "Design" });
  await user.selectOptions(screen.getByLabelText("Team", { exact: true }), "team-design");
  const form = await openForm(user);
  await user.type(form.getByLabelText("Issue title"), "New draft");
  await user.click(form.getByRole("button", { name: "Create issue" }));
  expect(await screen.findByRole("button", { name: "APP-1: New draft" })).toBeTruthy();

  await act(async () => f.publishIssue({ title: "Server title", statusId: "design-active" }));
  expect(
    await within(screen.getByRole("region", { name: "In progress" })).findByRole("button", {
      name: "APP-1: Server title",
    }),
  ).toBeTruthy();
  await act(async () => f.publishIssue({ teamId: "team-writing", statusId: "writing-queue" }));
  expect(await screen.findByText("No issues match the selected filters.")).toBeTruthy();
  expect(screen.queryByRole("button", { name: /^APP-1:/ })).toBeNull();
});
