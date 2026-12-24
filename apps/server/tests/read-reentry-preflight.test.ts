import { expect, it, vi } from "vitest";
import { preflightReadReentry } from "../src/workers/read-reentry-preflight.js";
import { configureRunner, RunnerReadOnlyWorkspace } from "../src/workers/runner-workspace.js";

const sha = "a".repeat(64);
const repo = "owner/repository";
const request = {
  projectId: "prj_fixture",
  sessionId: "ses_fixture",
  generation: 1,
  checkpoint: 2,
};
const prompt = [{ role: "user", content: [{ type: "text", text: "Read fixture" }] }];

function fixture(outcome: "proof" | "wrong" | "missing" | "attached" | "dirty" = "proof") {
  const ready = {
    state: "ready",
    generation: 2,
    limits: { steps: 2, millis: 6500 },
    origin: { ...request, attempt: 1, requestKey: "fixture", fingerprint: "fixture" },
    calls: [],
    checkout: { repository: repo, head: sha },
  } as const;
  const inspect = vi.fn((): unknown => ready);
  let configuredRepo = repo;
  const board = {
    getSession: () => ({
      issueId: "iss_fixture",
      state: "active",
      writes: false,
      branch: null,
      model: "fixture",
      effort: null,
    }),
    getIssue: () => ({ id: "iss_fixture", projectId: request.projectId }),
    getProject: () => ({ settings: { repo: configuredRepo } }),
  };
  const send = vi.fn();
  const engine = {
    inspectReadReentry: inspect,
    board,
    connector: {
      prepareReadReplay: vi.fn(() => ({
        kind: "ready",
        input: { prompt },
        send,
        store: { verifyReentryConversation: () => true },
      })),
    },
  } as unknown as Parameters<typeof preflightReadReentry>[0];
  const fetch = vi.fn<typeof globalThis.fetch>(async (url, options) => {
    const path = new URL(String(url)).pathname;
    if (path === "/v1/health") return Response.json({ ok: true, readOnlyDetachedHead: true });
    expect(path).toBe("/v1/tools/git_status");
    expect(JSON.parse(String(options?.body)).expectedDetachedHead).toBe(sha);
    if (outcome === "attached" || outcome === "dirty")
      return Response.json({ error: "checkout conflict" }, { status: 409 });
    return Response.json({
      result: {},
      ...(outcome === "missing"
        ? {}
        : { detachedHead: outcome === "wrong" ? "b".repeat(64) : sha }),
    });
  });
  const { client, probe } = configureRunner(
    {
      COW_RUNNER_URL: "https://runner.example.invalid",
      COW_RUNNER_READ_TOKEN: "synthetic-runner-read-token",
    },
    fetch,
  );
  if (!client || !probe) throw new Error("Missing runner fixture");
  const readHead = vi.fn(async () => "c".repeat(64));
  const ws = new RunnerReadOnlyWorkspace({ client, probe, readHead });
  const run = () => preflightReadReentry(engine, ws, request, 2, new AbortController().signal);
  return {
    readHead,
    ws,
    board: engine.board,
    send,
    run,
    fetch,
    inspect,
    ready,
    setRepo: (r: string) => {
      configuredRepo = r;
    },
  };
}

it("verifies the saved detached SHA, never looking up the moved branch or opening execution", async () => {
  const f = fixture();
  await expect(f.run()).resolves.toMatchObject({
    state: "ready",
    limits: { steps: 2, millis: 6500 },
    prompt,
  });
  expect(f.inspect).toHaveBeenCalledTimes(2);
  expect(f.fetch).toHaveBeenCalledTimes(2);
  expect(f.readHead).not.toHaveBeenCalled();
  expect(f.send).not.toHaveBeenCalled();
});

it.each(["wrong", "missing", "attached", "dirty"] as const)(
  "holds without accepting a reservation when Runner proof is %s",
  async (proof) => {
    const f = fixture(proof);
    await expect(f.run()).resolves.toEqual({
      state: "held",
      reason: "checkout_unproven",
    });
    expect(f.inspect).toHaveBeenCalledTimes(1);
    expect(f.send).not.toHaveBeenCalled();
  },
);

it("holds changed checkout scope or ownership", async () => {
  const f = fixture();
  f.setRepo("owner/other");
  await expect(f.run()).resolves.toEqual({
    state: "held",
    reason: "checkout_unproven",
  });
  expect(f.fetch).not.toHaveBeenCalled();

  const g = fixture();
  g.inspect
    .mockReturnValueOnce(g.ready)
    .mockReturnValueOnce({ state: "held", reason: "reservation_unverified" });
  await expect(g.run()).resolves.toEqual({
    state: "held",
    reason: "reservation_unverified",
  });
  expect(g.send).not.toHaveBeenCalled();
});

it.each(["proof", "wrong", "missing", "attached", "dirty"] as const)(
  "borrows exact saved SHA only (%s)",
  async (mode) => {
    const f = fixture(mode);
    const owner = { assert: vi.fn(), checkpoint: vi.fn(), finish: vi.fn() };
    const borrow = f.ws.borrowSavedReadCheckout(
      f.board,
      { ...request, ...owner, checkout: f.ready.checkout },
      new AbortController().signal,
    );
    if (mode === "proof") await expect(borrow).resolves.toEqual({ head: sha });
    else await expect(borrow).rejects.toThrow();
    expect(f.readHead).not.toHaveBeenCalled();
    expect(f.send).not.toHaveBeenCalled();
  },
);

it("rejects a borrow when ownership or repository changes during health verification", async () => {
  for (const mode of ["owner", "repo"] as const) {
    const f = fixture();
    const owner = {
      assert: vi
        .fn()
        .mockImplementationOnce(() => {})
        .mockImplementation(() => {
          if (mode === "owner") throw new Error("Fixture ownership lost.");
          f.setRepo("owner/changed");
        }),
      checkpoint: vi.fn(),
      finish: vi.fn(),
    };
    await expect(
      f.ws.borrowSavedReadCheckout(
        f.board,
        { ...request, ...owner, checkout: f.ready.checkout },
        new AbortController().signal,
      ),
    ).rejects.toThrow();
    expect(f.fetch).toHaveBeenCalledTimes(1);
    expect(f.readHead).not.toHaveBeenCalled();
  }
});

it("rejects a mismatched detached head even if a transport adapter returns it", async () => {
  const f = fixture();
  const bad = new RunnerReadOnlyWorkspace({
    client: { call: async <T>() => ({ result: {} as T, detachedHead: "b".repeat(64) }) },
    probe: async () => ({ status: "ready", readOnlyWorkspaces: true }),
    readHead: f.readHead,
  });
  await expect(
    bad.borrowSavedReadCheckout(
      f.board,
      {
        ...request,
        checkout: f.ready.checkout,
        assert: () => {},
        checkpoint: () => {},
        finish: () => {},
      },
      new AbortController().signal,
    ),
  ).rejects.toThrow();
  expect(f.readHead).not.toHaveBeenCalled();
});
