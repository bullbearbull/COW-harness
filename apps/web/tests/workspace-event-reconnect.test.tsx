import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { App } from "../src/App";
import { openEventStream } from "../src/api/events";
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

it("keeps the incomplete usage warning after a manual reconnect before missing events arrive", async () => {
  const f = fixture();
  render(<App fetchImpl={f.fetchImpl} />);
  await act(async () => {});
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "Models" })));

  const turn = (n: number, modelName: string) => ({
    ...chatEvent(n, ""),
    type: "model.turn",
    payload: { modelName, step: 1 },
  });
  const first = turn(1, "fixture-first");
  await act(async () => f.emit(first, turn(2, "fixture-missing")));
  expect(screen.getByText("fixture-missing")).toBeTruthy();

  f.enqueue(Response.json({ error: { code: "invalid_input" } }, { status: 400 }));
  await act(async () => f.close());
  await advance(1000);
  await act(async () => f.emit(first));
  expect(screen.queryByText("fixture-missing")).toBeNull();

  f.enqueue(new Response(null, { status: 409 }));
  await act(async () => f.close());
  await advance(1000);
  const warning = "Partial usage totals. Reload the page to recount.";
  expect(screen.getByText(warning)).toBeTruthy();

  await act(async () => fireEvent.click(screen.getByRole("button", reconnect)));
  expect(screen.getByText(/Event stream: open/)).toBeTruthy();
  expect(screen.queryByText("fixture-missing")).toBeNull();
  expect(screen.getByText(warning)).toBeTruthy();
  expect(f.cursors).toEqual([null, eventId(2), null, eventId(1), eventId(1)]);
});

it("remembers new cursor-free frames across resets without refreshing duplicate recency", async () => {
  const f = fixture();
  const controller = new AbortController();
  const onEvent = vi.fn();
  const onReplayStart = vi.fn();
  const onRecoverableClose = vi.fn<(reopen: () => void) => void>();
  const numberedEvent = (n: number) => {
    const id = `evt_01JF3Q2A4B5C6D7E8F9G0H${String(n).padStart(4, "0")}`;
    return { ...chatEvent(1, "Fixture"), id };
  };
  const first = numberedEvent(1);
  const second = numberedEvent(2);
  const newest = numberedEvent(5_001);
  const invalidCursor = () => Response.json({ error: { code: "invalid_input" } }, { status: 400 });
  try {
    openEventStream({
      connection,
      signal: controller.signal,
      fetchImpl: f.fetchImpl,
      onEvent,
      onReplayStart,
      onRecoverableClose,
    });
    await advance(0);
    f.emit(...Array.from({ length: 5_000 }, (_, i) => numberedEvent(i + 1)));
    await advance(0);
    expect(onEvent).toHaveBeenCalledTimes(5_000);

    f.enqueue(invalidCursor());
    f.close();
    await advance(1000);
    f.emit(first, newest, newest, second);
    await advance(0);
    expect(onEvent.mock.calls.slice(5_000)).toEqual([[newest]]);

    f.enqueue(invalidCursor());
    f.close();
    await advance(1000);
    expect(onRecoverableClose).toHaveBeenCalledOnce();
    f.enqueue(invalidCursor());
    onRecoverableClose.mock.calls[0]?.[0]();
    await advance(0);
    f.emit(first, second, newest);
    await advance(0);

    expect(onReplayStart).toHaveBeenCalledTimes(2);
    // A duplicate first frame did not move it to the end of the bounded
    // window; only applying newest evicted it. Newest is still known.
    expect(onEvent.mock.calls.slice(5_000)).toEqual([[newest], [first]]);
    expect(f.cursors).toEqual([null, numberedEvent(5_000).id, null, second.id, second.id, null]);
  } finally {
    controller.abort();
  }
});

it.each(["automatic", "manual"] as const)(
  "protects a replay snapshot across %s cursor resume, then replaces it for a new recovery",
  async (mode) => {
    const f = fixture();
    const controller = new AbortController();
    const onEvent = vi.fn();
    const onReplayStart = vi.fn();
    const onReplayDuplicate = vi.fn();
    const onRecoverableClose = vi.fn<(reopen: () => void) => void>();
    const numberedEvent = (n: number) => ({
      ...chatEvent(1, "Fixture"),
      id: `evt_01JF3Q2A4B5C6D7E8F9G0H${String(n).padStart(4, "0")}`,
    });
    const first = numberedEvent(1);
    const second = numberedEvent(2);
    const last = numberedEvent(5_001);
    const invalidCursor = () =>
      Response.json({ error: { code: "invalid_input" } }, { status: 400 });
    try {
      openEventStream({
        connection,
        signal: controller.signal,
        fetchImpl: f.fetchImpl,
        onEvent,
        onReplayStart,
        onReplayDuplicate,
        onRecoverableClose,
      });
      await advance(0);
      f.emit(...Array.from({ length: 5_001 }, (_, i) => numberedEvent(i + 1)));
      await advance(0);
      expect(onEvent).toHaveBeenCalledTimes(5_001);
      onEvent.mockClear();

      f.enqueue(invalidCursor());
      f.close();
      await advance(1000);
      f.emit(first);
      await advance(0);
      // The old, already evicted row is re-applied, evicting second from the live window.
      expect(onEvent.mock.calls).toEqual([[first]]);
      expect(onReplayStart).toHaveBeenCalledOnce();

      if (mode === "manual") f.enqueue(new Response(null, { status: 409 }));
      f.close();
      await advance(1000);
      if (mode === "manual") {
        expect(onRecoverableClose).toHaveBeenCalledOnce();
        onRecoverableClose.mock.calls[0]?.[0]();
        await advance(0);
      } else {
        expect(onRecoverableClose).not.toHaveBeenCalled();
      }
      expect(f.cursors).toEqual(
        mode === "manual"
          ? [null, last.id, null, first.id, first.id]
          : [null, last.id, null, first.id],
      );
      f.emit(second);
      await advance(0);
      expect(onReplayStart).toHaveBeenCalledOnce();
      expect(onEvent.mock.calls).toEqual([[first]]);
      expect(onReplayDuplicate.mock.calls).toEqual([[second]]);

      // A separate lost-cursor recovery takes a fresh snapshot of the live window,
      // which no longer contains second; the old snapshot must not be merged into it.
      if (mode === "manual") f.enqueue(invalidCursor());
      else f.enqueue(new Response(null, { status: 409 }));
      f.close();
      await advance(1000);
      if (mode === "automatic") {
        expect(onRecoverableClose).toHaveBeenCalledOnce();
        f.enqueue(invalidCursor());
        onRecoverableClose.mock.calls[0]?.[0]();
        await advance(0);
      }
      expect(onReplayStart).toHaveBeenCalledTimes(2);
      expect(f.cursors.at(-1)).toBeNull();
      f.emit(second);
      await advance(0);
      expect(onEvent.mock.calls).toEqual([[first], [second]]);
      expect(onReplayDuplicate.mock.calls).toEqual([[second]]);
      expect(f.writes).toEqual([]);
    } finally {
      controller.abort();
    }
  },
);
