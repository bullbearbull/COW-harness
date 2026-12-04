import type { MessageEnvelope } from "@cow-harness/protocol";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App";
import type { DecisionView, ThreadDetail, ThreadView } from "../src/api/types";
import { CARD, chatEvent, eventId, PROJECT, streamEntry, THREAD, TS } from "./fixtures";

const connection = { baseUrl: "", token: "example", projectId: PROJECT };
const actorId = "act_01JF3Q2A4B5C6D7E8F9G0H1J2K";
const thread: ThreadView = {
  id: THREAD,
  title: "Review notes",
  goal: "Document the new behavior",
  status: "working",
  checklist: {
    title: "Review checklist",
    steps: [
      { text: "Collect evidence", state: "done" },
      { text: "Confirm scope", state: "doing" },
      { text: "Finish summary", state: "todo" },
    ],
  },
  createdAt: TS,
  updatedAt: TS,
};
const card: DecisionView = {
  id: CARD,
  status: "open",
  request: {
    question: "Which draft should we use?",
    options: [
      { label: "Short draft", consequence: "Share the essentials." },
      { label: "Detailed draft", consequence: "Share the full explanation." },
    ],
    recommended: 0,
    reason: "A short summary is easier to review.",
  },
  requestMessageId: eventId(2),
  chosen: null,
  answeredAt: null,
  executedAt: null,
  execution: null,
};
const envelope = {
  ts: TS,
  threadId: THREAD,
  projectId: PROJECT,
  from: { kind: "orchestrator", id: actorId },
  to: { kind: "human", id: actorId },
  trust: "relay",
} as const;
const messages: MessageEnvelope[] = [
  { ...envelope, id: eventId(1), kind: "thread.note", body: { text: "The notes are ready." } },
  { ...envelope, id: eventId(2), kind: "decision.request", body: card.request },
];

function fakeServer(status: DecisionView["status"] = "open") {
  let stream: ReadableStreamDefaultController<Uint8Array> | undefined;
  const history = [...messages];
  let decision = {
    ...card,
    status,
    chosen: status === "answered" ? 0 : null,
  };
  let resolveAnswer: (() => void) | undefined;
  const answer = new Promise<void>((resolve) => {
    resolveAnswer = resolve;
  });

  const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
    const path = String(input);
    if (path.endsWith("/events")) {
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            stream = controller;
          },
        }),
      );
    }
    if (path.endsWith("/threads")) return Response.json({ threads: [thread] });
    if (path.endsWith(`/threads/${THREAD}`)) {
      return Response.json({
        thread,
        messages: history,
        decisions: [decision],
      } satisfies ThreadDetail);
    }
    if (path.endsWith("/chat") || path.endsWith("/messages")) {
      return Response.json({ messageId: eventId(3) }, { status: 201 });
    }
    if (path.endsWith("/answer")) {
      await answer;
      const { chosen } = JSON.parse(String(init?.body)) as { chosen: number };
      decision = { ...decision, status: "answered", chosen };
      return Response.json({ messageId: eventId(4) }, { status: 201 });
    }
    return new Response(null, { status: 404 });
  });

  return {
    fetchImpl,
    finishAnswer: () => resolveAnswer?.(),
    chat: (text: string) => {
      const chunk = new TextEncoder().encode(streamEntry(chatEvent(5, text)));
      stream?.enqueue(chunk);
    },
    note: (n: number, text: string) => {
      const message: MessageEnvelope = {
        ...envelope,
        id: eventId(n),
        kind: "thread.note",
        body: { text },
      };
      history.push(message);
      const line = {
        ...chatEvent(n, text),
        thread: THREAD,
        type: "message.thread.note",
        actor: message.from,
        payload: message,
      };
      stream?.enqueue(new TextEncoder().encode(streamEntry(line)));
    },
  };
}

beforeEach(() => sessionStorage.clear());
afterEach(cleanup);

async function selectThread() {
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "Review notes (working)" }));
  await screen.findByRole("heading", { name: "Review notes" });
  return user;
}

describe("minimal web client", () => {
  it("connects, persists the session, reloads it, and disconnects", async () => {
    const user = userEvent.setup();
    const { fetchImpl } = fakeServer();
    const mounted = render(<App fetchImpl={fetchImpl} />);
    await user.type(screen.getByLabelText("API token"), connection.token);
    await user.type(screen.getByLabelText("Project ID"), connection.projectId);
    await user.click(screen.getByRole("button", { name: "Connect" }));

    expect(await screen.findByRole("heading", { name: "Project chat" })).toBeTruthy();
    expect(JSON.parse(sessionStorage.getItem("cow.connection") ?? "null")).toEqual(connection);

    mounted.unmount();
    render(<App fetchImpl={fetchImpl} />);
    expect(await screen.findByRole("heading", { name: "Project chat" })).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Disconnect" }));
    expect(sessionStorage.getItem("cow.connection")).toBeNull();
    expect(screen.getByRole("button", { name: "Connect" })).toBeTruthy();
  });

  it("posts a project message and displays an incoming Coordinator SSE reply once", async () => {
    sessionStorage.setItem("cow.connection", JSON.stringify(connection));
    const { fetchImpl, chat } = fakeServer();
    const user = userEvent.setup();
    render(<App fetchImpl={fetchImpl} />);
    await user.type(screen.getByLabelText("Project message"), "Please review");
    await user.click(screen.getByRole("button", { name: "Send" }));
    expect(fetchImpl).toHaveBeenCalledWith(
      `/api/projects/${PROJECT}/chat`,
      expect.objectContaining({ method: "POST", body: '{"text":"Please review"}' }),
    );

    await act(async () => {
      chat("I will review it.");
      chat("I will review it.");
    });
    expect(screen.getAllByText("I will review it.")).toHaveLength(1);
    expect(screen.getByText("Coordinator")).toBeTruthy();
  });

  it("shows a thread's goal, checklist, and message", async () => {
    sessionStorage.setItem("cow.connection", JSON.stringify(connection));
    render(<App fetchImpl={fakeServer().fetchImpl} />);
    await selectThread();
    expect(screen.getByText(thread.goal)).toBeTruthy();
    expect(screen.getByText("Review checklist")).toBeTruthy();
    expect(screen.getByText("Collect evidence")).toBeTruthy();
    expect(screen.getByLabelText("done")).toBeTruthy();
    expect(screen.getByLabelText("doing")).toBeTruthy();
    expect(screen.getByLabelText("todo")).toBeTruthy();
    expect(screen.getByText("The notes are ready.")).toBeTruthy();
  });

  it("coalesces thread events into one list and detail refresh, and sends thread messages", async () => {
    sessionStorage.setItem("cow.connection", JSON.stringify(connection));
    const { fetchImpl, note } = fakeServer();
    render(<App fetchImpl={fetchImpl} />);
    const user = await selectThread();
    await act(async () => {
      note(6, "First update");
      note(7, "Second update");
    });

    expect(screen.queryByText("First update")).toBeNull();
    expect(await screen.findByText("Second update")).toBeTruthy();
    const fetchedPaths = fetchImpl.mock.calls.map(([path]) => path);
    expect(fetchedPaths.filter((path) => path === `/api/projects/${PROJECT}/threads`)).toHaveLength(
      2,
    );
    expect(fetchedPaths.filter((path) => path === `/api/threads/${THREAD}`)).toHaveLength(2);

    await user.type(screen.getByLabelText("Thread message"), "One more detail");
    await user.click(screen.getByRole("button", { name: "Send" }));
    expect(fetchImpl).toHaveBeenCalledWith(
      `/api/threads/${THREAD}/messages`,
      expect.objectContaining({ method: "POST", body: '{"text":"One more detail"}' }),
    );
  });

  it("posts the chosen index, disables all options until completion, then reloads the card", async () => {
    sessionStorage.setItem("cow.connection", JSON.stringify(connection));
    const { fetchImpl, finishAnswer } = fakeServer();
    render(<App fetchImpl={fetchImpl} />);
    const user = await selectThread();
    const section = screen.getByRole("region", { name: card.request.question });
    expect(within(section).getByText(/Recommended/)).toBeTruthy();

    await user.click(within(section).getByRole("button", { name: "Choose Detailed draft" }));
    expect(fetchImpl).toHaveBeenCalledWith(
      `/api/decisions/${CARD}/answer`,
      expect.objectContaining({ method: "POST", body: '{"chosen":1}' }),
    );
    const buttons = within(section).getAllByRole<HTMLButtonElement>("button", { name: /Choose/ });
    expect(buttons.every((button) => button.disabled)).toBe(true);
    await act(async () => finishAnswer());
    await waitFor(() => expect(within(section).getByText("Answered")).toBeTruthy());
    expect(within(section).getByText("Detailed draft").parentElement?.textContent).toContain(
      "Chosen",
    );
    expect(within(section).queryByRole("button", { name: /Choose/ })).toBeNull();
  });

  it.each(["withdrawn", "answered"] as const)(
    "does not show choose buttons for %s cards",
    async (status) => {
      sessionStorage.setItem("cow.connection", JSON.stringify(connection));
      render(<App fetchImpl={fakeServer(status).fetchImpl} />);
      await selectThread();
      const section = screen.getByRole("region", { name: card.request.question });
      expect(
        within(section).getByText(status === "withdrawn" ? "Withdrawn" : "Answered"),
      ).toBeTruthy();
      expect(within(section).queryByRole("button", { name: /Choose/ })).toBeNull();
    },
  );
});
