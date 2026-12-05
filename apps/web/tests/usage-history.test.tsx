import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import type { UsagePeriod } from "../src/api/usage";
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
    usageErrors: vi.fn(async (period: UsagePeriod, cursor?: string) => ({
      ...period,
      errors: [
        {
          ts: period.from,
          model: "Explore",
          provider: "Fixture provider",
          code: cursor === undefined ? "timeout" : "auth",
          message: cursor === undefined ? "The model call timed out." : "Authentication failed.",
        },
      ],
      nextCursor: cursor === undefined ? "12" : null,
    })),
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
});
