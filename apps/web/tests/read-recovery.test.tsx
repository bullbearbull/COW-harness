import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { BoardClient, type ReadRecoveryChoice, type ReadRecoveryTicket } from "../src/api/board";
import { BoardView } from "../src/components/BoardView";
import { ReadRecoveryInbox } from "../src/components/ReadRecoveryInbox";

const baseUrl = "";
const projectId = "work/project";
const token = "fixture-owner";
const recoveryPath = "/api/projects/work%2Fproject/read-recovery";
const privateError = "Untrusted backend error detail";
const empty = () => Response.json({ batches: [] });
const reject = (status: number) =>
  Response.json({ error: { code: "conflict", message: privateError } }, { status });

const ticket = (values: Partial<ReadRecoveryTicket> = {}): ReadRecoveryTicket => ({
  sessionId: "ses_first",
  generation: 2,
  checkpoint: 3,
  roleId: "explore",
  issueId: "iss_first",
  threadId: "thr_first",
  expiresAt: Date.now() + 60_000,
  stopConfirmed: true,
  status: "awaiting_approval",
  choice: null,
  chosenAt: null,
  ...values,
});

function server(tickets: ReadRecoveryTicket[] = [ticket()]) {
  let current = tickets;
  const posted: unknown[] = [];
  const createdAt = Date.now();
  const get = vi.fn(() =>
    Response.json({
      batches: current.length === 0 ? [] : [{ id: "notice-id", createdAt, tickets: current }],
    }),
  );
  const post = vi.fn((body: ReadRecoveryTicket) => {
    const chosenAt = Date.now();
    current = current.map((row) =>
      row.sessionId === body.sessionId
        ? {
            ...row,
            choice: body.choice,
            chosenAt,
            status: body.choice === "continue" ? "approved_waiting" : "declined",
          }
        : row,
    );
    return Response.json({
      sessionId: body.sessionId,
      generation: body.generation,
      checkpoint: body.checkpoint,
      choice: body.choice,
      chosenAt,
    });
  });
  const fetchImpl = vi.fn<typeof fetch>(async (url, init) => {
    const path = new URL(String(url), window.location.origin).pathname;
    if (path === recoveryPath && init?.method === "GET") {
      expect(new Headers(init.headers).get("Authorization")).toBe(`Bearer ${token}`);
      expect(init.cache).toBe("no-store");
      return get();
    }
    if (path === `${recoveryPath}/choice` && init?.method === "POST") {
      expect(new Headers(init.headers).get("Authorization")).toBe(`Bearer ${token}`);
      const body = JSON.parse(String(init.body));
      posted.push(body);
      return post(body);
    }
    if (path === "/api/projects/work%2Fproject/inbox") {
      return Response.json({ items: [], nextCursor: null });
    }
    if (path === "/api/projects/work%2Fproject/teams") {
      return Response.json({ teams: [], nextCursor: null });
    }
    throw new Error(`Unexpected fixture request: ${path}`);
  });
  return { api: new BoardClient({ baseUrl, projectId, token }, fetchImpl), get, post, posted };
}

function openInbox(api: BoardClient) {
  const onThread = vi.fn();
  render(<BoardView api={api} revisionFor={() => 0} setupReady onThread={onThread} />);
  fireEvent.click(screen.getByRole("button", { name: "Inbox" }));
  return onThread;
}

async function openCard() {
  const toggle = await screen.findByRole("button", { name: /Restart read recovery/ });
  fireEvent.click(toggle);
  return toggle;
}

const row = (id: string) => within(screen.getByRole("listitem", { name: `Read session ${id}` }));
const disabled = (element: HTMLElement) => (element as HTMLButtonElement).disabled;
afterEach(cleanup);

it("adds a collapsed card to the existing Inbox, reloads on open and keeps navigation", async () => {
  const f = server([ticket({ stopConfirmed: false })]);
  const onThread = openInbox(f.api);
  const toggle = await screen.findByRole("button", { name: /Restart read recovery/ });
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  expect(screen.queryByText("Session: ses_first")).toBeNull();
  expect(screen.getByText("No inbox items.")).toBeTruthy();
  await openCard();
  expect(toggle.getAttribute("aria-expanded")).toBe("true");
  await waitFor(() => expect(f.get).toHaveBeenCalledTimes(2));
  expect(row("ses_first").getByText("Role: explore")).toBeTruthy();
  expect(row("ses_first").getByText("Runner stop not confirmed")).toBeTruthy();
  expect(screen.getByText("Resend cost: unknown")).toBeTruthy();
  expect(disabled(row("ses_first").getByRole("button", { name: "Continue" }))).toBe(true);
  await waitFor(() =>
    expect(disabled(row("ses_first").getByRole("button", { name: "Do not send" }))).toBe(false),
  );
  expect(row("ses_first").getByRole("button", { name: "Open issue: iss_first" })).toBeTruthy();
  fireEvent.click(row("ses_first").getByRole("button", { name: "Open thread: thr_first" }));
  expect(onThread).toHaveBeenCalledExactlyOnceWith("thr_first");
  fireEvent.click(toggle);
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  expect(screen.queryByText("Session: ses_first")).toBeNull();
});

it.each([
  ["Continue", "continue", "Approved · Not sent"],
  ["Do not send", "do_not_send", "Declined"],
] as const)(
  "records %s with exact fields, reloads, and shows the receipt",
  async (label, choice, status) => {
    const f = server([ticket({ stopConfirmed: choice === "continue" })]);
    openInbox(f.api);
    await openCard();
    await waitFor(() =>
      expect(disabled(row("ses_first").getByRole("button", { name: label }))).toBe(false),
    );
    fireEvent.click(row("ses_first").getByRole("button", { name: label }));
    await waitFor(() => expect(f.get).toHaveBeenCalledTimes(3));
    expect(f.posted).toEqual([{ sessionId: "ses_first", generation: 2, checkpoint: 3, choice }]);
    expect(await screen.findByText(`Status: ${status}`)).toBeTruthy();
    expect(row("ses_first").getByText(/Project owner \(name unavailable\)/)).toBeTruthy();
    expect(row("ses_first").getAllByRole("time")).toHaveLength(2);
    for (const name of ["Continue", "Do not send"]) {
      expect(disabled(row("ses_first").getByRole("button", { name }))).toBe(true);
    }
  },
);

it("shows expired, superseded and already chosen tickets without permitting changes", async () => {
  const f = server([
    ticket({ sessionId: "ses_expired", expiresAt: Date.now() - 1 }),
    ticket({ sessionId: "ses_old", status: "superseded" }),
    ticket({
      sessionId: "ses_chosen",
      status: "declined",
      choice: "do_not_send",
      chosenAt: Date.now(),
    }),
  ]);
  openInbox(f.api);
  await openCard();
  expect(row("ses_expired").getByText("Status: Expired")).toBeTruthy();
  expect(row("ses_old").getByText("Status: Superseded")).toBeTruthy();
  expect(row("ses_chosen").getByText("Status: Declined")).toBeTruthy();
  await waitFor(() => expect(f.get).toHaveBeenCalledTimes(2));
  for (const id of ["ses_expired", "ses_old", "ses_chosen"]) {
    for (const name of ["Continue", "Do not send"]) {
      expect(disabled(row(id).getByRole("button", { name }))).toBe(true);
    }
  }
  expect(f.posted).toEqual([]);
});

it("shows a generic 403 read error without hiding the existing Inbox", async () => {
  const f = server();
  f.get.mockImplementation(() => reject(403));
  openInbox(f.api);
  expect(await screen.findByText("Could not load read recovery notices.")).toBeTruthy();
  expect(screen.getByText("No inbox items.")).toBeTruthy();
  expect(screen.queryByText(privateError)).toBeNull();
  expect(screen.queryByRole("button", { name: /Restart read recovery/ })).toBeNull();
});

it.each([403, 409])(
  "shows a generic %s choice error, rereads and does not resend",
  async (status) => {
    const f = server();
    f.post.mockImplementation((body) => {
      expect(body.choice).toBe("continue" satisfies ReadRecoveryChoice);
      return reject(status);
    });
    openInbox(f.api);
    await openCard();
    await waitFor(() =>
      expect(disabled(row("ses_first").getByRole("button", { name: "Continue" }))).toBe(false),
    );
    fireEvent.click(row("ses_first").getByRole("button", { name: "Continue" }));
    expect(await screen.findByText("The server rejected the read recovery choice.")).toBeTruthy();
    await waitFor(() => expect(f.get).toHaveBeenCalledTimes(3));
    expect(f.post).toHaveBeenCalledTimes(1);
    expect(screen.queryByText(privateError)).toBeNull();
  },
);

it("has no card for empty batches and follows the existing board revision", async () => {
  const f = server([]);
  const props = { api: f.api, onIssue: vi.fn(), onThread: vi.fn() };
  const { rerender } = render(<ReadRecoveryInbox {...props} revision={0} />);
  await waitFor(() => expect(f.get).toHaveBeenCalledTimes(1));
  expect(screen.queryByRole("region", { name: "Read recovery notices" })).toBeNull();
  rerender(<ReadRecoveryInbox {...props} revision={1} />);
  await waitFor(() => expect(f.get).toHaveBeenCalledTimes(2));
  expect(screen.queryByRole("button", { name: /Restart read recovery/ })).toBeNull();
});

it("does not expose a prior connection's recovery card while the new owner read is pending", async () => {
  const f = server();
  const props = { onIssue: vi.fn(), onThread: vi.fn(), revision: 0 };
  const { rerender } = render(<ReadRecoveryInbox {...props} api={f.api} />);
  await openCard();
  expect(screen.getByText("Session: ses_first")).toBeTruthy();
  let release = (_: Response) => {};
  const result = new Promise<Response>((resolve) => {
    release = resolve;
  });
  const next = new BoardClient({ baseUrl, projectId: "another", token }, () => result);
  rerender(<ReadRecoveryInbox {...props} api={next} />);
  expect(screen.queryByText("Session: ses_first")).toBeNull();
  expect(screen.queryByRole("button", { name: /Restart read recovery/ })).toBeNull();
  await act(async () => release(empty()));
});

it("distinguishes an unread response, then reconciles the exact choice without a second POST", async () => {
  const f = server();
  f.post.mockImplementation(() => new Response("not JSON", { status: 200 }));
  openInbox(f.api);
  await openCard();
  const button = row("ses_first").getByRole("button", { name: "Continue" });
  await waitFor(() => expect(disabled(button)).toBe(false));
  fireEvent.click(button);
  expect(await screen.findByText(/Choice not confirmed/)).toBeTruthy();
  expect(screen.queryByText(/server rejected/)).toBeNull();
  const batches = (await f.get().json()).batches;
  batches[0].tickets[0] = ticket({
    status: "approved_waiting",
    choice: "continue",
    chosenAt: Date.now(),
    recovery: { state: "recovered" },
  });
  f.get.mockImplementation(() => Response.json({ batches }));
  fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
  expect(
    await screen.findByText("Status: Sent · Result recovered · Waiting to continue"),
  ).toBeTruthy();
  expect(screen.queryByText(/Choice not confirmed/)).toBeNull();
  expect(f.post).toHaveBeenCalledTimes(1);
});

it.each(["expired", "declined", "superseded"] as const)(
  "unlocks other sessions after an uncertain choice refresh resolves as %s",
  async (status) => {
    const second = ticket({ sessionId: "ses_second" });
    const f = server([ticket(), second]);
    f.post.mockImplementationOnce(() => new Response("not JSON", { status: 200 }));
    openInbox(f.api);
    await openCard();
    const firstButton = row("ses_first").getByRole("button", { name: "Continue" });
    const secondButton = row("ses_second").getByRole("button", { name: "Continue" });
    await waitFor(() => expect(disabled(firstButton)).toBe(false));
    fireEvent.click(firstButton);
    expect(await screen.findByText(/Choice not confirmed/)).toBeTruthy();
    expect(disabled(secondButton)).toBe(true);
    const { batches } = await f.get().json();
    batches[0].tickets[0] = ticket({
      status,
      ...(status === "expired" ? { expiresAt: Date.now() - 1 } : {}),
      ...(status === "declined" ? { choice: "do_not_send", chosenAt: Date.now() } : {}),
    });
    f.get.mockImplementation(() => Response.json({ batches }));
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    await waitFor(() => expect(disabled(secondButton)).toBe(false));
    expect(screen.queryByText(/Choice not confirmed/)).toBeNull();
    fireEvent.click(secondButton);
    await waitFor(() => expect(f.post).toHaveBeenCalledTimes(2));
    expect(f.posted[1]).toMatchObject({ sessionId: second.sessionId, choice: "continue" });
  },
);

it.each(["continue", "do_not_send"] as const)(
  "only retries the same uncertain %s after refresh still shows awaiting approval",
  async (choice) => {
    const f = server([ticket(), ticket({ sessionId: "ses_other" })]);
    f.post.mockImplementationOnce(() => new Response("not JSON", { status: 200 }));
    openInbox(f.api);
    await openCard();
    const same = choice === "continue" ? "Continue" : "Do not send";
    const opposite = choice === "continue" ? "Do not send" : "Continue";
    const select = (id: string, name: string) => row(id).getByRole("button", { name });
    await waitFor(() => expect(disabled(select("ses_first", same))).toBe(false));
    fireEvent.click(select("ses_first", same));
    await screen.findByText(/Choice not confirmed/);
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    await waitFor(() => expect(disabled(select("ses_first", same))).toBe(false));
    expect(disabled(select("ses_first", opposite))).toBe(true);
    expect(disabled(select("ses_other", same))).toBe(true);
    fireEvent.click(select("ses_first", same));
    await waitFor(() => expect(f.post).toHaveBeenCalledTimes(2));
    expect(f.posted[0]).toEqual(f.posted[1]);
  },
);

it.each([
  [{ state: "held", reason: "dispatch_stopped" }, false],
  [{ state: "held", reason: "preflight_changed" }, true],
  [{ state: "held", reason: "result_rejected" }, true],
  [{ state: "dispatching" }, true],
  [{ state: "unknown" }, true],
] as const)("keeps approved Continue availability in sync with %j", async (recovery, blocked) => {
  const f = server([ticket({ status: "approved_waiting", choice: "continue", recovery })]);
  openInbox(f.api);
  await openCard();
  await waitFor(() =>
    expect(disabled(screen.getByRole("button", { name: "Refresh" }))).toBe(false),
  );
  expect(disabled(row("ses_first").getByRole("button", { name: "Do not send" }))).toBe(true);
  const button = row("ses_first").getByRole("button", { name: "Continue" });
  expect(disabled(button)).toBe(blocked);
  if (!blocked) {
    fireEvent.click(button);
    await waitFor(() => expect(f.posted).toMatchObject([{ choice: "continue" }]));
  }
});

it("reports an unconfirmed retry that reloads unchanged without locking other tickets", async () => {
  const f = server([
    ticket({
      status: "approved_waiting",
      choice: "continue",
      recovery: { state: "held", reason: "dispatch_stopped" },
    }),
    ticket({ sessionId: "ses_other" }),
  ]);
  f.post.mockImplementationOnce(() => {
    throw new TypeError("Synthetic network failure.");
  });
  openInbox(f.api);
  await openCard();
  const button = row("ses_first").getByRole("button", { name: "Continue" });
  await waitFor(() => expect(disabled(button)).toBe(false));
  const before = f.get.mock.calls.length;
  fireEvent.click(button);
  expect(await screen.findByText(/Continue retry not confirmed/)).toBeTruthy();
  await waitFor(() => expect(f.get.mock.calls.length).toBeGreaterThan(before));
  await waitFor(() =>
    expect(disabled(row("ses_other").getByRole("button", { name: "Continue" }))).toBe(false),
  );
  expect(disabled(row("ses_first").getByRole("button", { name: "Do not send" }))).toBe(true);
  expect(disabled(button)).toBe(false);
  expect(f.post).toHaveBeenCalledTimes(1);
});

it("polls only while dispatching is visible and cancels its timer on unmount", async () => {
  vi.useFakeTimers();
  try {
    const first = ticket({
      status: "approved_waiting",
      choice: "continue",
      recovery: { state: "dispatching" },
    });
    const f = server([first]);
    const props = { api: f.api, revision: 0, onThread: vi.fn(), onIssue: vi.fn() };
    const card = render(<ReadRecoveryInbox {...props} />);
    const tick = (ms: number) =>
      act(async () => {
        await vi.advanceTimersByTimeAsync(ms);
      });
    await tick(0);
    fireEvent.click(screen.getByRole("button", { name: /Restart read recovery/ }));
    await tick(0);
    expect(screen.getByText(/Sending · Not yet confirmed/)).toBeTruthy();
    const { batches } = await f.get().json();
    f.get.mockImplementation(() => Response.json({ batches }));
    const count = f.get.mock.calls.length;
    await tick(4_999);
    expect(f.get).toHaveBeenCalledTimes(count);
    await tick(1);
    expect(f.get).toHaveBeenCalledTimes(count + 1);
    expect(screen.getByText(/Sending · Not yet confirmed/)).toBeTruthy();
    batches[0].tickets[0] = { ...first, recovery: { state: "unknown" } };
    await tick(5_000);
    expect(f.get).toHaveBeenCalledTimes(count + 2);
    expect(screen.getByText(/On hold · Send result unknown/)).toBeTruthy();
    await tick(10_000);
    expect(f.get).toHaveBeenCalledTimes(count + 2);
    batches[0].tickets[0] = first;
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    await tick(0);
    expect(screen.getByText(/Sending · Not yet confirmed/)).toBeTruthy();
    card.unmount();
    await tick(10_000);
    expect(f.get).toHaveBeenCalledTimes(count + 3);
  } finally {
    vi.useRealTimers();
  }
});
