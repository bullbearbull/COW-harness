import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { ApiClient } from "../src/api/client";
import { ProjectBudgetPanel } from "../src/components/models/ProjectBudget";

afterEach(cleanup);

const policy = {
  unit: "tokens",
  allowance: 10_000,
  resetCron: "5 4 * * 1",
  alertPercents: [55],
  maxPercent: 97,
  graceMinutes: 20,
  mode: "soft",
};

function setup(config: typeof policy | null, stopped = false) {
  const payload = vi.fn();
  let rejection: string | null = null;
  let reads = 0;
  const fetch = vi.fn<typeof globalThis.fetch>(async (_url, init) => {
    if (init?.method === "PUT") {
      const { config: proposal, previous } = JSON.parse(String(init.body));
      payload({ config: proposal, previous });
      if (rejection) return Response.json({ error: { message: rejection } }, { status: 409 });
      config = proposal;
    }
    if (init?.method === "GET") reads++;
    return Response.json({
      config,
      status: stopped ? "stop_requested" : config ? "tracking" : "unconfigured",
      usage: config ? { knownUsed: String(41 + reads), unknownCalls: 2 } : null,
      stop: stopped ? { requestedAt: "2026-12-22T00:00:00Z" } : null,
    });
  });
  const api = new ApiClient({ baseUrl: "", projectId: "fixture", token: "fixture" }, fetch);
  render(<ProjectBudgetPanel api={api} revision={0} />);
  return {
    user: userEvent.setup(),
    payload,
    reject: (message: string | null = "The budget changed.") => {
      rejection = message;
    },
    update: (next: typeof policy) => {
      config = next;
    },
  };
}

it("sets the first budget with labeled keyboard controls and null previous config", async () => {
  const s = setup(null);
  expect(await screen.findByText("Not configured")).toBeTruthy();
  expect(screen.getByText(/Worker work will pause automatically/u)).toBeTruthy();
  await s.user.selectOptions(screen.getByLabelText("Unit"), "usd");
  await s.user.type(screen.getByLabelText("Allowance per cycle"), "123.45");
  await s.user.selectOptions(screen.getByLabelText("Reset schedule (UTC)"), "0 0 1 * *");
  await s.user.click(screen.getByRole("button", { name: "Save project budget" }));
  expect(s.payload).toHaveBeenCalledWith({
    previous: null,
    config: { unit: "usd", allowance: 123.45, resetCron: "0 0 1 * *" },
  });
  expect(await screen.findByText("Tracking")).toBeTruthy();
});

it("preserves the existing cron and policy when raising and does not imply automatic resume", async () => {
  const s = setup(policy, true);
  expect(await screen.findByText("Stop requested")).toBeTruthy();
  expect(screen.getByText(/does not automatically restart work/u)).toBeTruthy();
  expect(screen.getByText(/97%.*20 minutes.*100%/u)).toBeTruthy();
  expect(screen.getByText(/5 4 \* \* 1/u)).toBeTruthy();
  const limit = screen.getByLabelText("Allowance per cycle");
  await s.user.clear(limit);
  await s.user.type(limit, "12000");
  await s.user.click(screen.getByRole("button", { name: "Save project budget" }));
  await waitFor(() =>
    expect(s.payload).toHaveBeenCalledWith({
      previous: policy,
      config: { ...policy, allowance: 12000 },
    }),
  );
});

it("shows the save error without clearing the draft", async () => {
  const s = setup(null);
  s.reject();
  const limit = await screen.findByLabelText("Allowance per cycle");
  await s.user.type(limit, "150");
  await s.user.click(screen.getByRole("button", { name: "Save project budget" }));
  expect((await screen.findByRole("alert")).textContent).toContain("The budget changed.");
  expect((limit as HTMLInputElement).value).toBe("150");
});

it("uses latest settings with the draft only when the server changed the policy", async () => {
  const s = setup(policy);
  const limit = await screen.findByLabelText("Allowance per cycle");
  await s.user.clear(limit);
  await s.user.type(limit, "15000");
  const updated = { ...policy, allowance: 13000, maxPercent: 95, graceMinutes: 10 };
  s.update(updated);
  s.reject();
  await s.user.click(screen.getByRole("button", { name: "Save project budget" }));
  expect((await screen.findByRole("alert")).textContent).toContain("The budget changed.");
  await s.user.click(
    await screen.findByRole("button", { name: "Use latest settings with my edits" }),
  );
  expect((limit as HTMLInputElement).value).toBe("15000");
  s.reject(null);
  await s.user.click(screen.getByRole("button", { name: "Save project budget" }));
  expect(s.payload).toHaveBeenLastCalledWith({
    previous: updated,
    config: { ...updated, allowance: 15000 },
  });
});

it("does not offer stale recovery when an immediate-stop rejection rereads the same values", async () => {
  const s = setup({ ...policy, mode: "hard" });
  expect(await screen.findByText(/Cancellation is requested at 100%/u)).toBeTruthy();
  const limit = screen.getByLabelText("Allowance per cycle");
  await s.user.clear(limit);
  await s.user.type(limit, "41");
  // Different object and key order, with the same budget values.
  s.update({
    maxPercent: policy.maxPercent,
    ...Object.fromEntries(Object.entries(policy).filter(([key]) => key !== "maxPercent")),
    mode: "hard",
  } as typeof policy);
  s.reject("Current usage already reaches the stop threshold.");
  await s.user.click(screen.getByRole("button", { name: "Save project budget" }));
  expect((await screen.findByRole("alert")).textContent).toContain("stop threshold");
  expect(await screen.findByText(/Confirmed usage: 43 \/ 10000/u)).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Use latest settings with my edits" })).toBeNull();
  expect((limit as HTMLInputElement).value).toBe("41");
});
