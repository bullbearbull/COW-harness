import { createHmac } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApi } from "../src/api/app.js";
import { agentWake } from "../src/db/schema.js";
import { ModelConfig, modelCatalog } from "../src/models/providers.js";
import { ToolFailure } from "../src/tools/errors.js";
import { canonicalJson, ToolRunner } from "../src/tools/runner.js";
import { fails, ok, openThread, type Setup, scriptedModel, setup } from "./helpers.js";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

const TOKEN = "owner-token-0123456789abcdef";
const OTHER_TOKEN = "other-token-0123456789abcdef";

function api(s: Setup) {
  const other = s.engine.addPerson({ handle: "sam", displayName: "Sam Poe" });
  return createApi(s.engine, {
    tokens: [
      { token: TOKEN, personId: s.ownerId },
      { token: OTHER_TOKEN, personId: other.id },
    ],
    keepAliveMs: 20,
  });
}

function headers(token = TOKEN): Record<string, string> {
  return { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
}

interface SseEvent {
  id?: string;
  event?: string;
  data?: string;
}

/** Reads Server-Sent Events from a response body, a few at a time. */
function sseReader(response: Response) {
  const body = response.body;
  if (body === null) throw new Error("no body");
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const ready: SseEvent[] = [];

  async function next(count: number, timeoutMs = 2000): Promise<SseEvent[]> {
    const deadline = Date.now() + timeoutMs;
    while (ready.length < count) {
      const left = deadline - Date.now();
      if (left <= 0) throw new Error(`timed out with ${ready.length} of ${count} events`);
      const chunk = await Promise.race([
        reader.read(),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error("read timed out")), left),
        ),
      ]);
      if (chunk.done) throw new Error("stream ended");
      buffer += decoder.decode(chunk.value, { stream: true });
      let end = buffer.indexOf("\n\n");
      while (end !== -1) {
        const block = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        end = buffer.indexOf("\n\n");
        if (block.startsWith(":")) continue; // keep-alive
        const event: SseEvent = {};
        for (const line of block.split("\n")) {
          const colon = line.indexOf(": ");
          const field = line.slice(0, colon);
          const value = line.slice(colon + 2);
          if (field === "id" || field === "event" || field === "data") event[field] = value;
        }
        ready.push(event);
      }
    }
    return ready.splice(0, count);
  }

  return { next, close: () => reader.cancel() };
}

describe("HTTP API", () => {
  it("reports health without requiring an authorization header", async () => {
    const app = api(setup());
    const response = await app.request("/api/health");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
  });

  it("needs a person's token", async () => {
    const s = setup();
    const app = api(s);
    const path = `/api/projects/${s.projectId}/threads`;
    expect((await app.request(path)).status).toBe(401);
    expect(
      (await app.request(path, { headers: headers("wrong-token-0123456789abcdef") })).status,
    ).toBe(401);
    expect((await app.request(path, { headers: headers() })).status).toBe(200);
  });

  it("lets only the project's owner act in it", async () => {
    const s = setup();
    const app = api(s);
    const response = await app.request(`/api/projects/${s.projectId}/chat`, {
      method: "POST",
      headers: headers(OTHER_TOKEN),
      body: JSON.stringify({ text: "Hello." }),
    });
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ error: { code: "forbidden" } });
  });

  it("checks request bodies", async () => {
    const s = setup();
    const app = api(s);
    const path = `/api/projects/${s.projectId}/chat`;
    const notJson = await app.request(path, { method: "POST", headers: headers(), body: "{" });
    expect(notJson.status).toBe(400);
    const extra = await app.request(path, {
      method: "POST",
      headers: headers(),
      body: JSON.stringify({ text: "Hi.", trust: "principal" }),
    });
    expect(extra.status).toBe(400);
  });

  it("replays a project's keyed chat receipt without posting or waking the Coordinator twice", async () => {
    const s = setup();
    try {
      const app = api(s);
      const project = s.engine.board.getProject(s.projectId);
      const sibling = s.engine.createProject({ key: "ALT", name: "Other", ownerId: s.ownerId });
      const key = "same-submission";
      const post = (projectId: string, text: string, token = TOKEN) =>
        app.request(`/api/projects/${projectId}/chat`, {
          method: "POST",
          headers: { ...headers(token), "Idempotency-Key": key },
          body: JSON.stringify({ text }),
        });

      const [first, replay] = await Promise.all([
        post(s.projectId, "Please review."),
        post(s.projectId, "Please review."),
      ]);
      expect(first.status).toBe(201);
      expect(replay.status).toBe(201);
      const receipt = (await first.json()) as { messageId: string };
      expect(await replay.json()).toEqual(receipt);
      const conflict = await post(s.projectId, "Different message.");
      expect(conflict.status).toBe(409);
      expect(await conflict.json()).toEqual({
        error: {
          code: "conflict",
          message: "This idempotency key was used with a different input.",
          retryable: false,
        },
      });
      expect((await post(s.projectId, "Please review.", OTHER_TOKEN)).status).toBe(403);
      const outside = await post(sibling.id, "Different message.");
      expect(outside.status).toBe(201);
      expect(await outside.json()).not.toEqual(receipt);

      await s.engine.idle();
      const chat = s.engine.log.list({
        projectId: s.projectId,
        types: ["message.chat.message"],
      });
      expect(chat.map(({ line }) => line.id)).toEqual([receipt.messageId]);
      const wakes = s.engine.database.db
        .select()
        .from(agentWake)
        .all()
        .filter(({ agentId }) => agentId === project?.coordinatorId);
      expect(wakes).toMatchObject([{ triggerId: receipt.messageId, state: "done", attempts: 1 }]);
    } finally {
      await s.engine.close();
    }
  });

  it("replays only the scoped thread message receipt and leaves unkeyed sends independent", async () => {
    const s = setup();
    try {
      const { thread } = await openThread(s);
      const { thread: sibling } = await openThread(s);
      const app = api(s);
      const key = "same-thread-submission";
      const post = (threadId: string, text: string, requestKey?: string, token = TOKEN) =>
        app.request(`/api/threads/${threadId}/messages`, {
          method: "POST",
          headers: {
            ...headers(token),
            ...(requestKey === undefined ? {} : { "Idempotency-Key": requestKey }),
          },
          body: JSON.stringify({ text }),
        });

      const [first, replay] = await Promise.all([
        post(thread.id, "Please review the thread.", key),
        post(thread.id, "Please review the thread.", key),
      ]);
      expect([first.status, replay.status]).toEqual([201, 201]);
      const receipt = (await first.json()) as { messageId: string };
      expect(await replay.json()).toEqual(receipt);
      const conflict = await post(thread.id, "Different thread message.", key);
      expect(conflict.status).toBe(409);
      expect(await conflict.json()).toMatchObject({
        error: {
          code: "conflict",
          message: "This idempotency key was used with a different input.",
        },
      });
      expect((await post(thread.id, "Please review the thread.", key, OTHER_TOKEN)).status).toBe(
        403,
      );
      const otherThread = await post(sibling.id, "Another thread can use the same key.", key);
      expect(otherThread.status).toBe(201);
      expect(await otherThread.json()).not.toEqual(receipt);

      const legacy = await Promise.all([
        post(thread.id, "Independent legacy send."),
        post(thread.id, "Independent legacy send."),
      ]);
      expect(legacy.map((reply) => reply.status)).toEqual([201, 201]);
      const legacyReceipts = await Promise.all(legacy.map((reply) => reply.json()));
      expect(legacyReceipts[0]).not.toEqual(legacyReceipts[1]);
      await s.engine.idle();
      const threadEvents = s.engine.log.list({
        projectId: s.projectId,
        threadId: thread.id,
        types: ["message.thread.message"],
      });
      expect(threadEvents.map(({ line }) => line.id)).toEqual([
        receipt.messageId,
        ...legacyReceipts.map(({ messageId }) => messageId),
      ]);
      for (const { messageId } of [receipt, ...legacyReceipts]) {
        const wakes = s.engine.database.db
          .select()
          .from(agentWake)
          .all()
          .filter(({ triggerId }) => triggerId === messageId);
        expect(wakes).toMatchObject([
          { agentId: thread.orchestratorId, triggerId: messageId, state: "done", attempts: 1 },
        ]);
      }
    } finally {
      await s.engine.close();
    }
  });

  it("keeps chat requests without a key independent", async () => {
    const s = setup();
    try {
      const app = api(s);
      const post = () =>
        app.request(`/api/projects/${s.projectId}/chat`, {
          method: "POST",
          headers: headers(),
          body: JSON.stringify({ text: "The same text may be intentional." }),
        });
      const [first, second] = await Promise.all([post(), post()]);
      expect(first.status).toBe(201);
      expect(second.status).toBe(201);
      expect(await first.json()).not.toEqual(await second.json());
      await s.engine.idle();
      expect(
        s.engine.log.list({ projectId: s.projectId, types: ["message.chat.message"] }),
      ).toHaveLength(2);
    } finally {
      await s.engine.close();
    }
  });

  it("rolls back the chat and wake when the keyed receipt cannot be stored", async () => {
    const s = setup();
    try {
      const app = api(s);
      const save = vi.spyOn(s.engine.board, "saveIdempotent").mockImplementationOnce(() => {
        throw new Error("Fixture receipt failure.");
      });
      const post = () =>
        app.request(`/api/projects/${s.projectId}/chat`, {
          method: "POST",
          headers: { ...headers(), "Idempotency-Key": "recoverable-send" },
          body: JSON.stringify({ text: "Store this only when the receipt commits." }),
        });
      expect((await post()).status).toBe(500);
      await s.engine.idle();
      expect(
        s.engine.log.list({ projectId: s.projectId, types: ["message.chat.message"] }),
      ).toEqual([]);
      expect(s.engine.database.db.select().from(agentWake).all()).toEqual([]);
      save.mockRestore();
      expect((await post()).status).toBe(201);
      await s.engine.idle();
      expect(s.engine.database.db.select().from(agentWake).all()).toHaveLength(1);
    } finally {
      await s.engine.close();
    }
  });

  it.each(["default", "saved"] as const)(
    "rejects project chat before persistence when the %s Coordinator credential is missing",
    async (source) => {
      const fetch = vi.fn<typeof globalThis.fetch>();
      const { model, prompts } = scriptedModel([]);
      const s = setup({
        models: {
          ready: { model },
          ...modelCatalog(
            { missing: ModelConfig.parse({ adapter: "anthropic", modelId: "fixture" }) },
            { env: {}, fetch },
          ),
        },
        defaults: {
          coordinator: source === "default" ? "missing" : "ready",
          orchestrator: "ready",
        },
      });
      try {
        if (source === "saved") {
          s.engine.changeModelAssignments(s.projectId, s.ownerId, {
            scope: "one",
            target: "coordinator",
            model: "missing",
          });
        }
        const query = { projectId: s.projectId };
        const prior = s.engine.log.list(query);
        const app = api(s);
        const path = `/api/projects/${s.projectId}/chat`;
        const post = () =>
          app.request(path, {
            method: "POST",
            headers: headers(),
            body: JSON.stringify({ text: "Please review." }),
          });
        const refused = await post();
        expect(refused.status).toBe(409);
        expect(await refused.json()).toMatchObject({
          error: {
            code: "conflict",
            message: expect.stringContaining("Coordinator 모델 사용 불가(키 설정 필요)"),
          },
        });
        await s.engine.idle();
        expect(s.engine.log.list(query)).toEqual(prior);
        expect(fetch).not.toHaveBeenCalled();
        expect(prompts).toHaveLength(0);
        s.engine.changeModelAssignments(s.projectId, s.ownerId, {
          scope: "one",
          target: "coordinator",
          model: "ready",
        });
        const accepted = await post();
        expect(accepted.status).toBe(201);
        expect(await accepted.json()).toMatchObject({ messageId: expect.any(String) });
        await s.engine.idle();
        expect(s.engine.log.list({ ...query, types: ["message.chat.message"] })).toHaveLength(1);
        expect(prompts).toHaveLength(1);
      } finally {
        s.engine.close();
      }
    },
  );

  it.each([
    ["default", "blocked"],
    ["saved", "review_ready"],
  ] as const)(
    "rejects thread messages before changing a %s assignment's %s thread if the key is missing",
    async (source, status) => {
      const fetch = vi.fn<typeof globalThis.fetch>();
      const ready = scriptedModel([]);
      const coordinator = scriptedModel([]);
      const s = setup({
        models: {
          ready: { model: ready.model },
          coordinator: { model: coordinator.model },
          ...modelCatalog(
            { missing: ModelConfig.parse({ adapter: "anthropic", modelId: "fixture" }) },
            { env: {}, fetch },
          ),
        },
        defaults: {
          coordinator: "coordinator",
          orchestrator: source === "default" ? "missing" : "ready",
        },
      });
      try {
        const { board, ids, log } = s.engine;
        const orchestrator = board.createActor({
          kind: "orchestrator",
          handle: "fixture-orchestrator",
          displayName: "Orchestrator",
        });
        const thread = board.createThread({
          projectId: s.projectId,
          title: "A waiting thread",
          goal: "Continue only after a message is accepted.",
          orchestratorId: orchestrator.id,
          openEventId: ids.next("evt"),
        });
        board.setThreadStatus(thread.id, status);
        if (source === "saved") {
          s.engine.changeModelAssignments(s.projectId, s.ownerId, {
            scope: "one",
            target: "orchestrator",
            model: "missing",
          });
        }

        const app = api(s);
        const path = `/api/threads/${thread.id}`;
        const query = { projectId: s.projectId, threadId: thread.id };
        const get = async () => (await app.request(path, { headers: headers() })).json();
        const post = () =>
          app.request(`${path}/messages`, {
            method: "POST",
            headers: headers(),
            body: JSON.stringify({ text: "Please continue." }),
          });
        const before = await get();
        const prior = log.list(query);
        const refused = await post();
        expect(refused.status).toBe(409);
        expect(await refused.json()).toMatchObject({
          error: {
            code: "conflict",
            message: expect.stringMatching(
              /Orchestrator 모델 사용 불가\(키 설정 필요\).*재시작하거나 Models/u,
            ),
          },
        });
        await s.engine.idle();
        expect(await get()).toEqual(before);
        expect(board.getThread(thread.id)?.status).toBe(status);
        expect(log.list(query)).toEqual(prior);
        expect(fetch).not.toHaveBeenCalled();
        expect(ready.prompts).toHaveLength(0);
        expect(coordinator.prompts).toHaveLength(0);

        s.engine.changeModelAssignments(s.projectId, s.ownerId, {
          scope: "one",
          target: "orchestrator",
          model: "ready",
        });
        const accepted = await post();
        expect(accepted.status).toBe(201);
        expect(await accepted.json()).toMatchObject({ messageId: expect.any(String) });
        await s.engine.idle();
        expect(board.getThread(thread.id)?.status).toBe("working");
        expect(log.list({ ...query, types: ["message.thread.message"] })).toHaveLength(1);
        expect(ready.prompts).toHaveLength(1);
        expect(coordinator.prompts).toHaveLength(0);
        expect(fetch).not.toHaveBeenCalled();
      } finally {
        s.engine.close();
      }
    },
  );

  it("reads the catalog and applies model assignments at every scope", async () => {
    const s = setup();
    const app = api(s);
    const project = `/api/projects/${s.projectId}`;
    const path = `${project}/model-assignments`;
    const get = (url: string) => app.request(url, { headers: headers() });
    async function change(body: unknown, status = 200) {
      const response = await app.request(path, {
        method: "POST",
        headers: headers(),
        body: JSON.stringify(body),
      });
      expect(response.status).toBe(status);
      return response.json();
    }

    const catalog = await get(`${project}/models`);
    expect(catalog.status).toBe(200);
    expect(await catalog.json()).toEqual({
      providerAdapters: expect.any(Array),
      models: [
        {
          name: "coordinator",
          provider: "test",
          modelId: "scripted",
          adapter: "test",
          local: false,
          available: true,
          effort: false,
        },
        {
          name: "orchestrator",
          provider: "test",
          modelId: "scripted",
          adapter: "test",
          local: false,
          available: true,
          effort: false,
        },
        ...["test-model", "test-model-small"].map((name) => ({
          name,
          provider: "test",
          modelId: "scripted",
          adapter: "test",
          local: false,
          available: true,
          effort: false,
        })),
      ],
    });
    const initial = await get(path);
    expect(initial.status).toBe(200);
    expect(await initial.json()).toMatchObject({
      assignments: [
        { target: "coordinator", model: "coordinator", effort: null, changedBy: null },
        { target: "orchestrator", model: "orchestrator", effort: null, changedBy: null },
        { target: "worker", model: "test-model", effort: "medium", changedBy: null },
      ],
    });

    expect(
      await change({ change: { scope: "one", target: "worker", model: "coordinator" } }),
    ).toMatchObject({ applied: true, changes: [{ target: "worker" }] });
    expect(
      await change({
        change: { scope: "group", groupId: "workers", model: "orchestrator", effort: "low" },
      }),
    ).toMatchObject({
      applied: true,
      changes: [{ target: "worker", to: { model: "orchestrator", effort: "low" } }],
    });
    expect(
      await change({ change: { scope: "all", model: "coordinator", effort: "high" } }),
    ).toMatchObject({
      applied: true,
      changes: [{ target: "orchestrator" }, { target: "worker" }],
    });

    const replacement = { scope: "model", from: "coordinator", to: "orchestrator" };
    const targets = ["coordinator", "orchestrator", "worker"];
    const preview = {
      applied: false,
      changes: targets.map((target) => ({
        target,
        from: { model: "coordinator", effort: target === "coordinator" ? null : "high" },
        to: { model: "orchestrator", effort: target === "coordinator" ? null : "high" },
      })),
    };
    expect(await change({ change: replacement })).toEqual(preview);
    expect(await (await get(path)).json()).toMatchObject({
      assignments: preview.changes.map(({ target, from }) => ({ target, ...from })),
    });
    const confirm = preview.changes.map(({ target, from }) => ({ target, from }));
    expect(await change({ change: replacement, confirm: confirm.slice(0, 1) }, 409)).toMatchObject({
      error: { code: "conflict" },
    });
    const drift = { scope: "one", target: "worker", effort: "low" };
    await change({ change: drift });
    const before = await (await get(path)).json();
    const eventCount = s.engine.log.list({ types: ["model.assignment"] }).length;
    expect(await change({ change: replacement, confirm }, 409)).toMatchObject({
      error: { code: "conflict" },
    });
    expect(await (await get(path)).json()).toEqual(before);
    expect(s.engine.log.list({ types: ["model.assignment"] })).toHaveLength(eventCount);
    await change({ change: { ...drift, effort: "high" } });
    expect(await change({ change: replacement, confirm })).toEqual({
      ...preview,
      applied: true,
    });
    expect(await (await get(path)).json()).toMatchObject({
      assignments: preview.changes.map(({ target, to }) => ({
        target,
        ...to,
        changedBy: s.ownerId,
      })),
    });
  });

  it("creates, changes and deletes project model groups", async () => {
    const s = setup();
    const app = api(s);
    const path = `/api/projects/${s.projectId}/model-groups`;
    const listed = await app.request(path, { headers: headers() });
    expect(listed.status).toBe(200);
    expect(await listed.json()).toEqual({
      groups: [{ id: "workers", name: "All Workers", targets: ["worker"], builtIn: true }],
    });

    const created = await app.request(path, {
      method: "POST",
      headers: headers(),
      body: JSON.stringify({ name: "Planning", targets: ["coordinator", "orchestrator"] }),
    });
    expect(created.status).toBe(201);
    const { group } = (await created.json()) as {
      group: { id: string; name: string; targets: string[]; builtIn: boolean };
    };
    expect(group).toEqual({
      id: expect.stringMatching(/^grp_/),
      name: "Planning",
      targets: ["coordinator", "orchestrator"],
      builtIn: false,
    });

    const updated = await app.request(`${path}/${group.id}`, {
      method: "PUT",
      headers: headers(),
      body: JSON.stringify({ name: "Exploration", targets: ["explore"] }),
    });
    expect(updated.status).toBe(200);
    expect(await updated.json()).toEqual({
      group: { ...group, name: "Exploration", targets: ["explore"] },
    });

    const deleted = await app.request(`${path}/${group.id}`, {
      method: "DELETE",
      headers: headers(),
    });
    expect(deleted.status).toBe(204);
    expect(await deleted.text()).toBe("");
    expect(await (await app.request(path, { headers: headers() })).json()).toEqual({
      groups: [{ id: "workers", name: "All Workers", targets: ["worker"], builtIn: true }],
    });
  });

  it("scopes group create replay and normalized names to the authenticated project", async () => {
    const s = setup();
    const app = api(s);
    const path = `/api/projects/${s.projectId}/model-groups`;
    const write = (name: string, key?: string, url = path, method = "POST") =>
      app.request(url, {
        method,
        headers: { ...headers(), ...(key === undefined ? {} : { "Idempotency-Key": key }) },
        body: JSON.stringify({ name, targets: ["worker"] }),
      });
    const created = await write(" Planning ", "create-one");
    expect(created.status).toBe(201);
    const first = (await created.json()) as { group: { id: string } };
    expect(first.group).toMatchObject({ name: "Planning" });
    const retry = await write("Planning", "create-one");
    expect(retry.status).toBe(201);
    expect(await retry.json()).toEqual(first);
    expect((await write("New name", "create-one")).status).toBe(409);
    for (const name of ["pLaNNING ", " all workers "]) {
      const duplicate = await write(name);
      expect(duplicate.status).toBe(409);
      expect(await duplicate.json()).toMatchObject({
        error: { code: "conflict", message: expect.stringContaining("already exists") },
      });
    }
    const other = (await (await write("Different")).json()) as { group: { id: string } };
    expect((await write(" planning ", undefined, `${path}/${other.group.id}`, "PUT")).status).toBe(
      409,
    );
    expect((await write("PLANNING", undefined, `${path}/${first.group.id}`, "PUT")).status).toBe(
      200,
    );
    expect(await (await write("Planning", "create-one")).json()).toEqual(first);
    const otherProject = s.engine.createProject({ ownerId: s.ownerId, key: "NEW", name: "New" });
    expect(
      (await write("Planning", "create-one", `/api/projects/${otherProject.id}/model-groups`))
        .status,
    ).toBe(201);
    expect(s.engine.assignments.groups(s.projectId)).toHaveLength(3);
  });

  it("allows Provider API only for the exact StepFun pay-as-you-go account", async () => {
    const s = setup();
    const app = api(s);
    const path = `/api/projects/${s.projectId}/provider-accounts`;
    const write = (provider: string, balanceSource = "provider_api") =>
      app.request(`${path}/${provider}`, {
        method: "PUT",
        headers: headers(),
        body: JSON.stringify({ balanceSource }),
      });
    for (const provider of [
      "anthropic",
      "zai",
      "minimax",
      "qwencloud",
      "stepfun-step-plan",
      "StepFun",
    ]) {
      expect((await write(provider)).status).toBe(400);
    }
    expect(await (await app.request(path, { headers: headers() })).json()).toEqual({
      accounts: [],
    });
    expect((await write("minimax", "counted")).status).toBe(200);
    const response = await write("stepfun");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      account: {
        provider: "stepfun",
        balanceSource: "provider_api",
        lastBalance: null,
        checkedAt: null,
      },
    });
  });

  it("refreshes only on demand, coalesces requests and preserves the last sample on failure", async () => {
    const s = setup();
    const app = api(s);
    const fakeKey = "synthetic-owner-key";
    const handler = vi.fn<typeof fetch>();
    vi.stubEnv("STEPFUN_API_KEY", fakeKey);
    vi.stubEnv("STEPFUN_PLAN_API_KEY", "different-synthetic-plan-key");
    vi.stubGlobal("fetch", handler);
    s.engine.saveProviderAccount(s.projectId, s.ownerId, "stepfun", "provider_api");
    const path = `/api/projects/${s.projectId}/provider-accounts/stepfun/refresh`;
    const refresh = (url = path, token = TOKEN) =>
      app.request(url, { method: "POST", headers: headers(token) });
    const hidden = await refresh(path, OTHER_TOKEN);
    const missing = await refresh(path.replace(s.projectId, "missing"), OTHER_TOKEN);
    expect(hidden.status).toBe(404);
    expect(missing.status).toBe(404);
    expect(await hidden.text()).toBe(await missing.text());
    expect((await refresh(path.replace("stepfun", "stepfun-step-plan"))).status).toBe(400);
    await app.request(path.replace("/stepfun/refresh", ""), { headers: headers() });
    expect(handler).not.toHaveBeenCalled();

    let finish: (response: Response) => void = () => {};
    handler.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const first = refresh();
    const second = refresh();
    await vi.waitFor(() => expect(handler).toHaveBeenCalledTimes(1));
    finish(
      Response.json({ balance: 0, type: "untrusted", currency: "USD", total_cash_balance: 500 }),
    );
    const [one, two] = await Promise.all([first, second]);
    expect(one.status).toBe(200);
    expect(one.headers.get("cache-control")).toBe("no-store");
    expect(two.status).toBe(200);
    const sample = {
      provider: "stepfun",
      balanceSource: "provider_api",
      lastBalance: 0,
      checkedAt: s.clock.iso(),
    };
    expect(await one.json()).toEqual({ account: sample });
    expect(await two.json()).toEqual({ account: sample });
    expect(handler).toHaveBeenCalledWith(
      "https://api.stepfun.ai/v1/accounts",
      expect.objectContaining({
        method: "GET",
        headers: { Authorization: `Bearer ${fakeKey}`, Accept: "application/json" },
        redirect: "error",
        signal: expect.any(AbortSignal),
      }),
    );
    expect((await refresh()).status).toBe(409);
    expect(handler).toHaveBeenCalledTimes(1);

    for (const outcome of [
      () => Promise.reject(new Error(fakeKey)),
      () => Promise.resolve(Response.json({ detail: fakeKey }, { status: 403 })),
      () => Promise.resolve(new Response("not JSON")),
      () => Promise.resolve(Response.json({ balance: "42", detail: fakeKey })),
      () => Promise.resolve(Response.json({ balance: 1, oversized: "x".repeat(17_000) })),
      () => Promise.resolve(new Response('{"balance":1e400}')),
    ]) {
      s.clock.advance(30_000);
      handler.mockImplementationOnce(outcome);
      const failure = await refresh();
      expect(failure.status).toBe(502);
      expect(await failure.json()).toEqual({
        error: {
          code: "upstream",
          message: "Provider balance could not be refreshed.",
          retryable: true,
        },
      });
      expect(s.engine.assignments.accounts(s.projectId)).toEqual([sample]);
    }
    s.clock.advance(30_000);
    vi.stubEnv("STEPFUN_API_KEY", "");
    expect((await refresh()).status).toBe(502);
    expect(handler).toHaveBeenCalledTimes(7);
  });

  it("does not write an in-flight sample after switching balance sources", async () => {
    const s = setup();
    const app = api(s);
    vi.stubEnv("STEPFUN_API_KEY", "synthetic-owner-key");
    let finish: (response: Response) => void = () => {};
    const handler = vi.fn<typeof fetch>(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    vi.stubGlobal("fetch", handler);
    const path = `/api/projects/${s.projectId}/provider-accounts/stepfun/refresh`;
    const refresh = () => app.request(path, { method: "POST", headers: headers() });
    expect((await refresh()).status).toBe(404);
    s.engine.saveProviderAccount(s.projectId, s.ownerId, "stepfun", "counted");
    expect((await refresh()).status).toBe(409);
    expect(handler).not.toHaveBeenCalled();

    s.engine.saveProviderAccount(s.projectId, s.ownerId, "stepfun", "provider_api");
    const running = refresh();
    await vi.waitFor(() => expect(handler).toHaveBeenCalledTimes(1));
    s.engine.saveProviderAccount(s.projectId, s.ownerId, "stepfun", "counted");
    s.engine.saveProviderAccount(s.projectId, s.ownerId, "stepfun", "provider_api");
    finish(Response.json({ balance: 45 }));
    expect((await running).status).toBe(409);
    expect((await refresh()).status).toBe(409);
    expect(handler).toHaveBeenCalledTimes(1);
    expect(s.engine.assignments.accounts(s.projectId)).toEqual([
      { provider: "stepfun", balanceSource: "provider_api", lastBalance: null, checkedAt: null },
    ]);
  });

  it("shares the StepFun flight and cooldown across owners without writing unrequested projects", async () => {
    const s = setup();
    const other = s.engine.addPerson({ handle: "alternate", displayName: "Alternate" });
    const otherProject = s.engine.createProject({
      key: "ALT",
      name: "Alternate project",
      ownerId: other.id,
    });
    const unrequested = s.engine.createProject({
      key: "IDLE",
      name: "Not requesting",
      ownerId: other.id,
    });
    const app = createApi(s.engine, {
      tokens: [
        { token: TOKEN, personId: s.ownerId },
        { token: OTHER_TOKEN, personId: other.id },
      ],
    });
    const sentinel = "synthetic-key-must-not-leak";
    vi.stubEnv("STEPFUN_API_KEY", sentinel);
    let finish: (response: Response) => void = () => {};
    const upstream = vi.fn<typeof fetch>(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    vi.stubGlobal("fetch", upstream);
    const refresh = (id: string, token: string) =>
      app.request(`/api/projects/${id}/provider-accounts/stepfun/refresh`, {
        method: "POST",
        headers: headers(token),
      });
    const list = async (id: string, token: string) =>
      (
        await app.request(`/api/projects/${id}/provider-accounts`, { headers: headers(token) })
      ).json();

    s.engine.saveProviderAccount(s.projectId, s.ownerId, "stepfun", "provider_api");
    for (const id of [otherProject.id, unrequested.id]) {
      s.engine.saveProviderAccount(id, other.id, "stepfun", "provider_api");
    }
    const blank = {
      provider: "stepfun",
      balanceSource: "provider_api",
      lastBalance: null,
      checkedAt: null,
    };
    const a = refresh(s.projectId, TOKEN);
    const b = refresh(otherProject.id, OTHER_TOKEN);
    const outsider = await refresh(s.projectId, OTHER_TOKEN);
    const missing = await refresh("missing", OTHER_TOKEN);
    expect(outsider.status).toBe(404);
    expect(await outsider.text()).toBe(await missing.text());
    await vi.waitFor(() => expect(upstream).toHaveBeenCalledTimes(1));
    finish(Response.json({ balance: 3, ignored: sentinel }));
    const sample = { ...blank, lastBalance: 3, checkedAt: s.clock.iso() };
    for (const response of await Promise.all([a, b])) {
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ account: sample });
    }
    expect(await list(s.projectId, TOKEN)).toEqual({ accounts: [sample] });
    expect(await list(otherProject.id, OTHER_TOKEN)).toEqual({ accounts: [sample] });
    expect((await refresh(unrequested.id, OTHER_TOKEN)).status).toBe(409);
    s.clock.advance(29_999);
    expect((await refresh(unrequested.id, OTHER_TOKEN)).status).toBe(409);
    expect(upstream).toHaveBeenCalledTimes(1);
    expect(await list(unrequested.id, OTHER_TOKEN)).toEqual({ accounts: [blank] });

    s.clock.advance(1);
    upstream.mockRejectedValueOnce(new Error(sentinel));
    const c = refresh(s.projectId, TOKEN);
    const d = refresh(otherProject.id, OTHER_TOKEN);
    for (const response of await Promise.all([c, d])) {
      expect(response.status).toBe(502);
      expect(await response.json()).toEqual({
        error: {
          code: "upstream",
          message: "Provider balance could not be refreshed.",
          retryable: true,
        },
      });
    }
    expect(upstream).toHaveBeenCalledTimes(2);
    expect(await list(s.projectId, TOKEN)).toEqual({ accounts: [sample] });
    expect(await list(otherProject.id, OTHER_TOKEN)).toEqual({ accounts: [sample] });
    expect(await list(unrequested.id, OTHER_TOKEN)).toEqual({ accounts: [blank] });
  });

  it("redacts counted samples and requires a fresh sample after changing back to Provider API", async () => {
    const s = setup();
    const app = api(s);
    vi.stubEnv("STEPFUN_API_KEY", "synthetic-owner-key");
    const upstream = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({ balance: 15 }));
    vi.stubGlobal("fetch", upstream);
    const root = `/api/projects/${s.projectId}/provider-accounts`;
    const save = async (balanceSource: string) =>
      (
        await app.request(`${root}/stepfun`, {
          method: "PUT",
          headers: headers(),
          body: JSON.stringify({ balanceSource }),
        })
      ).json();
    const refresh = () =>
      app.request(`${root}/stepfun/refresh`, { method: "POST", headers: headers() });
    const blank = {
      provider: "stepfun",
      balanceSource: "provider_api",
      lastBalance: null,
      checkedAt: null,
    };
    expect(await save("provider_api")).toEqual({ account: blank });
    expect((await refresh()).status).toBe(200);
    expect(await save("provider_api")).toEqual({
      account: { ...blank, lastBalance: 15, checkedAt: s.clock.iso() },
    });
    expect(await save("counted")).toEqual({ account: { ...blank, balanceSource: "counted" } });
    expect(await (await app.request(root, { headers: headers() })).json()).toEqual({
      accounts: [{ ...blank, balanceSource: "counted" }],
    });
    expect(await save("provider_api")).toEqual({ account: blank });
    expect(await (await app.request(root, { headers: headers() })).json()).toEqual({
      accounts: [blank],
    });
    expect((await refresh()).status).toBe(409);
    s.clock.advance(30_000);
    upstream.mockResolvedValueOnce(Response.json({ balance: 22 }));
    expect(await (await refresh()).json()).toEqual({
      account: { ...blank, lastBalance: 22, checkedAt: s.clock.iso() },
    });
    expect(upstream).toHaveBeenCalledTimes(2);
  });

  it("rejects malformed model management requests and foreign project access", async () => {
    const s = setup();
    const app = api(s);
    const path = `/api/projects/${s.projectId}`;
    const invalidBodies = [
      ["/model-assignments", "POST", { change: { scope: "one", target: "unknown", model: "x" } }],
      [
        "/model-assignments",
        "POST",
        { change: { scope: "all", model: "coordinator" }, extra: true },
      ],
      ["/model-groups", "POST", { name: "Empty group", targets: [] }],
      ["/model-groups", "POST", { name: "x".repeat(101), targets: ["worker"] }],
      ["/model-groups/workers", "PUT", { name: "Invalid", targets: ["unknown"] }],
      ["/provider-accounts/test", "PUT", { balanceSource: "unknown" }],
      ["/provider-accounts/test", "PUT", { balanceSource: "counted", apiKey: "not accepted" }],
    ] as const;
    for (const [route, method, body] of invalidBodies) {
      const response = await app.request(path + route, {
        method,
        headers: headers(),
        body: JSON.stringify(body),
      });
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ error: { code: "invalid_input" } });
    }

    const foreignRequests: [string, string, unknown?][] = [
      ["/models", "GET"],
      ["/model-assignments", "GET"],
      ["/model-assignments", "POST", { change: { scope: "all", model: "coordinator" } }],
      ["/model-groups", "GET"],
      ["/model-groups", "POST", { name: "Group", targets: ["worker"] }],
      ["/model-groups/unknown", "PUT", { name: "Group", targets: ["worker"] }],
      ["/model-groups/unknown", "DELETE"],
      ["/provider-accounts", "GET"],
      ["/provider-accounts/test", "PUT", { balanceSource: "counted" }],
    ];
    for (const [route, method, body] of foreignRequests) {
      const response = await app.request(path + route, {
        method,
        headers: headers(OTHER_TOKEN),
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ error: { code: "forbidden" } });
    }
  });

  it("posts to the project chat and shows threads with their messages", async () => {
    const s = setup();
    const app = api(s);
    const posted = await app.request(`/api/projects/${s.projectId}/chat`, {
      method: "POST",
      headers: headers(),
      body: JSON.stringify({ text: "Hello." }),
    });
    expect(posted.status).toBe(201);
    const { messageId } = (await posted.json()) as { messageId: string };
    expect(s.engine.log.get(messageId)?.line).toMatchObject({
      type: "message.chat.message",
      trust: "principal",
    });

    const { thread } = await openThread(s);
    const list = (await (
      await app.request(`/api/projects/${s.projectId}/threads`, { headers: headers() })
    ).json()) as { threads: { id: string; title: string }[] };
    expect(list.threads.map((row) => row.id)).toEqual([thread.id]);

    const view = (await (
      await app.request(`/api/threads/${thread.id}`, { headers: headers() })
    ).json()) as { thread: { id: string }; messages: { kind: string }[] };
    expect(view.thread.id).toBe(thread.id);
    expect(view.messages.map((message) => message.kind)).toContain("thread.open");
  });

  it("returns issue IDs and explicit null for all decisions in an authorized thread", async () => {
    const s = setup();
    try {
      const app = api(s);
      const { thread, call } = await openThread(s);
      const meta = {
        projectId: s.projectId,
        threadId: thread.id,
        actor: call.agent,
        trust: "principal" as const,
      };
      const issueIds = ["Issue A", "Issue B"].map(
        (title) =>
          s.engine.board.createIssue({ projectId: s.projectId, threadId: thread.id, title }, meta)
            .id,
      );
      const expected = [...issueIds, null].map((issueId) => {
        const id = s.engine.ids.next("dec");
        s.engine.board.createDecision({
          id,
          threadId: thread.id,
          issueId,
          request: {
            question: "Choose a draft.",
            options: [
              { label: "Keep", consequence: "Keep this draft." },
              { label: "Revise", consequence: "Revise this draft." },
            ],
            recommended: 0,
          },
          requestEventId: s.engine.ids.next("evt"),
        });
        return { id, issueId };
      });
      const path = `/api/threads/${thread.id}`;
      const visible = await app.request(path, { headers: headers() });
      expect(visible.status).toBe(200);
      const { decisions } = (await visible.json()) as {
        decisions: { id: string; issueId: string | null }[];
      };
      expect(decisions.map(({ id, issueId }) => ({ id, issueId }))).toEqual(expected);

      const denied = await app.request(path, { headers: headers(OTHER_TOKEN) });
      expect(denied.status).toBe(403);
      expect(await denied.json()).not.toHaveProperty("decisions");
    } finally {
      await s.engine.close();
    }
  });

  it("takes one answer per decision card", async () => {
    const s = setup();
    const app = api(s);
    const { call } = await openThread(s);
    const card = await ok(s, call, "decision_request", {
      question: "Which name?",
      options: [
        { label: "Export", consequence: "Keeps the old name." },
        { label: "Save as", consequence: "Renames the button." },
      ],
      recommended: 0,
    });
    const path = `/api/decisions/${card.decisionId as string}/answer`;
    const answer = (chosen: unknown) =>
      app.request(path, { method: "POST", headers: headers(), body: JSON.stringify({ chosen }) });

    expect((await answer(-1)).status).toBe(400);
    expect((await answer(1)).status).toBe(201);
    const again = await answer(0);
    expect(again.status).toBe(409);
    expect(s.engine.board.getDecision(card.decisionId as string)?.chosen).toBe(1);
    await s.engine.idle();
  });

  it("replays the lost answer response only for the same decision, request key and choice", async () => {
    const s = setup();
    const app = api(s);
    const { call } = await openThread(s);
    const ask = () =>
      ok(s, call, "decision_request", {
        question: "Pick a name.",
        options: [
          { label: "Export", consequence: "Keep the name." },
          { label: "Save", consequence: "Change the name." },
        ],
        recommended: 0,
      });
    const card = await ask();
    const path = `/api/decisions/${card.decisionId}/answer`;
    const answer = (chosen: number, key: string, url = path) =>
      app.request(url, {
        method: "POST",
        headers: { ...headers(), "Idempotency-Key": key },
        body: JSON.stringify({ chosen }),
      });
    expect((await answer(1, "x".repeat(129))).status).toBe(400);
    const discarded = await answer(1, "answer-attempt");
    expect(discarded.status).toBe(201);
    const saved = await discarded.json();
    const replayed = await answer(1, "answer-attempt");
    expect(replayed.status).toBe(201);
    expect(await replayed.json()).toEqual(saved);
    expect((await answer(0, "answer-attempt")).status).toBe(409);
    expect((await answer(1, "different-key")).status).toBe(409);
    await s.engine.idle();
    const answers = s.engine.log.list({ types: ["message.decision.answer"] });
    const processed = s.engine.log.list({ types: ["decision.answer_processed"] });
    expect(answers).toHaveLength(1);
    expect(processed).toHaveLength(1);
    expect(processed[0]?.line.causedBy).toBe(answers[0]?.line.id);

    const separate = await ask();
    expect(
      (await answer(0, "answer-attempt", `/api/decisions/${separate.decisionId}/answer`)).status,
    ).toBe(201);
    await s.engine.idle();
  });

  it("refuses decision answers before storing them when the Orchestrator model is unavailable", async () => {
    const ready = scriptedModel([]);
    const fakeFetch = vi.fn<typeof fetch>();
    const s = setup({
      models: {
        ready: { model: ready.model },
        ...modelCatalog(
          { missing: ModelConfig.parse({ adapter: "anthropic", modelId: "fixture" }) },
          { env: {}, fetch: fakeFetch },
        ),
      },
      defaults: { coordinator: "ready", orchestrator: "ready" },
    });
    try {
      const app = api(s);
      const { call, thread } = await openThread(s);
      const card = await ok(s, call, "decision_request", {
        question: "Which name?",
        options: [
          { label: "Export", consequence: "Keeps the old name." },
          { label: "Save as", consequence: "Renames the button." },
        ],
        recommended: 0,
      });
      const cardId = card.decisionId as string;
      s.engine.changeModelAssignments(s.projectId, s.ownerId, {
        scope: "one",
        target: "orchestrator",
        model: "missing",
      });
      const post = (path: string, data: object) =>
        app.request(path, { method: "POST", headers: headers(), body: JSON.stringify(data) });
      const answer = () => post(`/api/decisions/${cardId}/answer`, { chosen: 1 });
      const query = { projectId: s.projectId, threadId: thread.id };
      const log = s.engine.log.list(query);
      const before = s.engine.board.getDecision(cardId);
      expect(before?.status).toBe("open");
      const promptCount = ready.prompts.length;
      const refused = await answer();
      const message = await post(`/api/threads/${thread.id}/messages`, { text: "Continue." });
      expect(refused.status).toBe(409);
      expect(await refused.json()).toEqual(await message.json());
      await s.engine.idle();
      expect(s.engine.board.getDecision(cardId)).toEqual(before);
      expect(s.engine.board.getThread(thread.id)?.status).toBe("blocked");
      expect(s.engine.log.list(query)).toEqual(log);
      expect(fakeFetch).not.toHaveBeenCalled();
      expect(ready.prompts).toHaveLength(promptCount);
      s.engine.changeModelAssignments(s.projectId, s.ownerId, {
        scope: "one",
        target: "orchestrator",
        model: "ready",
      });
      expect((await answer()).status).toBe(201);
      await s.engine.idle();
      expect(s.engine.board.getDecision(cardId)?.chosen).toBe(1);
      expect(s.engine.log.list({ ...query, types: ["message.decision.answer"] })).toHaveLength(1);
    } finally {
      s.engine.close();
    }
  });

  it("keeps denied PR bodies redacted in storage, live SSE, replay, and REST", async () => {
    const s = setup();
    const app = api(s);
    const { call, thread } = await openThread(s);
    await s.engine.idle();
    const endpoint = `/api/projects/${s.projectId}/events`;
    const checkpoint = s.engine.log.list({ projectId: s.projectId }).at(-1);
    if (checkpoint === undefined) throw new Error("no checkpoint");
    const request = () =>
      app.request(endpoint, { headers: { ...headers(), "Last-Event-ID": checkpoint.line.id } });

    const syntheticToken = `ghp${"_"}${"a1B2".repeat(9)}`;
    const input = {
      repo: "acme/app",
      base: "main",
      head: "coder/fix-export",
      title: "Fix export",
      body: `Fixture text ${syntheticToken} ends here.`,
    };
    const installationKey = s.engine.database.sqlite
      .prepare("SELECT key FROM audit_installation WHERE singleton = 1")
      .pluck()
      .get();
    if (!Buffer.isBuffer(installationKey)) throw new Error("missing audit key");
    const inputHash = createHmac("sha256", installationKey)
      .update(canonicalJson(input))
      .digest("hex");
    const live = sseReader(await request());
    try {
      const denial = await fails(s, call, "pr_open", input);
      expect(denial).toMatchObject({ code: "forbidden", message: expect.stringMatching(/^P6:/) });
      expect(s.repo.opened).toEqual([]);

      const recent = s.engine.log.list({ projectId: s.projectId, afterSeq: checkpoint.seq });
      expect(recent.map(({ line }) => line.type)).toEqual([
        "tool.call",
        "policy.boundary_checked", // title; a P6 denial short-circuits the body boundary check
        "tool.result",
      ]);
      expect(recent[0]?.line.payload).toMatchObject({
        input: { ...input, body: "Fixture text <SECRET> ends here." },
        inputHash,
      });
      expect(JSON.stringify(recent)).not.toContain(syntheticToken);

      const rawRows = s.engine.database.sqlite
        .prepare("SELECT payload FROM event WHERE seq > ? ORDER BY seq")
        .all(checkpoint.seq);
      expect(JSON.stringify(rawRows)).not.toContain(syntheticToken);
      expect(JSON.stringify(rawRows)).toContain(inputHash);
      expect(JSON.stringify(rawRows)).toContain("<SECRET>");

      const liveEvents = await live.next(recent.length);
      expect(liveEvents.map((event) => JSON.parse(event.data ?? "{}"))).toEqual(
        recent.map(({ line }) => line),
      );
      const replay = sseReader(await request());
      try {
        expect(await replay.next(recent.length)).toEqual(liveEvents);
      } finally {
        await replay.close();
      }

      const rest = await app.request(`/api/threads/${thread.id}`, { headers: headers() });
      expect(rest.status).toBe(200);
      expect(await rest.text()).not.toContain(syntheticToken);

      const normal = { ...input, body: "A normal PR body." };
      const meta = { actor: call.agent, trust: "relay" as const, threadId: thread.id };
      const issue = s.engine.board.createIssue(
        { projectId: s.projectId, threadId: thread.id, title: "Publication fixture" },
        meta,
      );
      s.engine.board.updateIssue(issue.id, { branch: normal.head }, meta);
      s.repo.branches.set(`${normal.repo}:${normal.head}`, "a".repeat(40));
      await ok(s, call, "pr_open", normal);
      const latestCall = s.engine.log.list({ types: ["tool.call"], latest: 1 }).at(0)?.line.payload;
      expect(latestCall).toEqual({ tool: "pr_open", callId: expect.any(String), input: normal });
    } finally {
      await live.close();
      s.engine.close();
    }
  });

  it("bounds reflected error details before redaction without changing HTTP status", async () => {
    const s = setup();
    const app = api(s);
    const find = (id: string) =>
      app.request(`/api/threads/${encodeURIComponent(id)}`, { headers: headers() });
    try {
      for (const longId of ["q".repeat(4096), "가".repeat(1000)]) {
        const response = await find(longId);
        expect(response.status).toBe(404);
        const body = await response.json();
        expect(body).toEqual({
          error: { code: "not_found", message: "Error details were omitted.", retryable: false },
        });
        expect(JSON.stringify(body)).not.toContain(longId.slice(0, 16));
      }
      const secret = ["ghp", "a1B2".repeat(9)].join("_");
      const short = await find(secret);
      expect(short.status).toBe(404);
      const body = await short.json();
      expect(body).toMatchObject({
        error: { code: "not_found", message: "Thread <SECRET> was not found." },
      });
      expect(JSON.stringify(body)).not.toContain(secret);
    } finally {
      s.engine.close();
    }
  });

  it("redacts tool audit, receipts and HTTP errors using the existing secret detector", async () => {
    const s = setup();
    const app = api(s);
    const { call, thread } = await openThread(s);
    await s.engine.idle();
    const checkpoint = s.engine.log.list({ projectId: s.projectId }).at(-1);
    if (checkpoint === undefined) throw new Error("missing fixture checkpoint");

    const apiKey = ["ghp", "a1B2".repeat(9)].join("_");
    const token = ["xoxb", "8C3f".repeat(6)].join("-");
    const password = ["sk", "p3Q4".repeat(6)].join("-");
    const data = { apiKey, token, password, maxOutputTokens: 2048 };
    const safe = {
      apiKey: "<SECRET>",
      token: "<SECRET>",
      password: "<SECRET>",
      maxOutputTokens: 2048,
    };
    const request = () =>
      app.request(`/api/projects/${s.projectId}/events`, {
        headers: { ...headers(), "Last-Event-ID": checkpoint.line.id },
      });
    const live = sseReader(await request());
    const diagnostic = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const handler = vi
      .fn()
      .mockReturnValueOnce(data)
      .mockImplementationOnce(() => {
        throw new ToolFailure("conflict", `fixture ${apiKey}`);
      })
      .mockImplementationOnce(() => {
        throw new Error(`fixture ${token}`, { cause: { password } });
      });
    const noSecrets = (value: unknown) => {
      const serialized = JSON.stringify(value);
      for (const secret of [apiKey, token, password]) expect(serialized).not.toContain(secret);
    };
    try {
      const runner = new ToolRunner(s.engine.log, s.engine.board, { decision_request: handler });
      const input = {
        question: `Fixture ${apiKey}`,
        options: [
          { label: "A", consequence: "Keep." },
          { label: "B", consequence: "Change." },
        ],
        recommended: 0,
        idempotencyKey: "synthetic-receipt",
      };
      const run = (value: unknown, id: string) => runner.run(call, "decision_request", value, id);
      expect(await run(input, "audit-success")).toEqual({ ok: true, data: safe });
      expect(await run(input, "audit-repeat")).toEqual({ ok: true, data: safe });
      const typed = await run({ ...input, idempotencyKey: "audit-typed" }, "audit-typed");
      expect(typed).toMatchObject({
        ok: false,
        error: { code: "conflict", message: "fixture <SECRET>" },
      });
      const unexpected = await run(
        { ...input, idempotencyKey: "audit-unexpected" },
        "audit-unexpected",
      );
      expect(unexpected).toMatchObject({ ok: false, error: { code: "upstream" } });
      const invalid = await run({ ...input, ...data }, "audit-invalid");
      expect(invalid).toMatchObject({ ok: false, error: { code: "invalid_input" } });
      expect(handler).toHaveBeenCalledTimes(3);
      noSecrets([typed, unexpected, invalid]);

      const records = s.engine.log.list({ projectId: s.projectId, afterSeq: checkpoint.seq });
      expect(records).toHaveLength(10);
      expect(
        records.find(
          ({ line }) => line.payload.callId === "audit-invalid" && line.type === "tool.call",
        )?.line.payload.input,
      ).toMatchObject(safe);
      const db = s.engine.database.sqlite;
      const receipts = db.prepare("SELECT * FROM idempotency").all();
      expect(receipts).toHaveLength(1);
      expect(JSON.stringify(receipts)).toContain("maxOutputTokens");
      noSecrets([db.prepare("SELECT * FROM event").all(), receipts]);
      const events = await live.next(records.length);
      expect(events.map((event) => JSON.parse(event.data ?? "{}"))).toEqual(
        records.map(({ line }) => line),
      );
      noSecrets(events);
      const replay = sseReader(await request());
      try {
        expect(await replay.next(records.length)).toEqual(events);
      } finally {
        await replay.close();
      }

      const rest = () => app.request(`/api/threads/${thread.id}`, { headers: headers() });
      const okResponse = await rest();
      expect(okResponse.status).toBe(200);
      noSecrets(await okResponse.text());
      const routeAccess = vi
        .spyOn(s.engine, "threadFor")
        .mockImplementationOnce(() => {
          throw new ToolFailure("conflict", `fixture ${apiKey}`);
        })
        .mockImplementationOnce(() => {
          throw new Error(`fixture ${token}`, { cause: { password } });
        });
      try {
        const conflict = await rest();
        expect(conflict.status).toBe(409);
        expect(await conflict.json()).toMatchObject({
          error: { code: "conflict", message: "fixture <SECRET>" },
        });
        const failed = await rest();
        expect(failed.status).toBe(500);
        expect(await failed.json()).toMatchObject({
          error: { code: "upstream", message: "The engine failed." },
        });
      } finally {
        routeAccess.mockRestore();
      }
      expect(diagnostic).toHaveBeenCalledWith("tool call failed", "fixture <SECRET>");
      expect(diagnostic).toHaveBeenCalledWith("api request failed", "fixture <SECRET>");
      noSecrets(diagnostic.mock.calls);
    } finally {
      diagnostic.mockRestore();
      await live.close();
      s.engine.close();
    }
  });

  it("returns the same invalid_input for missing and out-of-project event cursors", async () => {
    const s = setup();
    const app = api(s);
    try {
      const other = s.engine.createProject({ ownerId: s.ownerId, key: "NEW", name: "New" });
      const foreign = s.engine.log.list({ projectId: other.id })[0];
      if (foreign === undefined) throw new Error("Expected an event in the other project.");
      const path = `/api/projects/${s.projectId}/events`;
      const request = (cursor: string) =>
        app.request(path, { headers: { ...headers(), "Last-Event-ID": cursor } });
      const missing = await request(s.engine.ids.next("evt"));
      const outside = await request(foreign.line.id);
      expect(missing.status).toBe(400);
      expect(outside.status).toBe(400);
      const body = await missing.text();
      expect(JSON.parse(body)).toMatchObject({ error: { code: "invalid_input" } });
      expect(await outside.text()).toBe(body);
    } finally {
      s.engine.close();
    }
  });

  it("streams project events and resumes after the last one seen", async () => {
    const s = setup();
    const app = api(s);
    s.engine.postChat(s.projectId, s.ownerId, "First.");
    s.engine.postChat(s.projectId, s.ownerId, "Second.");
    await s.engine.idle();
    const backlog = s.engine.log.list({ projectId: s.projectId });
    const resumeFrom = backlog[1];
    if (resumeFrom === undefined) throw new Error("not enough events");

    const bad = await app.request(`/api/projects/${s.projectId}/events?since=evt_nope`, {
      headers: headers(),
    });
    expect(bad.status).toBe(400);

    const response = await app.request(`/api/projects/${s.projectId}/events`, {
      headers: { ...headers(), "Last-Event-ID": resumeFrom.line.id },
    });
    expect(response.status).toBe(200);
    const stream = sseReader(response);
    try {
      const rest = await stream.next(backlog.length - 2);
      expect(rest.map((event) => event.id)).toEqual(backlog.slice(2).map((e) => e.line.id));

      const live = s.engine.postChat(s.projectId, s.ownerId, "Third.");
      const [arrived] = await stream.next(1);
      expect(arrived).toMatchObject({ id: live.id, event: "message.chat.message" });
      expect(JSON.parse(arrived?.data ?? "{}")).toMatchObject({ id: live.id, trust: "principal" });
    } finally {
      await stream.close();
      await s.engine.idle();
    }
  });
});
