import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { LocalGitRepoHost } from "../../../packages/repo-host/src/local-git.js";
import { createApi } from "../src/api/app.js";
import { ManualClock } from "../src/clock.js";
import { BuiltinWorkers, Engine } from "../src/engine.js";
import type { WorkerGateway } from "../src/ports.js";
import type { WorkerWorkspace } from "../src/workers/workspace.js";
import { aliasNear, counterRandom, scriptedModel, testRole } from "./helpers.js";

const REPO = "fixture/export";
const REF = "cow/prepared-export";
const T = "2026-01-01T00:00:00Z";
const OWNER = "local-test-owner";
const AUTH = { Authorization: `Bearer ${OWNER}`, "Content-Type": "application/json" };
const SECRET = ["ghp", "a".repeat(36)].join("_");

/** Build commits in a disposable bare repository. No checkout, remotes or network. */
async function localFixture() {
  const root = await mkdtemp(join(tmpdir(), "cow-http-flow-"));
  try {
    const env = {
      PATH: process.env.PATH,
      LANG: "C",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_TERMINAL_PROMPT: "0",
      GIT_AUTHOR_NAME: "Fixture",
      GIT_AUTHOR_EMAIL: "test@fixture.invalid",
      GIT_COMMITTER_NAME: "Fixture",
      GIT_COMMITTER_EMAIL: "test@fixture.invalid",
      GIT_AUTHOR_DATE: T,
      GIT_COMMITTER_DATE: T,
    };
    const git = (args: string[], input?: string) =>
      execFileSync("git", args, { cwd: root, env, encoding: "utf8", input }).trim();
    git(["init", "--bare", "--initial-branch=main", "--object-format=sha1", "--quiet"]);
    const tree = (content: string) => {
      const blob = git(["hash-object", "-w", "--stdin"], content);
      return git(["mktree"], `100644 blob ${blob}\texport.txt\n`);
    };
    const base = git(["commit-tree", tree("not yet saved\n"), "-m", "Initial fixture"]);
    const head = git(["commit-tree", tree("export saved\n"), "-p", base, "-m", "Fixture change"]);
    git(["update-ref", "refs/heads/main", base]);
    git(["update-ref", `refs/heads/${REF}`, head]);
    return {
      repo: new LocalGitRepoHost({ repos: { [REPO]: root } }),
      head,
      base,
      read: (ref: string) => git(["show", `${ref}:export.txt`]),
      close: () => rm(root, { recursive: true, force: true }),
    };
  } catch (error) {
    await rm(root, { recursive: true, force: true });
    throw error;
  }
}

it("drives a read Worker and owner-approved fixture PR through authenticated HTTP and durable events", async () => {
  const fixture = await localFixture();
  const outbound = vi.spyOn(fixture.repo, "openPullRequest");
  const merge = vi.spyOn(fixture.repo, "mergePullRequest");
  const request = {
    repo: REPO,
    head: REF,
    base: "main",
    title: "Export fixture",
    body: "This branch contains the prepared test fixture.",
  };
  const coordinator = scriptedModel(
    [
      (prompt) => ({
        calls: [
          {
            name: "thread_open",
            input: {
              title: "Follow up export",
              goal: "Inspect the export and review the prepared local fixture.",
              citeMessageIds: [aliasNear(prompt, /New event:\\n\[(m_\d+)\]/)],
            },
          },
        ],
      }),
      { text: "Opened." },
      {
        calls: [
          {
            name: "chat_reply",
            input: { text: "The inspected fixture PR was merged after approval." },
          },
        ],
      },
      { text: "Complete." },
    ],
    "flow-coordinator",
  );
  const orchestrator = scriptedModel(
    [
      {
        calls: [
          {
            name: "issue_save",
            input: {
              title: "Inspect export",
              spec: { allowedPaths: ["export.txt"], checkProfile: "default" },
            },
          },
        ],
      },
      (prompt) => ({
        calls: [
          {
            name: "worker_call",
            input: {
              issueId: aliasNear(prompt, /(i_\d+)/),
              role: "explore",
              directive: "Read export.txt without modifying it.",
              reason: "This inspection does not need writes.",
            },
          },
        ],
      }),
      { text: "Waiting for the inspection." },
      (prompt) => ({
        calls: [
          {
            name: "board_query",
            input: {
              filter: {
                kind: "issue",
                issue: aliasNear(prompt, /issueId[^a-zA-Z0-9_]+(i_\d+)/),
                sessionId: aliasNear(prompt, /sessionId[^a-zA-Z0-9_]+(s_\d+)/),
              },
            },
          },
        ],
      }),
      { text: "Read the Worker outcome; await the owner's repository review request." },
      {
        calls: [
          { name: "pr_open", input: { ...request, body: SECRET } },
          { name: "pr_open", input: { ...request, repo: "unrelated/project" } },
        ],
      },
      { calls: [{ name: "pr_open", input: request }] },
      (prompt) => ({
        calls: [
          {
            name: "pr_link_issue",
            input: {
              issueId: aliasNear(prompt, /(i_\d+)/),
              repo: REPO,
              pr: 1,
              relation: "contributes",
            },
          },
        ],
      }),
      {
        calls: [
          {
            name: "decision_request",
            input: {
              question: "Merge the prepared fixture?",
              options: [
                { label: "Merge", consequence: "Merge the pinned fixture branch.", executes: true },
                { label: "Wait", consequence: "Keep the branch open." },
              ],
              recommended: 0,
              action: {
                type: "pr.merge",
                repo: REPO,
                pr: 1,
                headSha: fixture.head,
                method: "squash",
              },
            },
          },
        ],
      },
      (prompt) => ({
        calls: [{ name: "decision_execute", input: { decisionId: aliasNear(prompt, /(d_\d+)/) } }],
      }),
      { text: "Waiting for owner approval." },
      (prompt) => ({
        calls: [{ name: "decision_execute", input: { decisionId: aliasNear(prompt, /(d_\d+)/) } }],
      }),
      {
        calls: [
          {
            name: "report",
            input: {
              outcome: "result",
              summary: "Inspected the export and merged the prepared local fixture after approval.",
              outputs: [],
            },
          },
        ],
      },
      { text: "Reported." },
    ],
    "flow-orchestrator",
  );
  const worker = scriptedModel(
    [
      { calls: [{ name: "read_file", input: { path: "export.txt" } }] },
      { text: JSON.stringify({ status: "done", summary: "Inspected export.txt." }) },
    ],
    "flow-worker",
  );
  const workspace: WorkerWorkspace = {
    prepare: vi.fn(async ({ branch, baseRef }) => {
      expect(branch).toBeNull();
      expect(baseRef).toBe("main");
      return { head: fixture.base };
    }),
    discardPreparation: vi.fn(async () => undefined),
    call: vi.fn(async (_id, tool, input) => {
      expect(tool).toBe("read_file");
      expect(input).toMatchObject({ path: "export.txt" });
      return { text: fixture.read("main") };
    }),
    stopAll: vi.fn(async () => ({ stopped: 0 })),
  };
  let builtin: BuiltinWorkers;
  const gateway: WorkerGateway = {
    start: vi.fn((request) => builtin.start(request)),
    prompt: (id, text) => builtin.prompt(id, text),
  };
  const engine = new Engine({
    databasePath: ":memory:",
    models: {
      coordinator: { model: coordinator.model },
      orchestrator: { model: orchestrator.model },
      worker: { model: worker.model },
    },
    defaults: { coordinator: "coordinator", orchestrator: "orchestrator" },
    repo: fixture.repo,
    workers: gateway,
    clock: new ManualClock(T),
    random: counterRandom(),
  });
  builtin = new BuiltinWorkers({
    board: engine.board,
    log: engine.log,
    ids: engine.ids,
    clock: engine.clock,
    connector: engine.connector,
    workspace,
  });
  try {
    const owner = engine.addPerson({ handle: "owner", displayName: "Test Owner" });
    const project = engine.createProject({
      key: "E2E",
      name: "HTTP fixture",
      ownerId: owner.id,
      settings: { repo: REPO },
    });
    engine.addWorker(
      testRole("explore", { writesBranch: false, defaultModel: "worker", tools: ["read_file"] }),
    );
    const api = createApi(engine, { tokens: [{ token: OWNER, personId: owner.id }] });
    async function get<T>(path: string): Promise<T> {
      const response = await api.request(path, { headers: AUTH });
      expect(response.status).toBe(200);
      return (await response.json()) as T;
    }
    async function post(path: string, body: object) {
      const response = await api.request(path, {
        method: "POST",
        headers: AUTH,
        body: JSON.stringify(body),
      });
      expect(response.status).toBe(201);
    }
    const base = `/api/projects/${project.id}`;
    let resolve = (_sessionId: string) => {};
    const workerDone = new Promise<string>((done) => {
      resolve = done;
    });
    const unsubscribe = engine.log.subscribe(({ line }) => {
      if (line.type !== "session.updated") return;
      const row = line.payload as { sessionId: string; state: { to: string } };
      if (["complete", "error", "canceled", "awaitingInput"].includes(row.state.to))
        resolve(row.sessionId);
    });
    try {
      await post(`${base}/chat`, { text: "Please inspect the export." });
      await engine.idle();
      expect(gateway.start).toHaveBeenCalledTimes(1);
      const session = await workerDone;
      const { session: finished } = await get<{ session: unknown }>(`/api/sessions/${session}`);
      expect(finished).toMatchObject({ state: "complete", branch: null, writes: false });
      const activities = engine.log
        .list({ projectId: project.id, types: ["activity.created"] })
        .map(({ line }) => line.payload)
        .filter((activity) => activity.sessionId === session);
      expect(activities).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ type: "action", action: "read_file" }),
          expect.objectContaining({
            type: "response",
            body: expect.objectContaining({ summary: "Inspected export.txt." }),
          }),
        ]),
      );
      expect(workspace.call).toHaveBeenCalledTimes(1);
    } finally {
      unsubscribe();
    }

    const {
      threads: [thread],
    } = await get<{ threads: { id: string; title: string }[] }>(`${base}/threads`);
    expect(thread).toMatchObject({ title: "Follow up export" });
    if (!thread) throw new Error("No HTTP thread");
    const { issues } = await get<{ issues: unknown[] }>(`${base}/issues`);
    expect(issues).toEqual([
      expect.objectContaining({ title: "Inspect export", threadId: thread.id }),
    ]);

    // Production writer/publish is not available on this main. Start the already
    // implemented local PR/approval path with a separately prepared fixture ref.
    const issue = engine.board.listIssuesOfThread(thread.id)[0];
    if (!issue) throw new Error("No publication fixture issue");
    engine.board.updateIssue(
      issue.id,
      { branch: request.head },
      {
        actor: { kind: "human", id: owner.id },
        trust: "principal",
        threadId: thread.id,
      },
    );
    await post(`/api/threads/${thread.id}/messages`, {
      text: "Review the independently prepared fixture ref.",
    });
    await engine.idle();
    const detail = await get<{ decisions: { id: string; status: string }[] }>(
      `/api/threads/${thread.id}`,
    );
    const [card] = detail.decisions;
    expect(card).toMatchObject({ status: "open" });
    if (!card) throw new Error("No HTTP decision");
    expect(outbound).toHaveBeenCalledExactlyOnceWith({ ...request, draft: true });
    expect(merge).not.toHaveBeenCalled();
    expect(await fixture.repo.branchHead(REPO, "main")).toBe(fixture.base);

    const checks = engine.log.list({ types: ["tool.result"] }).map(({ line }) => line.payload);
    expect(checks).toContainEqual(
      expect.objectContaining({
        tool: "board_query",
        result: {
          ok: true,
          data: {
            status: "complete",
            summary: "Inspected export.txt.",
            questions: [],
            trust: "external",
          },
        },
      }),
    );
    const refused = checks.filter(
      (item) => item.result && (item.result as { ok: boolean }).ok === false,
    );
    expect(refused).toEqual([
      expect.objectContaining({
        tool: "pr_open",
        result: { ok: false, error: expect.objectContaining({ code: "forbidden" }) },
      }),
      expect.objectContaining({
        tool: "pr_open",
        result: { ok: false, error: expect.objectContaining({ code: "forbidden" }) },
      }),
      expect.objectContaining({
        tool: "decision_execute",
        result: { ok: false, error: expect.objectContaining({ code: "forbidden" }) },
      }),
    ]);
    const review = await get(`/api/decisions/${card.id}/merge-review`);
    expect(review).toMatchObject({
      pinnedHeadSha: fixture.head,
      currentHeadSha: fixture.head,
      headChanged: false,
    });
    await post(`/api/decisions/${card.id}/answer`, { chosen: 0 });
    await engine.idle();

    expect(merge).toHaveBeenCalledExactlyOnceWith({
      repo: REPO,
      pr: 1,
      headSha: fixture.head,
      method: "squash",
    });
    expect(fixture.read("main")).toBe("export saved");
    const executed = await get(`/api/threads/${thread.id}`);
    expect(executed).toMatchObject({
      decisions: [{ id: card.id, status: "answered", executedAt: engine.clock.iso() }],
    });
    const log = engine.log.list({ projectId: project.id }).map(({ line }) => line);
    let after = -1;
    for (const type of [
      "message.chat.message",
      "message.thread.open",
      "issue.created",
      "session.created",
      "message.decision.request",
      "message.decision.answer",
      "decision.executed",
      "message.thread.report",
      "message.chat.message",
    ]) {
      const next = log.findIndex((event, i) => i > after && event.type === type);
      expect(next, type).toBeGreaterThan(after);
      after = next;
    }
    const summaryText = "The inspected fixture PR was merged after approval.";
    const summary = log[after];
    const previous = log[after - 1];
    expect(summary).toMatchObject({
      actor: { kind: "coordinator" },
      payload: { body: { text: summaryText } },
    });
    if (!summary || !previous) throw new Error("Expected committed summary and resume cursor.");

    // Coordinator chat is a project event, not an Orchestrator thread message.
    // Resume from the preceding committed event so the next SSE frame is deterministic.
    const response = await api.request(`${base}/events`, {
      headers: { ...AUTH, "Last-Event-ID": previous.id },
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toContain("text/event-stream");
    if (!response.body) throw new Error("Missing project event stream.");
    const reader = response.body.getReader();
    try {
      const decoder = new TextDecoder();
      let buffer = "";
      while (!buffer.includes("\n\n")) {
        const chunk = await reader.read();
        if (chunk.done) throw new Error("Project stream closed before the summary.");
        buffer += decoder.decode(chunk.value, { stream: true });
      }
      const [frame] = buffer.split("\n\n");
      const data = frame?.split("\n").find((line) => line.startsWith("data: "));
      if (!data) throw new Error("Missing data in the project summary event.");
      expect(JSON.parse(data.slice(6))).toMatchObject({
        id: summary.id,
        type: "message.chat.message",
        actor: { kind: "coordinator" },
        payload: { body: { text: summaryText } },
      });
    } finally {
      await reader.cancel();
    }
    const boundaryChecks = log.filter((line) => line.type === "policy.boundary_checked");
    expect(boundaryChecks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          payload: expect.objectContaining({ kind: "pr_body", ok: true }),
        }),
      ]),
    );
    expect(boundaryChecks.every((line) => !JSON.stringify(line).includes(SECRET))).toBe(true);
    for (const actor of [coordinator, orchestrator, worker]) expect(actor.remaining()).toBe(0);
  } finally {
    engine.close();
    await fixture.close();
  }
});
