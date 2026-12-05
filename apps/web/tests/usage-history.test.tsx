import { cleanup, fireEvent, render, screen } from "@testing-library/react";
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
