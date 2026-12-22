import type { AssignmentTarget, ModelAssignmentChange } from "@cow-harness/protocol";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App";
import { ApiClient } from "../src/api/client";
import type {
  AssignmentChangeRecord,
  AssignmentRow,
  CatalogModel,
  GroupInput,
  ModelGroup,
  ProviderAccount,
  ProviderAdapterSummary,
} from "../src/api/models";
import { ModelsPanel } from "../src/components/models/ModelsPanel";
import { COMPLETE_SETUP, chatEvent, eventId, PROJECT, streamEntry, TS } from "./fixtures";

const ACTOR = "act_01JF3Q2A4B5C6D7E8F9G0H1J2K";
const API = `/api/projects/${PROJECT}`;
const CATALOG: CatalogModel[] = [
  { name: "Plain", provider: "example.test", modelId: "shared-id", effort: false, local: false },
  { name: "Think", provider: "example.test", modelId: "shared-id", effort: true, local: false },
  {
    name: "Waiting for key",
    provider: "example.test",
    modelId: "unavailable-id",
    effort: false,
    available: false,
    local: true,
    unavailableReason: "missing_api_key",
  },
];
const LOCAL_MODEL: CatalogModel = {
  name: "Local coordinator",
  provider: "llamacpp",
  modelId: "example",
  effort: false,
  local: true,
  available: true,
};
const PROVIDER_ADAPTERS: ProviderAdapterSummary[] = [
  {
    id: "llamacpp",
    protocol: "openai-compatible",
    kind: "local",
    localOrigins: ["http://127.0.0.1:9931"],
    credentialEnvNames: ["LOCAL_MODEL_ENV"],
  },
  {
    id: "openai-compatible",
    protocol: "openai-compatible",
    kind: "pay_as_you_go",
    localOrigins: [],
    credentialEnvNames: ["REMOTE_MODEL_ENV"],
  },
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

function fakeServer(
  models: readonly CatalogModel[] = CATALOG,
  adapters: readonly ProviderAdapterSummary[] = PROVIDER_ADAPTERS,
) {
  let assignments = INITIAL;
  let groups: ModelGroup[] = [
    { id: "workers", name: "All Workers", targets: ["worker", "search"], builtIn: true },
  ];
  let accounts: ProviderAccount[] = [
    { provider: "example.test", balanceSource: "provider_api", lastBalance: 17, checkedAt: TS },
  ];
  let stream: ReadableStreamDefaultController<Uint8Array> | undefined;
  let conflictOnConfirm = false;
  let loseCreateResponse = false;
  let changedCreateTargets: AssignmentTarget[] | undefined;
  let failedGroupReads = 0;
  let includeRoleBudgets = false;
  const assignmentReads: Promise<Response>[] = [];

  const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
    if (String(input).startsWith("/api/setup/status?")) return Response.json(COMPLETE_SETUP);
    const path = String(input).slice(API.length);
    if (path === "/budget")
      return Response.json({ status: "unconfigured", config: null, usage: null, stop: null });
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
    if (path.startsWith("/usage?")) return Response.json({ rows: [] });
    if (path.startsWith("/usage/errors?")) return Response.json({ errors: [], nextCursor: null });
    if (path === "/role-budgets")
      return Response.json({
        budgets: includeRoleBudgets
          ? [
              {
                role: "worker",
                unit: "tokens",
                used: 95,
                remaining: 5,
                allowance: 100,
                alertBelow: 10,
                cycleStart: TS,
                unknownCalls: 0,
                truncated: false,
                status: "below",
              },
              {
                role: "explore",
                unit: "usd",
                used: 2,
                remaining: null,
                allowance: null,
                alertBelow: null,
                cycleStart: null,
                unknownCalls: 1,
                truncated: false,
                status: "unknown",
              },
              {
                role: "search",
                unit: "usd",
                used: 4,
                remaining: null,
                allowance: 5,
                alertBelow: 2,
                cycleStart: TS,
                unknownCalls: 0,
                truncated: true,
                status: "unknown",
              },
            ]
          : [],
      });
    if (path === "/models") return Response.json({ models, providerAdapters: adapters });
    if (path === "/model-assignments") {
      if (init?.method !== "POST") {
        const override = assignmentReads.shift();
        const coordinator = assignments.find(({ target }) => target === "coordinator");
        const localCoordinator = models.some(
          ({ name, local }) => name === coordinator?.model && local,
        );
        return override === undefined
          ? Response.json({
              assignments,
              mode: localCoordinator ? "small_coordinator" : "pure_harness",
            })
          : override;
      }
      const { change, confirm } = JSON.parse(String(init.body)) as {
        change: ModelAssignmentChange;
        confirm?: Pick<AssignmentChangeRecord, "target" | "from">[];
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
        }))
        .filter(({ from, to }) => from.model !== to.model || from.effort !== to.effort);
      if (change.scope === "model" && confirm === undefined)
        return Response.json({ applied: false, changes });
      if (
        confirm !== undefined &&
        (conflictOnConfirm ||
          new Set(confirm.map(({ target }) => target)).size !== changes.length ||
          changes.some(
            ({ target, from }) =>
              !confirm.some(
                (entry) =>
                  entry.target === target &&
                  entry.from.model === from.model &&
                  entry.from.effort === from.effort,
              ),
          ))
      ) {
        conflictOnConfirm = false;
        return Response.json({ error: { code: "conflict", message: "Conflict" } }, { status: 409 });
      }
      assignments = assignments.map((row) => {
        const changed = changes.find(({ target }) => target === row.target);
        if (!changed) return row;
        const model = models.find(({ name }) => name === changed.to.model);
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
    if (path === "/model-groups" && init?.method === "GET") {
      if (failedGroupReads > 0) {
        failedGroupReads -= 1;
        return new Response(null, { status: 503 });
      }
      return Response.json({ groups });
    }
    if (path === "/model-groups" && init?.method === "POST") {
      const body = JSON.parse(String(init.body)) as GroupInput;
      const group = {
        ...body,
        targets: changedCreateTargets ?? body.targets,
        id: "grp_test",
        builtIn: false,
      };
      groups = [...groups, group];
      if (loseCreateResponse) {
        loseCreateResponse = false;
        throw new TypeError("Connection interrupted");
      }
      return Response.json({ group }, { status: 201 });
    }
    if (path === "/model-groups/grp_test" && init?.method === "PUT") {
      const body = JSON.parse(String(init.body)) as GroupInput;
      const group = {
        ...body,
        targets: changedCreateTargets ?? body.targets,
        id: "grp_test",
        builtIn: false,
      };
      groups = groups.map((old) => (old.id === group.id ? group : old));
      return Response.json({ group });
    }
    if (path === "/model-groups/grp_test" && init?.method === "DELETE") {
      groups = groups.filter(({ id }) => id !== "grp_test");
      return new Response(null, { status: 204 });
    }
    if (path === "/provider-accounts") return Response.json({ accounts });
    if (path === "/provider-accounts/stepfun" && init?.method === "PUT") {
      const account = {
        provider: "stepfun",
        balanceSource: "provider_api",
        lastBalance: null,
        checkedAt: null,
      } as const;
      accounts.push(account);
      return Response.json({ account });
    }
    if (path === "/provider-accounts/stepfun/refresh" && init?.method === "POST") {
      const account = {
        provider: "stepfun",
        balanceSource: "provider_api",
        lastBalance: 0,
        checkedAt: TS,
      } as const;
      accounts = accounts.map((current) => (current.provider === "stepfun" ? account : current));
      return Response.json({ account });
    }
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
    closeStream: () => stream?.close(),
    showRoleBudgets: () => {
      includeRoleBudgets = true;
    },
    workerTargets: (targets: AssignmentTarget[]) => {
      groups = groups.map((group) => (group.id === "workers" ? { ...group, targets } : group));
    },
    loseCreate: (failReads = 0, storedTargets?: AssignmentTarget[]) => {
      loseCreateResponse = true;
      failedGroupReads = failReads;
      changedCreateTargets = storedTargets;
    },
    delayAssignmentRead: (response: Promise<Response>) => {
      assignmentReads.push(response);
    },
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
  await user.click(await screen.findByRole("button", { name: "Models" }));
  await screen.findByRole("heading", { name: "Assignments" });
  return user;
}

async function previewReplacement(user: ReturnType<typeof userEvent.setup>) {
  await user.selectOptions(screen.getByLabelText("From model"), "Think");
  await user.selectOptions(screen.getByLabelText("To model"), "Plain");
  await user.click(screen.getByRole("button", { name: "Preview" }));
  await screen.findByRole("button", { name: "Confirm" });
}

function assignmentWrites(fetchImpl: ReturnType<typeof fakeServer>["fetchImpl"]) {
  return fetchImpl.mock.calls.filter(
    ([url, init]) => url === `${API}/model-assignments` && init?.method === "POST",
  );
}

function reads(fetchImpl: ReturnType<typeof fakeServer>["fetchImpl"], endpoint: string) {
  return fetchImpl.mock.calls.filter(
    ([url, init]) => url === `${API}${endpoint}` && init?.method === "GET",
  );
}

beforeEach(() => {
  sessionStorage.clear();
  sessionStorage.setItem(
    "cow.connection",
    JSON.stringify({ baseUrl: "", token: "example", projectId: PROJECT }),
  );
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("models", () => {
  it.each([
    ["/provider-accounts", "Provider accounts", "Groups"],
    ["/model-groups", "Groups", "Provider accounts"],
  ])("isolates %s read failures and retries only that section", async (endpoint, label, other) => {
    const server = fakeServer();
    const original = server.fetchImpl.getMockImplementation();
    if (!original) throw new Error("Missing fixture lookup");
    let first = true;
    server.fetchImpl.mockImplementation(async (input, init) => {
      if (String(input) === `${API}${endpoint}` && first) {
        first = false;
        return new Response(null, { status: 503 });
      }
      return original(input, init);
    });
    render(<App fetchImpl={server.fetchImpl} />);
    const user = await openModels();

    const failed = await screen.findByRole("region", { name: label });
    expect(within(failed).getByRole("alert").textContent).toContain(`${label} could not be loaded`);
    expect(await screen.findByRole("heading", { name: other })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Unavailable models" })).toBeTruthy();
    const unaffected = [
      "/models",
      "/model-assignments",
      endpoint === "/model-groups" ? "/provider-accounts" : "/model-groups",
    ];
    for (const path of unaffected) expect(reads(server.fetchImpl, path)).toHaveLength(1);
    await user.click(within(failed).getByRole("button", { name: `Retry ${label.toLowerCase()}` }));
    expect(await screen.findByRole("heading", { name: label })).toBeTruthy();
    expect(reads(server.fetchImpl, endpoint)).toHaveLength(2);
    for (const path of unaffected) expect(reads(server.fetchImpl, path)).toHaveLength(1);
  });

  it("does not let older section responses replace data after a newer connection read", async () => {
    const older = fakeServer();
    const newer = fakeServer();
    const original = older.fetchImpl.getMockImplementation();
    if (!original) throw new Error("Missing fixture lookup");
    let release: (response: Response) => void = () => {};
    const delayed = new Promise<Response>((resolve) => {
      release = resolve;
    });
    older.fetchImpl.mockImplementation(async (input, init) =>
      String(input) === `${API}/provider-accounts` ? delayed : original(input, init),
    );
    const connection = { baseUrl: "", token: "example", projectId: PROJECT };
    const oldApi = new ApiClient(connection, older.fetchImpl);
    const newApi = new ApiClient(connection, newer.fetchImpl);
    const usage = new Map();
    const { rerender } = render(<ModelsPanel api={oldApi} revision={0} usage={usage} />);
    await waitFor(() => expect(reads(older.fetchImpl, "/provider-accounts")).toHaveLength(1));

    rerender(<ModelsPanel api={newApi} revision={0} usage={usage} />);
    await screen.findByRole("rowheader", { name: "example.test" });
    await act(async () =>
      release(
        Response.json({
          accounts: [
            {
              provider: "stale.example.test",
              balanceSource: "counted",
              lastBalance: null,
              checkedAt: null,
            },
          ],
        }),
      ),
    );
    expect(screen.getByRole("rowheader", { name: "example.test" })).toBeTruthy();
    expect(screen.queryByText("stale.example.test")).toBeNull();
  });

  it("shows known use, the threshold and unknown role budget amounts", async () => {
    const server = fakeServer();
    server.showRoleBudgets();
    render(<App fetchImpl={server.fetchImpl} />);
    await openModels();
    const table = await screen.findByRole("table", { name: "Role budget availability" });
    const worker = within(table).getByRole("row", { name: /worker/ });
    expect(within(worker).getByText("95 tokens")).toBeTruthy();
    expect(within(worker).getByText("5 tokens")).toBeTruthy();
    expect(within(worker).getByText("Below threshold")).toBeTruthy();
    const explore = within(table).getByRole("row", { name: /explore/ });
    expect(within(explore).getByText(/USD 2.*1 calls with unknown usage/)).toBeTruthy();
    expect(within(explore).getAllByText("Unknown")).toHaveLength(2);
    const search = within(table).getByRole("row", { name: /search/ });
    expect(
      within(search).getByText(/USD 4.*Partial usage: aggregation limit reached/),
    ).toBeTruthy();
    expect(within(search).getAllByText("Unknown")).toHaveLength(2);
  });

  it("refreshes role budgets after a minute without any model event", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const server = fakeServer();
    server.showRoleBudgets();
    render(<App fetchImpl={server.fetchImpl} />);
    await openModels();
    await screen.findByRole("table", { name: "Role budget availability" });
    const count = () =>
      server.fetchImpl.mock.calls.filter(([url]) => String(url).endsWith("/role-budgets")).length;
    const initial = count();
    await act(async () => vi.advanceTimersByTimeAsync(60_000));
    expect(count()).toBeGreaterThan(initial);
  });

  it("loads history and errors only when usage history is expanded", async () => {
    const { fetchImpl } = fakeServer();
    render(<App fetchImpl={fetchImpl} />);
    const user = await openModels();
    const usageReads = () =>
      fetchImpl.mock.calls
        .map(([url]) => String(url))
        .filter((url) => url.startsWith(`${API}/usage`));
    const trigger = screen.getByRole("button", { name: "Show usage history" });
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(usageReads()).toEqual([]);
    await user.click(trigger);
    expect(await screen.findByText("No usage errors for this selection.")).toBeTruthy();
    expect(usageReads()).toEqual([
      expect.stringContaining(`${API}/usage?`),
      expect.stringContaining(`${API}/usage/errors?`),
    ]);
  });

  it("shows the subscription terms on the model list and in assignment settings", async () => {
    const termsURL = "https://docs.z.ai/legal-agreement/subscription-terms";
    const { fetchImpl } = fakeServer(
      CATALOG.map((row) =>
        row.name === "Think"
          ? {
              ...row,
              available: false,
              unavailableReason: "plan_preset_disabled",
              plan: { id: "zai-coding-plan", termsURL },
            }
          : row,
      ),
    );
    render(<App fetchImpl={fetchImpl} />);
    await openModels();
    const plans = screen.getByRole("region", { name: "Subscription presets" });
    const assignment = screen.getByRole("rowheader", { name: "coordinator" }).closest("tr");
    if (assignment === null) throw new Error("Missing assignment row");
    for (const section of [plans, assignment]) {
      expect(
        within(section)
          .getByRole("link", { name: "구독 플랜 · 약관 확인 필요" })
          .getAttribute("href"),
      ).toBe(termsURL);
      expect(within(section).getByText(/플랜 프리셋이 활성화되지 않음/)).toBeTruthy();
      expect(within(section).getByText(/활성화는 공급자 허가를 대신하지 않으며/)).toBeTruthy();
      expect(within(section).getByText("COW_PLAN_PRESETS_ENABLED")).toBeTruthy();
      expect(within(section).queryByText(/해당 플랜 전용 키 환경변수를/)).toBeNull();
    }
  });

  it("offers only the plan key recovery when the plan is missing a credential", async () => {
    const termsURL = "https://docs.z.ai/legal-agreement/subscription-terms";
    const { fetchImpl } = fakeServer(
      CATALOG.map((row) =>
        row.name === "Think"
          ? {
              ...row,
              available: false,
              unavailableReason: "missing_api_key",
              plan: { id: "zai-coding-plan", termsURL },
            }
          : row,
      ),
    );
    render(<App fetchImpl={fetchImpl} />);
    await openModels();
    const plans = within(screen.getByRole("region", { name: "Subscription presets" }));
    expect(
      plans.getByText(/해당 플랜 전용 키 환경변수를 서버에 설정하고 재시작하세요/),
    ).toBeTruthy();
    expect(plans.getByText(/사용 책임은 운영자에게 있습니다/)).toBeTruthy();
    expect(plans.getByRole("link", { name: /약관 확인 필요/ }).getAttribute("href")).toBe(termsURL);
    expect(plans.queryByText("COW_PLAN_PRESETS_ENABLED")).toBeNull();
  });

  it("switches both modes using only a Coordinator assignment and filters eligible models", async () => {
    const server = fakeServer([...CATALOG, LOCAL_MODEL]);
    render(<App fetchImpl={server.fetchImpl} />);
    const user = await openModels();
    const mode = within(screen.getByRole("region", { name: "Harness mode" }));
    const picker = mode.getByLabelText("Coordinator model for this mode");
    expect(mode.getByText("Current mode: Pure harness")).toBeTruthy();
    expect(within(picker).queryByRole("option", { name: LOCAL_MODEL.name })).toBeNull();
    await user.click(mode.getByRole("radio", { name: "Small Coordinator model" }));
    expect(within(picker).queryByRole("option", { name: "Think" })).toBeNull();
    expect(within(picker).queryByRole("option", { name: "Waiting for key" })).toBeNull();
    await user.selectOptions(picker, LOCAL_MODEL.name);
    expect(assignmentWrites(server.fetchImpl)).toHaveLength(0);
    await user.click(mode.getByRole("button", { name: "Save Coordinator mode" }));
    expect(await mode.findByText("Current mode: Small Coordinator model")).toBeTruthy();
    expect((screen.getByLabelText("Model for orchestrator") as HTMLSelectElement).value).toBe(
      "Think",
    );
    expect((screen.getByLabelText("Model for worker") as HTMLSelectElement).value).toBe("Plain");
    await user.click(mode.getByRole("radio", { name: "Pure harness" }));
    await user.selectOptions(picker, "Plain");
    await user.click(mode.getByRole("button", { name: "Save Coordinator mode" }));
    expect(await mode.findByText("Current mode: Pure harness")).toBeTruthy();
    expect(
      assignmentWrites(server.fetchImpl).map(([, init]) => JSON.parse(String(init?.body))),
    ).toEqual([
      { change: { scope: "one", target: "coordinator", model: LOCAL_MODEL.name } },
      { change: { scope: "one", target: "coordinator", model: "Plain" } },
    ]);
  });

  it("disables the small-model mode when local models are absent or unavailable", async () => {
    const server = fakeServer();
    render(<App fetchImpl={server.fetchImpl} />);
    await openModels();
    const mode = within(screen.getByRole("region", { name: "Harness mode" }));
    expect(
      mode.getByRole<HTMLInputElement>("radio", { name: "Small Coordinator model" }).disabled,
    ).toBe(true);
    expect(mode.getByText("No available local serving model is configured.")).toBeTruthy();
    expect(assignmentWrites(server.fetchImpl)).toHaveLength(0);
  });

  it("shows adapter addresses and credential variable names without editable fields", async () => {
    const server = fakeServer();
    render(<App fetchImpl={server.fetchImpl} />);
    await openModels();
    const adapters = within(screen.getByRole("region", { name: "Provider adapters" }));
    expect(adapters.getByText("Pay-as-you-go API")).toBeTruthy();
    expect(adapters.getByText("http://127.0.0.1:9931")).toBeTruthy();
    expect(adapters.getByText("COW_MODELS")).toBeTruthy();
    expect(adapters.getByText("LOCAL_MODEL_ENV")).toBeTruthy();
    expect(adapters.getByText("REMOTE_MODEL_ENV")).toBeTruthy();
    expect(adapters.queryAllByRole("textbox")).toHaveLength(0);
    expect(adapters.queryAllByRole("button")).toHaveLength(0);
    expect(adapters.queryAllByRole("link")).toHaveLength(0);
    expect(assignmentWrites(server.fetchImpl)).toHaveLength(0);
  });

  it("shows enabled and disabled plan guidance in the provider adapter table", async () => {
    const termsURL = "https://docs.z.ai/legal-agreement/subscription-terms";
    const base = {
      protocol: "openai-compatible",
      kind: "subscription_plan",
      localOrigins: [],
      credentialEnvNames: ["ZAI_CODING_PLAN_API_KEY"],
    } as const;
    const { fetchImpl } = fakeServer(
      CATALOG,
      [true, false].map((enabled) => ({
        ...base,
        localOrigins: [],
        credentialEnvNames: [...base.credentialEnvNames],
        id: enabled ? "zai-coding-plan" : "zai-coding-plan-anthropic",
        plan: { id: "zai-coding-plan", termsURL, enabled },
      })),
    );
    render(<App fetchImpl={fetchImpl} />);
    await openModels();
    const adapters = within(screen.getByRole("region", { name: "Provider adapters" }));
    expect(adapters.getByText("Preset enabled")).toBeTruthy();
    expect(adapters.getByText("Preset disabled")).toBeTruthy();
    expect(
      adapters.getAllByRole("link", { name: /구독 플랜/ }).map((link) => link.getAttribute("href")),
    ).toEqual([termsURL, termsURL]);
    const enabled = within(adapters.getByRole("row", { name: /^zai-coding-plan / }));
    const disabled = within(adapters.getByRole("row", { name: /^zai-coding-plan-anthropic / }));
    expect(enabled.queryByText("COW_PLAN_PRESETS_ENABLED")).toBeNull();
    expect(enabled.queryByText(/해당 플랜 전용 키 환경변수를/)).toBeNull();
    expect(disabled.getByText("COW_PLAN_PRESETS_ENABLED")).toBeTruthy();
    expect(adapters.queryAllByRole("textbox")).toHaveLength(0);
    expect(assignmentWrites(fetchImpl)).toHaveLength(0);
  });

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

  it("shows unassigned models with missing credentials as unavailable and keeps them out of choices", async () => {
    const { fetchImpl } = fakeServer();
    render(<App fetchImpl={fetchImpl} />);
    await openModels();
    const unavailable = within(screen.getByRole("region", { name: "Unavailable models" }));
    expect(unavailable.getByText("Waiting for key: Provider key missing")).toBeTruthy();
    expect(
      within(screen.getByLabelText("Model for worker")).queryByRole("option", {
        name: "Waiting for key",
      }),
    ).toBeNull();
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

  it("previews only changed rows in all and group scopes before confirming them", async () => {
    const { fetchImpl } = fakeServer();
    render(<App fetchImpl={fetchImpl} />);
    const user = await openModels();
    await user.selectOptions(screen.getByLabelText("Bulk model"), "Think");
    await user.selectOptions(screen.getByLabelText("Bulk effort"), "max");
    await user.click(screen.getByRole("button", { name: "Preview bulk change" }));
    const preview = within(screen.getByRole("region", { name: "Bulk change preview" }));
    expect(preview.getAllByRole("listitem")).toHaveLength(3);
    expect(preview.queryByText(/coordinator: Think/)).toBeNull();
    expect(
      preview.getByText("orchestrator: Think (effort: low) → Think (effort: max)"),
    ).toBeTruthy();
    expect(assignmentWrites(fetchImpl)).toHaveLength(0);
    await user.click(preview.getByRole("button", { name: "Confirm bulk change" }));
    expect(fetchImpl).toHaveBeenCalledWith(
      `${API}/model-assignments`,
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({
          change: { scope: "all", model: "Think", effort: "max" },
          confirm: [
            { target: "orchestrator", from: { model: "Think", effort: "low" } },
            { target: "worker", from: { model: "Plain", effort: null } },
            { target: "search", from: { model: "Deprecated", effort: null } },
          ],
        }),
      }),
    );
    await waitFor(() => {
      expect(screen.getByLabelText<HTMLSelectElement>("Model for worker").value).toBe("Think");
      expect(screen.getByLabelText<HTMLSelectElement>("Effort for worker").value).toBe("max");
      expect(screen.getByLabelText<HTMLSelectElement>("Effort for coordinator").value).toBe("");
    });
    await user.selectOptions(screen.getByLabelText("Group", { exact: true }), "workers");
    await user.selectOptions(screen.getByLabelText("Bulk effort"), "medium");
    await user.click(screen.getByRole("button", { name: "Preview bulk change" }));
    expect(assignmentWrites(fetchImpl)).toHaveLength(1);
    await user.click(screen.getByRole("button", { name: "Confirm bulk change" }));
    expect(fetchImpl).toHaveBeenCalledWith(
      `${API}/model-assignments`,
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({
          change: { scope: "group", groupId: "workers", model: "Think", effort: "medium" },
          confirm: [
            { target: "worker", from: { model: "Think", effort: "max" } },
            { target: "search", from: { model: "Think", effort: "max" } },
          ],
        }),
      }),
    );
    await waitFor(() => {
      expect(screen.getByLabelText<HTMLSelectElement>("Effort for worker").value).toBe("medium");
      expect(screen.getByLabelText<HTMLSelectElement>("Effort for orchestrator").value).toBe("max");
    });
  });

  it("disables a no-op bulk change and discards preview when the input is edited", async () => {
    const server = fakeServer();
    server.workerTargets(["worker"]);
    render(<App fetchImpl={server.fetchImpl} />);
    const user = await openModels();
    await user.selectOptions(screen.getByLabelText("Group", { exact: true }), "workers");
    await user.selectOptions(screen.getByLabelText("Bulk model"), "Think");
    await user.click(screen.getByRole("button", { name: "Preview bulk change" }));
    expect(screen.getByRole("button", { name: "Confirm bulk change" })).toBeTruthy();
    await user.selectOptions(screen.getByLabelText("Bulk model"), "Plain");
    expect(screen.queryByRole("button", { name: "Confirm bulk change" })).toBeNull();
    expect(screen.getByText("No affected assignments.")).toBeTruthy();
    expect(
      screen.getByRole<HTMLButtonElement>("button", { name: "Preview bulk change" }).disabled,
    ).toBe(true);
    expect(assignmentWrites(server.fetchImpl)).toHaveLength(0);
  });

  it("requires a fresh preview after a conflicting bulk group edit and reloads both lists", async () => {
    const server = fakeServer();
    render(<App fetchImpl={server.fetchImpl} />);
    const user = await openModels();
    await user.selectOptions(screen.getByLabelText("Group", { exact: true }), "workers");
    await user.selectOptions(screen.getByLabelText("Bulk model"), "Think");
    await user.click(screen.getByRole("button", { name: "Preview bulk change" }));
    expect(
      within(screen.getByRole("region", { name: "Bulk change preview" })).getAllByRole("listitem"),
    ).toHaveLength(2);
    server.workerTargets(["search"]);
    await user.click(screen.getByRole("button", { name: "Confirm bulk change" }));
    expect((await screen.findByRole("alert")).textContent).toContain("preview again");
    expect(screen.queryByRole("button", { name: "Confirm bulk change" })).toBeNull();
    expect(reads(server.fetchImpl, "/model-groups")).toHaveLength(2);
    expect(reads(server.fetchImpl, "/model-assignments")).toHaveLength(2);
    await user.click(screen.getByRole("button", { name: "Preview bulk change" }));
    const preview = within(screen.getByRole("region", { name: "Bulk change preview" }));
    expect(preview.getAllByRole("listitem")).toHaveLength(1);
    expect(preview.getByText("search: Deprecated → Think")).toBeTruthy();
    await user.click(preview.getByRole("button", { name: "Confirm bulk change" }));
    expect(assignmentWrites(server.fetchImpl)).toHaveLength(2);
    expect(JSON.parse(String(assignmentWrites(server.fetchImpl)[1]?.[1]?.body)).confirm).toEqual([
      { target: "search", from: { model: "Deprecated", effort: null } },
    ]);
  });

  it.each([false, true])(
    "handles a failed conflict group refresh when groups are already loaded: %s",
    async (alreadyLoaded) => {
      const server = fakeServer();
      const original = server.fetchImpl.getMockImplementation();
      if (!original) throw new Error("Missing fixture lookup");
      let finishInitial = (_response: Response) => {};
      const initial = new Promise<Response>((resolve) => {
        finishInitial = resolve;
      });
      let groupReads = 0;
      server.fetchImpl.mockImplementation(async (input, init) => {
        if (input === `${API}/model-groups` && init?.method === "GET") {
          groupReads++;
          if (groupReads === 1 && !alreadyLoaded) return initial;
          if (groupReads === 2) return new Response(null, { status: 503 });
        }
        return original(input, init);
      });
      render(<App fetchImpl={server.fetchImpl} />);
      const user = await openModels();
      if (alreadyLoaded) {
        expect(await screen.findByText("All Workers: worker, search (built-in)")).toBeTruthy();
      } else {
        expect(screen.getByText("Loading groups…")).toBeTruthy();
      }

      await user.selectOptions(screen.getByLabelText("Bulk model"), "Think");
      await user.click(screen.getByRole("button", { name: "Preview bulk change" }));
      server.conflict();
      await user.click(screen.getByRole("button", { name: "Confirm bulk change" }));
      expect(await screen.findByText(/Refresh the lists before continuing/)).toBeTruthy();
      expect(reads(server.fetchImpl, "/model-assignments")).toHaveLength(2);
      expect(reads(server.fetchImpl, "/model-groups")).toHaveLength(2);
      const groups = within(screen.getByRole("region", { name: "Groups" }));
      expect(groups.queryByText("Loading groups…")).toBeNull();
      if (alreadyLoaded) {
        expect(groups.getByText("All Workers: worker, search (built-in)")).toBeTruthy();
        expect(groups.queryByRole("alert")).toBeNull();
        expect(groups.queryByRole("button", { name: "Retry groups" })).toBeNull();
      } else {
        const expectSectionError = () =>
          expect(groups.getByRole("alert").textContent).toContain(
            "Groups could not be loaded. Request failed (503).",
          );
        expectSectionError();
        await act(async () => finishInitial(Response.json({ groups: [] })));
        expectSectionError();
        const requestsBeforeRetry = server.fetchImpl.mock.calls.length;
        await user.click(groups.getByRole("button", { name: "Retry groups" }));
        expect(await screen.findByText("All Workers: worker, search (built-in)")).toBeTruthy();
        expect(screen.queryByRole("button", { name: "Retry groups" })).toBeNull();
        expect(server.fetchImpl.mock.calls.slice(requestsBeforeRetry)).toEqual([
          [`${API}/model-groups`, expect.objectContaining({ method: "GET" })],
        ]);
      }
    },
  );

  it("does not report a superseded assignment reload as a successful conflict refresh", async () => {
    const server = fakeServer();
    render(<App fetchImpl={server.fetchImpl} />);
    const user = await openModels();
    await user.selectOptions(screen.getByLabelText("Group", { exact: true }), "workers");
    await user.selectOptions(screen.getByLabelText("Bulk model"), "Think");
    await user.click(screen.getByRole("button", { name: "Preview bulk change" }));
    server.workerTargets(["search"]);
    let release: (response: Response) => void = () => {};
    server.delayAssignmentRead(
      new Promise((resolve) => {
        release = resolve;
      }),
    );
    await user.click(screen.getByRole("button", { name: "Confirm bulk change" }));
    await waitFor(() => expect(reads(server.fetchImpl, "/model-assignments")).toHaveLength(2));
    await act(async () => server.assignment(1, "newer assignment read"));
    expect(await screen.findByText("newer assignment read")).toBeTruthy();
    await act(async () => release(Response.json({ assignments: INITIAL })));
    expect(screen.getByText("newer assignment read")).toBeTruthy();
    expect((await screen.findByRole("alert")).textContent).toContain("Refresh the lists");
    expect(
      screen.getByRole<HTMLButtonElement>("button", { name: "Preview bulk change" }).disabled,
    ).toBe(true);
    await user.click(screen.getByRole("button", { name: "Refresh assignment and group lists" }));
    await waitFor(() =>
      expect(
        screen.getByRole<HTMLButtonElement>("button", { name: "Preview bulk change" }).disabled,
      ).toBe(false),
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
          confirm: [
            { target: "coordinator", from: { model: "Think", effort: null } },
            { target: "orchestrator", from: { model: "Think", effort: "low" } },
          ],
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
    expect(accounts.getByText(/No supported official balance API/)).toBeTruthy();
    expect(accounts.queryByText("17")).toBeNull();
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

  it("shows StepFun as opt-in and refreshes only on click with no assumed currency", async () => {
    const { fetchImpl } = fakeServer();
    render(<App fetchImpl={fetchImpl} />);
    const user = await openModels();
    const accounts = within(screen.getByRole("region", { name: "Provider accounts" }));
    expect(accounts.queryByRole("button", { name: "Refresh balance" })).toBeNull();
    const source = accounts.getByLabelText<HTMLSelectElement>("Balance source for stepfun");
    expect(source.value).toBe("counted");
    await user.selectOptions(source, "provider_api");
    const refresh = await accounts.findByRole("button", { name: "Refresh balance" });
    expect(fetchImpl).not.toHaveBeenCalledWith(
      `${API}/provider-accounts/stepfun/refresh`,
      expect.anything(),
    );
    await user.click(refresh);
    expect(await accounts.findByText("0 (currency unconfirmed)")).toBeTruthy();
    expect(accounts.getByText(TS).getAttribute("datetime")).toBe(TS);
    expect(fetchImpl).toHaveBeenCalledWith(
      `${API}/provider-accounts/stepfun/refresh`,
      expect.objectContaining({
        method: "POST",
        body: undefined,
      }),
    );
  });

  it("reconciles a group created before its response was lost, without sending a repeat POST", async () => {
    const server = fakeServer();
    render(<App fetchImpl={server.fetchImpl} />);
    const user = await openModels();
    const name = screen.getByLabelText<HTMLInputElement>("Group name");
    await user.type(name, "Recovered group");
    await user.click(screen.getByRole("checkbox", { name: "worker" }));
    server.loseCreate();
    await user.click(screen.getByRole("button", { name: "Create group" }));
    expect(await screen.findByRole("button", { name: "Edit Recovered group" })).toBeTruthy();
    expect(name.value).toBe("");
    expect(reads(server.fetchImpl, "/model-groups")).toHaveLength(2);
    const posts = server.fetchImpl.mock.calls.filter(
      ([url, init]) => url === `${API}/model-groups` && init?.method === "POST",
    );
    expect(posts).toHaveLength(1);
    expect(new Headers(posts[0]?.[1]?.headers).get("Idempotency-Key")).toMatch(/^[a-f0-9]{32}$/);
  });

  it("rechecks unconfirmed group creation before retrying after the first read failed", async () => {
    const server = fakeServer();
    render(<App fetchImpl={server.fetchImpl} />);
    const user = await openModels();
    const name = screen.getByLabelText<HTMLInputElement>("Group name");
    await user.type(name, "Unconfirmed group");
    await user.click(screen.getByRole("checkbox", { name: "worker" }));
    server.loseCreate(1);
    await user.click(screen.getByRole("button", { name: "Create group" }));
    expect((await screen.findByRole("alert")).textContent).toContain("could not be verified");
    expect(name.value).toBe("Unconfirmed group");
    await user.click(screen.getByRole("button", { name: "Create group" }));
    expect(await screen.findByRole("button", { name: "Edit Unconfirmed group" })).toBeTruthy();
    expect(name.value).toBe("");
    expect(reads(server.fetchImpl, "/model-groups")).toHaveLength(3);
    const posts = server.fetchImpl.mock.calls.filter(
      ([url, init]) => url === `${API}/model-groups` && init?.method === "POST",
    );
    expect(posts).toHaveLength(1);
  });

  it("keeps a lost-create draft when the server's same-name group has different targets", async () => {
    const server = fakeServer();
    render(<App fetchImpl={server.fetchImpl} />);
    const user = await openModels();
    const name = screen.getByLabelText<HTMLInputElement>("Group name");
    await user.type(name, "Target conflict");
    const worker = screen.getByRole<HTMLInputElement>("checkbox", { name: "worker" });
    await user.click(worker);
    server.loseCreate(0, ["search"]);
    await user.click(screen.getByRole("button", { name: "Create group" }));
    expect((await screen.findByRole("alert")).textContent).toContain("different targets");
    expect(screen.getByRole("button", { name: "Edit Target conflict" })).toBeTruthy();
    expect(name.value).toBe("Target conflict");
    expect(worker.checked).toBe(true);
    await user.click(screen.getByRole("button", { name: "Create group" }));
    expect((await screen.findByRole("alert")).textContent).toContain("different targets");
    expect(name.value).toBe("Target conflict");
    // Editing to match the discovered row cannot make that row the result
    // of the original submission, which requested a different target.
    await user.click(worker);
    await user.click(screen.getByRole("checkbox", { name: "search" }));
    await user.click(screen.getByRole("button", { name: "Create group" }));
    expect((await screen.findByRole("alert")).textContent).toContain("different targets");
    expect(name.value).toBe("Target conflict");
    expect(
      server.fetchImpl.mock.calls.filter(
        ([url, init]) => url === `${API}/model-groups` && init?.method === "POST",
      ),
    ).toHaveLength(1);
  });

  it("does not clear an edited draft on recovery until the current targets match the original create", async () => {
    const server = fakeServer();
    render(<App fetchImpl={server.fetchImpl} />);
    const user = await openModels();
    const name = screen.getByLabelText<HTMLInputElement>("Group name");
    const worker = screen.getByRole<HTMLInputElement>("checkbox", { name: "worker" });
    const search = screen.getByRole<HTMLInputElement>("checkbox", { name: "search" });
    await user.type(name, "Edited target list");
    await user.click(worker);
    server.loseCreate(1);
    await user.click(screen.getByRole("button", { name: "Create group" }));
    expect((await screen.findByRole("alert")).textContent).toContain("could not be verified");
    await user.click(worker);
    await user.click(search);
    await user.click(screen.getByRole("button", { name: "Create group" }));
    expect((await screen.findByRole("alert")).textContent).toContain("different targets");
    expect(name.value).toBe("Edited target list");
    expect(search.checked).toBe(true);
    await user.click(search);
    await user.click(worker);
    await user.click(screen.getByRole("button", { name: "Create group" }));
    await waitFor(() => expect(name.value).toBe(""));
    expect(
      server.fetchImpl.mock.calls.filter(
        ([url, init]) => url === `${API}/model-groups` && init?.method === "POST",
      ),
    ).toHaveLength(1);
  });

  it("keeps exact totals for nearby replays and accepts lower-looking IDs after resuming", async () => {
    const { fetchImpl, closeStream, turn } = fakeServer();
    render(<App fetchImpl={fetchImpl} />);
    await openModels();
    const usage = within(screen.getByRole("region", { name: "Usage" }));
    await act(async () => {
      turn(8, { modelName: "Think", step: 1, inputTokens: 2 });
      turn(9, { modelName: "Think", step: 1, inputTokens: 3 });
      turn(8, { modelName: "Think", step: 1, inputTokens: 2 });
      turn(9, { modelName: "Think", step: 1, inputTokens: 3 });
    });
    vi.useFakeTimers();
    await act(async () => closeStream());
    await act(async () => vi.advanceTimersByTimeAsync(1000));
    const streams = fetchImpl.mock.calls.filter(([url]) => url === `${API}/events`);
    expect(streams).toHaveLength(2);
    expect(new Headers(streams[1]?.[1]?.headers).get("Last-Event-ID")).toBe(eventId(9));
    await act(async () => {
      turn(9, { modelName: "Think", step: 1, inputTokens: 3 });
      turn(1, { modelName: "Think", step: 1, inputTokens: 5 });
    });
    const cells = within(usage.getByRole("row", { name: /^Think/ })).getAllByRole("cell");
    expect(cells.slice(0, 2).map((cell) => cell.textContent)).toEqual(["3", "10"]);
  });

  it.each([false, true])(
    "rebuilds model usage after a lost cursor and notes a terminal interruption: %s",
    async (terminal) => {
      const { fetchImpl, closeStream } = fakeServer();
      render(<App fetchImpl={fetchImpl} />);
      await openModels();
      const usage = within(screen.getByRole("region", { name: "Usage" }));
      const input = {
        modelName: "Think",
        step: 1,
        inputTokens: 2,
        outputTokens: 1,
        costUsd: 0.125,
      };
      const turn = (n: number, payload: Record<string, unknown>) => ({
        ...chatEvent(1, "unused"),
        id: `evt_01JF3Q2A4B5C6D7E8F9G0H${String(n).padStart(4, "0")}`,
        type: "model.turn",
        payload,
      });
      const old = Array.from({ length: 260 }, (_, i) =>
        turn(i + 1, i === 0 ? { modelName: "Think", error: "Fixture failure" } : input),
      );
      const fresh = turn(261, input);
      const makeStream = (lines: readonly ReturnType<typeof turn>[]) =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new TextEncoder().encode(lines.map(streamEntry).join("")));
              controller.close();
            },
          }),
        );
      const baseFetch = fetchImpl.getMockImplementation();
      if (!baseFetch) throw new Error("Expected fixture server.");
      let reconnect = 0;
      fetchImpl.mockImplementation((url, init) => {
        if (url !== `${API}/events`) return baseFetch(url, init);
        switch (reconnect++) {
          case 0:
            return Promise.resolve(makeStream(old));
          case 1:
            return Promise.resolve(
              Response.json({ error: { code: "invalid_input" } }, { status: 400 }),
            );
          case 2:
            return Promise.resolve(makeStream(old.slice(0, -1)));
          default:
            return Promise.resolve(
              terminal
                ? Response.json({ error: { code: "invalid_input" } }, { status: 400 })
                : makeStream([...old.slice(-1), fresh]),
            );
        }
      });
      const cells = () =>
        within(usage.getByRole("row", { name: /^Think/ }))
          .getAllByRole("cell")
          .map((cell) => cell.textContent);
      vi.useFakeTimers();
      await act(async () => closeStream());
      await act(async () => vi.advanceTimersByTimeAsync(1_000));
      expect(cells()).toEqual(["260", "518", "259", "$32.375", "1"]);
      await act(async () => vi.advanceTimersByTimeAsync(1_000));
      expect(cells()).toEqual(["259", "516", "258", "$32.25", "1"]);
      expect(usage.queryByText(/Partial usage totals/)).toBeNull();
      await act(async () => vi.advanceTimersByTimeAsync(1_000));
      if (terminal) {
        expect(screen.getByText(/Event stream: closed/)).toBeTruthy();
        expect(usage.getByText("Partial usage totals. Reload the page to recount.")).toBeTruthy();
        expect(cells()).toEqual(["259", "516", "258", "$32.25", "1"]);
      } else {
        expect(usage.queryByText(/Partial usage totals/)).toBeNull();
        expect(cells()).toEqual(["261", "520", "260", "$32.5", "1"]);
      }
      const requests = fetchImpl.mock.calls.filter(([url]) => url === `${API}/events`);
      expect(new Headers(requests.at(-1)?.[1]?.headers).get("Last-Event-ID")).toBe(old.at(-2)?.id);
    },
  );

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
