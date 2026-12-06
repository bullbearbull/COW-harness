import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { App } from "../src/App";
import { COMPLETE_SETUP, chatEvent, eventId, PROJECT, streamEntry } from "./fixtures";

const reconnect = { name: "다시 연결" };
const connection = { baseUrl: "", token: "example", projectId: PROJECT };

function fixture() {
  const results: Response[] = [];
  const cursors: (string | null)[] = [];
  const writes: string[] = [];
  let stream: ReadableStreamDefaultController<Uint8Array> | undefined;
  const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
    const path = String(input);
    if (path.startsWith("/api/setup/status?")) return Response.json(COMPLETE_SETUP);
    if (path.endsWith("/threads")) return Response.json({ threads: [] });
    if (path.endsWith("/chat") && init?.method === "POST") {
      writes.push(String(init.body));
      return Response.json({ messageId: eventId(3) }, { status: 201 });
    }
    if (!path.endsWith("/events")) return new Response(null, { status: 404 });
    cursors.push(new Headers(init?.headers).get("Last-Event-ID"));
    return (
      results.shift() ??
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            stream = controller;
          },
        }),
      )
    );
  });
  return {
    fetchImpl,
    cursors,
    writes,
    enqueue(response: Response) {
      results.push(response);
    },
    emit(...lines: ReturnType<typeof chatEvent>[]) {
      stream?.enqueue(new TextEncoder().encode(lines.map(streamEntry).join("")));
    },
    close() {
      stream?.close();
    },
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  sessionStorage.setItem("cow.connection", JSON.stringify(connection));
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  sessionStorage.clear();
});

async function advance(ms: number) {
  await act(async () => vi.advanceTimersByTimeAsync(ms));
}

it("reconnects a failed cursor recovery without clearing messages or resending a write", async () => {
  const f = fixture();
  render(<App fetchImpl={f.fetchImpl} />);
  await act(async () => {});
  const delivered = chatEvent(1, "Earlier Coordinator response");
  await act(async () => f.emit(delivered));
  fireEvent.change(screen.getByLabelText("Project message"), {
    target: { value: "Do not resend this" },
  });
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "Send" })));
  expect(f.writes).toHaveLength(1);

  f.enqueue(Response.json({ error: { code: "invalid_input" } }, { status: 400 }));
  f.enqueue(new Response(null, { status: 503 }));
  await act(async () => f.close());
  await advance(1000);
  expect(f.cursors).toEqual([null, eventId(1), null]);
  expect(screen.getByText(/Event stream: closed/)).toBeTruthy();
  expect(screen.getByText("Earlier Coordinator response")).toBeTruthy();

  await act(async () => fireEvent.click(screen.getByRole("button", reconnect)));
  expect(f.cursors).toEqual([null, eventId(1), null, null]);
  expect(screen.queryByRole("button", reconnect)).toBeNull();
  expect(screen.getByText(/Event stream: open/)).toBeTruthy();
  // An already applied event must not reach the ordinary message handler, even
  // when the replayed envelope has a different ID.
  const duplicate = { ...chatEvent(2, "Duplicate event should not render"), id: delivered.id };
  await act(async () => f.emit(delivered, duplicate, chatEvent(4, "New Coordinator response")));
  expect(screen.getAllByText("Earlier Coordinator response")).toHaveLength(1);
  expect(screen.queryByText("Duplicate event should not render")).toBeNull();
  expect(screen.getByText("New Coordinator response")).toBeTruthy();
  expect(f.writes).toHaveLength(1);
});

it("uses the last event cursor when manually reopening a terminal stream", async () => {
  const f = fixture();
  render(<App fetchImpl={f.fetchImpl} />);
  await act(async () => {});
  await act(async () => f.emit(chatEvent(1, "Earlier Coordinator response")));
  f.enqueue(new Response(null, { status: 409 }));
  await act(async () => f.close());
  await advance(1000);
  await act(async () => fireEvent.click(screen.getByRole("button", reconnect)));
  expect(f.cursors).toEqual([null, eventId(1), eventId(1)]);
  expect(screen.getByText("Earlier Coordinator response")).toBeTruthy();
});

it("retries ordinary transient failures automatically without showing a reconnect button", async () => {
  const f = fixture();
  f.enqueue(new Response(null, { status: 503 }));
  render(<App fetchImpl={f.fetchImpl} />);
  await act(async () => {});
  expect(screen.getByText(/Event stream: retrying/)).toBeTruthy();
  expect(screen.queryByRole("button", reconnect)).toBeNull();
  await advance(1000);
  expect(f.cursors).toEqual([null, null]);
  expect(screen.getByText(/Event stream: open/)).toBeTruthy();
  expect(screen.queryByRole("button", reconnect)).toBeNull();
});

it.each([401, 403, 404])("does not offer a reconnect for terminal HTTP %s", async (status) => {
  const f = fixture();
  f.enqueue(new Response(null, { status }));
  render(<App fetchImpl={f.fetchImpl} />);
  await act(async () => {});
  expect(screen.getByText(/Event stream: closed/)).toBeTruthy();
  expect(screen.queryByRole("button", reconnect)).toBeNull();
  await advance(30_000);
  expect(f.cursors).toEqual([null]);
});
