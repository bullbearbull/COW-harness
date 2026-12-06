import type { MessageEnvelope } from "@cow-harness/protocol";
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { ApiClient } from "../src/api/client";
import type { MergeLineCommentPage, MergeReview } from "../src/api/merge-review";
import type { DecisionView, ThreadDetail } from "../src/api/types";
import { ThreadView } from "../src/components/ThreadView";
import { CARD, eventId, PROJECT, THREAD, TS } from "./fixtures";

afterEach(cleanup);

const headSha = "a".repeat(40);
const baseSha = "b".repeat(40);
const merge: DecisionView = {
  id: CARD,
  status: "open",
  requestMessageId: eventId(1),
  request: {
    question: "Merge the earlier change?",
    recommended: 0,
    options: [
      { label: "Merge", consequence: "Merge the reviewed revision.", executes: true },
      { label: "Wait", consequence: "Leave this change open." },
    ],
    action: { type: "pr.merge", repo: "owner/example", pr: 1, headSha, method: "squash" },
  },
  chosen: null,
  answeredAt: null,
  executedAt: null,
  execution: null,
};
const confirming: DecisionView = {
  ...merge,
  id: "dec_01JF3Q2A4B5C6D7E8F9G0H1J2M",
  status: "answered",
  request: { ...merge.request, question: "Check the previous merge outcome?" },
  requestMessageId: eventId(2),
  chosen: 0,
  answeredAt: TS,
  canRecordMergeHostOutcome: true,
};
const ordinary: DecisionView = {
  ...merge,
  id: "dec_01JF3Q2A4B5C6D7E8F9G0H1J2N",
  request: {
    question: "Pick a draft?",
    recommended: 0,
    options: [{ label: "Short draft", consequence: "Keep it brief." }],
  },
  requestMessageId: eventId(3),
};
const envelope = {
  ts: TS,
  threadId: THREAD,
  projectId: PROJECT,
  from: { kind: "orchestrator", id: "act_01JF3Q2A4B5C6D7E8F9G0H1J2K" },
  to: { kind: "human", id: "act_01JF3Q2A4B5C6D7E8F9G0H1J2K" },
  trust: "relay",
} as const;
const messages: MessageEnvelope[] = Array.from({ length: 100 }, (_, index) => ({
  ...envelope,
  id: eventId(index + 10),
  kind: "thread.note",
  body: { text: "Recent note" },
}));
const detail: ThreadDetail = {
  thread: {
    id: THREAD,
    title: "Review changes",
    goal: "Review the draft",
    checklist: null,
    status: "working",
    createdAt: TS,
    updatedAt: TS,
  },
  messages,
  decisions: [merge, confirming, ordinary],
  nextCursor: messages[0]?.id,
};

function setup() {
  const fetchImpl = vi.fn<typeof fetch>(async (input) => {
    const path = String(input);
    if (path === `/api/decisions/${CARD}/merge-review/comments`) {
      return Response.json({
        liveReview: "available",
        baseSha,
        headSha,
        comments: [],
        nextCursor: null,
      } satisfies MergeLineCommentPage);
    }
    if (path === `/api/decisions/${CARD}/merge-review`) {
      return Response.json({
        decisionId: CARD,
        pinnedHeadSha: headSha,
        currentHeadSha: headSha,
        baseSha,
        headChanged: false,
        mergeable: true,
        checks: [],
        files: [
          {
            path: "notes.txt",
            status: "added",
            additions: 1,
            deletions: 0,
            patch: "@@ -0,0 +1 @@\n+A synthetic diff",
            patchTruncated: false,
          },
        ],
        truncated: false,
      } satisfies MergeReview);
    }
    throw new Error(`Unexpected fixture request: ${path}`);
  });
  const api = new ApiClient({ baseUrl: "", token: "fixture", projectId: PROJECT }, fetchImpl);
  const reload = vi.fn();
  const load = vi.fn();
  const view = (data: ThreadDetail) => (
    <ThreadView
      detail={data}
      api={api}
      reload={reload}
      stale={false}
      revision={1}
      chatDisabled={false}
      olderMessages={{ load, disabled: false, error: "" }}
    />
  );
  return { ...render(view(detail)), view, fetchImpl, load };
}

it("opens the normal read-only review from an earlier unanswered merge decision", async () => {
  const { fetchImpl } = setup();
  const open = screen.getByRole("region", { name: "Earlier open decisions" });
  expect(within(open).getByRole("heading", { name: merge.request.question })).toBeTruthy();
  await userEvent.click(within(open).getByRole("button", { name: "Review merge" }));
  const review = within(open).getByRole("region", { name: "Merge review" });
  expect(await within(review).findByText(/A synthetic diff/)).toBeTruthy();
  expect(
    fetchImpl.mock.calls.map(([input, init]) => [String(input), init?.method ?? "GET"]).sort(),
  ).toEqual([
    [`/api/decisions/${CARD}/merge-review`, "GET"],
    [`/api/decisions/${CARD}/merge-review/comments`, "GET"],
  ]);
});

it("shows the same merge card only once when its earlier message is loaded", async () => {
  const { rerender, view, load } = setup();
  expect(screen.getAllByRole("heading", { name: merge.request.question })).toHaveLength(1);
  await userEvent.click(screen.getByRole("button", { name: "이전 메시지 보기" }));
  expect(load).toHaveBeenCalledOnce();
  rerender(
    view({
      ...detail,
      messages: [
        { ...envelope, id: merge.requestMessageId, kind: "decision.request", body: merge.request },
        ...messages,
      ],
    }),
  );
  const open = screen.getByRole("region", { name: "Earlier open decisions" });
  expect(within(open).queryByRole("heading", { name: merge.request.question })).toBeNull();
  expect(screen.getAllByRole("heading", { name: merge.request.question })).toHaveLength(1);
  const loaded = screen.getByRole("heading", { name: merge.request.question }).closest("li");
  if (!loaded) throw new Error("Expected the merge card inside a loaded message.");
  expect(within(loaded).getByRole("button", { name: "Review merge" })).toBeTruthy();
});

it("keeps host confirmation separate and preserves the ordinary earlier decision", () => {
  setup();
  const open = screen.getByRole("region", { name: "Earlier open decisions" });
  const pending = screen.getByRole("region", {
    name: "Earlier merge decisions needing confirmation",
  });
  expect(within(open).getByRole("button", { name: "Choose Short draft" })).toBeTruthy();
  expect(within(open).queryByRole("heading", { name: confirming.request.question })).toBeNull();
  expect(within(pending).getByRole("heading", { name: confirming.request.question })).toBeTruthy();
  expect(within(pending).getByRole("status").textContent).toBe("Confirmation needed.");
  expect(within(pending).queryByRole("heading", { name: merge.request.question })).toBeNull();
});
