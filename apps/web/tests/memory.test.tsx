import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useLayoutEffect } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { App } from "../src/App";
import { BoardClient } from "../src/api/board";
import { MemoryView } from "../src/components/MemoryView";
import { COMPLETE_SETUP, PROJECT } from "./fixtures";

afterEach(() => {
  cleanup();
  sessionStorage.clear();
});

it("opens project memory, loads more subjects, and shows decision content as read-only text", async () => {
  sessionStorage.setItem(
    "cow.connection",
    JSON.stringify({ baseUrl: "", token: "fixture", projectId: PROJECT }),
  );
  const projectMemory = `/api/projects/${PROJECT}/memory`;
  const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
    const url = new URL(String(input), "https://fixture.invalid");
    if (url.pathname === "/api/setup/status") return Response.json(COMPLETE_SETUP);
    if (url.pathname.endsWith("/threads")) return Response.json({ threads: [] });
    if (url.pathname.endsWith("/events"))
      return new Response(new ReadableStream(), {
        headers: { "Content-Type": "text/event-stream" },
      });
    if (url.pathname.startsWith(projectMemory)) {
      expect(init?.method).toBe("GET");
      expect(init?.cache).toBe("no-store");
    }
    if (url.pathname === projectMemory)
      return Response.json(
        url.searchParams.has("cursor")
          ? { subjects: ["decisions-2"], nextCursor: null }
          : { subjects: ["decisions"], nextCursor: "decisions" },
      );
    if (url.pathname === `${projectMemory}/decisions-2`)
      return Response.json({
        memory: {
          subject: "decisions-2",
          content: "Fixture <SECRET>\n<not-markup>",
          decisionMemoryProvenance: { source: "unknown" },
        },
      });
    return new Response(null, { status: 404 });
  });
  const user = userEvent.setup();
  const rendered = render(<App fetchImpl={fetchImpl} />);
  await user.click(await screen.findByRole("button", { name: "Memory" }));
  const memory = await screen.findByRole("region", { name: "Project memory" });
  expect(await within(memory).findByRole("button", { name: "decisions" })).toBeTruthy();
  await user.click(within(memory).getByRole("button", { name: "Load more memory subjects" }));
  await user.click(await within(memory).findByRole("button", { name: "decisions-2" }));
  const detail = within(memory).getByRole("region", { name: "Memory detail" });
  expect(await within(detail).findByText(/Fixture <SECRET>/)).toBeTruthy();
  expect(within(detail).getByText(/not-markup/).tagName).toBe("PRE");
  expect(rendered.container.querySelector("not-markup")).toBeNull();
  expect(within(detail).getByRole("note")).toBeTruthy();
  expect(within(detail).queryByRole("textbox")).toBeNull();
  expect(within(detail).queryByRole("button", { name: /edit|save|delete/i })).toBeNull();
});

it("can continue an empty memory page without looping automatically", async () => {
  sessionStorage.setItem(
    "cow.connection",
    JSON.stringify({ baseUrl: "", token: "fixture", projectId: PROJECT }),
  );
  const requests: Array<string | null> = [];
  const fetchImpl = vi.fn<typeof fetch>(async (input) => {
    const url = new URL(String(input), "https://fixture.invalid");
    if (url.pathname === "/api/setup/status") return Response.json(COMPLETE_SETUP);
    if (url.pathname.endsWith("/threads")) return Response.json({ threads: [] });
    if (url.pathname.endsWith("/events"))
      return new Response(new ReadableStream(), {
        headers: { "Content-Type": "text/event-stream" },
      });
    if (url.pathname === `/api/projects/${PROJECT}/memory`) {
      const cursor = url.searchParams.get("cursor");
      requests.push(cursor);
      return cursor === "m1.opaque-fixture"
        ? Response.json({ subjects: ["visible-topic"], nextCursor: null })
        : Response.json({ subjects: [], nextCursor: "m1.opaque-fixture" });
    }
    return new Response(null, { status: 404 });
  });
  const user = userEvent.setup();
  render(<App fetchImpl={fetchImpl} />);
  await user.click(await screen.findByRole("button", { name: "Memory" }));
  const memory = await screen.findByRole("region", { name: "Project memory" });
  const more = await within(memory).findByRole("button", { name: "Load more memory subjects" });
  expect(requests).toEqual([null]);
  expect(within(memory).queryByText("No memory subjects yet.")).toBeNull();
  await user.click(more);
  expect(await within(memory).findByRole("button", { name: "visible-topic" })).toBeTruthy();
  expect(requests).toEqual([null, "m1.opaque-fixture"]);
  expect(within(memory).queryByRole("button", { name: "Load more memory subjects" })).toBeNull();
});

it("adds just the next two pages, then replays the visible window on a revision change", async () => {
  const api = new BoardClient({ baseUrl: "", token: "fixture", projectId: PROJECT });
  let fresh = false;
  const list = vi.spyOn(api, "listMemory").mockImplementation(async (cursor) => {
    const prefix = fresh ? "fresh" : "old";
    if (cursor === undefined) {
      return { rows: [{ id: `${prefix}-alpha` }], nextCursor: `${prefix}-one` };
    }
    if (cursor === `${prefix}-one`) {
      return {
        rows: [{ id: `${prefix}-alpha` }, { id: `${prefix}-beta` }],
        nextCursor: `${prefix}-two`,
      };
    }
    expect(cursor).toBe(`${prefix}-two`);
    return { rows: [{ id: `${prefix}-beta` }, { id: `${prefix}-gamma` }], nextCursor: null };
  });
  const requests = () => list.mock.calls.map(([cursor]) => cursor);
  const user = userEvent.setup();
  const { rerender } = render(<MemoryView api={api} revision={1} />);
  const memory = within(screen.getByRole("region", { name: "Project memory" }));
  const more = () => memory.getByRole("button", { name: "Load more memory subjects" });
  await memory.findByRole("button", { name: "old-alpha" });
  await user.click(more());
  await memory.findByRole("button", { name: "old-beta" });
  await user.click(more());
  await memory.findByRole("button", { name: "old-gamma" });
  expect(requests()).toEqual([undefined, "old-one", "old-two"]);
  expect(memory.getAllByRole("button").map((button) => button.textContent)).toEqual([
    "old-alpha",
    "old-beta",
    "old-gamma",
  ]);

  fresh = true;
  rerender(<MemoryView api={api} revision={2} />);
  await memory.findByRole("button", { name: "fresh-gamma" });
  expect(requests()).toEqual([
    undefined,
    "old-one",
    "old-two",
    undefined,
    "fresh-one",
    "fresh-two",
  ]);
  expect(memory.getAllByRole("button").map((button) => button.textContent)).toEqual([
    "fresh-alpha",
    "fresh-beta",
    "fresh-gamma",
  ]);
});

it("does not carry a selected subject or its text into a reconnected project and token", async () => {
  const otherProject = "prj_01JF3Q2A4B5C6D7E8F9G0H1J2M";
  sessionStorage.setItem(
    "cow.connection",
    JSON.stringify({ baseUrl: "", token: "fixture-a", projectId: PROJECT }),
  );
  const projectMemory = (id: string) => `/api/projects/${id}/memory`;
  const requests: Array<{ path: string; token: string | null }> = [];
  const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
    const url = new URL(String(input), "https://fixture.invalid");
    if (url.pathname === "/api/setup/status") return Response.json(COMPLETE_SETUP);
    if (url.pathname.endsWith("/threads")) return Response.json({ threads: [] });
    if (url.pathname.endsWith("/events"))
      return new Response(new ReadableStream(), {
        headers: { "Content-Type": "text/event-stream" },
      });
    requests.push({ path: url.pathname, token: new Headers(init?.headers).get("Authorization") });
    if ([projectMemory(PROJECT), projectMemory(otherProject)].includes(url.pathname))
      return Response.json({ subjects: ["shared-subject"], nextCursor: null });
    if (url.pathname === `${projectMemory(PROJECT)}/shared-subject`)
      return Response.json({
        memory: { subject: "shared-subject", content: "First project fixture text." },
      });
    return new Response(null, { status: 404 });
  });
  const user = userEvent.setup();
  render(<App fetchImpl={fetchImpl} />);
  await user.click(await screen.findByRole("button", { name: "Memory" }));
  await user.click(await screen.findByRole("button", { name: "shared-subject" }));
  expect(await screen.findByText("First project fixture text.")).toBeTruthy();

  await user.click(screen.getByRole("button", { name: "Disconnect" }));
  expect(screen.queryByText("First project fixture text.")).toBeNull();
  await user.type(screen.getByLabelText("API token"), "fixture-b");
  await user.type(screen.getByLabelText("Project ID"), otherProject);
  await user.click(screen.getByRole("button", { name: "Connect" }));
  await user.click(await screen.findByRole("button", { name: "Memory" }));
  expect(
    (await screen.findByRole("button", { name: "shared-subject" })).getAttribute("aria-pressed"),
  ).toBe("false");
  expect(screen.queryByRole("region", { name: "Memory detail" })).toBeNull();
  expect(screen.queryByText("First project fixture text.")).toBeNull();
  expect(requests).toContainEqual({ path: projectMemory(otherProject), token: "Bearer fixture-b" });
  expect(
    requests.some(({ path }) => path === `${projectMemory(otherProject)}/shared-subject`),
  ).toBe(false);
});

function MemoryConnectionRace({
  api,
  onSwitch,
}: {
  api: BoardClient;
  onSwitch?: (() => void) | undefined;
}) {
  useLayoutEffect(() => {
    if (!onSwitch) return;
    screen.getByRole("button", { name: "Load more memory subjects" }).click();
    onSwitch();
  }, [onSwitch]);
  return <MemoryView api={api} revision={1} />;
}

it("does not append using the former connection's cursor before the new read starts", async () => {
  const first = new BoardClient({ baseUrl: "", token: "fixture-a", projectId: PROJECT });
  const second = new BoardClient({ baseUrl: "", token: "fixture-b", projectId: PROJECT });
  const listFirst = vi
    .spyOn(first, "listMemory")
    .mockResolvedValue({ rows: [{ id: "old-topic" }], nextCursor: "old-cursor" });
  const listSecond = vi
    .spyOn(second, "listMemory")
    .mockResolvedValue({ rows: [{ id: "fresh-topic" }], nextCursor: null });
  const clickBeforeRead = vi.fn();
  const { rerender } = render(<MemoryConnectionRace api={first} />);
  await screen.findByRole("button", { name: "old-topic" });
  rerender(<MemoryConnectionRace api={second} onSwitch={clickBeforeRead} />);
  await screen.findByRole("button", { name: "fresh-topic" });
  expect(clickBeforeRead).toHaveBeenCalledOnce();
  expect(listFirst.mock.calls.map(([cursor]) => cursor)).toEqual([undefined]);
  expect(listSecond.mock.calls.map(([cursor]) => cursor)).toEqual([undefined]);
  expect(screen.queryByRole("button", { name: "old-topic" })).toBeNull();
});
