import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { App } from "../src/App";
import type { AssignmentRow, CatalogModel } from "../src/api/models";
import { type RepositoryProtection, SETUP_STEPS, type SetupStatus } from "../src/api/setup";
import { COMPLETE_SETUP, PROJECT } from "./fixtures";

const PROJECT_API = `/api/projects/${PROJECT}`;
const PROTECTION_API = `${PROJECT_API}/setup/repository-protection`;
const STATUS_API = `/api/setup/status?projectId=${PROJECT}`;
const MODELS: CatalogModel[] = [
  { name: "Example", effort: false, provider: "demo", modelId: "one" },
  { name: "Second", effort: true, provider: "demo", modelId: "two" },
];

beforeEach(() => {
  window.history.replaceState(null, "", "/");
  sessionStorage.clear();
  sessionStorage.setItem(
    "cow.connection",
    JSON.stringify({ baseUrl: "", token: "example-token", projectId: PROJECT }),
  );
});
afterEach(cleanup);

function fake(setup: SetupStatus, protection?: () => Promise<RepositoryProtection>) {
  let data = structuredClone(setup);
  const targets: AssignmentRow["target"][] = ["coordinator", "orchestrator"];
  if (setup.exploreRoleConfigured) targets.push("explore");
  if (setup.workerRoleConfigured) targets.push("worker");
  let assignments: AssignmentRow[] = targets.map((target) => ({
    target,
    model:
      (target === "coordinator" && !setup.steps.assignments) ||
      (target === "worker" && !setup.workerAssignmentReady) ||
      (target === "explore" && !setup.exploreAssignmentReady)
        ? "Missing"
        : "Example",
    effort: null,
    effortSupported: false,
    registered:
      (target !== "coordinator" || setup.steps.assignments) &&
      (target !== "worker" || setup.workerAssignmentReady) &&
      (target !== "explore" || setup.exploreAssignmentReady === true),
    changedBy: null,
    changedAt: null,
  }));

  function update(patch: Partial<SetupStatus["steps"]>, updates: Partial<SetupStatus> = {}) {
    const steps = { ...data.steps, ...patch };
    data = { ...data, ...updates, steps, nextStep: SETUP_STEPS.find((key) => !steps[key]) ?? null };
  }

  const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
    const path = String(input);
    if (path === STATUS_API) return Response.json(data);
    if (path === PROTECTION_API && protection && data.repository)
      return Response.json({
        repo: data.repository.repo,
        protection: await protection(),
        checkedAt: "2026-12-05T08:09:10.000Z",
      });
    if (path === `${PROJECT_API}/setup/owner`) {
      const owner = JSON.parse(String(init?.body)) as SetupStatus["owner"];
      update({ owner: true }, { owner });
      return Response.json(owner);
    }
    if (path === `${PROJECT_API}/setup/repository`) {
      const repository = JSON.parse(String(init?.body)) as SetupStatus["repository"];
      if (repository?.baseBranch === "host-offline") {
        return Response.json(
          {
            error: {
              message:
                "The repository host is not connected yet, so the base branch could not be verified.",
            },
          },
          { status: 502 },
        );
      }
      if (repository?.baseBranch === "missing") {
        return Response.json({ error: { message: "Branch not found." } }, { status: 404 });
      }
      update({ repository: true }, { repository });
      return Response.json(repository);
    }
    if (path === `${PROJECT_API}/models`) return Response.json({ models: MODELS });
    if (path === `${PROJECT_API}/model-assignments`) {
      if (init?.method === "POST") {
        const { change } = JSON.parse(String(init.body));
        assignments = assignments.map((row) =>
          row.target === change.target ? { ...row, registered: true, model: change.model } : row,
        );
        update(
          {
            assignments: assignments
              .filter(({ target }) => target === "coordinator" || target === "orchestrator")
              .every(({ registered }) => registered),
          },
          {
            workerAssignmentReady: assignments.some(
              ({ target, registered }) => target === "worker" && registered,
            ),
            ...(data.exploreRoleConfigured
              ? {
                  exploreAssignmentReady: assignments.some(
                    ({ target, registered }) => target === "explore" && registered,
                  ),
                }
              : {}),
          },
        );
      }
      return Response.json({ assignments });
    }
    if (path === `${PROJECT_API}/threads`) return Response.json({ threads: [] });
    if (path === `${PROJECT_API}/issues`) return Response.json({ issues: [], nextCursor: null });
    if (path === `${PROJECT_API}/teams`) return Response.json({ teams: [], nextCursor: null });
    if (path === `${PROJECT_API}/model-groups`) return Response.json({ groups: [] });
    if (path === `${PROJECT_API}/provider-accounts`) return Response.json({ accounts: [] });
    if (path === `${PROJECT_API}/events`) return new Response(new ReadableStream());
    return new Response(null, { status: 404 });
  });

  return {
    fetchImpl,
    makeProviderPresent: () => update({ providers: true }, { providers: COMPLETE_SETUP.providers }),
  };
}

it("gates the workspace for incomplete setup, starts at the first unfinished step, and can revisit owner", async () => {
  const server = fake({
    ...COMPLETE_SETUP,
    repository: null,
    steps: { ...COMPLETE_SETUP.steps, repository: false },
    nextStep: "repository",
  });
  const user = userEvent.setup();
  render(<App fetchImpl={server.fetchImpl} />);
  expect(await screen.findByRole("heading", { name: "First-run setup" })).toBeTruthy();
  expect(screen.getByRole("heading", { name: "Repository" })).toBeTruthy();
  expect(screen.queryByRole("heading", { name: "Project chat" })).toBeNull();
  expect(server.fetchImpl.mock.calls.map(([path]) => path)).toEqual([STATUS_API]);
  await user.click(screen.getByRole("button", { name: "Previous" }));
  expect(screen.getByLabelText<HTMLInputElement>("Owner display name").value).toBe(
    "Workspace owner",
  );
  await user.click(screen.getByRole("button", { name: "Next" }));
  expect(screen.getByRole("heading", { name: "Repository" })).toBeTruthy();
  await user.type(screen.getByLabelText("Repository (owner/name)"), "org/demo");
  const branch = screen.getByLabelText("Base branch");
  await user.clear(branch);
  await user.type(branch, "missing");
  await user.click(screen.getByRole("button", { name: "Verify and save repository" }));
  expect((await screen.findByRole("alert")).textContent).toBe("Branch not found.");
  expect(screen.queryByRole("heading", { name: "Project chat" })).toBeNull();
  await user.clear(branch);
  await user.type(branch, "main");
  await user.click(screen.getByRole("button", { name: "Verify and save repository" }));
  expect(await screen.findByRole("heading", { name: "Project chat" })).toBeTruthy();
});

it("surfaces an unconnected repository host without advancing to the next step", async () => {
  const server = fake({
    ...COMPLETE_SETUP,
    repository: null,
    steps: { ...COMPLETE_SETUP.steps, repository: false },
    nextStep: "repository",
  });
  const user = userEvent.setup();
  render(<App fetchImpl={server.fetchImpl} />);
  await user.type(await screen.findByLabelText("Repository (owner/name)"), "org/demo");
  const branch = screen.getByLabelText("Base branch");
  await user.clear(branch);
  await user.type(branch, "host-offline");
  await user.click(screen.getByRole("button", { name: "Verify and save repository" }));
  expect((await screen.findByRole("alert")).textContent).toContain("not connected yet");
  expect(screen.getByRole("heading", { name: "Repository" })).toBeTruthy();
});

it("shows only credential status, rechecks it, and reuses the Role assignment editor", async () => {
  const server = fake({
    ...COMPLETE_SETUP,
    providers: [{ envName: "DEMO_KEY", present: false }],
    steps: { ...COMPLETE_SETUP.steps, providers: false, assignments: false },
    nextStep: "providers",
  });
  const user = userEvent.setup();
  render(<App fetchImpl={server.fetchImpl} />);
  expect(await screen.findByRole("heading", { name: "Model providers" })).toBeTruthy();
  expect(screen.getByText("DEMO_KEY")).toBeTruthy();
  expect(screen.getByText(/: Key missing/)).toBeTruthy();
  expect(screen.getByText(".env")).toBeTruthy();
  expect(screen.queryByRole("textbox")).toBeNull();
  await user.click(screen.getByRole("button", { name: "Check again" }));
  expect(screen.getByRole("heading", { name: "Model providers" })).toBeTruthy();
  server.makeProviderPresent();
  await user.click(screen.getByRole("button", { name: "Check again" }));
  expect(await screen.findByRole("heading", { name: "Role assignments" })).toBeTruthy();
  await user.selectOptions(await screen.findByLabelText("Model for coordinator"), "Second");
  await user.click(screen.getByRole("button", { name: "Save coordinator" }));
  expect(server.fetchImpl).toHaveBeenCalledWith(
    `${PROJECT_API}/model-assignments`,
    expect.objectContaining({
      method: "POST",
      body: '{"change":{"scope":"one","target":"coordinator","model":"Second"}}',
    }),
  );
  expect(await screen.findByRole("heading", { name: "Project chat" })).toBeTruthy();
});

it("allows Board without a Worker role and links the advisory to Models settings", async () => {
  const server = fake({
    ...COMPLETE_SETUP,
    workerRoleConfigured: false,
    workerAssignmentReady: false,
  });
  const user = userEvent.setup();
  render(<App fetchImpl={server.fetchImpl} />);
  expect(await screen.findByRole("heading", { name: "Project chat" })).toBeTruthy();
  expect(screen.queryByRole("heading", { name: "First-run setup" })).toBeNull();
  expect(screen.getByText(/사용 가능한 Worker 모델이 배정되지 않았습니다/)).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "Board" }));
  expect(await screen.findByText("No issues match the selected filters.")).toBeTruthy();
  await user.click(screen.getByRole("link", { name: "Models 설정으로 이동" }));
  expect(await screen.findByRole("heading", { name: "Assignments" })).toBeTruthy();
  expect(screen.queryByLabelText("Model for worker")).toBeNull();
  expect(server.fetchImpl.mock.calls.some(([, request]) => request?.method === "POST")).toBe(false);
});

it.each([undefined, "ready"] as const)(
  "keeps the missing Worker advisory separate from runner readiness (%s)",
  async (workerWrites) => {
    const server = fake({
      ...COMPLETE_SETUP,
      workerRoleConfigured: false,
      workerAssignmentReady: false,
      steps: { ...COMPLETE_SETUP.steps, assignments: false },
      nextStep: "assignments",
      ...(workerWrites === undefined
        ? {}
        : { workerWrites: { state: workerWrites, detail: "Runner fixture is ready." } }),
    });
    render(<App fetchImpl={server.fetchImpl} />);
    expect(await screen.findByText(/The default Worker role is not configured/)).toBeTruthy();
    expect(screen.getByText("Engine.addWorker")).toBeTruthy();
    if (workerWrites) expect(screen.getByText("Runner fixture is ready.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Board" })).toBeNull();
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Next" }).disabled).toBe(true);
  },
);

it("opens the existing workspace without the wizard when setup is complete", async () => {
  const server = fake(COMPLETE_SETUP);
  render(<App fetchImpl={server.fetchImpl} />);
  expect(await screen.findByRole("heading", { name: "Project chat" })).toBeTruthy();
  expect(screen.queryByRole("heading", { name: "First-run setup" })).toBeNull();
});

const deferredRepositoryNotice = "저장소 호스트가 아직 연결되지 않아 저장소 확인을 건너뜀";

it("keeps the repository deferral visible in the workspace without a save request", async () => {
  const server = fake({
    ...COMPLETE_SETUP,
    repository: null,
    repositoryDeferred: true,
    providers: [],
  });
  render(<App fetchImpl={server.fetchImpl} />);
  expect(await screen.findByRole("heading", { name: "Project chat" })).toBeTruthy();
  expect(screen.getByText(deferredRepositoryNotice)).toBeTruthy();
  expect(screen.queryByRole("heading", { name: "First-run setup" })).toBeNull();
  expect(server.fetchImpl.mock.calls.some(([, request]) => request?.method === "PUT")).toBe(false);
});

it("keeps a deferred repository read-only even when revisiting it during setup", async () => {
  const server = fake({
    ...COMPLETE_SETUP,
    repository: null,
    repositoryDeferred: true,
    providers: [],
    steps: { ...COMPLETE_SETUP.steps, assignments: false },
    nextStep: "assignments",
  });
  const user = userEvent.setup();
  render(<App fetchImpl={server.fetchImpl} />);
  expect(await screen.findByRole("heading", { name: "Role assignments" })).toBeTruthy();
  expect(screen.getByText(deferredRepositoryNotice)).toBeTruthy();
  expect(screen.getByText("Repository: Deferred")).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "Previous" }));
  expect(screen.getByText("A model is available without a provider key.")).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "Previous" }));
  expect(screen.getByRole("heading", { name: "Repository" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Verify and save repository" })).toBeNull();
  expect(screen.queryByLabelText("Repository (owner/name)")).toBeNull();
  await user.click(screen.getByRole("button", { name: "Next" }));
  expect(await screen.findByRole("heading", { name: "Role assignments" })).toBeTruthy();
  expect(server.fetchImpl.mock.calls.some(([, request]) => request?.method === "PUT")).toBe(false);
});

it("fails closed on a setup-status error and does not start workspace traffic", async () => {
  const fetchImpl = vi.fn<typeof fetch>(async () => new Response(null, { status: 503 }));
  render(<App fetchImpl={fetchImpl} />);
  expect((await screen.findByRole("alert")).textContent).toContain("503");
  expect(fetchImpl.mock.calls.map(([path]) => path)).toEqual([STATUS_API]);
  expect(screen.getByRole("button", { name: "Retry setup status" })).toBeTruthy();
  expect(screen.queryByRole("heading", { name: "Project chat" })).toBeNull();
});

it.each(["model-not-ready", "status-error"])(
  "opens the board and existing threads on request in %s without enabling unready chat",
  async (reason) => {
    let ready = false;
    const thread = {
      id: "thr_01JF3Q2A4B5C6D7E8F9G0H1J2K",
      title: "Existing thread",
      goal: "Historical conversation remains visible.",
      status: "blocked",
      checklist: null,
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-01-01T00:00:00Z",
    };
    const server = fake(COMPLETE_SETUP);
    const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
      const path = String(input);
      if (path === STATUS_API && !ready) {
        if (reason === "status-error") return new Response(null, { status: 503 });
        return Response.json({
          ...COMPLETE_SETUP,
          steps: { ...COMPLETE_SETUP.steps, assignments: false },
          nextStep: "assignments",
          chatReady: { coordinator: false, orchestrator: false },
        });
      }
      if (path === `${PROJECT_API}/threads`) return Response.json({ threads: [thread] });
      if (path === `/api/threads/${thread.id}`)
        return Response.json({ thread, decisions: [], messages: [] });
      return server.fetchImpl(input, init);
    });
    const user = userEvent.setup();
    render(<App fetchImpl={fetchImpl} />);
    expect(await screen.findByRole("button", { name: "작업 공간으로 가기" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Board" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "작업 공간으로 가기" }));
    expect(screen.getByLabelText<HTMLTextAreaElement>("Project message").disabled).toBe(true);
    await user.click(screen.getByRole("button", { name: "Board" }));
    expect(await screen.findByText("No issues match the selected filters.")).toBeTruthy();
    await user.click(await screen.findByRole("button", { name: "Existing thread (blocked)" }));
    expect(await screen.findByText(thread.goal)).toBeTruthy();
    expect(screen.getByLabelText<HTMLTextAreaElement>("Thread message").disabled).toBe(true);
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Send" }).disabled).toBe(true);
    expect(fetchImpl.mock.calls.every(([, init]) => init?.method !== "POST")).toBe(true);
    ready = true;
    await user.click(screen.getByRole("button", { name: "모델 상태 다시 확인" }));
    expect(screen.getByLabelText<HTMLTextAreaElement>("Thread message").disabled).toBe(false);
    await user.click(screen.getByRole("button", { name: "Project chat" }));
    expect(screen.getByLabelText<HTMLTextAreaElement>("Project message").disabled).toBe(false);
  },
);

it("unblocks chat when a setup retry succeeds after the workspace has opened", async () => {
  let count = 0;
  let complete!: (result: Response) => void;
  const pending = new Promise<Response>((resolve) => {
    complete = resolve;
  });
  const server = fake(COMPLETE_SETUP);
  const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
    if (String(input) === STATUS_API) {
      count += 1;
      if (count === 1) return new Response(null, { status: 503 });
      return pending;
    }
    return server.fetchImpl(input, init);
  });
  const user = userEvent.setup();
  render(<App fetchImpl={fetchImpl} />);
  await user.click(await screen.findByRole("button", { name: "Retry setup status" }));
  // Keep the incomplete setup visible while its retry is pending.
  await user.click(screen.getByRole("button", { name: "작업 공간으로 가기" }));
  expect(screen.getByLabelText<HTMLTextAreaElement>("Project message").disabled).toBe(true);
  await act(async () => complete(Response.json(COMPLETE_SETUP)));
  expect(screen.getByLabelText<HTMLTextAreaElement>("Project message").disabled).toBe(false);
  expect(count).toBe(2);
});

it("shows plan permission and enablement details on the first-run provider step", async () => {
  const setup = fake({
    ...COMPLETE_SETUP,
    providers: [
      {
        envName: "ZAI_CODING_PLAN_API_KEY",
        present: true,
        plan: {
          id: "zai-coding-plan",
          termsURL: "https://docs.z.ai/legal-agreement/subscription-terms",
          enabled: false,
        },
      },
    ],
    steps: { ...COMPLETE_SETUP.steps, providers: false },
    nextStep: "providers",
  });
  render(<App fetchImpl={setup.fetchImpl} />);
  const terms = await screen.findByRole("link", { name: /구독 플랜/ });
  expect(terms.getAttribute("href")).toBe("https://docs.z.ai/legal-agreement/subscription-terms");
  expect(screen.getByText(/플랜 프리셋이 활성화되지 않음/)).toBeTruthy();
  expect(screen.getByText("COW_PLAN_PRESETS_ENABLED")).toBeTruthy();
});

it("shows the native Explore model row and missing-model note without presenting a Search role", async () => {
  const server = fake({
    ...COMPLETE_SETUP,
    workerRoleConfigured: false,
    workerAssignmentReady: false,
    exploreRoleConfigured: true,
    exploreAssignmentReady: false,
    steps: { ...COMPLETE_SETUP.steps, assignments: false },
    nextStep: "assignments",
  });
  render(<App fetchImpl={server.fetchImpl} />);
  expect(await screen.findByText(/explore 모델 지정 필요/)).toBeTruthy();
  expect(screen.getByLabelText("Model for explore")).toBeTruthy();
  expect(screen.queryByLabelText("Model for search")).toBeNull();
  expect(screen.queryByLabelText("Model for worker")).toBeNull();
  expect(screen.getByText(/search role will be added when web tools are available/)).toBeTruthy();
});

it("saves an Explore model assignment and clears the missing-model advisory", async () => {
  const server = fake({
    ...COMPLETE_SETUP,
    exploreRoleConfigured: true,
    exploreAssignmentReady: false,
    steps: { ...COMPLETE_SETUP.steps, assignments: false },
    nextStep: "assignments",
  });
  const user = userEvent.setup();
  render(<App fetchImpl={server.fetchImpl} />);
  expect(await screen.findByText(/explore 모델 지정 필요/)).toBeTruthy();
  const model = await screen.findByLabelText<HTMLSelectElement>("Model for explore");
  await user.selectOptions(model, "Second");
  await user.click(screen.getByRole("button", { name: "Save explore" }));
  expect(server.fetchImpl).toHaveBeenCalledWith(
    `${PROJECT_API}/model-assignments`,
    expect.objectContaining({
      method: "POST",
      body: '{"change":{"scope":"one","target":"explore","model":"Second"}}',
    }),
  );
  await expect.poll(() => screen.queryByText(/explore 모델 지정 필요/)).toBeNull();
  expect(screen.getByLabelText<HTMLSelectElement>("Model for explore").value).toBe("Second");
});

it.each([
  [
    {
      status: "protected",
      branch: "actual/default",
      pullRequestRequired: true,
      forcePushBlocked: true,
      bypassVisibility: "exceptions_visible",
    },
    /Protection reported\. A pull request rule is visible\. A force-push restriction is visible\. Bypass exceptions are visible\./,
  ],
  [
    {
      status: "unprotected",
      branch: "actual/default",
      pullRequestRequired: false,
      forcePushBlocked: false,
      bypassVisibility: "unknown",
    },
    /No protection reported\. Bypass exceptions are unknown\./,
  ],
  [
    { status: "unknown", reason: "access_unavailable" },
    /Could not verify\. Bypass exceptions are unknown\./,
  ],
  [
    { status: "unknown", reason: "default_branch_changed" },
    /Could not verify\. The default branch changed during the check\. Bypass exceptions are unknown\./,
  ],
] as const)(
  "describes visible rules and bypass evidence without claiming enforcement (%j)",
  async (repositoryProtection, expected) => {
    const mock = fake(
      { ...COMPLETE_SETUP, repositoryProtectionAvailable: true },
      async () => repositoryProtection,
    );
    render(<App fetchImpl={mock.fetchImpl} />);
    const notice = await screen.findByText(expected);
    expect(notice.textContent).toMatch(/Default branch visible rules/);
    if ("branch" in repositoryProtection)
      expect(notice.textContent).toContain(`(${repositoryProtection.branch})`);
    expect(notice.textContent).not.toMatch(/required|are blocked|not protected/i);
    const checked = notice.querySelector("time");
    expect(checked?.getAttribute("datetime")).toBe("2026-12-05T08:09:10.000Z");
    expect(checked?.textContent).toBe("2026-12-05 08:09:10 UTC");
    expect(screen.queryByText("First-run setup")).toBeNull();
  },
);

it("opens the ready workspace while optional protection metadata remains unresolved", async () => {
  const lookup = vi.fn(() => new Promise<RepositoryProtection>(() => {}));
  const mock = fake({ ...COMPLETE_SETUP, repositoryProtectionAvailable: true }, lookup);
  render(<App fetchImpl={mock.fetchImpl} />);
  expect(await screen.findByRole("heading", { name: "Project chat" })).toBeTruthy();
  await waitFor(() => expect(lookup).toHaveBeenCalledOnce());
  expect(screen.queryByText(/Default branch visible rules/)).toBeNull();
  expect(screen.queryByText("First-run setup")).toBeNull();
});
