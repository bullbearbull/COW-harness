import { MessageEnvelope, type OutputRef } from "@cow-harness/protocol";
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ApiClient } from "../src/api/client";
import { type ChatMessage, ProjectChat } from "../src/components/ProjectChat";
import { ThreadView } from "../src/components/ThreadView";
import { eventId, PROJECT, THREAD, TS } from "./fixtures";

const actor = "act_01JF3Q2A4B5C6D7E8F9G0H1J2K";
const api = new ApiClient({ baseUrl: "", token: "fixture-token", projectId: PROJECT });
const thread = {
  id: THREAD,
  title: "Fixture thread",
  goal: "Read outputs",
  status: "working",
  checklist: null,
  createdAt: TS,
  updatedAt: TS,
} as const;

function envelope(n: number) {
  return {
    id: eventId(n),
    ts: TS,
    projectId: PROJECT,
    from: { kind: "orchestrator", id: actor },
    to: { kind: "human", id: actor },
    trust: "relay",
  } as const;
}

function chat(n: number, text: string, outputs?: OutputRef[]): ChatMessage {
  const message = MessageEnvelope.parse({
    ...envelope(n),
    from: { kind: "coordinator", id: actor },
    kind: "chat.message",
    body: { text, ...(outputs === undefined ? {} : { outputs }) },
  });
  if (message.kind !== "chat.message") throw new Error("Expected chat fixture");
  return message;
}

afterEach(cleanup);

it("renders project outputs directly under their message without changing messages that have none", () => {
  const htmlTitle = "<img src=x onerror=alert(1)>";
  const messages = [
    chat(1, "Coordinator message", [
      { kind: "pr", ref: "https://example.test/pull/17", title: htmlTitle },
      { kind: "issue", ref: "COW-108", title: "Local issue identifier" },
      { kind: "file", ref: "docs/notes.md" },
    ]),
    chat(2, "No outputs"),
    chat(3, "Empty outputs", []),
  ];
  const { container } = render(<ProjectChat messages={messages} api={api} chatDisabled={false} />);
  const firstMessage = screen.getByText("Coordinator message").closest("li");
  if (!firstMessage) throw new Error("Missing message wrapper");
  const list = within(firstMessage).getByRole("list", { name: "Message outputs" });
  expect(list.previousElementSibling?.textContent).toBe("Coordinator message");
  const external = within(list).getByRole("link", { name: htmlTitle });
  expect(external.getAttribute("href")).toBe("https://example.test/pull/17");
  expect(external.getAttribute("target")).toBe("_blank");
  expect(external.getAttribute("rel")?.split(" ")).toEqual(["noopener", "noreferrer"]);
  expect(container.querySelector("img")).toBeNull();
  expect(within(list).getByText("Local issue identifier").closest("a")).toBeNull();
  expect(within(list).getByText("docs/notes.md").closest("a")).toBeNull();
  expect(screen.getAllByRole("list", { name: "Message outputs" })).toHaveLength(1);
});

it("renders replies and reports in their respective thread messages and keeps unsafe refs inert", () => {
  const messages = [
    MessageEnvelope.parse({
      ...envelope(1),
      threadId: THREAD,
      kind: "thread.message",
      body: {
        text: "Thread reply",
        outputs: [
          { kind: "doc", title: "Workspace doc", ref: "/docs/guide?view=full#intro" },
          { kind: "link", ref: "javascript:alert(1)" },
          { kind: "link", ref: "data:text/html,<script>alert(1)</script>" },
          { kind: "link", ref: "http://example.test/no-tls" },
          { kind: "link", ref: "//external.test/path" },
          { kind: "link", ref: String.raw`/\external.test/path` },
          { kind: "link", ref: "/%2Fexternal.test/path" },
          { kind: "link", ref: "https://fixture-user@external.test/path" },
          { kind: "link", ref: "java\tscript:alert(1)", title: "Embedded control" },
          { kind: "link", ref: "\nhttps://external.test/path", title: "Leading control" },
          { kind: "link", ref: "relative/page" },
        ],
      },
    }),
    MessageEnvelope.parse({
      ...envelope(2),
      threadId: THREAD,
      kind: "thread.report",
      body: {
        outcome: "result",
        summary: "Orchestrator finished",
        outputs: [{ kind: "link", ref: "https://example.test/report" }],
      },
    }),
    MessageEnvelope.parse({
      ...envelope(3),
      threadId: THREAD,
      kind: "thread.note",
      body: { text: "Note without outputs" },
    }),
  ];
  const { container } = render(
    <ThreadView
      detail={{ thread, messages, decisions: [] }}
      api={api}
      reload={vi.fn()}
      stale={false}
      revision={0}
      chatDisabled={false}
    />,
  );
  const [reply, report] = screen.getAllByRole("list", { name: "Message outputs" });
  if (!reply || !report) throw new Error("Expected reply and report lists");
  expect(reply.previousElementSibling?.textContent).toBe("Thread reply");
  expect(report.previousElementSibling?.textContent).toBe("result: Orchestrator finished");
  const local = within(reply).getByRole("link", { name: "Workspace doc" });
  expect(local.getAttribute("href")).toBe("/docs/guide?view=full#intro");
  expect(local.getAttribute("target")).toBeNull();
  expect(within(reply).getAllByRole("link")).toHaveLength(1);
  expect(within(reply).getByText("javascript:alert(1)").closest("a")).toBeNull();
  expect(
    within(reply).getByText("data:text/html,<script>alert(1)</script>").closest("a"),
  ).toBeNull();
  expect(container.querySelector("script")).toBeNull();
  expect(within(report).getByRole("link").getAttribute("target")).toBe("_blank");
});
