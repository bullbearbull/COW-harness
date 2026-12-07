import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { ApiClient } from "../src/api/client";
import type { DecisionView } from "../src/api/types";
import { WorkspaceDecisionCard } from "../src/components/MergeDecisionCard";

afterEach(cleanup);

const decision: DecisionView = {
  id: "decision-1",
  status: "open",
  request: {
    question: "Choose a path",
    reason: "Either option is available.",
    recommended: 0,
    options: [
      { label: "Alpha", consequence: "First path" },
      { label: "Beta", consequence: "Second path" },
    ],
  },
  requestMessageId: "request-1",
  chosen: null,
  answeredAt: null,
  executedAt: null,
  execution: null,
};

function setup(firstResponse: () => Promise<Response>) {
  const fetchImpl = vi.fn<typeof fetch>();
  fetchImpl.mockImplementationOnce(firstResponse);
  fetchImpl.mockImplementation(async () => Response.json({ id: "receipt-1" }));
  const api = new ApiClient(
    { baseUrl: "", token: "test-token", projectId: "project-1" },
    fetchImpl,
  );
  const accepted = vi.fn();
  const card = (current = decision) => (
    <WorkspaceDecisionCard
      api={api}
      decision={current}
      stale={false}
      onAccepted={accepted}
      threadId="thread-1"
      revision={0}
    />
  );
  const view = render(card());
  const user = userEvent.setup();
  const request = (call: number) => {
    const [url, init] = fetchImpl.mock.calls[call] ?? [];
    return {
      url,
      method: init?.method,
      key: new Headers(init?.headers).get("Idempotency-Key"),
      body: init?.body,
    };
  };
  return {
    user,
    accepted,
    fetchImpl,
    request,
    refresh: (current: DecisionView) => view.rerender(card(current)),
    remount: () => {
      view.unmount();
      render(card());
    },
  };
}

it.each(["network", 408, 503] as const)(
  "retries the same answer after an unconfirmed response (%s)",
  async (failure) => {
    const { user, accepted, fetchImpl, request, remount } = setup(async () => {
      if (failure === "network") throw new Error("HOST ERROR DETAIL");
      return Response.json({ error: { message: "HOST ERROR DETAIL" } }, { status: failure });
    });
    await user.click(screen.getByRole("button", { name: "Choose Alpha" }));
    expect((await screen.findByRole("alert")).textContent).toContain("could not be confirmed");
    expect(screen.queryByText("HOST ERROR DETAIL")).toBeNull();
    const first = request(0);
    expect(first).toEqual({
      url: "/api/decisions/decision-1/answer",
      method: "POST",
      key: expect.stringMatching(/^[0-9a-f-]{36}$/i),
      body: JSON.stringify({ chosen: 0 }),
    });
    remount();
    expect(screen.getByRole("alert").textContent).toContain("could not be confirmed");
    const alternative = screen.getByRole<HTMLButtonElement>("button", { name: "Choose Beta" });
    expect(alternative.disabled).toBe(true);
    await user.click(alternative);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(accepted).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Retry Alpha" }));
    expect(await screen.findByText("Answered")).toBeDefined();
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(request(1)).toEqual(first);
    expect(accepted).toHaveBeenCalledTimes(1);
  },
);

it("uses a different key for a different choice after a definite rejection", async () => {
  const { user, request, accepted } = setup(async () =>
    Response.json({ error: { message: "Answer was rejected for test-token." } }, { status: 403 }),
  );
  await user.click(screen.getByRole("button", { name: "Choose Alpha" }));
  expect((await screen.findByRole("alert")).textContent).toBe(
    "Answer was rejected for [redacted].",
  );
  const first = request(0);
  expect(first.key).toBeTruthy();
  const alternative = screen.getByRole<HTMLButtonElement>("button", { name: "Choose Beta" });
  expect(alternative.disabled).toBe(false);
  await user.click(alternative);
  expect(await screen.findByText("Answered")).toBeDefined();
  expect(request(1).key).toBeTruthy();
  expect(request(1).key).not.toBe(first.key);
  expect(request(1).body).toBe(JSON.stringify({ chosen: 1 }));
  expect(accepted).toHaveBeenCalledTimes(1);
});

it("shows a receipt, not execution or a resend, after a 201 decision answer", async () => {
  const { user, accepted, remount, fetchImpl } = setup(async () =>
    Response.json({ id: "receipt-1" }, { status: 201 }),
  );
  const receipt = "답변을 저장했어요.";
  expect(screen.queryByText(receipt)).toBeNull();
  await user.click(screen.getByRole("button", { name: "Choose Alpha" }));
  expect((await screen.findByRole("status")).textContent).toBe(receipt);
  expect(screen.getByText("Answered")).toBeDefined();
  expect(screen.queryByText("Done")).toBeNull();
  expect(screen.queryByRole("button", { name: /retry|choose/i })).toBeNull();
  expect(accepted).toHaveBeenCalledOnce();
  remount();
  expect(screen.getByRole("status").textContent).toBe(receipt);
  expect(fetchImpl).toHaveBeenCalledOnce();
});

it.each([
  { execution: { ok: true, detail: {} }, visible: "Done" },
  {
    execution: { ok: false, detail: { message: "Fixture failed." } },
    visible: "Failed: Fixture failed.",
  },
])(
  "hides the 201 receipt when execution is displayed: $visible",
  async ({ execution, visible }) => {
    const { user, refresh, fetchImpl } = setup(async () =>
      Response.json({ id: "receipt-1" }, { status: 201 }),
    );
    await user.click(screen.getByRole("button", { name: "Choose Alpha" }));
    expect((await screen.findByRole("status")).textContent).toBe("답변을 저장했어요.");
    refresh({ ...decision, status: "answered", chosen: 0, execution });
    expect(screen.getByText(visible)).toBeDefined();
    expect(screen.queryByText("답변을 저장했어요.")).toBeNull();
    // Even a later stale open view must not allow resending the accepted answer.
    refresh(decision);
    expect(screen.queryByRole("button", { name: /retry|choose/i })).toBeNull();
    expect(fetchImpl).toHaveBeenCalledOnce();
  },
);
