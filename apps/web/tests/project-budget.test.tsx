import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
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

const stoppedView = {
  config: policy,
  status: "stop_requested",
  usage: {
    knownUsed: "7500",
    unknownCalls: 2,
    thresholdPercent: 97,
    thresholdReached: false,
    truncated: false,
  },
  stop: {
    causeSeq: 42,
    requestedAt: "2026-12-22T00:00:00Z",
    mode: "soft",
    finishing: false,
    preservedSessions: 1,
    unconfirmedSessions: 2,
  },
  heldSessions: [
    {
      sessionId: "read",
      issueId: "issue",
      roleId: "review",
      writes: false,
      state: "preserved",
      causeSeq: 42,
      requestedAt: "2026-12-22T00:00:00Z",
    },
    {
      sessionId: "write",
      issueId: "issue",
      roleId: "writer",
      writes: true,
      state: "requested",
      causeSeq: 42,
      requestedAt: "2026-12-22T00:00:00Z",
    },
  ],
  heldSessionsTruncated: true,
};
type TestBudgetView = Omit<typeof stoppedView, "usage" | "stop"> & {
  usage: typeof stoppedView.usage | null;
  stop: typeof stoppedView.stop | null;
};
function stoppedSetup(initial: TestBudgetView = stoppedView) {
  let current = structuredClone(initial);
  let rejection: string | null = null;
  const sent = vi.fn();
  const fetch = vi.fn<typeof globalThis.fetch>(async (url, init) => {
    if (init?.method === "POST") {
      sent(String(url), JSON.parse(String(init.body)));
      if (rejection)
        return Response.json(
          { reason: rejection, error: { code: "conflict", message: "Conflict" } },
          { status: 409 },
        );
      if (String(url).endsWith("/resume")) current = { ...current, status: "tracking", stop: null };
      else
        current = {
          ...current,
          heldSessions: current.heldSessions.filter(
            (h) => !String(url).endsWith(`/held/${h.sessionId}/cancel`),
          ),
        };
    }
    return Response.json(current);
  });
  const api = new ApiClient({ baseUrl: "", projectId: "fixture", token: "fixture" }, fetch);
  render(<ProjectBudgetPanel api={api} revision={0} />);
  return {
    user: userEvent.setup(),
    sent,
    fetch,
    reject: (reason: string) => {
      rejection = reason;
    },
  };
}

it("requires matching confirmation before resume and keeps draft and held sessions after resume", async () => {
  const s = stoppedSetup();
  const resume = await screen.findByRole("button", { name: "Resume project" });
  expect((resume as HTMLButtonElement).disabled).toBe(true);
  expect(screen.getByText(/Preserved sessions: 1/)).toBeTruthy();
  expect(screen.getByText(/Unconfirmed sessions: 2/)).toBeTruthy();
  expect(screen.getByText(/Current threshold: 97%/)).toBeTruthy();
  const input = screen.getByLabelText("Allowance per cycle");
  await s.user.clear(input);
  await s.user.type(input, "14000");
  await s.user.click(screen.getByRole("checkbox", { name: /confirm the displayed counts/i }));
  await s.user.dblClick(resume);
  expect(s.sent).toHaveBeenCalledTimes(1);
  expect(s.sent).toHaveBeenCalledWith("/api/projects/fixture/budget/resume", {
    causeSeq: 42,
    requestedAt: stoppedView.stop.requestedAt,
    confirmedUnknownCalls: 2,
    confirmedUnconfirmedSessions: 2,
  });
  expect(await screen.findByText("Tracking")).toBeTruthy();
  expect((input as HTMLInputElement).value).toBe("14000");
  expect(screen.getByRole("button", { name: "Cancel held read session read" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Cancel held write session write" })).toBeTruthy();
  expect(screen.getByText(/More held sessions/)).toBeTruthy();
});

it("blocks resume during grace finishing or above threshold", async () => {
  const soft = { ...stoppedView, stop: { ...stoppedView.stop, finishing: true } };
  const s = stoppedSetup(soft);
  const button = await screen.findByRole("button", { name: "Resume project" });
  await s.user.click(screen.getByRole("checkbox", { name: /confirm the displayed counts/i }));
  expect((button as HTMLButtonElement).disabled).toBe(true);
  expect(screen.getByText(/still finishing/i)).toBeTruthy();
  cleanup();
  stoppedSetup({ ...stoppedView, usage: { ...stoppedView.usage, thresholdReached: true } });
  expect(
    ((await screen.findByRole("button", { name: "Resume project" })) as HTMLButtonElement).disabled,
  ).toBe(true);
  expect(screen.getByText(/raise the budget first/i)).toBeTruthy();
});

it.each([
  ["stop_missing", /already resumed/i],
  ["stop_changed", /different stop/i],
  ["usage_unverified", /usage cannot be verified/i],
  ["threshold_reached", /raise the budget first/i],
  ["grace_finishing", /still finishing/i],
  ["unknown_calls_changed", /unknown call count changed/i],
  ["unconfirmed_sessions_changed", /unconfirmed session count changed/i],
  ["storage_unconfirmed", /could not confirm storage/i],
])("shows a friendly conflict for %s, rereads, and never resends", async (reason, message) => {
  const s = stoppedSetup();
  s.reject(reason);
  await screen.findByRole("button", { name: "Resume project" });
  await s.user.click(screen.getByRole("checkbox", { name: /confirm the displayed counts/i }));
  await s.user.click(screen.getByRole("button", { name: "Resume project" }));
  expect((await screen.findByRole("alert")).textContent).toMatch(message);
  await waitFor(() =>
    expect(s.fetch.mock.calls.filter(([, i]) => i?.method === "GET").length).toBeGreaterThanOrEqual(
      2,
    ),
  );
  expect(s.sent).toHaveBeenCalledTimes(1);
  expect(
    (screen.getByRole("button", { name: "Resume project" }) as HTMLButtonElement).disabled,
  ).toBe(true);
});

it("asks before canceling only a reading session, then reloads its removal", async () => {
  const s = stoppedSetup({ ...stoppedView, status: "tracking", stop: null });
  const action = await screen.findByRole("button", { name: "Cancel held read session read" });
  const confirmation = vi
    .spyOn(window, "confirm")
    .mockReturnValueOnce(false)
    .mockReturnValueOnce(true);
  try {
    await s.user.click(action);
    expect(s.sent).not.toHaveBeenCalled();
    await s.user.dblClick(action);
    expect(s.sent).toHaveBeenCalledTimes(1);
    expect(s.sent).toHaveBeenCalledWith("/api/projects/fixture/budget/held/read/cancel", {
      causeSeq: 42,
      requestedAt: stoppedView.stop.requestedAt,
      state: "preserved",
    });
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: "Cancel held read session read" })).toBeNull(),
    );
  } finally {
    confirmation.mockRestore();
  }
});

it("does not expose budget controls after an owner-only denial", async () => {
  const fetch = vi.fn<typeof globalThis.fetch>(async () =>
    Response.json({ error: { message: "Forbidden." } }, { status: 403 }),
  );
  render(
    <ProjectBudgetPanel
      api={new ApiClient({ baseUrl: "", projectId: "fixture", token: "fixture" }, fetch)}
      revision={0}
    />,
  );
  expect((await screen.findByRole("alert")).textContent).toContain("Forbidden.");
  expect(screen.queryByRole("button", { name: "Resume project" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Save project budget" })).toBeNull();
});
it("ignores a late action response after the project panel is remounted", async () => {
  let release: (response: Response) => void = () => {
    throw new Error("Missing fixture response");
  };
  const pending = new Promise<Response>((resolve) => {
    release = resolve;
  });
  const oldFetch = vi.fn<typeof globalThis.fetch>(async (_url, init) =>
    init?.method === "POST" ? pending : Response.json(stoppedView),
  );
  const newFetch = vi.fn<typeof globalThis.fetch>(async () =>
    Response.json({
      ...stoppedView,
      stop: null,
      status: "tracking",
      heldSessions: [],
      heldSessionsTruncated: false,
    }),
  );
  const oldApi = new ApiClient({ baseUrl: "", projectId: "old", token: "fixture" }, oldFetch);
  const newApi = new ApiClient({ baseUrl: "", projectId: "new", token: "fixture" }, newFetch);
  const ui = render(<ProjectBudgetPanel key="old" api={oldApi} revision={0} />);
  const user = userEvent.setup();
  await screen.findByRole("button", { name: "Resume project" });
  await user.click(screen.getByRole("checkbox", { name: /confirm the displayed counts/i }));
  await user.click(screen.getByRole("button", { name: "Resume project" }));
  expect(oldFetch.mock.calls.filter(([, i]) => i?.method === "POST")).toHaveLength(1);
  ui.rerender(<ProjectBudgetPanel key="new" api={newApi} revision={0} />);
  expect(await screen.findByText("Tracking")).toBeTruthy();
  await act(async () => release(Response.json({ ...stoppedView, status: "stop_requested" })));
  expect(screen.queryByRole("button", { name: "Resume project" })).toBeNull();
  expect(newFetch.mock.calls.some(([, i]) => i?.method === "POST")).toBe(false);
});

it("shows held session counts and blocks resume when current usage is unverified", async () => {
  const s = stoppedSetup({ ...stoppedView, usage: null });
  expect(await screen.findByText(/Preserved sessions: 1/)).toBeTruthy();
  expect(screen.getByText(/Current usage cannot be verified/)).toBeTruthy();
  expect(
    (screen.getByRole("button", { name: "Resume project" }) as HTMLButtonElement).disabled,
  ).toBe(true);
  expect(s.sent).not.toHaveBeenCalled();
});

it("retains the held read session after a cancel conflict and rereads without repeating the request", async () => {
  const s = stoppedSetup({ ...stoppedView, status: "tracking", stop: null });
  s.reject("stop_unconfirmed");
  const action = await screen.findByRole("button", { name: "Cancel held read session read" });
  const confirmation = vi.spyOn(window, "confirm").mockReturnValue(true);
  try {
    await s.user.click(action);
    expect((await screen.findByRole("alert")).textContent).toContain(
      "Termination could not be confirmed.",
    );
    expect(screen.getByRole("button", { name: "Cancel held read session read" })).toBeTruthy();
    expect(s.sent).toHaveBeenCalledTimes(1);
    await waitFor(() =>
      expect(
        s.fetch.mock.calls.filter(([, i]) => i?.method === "GET").length,
      ).toBeGreaterThanOrEqual(2),
    );
  } finally {
    confirmation.mockRestore();
  }
});

const writeView = {
  ...stoppedView,
  status: "tracking",
  stop: null,
  heldSessions: stoppedView.heldSessions.map((h) => ({ ...h, state: "preserved" })),
};

it("asks before write cancellation and sends once only after confirming", async () => {
  const s = stoppedSetup(writeView);
  const button = await screen.findByRole("button", { name: "Cancel held write session write" });
  const confirmation = vi.spyOn(window, "confirm").mockReturnValueOnce(false).mockReturnValue(true);
  try {
    await s.user.click(button);
    expect(confirmation).toHaveBeenCalledWith(
      "Cancel this held write session? Its commits are kept and nothing is pushed.",
    );
    expect(s.sent).not.toHaveBeenCalled();
    await s.user.dblClick(button);
    expect(s.sent).toHaveBeenCalledTimes(1);
    expect(s.sent).toHaveBeenCalledWith("/api/projects/fixture/budget/held/write/cancel", {
      causeSeq: 42,
      requestedAt: stoppedView.stop.requestedAt,
      state: "preserved",
    });
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: "Cancel held write session write" })).toBeNull(),
    );
    expect(screen.getByRole("button", { name: "Cancel held read session read" })).toBeTruthy();
  } finally {
    confirmation.mockRestore();
  }
});

it.each([
  [
    "stop_unconfirmed",
    "We couldn't confirm that this session is safe to cancel. It is still held.",
  ],
  ["uncommitted_files", "The workspace has uncommitted files."],
  ["workspace_changed", "The workspace changed."],
  ["previous_publication", "Previous publication activity must be resolved first."],
  ["preparation_missing", "The original preparation could not be verified."],
  ["rejected_tail", "The saved commits did not pass verification."],
  ["verification_limit", "Verification exceeded its limit."],
  ["retained_ref_changed", "The retained reference changed."],
  ["cancel_in_progress", "Cancellation is already in progress."],
  ["hold_changed", "The held session changed."],
  ["project_stopped", "Resume the project before canceling a held session."],
  ["unknown_reason", "The state changed. Review it and try again."],
])("shows the write cancellation conflict %s without resending", async (reason, message) => {
  const s = stoppedSetup(writeView);
  s.reject(reason);
  const confirmation = vi.spyOn(window, "confirm").mockReturnValue(true);
  try {
    await s.user.click(
      await screen.findByRole("button", { name: "Cancel held write session write" }),
    );
    expect((await screen.findByRole("alert")).textContent).toContain(message);
    expect(s.sent).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", { name: "Cancel held write session write" })).toBeTruthy();
  } finally {
    confirmation.mockRestore();
  }
});

it("keeps a pending write cancel disabled without an early client timeout", async () => {
  let release!: (response: Response) => void;
  const pending = new Promise<Response>((resolve) => {
    release = resolve;
  });
  const fetch = vi.fn<typeof globalThis.fetch>(async (_url, init) =>
    init?.method === "POST" ? pending : Response.json(writeView),
  );
  const confirmation = vi.spyOn(window, "confirm").mockReturnValue(true);
  render(
    <ProjectBudgetPanel
      api={new ApiClient({ baseUrl: "", projectId: "fixture", token: "fixture" }, fetch)}
      revision={0}
    />,
  );
  try {
    const button = await screen.findByRole("button", { name: "Cancel held write session write" });
    await userEvent.setup().dblClick(button);
    expect((button as HTMLButtonElement).disabled).toBe(true);
    expect(button.textContent).toContain("Canceling");
    const posts = fetch.mock.calls.filter(([, init]) => init?.method === "POST");
    expect(posts).toHaveLength(1);
    expect(posts[0]?.[1]?.signal).toBeUndefined();
    await act(async () => release(Response.json({ ...writeView, heldSessions: [] })));
  } finally {
    confirmation.mockRestore();
  }
});
