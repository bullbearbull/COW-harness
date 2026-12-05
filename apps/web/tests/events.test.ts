import type { EventLogLine } from "@cow-harness/protocol";
import { afterEach, expect, it, vi } from "vitest";
import { openEventStream } from "../src/api/events";
import { chatEvent, eventId, PROJECT, streamEntry } from "./fixtures";

const connection = { baseUrl: "", token: "example", projectId: PROJECT };

function response(...chunks: Uint8Array[]): Response {
  return new Response(
    new ReadableStream({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(chunk);
        controller.close();
      },
    }),
  );
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it("reconnects after the delay with the last event ID and aborts its pending stream read", async () => {
  vi.useFakeTimers();
  const onEvent = vi.fn<(line: EventLogLine) => void>();
  const onStatus = vi.fn();
  const canceled = vi.fn();
  const controller = new AbortController();
  const pending = new Response(new ReadableStream({ cancel: canceled }));
  const fetchImpl = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(response(new TextEncoder().encode(streamEntry(chatEvent(1, "Hello")))))
    .mockResolvedValueOnce(pending);

  openEventStream({
    connection,
    onEvent,
    onStatus,
    signal: controller.signal,
    fetchImpl,
    since: eventId(0),
    retryDelaysMs: [100],
  });
  await vi.advanceTimersByTimeAsync(0);
  expect(onEvent).toHaveBeenCalledOnce();
  expect(new Headers(fetchImpl.mock.calls[0]?.[1]?.headers).get("Last-Event-ID")).toBe(eventId(0));
  expect(onStatus).toHaveBeenCalledWith("retrying");
  await vi.advanceTimersByTimeAsync(99);
  expect(fetchImpl).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(1);
  expect(new Headers(fetchImpl.mock.calls[1]?.[1]?.headers).get("Last-Event-ID")).toBe(eventId(1));
  expect(new Headers(fetchImpl.mock.calls[1]?.[1]?.headers).get("Authorization")).toBe(
    "Bearer example",
  );
  controller.abort();
  await vi.advanceTimersByTimeAsync(1000);
  expect(fetchImpl).toHaveBeenCalledTimes(2);
  expect(canceled).toHaveBeenCalledOnce();
});

it("accepts a tool.call frame with its optional input hash", async () => {
  vi.useFakeTimers();
  const controller = new AbortController();
  const onEvent = vi.fn();
  const line: EventLogLine = {
    ...chatEvent(1, "Fixture"),
    type: "tool.call",
    trust: "relay",
    payload: {
      tool: "thread_open",
      callId: "fixture",
      input: { title: "<SECRET>" },
      inputHash: "ab".repeat(32),
    },
  };
  const fetchImpl = vi
    .fn<typeof fetch>()
    .mockResolvedValue(response(new TextEncoder().encode(streamEntry(line))));
  openEventStream({ connection, onEvent, signal: controller.signal, fetchImpl });
  await vi.advanceTimersByTimeAsync(0);
  expect(onEvent).toHaveBeenCalledExactlyOnceWith(line);
  controller.abort();
});

it.each([400, 401, 403, 404, 422])("closes on %i without retrying", async (status) => {
  vi.useFakeTimers();
  const onStatus = vi.fn();
  const controller = new AbortController();
  const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status }));
  openEventStream({ connection, onEvent: vi.fn(), onStatus, signal: controller.signal, fetchImpl });
  await vi.advanceTimersByTimeAsync(30_000);
  expect(onStatus).toHaveBeenCalledWith("closed", `Event stream unavailable (${status}).`);
  expect(fetchImpl).toHaveBeenCalledOnce();
  controller.abort();
});

it.each([
  ["malformed JSON", `id: ${eventId(2)}\ndata: {\n\n`],
  ["invalid schema", `id: ${eventId(2)}\ndata: {"private":"do not log"}\n\n`],
  ["mismatched ID", streamEntry(chatEvent(2, "Wrong ID")).replace(eventId(2), eventId(9))],
])("replays from the last applied event after %s", async (_name, invalid) => {
  vi.useFakeTimers();
  const controller = new AbortController();
  const onStatus = vi.fn();
  const onEvent = vi.fn();
  const canceled = vi.fn();
  const encoder = new TextEncoder();
  const accepted = chatEvent(1, "Accepted");
  const corrected = chatEvent(2, "안녕하세요");
  const valid = encoder.encode(streamEntry(corrected));
  const split = valid.findIndex((byte) => byte >= 0xe0) + 1;
  const firstResponse = new Response(
    new ReadableStream({
      start(stream) {
        stream.enqueue(
          encoder.encode(streamEntry(accepted) + invalid + streamEntry(chatEvent(3, "Later"))),
        );
      },
      cancel: canceled,
    }),
  );
  const fetchImpl = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(firstResponse)
    .mockResolvedValueOnce(response(encoder.encode(invalid)))
    .mockResolvedValueOnce(response(valid.slice(0, split), valid.slice(split)))
    .mockResolvedValueOnce(new Response(new ReadableStream()));

  openEventStream({
    connection,
    onEvent,
    onStatus,
    signal: controller.signal,
    fetchImpl,
    retryDelaysMs: [100, 200],
  });
  await vi.advanceTimersByTimeAsync(0);
  expect(onEvent).toHaveBeenCalledExactlyOnceWith(accepted);
  expect(canceled).toHaveBeenCalledOnce();
  expect(onStatus).toHaveBeenLastCalledWith(
    "retrying",
    "Invalid event. Reconnecting from the last applied event.",
  );
  await vi.advanceTimersByTimeAsync(100);
  expect(new Headers(fetchImpl.mock.calls[1]?.[1]?.headers).get("Last-Event-ID")).toBe(eventId(1));
  await vi.advanceTimersByTimeAsync(199);
  expect(fetchImpl).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(1);
  expect(new Headers(fetchImpl.mock.calls[2]?.[1]?.headers).get("Last-Event-ID")).toBe(eventId(1));
  expect(onEvent.mock.calls).toEqual([[accepted], [corrected]]);
  await vi.advanceTimersByTimeAsync(100);
  expect(new Headers(fetchImpl.mock.calls[3]?.[1]?.headers).get("Last-Event-ID")).toBe(eventId(2));
  controller.abort();
});

it("retains the cursor if the event handler fails, then accepts a frame without an SSE ID", async () => {
  vi.useFakeTimers();
  const controller = new AbortController();
  const onStatus = vi.fn();
  const onEvent = vi.fn().mockImplementationOnce(() => {
    throw new Error("private handler detail");
  });
  const event = chatEvent(1, "Retry");
  const bytes = new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`);
  const fetchImpl = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(response(bytes))
    .mockResolvedValueOnce(response(bytes))
    .mockResolvedValueOnce(new Response(new ReadableStream()));
  openEventStream({
    connection,
    onEvent,
    onStatus,
    signal: controller.signal,
    fetchImpl,
    since: eventId(0),
    retryDelaysMs: [100],
  });

  await vi.advanceTimersByTimeAsync(0);
  expect(onStatus).toHaveBeenLastCalledWith(
    "retrying",
    "Could not apply event. Reconnecting from the last applied event.",
  );
  await vi.advanceTimersByTimeAsync(100);
  expect(new Headers(fetchImpl.mock.calls[1]?.[1]?.headers).get("Last-Event-ID")).toBe(eventId(0));
  expect(onEvent.mock.calls).toEqual([[event], [event]]);
  await vi.advanceTimersByTimeAsync(100);
  expect(new Headers(fetchImpl.mock.calls[2]?.[1]?.headers).get("Last-Event-ID")).toBe(eventId(1));
  controller.abort();
});

it("backs off across empty responses and resets only after an accepted event", async () => {
  vi.useFakeTimers();
  const controller = new AbortController();
  const onEvent = vi.fn();
  const fetchImpl = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(response())
    .mockResolvedValueOnce(response())
    .mockResolvedValueOnce(response(new TextEncoder().encode(streamEntry(chatEvent(1, "Ready")))))
    .mockResolvedValueOnce(new Response(new ReadableStream()));

  openEventStream({
    connection,
    onEvent,
    signal: controller.signal,
    fetchImpl,
    retryDelaysMs: [100, 200, 400],
  });
  await vi.advanceTimersByTimeAsync(100);
  expect(fetchImpl).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(199);
  expect(fetchImpl).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(1);
  expect(fetchImpl).toHaveBeenCalledTimes(3);
  expect(onEvent).toHaveBeenCalledExactlyOnceWith(chatEvent(1, "Ready"));
  await vi.advanceTimersByTimeAsync(99);
  expect(fetchImpl).toHaveBeenCalledTimes(3);
  await vi.advanceTimersByTimeAsync(1);
  expect(fetchImpl).toHaveBeenCalledTimes(4);
  controller.abort();
});

it("retries response timeouts, rate limits, server errors and network failures", async () => {
  vi.useFakeTimers();
  const controller = new AbortController();
  const onStatus = vi.fn();
  const fetchImpl = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(new Response(null, { status: 408 }))
    .mockResolvedValueOnce(new Response(null, { status: 429 }))
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockRejectedValueOnce(new TypeError("Network unavailable"))
    .mockResolvedValueOnce(new Response(new ReadableStream()));
  openEventStream({
    connection,
    onEvent: vi.fn(),
    onStatus,
    signal: controller.signal,
    fetchImpl,
    retryDelaysMs: [100],
  });
  await vi.advanceTimersByTimeAsync(400);
  expect(fetchImpl).toHaveBeenCalledTimes(5);
  expect(onStatus.mock.calls.filter(([status]) => status === "retrying")).toHaveLength(4);
  expect(onStatus).toHaveBeenLastCalledWith("open");
  controller.abort();
});

function invalidResume(): Response {
  return Response.json(
    { error: { code: "invalid_input", message: "Fixture wording may change." } },
    { status: 400 },
  );
}

it("reopens once without a lost cursor and does not reapply previously delivered frames", async () => {
  vi.useFakeTimers();
  const controller = new AbortController();
  const onEvent = vi.fn();
  const onStatus = vi.fn();
  const [one, two, three] = [chatEvent(1, "One"), chatEvent(2, "Two"), chatEvent(3, "Three")];
  const encoder = new TextEncoder();
  const fetchImpl = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(response(encoder.encode(streamEntry(one) + streamEntry(two))))
    .mockResolvedValueOnce(invalidResume())
    .mockResolvedValueOnce(response(encoder.encode(streamEntry(one) + streamEntry(three))))
    .mockResolvedValueOnce(invalidResume());

  openEventStream({
    connection,
    signal: controller.signal,
    onEvent,
    onStatus,
    fetchImpl,
    retryDelaysMs: [100],
  });

  await vi.advanceTimersByTimeAsync(100);
  expect(fetchImpl).toHaveBeenCalledTimes(3);
  expect(new Headers(fetchImpl.mock.calls[1]?.[1]?.headers).get("Last-Event-ID")).toBe(eventId(2));
  expect(new Headers(fetchImpl.mock.calls[2]?.[1]?.headers).has("Last-Event-ID")).toBe(false);
  expect(onStatus.mock.calls.filter(([status]) => status === "open")).toHaveLength(2);
  expect(onEvent.mock.calls).toEqual([[one], [two], [three]]);
  await vi.advanceTimersByTimeAsync(1000);
  expect(fetchImpl).toHaveBeenCalledTimes(4);
  expect(new Headers(fetchImpl.mock.calls[3]?.[1]?.headers).get("Last-Event-ID")).toBe(eventId(3));
  expect(onStatus).toHaveBeenLastCalledWith("closed", "Event stream unavailable (400).");
  controller.abort();
});

it("resumes from the last skipped frame when cursor-free replay only delivers duplicates", async () => {
  vi.useFakeTimers();
  const controller = new AbortController();
  const onEvent = vi.fn();
  const onReplayStart = vi.fn();
  const onReplayDuplicate = vi.fn();
  const one = chatEvent(1, "One");
  const two = chatEvent(2, "Two");
  const three = chatEvent(3, "Three");
  const encoder = new TextEncoder();
  const fetchImpl = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(response(encoder.encode([one, two, three].map(streamEntry).join(""))))
    .mockResolvedValueOnce(invalidResume())
    .mockResolvedValueOnce(response(encoder.encode([one, two].map(streamEntry).join(""))))
    .mockResolvedValueOnce(new Response(new ReadableStream()));
  openEventStream({
    connection,
    signal: controller.signal,
    onEvent,
    onReplayStart,
    onReplayDuplicate,
    fetchImpl,
    retryDelaysMs: [100],
  });
  await vi.advanceTimersByTimeAsync(200);
  expect(onEvent.mock.calls).toEqual([[one], [two], [three]]);
  expect(onReplayStart).toHaveBeenCalledOnce();
  expect(onReplayDuplicate.mock.calls).toEqual([[one], [two]]);
  expect(
    fetchImpl.mock.calls.map(([, init]) => new Headers(init?.headers).get("Last-Event-ID")),
  ).toEqual([null, three.id, null, two.id]);
  controller.abort();
});

it("retains exactly the last 5,000 applied IDs for cursor-free replay", async () => {
  vi.useFakeTimers();
  const controller = new AbortController();
  const onEvent = vi.fn<(line: EventLogLine) => void>();
  const encoder = new TextEncoder();
  const numberedEvent = (n: number, message: string): EventLogLine => {
    const fixture = chatEvent(1, message);
    const id = `evt_01JF3Q2A4B5C6D7E8F9G0H${String(n).padStart(4, "0")}`;
    return { ...fixture, id, payload: { ...(fixture.payload as object), id } };
  };
  const initial = Array.from({ length: 5_001 }, (_, i) => numberedEvent(i + 1, "Initial"));
  const replayed = [numberedEvent(2, "Oldest retained"), numberedEvent(5_001, "Newest retained")];
  const evicted = numberedEvent(1, "Beyond the replay window");
  const fresh = numberedEvent(5_002, "Fresh");
  const fetchImpl = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(response(encoder.encode(initial.map(streamEntry).join(""))))
    .mockResolvedValueOnce(invalidResume())
    .mockResolvedValueOnce(
      response(encoder.encode([evicted, ...replayed, fresh].map(streamEntry).join(""))),
    );

  openEventStream({
    connection,
    signal: controller.signal,
    onEvent,
    fetchImpl,
    retryDelaysMs: [100],
  });

  await vi.advanceTimersByTimeAsync(0);
  expect(onEvent).toHaveBeenCalledTimes(5_001);
  await vi.advanceTimersByTimeAsync(100);
  expect(fetchImpl).toHaveBeenCalledTimes(3);
  expect(new Headers(fetchImpl.mock.calls[1]?.[1]?.headers).get("Last-Event-ID")).toBe(
    initial.at(-1)?.id,
  );
  expect(new Headers(fetchImpl.mock.calls[2]?.[1]?.headers).has("Last-Event-ID")).toBe(false);
  expect(onEvent.mock.calls.slice(5_001)).toEqual([[evicted], [fresh]]);
  controller.abort();
});

it.each([400, 503, "network"] as const)(
  "closes if the one cursor-free recovery attempt fails (%s)",
  async (failure) => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const onStatus = vi.fn();
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(invalidResume());
    if (failure === "network") {
      fetchImpl.mockRejectedValueOnce(new TypeError("Private failure detail"));
    } else {
      fetchImpl.mockResolvedValueOnce(
        failure === 400 ? invalidResume() : new Response(null, { status: failure }),
      );
    }
    openEventStream({
      connection,
      signal: controller.signal,
      onEvent: vi.fn(),
      onStatus,
      fetchImpl,
      since: eventId(1),
    });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(new Headers(fetchImpl.mock.calls[1]?.[1]?.headers).has("Last-Event-ID")).toBe(false);
    expect(onStatus).toHaveBeenLastCalledWith(
      "closed",
      failure === "network"
        ? "Event stream unavailable."
        : `Event stream unavailable (${failure}).`,
    );
    controller.abort();
  },
);

it.each([
  [400, undefined, { error: { code: "invalid_input" } }],
  [400, eventId(1), { error: { code: "conflict" } }],
  [400, eventId(1), "invalid JSON"],
  [401, eventId(1), { error: { code: "invalid_input" } }],
  [403, eventId(1), { error: { code: "invalid_input" } }],
  [422, eventId(1), { error: { code: "invalid_input" } }],
] as const)(
  "does not reset on status %i, cursor %s and response %j",
  async (status, since, body) => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const onStatus = vi.fn();
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        typeof body === "string" ? new Response(body, { status }) : Response.json(body, { status }),
      );
    openEventStream({
      connection,
      signal: controller.signal,
      onEvent: vi.fn(),
      onStatus,
      fetchImpl,
      since,
    });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(fetchImpl).toHaveBeenCalledOnce();
    expect(onStatus).toHaveBeenLastCalledWith("closed", `Event stream unavailable (${status}).`);
    controller.abort();
  },
);
