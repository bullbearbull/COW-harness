import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { ApiError } from "../src/api/client";
import type { UsageErrorSource, UsagePeriod } from "../src/api/usage";
import { UsageHistory } from "../src/components/models/UsageHistory";

const DAY_MS = 24 * 60 * 60 * 1000;
afterEach(cleanup);

it("switches the historical period, submits custom UTC values and pages safe errors", async () => {
  const api = {
    usageHistory: vi.fn(async (period: UsagePeriod) => ({
      ...period,
      truncated: true,
      rows: [
        {
          model: "Explore",
          provider: "Fixture provider",
          calls: 3,
          inputTokens: 20,
          outputTokens: 5,
          costUsd: 0.0001,
          errors: 2,
        },
      ],
    })),
    usageErrors: vi.fn(
      async (
        period: UsagePeriod,
        cursor?: string,
        _signal?: AbortSignal,
        source?: UsageErrorSource,
      ) => ({
        ...period,
        errors: [
          {
            ts: period.from,
            source: source ?? "model",
            model: source === undefined ? "Explore" : null,
            provider: source === undefined ? "Fixture provider" : null,
            code: cursor === undefined ? "timeout" : "auth",
            message:
              source === "repository_host"
                ? cursor === undefined
                  ? "Repository request unavailable."
                  : "Repository request timed out."
                : cursor === undefined
                  ? "The model call timed out."
                  : "Authentication failed.",
          },
        ],
        nextCursor: cursor === undefined ? "12" : null,
      }),
    ),
  };
  const user = userEvent.setup();
  render(<UsageHistory api={api} />);
  expect(await screen.findByRole("table", { name: "Historical model usage" })).toBeTruthy();
  expect(screen.getByText(/Narrow the date range/)).toBeTruthy();
  expect(await screen.findByText("The model call timed out.")).toBeTruthy();
  const range = () => api.usageHistory.mock.lastCall?.[0];
  const length = () => {
    const p = range();
    if (p === undefined) throw new Error("Missing usage request.");
    return Date.parse(p.to) - Date.parse(p.from);
  };
  expect(length()).toBe(7 * DAY_MS);
  await user.selectOptions(screen.getByLabelText("Usage period"), "24h");
  expect(await screen.findByText("The model call timed out.")).toBeTruthy();
  expect(length()).toBe(DAY_MS);
  await user.selectOptions(screen.getByLabelText("Usage period"), "30d");
  expect(await screen.findByText("The model call timed out.")).toBeTruthy();
  expect(length()).toBe(30 * DAY_MS);
  await user.selectOptions(screen.getByLabelText("Usage period"), "custom");
  fireEvent.change(screen.getByLabelText("From (UTC)"), { target: { value: "2026-12-01T00:00" } });
  fireEvent.change(screen.getByLabelText("To (UTC)"), { target: { value: "2026-12-02T01:00" } });
  await user.click(screen.getByRole("button", { name: "Apply period" }));
  expect(await screen.findByText(/2026-12-01T00:00:00.000Z to/)).toBeTruthy();
  expect(range()).toEqual({ from: "2026-12-01T00:00:00.000Z", to: "2026-12-02T01:00:00.000Z" });
  await user.click(screen.getByRole("button", { name: "Load more errors" }));
  expect(await screen.findByText("Authentication failed.")).toBeTruthy();
  expect(api.usageErrors.mock.lastCall?.[1]).toBe("12");
  const summaryRequests = api.usageHistory.mock.calls.length;
  await user.selectOptions(screen.getByLabelText("Error source"), "repository_host");
  expect(await screen.findByText("Repository request unavailable.")).toBeTruthy();
  expect(screen.getByRole("cell", { name: "Repository host" })).toBeTruthy();
  expect(screen.queryByText("Authentication failed.")).toBeNull();
  expect(api.usageErrors.mock.lastCall?.[1]).toBeUndefined();
  expect(api.usageErrors.mock.lastCall?.[3]).toBe("repository_host");
  expect(api.usageHistory).toHaveBeenCalledTimes(summaryRequests);
  await user.click(screen.getByRole("button", { name: "Load more errors" }));
  expect(await screen.findByText("Repository request timed out.")).toBeTruthy();
  expect(api.usageErrors.mock.lastCall?.[1]).toBe("12");
  expect(api.usageErrors.mock.lastCall?.[3]).toBe("repository_host");
});

it("discards a rejected cursor, then retries from page one if the refresh fails", async () => {
  const api = {
    usageHistory: vi.fn(async (period: UsagePeriod) => ({ ...period, truncated: false, rows: [] })),
    usageErrors: vi.fn(async (period: UsagePeriod, _cursor?: string) => ({
      ...period,
      errors: [],
      nextCursor: null as string | null,
    })),
  };
  api.usageErrors
    .mockImplementationOnce(async (period) => ({ ...period, errors: [], nextCursor: "old-cursor" }))
    .mockRejectedValueOnce(new ApiError(400, "invalid_usage_error_cursor", "fixture", false))
    .mockRejectedValueOnce(new ApiError(503, "upstream", "fixture", true));
  const user = userEvent.setup();
  render(<UsageHistory api={api} />);
  await user.click(await screen.findByRole("button", { name: "Load more errors" }));
  await user.click(await screen.findByRole("button", { name: "Retry usage errors" }));
  expect(await screen.findByText("The error list was refreshed.")).toBeTruthy();
  expect(api.usageErrors.mock.calls.map(([, cursor]) => cursor)).toEqual([
    undefined,
    "old-cursor",
    undefined,
    undefined,
  ]);
  expect(screen.queryByRole("button", { name: "Load more errors" })).toBeNull();
});

it("does not present source-less legacy errors as non-model results", async () => {
  const api = {
    usageHistory: vi.fn(async (period: UsagePeriod) => ({ ...period, truncated: false, rows: [] })),
    usageErrors: vi.fn(async (period: UsagePeriod) => ({
      ...period,
      nextCursor: "legacy-next",
      errors: [
        {
          ts: period.from,
          model: "Explore",
          provider: "Fixture",
          code: "timeout",
          message: "Legacy model event.",
        },
      ],
    })),
  };
  render(<UsageHistory api={api} />);
  const user = userEvent.setup();
  const select = screen.getByLabelText("Error source");
  expect(await screen.findByText("Legacy model event.")).toBeTruthy();
  await user.selectOptions(select, "repository_host");
  expect(
    await screen.findByText("This server does not support filtering by error source."),
  ).toBeTruthy();
  expect(screen.queryByText("Legacy model event.")).toBeNull();
  expect(screen.queryByRole("button", { name: "Load more errors" })).toBeNull();
  await user.selectOptions(select, "model");
  expect(await screen.findByText("Legacy model event.")).toBeTruthy();
  expect(screen.getByRole("cell", { name: "Model provider" })).toBeTruthy();
  expect(screen.queryByText(/does not support filtering/)).toBeNull();
});

function deferredUsageRead<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const historyFixture = (period: UsagePeriod, model: string) => ({
  ...period,
  truncated: false,
  rows: [
    {
      model,
      provider: "Fixture",
      calls: 1,
      inputTokens: 2,
      outputTokens: 3,
      costUsd: null,
      errors: 0,
    },
  ],
});

const errorFixture = (
  period: UsagePeriod,
  message: string,
  nextCursor: string | null = null,
  source: UsageErrorSource = "model",
) => ({
  ...period,
  errors: [{ ts: period.from, source, model: null, provider: null, code: "timeout", message }],
  nextCursor,
});

async function expireUsageRead() {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(15_000);
  });
}

it("times out historical totals, retries only totals, and ignores the late result", async () => {
  vi.useFakeTimers();
  try {
    const held = deferredUsageRead<ReturnType<typeof historyFixture>>();
    const api = {
      usageHistory: vi
        .fn(async (period: UsagePeriod, _signal?: AbortSignal) =>
          historyFixture(period, "Retry totals"),
        )
        .mockImplementationOnce(() => held.promise),
      usageErrors: vi.fn(async (period: UsagePeriod) => errorFixture(period, "Visible error")),
    };
    await act(async () => {
      render(<UsageHistory api={api} />);
    });
    expect(screen.getByText("Visible error")).toBeTruthy();
    await expireUsageRead();
    expect(api.usageHistory.mock.calls[0]?.[1]?.aborted).toBe(true);
    expect(screen.queryByText("Loading usage history…")).toBeNull();
    expect(screen.getByText("Visible error")).toBeTruthy();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Retry usage history" }));
    });
    expect(screen.getByText("Retry totals")).toBeTruthy();
    const period = api.usageHistory.mock.lastCall?.[0];
    if (!period) throw new Error("Retry period missing.");
    await act(async () => {
      held.resolve(historyFixture(period, "Late totals"));
    });
    expect(screen.queryByText("Late totals")).toBeNull();
    expect(api.usageHistory).toHaveBeenCalledTimes(2);
    expect(api.usageErrors).toHaveBeenCalledTimes(1);
  } finally {
    vi.useRealTimers();
  }
});

it("times out a first error page, keeps summaries and never mixes results from the old filter", async () => {
  vi.useFakeTimers();
  try {
    const held = deferredUsageRead<ReturnType<typeof errorFixture>>();
    const api = {
      usageHistory: vi.fn(async (period: UsagePeriod) => historyFixture(period, "Visible totals")),
      usageErrors: vi.fn(
        async (
          period: UsagePeriod,
          _cursor?: string,
          _signal?: AbortSignal,
          source?: UsageErrorSource,
        ) =>
          errorFixture(
            period,
            source === "repository_host" ? "Repository retry" : "Previous source",
            null,
            source,
          ),
      ),
    };
    api.usageErrors
      .mockImplementationOnce(async (period) => errorFixture(period, "Previous source"))
      .mockImplementationOnce(() => held.promise);
    await act(async () => {
      render(<UsageHistory api={api} />);
    });
    expect(screen.getByText("Previous source")).toBeTruthy();
    await act(async () => {
      fireEvent.change(screen.getByLabelText("Error source"), {
        target: { value: "repository_host" },
      });
    });
    expect(screen.queryByText("Previous source")).toBeNull();
    await expireUsageRead();
    expect(api.usageErrors.mock.calls[1]?.[2]?.aborted).toBe(true);
    expect(screen.queryByText("Loading usage errors…")).toBeNull();
    expect(screen.getByText("Visible totals")).toBeTruthy();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Retry usage errors" }));
    });
    expect(screen.getByText("Repository retry")).toBeTruthy();
    const period = api.usageErrors.mock.lastCall?.[0];
    if (!period) throw new Error("Retry period missing.");
    await act(async () => {
      held.resolve(errorFixture(period, "Late repository result", null, "repository_host"));
    });
    expect(screen.queryByText("Late repository result")).toBeNull();
    expect(api.usageHistory).toHaveBeenCalledTimes(1);
    expect(api.usageErrors.mock.lastCall?.[3]).toBe("repository_host");
  } finally {
    vi.useRealTimers();
  }
});

it("times out the next error page, retains visible rows, and retries only the same cursor", async () => {
  vi.useFakeTimers();
  try {
    const held = deferredUsageRead<ReturnType<typeof errorFixture>>();
    const api = {
      usageHistory: vi.fn(async (period: UsagePeriod) => historyFixture(period, "Visible totals")),
      usageErrors: vi.fn(async (period: UsagePeriod, cursor?: string, _signal?: AbortSignal) =>
        cursor === undefined
          ? errorFixture(period, "First page", "next")
          : errorFixture(period, "Retry page"),
      ),
    };
    api.usageErrors
      .mockImplementationOnce(async (period) => errorFixture(period, "First page", "next"))
      .mockImplementationOnce(() => held.promise);
    await act(async () => {
      render(<UsageHistory api={api} />);
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Load more errors" }));
    });
    await expireUsageRead();
    expect(api.usageErrors.mock.calls[1]?.[2]?.aborted).toBe(true);
    expect(screen.getByText("First page")).toBeTruthy();
    expect(screen.getByText("More usage errors could not be loaded.")).toBeTruthy();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Retry loading more errors" }));
    });
    expect(screen.getByText("Retry page")).toBeTruthy();
    const period = api.usageErrors.mock.lastCall?.[0];
    if (!period) throw new Error("Retry period missing.");
    await act(async () => {
      held.resolve(errorFixture(period, "Late next page"));
    });
    expect(screen.getByText("First page")).toBeTruthy();
    expect(screen.queryByText("Late next page")).toBeNull();
    expect(api.usageHistory).toHaveBeenCalledTimes(1);
    expect(api.usageErrors.mock.calls.map(([, cursor]) => cursor)).toEqual([
      undefined,
      "next",
      "next",
    ]);
  } finally {
    vi.useRealTimers();
  }
});

it("preserves the same-scope error list when its cursor reset's first-page read times out", async () => {
  vi.useFakeTimers();
  try {
    const held = deferredUsageRead<ReturnType<typeof errorFixture>>();
    const api = {
      usageHistory: vi.fn(async (period: UsagePeriod) => historyFixture(period, "Visible totals")),
      usageErrors: vi.fn(async (period: UsagePeriod, _cursor?: string, _signal?: AbortSignal) =>
        errorFixture(period, "Fresh first page"),
      ),
    };
    api.usageErrors
      .mockImplementationOnce(async (period) => errorFixture(period, "Saved first page", "old"))
      .mockRejectedValueOnce(new ApiError(400, "invalid_usage_error_cursor", "fixture", false))
      .mockImplementationOnce(() => held.promise);
    await act(async () => {
      render(<UsageHistory api={api} />);
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Load more errors" }));
    });
    expect(screen.queryByRole("button", { name: "Load more errors" })).toBeNull();
    expect(screen.getByText("Saved first page")).toBeTruthy();
    await expireUsageRead();
    expect(api.usageErrors.mock.calls[2]?.[2]?.aborted).toBe(true);
    expect(screen.getByText("Saved first page")).toBeTruthy();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Retry usage errors" }));
    });
    expect(screen.getByText("Fresh first page")).toBeTruthy();
    expect(screen.queryByText("Saved first page")).toBeNull();
    expect(api.usageHistory).toHaveBeenCalledTimes(1);
    expect(api.usageErrors.mock.calls.map(([, cursor]) => cursor)).toEqual([
      undefined,
      "old",
      undefined,
      undefined,
    ]);
  } finally {
    vi.useRealTimers();
  }
});

it("keeps prior rows visible but only pages after a fresh first page succeeds on re-entry", async () => {
  const page = (period: UsagePeriod, message: string, nextCursor: string | null) => ({
    ...period,
    errors: [
      {
        ts: period.from,
        source: "model" as const,
        model: null,
        provider: null,
        code: "timeout",
        message,
      },
    ],
    nextCursor,
  });
  let rejectRefresh!: (reason: unknown) => void;
  const refresh = new Promise<ReturnType<typeof page>>((_resolve, reject) => {
    rejectRefresh = reject;
  });
  const api = {
    usageHistory: vi.fn(async (period: UsagePeriod) => ({ ...period, truncated: false, rows: [] })),
    usageErrors: vi.fn(async (period: UsagePeriod, _cursor?: string) =>
      page(period, "Additional error", null),
    ),
  };
  api.usageErrors
    .mockImplementationOnce(async (period) => page(period, "Previous first page", "old-cursor"))
    .mockImplementationOnce(() => new Promise(() => {}))
    .mockImplementationOnce(() => refresh)
    .mockImplementationOnce(async (period) => page(period, "Fresh first page", "fresh-cursor"));
  render(<UsageHistory api={api} />);
  expect(await screen.findByText("Previous first page")).toBeTruthy();
  fireEvent.change(screen.getByLabelText("Error source"), { target: { value: "repository_host" } });
  fireEvent.change(screen.getByLabelText("Error source"), { target: { value: "" } });
  expect(screen.getByText("Previous first page")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Load more errors" })).toBeNull();
  expect(api.usageErrors).toHaveBeenCalledTimes(3);

  await act(async () => rejectRefresh(new Error("Synthetic first-page failure.")));
  expect(screen.getByText("Previous first page")).toBeTruthy();
  expect(screen.queryByRole("button", { name: /loading more errors|Load more errors/ })).toBeNull();
  expect(api.usageErrors.mock.calls.every(([, cursor]) => cursor === undefined)).toBe(true);

  fireEvent.click(screen.getByRole("button", { name: "Retry usage errors" }));
  expect(await screen.findByText("Fresh first page")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Load more errors" }));
  expect(await screen.findByText("Additional error")).toBeTruthy();
  expect(screen.getByText("Fresh first page")).toBeTruthy();
  expect(api.usageErrors.mock.calls.map(([, cursor]) => cursor)).toEqual([
    undefined,
    undefined,
    undefined,
    undefined,
    "fresh-cursor",
  ]);
});
