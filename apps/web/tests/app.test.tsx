import { type MessageEnvelope, PROTOCOL_SCHEMA_VERSION } from "@cow-harness/protocol";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App";
import type { DecisionView, ThreadDetail, ThreadView } from "../src/api/types";
import { WRITE_DEADLINE_MS } from "../src/api/write-deadline";
import { DecisionCard } from "../src/components/DecisionCard";
import { createMessageSubmissionStore } from "../src/components/MessageForm";
import {
  CARD,
  COMPLETE_SETUP,
  chatEvent,
  eventId,
  PROJECT,
  streamEntry,
  THREAD,
  TS,
} from "./fixtures";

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
  issueId: null,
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

function fakeServer(status: DecisionView["status"] = "open", demandDrivenStream = false) {
  let streamDrained: (() => void) | undefined;
  let stream: ReadableStreamDefaultController<Uint8Array> | undefined;
  const history = [...messages];
  let threadCurrent = thread;
  let lifecycleCalls = 0;
  let decision = {
    ...card,
    status,
    chosen: status === "answered" ? 0 : null,
  };
  const overrides = new Map<string, (() => Promise<Response>)[]>();
  let resolveAnswer: (() => void) | undefined;
  const answer = new Promise<void>((resolve) => {
    resolveAnswer = resolve;
  });

  const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
    const address = String(input);
    const path = address.startsWith(`${window.location.origin}/`)
      ? address.slice(window.location.origin.length)
      : address;
    const override = overrides.get(path)?.shift();
    if (override) return override();
    if (path.startsWith("/api/setup/status?")) return Response.json(COMPLETE_SETUP);
    if (path.endsWith("/events")) {
      return new Response(
        new ReadableStream<Uint8Array>(
          {
            start(controller) {
              stream = controller;
            },
            pull() {
              const drained = streamDrained;
              streamDrained = undefined;
              drained?.();
            },
          },
          { highWaterMark: demandDrivenStream ? 0 : 1 },
        ),
      );
    }
    if (path.endsWith("/threads"))
      return Response.json({ threads: threadCurrent.status === "hidden" ? [] : [threadCurrent] });
    if (path.endsWith("/threads?status=hidden"))
      return Response.json({ threads: threadCurrent.status === "hidden" ? [threadCurrent] : [] });
    if (path.endsWith(`/threads/${THREAD}/lifecycle`)) {
      const { action } = JSON.parse(String(init?.body));
      const status = action === "complete" ? "done" : action === "hide" ? "hidden" : "working";
      const next = ++lifecycleCalls;
      const before = threadCurrent.status;
      threadCurrent = {
        ...threadCurrent,
        status,
        updatedAt: new Date(Date.parse(TS) + next * 1000).toISOString(),
      };
      stream?.enqueue(
        new TextEncoder().encode(
          streamEntry({
            ...chatEvent(next + 5, ""),
            schema: PROTOCOL_SCHEMA_VERSION,
            thread: THREAD,
            type: "thread.status_changed",
            payload: { action, before, after: status, threadId: THREAD },
          }),
        ),
      );
      return Response.json({ status, changed: true, accepted: true, blockers: [] });
    }
    if (path.endsWith(`/threads/${THREAD}`)) {
      return Response.json({
        thread: threadCurrent,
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
    reply(path: string, handler: () => Promise<Response>) {
      const pending = overrides.get(path) ?? [];
      pending.push(handler);
      overrides.set(path, pending);
    },
    // With no prefetch, the next pull follows parsing the entire emitted burst.
    afterStreamEvents: (emit: () => void) =>
      new Promise<void>((resolve) => {
        streamDrained = resolve;
        emit();
      }),
    closeStream: () => stream?.close(),
    assignmentChanged: () => {
      const line = { ...chatEvent(6, ""), type: "model.assignment", payload: {} };
      stream?.enqueue(new TextEncoder().encode(streamEntry(line)));
    },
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
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

async function selectThread() {
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "Review notes (working)" }));
  await screen.findByRole("heading", { name: "Review notes" });
  return user;
}

describe("minimal web client", () => {
  it("shows lifecycle blockers and follows SSE through complete, hidden and reopened states", async () => {
    const server = fakeServer("answered");
    server.reply(`/api/threads/${THREAD}/lifecycle`, async () =>
      Response.json(
        {
          error: {
            code: "conflict",
            message: "This thread still has unfinished work.",
            retryable: false,
          },
          blockers: [
            { kind: "decision", id: CARD },
            { kind: "worker_session", id: "fixture-session" },
          ],
        },
        { status: 409 },
      ),
    );
    sessionStorage.setItem("cow.connection", JSON.stringify(connection));
    render(<App fetchImpl={server.fetchImpl} />);
    const user = await selectThread();
    const complete = screen.getByRole("button", { name: "Complete thread" });
    await user.click(complete);
    const alert = await screen.findByRole("alert");
    expect(within(alert).getByText(`Open decision: ${CARD}`)).toBeTruthy();
    expect(within(alert).getByText("Worker session: fixture-session")).toBeTruthy();
    await user.click(complete);
    expect(await screen.findByRole("button", { name: "Review notes (done)" })).toBeTruthy();
    expect(screen.getByRole("textbox", { name: "Thread message" })).toHaveProperty(
      "disabled",
      true,
    );
    await user.click(screen.getByRole("button", { name: "Hide thread" }));
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: "Review notes (done)" })).toBeNull(),
    );
    await user.click(screen.getByRole("checkbox", { name: "Show hidden threads only" }));
    expect(await screen.findByRole("button", { name: "Review notes (hidden)" })).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Reopen thread" }));
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: "Review notes (hidden)" })).toBeNull(),
    );
    await user.click(screen.getByRole("checkbox", { name: "Show hidden threads only" }));
    expect(await screen.findByRole("button", { name: "Review notes (working)" })).toBeTruthy();
    expect(screen.getByText("The notes are ready.")).toBeTruthy();
    expect(screen.getByRole("textbox", { name: "Thread message" })).toHaveProperty(
      "disabled",
      false,
    );
    expect(
      server.fetchImpl.mock.calls.filter(([input]) => String(input).endsWith("/events")),
    ).toHaveLength(1);
  });

  it.each(["", window.location.origin])(
    "connects, persists, reloads and disconnects with same-origin address %j",
    async (baseUrl) => {
      const user = userEvent.setup();
      const { fetchImpl } = fakeServer();
      const mounted = render(<App fetchImpl={fetchImpl} />);
      expect(screen.getByLabelText<HTMLSelectElement>("토큰 저장 방식").value).toBe("tab");
      if (baseUrl !== "") await user.type(screen.getByLabelText("API address (optional)"), baseUrl);
      await user.type(screen.getByLabelText("API token"), connection.token);
      await user.type(screen.getByLabelText("Project ID"), connection.projectId);
      await user.click(screen.getByRole("button", { name: "Connect" }));

      expect(await screen.findByRole("heading", { name: "Project chat" })).toBeTruthy();
      expect(JSON.parse(sessionStorage.getItem("cow.connection") ?? "null")).toEqual({
        ...connection,
        baseUrl,
      });

      mounted.unmount();
      render(<App fetchImpl={fetchImpl} />);
      expect(await screen.findByRole("heading", { name: "Project chat" })).toBeTruthy();
      await user.click(screen.getByRole("button", { name: "Disconnect" }));
      expect(sessionStorage.getItem("cow.connection")).toBeNull();
      expect(screen.getByRole("button", { name: "Connect" })).toBeTruthy();
    },
  );

  it("clears an earlier stored token on selecting memory and asks for login after reload", async () => {
    const user = userEvent.setup();
    const { fetchImpl } = fakeServer();
    const mounted = render(<App fetchImpl={fetchImpl} />);
    const cookies = document.cookie;
    const local = { ...localStorage };
    // A previous tab-mode entry may have survived until the mode is changed.
    sessionStorage.setItem("cow.connection", JSON.stringify(connection));

    await user.selectOptions(screen.getByLabelText("토큰 저장 방식"), "memory");
    expect(sessionStorage.getItem("cow.connection")).toBeNull();
    await user.type(screen.getByLabelText("API token"), connection.token);
    await user.type(screen.getByLabelText("Project ID"), connection.projectId);
    await user.click(screen.getByRole("button", { name: "Connect" }));
    expect(await screen.findByRole("heading", { name: "Project chat" })).toBeTruthy();
    expect({ ...sessionStorage }).toEqual({ "cow.token-storage": "memory" });
    expect({ ...localStorage }).toEqual(local);
    expect(document.cookie).toBe(cookies);

    mounted.unmount();
    render(<App fetchImpl={fetchImpl} />);
    expect(screen.getByText("토큰을 메모리에만 두어서 다시 로그인이 필요해요.")).toBeTruthy();
    expect(screen.getByLabelText<HTMLInputElement>("API token").value).toBe("");
    expect(screen.getByLabelText<HTMLSelectElement>("토큰 저장 방식").value).toBe("memory");

    await user.type(screen.getByLabelText("API token"), connection.token);
    await user.type(screen.getByLabelText("Project ID"), connection.projectId);
    await user.click(screen.getByRole("button", { name: "Connect" }));
    await user.click(await screen.findByRole("button", { name: "Disconnect" }));
    expect(screen.getByLabelText<HTMLInputElement>("API token").value).toBe("");
    expect({ ...sessionStorage }).toEqual({ "cow.token-storage": "memory" });
  });

  it("does not restore a stale tab credential if the saved preference is memory", () => {
    sessionStorage.setItem("cow.token-storage", "memory");
    sessionStorage.setItem("cow.connection", JSON.stringify(connection));
    const { fetchImpl } = fakeServer();
    render(<App fetchImpl={fetchImpl} />);
    expect(screen.getByRole("button", { name: "Connect" })).toBeTruthy();
    expect(sessionStorage.getItem("cow.connection")).toBeNull();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("discards a late project lookup after switching to memory mode", async () => {
    const user = userEvent.setup();
    const { fetchImpl, reply } = fakeServer();
    let resolveLookup: (response: Response) => void = () => {};
    reply(
      "/api/projects",
      () =>
        new Promise((resolve) => {
          resolveLookup = resolve;
        }),
    );
    render(<App fetchImpl={fetchImpl} />);
    await user.type(screen.getByLabelText("API token"), connection.token);
    await user.click(screen.getByRole("button", { name: "Find projects" }));
    await user.selectOptions(screen.getByLabelText("토큰 저장 방식"), "memory");
    await act(async () => {
      resolveLookup(
        Response.json({ projects: [{ id: connection.projectId, key: "APP", name: "Fixture" }] }),
      );
    });
    expect(screen.queryByLabelText("Available projects")).toBeNull();
    expect(screen.getByLabelText<HTMLInputElement>("Project ID").value).toBe("");
    expect(sessionStorage.getItem("cow.connection")).toBeNull();
  });

  it("posts a project message and displays an incoming Coordinator SSE reply once", async () => {
    sessionStorage.setItem("cow.connection", JSON.stringify(connection));
    const { fetchImpl, chat } = fakeServer();
    const user = userEvent.setup();
    render(<App fetchImpl={fetchImpl} />);
    await user.type(await screen.findByLabelText("Project message"), "Please review");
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

  it("offers host recording for an older unresolved merge without duplicating visible cards", async () => {
    const server = fakeServer();
    const older: DecisionView = {
      ...card,
      status: "answered",
      requestMessageId: eventId(8),
      chosen: 0,
      canRecordMergeHostOutcome: true,
      request: {
        ...card.request,
        question: "Older unresolved merge",
        options: card.request.options.map((option, index) => ({
          ...option,
          executes: index === 0,
        })),
        action: {
          type: "pr.merge",
          repo: "owner/fixture",
          pr: 1,
          headSha: "a".repeat(40),
          method: "squash",
        },
      },
    };
    const visible = {
      ...older,
      id: `${CARD.slice(0, -1)}1`,
      request: { ...older.request, question: "Recent unresolved merge" },
      requestMessageId: eventId(2),
    };
    const unrelated = {
      ...card,
      id: `${CARD.slice(0, -1)}2`,
      request: { ...card.request, question: "Unrelated older card" },
      requestMessageId: eventId(9),
    };
    let recorded = false;
    const recording = deferredResponse();
    const olderPage = deferredResponse();
    const historyCursor = eventId(1);
    const threadResponse = async () =>
      Response.json(
        {
          thread,
          messages: [
            ...messages.slice(0, 1),
            {
              ...envelope,
              id: visible.requestMessageId,
              kind: "decision.request",
              body: visible.request,
            },
          ],
          decisions: [...(recorded ? [] : [older]), visible, unrelated],
        } satisfies ThreadDetail,
        { headers: { "X-Cow-Thread-Older-Cursor": historyCursor } },
      );
    const threadPath = `/api/threads/${THREAD}`;
    const recordPath = `/api/decisions/${CARD}/host-outcome`;
    server.reply(threadPath, threadResponse);
    server.reply(threadPath, threadResponse);
    server.reply(`${threadPath}?cursor=${historyCursor}`, () => olderPage.pending);
    server.reply(recordPath, async () => {
      const response = await recording.pending;
      recorded = true;
      return response;
    });
    sessionStorage.setItem("cow.connection", JSON.stringify(connection));
    render(<App fetchImpl={server.fetchImpl} />);
    const user = await selectThread();
    const region = screen.getByRole("region", {
      name: "Earlier merge decisions needing confirmation",
    });
    expect(within(region).getByRole("heading", { name: older.request.question })).toBeTruthy();
    expect(screen.getAllByRole("heading", { name: visible.request.question })).toHaveLength(1);
    expect(
      within(screen.getByRole("region", { name: "Earlier open decisions" })).getByRole("heading", {
        name: unrelated.request.question,
      }),
    ).toBeTruthy();
    await user.click(within(region).getByRole("button", { name: "Review merge" }));
    const historyButton = screen.getByRole("button", { name: "이전 메시지 보기" });
    expect((historyButton as HTMLButtonElement).disabled).toBe(false);
    await user.click(historyButton);
    await user.click(within(region).getByRole("button", { name: "Host checked: not merged" }));
    expect((historyButton as HTMLButtonElement).disabled).toBe(true);
    await user.click(historyButton);
    expect(count(server, `${threadPath}?cursor=${historyCursor}`)).toBe(1);
    expect(
      server.fetchImpl.mock.calls.find(
        ([path]) => path === `${threadPath}?cursor=${historyCursor}`,
      )?.[1]?.signal?.aborted,
    ).toBe(true);
    await act(async () =>
      olderPage.release(
        Response.json({
          messages: [
            {
              ...envelope,
              id: older.requestMessageId,
              kind: "decision.request",
              body: older.request,
            },
          ],
        }),
      ),
    );
    expect(within(region).getByRole("heading", { name: older.request.question })).toBeTruthy();
    expect(server.fetchImpl).toHaveBeenCalledWith(
      recordPath,
      expect.objectContaining({
        method: "POST",
        body: '{"hostOutcome":"not_merged"}',
      }),
    );
    await act(async () => recording.release(Response.json({ hostOutcome: "not_merged" })));
    await waitFor(() =>
      expect(
        screen.queryByRole("region", { name: "Earlier merge decisions needing confirmation" }),
      ).toBeNull(),
    );
    expect(
      (screen.getByRole("button", { name: "이전 메시지 보기" }) as HTMLButtonElement).disabled,
    ).toBe(false);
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

const THREAD_PATH = `/api/threads/${THREAD}`;
const THREAD_LIST_PATH = `/api/projects/${PROJECT}/threads`;
const CHAT_PATH = `/api/projects/${PROJECT}/chat`;
const ANSWER_PATH = `/api/decisions/${CARD}/answer`;

function count(server: ReturnType<typeof fakeServer>, path: string) {
  return server.fetchImpl.mock.calls.filter(([target]) => target === path).length;
}

function deferredResponse() {
  let release: (response: Response) => void = () => {};
  const pending = new Promise<Response>((resolve) => {
    release = resolve;
  });
  return { pending, release };
}

function detail(title = thread.title) {
  return { thread: { ...thread, title }, messages, decisions: [card] } satisfies ThreadDetail;
}

it.each(["http://api.example.test", "https://api.example.test"])(
  "does not open or save cross-origin address %s entered in the form",
  async (address) => {
    const user = userEvent.setup();
    const { fetchImpl } = fakeServer();
    render(<App fetchImpl={fetchImpl} />);
    await user.type(screen.getByLabelText("API address (optional)"), address);
    await user.type(screen.getByLabelText("API token"), connection.token);
    await user.type(screen.getByLabelText("Project ID"), PROJECT);
    await user.click(screen.getByRole("button", { name: "Connect" }));
    expect((await screen.findByRole("alert")).textContent).toContain(
      "This page only supports an API address with the same origin.",
    );
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(sessionStorage.getItem("cow.connection")).toBeNull();
  },
);

it.each(["http://api.example.test", "https://api.example.test"])(
  "does not restore saved cross-origin address %s",
  (baseUrl) => {
    sessionStorage.setItem("cow.connection", JSON.stringify({ ...connection, baseUrl }));
    const { fetchImpl } = fakeServer();
    render(<App fetchImpl={fetchImpl} />);
    expect(screen.getByRole("button", { name: "Connect" })).toBeTruthy();
    expect(screen.getByRole("alert").textContent).toBe(
      "This page only supports an API address with the same origin.",
    );
    expect(fetchImpl).not.toHaveBeenCalled();
  },
);

it("serializes list and detail reads, displays the finished read, and runs one trailing refresh", async () => {
  sessionStorage.setItem("cow.connection", JSON.stringify(connection));
  const server = fakeServer("open", true);
  const firstList = deferredResponse();
  const lastList = deferredResponse();
  const firstDetail = deferredResponse();
  const lastDetail = deferredResponse();
  server.reply(THREAD_LIST_PATH, () => firstList.pending);
  server.reply(THREAD_LIST_PATH, () => lastList.pending);
  server.reply(THREAD_PATH, () => firstDetail.pending);
  server.reply(THREAD_PATH, () => lastDetail.pending);
  render(<App fetchImpl={server.fetchImpl} />);
  const user = userEvent.setup();
  await screen.findByRole("heading", { name: "Project chat" });
  await screen.findByText("Event stream: open");
  await waitFor(() => expect(count(server, THREAD_LIST_PATH)).toBe(1));
  await act(() =>
    server.afterStreamEvents(() => {
      server.note(3, "List event one");
      server.note(4, "List event two");
    }),
  );
  expect(count(server, THREAD_LIST_PATH)).toBe(1);
  await act(async () => firstList.release(Response.json({ threads: [thread] })));
  await waitFor(() => expect(count(server, THREAD_LIST_PATH)).toBe(2));
  await user.click(await screen.findByRole("button", { name: /Review notes/ }));
  expect(count(server, THREAD_PATH)).toBe(1);
  await act(() =>
    server.afterStreamEvents(() => {
      server.note(5, "Detail event one");
      server.note(6, "Detail event two");
    }),
  );
  expect(count(server, THREAD_PATH)).toBe(1);
  expect(count(server, THREAD_LIST_PATH)).toBe(2);
  await act(async () => firstDetail.release(Response.json(detail("First read"))));
  await waitFor(() => expect(count(server, THREAD_PATH)).toBe(2));
  expect(screen.getByRole("heading", { name: "First read" })).toBeTruthy();
  await act(async () => lastDetail.release(Response.json(detail("Trailing read"))));
  expect(screen.getByRole("heading", { name: "Trailing read" })).toBeTruthy();
  expect(count(server, THREAD_PATH)).toBe(2);
  await act(async () => lastList.release(Response.json({ threads: [] })));
  // The second event burst also dirtied the list while its first trailing read was pending.
  await waitFor(() => expect(count(server, THREAD_LIST_PATH)).toBe(3));
});

it("ignores a thread response after leaving that view", async () => {
  sessionStorage.setItem("cow.connection", JSON.stringify(connection));
  const server = fakeServer();
  const old = deferredResponse();
  server.reply(THREAD_PATH, () => old.pending);
  render(<App fetchImpl={server.fetchImpl} />);
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: /Review notes/ }));
  await user.click(screen.getByRole("button", { name: "Project chat" }));
  await user.click(screen.getByRole("button", { name: /Review notes/ }));
  expect(await screen.findByRole("heading", { name: thread.title })).toBeTruthy();
  await act(async () => old.release(Response.json(detail("Outdated read"))));
  expect(screen.queryByRole("heading", { name: "Outdated read" })).toBeNull();
  const read = server.fetchImpl.mock.calls.find(([path]) => path === THREAD_PATH);
  expect(read?.[1]?.signal?.aborted).toBe(true);
});

it("keeps an accepted decision answered when its thread refresh fails", async () => {
  sessionStorage.setItem("cow.connection", JSON.stringify(connection));
  const server = fakeServer();
  render(<App fetchImpl={server.fetchImpl} />);
  const user = await selectThread();
  server.reply(THREAD_PATH, async () => new Response(null, { status: 503 }));
  await user.click(screen.getByRole("button", { name: "Choose Detailed draft" }));
  await act(async () => server.finishAnswer());
  expect((await screen.findByRole("alert")).textContent).toContain("Request failed (503)");
  const section = within(screen.getByRole("region", { name: card.request.question }));
  expect(section.getByText("Answered")).toBeTruthy();
  expect(section.queryByRole("button", { name: /Choose/ })).toBeNull();
  expect(count(server, ANSWER_PATH)).toBe(1);
});

it("allows choosing again after a rejected decision submission", async () => {
  sessionStorage.setItem("cow.connection", JSON.stringify(connection));
  const server = fakeServer();
  render(<App fetchImpl={server.fetchImpl} />);
  const user = await selectThread();
  server.reply(ANSWER_PATH, async () => new Response(null, { status: 400 }));
  await user.click(screen.getByRole("button", { name: "Choose Detailed draft" }));
  expect((await screen.findByRole("alert")).textContent).toContain("Request failed (400)");
  expect(
    screen.getByRole<HTMLButtonElement>("button", { name: "Choose Short draft" }).disabled,
  ).toBe(false);
  await user.click(screen.getByRole("button", { name: "Choose Short draft" }));
  await act(async () => server.finishAnswer());
  expect(await screen.findByText("Answered")).toBeTruthy();
});

it("marks thread detail stale after a failed refresh and reconciles on stream reconnect", async () => {
  sessionStorage.setItem("cow.connection", JSON.stringify(connection));
  const server = fakeServer();
  render(<App fetchImpl={server.fetchImpl} />);
  await selectThread();
  server.reply(THREAD_PATH, async () => new Response(null, { status: 503 }));
  await act(async () => server.note(5, "Updated context"));
  expect(await screen.findByText(/Thread data may be out of date/)).toBeTruthy();
  expect(
    screen.getByRole<HTMLButtonElement>("button", { name: "Choose Short draft" }).disabled,
  ).toBe(true);
  expect(screen.getByRole("button", { name: "Refresh thread" })).toBeTruthy();
  vi.useFakeTimers();
  await act(async () => server.closeStream());
  await act(async () => vi.advanceTimersByTimeAsync(1000));
  expect(screen.getByText("Updated context")).toBeTruthy();
  expect(
    screen.getByRole<HTMLButtonElement>("button", { name: "Choose Short draft" }).disabled,
  ).toBe(false);
  expect(screen.queryByText(/Thread data may be out of date/)).toBeNull();
});

it("refreshes the workspace once when reopening after a lost event cursor", async () => {
  sessionStorage.setItem("cow.connection", JSON.stringify(connection));
  const server = fakeServer();
  const eventsPath = `/api/projects/${PROJECT}/events`;
  const threadsPath = `/api/projects/${PROJECT}/threads`;
  render(<App fetchImpl={server.fetchImpl} />);
  await selectThread();
  const before = count(server, threadsPath);
  expect(before).toBe(1);
  const replay = "Previously delivered";
  await act(async () => server.chat(replay));
  server.reply(eventsPath, async () =>
    Response.json({ error: { code: "invalid_input" } }, { status: 400 }),
  );
  server.reply(
    eventsPath,
    async () =>
      new Response(
        new ReadableStream({
          start(stream) {
            stream.enqueue(new TextEncoder().encode(streamEntry(chatEvent(5, replay))));
          },
        }),
      ),
  );

  vi.useFakeTimers();
  await act(async () => server.closeStream());
  await act(async () => vi.advanceTimersByTimeAsync(1000));
  const requests = server.fetchImpl.mock.calls.filter(([input]) => String(input) === eventsPath);
  expect(requests.map(([, init]) => new Headers(init?.headers).get("Last-Event-ID"))).toEqual([
    null,
    eventId(5),
    null,
  ]);
  expect(count(server, threadsPath)).toBe(before + 1);
  await act(async () => vi.advanceTimersByTimeAsync(30_000));
  expect(count(server, eventsPath)).toBe(3);
  expect(count(server, threadsPath)).toBe(before + 1);
});

it("reuses the key only when retrying an unconfirmed project message", async () => {
  sessionStorage.setItem("cow.connection", JSON.stringify(connection));
  const server = fakeServer();
  server.reply(CHAT_PATH, async () => {
    throw new TypeError("Network unavailable");
  });
  render(<App fetchImpl={server.fetchImpl} />);
  const user = userEvent.setup();
  const message = await screen.findByLabelText<HTMLTextAreaElement>("Project message");
  await user.type(message, "Please review the draft");
  await user.click(screen.getByRole("button", { name: "Send" }));
  expect((await screen.findByRole("alert")).textContent).toContain(
    "Delivery could not be confirmed.",
  );
  expect(message.value).toBe("Please review the draft");
  expect(count(server, CHAT_PATH)).toBe(1);
  await user.click(screen.getByRole("button", { name: "Send again" }));
  expect(count(server, CHAT_PATH)).toBe(2);
  expect(screen.queryByRole("alert")).toBeNull();
  expect(message.value).toBe("");
  await user.type(message, "Please review the draft");
  await user.click(screen.getByRole("button", { name: "Send" }));
  const sent = server.fetchImpl.mock.calls.filter(([path]) => path === CHAT_PATH);
  expect(sent).toHaveLength(3);
  const keys = sent.map(([, init]) => new Headers(init?.headers).get("Idempotency-Key"));
  expect(keys[0]).toMatch(/^[0-9a-f-]{36}$/i);
  expect(keys[1]).toBe(keys[0]);
  expect(keys[2]).toMatch(/^[0-9a-f-]{36}$/i);
  expect(keys[2]).not.toBe(keys[0]);
});

it.each([true, false])(
  "only retries the existing project chat key when Coordinator becomes unavailable (receipt accepted: %s)",
  async (accepted) => {
    sessionStorage.setItem("cow.connection", JSON.stringify(connection));
    const server = fakeServer();
    const stored = new Map<string, { messageId: string }>();
    server.reply(CHAT_PATH, async () => {
      const request = server.fetchImpl.mock.lastCall?.[1];
      const key = new Headers(request?.headers).get("Idempotency-Key");
      if (!key) throw new Error("Missing fixture submission key.");
      stored.set(key, { messageId: eventId(7) });
      throw new TypeError("Network unavailable");
    });
    const retry = deferredResponse();
    server.reply(CHAT_PATH, () => retry.pending);
    render(<App fetchImpl={server.fetchImpl} />);
    const user = userEvent.setup();
    const message = await screen.findByLabelText<HTMLTextAreaElement>("Project message");
    await user.type(message, "Exact unconfirmed draft");
    await user.click(screen.getByRole("button", { name: "Send" }));
    expect(await screen.findByText(/Delivery could not be confirmed/)).toBeTruthy();
    server.reply(`/api/setup/status?projectId=${PROJECT}`, async () =>
      Response.json({
        ...COMPLETE_SETUP,
        chatReady: { coordinator: false, orchestrator: true },
      }),
    );
    await act(async () => server.assignmentChanged());
    await screen.findByText(/모델이 준비되지 않은 채팅은 사용할 수 없습니다/);
    expect(
      screen.getByText("New messages cannot be sent while the Coordinator is unavailable."),
    ).toBeTruthy();
    const form = message.form;
    if (!form) throw new Error("Missing chat form.");
    expect(message.disabled).toBe(true);
    const resend = screen.getByRole<HTMLButtonElement>("button", { name: "Send again" });
    expect(resend.disabled).toBe(false);
    await user.click(resend);
    fireEvent.submit(form);
    const requests = server.fetchImpl.mock.calls.filter(([path]) => path === CHAT_PATH);
    expect(requests).toHaveLength(2);
    const retryRequest = requests[1]?.[1];
    expect(retryRequest?.body).toBe(requests[0]?.[1]?.body);
    const retryKey = new Headers(retryRequest?.headers).get("Idempotency-Key");
    expect(retryKey).toBe(new Headers(requests[0]?.[1]?.headers).get("Idempotency-Key"));
    const existingReceipt = retryKey === null ? undefined : stored.get(retryKey);
    expect(existingReceipt).toBeDefined();
    expect(stored.size).toBe(1);
    await act(async () =>
      retry.release(
        accepted
          ? Response.json(existingReceipt, { status: 201 })
          : Response.json({ error: { message: "Retry was refused." } }, { status: 409 }),
      ),
    );
    await waitFor(() => expect(message.value).toBe(accepted ? "" : "Exact unconfirmed draft"));
    if (!accepted) expect(screen.getByText("Retry was refused.")).toBeTruthy();
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Send" }).disabled).toBe(true);
    fireEvent.submit(form);
    expect(count(server, CHAT_PATH)).toBe(2);
  },
);

it("uses a rejection error instead of an unknown outcome for a refused message", async () => {
  sessionStorage.setItem("cow.connection", JSON.stringify(connection));
  const server = fakeServer();
  server.reply(CHAT_PATH, async () =>
    Response.json({ error: { message: "Message was rejected." } }, { status: 400 }),
  );
  render(<App fetchImpl={server.fetchImpl} />);
  const user = userEvent.setup();
  await user.type(await screen.findByLabelText("Project message"), "Please review the draft");
  await user.click(screen.getByRole("button", { name: "Send" }));
  expect(await screen.findByText("Message was rejected.")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Send" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Send again" })).toBeNull();
});

it("shows reconciliation instead of a definitive failure when an approved effect is unconfirmed", () => {
  render(
    <DecisionCard
      decision={{
        ...card,
        status: "answered",
        chosen: 0,
        execution: {
          ok: false,
          outcome: "result_unknown",
          detail: { message: "Reconcile the first attempt before retrying." },
        },
      }}
      stale={false}
      onChoose={vi.fn()}
      onAccepted={vi.fn()}
    />,
  );
  expect(
    screen.getByText("Result unknown: Reconcile the first attempt before retrying."),
  ).toBeTruthy();
  expect(screen.queryByText(/^Failed:/)).toBeNull();
});

it("shows Korean Coordinator setup guidance for a refused chat and keeps the unaccepted draft", async () => {
  sessionStorage.setItem("cow.connection", JSON.stringify(connection));
  const server = fakeServer();
  server.reply(CHAT_PATH, async () =>
    Response.json(
      {
        error: {
          code: "conflict",
          message:
            "Coordinator 모델 사용 불가(키 설정 필요). 서버 환경 변수에 키를 설정하고 재시작하거나 Models에서 사용 가능한 모델을 선택하세요.",
        },
      },
      { status: 409 },
    ),
  );
  render(<App fetchImpl={server.fetchImpl} />);
  const user = userEvent.setup();
  const draft = await screen.findByLabelText<HTMLTextAreaElement>("Project message");
  await user.type(draft, "Draft to keep");
  await user.click(screen.getByRole("button", { name: "Send" }));
  expect((await screen.findByRole("alert")).textContent).toContain(
    "Coordinator 모델 사용 불가(키 설정 필요)",
  );
  expect(screen.getByRole("button", { name: "Send" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Send again" })).toBeNull();
  expect(draft.value).toBe("Draft to keep");
  expect(count(server, CHAT_PATH)).toBe(1);
});

it("retries a lost thread delivery with the same key and clears the draft only for a valid receipt", async () => {
  sessionStorage.setItem("cow.connection", JSON.stringify(connection));
  const server = fakeServer();
  const path = `${THREAD_PATH}/messages`;
  const stored = new Map<string, { messageId: string }>();
  const requestKey = () =>
    new Headers(server.fetchImpl.mock.lastCall?.[1]?.headers).get("Idempotency-Key");
  server.reply(path, async () => {
    const key = requestKey();
    if (!key) throw new Error("Missing fixture submission key.");
    stored.set(key, { messageId: eventId(8) });
    throw new TypeError("Response was lost after storage.");
  });
  server.reply(path, async () => Response.json({ messageId: "invalid" }, { status: 201 }));
  server.reply(path, async () => {
    const key = requestKey();
    return Response.json(key === null ? undefined : stored.get(key), { status: 201 });
  });
  render(<App fetchImpl={server.fetchImpl} />);
  const user = await selectThread();
  const input = screen.getByLabelText<HTMLTextAreaElement>("Thread message");
  const detailReads = count(server, THREAD_PATH);
  await user.type(input, "Keep this exact draft.");
  await user.click(screen.getByRole("button", { name: "Send" }));
  expect(await screen.findByText(/Delivery could not be confirmed/)).toBeTruthy();
  expect(input.value).toBe("Keep this exact draft.");

  await user.click(screen.getByRole("button", { name: "Send again" }));
  expect(await screen.findByText(/Delivery could not be confirmed/)).toBeTruthy();
  expect(input.value).toBe("Keep this exact draft.");
  expect(count(server, THREAD_PATH)).toBe(detailReads);

  await user.click(screen.getByRole("button", { name: "Send again" }));
  await waitFor(() => expect(input.value).toBe(""));
  expect(screen.queryByText(/Delivery could not be confirmed/)).toBeNull();
  expect(count(server, THREAD_PATH)).toBe(detailReads + 1);
  const sent = server.fetchImpl.mock.calls.filter(([target]) => target === path);
  const keys = sent.map(([, init]) => new Headers(init?.headers).get("Idempotency-Key"));
  expect(sent.map(([, init]) => init?.body)).toEqual(
    Array(3).fill('{"text":"Keep this exact draft."}'),
  );
  expect(stored.size).toBe(1);
  expect(keys[0]).toMatch(/^[0-9a-f-]{36}$/i);
  expect(keys).toEqual([keys[0], keys[0], keys[0]]);
});

it.each([false, true])("recovers the thread submission after 403 (edited: %s)", async (edited) => {
  sessionStorage.setItem("cow.connection", JSON.stringify(connection));
  const server = fakeServer();
  const path = `${THREAD_PATH}/messages`;
  const stored = new Map<string, { messageId: string }>();
  const draft = "Keep this delivery.";
  const requestKey = () =>
    new Headers(server.fetchImpl.mock.lastCall?.[1]?.headers).get("Idempotency-Key");
  const storeOrReplay = () => {
    const key = requestKey();
    if (key === null) throw new Error("Missing thread submission key.");
    const saved = stored.get(key) ?? { messageId: eventId(8 + stored.size) };
    stored.set(key, saved);
    return saved;
  };
  server.reply(path, async () => {
    storeOrReplay();
    throw new TypeError("Response was lost after storage.");
  });
  server.reply(path, async () => new Response(null, { status: 403 }));
  server.reply(path, async () => Response.json(storeOrReplay(), { status: 201 }));

  render(<App fetchImpl={server.fetchImpl} />);
  const user = await selectThread();
  await user.type(screen.getByLabelText("Thread message"), draft);
  await user.click(screen.getByRole("button", { name: "Send" }));
  await user.click(await screen.findByRole("button", { name: "Send again" }));
  expect(await screen.findByText("You no longer have access to this thread.")).toBeTruthy();
  expect(screen.queryByLabelText("Thread message")).toBeNull();
  expect(screen.queryByText(thread.goal)).toBeNull();

  await user.click(screen.getByRole("button", { name: "Refresh thread" }));
  const recovered = await screen.findByLabelText<HTMLTextAreaElement>("Thread message");
  expect(recovered.value).toBe(draft);
  if (edited) await user.type(recovered, " Changed.");
  await user.click(screen.getByRole("button", { name: edited ? "Send" : "Send again" }));
  await waitFor(() => expect(recovered.value).toBe(""));

  const sent = server.fetchImpl.mock.calls.filter(([target]) => target === path);
  const keys = sent.map(([, init]) => new Headers(init?.headers).get("Idempotency-Key"));
  expect(sent.map(([, init]) => JSON.parse(String(init?.body)).text)).toEqual([
    draft,
    draft,
    edited ? `${draft} Changed.` : draft,
  ]);
  expect(keys[0]).toMatch(/^[0-9a-f-]{36}$/i);
  expect(keys[1]).toBe(keys[0]);
  if (edited) {
    expect(keys[2]).not.toBe(keys[0]);
    expect(stored.size).toBe(2);
  } else {
    expect(keys[2]).toBe(keys[0]);
    expect(stored.size).toBe(1);
  }
});

it.each(["receipt", "unknown"] as const)(
  "keeps one thread send in flight across an access remount, then reconciles %s",
  async (outcome) => {
    sessionStorage.setItem("cow.connection", JSON.stringify(connection));
    const server = fakeServer();
    const path = `${THREAD_PATH}/messages`;
    const draft = "In-flight replay draft.";
    const stored = new Map<string, { messageId: string }>();
    const pending = deferredResponse();
    const save = () => {
      const key = new Headers(server.fetchImpl.mock.lastCall?.[1]?.headers).get("Idempotency-Key");
      if (key === null) throw new Error("Missing thread submission key.");
      const receipt = stored.get(key) ?? { messageId: eventId(8 + stored.size) };
      stored.set(key, receipt);
      return receipt;
    };
    server.reply(path, async () => {
      save();
      throw new TypeError("The first response was lost after storage.");
    });
    server.reply(path, () => pending.pending);
    server.reply(path, async () => Response.json(save(), { status: 201 }));

    render(<App fetchImpl={server.fetchImpl} />);
    const user = await selectThread();
    const original = screen.getByLabelText<HTMLTextAreaElement>("Thread message");
    await user.type(original, draft);
    await user.click(screen.getByRole("button", { name: "Send" }));
    await user.click(await screen.findByRole("button", { name: "Send again" }));
    await waitFor(() => expect(count(server, path)).toBe(2));

    const denyAndRestore = async (eventNumber: number) => {
      server.reply(THREAD_PATH, async () => new Response(null, { status: 403 }));
      await act(async () => server.note(eventNumber, `Access transition ${eventNumber}`));
      expect(await screen.findByText("You no longer have access to this thread.")).toBeTruthy();
      expect(screen.queryByLabelText("Thread message")).toBeNull();
      await user.click(screen.getByRole("button", { name: "Refresh thread" }));
      return screen.findByLabelText<HTMLTextAreaElement>("Thread message");
    };
    const remounted = await denyAndRestore(7);
    expect(remounted).not.toBe(original);
    expect(remounted.value).toBe(draft);
    expect(remounted.disabled).toBe(true);
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Sending…" }).disabled).toBe(true);
    const form = remounted.closest("form");
    if (!form) throw new Error("Missing thread form");
    fireEvent.submit(form);
    expect(count(server, path)).toBe(2);

    const receipt = [...stored.values()][0];
    if (!receipt) throw new Error("Missing saved fixture receipt");
    await act(async () =>
      pending.release(
        outcome === "receipt"
          ? Response.json(receipt, { status: 201 })
          : new Response(null, { status: 503 }),
      ),
    );
    if (outcome === "unknown") {
      expect(remounted.value).toBe(draft);
      await user.click(await screen.findByRole("button", { name: "Send again" }));
    }
    await waitFor(() => expect(remounted.value).toBe(""));
    expect(screen.queryByRole("button", { name: "Send again" })).toBeNull();
    expect(screen.queryByText(/Delivery could not be confirmed/)).toBeNull();
    const afterReceipt = await denyAndRestore(8);
    expect(afterReceipt.value).toBe("");
    expect(screen.queryByRole("button", { name: "Send again" })).toBeNull();
    const keys = server.fetchImpl.mock.calls
      .filter(([target]) => target === path)
      .map(([, init]) => new Headers(init?.headers).get("Idempotency-Key"));
    expect(keys).toHaveLength(outcome === "receipt" ? 2 : 3);
    expect(keys[0]).toMatch(/^[0-9a-f-]{36}$/i);
    expect(new Set(keys).size).toBe(1);
    expect(stored.size).toBe(1);
  },
);

it.each(["retry", "403 remount", "late receipt"] as const)(
  "releases a thread send at its deadline and reconciles %s",
  async (scenario) => {
    sessionStorage.setItem("cow.connection", JSON.stringify(connection));
    const server = fakeServer();
    const path = `${THREAD_PATH}/messages`;
    const stored = new Map<string, { messageId: string }>();
    const original = deferredResponse();
    let originalSignal: RequestInit["signal"];
    const save = () => {
      const key = new Headers(server.fetchImpl.mock.lastCall?.[1]?.headers).get("Idempotency-Key");
      if (key === null) throw new Error("Missing thread submission key.");
      const receipt = stored.get(key) ?? { messageId: eventId(8 + stored.size) };
      stored.set(key, receipt);
      return receipt;
    };
    server.reply(path, () => {
      originalSignal = server.fetchImpl.mock.lastCall?.[1]?.signal;
      save();
      // Deliberately ignore abort so a late transport response is observable.
      return original.pending;
    });
    server.reply(path, async () => Response.json(save(), { status: 201 }));

    render(<App fetchImpl={server.fetchImpl} />);
    const user = await selectThread();
    const draft = "Wait for this delivery receipt.";
    const input = () => screen.getByLabelText<HTMLTextAreaElement>("Thread message");
    await user.type(input(), draft);

    vi.useFakeTimers();
    try {
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Send" }));
      });
      expect(count(server, path)).toBe(1);
      expect(originalSignal?.aborted).toBe(false);
      expect(input().disabled).toBe(true);

      let elapsed = 0;
      if (scenario === "403 remount") {
        const beforeRemount = input();
        server.reply(THREAD_PATH, async () => new Response(null, { status: 403 }));
        await act(async () => server.note(7, "Lost thread access."));
        // SSE-triggered thread reads are coalesced before starting.
        elapsed = 300;
        await act(async () => vi.advanceTimersByTimeAsync(elapsed));
        expect(screen.queryByLabelText("Thread message")).toBeNull();
        await act(async () => {
          fireEvent.click(screen.getByRole("button", { name: "Refresh thread" }));
        });
        expect(input()).not.toBe(beforeRemount);
      }
      await act(async () => vi.advanceTimersByTimeAsync(WRITE_DEADLINE_MS - elapsed - 1));
      expect(input().disabled).toBe(true);
      expect(originalSignal?.aborted).toBe(false);
      await act(async () => vi.advanceTimersByTimeAsync(1));
      expect(originalSignal?.aborted).toBe(true);
      expect(input().value).toBe(draft);
      expect(input().disabled).toBe(false);
      const retry = screen.getByRole<HTMLButtonElement>("button", { name: "Send again" });
      expect(retry.disabled).toBe(false);
      expect(count(server, path)).toBe(1);

      if (scenario === "late receipt") {
        const receipt = [...stored.values()][0];
        if (!receipt) throw new Error("Missing saved fixture receipt.");
        await act(async () => original.release(Response.json(receipt, { status: 201 })));
      } else {
        await act(async () => {
          fireEvent.click(retry);
        });
        // An expired request must not hide the restored composer on a late denial.
        await act(async () => original.release(new Response(null, { status: 403 })));
      }
      expect(input().value).toBe("");
      expect(screen.queryByRole("button", { name: "Send again" })).toBeNull();
      const keys = server.fetchImpl.mock.calls
        .filter(([target]) => target === path)
        .map(([, init]) => new Headers(init?.headers).get("Idempotency-Key"));
      expect(keys).toHaveLength(scenario === "late receipt" ? 1 : 2);
      expect(keys[0]).toMatch(/^[0-9a-f-]{36}$/i);
      expect(new Set(keys).size).toBe(1);
      expect(stored.size).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  },
);

it.each([
  { outcome: "network", restore: true },
  { outcome: "deadline", restore: true },
  { outcome: "deadline", restore: false },
] as const)(
  "keeps a $outcome submission apart from the edited draft (restore: $restore)",
  async ({ outcome, restore }) => {
    sessionStorage.setItem("cow.connection", JSON.stringify(connection));
    const server = fakeServer();
    const path = `${THREAD_PATH}/messages`;
    const firstResponse = deferredResponse();
    const attempts: Array<{ key: string; text: string }> = [];
    const receipts = new Map<string, { messageId: string }>();
    const save = () => {
      const init = server.fetchImpl.mock.lastCall?.[1];
      const key = new Headers(init?.headers).get("Idempotency-Key");
      if (key === null || typeof init?.body !== "string") throw new Error("Missing submission.");
      const { text } = JSON.parse(init.body) as { text: string };
      attempts.push({ key, text });
      const receipt = receipts.get(key) ?? { messageId: eventId(8 + receipts.size) };
      receipts.set(key, receipt);
      return receipt;
    };
    server.reply(path, async () => {
      save();
      if (outcome === "network") throw new TypeError("Fixture lost the first response.");
      return firstResponse.pending;
    });
    server.reply(path, async () => Response.json(save(), { status: 201 }));

    render(<App fetchImpl={server.fetchImpl} />);
    const user = await selectThread();
    const input = screen.getByLabelText<HTMLTextAreaElement>("Thread message");
    const original = "The message already submitted.";
    await user.type(input, original);
    vi.useFakeTimers();
    try {
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Send" }));
      });
      if (outcome === "deadline") {
        await act(async () => vi.advanceTimersByTimeAsync(WRITE_DEADLINE_MS));
      }
      expect(screen.getByRole("button", { name: "Send again" })).toBeTruthy();
      expect(screen.getByText(/Delivery could not be confirmed/)).toBeTruthy();

      const changed = `${original} Edited.`;
      fireEvent.change(input, { target: { value: changed } });
      expect(screen.getByRole("button", { name: "Send" })).toBeTruthy();
      expect(screen.queryByText(/Delivery could not be confirmed/)).toBeNull();
      if (restore) {
        fireEvent.change(input, { target: { value: original } });
        expect(screen.getByText(/Delivery could not be confirmed/)).toBeTruthy();
      }
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: restore ? "Send again" : "Send" }));
      });
      if (outcome === "deadline") {
        await act(async () => firstResponse.release(new Response(null, { status: 503 })));
      }
      expect(input.value).toBe("");
      expect(screen.queryByText(/Delivery could not be confirmed/)).toBeNull();
      expect(attempts.map(({ text }) => text)).toEqual([original, restore ? original : changed]);
      expect(attempts[0]?.key).toMatch(/^[0-9a-f-]{36}$/i);
      expect(receipts.size).toBe(restore ? 1 : 2);
      if (restore) expect(attempts[1]?.key).toBe(attempts[0]?.key);
      else expect(attempts[1]?.key).not.toBe(attempts[0]?.key);
    } finally {
      vi.useRealTimers();
    }
  },
);

it("does not settle a newer generation or an edited draft with an expired receipt", () => {
  const store = createMessageSubmissionStore();
  store.edit("First draft");
  const old = store.begin(false, true);
  if (!old) throw new Error("Missing original request.");
  store.expire(old);
  const retry = store.begin(false, true);
  if (!retry) throw new Error("Missing retry.");
  expect(retry.key).toBe(old.key);
  store.confirm(old);
  expect(store.getSnapshot().attempt?.request).toBe(retry.request);
  expect(store.getSnapshot().attempt?.sending).toBe(true);
  store.expire(retry);
  store.edit("A different draft");
  store.confirm(retry);
  expect(store.getSnapshot()).toEqual({ text: "A different draft", error: "" });
});

it.each([false, true])(
  "ignores an obsolete same-key failure around a receipt (after: %s)",
  (after) => {
    const store = createMessageSubmissionStore();
    const unknown = new TypeError("Missing response");
    store.edit("One delivery");
    const first = store.begin(false, true);
    if (!first) throw new Error("Missing first submission");
    expect(store.begin(false, true)).toBeUndefined();
    store.fail(first, unknown);
    const second = store.begin(false, true);
    if (!second) throw new Error("Missing retry submission");
    expect(second.key).toBe(first.key);
    if (!after) {
      store.fail(first, unknown);
      expect(store.getSnapshot().attempt?.sending).toBe(true);
    }
    store.confirm({ ...second });
    if (after) store.fail(first, unknown);
    store.hide();
    expect(store.getSnapshot()).toEqual({ text: "", error: "" });
  },
);

it("drops an unconfirmed thread submission on disconnect and a new connection", async () => {
  sessionStorage.setItem("cow.connection", JSON.stringify(connection));
  const server = fakeServer();
  const path = `${THREAD_PATH}/messages`;
  const draft = "Key scoped to the connection.";
  server.reply(path, async () => {
    throw new TypeError("Response was lost.");
  });
  render(<App fetchImpl={server.fetchImpl} />);
  const user = await selectThread();
  await user.type(screen.getByLabelText("Thread message"), draft);
  await user.click(screen.getByRole("button", { name: "Send" }));
  expect(await screen.findByText(/Delivery could not be confirmed/)).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "Disconnect" }));
  await user.type(screen.getByLabelText("API token"), "second-fixture-connection");
  await user.type(screen.getByLabelText("Project ID"), connection.projectId);
  await user.click(screen.getByRole("button", { name: "Connect" }));

  const reconnected = await selectThread();
  const input = screen.getByLabelText<HTMLTextAreaElement>("Thread message");
  expect(input.value).toBe("");
  await reconnected.type(input, draft);
  await reconnected.click(screen.getByRole("button", { name: "Send" }));
  await waitFor(() => expect(input.value).toBe(""));
  const headers = server.fetchImpl.mock.calls
    .filter(([target]) => target === path)
    .map(([, init]) => new Headers(init?.headers));
  expect(headers).toHaveLength(2);
  expect(headers[0]?.get("Authorization")).toBe(`Bearer ${connection.token}`);
  expect(headers[1]?.get("Authorization")).toBe("Bearer second-fixture-connection");
  expect(headers[0]?.get("Idempotency-Key")).toMatch(/^[0-9a-f-]{36}$/i);
  expect(headers[1]?.get("Idempotency-Key")).not.toBe(headers[0]?.get("Idempotency-Key"));
});

it.each([401, 403])(
  "hides stored detail and the draft after a thread read returns %s",
  async (status) => {
    sessionStorage.setItem("cow.connection", JSON.stringify(connection));
    const server = fakeServer();
    server.reply(THREAD_PATH, async () =>
      Response.json({ thread, messages, decisions: [card] } satisfies ThreadDetail, {
        headers: { "X-Cow-Thread-Older-Cursor": encodeURIComponent(messages[0]?.id ?? "") },
      }),
    );
    render(<App fetchImpl={server.fetchImpl} />);
    const user = await selectThread();
    expect(screen.getByText("The notes are ready.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "이전 메시지 보기" })).toBeTruthy();
    await user.type(screen.getByLabelText("Thread message"), "Draft before authorization failed.");
    server.reply(THREAD_PATH, async () => new Response(null, { status }));
    await act(async () => server.note(6, "Trigger the denied refresh."));
    expect(await screen.findByText("You no longer have access to this thread.")).toBeTruthy();
    expect(screen.queryByText("The notes are ready.")).toBeNull();
    expect(screen.queryByText(thread.goal)).toBeNull();
    expect(screen.queryByLabelText("Thread message")).toBeNull();
    expect(screen.queryByRole("button", { name: "Choose Short draft" })).toBeNull();
    expect(screen.queryByRole("button", { name: "이전 메시지 보기" })).toBeNull();
  },
);

it.each([503, "network"] as const)(
  "keeps thread contents and draft on a transient %s read error",
  async (failure) => {
    sessionStorage.setItem("cow.connection", JSON.stringify(connection));
    const server = fakeServer();
    render(<App fetchImpl={server.fetchImpl} />);
    const user = await selectThread();
    const input = screen.getByLabelText<HTMLTextAreaElement>("Thread message");
    await user.type(input, "Unsent draft");
    server.reply(THREAD_PATH, async () => {
      if (failure === "network") throw new TypeError("Fixture connection interrupted.");
      return new Response(null, { status: failure });
    });
    await act(async () => server.note(6, "Later thread note"));
    expect(await screen.findByText(/Thread data may be out of date/)).toBeTruthy();
    expect(screen.getByText("The notes are ready.")).toBeTruthy();
    expect(input.value).toBe("Unsent draft");
    expect(input.disabled).toBe(false);
    await user.click(screen.getByRole("button", { name: "Refresh thread" }));
    expect(await screen.findByText("Later thread note")).toBeTruthy();
    expect(screen.queryByText(/Thread data may be out of date/)).toBeNull();
    expect(input.value).toBe("Unsent draft");
  },
);

it("shows Korean Orchestrator setup guidance and retains a refused thread draft until accepted", async () => {
  sessionStorage.setItem("cow.connection", JSON.stringify(connection));
  const server = fakeServer();
  const path = `/api/threads/${THREAD}/messages`;
  server.reply(path, async () =>
    Response.json(
      {
        error: {
          code: "conflict",
          message:
            "Orchestrator 모델 사용 불가(키 설정 필요). 서버 환경 변수에 키를 설정하고 재시작하거나 Models에서 사용 가능한 모델을 선택하세요.",
        },
      },
      { status: 409 },
    ),
  );
  render(<App fetchImpl={server.fetchImpl} />);
  const user = await selectThread();
  const draft = await screen.findByLabelText<HTMLTextAreaElement>("Thread message");
  await user.type(draft, "Thread draft to keep");
  await user.click(screen.getByRole("button", { name: "Send" }));
  expect((await screen.findByRole("alert")).textContent).toContain(
    "Orchestrator 모델 사용 불가(키 설정 필요)",
  );
  expect(draft.value).toBe("Thread draft to keep");
  expect(count(server, path)).toBe(1);
  expect(screen.queryByRole("button", { name: "Send again" })).toBeNull();

  await user.click(screen.getByRole("button", { name: "Send" }));
  await waitFor(() => expect(draft.value).toBe(""));
  expect(screen.queryByRole("alert")).toBeNull();
  expect(count(server, path)).toBe(2);
  expect(
    server.fetchImpl.mock.calls
      .filter(([target]) => target === path)
      .map(([, options]) => options?.body),
  ).toEqual([
    JSON.stringify({ text: "Thread draft to keep" }),
    JSON.stringify({ text: "Thread draft to keep" }),
  ]);
});

it("prepends older messages and retains them and the history anchor through a rolling SSE head", async () => {
  sessionStorage.setItem("cow.connection", JSON.stringify(connection));
  const server = fakeServer();
  const item = (n: number): MessageEnvelope => ({
    ...envelope,
    id: eventId(n),
    kind: "thread.note",
    body: { text: `History note ${n}` },
  });
  const cursor = eventId(4);
  const initialPath = `${THREAD_PATH}?cursor=${cursor}`;
  const initial = deferredResponse();
  server.reply(THREAD_PATH, async () =>
    Response.json(
      { ...detail(), messages: [item(4), item(5)] },
      { headers: { "X-Cow-Thread-Older-Cursor": cursor } },
    ),
  );
  server.reply(initialPath, () => initial.pending);
  render(<App fetchImpl={server.fetchImpl} />);
  const user = await selectThread();
  const label = "이전 메시지 보기";
  await user.click(screen.getByRole("button", { name: label }));
  expect((screen.getByRole("button", { name: label }) as HTMLButtonElement).disabled).toBe(true);
  expect(count(server, initialPath)).toBe(1);

  server.reply(THREAD_PATH, async () =>
    Response.json(
      { ...detail(), messages: [item(5), item(6)] },
      { headers: { "X-Cow-Thread-Older-Cursor": eventId(5) } },
    ),
  );
  await act(async () => server.note(6, "History note 6"));
  await screen.findByText("History note 6");
  const nextCursor = eventId(2);
  await act(async () =>
    initial.release(Response.json({ messages: [item(2), item(3)], nextCursor })),
  );
  expect(
    within(screen.getByRole("region", { name: thread.title }))
      .getAllByText(/^History note /)
      .map((row) => row.textContent),
  ).toEqual([
    "History note 2",
    "History note 3",
    "History note 4",
    "History note 5",
    "History note 6",
  ]);

  const finalPath = `${THREAD_PATH}?cursor=${nextCursor}`;
  server.reply(finalPath, async () => Response.json({ messages: [item(1)] }));
  await user.click(screen.getByRole("button", { name: label }));
  await screen.findByText("History note 1");
  expect(count(server, finalPath)).toBe(1);
  expect(screen.queryByRole("button", { name: label })).toBeNull();
  expect(
    within(screen.getByRole("region", { name: thread.title }))
      .getAllByText(/^History note /)
      .map((row) => row.textContent),
  ).toEqual(Array.from({ length: 6 }, (_, i) => `History note ${i + 1}`));
});

function rollingThreadNote(n: number): MessageEnvelope {
  return {
    ...envelope,
    id: `evt_${String(n).padStart(26, "0")}`,
    kind: "thread.note",
    body: { text: `Rolling note ${n}` },
  };
}

function rollingThreadNotes(first: number, last: number) {
  return Array.from({ length: last - first + 1 }, (_, i) => rollingThreadNote(first + i));
}

function rollingThreadPage(first: number, last: number) {
  const page = rollingThreadNotes(first, last);
  return Response.json(
    { ...detail(), messages: page },
    { headers: { "X-Cow-Thread-Older-Cursor": rollingThreadNote(first).id } },
  );
}

function visibleRollingNotes() {
  return screen.getAllByText(/^Rolling note /u).map((row) => row.textContent);
}

it("replaces disjoint history after more than 100 arrivals and pages from the new cursor", async () => {
  sessionStorage.setItem("cow.connection", JSON.stringify(connection));
  const server = fakeServer();
  const oldPath = `${THREAD_PATH}?cursor=${rollingThreadNote(101).id}`;
  server.reply(THREAD_PATH, async () => rollingThreadPage(101, 200));
  server.reply(oldPath, async () => Response.json({ messages: rollingThreadNotes(1, 100) }));
  render(<App fetchImpl={server.fetchImpl} />);
  const user = await selectThread();
  const label = "이전 메시지 보기";
  await user.click(screen.getByRole("button", { name: label }));
  await screen.findByText("Rolling note 1");
  expect(visibleRollingNotes()).toHaveLength(200);

  server.reply(THREAD_PATH, async () => rollingThreadPage(302, 401));
  await act(async () => server.note(7, "A disjoint head is now available."));
  await screen.findByText("Rolling note 401");
  expect(visibleRollingNotes()).toEqual(
    rollingThreadNotes(302, 401).map((_item, i) => `Rolling note ${302 + i}`),
  );

  const newPath = `${THREAD_PATH}?cursor=${rollingThreadNote(302).id}`;
  server.reply(newPath, async () =>
    Response.json({
      messages: rollingThreadNotes(202, 301),
      nextCursor: rollingThreadNote(202).id,
    }),
  );
  await user.click(screen.getByRole("button", { name: label }));
  await screen.findByText("Rolling note 202");
  expect(count(server, oldPath)).toBe(1);
  expect(count(server, newPath)).toBe(1);
  expect(visibleRollingNotes()).toEqual(
    rollingThreadNotes(202, 401).map((_item, i) => `Rolling note ${202 + i}`),
  );
});

it("keeps only the latest 100 messages after refreshing without a successful history load", async () => {
  sessionStorage.setItem("cow.connection", JSON.stringify(connection));
  const server = fakeServer();
  server.reply(THREAD_PATH, async () => rollingThreadPage(3, 102));
  render(<App fetchImpl={server.fetchImpl} />);
  await selectThread();
  expect(visibleRollingNotes()).toHaveLength(100);

  server.reply(THREAD_PATH, async () => rollingThreadPage(4, 103));
  await act(async () => server.note(8, "The rolling head advances."));
  await screen.findByText("Rolling note 103");
  expect(visibleRollingNotes()).toEqual(
    rollingThreadNotes(4, 103).map((_item, i) => `Rolling note ${4 + i}`),
  );
});

function unresolvedThreadMerge(requestMessageId: string): DecisionView {
  return {
    ...card,
    status: "answered",
    requestMessageId,
    chosen: 0,
    canRecordMergeHostOutcome: true,
    request: {
      ...card.request,
      question: "Thread outcome to record",
      options: card.request.options.map((option, index) => ({ ...option, executes: index === 0 })),
      action: {
        type: "pr.merge",
        repo: "owner/fixture",
        pr: 1,
        headSha: "a".repeat(40),
        method: "squash",
      },
    },
  };
}

function threadMergeMessage(decision: DecisionView): MessageEnvelope {
  return {
    ...envelope,
    id: decision.requestMessageId,
    kind: "decision.request",
    body: decision.request,
  };
}

function threadMergeResponse(decision: DecisionView, timeline: MessageEnvelope[], cursor?: string) {
  return Response.json(
    { thread, decisions: [decision], messages: timeline } satisfies ThreadDetail,
    cursor === undefined ? undefined : { headers: { "X-Cow-Thread-Older-Cursor": cursor } },
  );
}

function recordedThreadMerge(decision: DecisionView): DecisionView {
  return {
    ...decision,
    canRecordMergeHostOutcome: false,
    execution: {
      ok: true,
      detail: { reason: "merge_host_outcome_recorded", hostOutcome: "not_merged" },
    },
  };
}

const OUTCOME_PATH = `/api/decisions/${CARD}/host-outcome`;
const OUTCOME_TEXT = "Owner checked the host: not merged. Recording this did not run a merge.";

it.each([false, true])(
  "keeps the first merge panel through a sliding head and reconciles once after recording (failed read: %s)",
  async (failedRead) => {
    sessionStorage.setItem("cow.connection", JSON.stringify(connection));
    const server = fakeServer();
    const decision = unresolvedThreadMerge(rollingThreadNote(101).id);
    const next = rollingThreadNotes(102, 201);
    const sliding = deferredResponse();
    const recording = deferredResponse();
    const reconcile = deferredResponse();
    server.reply(THREAD_PATH, async () =>
      threadMergeResponse(
        decision,
        [threadMergeMessage(decision), ...rollingThreadNotes(102, 200)],
        decision.requestMessageId,
      ),
    );
    server.reply(THREAD_PATH, () => sliding.pending);
    server.reply(THREAD_PATH, () => reconcile.pending);
    server.reply(OUTCOME_PATH, () => recording.pending);
    render(<App fetchImpl={server.fetchImpl} />);
    const user = await selectThread();
    await user.click(screen.getByRole("button", { name: "Review merge" }));
    const panel = screen.getByRole("region", { name: "Merge decision" });
    await user.click(within(panel).getByRole("button", { name: "Host checked: not merged" }));
    const recordOptions = server.fetchImpl.mock.calls.find(([path]) => path === OUTCOME_PATH)?.[1];
    expect(recordOptions?.signal?.aborted).toBe(false);

    await act(async () => server.note(7, "Latest head advanced."));
    await waitFor(() => expect(count(server, THREAD_PATH)).toBe(2));
    const slideResponse = threadMergeResponse(decision, next, rollingThreadNote(102).id);
    await act(async () => sliding.release(slideResponse));
    expect(slideResponse.bodyUsed).toBe(true);
    expect(screen.getByRole("region", { name: "Merge decision" })).toBe(panel);
    expect(
      screen.queryByRole("region", { name: "Earlier merge decisions needing confirmation" }),
    ).toBeNull();
    expect(recordOptions?.signal?.aborted).toBe(false);
    expect(screen.queryByText("Rolling note 201")).toBeNull();

    await act(async () => recording.release(Response.json({ hostOutcome: "not_merged" })));
    expect(await within(panel).findByText(OUTCOME_TEXT)).toBeTruthy();
    await waitFor(() => expect(count(server, THREAD_PATH)).toBe(3));
    expect(recordOptions?.signal?.aborted).toBe(false);
    expect(count(server, OUTCOME_PATH)).toBe(1);

    const confirmed = () =>
      threadMergeResponse(recordedThreadMerge(decision), next, rollingThreadNote(102).id);
    if (failedRead) {
      await act(async () => reconcile.release(new Response(null, { status: 503 })));
      expect(await screen.findByText("Request failed (503).")).toBeTruthy();
      expect(within(panel).getByText(OUTCOME_TEXT)).toBeTruthy();
      server.reply(THREAD_PATH, async () => confirmed());
      await user.click(screen.getByRole("button", { name: "Refresh thread" }));
    } else {
      await act(async () => reconcile.release(confirmed()));
    }
    expect(await screen.findByText("Rolling note 201")).toBeTruthy();
    expect(visibleRollingNotes()).toHaveLength(100);
    expect(screen.queryByRole("region", { name: "Merge decision" })).toBeNull();
    expect(count(server, THREAD_PATH)).toBe(failedRead ? 4 : 3);
  },
);

it("keeps an Earlier merge card mounted when past history is parsed before recording but not rendered yet", async () => {
  sessionStorage.setItem("cow.connection", JSON.stringify(connection));
  const server = fakeServer();
  const decision = unresolvedThreadMerge(rollingThreadNote(100).id);
  const latest = rollingThreadNotes(101, 200);
  const older = deferredResponse();
  const recording = deferredResponse();
  const reconcile = deferredResponse();
  const previousPath = `${THREAD_PATH}?cursor=${rollingThreadNote(101).id}`;
  server.reply(THREAD_PATH, async () =>
    threadMergeResponse(decision, latest, rollingThreadNote(101).id),
  );
  server.reply(THREAD_PATH, () => reconcile.pending);
  server.reply(previousPath, () => older.pending);
  server.reply(OUTCOME_PATH, () => recording.pending);
  render(<App fetchImpl={server.fetchImpl} />);
  const user = await selectThread();
  const earlier = screen.getByRole("region", {
    name: "Earlier merge decisions needing confirmation",
  });
  await user.click(within(earlier).getByRole("button", { name: "Review merge" }));
  const button = within(earlier).getByRole("button", { name: "Host checked: not merged" });
  await user.click(screen.getByRole("button", { name: "이전 메시지 보기" }));
  const historyOptions = server.fetchImpl.mock.calls.find(([path]) => path === previousPath)?.[1];
  const historyResponse = Response.json({ messages: [threadMergeMessage(decision)] });

  await act(async () => {
    older.release(historyResponse);
    // Flush the parsed response and state updater, but not React's batched DOM commit.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(historyResponse.bodyUsed).toBe(true);
    expect(button.isConnected).toBe(true);
    button.click();
  });

  expect(historyOptions?.signal?.aborted).toBe(false);
  const recordOptions = server.fetchImpl.mock.calls.find(([path]) => path === OUTCOME_PATH)?.[1];
  expect(recordOptions?.signal?.aborted).toBe(false);
  expect(screen.getByRole("region", { name: "Earlier merge decisions needing confirmation" })).toBe(
    earlier,
  );
  await act(async () => recording.release(Response.json({ hostOutcome: "not_merged" })));
  expect(await within(earlier).findByText(OUTCOME_TEXT)).toBeTruthy();
  await waitFor(() => expect(count(server, THREAD_PATH)).toBe(2));
  await act(async () =>
    reconcile.release(threadMergeResponse(recordedThreadMerge(decision), latest)),
  );
  expect(
    screen.queryByRole("region", { name: "Earlier merge decisions needing confirmation" }),
  ).toBeNull();
  expect(screen.getByText(OUTCOME_TEXT)).toBeTruthy();
  expect(count(server, OUTCOME_PATH)).toBe(1);
  expect(count(server, THREAD_PATH)).toBe(2);
});

it("caps passively accumulated overlapping messages and uses the new oldest cursor to recover evicted rows", async () => {
  vi.useFakeTimers();
  sessionStorage.setItem("cow.connection", JSON.stringify(connection));
  const server = fakeServer("open", true);
  const olderPath = (first: number) => `${THREAD_PATH}?cursor=${rollingThreadNote(first).id}`;
  const firstOlderPath = olderPath(101);
  server.reply(THREAD_PATH, async () => rollingThreadPage(101, 200));
  server.reply(firstOlderPath, async () => Response.json({ messages: rollingThreadNotes(1, 100) }));

  const { container } = render(<App fetchImpl={server.fetchImpl} />);
  const visibleNotes = () =>
    Array.from(container.querySelectorAll("ol.messages > li > p"), (row) => row.textContent);
  const expectedNotes = (first: number, last: number) =>
    Array.from({ length: last - first + 1 }, (_, i) => `Rolling note ${first + i}`);
  const olderButton = () => screen.getByText("이전 메시지 보기", { selector: "button" });
  await act(async () => {});
  await act(async () =>
    fireEvent.click(screen.getByRole("button", { name: "Review notes (working)" })),
  );
  expect(visibleNotes()).toEqual(expectedNotes(101, 200));
  await act(async () => fireEvent.click(olderButton()));
  expect(visibleNotes()).toEqual(expectedNotes(1, 200));
  expect(screen.queryByText("이전 메시지 보기", { selector: "button" })).toBeNull();

  // Each full rolling head overlaps by exactly one row. Two head advances
  // cross the real 300-row limit without four timer waits and intermediate renders.
  for (const [event, first, last] of [
    [3, 1, 299],
    [4, 99, 398],
  ] as const) {
    server.reply(THREAD_PATH, async () => rollingThreadPage(last - 99, last));
    await act(async () => server.afterStreamEvents(() => server.note(event, "More notes landed.")));
    await act(async () => vi.advanceTimersByTimeAsync(300));
    expect(visibleNotes()).toEqual(expectedNotes(first, last));
  }
  expect(count(server, THREAD_PATH)).toBe(3);

  // The new oldest row is distinct from the first history cursor and the
  // latest server head's cursor. Recover precisely the evicted rows from it.
  const recoveryPath = olderPath(99);
  server.reply(recoveryPath, async () => Response.json({ messages: rollingThreadNotes(1, 98) }));
  await act(async () => fireEvent.click(olderButton()));
  expect(
    server.fetchImpl.mock.calls
      .map(([path]) => String(path))
      .filter((path) => path.startsWith(`${THREAD_PATH}?cursor=`)),
  ).toEqual([firstOlderPath, recoveryPath]);
  expect(visibleNotes()).toEqual(expectedNotes(1, 398));
});

it("reads the server-recorded outcome on return after navigation aborted the local recording", async () => {
  sessionStorage.setItem("cow.connection", JSON.stringify(connection));
  const server = fakeServer();
  const decision = unresolvedThreadMerge(rollingThreadNote(101).id);
  const timeline = [threadMergeMessage(decision), ...rollingThreadNotes(102, 200)];
  const recording = deferredResponse();
  server.reply(THREAD_PATH, async () => threadMergeResponse(decision, timeline));
  server.reply(THREAD_PATH, async () =>
    threadMergeResponse(recordedThreadMerge(decision), timeline),
  );
  server.reply(OUTCOME_PATH, () => recording.pending);
  render(<App fetchImpl={server.fetchImpl} />);
  const user = await selectThread();
  await user.click(screen.getByRole("button", { name: "Review merge" }));
  await user.click(screen.getByRole("button", { name: "Host checked: not merged" }));
  const recordedRequest = server.fetchImpl.mock.calls.find(([path]) => path === OUTCOME_PATH)?.[1];
  expect(recordedRequest?.signal?.aborted).toBe(false);
  await user.click(screen.getByRole("button", { name: "Project chat" }));
  expect(recordedRequest?.signal?.aborted).toBe(true);
  await act(async () => recording.release(Response.json({ hostOutcome: "not_merged" })));
  await user.click(screen.getByRole("button", { name: "Review notes (working)" }));
  expect(await screen.findByText(OUTCOME_TEXT)).toBeTruthy();
  expect(count(server, OUTCOME_PATH)).toBe(1);
  expect(count(server, THREAD_PATH)).toBe(2);
});
