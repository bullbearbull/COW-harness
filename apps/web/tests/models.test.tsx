import type { AssignmentTarget, ModelAssignmentChange } from "@cow-harness/protocol";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App";
import type {
  AssignmentChangeRecord,
  AssignmentRow,
  CatalogModel,
  GroupInput,
  ModelGroup,
  ProviderAccount,
} from "../src/api/models";
import { chatEvent, PROJECT, streamEntry, TS } from "./fixtures";

const ACTOR = "act_01JF3Q2A4B5C6D7E8F9G0H1J2K";
const API = `/api/projects/${PROJECT}`;
const CATALOG: CatalogModel[] = [
  { name: "Plain", provider: "example.test", modelId: "shared-id", effort: false },
  { name: "Think", provider: "example.test", modelId: "shared-id", effort: true },
];
const INITIAL: AssignmentRow[] = [
  {
    target: "coordinator",
    model: "Think",
    effort: null,
    effortSupported: true,
    registered: true,
    changedBy: null,
    changedAt: null,
  },
  {
    target: "orchestrator",
    model: "Think",
    effort: "low",
    effortSupported: true,
    registered: true,
    changedBy: ACTOR,
    changedAt: TS,
  },
  {
    target: "worker",
    model: "Plain",
    effort: null,
    effortSupported: false,
    registered: true,
    changedBy: null,
    changedAt: null,
  },
  {
    target: "search",
    model: "Deprecated",
    effort: null,
    effortSupported: false,
    registered: false,
    changedBy: null,
    changedAt: null,
  },
];

function fakeServer() {
  let assignments = INITIAL;
  let groups: ModelGroup[] = [
    { id: "workers", name: "All Workers", targets: ["worker", "search"], builtIn: true },
  ];
  let accounts: ProviderAccount[] = [
    { provider: "example.test", balanceSource: "provider_api", lastBalance: 17, checkedAt: TS },
  ];
  let stream: ReadableStreamDefaultController<Uint8Array> | undefined;
  let conflictOnConfirm = false;

  const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
    const path = String(input).slice(API.length);
    if (path === "/events") {
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            stream = controller;
          },
        }),
      );
    }
    if (path === "/threads") return Response.json({ threads: [] });
    if (path === "/models") return Response.json({ models: CATALOG });
    if (path === "/model-assignments") {
      if (init?.method !== "POST") return Response.json({ assignments });
      const { change, confirm } = JSON.parse(String(init.body)) as {
        change: ModelAssignmentChange;
        confirm?: AssignmentTarget[];
      };
      const targets =
        change.scope === "one"
          ? [change.target]
          : change.scope === "group"
            ? (groups.find(({ id }) => id === change.groupId)?.targets ?? [])
            : change.scope === "model"
              ? assignments.filter(({ model }) => model === change.from).map(({ target }) => target)
              : assignments.map(({ target }) => target);
      const changes: AssignmentChangeRecord[] = assignments
        .filter(({ target }) => targets.includes(target))
        .map(({ target, model, effort }) => ({
          target,
          from: { model, effort },
          to:
            change.scope === "model"
              ? { model: change.to, effort }
              : {
                  model: change.model ?? model,
                  effort: target === "coordinator" ? null : (change.effort ?? effort),
                },
        }));
      if (change.scope === "model" && confirm === undefined)
        return Response.json({ applied: false, changes });
      if (
        confirm !== undefined &&
        (conflictOnConfirm ||
          confirm.some((target) => !targets.includes(target)) ||
          confirm.length !== targets.length)
      ) {
        conflictOnConfirm = false;
        return Response.json({ error: { code: "conflict", message: "Conflict" } }, { status: 409 });
      }
      assignments = assignments.map((row) => {
        const changed = changes.find(({ target }) => target === row.target);
        if (!changed) return row;
        const model = CATALOG.find(({ name }) => name === changed.to.model);
        return {
          ...row,
          ...changed.to,
          registered: model !== undefined,
          effortSupported: model?.effort ?? false,
          changedBy: ACTOR,
          changedAt: TS,
        };
      });
      return Response.json({ applied: true, changes });
    }
    if (path === "/model-groups" && init?.method === "GET") return Response.json({ groups });
    if (path === "/model-groups" && init?.method === "POST") {
      const body = JSON.parse(String(init.body)) as GroupInput;
      const group = { ...body, id: "grp_test", builtIn: false };
      groups = [...groups, group];
      return Response.json({ group }, { status: 201 });
    }
    if (path === "/model-groups/grp_test" && init?.method === "PUT") {
      const body = JSON.parse(String(init.body)) as GroupInput;
      const group = { ...body, id: "grp_test", builtIn: false };
      groups = groups.map((old) => (old.id === group.id ? group : old));
      return Response.json({ group });
    }
    if (path === "/model-groups/grp_test" && init?.method === "DELETE") {
      groups = groups.filter(({ id }) => id !== "grp_test");
      return new Response(null, { status: 204 });
    }
    if (path === "/provider-accounts") return Response.json({ accounts });
    if (path === "/provider-accounts/example.test" && init?.method === "PUT") {
      const account = { ...accounts[0], ...JSON.parse(String(init.body)) } as ProviderAccount;
      accounts = [account];
      return Response.json({ account });
    }
    return new Response(null, { status: 404 });
  });

  function event(n: number, type: string, payload: Record<string, unknown>) {
    const line = { ...chatEvent(n, "unused"), type, payload };
    stream?.enqueue(new TextEncoder().encode(streamEntry(line)));
  }

  return {
    fetchImpl,
    conflict: () => {
      conflictOnConfirm = true;
    },
    assignment: (n: number, actor: string) => {
      assignments = assignments.map((row) =>
        row.target === "orchestrator" ? { ...row, changedBy: actor } : row,
      );
      event(n, "model.assignment", { changes: [] });
    },
    turn: (n: number, payload: Record<string, unknown>) =>
      event(n, "model.turn", { model: "shared-id", ...payload }),
  };
}

async function openModels() {
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "Models" }));
  await screen.findByRole("heading", { name: "Assignments" });
  return user;
}

async function previewReplacement(user: ReturnType<typeof userEvent.setup>) {
  await user.selectOptions(screen.getByLabelText("From model"), "Think");
  await user.selectOptions(screen.getByLabelText("To model"), "Plain");
  await user.click(screen.getByRole("button", { name: "Preview" }));
  await screen.findByRole("button", { name: "Confirm" });
}

beforeEach(() => {
  sessionStorage.clear();
  sessionStorage.setItem(
    "cow.connection",
    JSON.stringify({ baseUrl: "", token: "example", projectId: PROJECT }),
  );
});
afterEach(cleanup);

describe("models", () => {
  it("loads the assignment table, displays server metadata, and saves a single assignment", async () => {
    const { fetchImpl } = fakeServer();
    render(<App fetchImpl={fetchImpl} />);
    const user = await openModels();
    expect(screen.getByText("Not registered")).toBeTruthy();
    const orchestrator = within(screen.getByRole("row", { name: /orchestrator/ }));
    expect(orchestrator.getByText(ACTOR)).toBeTruthy();
    expect(orchestrator.getByText(TS)).toBeTruthy();
    expect(screen.getByLabelText<HTMLSelectElement>("Effort for coordinator").disabled).toBe(true);
    expect(screen.getByLabelText<HTMLSelectElement>("Effort for worker").disabled).toBe(true);

    await user.selectOptions(screen.getByLabelText("Model for worker"), "Think");
    await user.selectOptions(screen.getByLabelText("Effort for worker"), "high");
    await user.click(screen.getByRole("button", { name: "Save worker" }));
    expect(fetchImpl).toHaveBeenCalledWith(
      `${API}/model-assignments`,
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({
          change: { scope: "one", target: "worker", model: "Think", effort: "high" },
        }),
      }),
    );
    await waitFor(() =>
      expect(within(screen.getByRole("row", { name: /^worker/ })).getByText(ACTOR)).toBeTruthy(),
    );
  });

  it("distinguishes unset, unchanged, and unsupported effort without clearing effort", async () => {
    const { fetchImpl } = fakeServer();
    render(<App fetchImpl={fetchImpl} />);
    const user = await openModels();
    const current = screen.getByLabelText<HTMLSelectElement>("Effort for orchestrator");
    const unsupported = screen.getByLabelText<HTMLSelectElement>("Effort for worker");
    expect(within(current).getByRole("option", { name: "Keep current effort" })).toBeTruthy();
    expect(within(current).queryByRole("option", { name: "None" })).toBeNull();
    expect(within(unsupported).getByRole("option", { name: "Not supported" })).toBeTruthy();

    await user.selectOptions(screen.getByLabelText("Model for worker"), "Think");
    expect(within(unsupported).getByRole("option", { name: "None" })).toBeTruthy();
    await user.selectOptions(current, "");
    expect(
      screen.getByRole<HTMLButtonElement>("button", { name: "Save orchestrator" }).disabled,
    ).toBe(true);
    await user.selectOptions(screen.getByLabelText("Model for orchestrator"), "Plain");
    await user.click(screen.getByRole("button", { name: "Save orchestrator" }));
    expect(fetchImpl).toHaveBeenCalledWith(
      `${API}/model-assignments`,
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ change: { scope: "one", target: "orchestrator", model: "Plain" } }),
      }),
    );
  });

  it("uses the all and group scopes for bulk changes", async () => {
    const { fetchImpl } = fakeServer();
    render(<App fetchImpl={fetchImpl} />);
    const user = await openModels();
    await user.selectOptions(screen.getByLabelText("Bulk model"), "Think");
    await user.selectOptions(screen.getByLabelText("Bulk effort"), "max");
    await user.click(screen.getByRole("button", { name: "Apply" }));
    expect(fetchImpl).toHaveBeenCalledWith(
      `${API}/model-assignments`,
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ change: { scope: "all", model: "Think", effort: "max" } }),
      }),
    );
    await user.selectOptions(screen.getByLabelText("Group", { exact: true }), "workers");
    await user.selectOptions(screen.getByLabelText("Bulk effort"), "medium");
    await user.click(screen.getByRole("button", { name: "Apply" }));
    expect(fetchImpl).toHaveBeenCalledWith(
      `${API}/model-assignments`,
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({
          change: { scope: "group", groupId: "workers", model: "Think", effort: "medium" },
        }),
      }),
    );
  });

  it("shows model replacement preview targets and confirms exactly those targets", async () => {
    const { fetchImpl } = fakeServer();
    render(<App fetchImpl={fetchImpl} />);
    const user = await openModels();
    await previewReplacement(user);
    expect(screen.getByText("coordinator: Think → Plain")).toBeTruthy();
    expect(screen.getByText("orchestrator: Think → Plain")).toBeTruthy();
    expect(fetchImpl).toHaveBeenCalledWith(
      `${API}/model-assignments`,
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ change: { scope: "model", from: "Think", to: "Plain" } }),
      }),
    );
    await user.click(screen.getByRole("button", { name: "Confirm" }));
    expect(fetchImpl).toHaveBeenCalledWith(
      `${API}/model-assignments`,
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({
          change: { scope: "model", from: "Think", to: "Plain" },
          confirm: ["coordinator", "orchestrator"],
        }),
      }),
    );
    await waitFor(() =>
      expect(screen.getByLabelText<HTMLSelectElement>("Model for coordinator").value).toBe("Plain"),
    );
  });

  it("requires a new preview after a 409 conflict before allowing another confirm", async () => {
    const server = fakeServer();
    render(<App fetchImpl={server.fetchImpl} />);
    const user = await openModels();
    await previewReplacement(user);
    server.conflict();
    await user.click(screen.getByRole("button", { name: "Confirm" }));
    expect(
      await screen.findByText("The affected assignments changed since the preview; preview again."),
    ).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Confirm" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "Preview" }));
    expect(await screen.findByRole("button", { name: "Confirm" })).toBeTruthy();
  });

  it("creates, edits and deletes user groups without exposing actions for built-in groups", async () => {
    const { fetchImpl } = fakeServer();
    render(<App fetchImpl={fetchImpl} />);
    const user = await openModels();
    expect(screen.getByText("All Workers: worker, search (built-in)")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Edit All Workers" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Delete All Workers" })).toBeNull();
    await user.type(screen.getByLabelText("Group name"), "Routing");
    await user.click(screen.getByRole("checkbox", { name: "search" }));
    await user.click(screen.getByRole("button", { name: "Create group" }));
    expect(await screen.findByText("Routing: search")).toBeTruthy();
    expect(fetchImpl).toHaveBeenCalledWith(
      `${API}/model-groups`,
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ name: "Routing", targets: ["search"] }),
      }),
    );

    await user.click(screen.getByRole("button", { name: "Edit Routing" }));
    await user.type(screen.getByLabelText("Group name"), " tasks");
    await user.click(screen.getByRole("button", { name: "Save group" }));
    expect(await screen.findByText("Routing tasks: search")).toBeTruthy();
    expect(fetchImpl).toHaveBeenCalledWith(
      `${API}/model-groups/grp_test`,
      expect.objectContaining({
        method: "PUT",
        body: JSON.stringify({ name: "Routing tasks", targets: ["search"] }),
      }),
    );
    await user.click(screen.getByRole("button", { name: "Delete Routing tasks" }));
    await waitFor(() => expect(screen.queryByText("Routing tasks: search")).toBeNull());
    expect(fetchImpl).toHaveBeenCalledWith(
      `${API}/model-groups/grp_test`,
      expect.objectContaining({
        method: "DELETE",
        body: undefined,
      }),
    );
  });

  it("updates the provider balance source without exposing credential fields", async () => {
    const { fetchImpl } = fakeServer();
    render(<App fetchImpl={fetchImpl} />);
    const user = await openModels();
    const accounts = within(screen.getByRole("region", { name: "Provider accounts" }));
    expect(accounts.getByText("17")).toBeTruthy();
    expect(accounts.queryByRole("textbox")).toBeNull();
    const source = accounts.getByLabelText<HTMLSelectElement>("Balance source for example.test");
    await user.selectOptions(source, "counted");
    await waitFor(() => expect(source.disabled).toBe(false));
    expect(source.value).toBe("counted");
    expect(fetchImpl).toHaveBeenCalledWith(
      `${API}/provider-accounts/example.test`,
      expect.objectContaining({
        method: "PUT",
        body: JSON.stringify({ balanceSource: "counted" }),
      }),
    );
  });

  it("aggregates streamed turns by catalog name, counts errors, and ignores replayed IDs", async () => {
    const { fetchImpl, turn } = fakeServer();
    render(<App fetchImpl={fetchImpl} />);
    await screen.findByText(/Event stream: open/);
    await act(async () => {
      const first = {
        modelName: "Think",
        step: 1,
        inputTokens: 21,
        outputTokens: 12,
        costUsd: 0.125,
      };
      turn(1, first);
      turn(1, first);
    });
    await openModels();
    const usage = within(screen.getByRole("region", { name: "Usage" }));
    expect(usage.getByText(/Only events received since connecting/)).toBeTruthy();
    await act(async () => {
      turn(2, { modelName: "Think", step: 2, inputTokens: 1, outputTokens: 3, costUsd: 0.125 });
      turn(3, { modelName: "Think", error: "Request failed", errorKind: "provider" });
      turn(4, { modelName: "Plain", step: 1, inputTokens: 4, outputTokens: 1, costUsd: null });
      turn(5, { step: 1, inputTokens: 10 });
    });
    const cells = (name: string) =>
      within(usage.getByRole("row", { name: new RegExp(`^${name}`) }))
        .getAllByRole("cell")
        .map((cell) => cell.textContent);
    expect(cells("Think")).toEqual(["3", "22", "15", "$0.25", "1"]);
    expect(cells("Plain")).toEqual(["1", "4", "1", "—", "0"]);
  });

  it("coalesces assignment notifications into a single refresh", async () => {
    const { fetchImpl, assignment } = fakeServer();
    render(<App fetchImpl={fetchImpl} />);
    await openModels();
    await act(async () => {
      assignment(1, "updated-once");
      assignment(2, "updated-twice");
    });
    expect(screen.queryByText("updated-once")).toBeNull();
    expect(await screen.findByText("updated-twice")).toBeTruthy();
    const assignmentFetches = fetchImpl.mock.calls.filter(
      ([url]) => url === `${API}/model-assignments`,
    );
    expect(assignmentFetches).toHaveLength(2);
  });
});
