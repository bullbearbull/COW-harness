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
