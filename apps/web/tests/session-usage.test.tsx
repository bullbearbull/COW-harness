import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { BoardPage } from "../src/api/board";
import type { SessionModelUsage } from "../src/api/usage";
import { SessionUsage } from "../src/components/SessionUsage";

type Page = BoardPage<SessionModelUsage, string>;

function page(inputTokens: number, nextCursor: string | null = null, id = "turn"): Page {
  return {
    rows: [
      {
        id,
        ts: "2026-01-01T12:00:00Z",
        role: "worker",
        model: "fixture",
        inputTokens,
        outputTokens: 1,
        costUsd: 0,
        failed: false,
        error: null,
      },
    ],
    nextCursor,
  };
}

function deferred() {
  let resolve!: (result: Page) => void;
  const promise = new Promise<Page>((finish) => {
    resolve = finish;
  });
  return { promise, resolve };
}

afterEach(cleanup);

it("coalesces revision bursts to one trailing read of the newest window", async () => {
  const initial = deferred();
  const trailing = deferred();
  const listSessionUsage = vi
    .fn()
    .mockReturnValueOnce(initial.promise)
    .mockReturnValueOnce(trailing.promise);
  const api = { listSessionUsage };
  const renderAt = (revision: number) => (
    <SessionUsage api={api} id="fixture" revision={revision} />
  );
  const { rerender } = render(renderAt(0));
  rerender(renderAt(1));
  rerender(renderAt(2));
  rerender(renderAt(3));

  expect(listSessionUsage).toHaveBeenCalledTimes(1);
  await act(async () => initial.resolve(page(3, "stale")));
  expect(listSessionUsage).toHaveBeenCalledTimes(2);
  expect(listSessionUsage).toHaveBeenLastCalledWith("fixture", undefined, expect.any(AbortSignal));
  await act(async () => trailing.resolve(page(27)));
  expect(await screen.findByText(/Session total: 1 calls, 27 input tokens/)).toBeTruthy();
  expect(screen.queryByText(/Partial total/)).toBeNull();
  expect(listSessionUsage).toHaveBeenCalledTimes(2);
});

it("waits for load more, then refreshes the expanded window with fresh cursors", async () => {
  const more = deferred();
  const api = {
    listSessionUsage: vi
      .fn()
      .mockResolvedValueOnce(page(4, "old-next"))
      .mockReturnValueOnce(more.promise)
      .mockResolvedValueOnce(page(20, "fresh-next"))
      .mockResolvedValueOnce(page(10, null, "second")),
  };
  const { rerender } = render(<SessionUsage api={api} id="fixture" revision={0} />);
  expect(await screen.findByText(/Partial total .*4 input tokens/)).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Load more session usage" }));
  rerender(<SessionUsage api={api} id="fixture" revision={1} />);
  rerender(<SessionUsage api={api} id="fixture" revision={2} />);
  expect(api.listSessionUsage.mock.calls.map(([, cursor]) => cursor)).toEqual([
    undefined,
    "old-next",
  ]);
  await act(async () => more.resolve(page(5, null, "second")));
  expect(await screen.findByText(/Session total: 2 calls, 30 input tokens/)).toBeTruthy();
  expect(api.listSessionUsage.mock.calls.map(([, cursor]) => cursor)).toEqual([
    undefined,
    "old-next",
    undefined,
    "fresh-next",
  ]);
});

it("reports read failure and lets the user retry through the same refresh path", async () => {
  const api = {
    listSessionUsage: vi
      .fn()
      .mockRejectedValueOnce(new Error("Fixture"))
      .mockResolvedValueOnce(page(7, "next")),
  };
  render(<SessionUsage api={api} id="fixture" revision={0} />);
  expect((await screen.findByRole("alert")).textContent).toBe("Session usage could not be loaded.");
  fireEvent.click(screen.getByRole("button", { name: "Refresh session usage" }));
  expect(await screen.findByText(/Partial total .*7 input tokens/)).toBeTruthy();
  expect(api.listSessionUsage).toHaveBeenCalledTimes(2);
});

it("times out a hung read, retries on refresh, and ignores a late response", async () => {
  vi.useFakeTimers();
  try {
    const late = deferred();
    const api = {
      listSessionUsage: vi.fn().mockReturnValueOnce(late.promise).mockResolvedValueOnce(page(42)),
    };
    render(<SessionUsage api={api} id="fixture" revision={0} />);
    const signal: AbortSignal = api.listSessionUsage.mock.calls[0]?.[2];
    await act(async () => vi.advanceTimersByTimeAsync(14_999));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(signal.aborted).toBe(false);
    await act(async () => vi.advanceTimersByTimeAsync(1));
    expect(screen.getByRole("alert").textContent).toBe("Session usage took too long to load.");
    expect(signal.aborted).toBe(true);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Refresh session usage" }));
    });
    expect(api.listSessionUsage.mock.calls).toHaveLength(2);
    expect(api.listSessionUsage.mock.calls[1]?.[2]).not.toBe(signal);
    expect(screen.getByText(/Session total: 1 calls, 42 input tokens/)).toBeTruthy();
    await act(async () => late.resolve(page(99, "stale")));
    expect(screen.queryByText(/99 input tokens/)).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

it("keeps the old window after a hung pagination read and coalesces a revision burst", async () => {
  vi.useFakeTimers();
  try {
    const late = deferred();
    const trailing = deferred();
    const api = {
      listSessionUsage: vi
        .fn()
        .mockResolvedValueOnce(page(4, "old-next"))
        .mockReturnValueOnce(late.promise)
        .mockReturnValueOnce(trailing.promise),
    };
    const renderAt = (revision: number) => (
      <SessionUsage api={api} id="fixture" revision={revision} />
    );
    const { rerender } = render(renderAt(0));
    await act(async () => {});
    expect(screen.getByText(/Partial total .*4 input tokens/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Load more session usage" }));
    rerender(renderAt(1));
    rerender(renderAt(2));
    rerender(renderAt(3));
    expect(api.listSessionUsage.mock.calls.map(([, cursor]) => cursor)).toEqual([
      undefined,
      "old-next",
    ]);
    await act(async () => vi.advanceTimersByTimeAsync(15_000));
    expect(screen.getByRole("alert").textContent).toBe("Session usage took too long to load.");
    expect(screen.getByText(/Partial total .*4 input tokens/)).toBeTruthy();
    expect(api.listSessionUsage.mock.calls[1]?.[2]?.aborted).toBe(true);
    expect(api.listSessionUsage.mock.calls.map(([, cursor]) => cursor)).toEqual([
      undefined,
      "old-next",
      undefined,
    ]);
    await act(async () => late.resolve(page(99, null, "stale")));
    expect(screen.queryByText(/99 input tokens/)).toBeNull();
    await act(async () => trailing.resolve(page(25, "fresh-next")));
    expect(screen.getByText(/Partial total .*25 input tokens/)).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(api.listSessionUsage).toHaveBeenCalledTimes(3);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

it("keeps a complete window when one page of a replacement window misses the deadline", async () => {
  vi.useFakeTimers();
  try {
    const late = deferred();
    const listSessionUsage = vi
      .fn()
      .mockResolvedValueOnce(page(4, "old-next"))
      .mockResolvedValueOnce(page(6, null, "old-second"))
      .mockResolvedValueOnce(page(40, "replacement-next"))
      .mockReturnValueOnce(late.promise)
      .mockResolvedValueOnce(page(20, "retry-next"))
      .mockResolvedValueOnce(page(30, null, "retry-second"));
    const api = { listSessionUsage };
    const renderAt = (revision: number) => (
      <SessionUsage api={api} id="fixture" revision={revision} />
    );
    const { rerender } = render(renderAt(0));
    await act(async () => {});
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Load more session usage" }));
    });
    expect(screen.getByText(/Session total: 2 calls, 10 input tokens/)).toBeTruthy();
    rerender(renderAt(1));
    await act(async () => vi.advanceTimersByTimeAsync(15_000));
    expect(screen.getByRole("alert").textContent).toBe("Session usage took too long to load.");
    expect(screen.getByText(/Session total: 2 calls, 10 input tokens/)).toBeTruthy();
    expect(listSessionUsage.mock.calls[2]?.[2]).toBe(listSessionUsage.mock.calls[3]?.[2]);
    expect(listSessionUsage.mock.calls[3]?.[2]?.aborted).toBe(true);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Refresh session usage" }));
    });
    expect(screen.getByText(/Session total: 2 calls, 50 input tokens/)).toBeTruthy();
    await act(async () => late.resolve(page(99, null, "late-second")));
    expect(screen.getByText(/Session total: 2 calls, 50 input tokens/)).toBeTruthy();
    expect(listSessionUsage.mock.calls.map(([, cursor]) => cursor)).toEqual([
      undefined,
      "old-next",
      undefined,
      "replacement-next",
      undefined,
      "retry-next",
    ]);
  } finally {
    vi.useRealTimers();
  }
});
