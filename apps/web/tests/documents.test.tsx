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
  const stored = new Map();
  const user = setup(async (input, options) => {
    const path = new URL(String(input), window.location.origin).pathname;
    if (path !== projectPath) return Response.json({ document: stored.get(path) });
    if (options?.method !== "POST") return Response.json({ documents: [], nextCursor: null });
    keys.push(new Headers(options.headers).get("Idempotency-Key"));
    if (keys.length === 1) return failure(503, "Try again later.");
    const document = { id: String(keys.length), ...JSON.parse(String(options.body)) };
    stored.set(`/api/documents/${document.id}`, document);
    return Response.json({ document }, { status: 201 });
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

it("treats a create receipt as an ID and patches only changed fields from the freshly read document", async () => {
  const example =
    "Authorization: Bearer fixture-not-a-credential\nhttps://example.test/page?filter=active";
  const canonical = { id: "created", title: "Current stored title", body: example };
  const writes: unknown[] = [];
  let postCount = 0;
  let getCount = 0;
  const user = setup(async (input, options) => {
    const path = new URL(String(input), window.location.origin).pathname;
    if (path === projectPath && options?.method === "POST") {
      postCount++;
      expect(JSON.parse(String(options.body)).body).toBe(example);
      return Response.json(
        {
          document: {
            id: canonical.id,
            title: "Stale receipt title",
            body: "<SECRET> https://example.test/page",
          },
        },
        { status: 201 },
      );
    }
    if (path === projectPath) return Response.json({ documents: [], nextCursor: null });
    if (path === "/api/documents/created") {
      if (options?.method === "PATCH") {
        const fields = JSON.parse(String(options.body));
        writes.push(fields);
        return Response.json({ document: { ...canonical, ...fields } });
      }
      getCount++;
      return getCount === 1
        ? failure(503, "Could not read saved document.")
        : Response.json({ document: canonical });
    }
    throw new Error("Unexpected document request");
  });
  await waitFor(() => expect(screen.queryByText("Loading documents…")).toBeNull());
  await user.click(screen.getByRole("button", { name: "New document" }));
  fireEvent.change(screen.getByLabelText("Title"), { target: { value: "Submitted title" } });
  fireEvent.change(screen.getByLabelText("Body"), { target: { value: example } });
  await user.click(screen.getByRole("button", { name: "Create document" }));
  expect((await screen.findByRole("alert")).textContent).toBe("Could not read saved document.");
  expect(screen.queryByText("Stale receipt title")).toBeNull();
  expect(screen.queryByRole("button", { name: "Edit document" })).toBeNull();
  await user.click(screen.getByRole("button", { name: "Retry document" }));
  expect(await screen.findByRole("heading", { name: canonical.title })).toBeTruthy();
  const detail = screen.getByRole("article", { name: "Document detail" });
  expect(detail.querySelector("p")?.textContent).toBe(example);
  await user.click(screen.getByRole("button", { name: "Edit document" }));
  expect((screen.getByLabelText("Body") as HTMLTextAreaElement).value).toBe(example);
  await user.click(screen.getByRole("button", { name: "Save document" }));
  expect(screen.queryByRole("form", { name: "Edit document" })).toBeNull();
  expect(writes).toEqual([]);
  await user.click(screen.getByRole("button", { name: "Edit document" }));
  fireEvent.change(screen.getByLabelText("Title"), { target: { value: "Renamed" } });
  await user.click(screen.getByRole("button", { name: "Save document" }));
  await screen.findByRole("heading", { name: "Renamed" });
  expect(writes).toEqual([{ title: "Renamed" }]);
  expect(postCount).toBe(1);
  expect(getCount).toBe(2);
});

it("retries the first page without clearing an open draft", async () => {
  let reads = 0;
  const user = setup(async (input) => {
    expect(String(input)).toBe(projectPath);
    reads++;
    return reads === 1
      ? failure(503, "List temporarily unavailable.")
      : Response.json({ documents: [first], nextCursor: null });
  });
  expect((await screen.findByRole("alert")).textContent).toBe("List temporarily unavailable.");
  await user.click(screen.getByRole("button", { name: "New document" }));
  fireEvent.change(screen.getByLabelText("Title"), { target: { value: "My draft" } });
  fireEvent.change(screen.getByLabelText("Body"), { target: { value: "Untouched draft body" } });
  await user.click(screen.getByRole("button", { name: "Retry documents" }));
  expect(await screen.findByRole("button", { name: "First" })).toBeTruthy();
  expect((screen.getByLabelText("Title") as HTMLInputElement).value).toBe("My draft");
  expect((screen.getByLabelText("Body") as HTMLTextAreaElement).value).toBe("Untouched draft body");
  expect(screen.queryByRole("alert")).toBeNull();
  expect(reads).toBe(2);
});

it("resends an unconfirmed field even after its draft returns to the old value", async () => {
  let stored = first;
  const patches: unknown[] = [];
  const user = setup(async (input, options) => {
    const path = new URL(String(input), window.location.origin).pathname;
    if (path === projectPath) return Response.json({ documents: [stored], nextCursor: null });
    if (path !== "/api/documents/first") throw new Error("Unexpected document path");
    if (options?.method === "PATCH") {
      const patch = JSON.parse(String(options.body));
      patches.push(patch);
      stored = { ...stored, ...patch };
      if (patches.length === 1) throw new Error("Synthetic lost response");
    }
    return Response.json({ document: stored });
  });
  await user.click(await screen.findByRole("button", { name: first.title }));
  await user.click(await screen.findByRole("button", { name: "Edit document" }));
  const title = screen.getByLabelText("Title");
  fireEvent.change(title, { target: { value: "Changed before response loss" } });
  await user.click(screen.getByRole("button", { name: "Save document" }));
  expect(await screen.findByRole("alert")).toBeTruthy();
  expect(stored.title).toBe("Changed before response loss");
  fireEvent.change(title, { target: { value: first.title } });
  await user.click(screen.getByRole("button", { name: "Save document" }));
  await screen.findByRole("heading", { name: first.title });
  expect(patches).toEqual([{ title: "Changed before response loss" }, { title: first.title }]);
  expect(stored).toEqual(first);
  await user.click(screen.getByRole("button", { name: "Edit document" }));
  await user.click(screen.getByRole("button", { name: "Save document" }));
  expect(screen.queryByRole("form", { name: "Edit document" })).toBeNull();
  expect(patches).toHaveLength(2);
});

it.each([false, true])(
  "drops unconfirmed fields on cancel even if rereading fails (%s)",
  async (refreshFails) => {
    let stored = first;
    let reads = 0;
    const patches: unknown[] = [];
    const user = setup(async (input, options) => {
      const path = new URL(String(input), window.location.origin).pathname;
      if (path === projectPath) return Response.json({ documents: [stored], nextCursor: null });
      if (path !== "/api/documents/first") throw new Error("Unexpected document path");
      if (options?.method === "PATCH") {
        const patch = JSON.parse(String(options.body));
        patches.push(patch);
        stored = { ...stored, ...patch };
        if (patches.length === 1) throw new Error("Synthetic lost response");
        return Response.json({ document: stored });
      }
      reads++;
      if (reads === 2 && refreshFails) return failure(503, "Could not refresh the document.");
      return Response.json({ document: stored });
    });
    await user.click(await screen.findByRole("button", { name: first.title }));
    await user.click(await screen.findByRole("button", { name: "Edit document" }));
    fireEvent.change(screen.getByLabelText("Title"), { target: { value: "Unconfirmed title" } });
    await user.click(screen.getByRole("button", { name: "Save document" }));
    expect(await screen.findByRole("alert")).toBeTruthy();
    stored = { ...stored, title: "Changed by someone else" };

    await user.click(screen.getByRole("button", { name: "Cancel" }));
    const baselineTitle = refreshFails ? first.title : stored.title;
    expect(await screen.findByRole("heading", { name: baselineTitle })).toBeTruthy();
    await waitFor(() => expect(screen.queryByText("Loading document…")).toBeNull());
    expect(reads).toBe(2);
    if (refreshFails) {
      expect(screen.getByRole("alert").textContent).toBe("Could not refresh the document.");
    } else {
      expect(
        within(screen.getByRole("list", { name: "Documents list" })).getByRole("button", {
          name: baselineTitle,
        }),
      ).toBeTruthy();
    }

    await user.click(screen.getByRole("button", { name: "Edit document" }));
    expect((screen.getByLabelText("Title") as HTMLInputElement).value).toBe(baselineTitle);
    fireEvent.change(screen.getByLabelText("Body"), { target: { value: "Only change the body" } });
    await user.click(screen.getByRole("button", { name: "Save document" }));
    await screen.findByRole("heading", { name: "Changed by someone else" });
    expect(patches).toEqual([{ title: "Unconfirmed title" }, { body: "Only change the body" }]);
    expect(stored.title).toBe("Changed by someone else");
  },
);

async function reopenStaleDocument(retryStatus = 200, loseSecondPatch = false) {
  let stored = first;
  let reads = 0;
  const patches: unknown[] = [];
  const user = setup(async (input, options) => {
    const path = new URL(String(input), window.location.origin).pathname;
    if (path === projectPath) return Response.json({ documents: [stored], nextCursor: null });
    if (path !== "/api/documents/first") throw new Error("Unexpected document path");
    if (options?.method === "PATCH") {
      const patch = JSON.parse(String(options.body));
      patches.push(patch);
      stored = { ...stored, ...patch };
      if (patches.length === 1 || (loseSecondPatch && patches.length === 2))
        throw new Error("Synthetic lost response");
      return Response.json({ document: stored });
    }
    reads++;
    if (reads === 2) return failure(503, "Could not refresh the document.");
    if (reads > 2 && retryStatus !== 200) return failure(retryStatus, "Access was lost.");
    return Response.json({ document: stored });
  });
  await user.click(await screen.findByRole("button", { name: first.title }));
  await user.click(await screen.findByRole("button", { name: "Edit document" }));
  fireEvent.change(screen.getByLabelText("Title"), { target: { value: "Unconfirmed title" } });
  await user.click(screen.getByRole("button", { name: "Save document" }));
  expect(await screen.findByRole("alert")).toBeTruthy();
  stored = { ...stored, body: "Remote body" };
  await user.click(screen.getByRole("button", { name: "Cancel" }));
  expect(await screen.findByText("최신 내용을 확인하지 못했어요.")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Retry document" })).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "Edit document" }));
  expect(screen.getByText("최신 내용을 확인하지 못했어요.")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Retry document" })).toBeTruthy();
  return {
    user,
    patches,
    changeRemotely: (fields: Partial<typeof stored>) => {
      stored = { ...stored, ...fields };
    },
  };
}

it("keeps the stale warning in a new edit and writes only the touched title even at its cached value", async () => {
  const { user, patches } = await reopenStaleDocument();
  const title = screen.getByLabelText("Title");
  fireEvent.change(title, { target: { value: "Temporary title" } });
  fireEvent.change(title, { target: { value: first.title } });
  await user.click(screen.getByRole("button", { name: "Save document" }));
  expect(await screen.findByRole("heading", { name: first.title })).toBeTruthy();
  expect(screen.getByText("Remote body")).toBeTruthy();
  expect(patches).toEqual([{ title: "Unconfirmed title" }, { title: first.title }]);
});

it("keeps touched inputs on a successful retry, refreshes untouched ones, and restores no-op saves", async () => {
  const { user, patches } = await reopenStaleDocument();
  fireEvent.change(screen.getByLabelText("Body"), { target: { value: "Confirm this draft" } });

  await user.click(screen.getByRole("button", { name: "Retry document" }));
  await waitFor(() => expect(screen.queryByText("최신 내용을 확인하지 못했어요.")).toBeNull());
  expect(screen.queryByRole("button", { name: "Retry document" })).toBeNull();
  expect((screen.getByLabelText("Title") as HTMLInputElement).value).toBe("Unconfirmed title");
  expect((screen.getByLabelText("Body") as HTMLTextAreaElement).value).toBe("Confirm this draft");
  expect(patches).toEqual([{ title: "Unconfirmed title" }]);

  fireEvent.change(screen.getByLabelText("Body"), { target: { value: "Remote body" } });
  await user.click(screen.getByRole("button", { name: "Save document" }));
  expect(screen.queryByRole("form", { name: "Edit document" })).toBeNull();
  expect(patches).toEqual([{ title: "Unconfirmed title" }]);
});

it("drops the cached detail and edit on a retry that denies access", async () => {
  const { user, patches } = await reopenStaleDocument(403);
  await user.click(screen.getByRole("button", { name: "Retry document" }));
  expect((await screen.findByRole("alert")).textContent).toBe("문서를 찾을 수 없음");
  expect(screen.queryByRole("form", { name: "Edit document" })).toBeNull();
  expect(screen.queryByRole("article", { name: "Document detail" })).toBeNull();
  expect(screen.queryByText(first.body)).toBeNull();
  expect(patches).toEqual([{ title: "Unconfirmed title" }]);
});

it.each([true, false])(
  "reconciles unconfirmed writes with the successful detail retry (matches: %s)",
  async (latestMatches) => {
    const { user, patches, changeRemotely } = await reopenStaleDocument(200, true);
    fireEvent.change(screen.getByLabelText("Title"), { target: { value: "Desired title" } });
    fireEvent.change(screen.getByLabelText("Body"), { target: { value: "Desired body" } });
    await user.click(screen.getByRole("button", { name: "Save document" }));
    expect(await screen.findByText("The request could not be completed.")).toBeTruthy();
    const attempted = { title: "Desired title", body: "Desired body" };
    expect(patches).toEqual([{ title: "Unconfirmed title" }, attempted]);

    if (!latestMatches) changeRemotely({ title: "Another title" });
    await user.click(screen.getByRole("button", { name: "Retry document" }));
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: "Retry document" })).toBeNull(),
    );
    expect((screen.getByLabelText("Title") as HTMLInputElement).value).toBe("Desired title");
    expect((screen.getByLabelText("Body") as HTMLTextAreaElement).value).toBe("Desired body");
    expect(patches).toEqual([{ title: "Unconfirmed title" }, attempted]);

    await user.click(screen.getByRole("button", { name: "Save document" }));
    expect(await screen.findByRole("heading", { name: "Desired title" })).toBeTruthy();
    expect(patches).toEqual(
      latestMatches
        ? [{ title: "Unconfirmed title" }, attempted]
        : [{ title: "Unconfirmed title" }, attempted, { title: "Desired title" }],
    );
  },
);

it("clears a stale warning after a successful PATCH and uses normal comparisons on the next edit", async () => {
  const { user, patches } = await reopenStaleDocument();
  fireEvent.change(screen.getByLabelText("Body"), { target: { value: "New body" } });
  await user.click(screen.getByRole("button", { name: "Save document" }));
  expect(await screen.findByRole("heading", { name: "Unconfirmed title" })).toBeTruthy();
  expect(screen.queryByText("최신 내용을 확인하지 못했어요.")).toBeNull();
  expect(screen.queryByRole("button", { name: "Retry document" })).toBeNull();

  await user.click(screen.getByRole("button", { name: "Edit document" }));
  const title = screen.getByLabelText("Title");
  fireEvent.change(title, { target: { value: "Temporary title" } });
  fireEvent.change(title, { target: { value: "Unconfirmed title" } });
  await user.click(screen.getByRole("button", { name: "Save document" }));
  expect(screen.queryByRole("form", { name: "Edit document" })).toBeNull();
  expect(patches).toEqual([{ title: "Unconfirmed title" }, { body: "New body" }]);
});

it("keeps the stale warning when Save closes the edit without a PATCH", async () => {
  const { user, patches } = await reopenStaleDocument();
  await user.click(screen.getByRole("button", { name: "Save document" }));
  expect(screen.queryByRole("form", { name: "Edit document" })).toBeNull();
  expect(screen.getByText("최신 내용을 확인하지 못했어요.")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Retry document" })).toBeTruthy();
  expect(patches).toEqual([{ title: "Unconfirmed title" }]);
});
