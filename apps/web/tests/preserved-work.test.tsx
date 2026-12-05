import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { BoardClient, type PreservedRef } from "../src/api/board";
import { ApiClient, ApiError } from "../src/api/client";
import type { DecisionView } from "../src/api/types";
import { WorkspaceDecisionCard } from "../src/components/MergeDecisionCard";
import { PreservedWork } from "../src/components/PreservedWork";

afterEach(cleanup);

it("shows a failed refresh and allows retry after an empty initial list", async () => {
  const api = new BoardClient({
    baseUrl: "http://localhost:8787",
    token: "fixture",
    projectId: "p",
  });
  const list = vi
    .spyOn(api, "listPreservedRefs")
    .mockResolvedValueOnce([])
    .mockRejectedValueOnce(
      new ApiError(502, "upstream", "Preserved work is temporarily unavailable.", true),
    )
    .mockResolvedValueOnce([] satisfies PreservedRef[]);
  const { rerender } = render(<PreservedWork api={api} id="issue" revision={0} />);
  await waitFor(() => expect(screen.queryByRole("region", { name: "Preserved work" })).toBeNull());
  rerender(<PreservedWork api={api} id="issue" revision={1} />);
  const retry = await screen.findByRole("button", { name: "Refresh preserved work" });
  expect(screen.getByRole("alert").textContent).toContain("temporarily unavailable");
  await userEvent.click(retry);
  await waitFor(() => expect(screen.queryByRole("region", { name: "Preserved work" })).toBeNull());
  expect(list).toHaveBeenCalledTimes(3);
});

const sha = "a".repeat(40);
const ref = "refs/cow/unpushed/ses_fixture";

it("shows the exact ref and commit in the discard confirmation", async () => {
  const api = new BoardClient({ baseUrl: "", token: "fixture", projectId: "p" });
  vi.spyOn(api, "listPreservedRefs").mockResolvedValue([
    {
      issueId: "issue",
      ref,
      sha,
      branch: "cow/work",
      reason: "push_not_confirmed",
      canDiscard: true,
      decision: { id: "decision", status: "open" },
    },
  ]);
  render(<PreservedWork api={api} id="issue" revision={0} />);
  const confirmation = await screen.findByRole("region", { name: "Discard preserved work" });
  expect(confirmation.textContent).toContain(ref);
  expect(confirmation.textContent).toContain(sha);
});

it.each([
  [{ status: "open" }, /^Review this decision/],
  [{ status: "answered", chosen: 0 }, /^The local copy was kept/],
  [{ status: "answered", chosen: 1 }, /^Retry the approved discard/],
  [
    { status: "answered", chosen: 1, executedAt: "now", execution: { ok: true, detail: {} } },
    /^The local copy was discarded/,
  ],
  [
    {
      status: "withdrawn",
      chosen: 1,
      execution: {
        ok: false,
        outcome: "no_effect",
        detail: { reason: "preserved_ref_already_cleared" },
      },
    },
    /^The preserved work was already cleared/,
  ],
] satisfies [Partial<DecisionView>, RegExp][])(
  "reports the result of the preserved work card %#",
  (patch, text) => {
    const baseDecision: DecisionView = {
      id: "decision",
      issueId: "issue",
      status: "open",
      requestMessageId: "message",
      chosen: null,
      answeredAt: null,
      executedAt: null,
      execution: null,
      request: {
        question: "Discard this local copy?",
        options: [
          { label: "Keep", consequence: "Leave it." },
          { label: "Discard", consequence: "Remove it.", executes: true },
        ],
        recommended: 0,
        action: { type: "preserved_ref.discard", issueId: "issue", repo: "acme/project", ref, sha },
      },
    };
    const decision = { ...baseDecision, ...patch };
    const api = new ApiClient({ baseUrl: "", token: "fixture", projectId: "p" });
    render(
      <WorkspaceDecisionCard
        api={api}
        decision={decision}
        threadId="thread"
        onAccepted={() => {}}
        stale={false}
        revision={0}
      />,
    );
    expect(screen.getByText(text)).toBeTruthy();
    if (
      !["open", "answered"].includes(decision.status) ||
      decision.chosen === 0 ||
      decision.execution?.ok
    )
      expect(screen.queryByText(/^(?:Review this decision|Retry the approved discard)/)).toBeNull();
  },
);

it("can retire without write ports and then shows the inert recovery listing", async () => {
  const api = new BoardClient({ baseUrl: "", token: "fixture", projectId: "p" });
  const entry = {
    issueId: "issue",
    ref,
    sha,
    branch: "cow/work",
    reason: "push_not_confirmed",
    canDiscard: false,
  } as const;
  vi.spyOn(api, "listPreservedRefs")
    .mockResolvedValueOnce([{ ...entry, decision: { id: "decision", status: "answered" } }])
    .mockResolvedValue([
      {
        ...entry,
        retired: true,
        decision: null,
        retirement: {
          lastConfirmedStage: "git_deleted",
          remainingCleanup: ["verify_workspace", "reconcile_listing"],
        },
      },
    ]);
  const retire = vi.spyOn(api, "retirePreservedRefDiscard").mockResolvedValue({ retired: true });
  const execute = vi.spyOn(api, "executePreservedRefDiscard");
  render(<PreservedWork api={api} id="issue" revision={0} />);
  const button = await screen.findByRole("button", {
    name: "Retire discard without deleting anything",
  });
  expect(screen.queryByRole("button", { name: "Retry approved discard" })).toBeNull();
  await userEvent.click(button);
  await screen.findByText(/Listed for manual recovery/);
  expect(
    screen.getByText(/Git deletion was confirmed; workspace removal was not confirmed/),
  ).toBeTruthy();
  expect(screen.getByRole("list", { name: "Remaining manual cleanup" }).textContent).toContain(
    "Verify the recorded workspace",
  );
  expect(retire).toHaveBeenCalledExactlyOnceWith("issue", "decision");
  expect(execute).not.toHaveBeenCalled();
});

it("explains that publication was disabled for the retained session", async () => {
  const api = new BoardClient({ baseUrl: "", token: "fixture", projectId: "p" });
  vi.spyOn(api, "listPreservedRefs").mockResolvedValue([
    {
      issueId: "issue",
      ref,
      sha,
      branch: null,
      reason: "publication_disabled",
      canDiscard: false,
      decision: null,
    },
  ]);
  render(<PreservedWork api={api} id="issue" revision={0} />);
  expect(await screen.findByText("Publication is disabled for this session.")).toBeDefined();
});
