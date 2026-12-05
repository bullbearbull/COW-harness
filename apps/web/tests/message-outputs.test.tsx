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
      { kind: "file", ref: "/private/notes.md" },
      { kind: "file", ref: "https://example.test/fake-file.md" },
    ]),
    chat(2, "No outputs"),
    chat(3, "Empty outputs", []),
  ];
  const { container } = render(<ProjectChat messages={messages} api={api} chatDisabled={false} />);
  const firstMessage = screen.getByText("Coordinator message").closest("li");
  if (!firstMessage) throw new Error("Missing message wrapper");
  const list = within(firstMessage).getByRole("list", { name: "Message outputs" });
  expect(list.previousElementSibling?.textContent).toBe("Coordinator message");
  const external = within(list).getByRole("link", { name: `${htmlTitle} (example.test)` });
  expect(external.getAttribute("href")).toBe("https://example.test/pull/17");
  expect(external.getAttribute("target")).toBe("_blank");
  expect(external.getAttribute("rel")?.split(" ")).toEqual(["noopener", "noreferrer"]);
  expect(container.querySelector("img")).toBeNull();
  expect(within(list).getByText("Local issue identifier").closest("a")).toBeNull();
  for (const file of ["docs/notes.md", "/private/notes.md", "https://example.test/fake-file.md"]) {
    expect(within(list).getByText(file).closest("a")).toBeNull();
  }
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
          { kind: "doc", ref: "/%5cexternal.test/path" },
          { kind: "doc", ref: "//external.test/doc" },
          { kind: "doc", ref: String.raw`/\external.test/doc` },
          { kind: "doc", ref: "/doc/../%252fexternal.test/doc" },
          { kind: "issue", ref: "/issues/COW-108" },
          { kind: "pr", ref: "/pull/23" },
          { kind: "link", ref: "/settings" },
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
  const untitled = within(report).getByRole("link", {
    name: "https://example.test/report (example.test)",
  });
  expect(untitled.getAttribute("target")).toBe("_blank");
});

it("adds the actual external hostname even when the title names a different site", () => {
  const title = "Trusted issues";
  render(
    <ProjectChat
      api={api}
      chatDisabled={false}
      messages={[
        chat(1, "External references", [
          { kind: "issue", ref: "https://ACTUAL.example.test:8443/item/3", title },
          { kind: "doc", ref: "https://docs.example.test/guide" },
          { kind: "link", ref: "https://link.example.test/foo", title: "Link somewhere else" },
        ]),
      ]}
    />,
  );
  const outputs = screen.getByRole("list", { name: "Message outputs" });
  const issue = within(outputs).getByRole("link", { name: `${title} (actual.example.test)` });
  expect(issue.getAttribute("href")).toBe("https://actual.example.test:8443/item/3");
  expect(issue.getAttribute("rel")).toBe("noopener noreferrer");
  expect(
    within(outputs).getByRole("link", {
      name: "https://docs.example.test/guide (docs.example.test)",
    }),
  ).toBeDefined();
  expect(
    within(outputs).getByRole("link", { name: "Link somewhere else (link.example.test)" }),
  ).toBeDefined();
});

it("shows the ASCII destination hostname alongside the original untitled reference", () => {
  const ref = "https://bücher.example.test/report";
  render(
    <ProjectChat
      api={api}
      chatDisabled={false}
      messages={[chat(1, "Read report", [{ kind: "link", ref }])]}
    />,
  );
  const link = screen.getByRole("link", { name: `${ref} (xn--bcher-kva.example.test)` });
  expect(link.getAttribute("href")).toBe("https://xn--bcher-kva.example.test/report");
});
