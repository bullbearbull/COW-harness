import type { MessageEnvelope } from "@cow-harness/protocol";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { ApiClient } from "../src/api/client";
import type { DecisionView, ThreadDetail } from "../src/api/types";
import { ThreadView } from "../src/components/ThreadView";
import { CARD, eventId, PROJECT, THREAD, TS } from "./fixtures";

afterEach(cleanup);

const request: DecisionView["request"] = {
  question: "Pick an earlier draft",
  recommended: 0,
  options: [
    { label: "Short draft", consequence: "Short summary" },
    { label: "Long draft", consequence: "Full summary" },
  ],
};
const earlier: DecisionView = {
  id: CARD,
  issueId: null,
  status: "open",
  requestMessageId: eventId(1),
  request,
  chosen: null,
  answeredAt: null,
  executedAt: null,
  execution: null,
};
const envelope = {
  ts: TS,
  threadId: THREAD,
  projectId: PROJECT,
  from: { kind: "orchestrator", id: "act_01JF3Q2A4B5C6D7E8F9G0H1J2K" },
  to: { kind: "human", id: "act_01JF3Q2A4B5C6D7E8F9G0H1J2K" },
  trust: "relay",
} as const;
const messages: MessageEnvelope[] = Array.from({ length: 100 }, (_, i) => ({
  ...envelope,
  id: eventId(i + 10),
  kind: "thread.note",
  body: { text: "Recent note" },
}));
const detail: ThreadDetail = {
  thread: {
    id: THREAD,
    title: "Review",
    goal: "Pick a draft",
    checklist: null,
    status: "working",
    createdAt: TS,
    updatedAt: TS,
  },
  messages,
  decisions: [earlier],
  nextCursor: messages[0]?.id,
};

function setup() {
  const fetchImpl = vi.fn<typeof fetch>(async () =>
    Response.json({ messageId: eventId(3) }, { status: 201 }),
  );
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
  return { ...render(view(detail)), view, fetchImpl, reload, load };
}

it("answers an open decision beyond the latest 100 messages", async () => {
  const { fetchImpl, reload } = setup();
  const region = screen.getByRole("region", { name: "Earlier open decisions" });
  await userEvent.click(within(region).getByRole("button", { name: "Choose Short draft" }));
  await waitFor(() => expect(reload).toHaveBeenCalledOnce());
  expect(fetchImpl).toHaveBeenCalledExactlyOnceWith(
    `/api/decisions/${CARD}/answer`,
    expect.objectContaining({ method: "POST", body: '{"chosen":0}' }),
  );
});

it("moves the decision into the loaded history without duplicating it", async () => {
  const { rerender, view, load } = setup();
  expect(screen.getAllByRole("heading", { name: request.question })).toHaveLength(1);
  await userEvent.click(screen.getByRole("button", { name: "이전 메시지 보기" }));
  expect(load).toHaveBeenCalledOnce();
  rerender(
    view({
      ...detail,
      messages: [
        { ...envelope, id: earlier.requestMessageId, kind: "decision.request", body: request },
        ...messages,
      ],
    }),
  );
  expect(screen.queryByRole("region", { name: "Earlier open decisions" })).toBeNull();
  expect(screen.getAllByRole("heading", { name: request.question })).toHaveLength(1);
  expect(screen.getByRole("button", { name: "Choose Short draft" })).toBeTruthy();
});

it.each(["answered", "withdrawn"] as const)("does not surface an earlier %s card", (status) => {
  const { rerender, view } = setup();
  rerender(view({ ...detail, decisions: [{ ...earlier, status }] }));
  expect(screen.queryByRole("heading", { name: request.question })).toBeNull();
});
