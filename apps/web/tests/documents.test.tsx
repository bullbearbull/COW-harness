import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it } from "vitest";
import { App } from "../src/App";
import { DocumentsClient } from "../src/api/documents";
import { DocumentsView } from "../src/components/DocumentsView";

import { COMPLETE_SETUP, PROJECT } from "./fixtures";

const first = { id: "first", title: "First", body: "First body." };
const second = { id: "second", title: "Second", body: "<b>Plain text</b>" };
const projectPath = "/api/projects/fixture-project/documents";
const failure = (status: number, message: string) =>
  Response.json({ error: { message } }, { status });

afterEach(() => {
  cleanup();
  sessionStorage.clear();
});

it("opens Documents from workspace navigation", async () => {
  sessionStorage.setItem(
    "cow.connection",
    JSON.stringify({ baseUrl: "", token: "fixture", projectId: PROJECT }),
  );
  render(
    <App
      fetchImpl={async (input) => {
        const path = String(input);
        if (path.startsWith("/api/setup/status?")) return Response.json(COMPLETE_SETUP);
        if (path.endsWith("/documents"))
          return Response.json({ documents: [first], nextCursor: null });
        if (path.endsWith("/threads")) return Response.json({ threads: [] });
        if (path.endsWith("/events")) return new Response(new ReadableStream());
        return new Response(null, { status: 404 });
      }}
    />,
  );
  await userEvent.click(await screen.findByRole("button", { name: "Documents" }));
  const region = screen.getByRole("region", { name: "Project documents" });
  expect(await within(region).findByRole("button", { name: "First" })).toBeTruthy();
});

function setup(fetchImpl: typeof fetch) {
  const user = userEvent.setup();
  render(
    <DocumentsView
      api={
        new DocumentsClient(
          { baseUrl: "", projectId: "fixture-project", token: "fake-token" },
          fetchImpl,
        )
      }
    />,
  );
  return user;
}

it("lists additional pages, opens a text-only document, and saves title and body", async () => {
  const user = setup(async (input, options) => {
    const url = new URL(String(input), window.location.origin);
    if (url.pathname === projectPath) {
      return url.searchParams.get("cursor") === "first"
        ? Response.json({ documents: [second], nextCursor: null })
        : Response.json({ documents: [first], nextCursor: "first" });
    }
    if (url.pathname === "/api/documents/second") {
      return Response.json({
        document:
          options?.method === "PATCH"
            ? { id: second.id, ...JSON.parse(String(options.body)) }
            : second,
      });
    }
    throw new Error(`Unexpected request: ${url.pathname}`);
  });
  await screen.findByRole("button", { name: "First" });
  await user.click(screen.getByRole("button", { name: "More documents" }));
  await user.click(await screen.findByRole("button", { name: "Second" }));
  const detail = await screen.findByRole("article", { name: "Document detail" });
  expect(within(detail).getByText(second.body)).toBeTruthy();
  expect(detail.querySelector("b")).toBeNull();
  await user.click(within(detail).getByRole("button", { name: "Edit document" }));
  fireEvent.change(screen.getByLabelText("Title"), { target: { value: "Revised title" } });
  fireEvent.change(screen.getByLabelText("Body"), { target: { value: "Revised body" } });
  await user.click(screen.getByRole("button", { name: "Save document" }));
  expect(await screen.findByRole("heading", { name: "Revised title" })).toBeTruthy();
  expect(
    within(screen.getByRole("list", { name: "Documents list" })).getByRole("button", {
      name: "Revised title",
    }),
  ).toBeTruthy();
  expect(screen.getByText("Revised body")).toBeTruthy();
});

it("keeps a failed draft and reuses only the same send's key", async () => {
  const keys: (string | null)[] = [];
  const user = setup(async (input, options) => {
    expect(new URL(String(input), window.location.origin).pathname).toBe(projectPath);
    if (options?.method !== "POST") return Response.json({ documents: [], nextCursor: null });
    keys.push(new Headers(options.headers).get("Idempotency-Key"));
    if (keys.length === 1) return failure(503, "Try again later.");
    return Response.json(
      { document: { id: String(keys.length), ...JSON.parse(String(options.body)) } },
      { status: 201 },
    );
  });
  await waitFor(() => expect(screen.queryByText("Loading documents…")).toBeNull());
  const fill = (title: string) => {
    fireEvent.change(screen.getByLabelText("Title"), { target: { value: title } });
    fireEvent.change(screen.getByLabelText("Body"), { target: { value: "Keep this content." } });
  };
  await user.click(screen.getByRole("button", { name: "New document" }));
  fill("Draft title");
  await user.click(screen.getByRole("button", { name: "Create document" }));
  expect((await screen.findByRole("alert")).textContent).toBe("Try again later.");
  expect((screen.getByLabelText("Title") as HTMLInputElement).value).toBe("Draft title");
  expect((screen.getByLabelText("Body") as HTMLTextAreaElement).value).toBe("Keep this content.");
  expect(keys).toHaveLength(1);
  expect(keys[0]).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "Create document" }));
  await screen.findByRole("heading", { name: "Draft title" });
  expect(keys).toEqual([keys[0], keys[0]]);
  await user.click(screen.getByRole("button", { name: "New document" }));
  fill("Another title");
  await user.click(screen.getByRole("button", { name: "Create document" }));
  await screen.findByRole("heading", { name: "Another title" });
  expect(keys).toHaveLength(3);
  expect(keys[2]).toBeTruthy();
  expect(keys[2]).not.toBe(keys[0]);
});

it.each([403, 404])("shows the same safe not-found message for %s", async (status) => {
  const user = setup(async (input) =>
    new URL(String(input), window.location.origin).pathname === projectPath
      ? Response.json({ documents: [first], nextCursor: null })
      : failure(status, "Do not show raw access information."),
  );
  await user.click(await screen.findByRole("button", { name: "First" }));
  expect((await screen.findByRole("alert")).textContent).toBe("문서를 찾을 수 없음");
});
