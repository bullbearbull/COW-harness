import type { RoleId, RoleSpec } from "@cow-harness/protocol";
import { MockLanguageModelV4 } from "ai/test";
import { ManualClock } from "../src/clock.js";
import { Engine, type EngineOptions } from "../src/engine.js";
import {
  type PullRequestOpened,
  type RepoHost,
  type WorkerGateway,
  type WorkerStart,
  WorkerStartRejected,
} from "../src/ports.js";
import type { ToolCall } from "../src/tools/runner.js";

type GenerateResult = Awaited<ReturnType<MockLanguageModelV4["doGenerate"]>>;

export interface ScriptedCall {
  name: string;
  input: Record<string, unknown>;
}

/** One model reply: tool calls, or a final text when there are none. */
export type Step =
  | { calls: ScriptedCall[]; text?: string }
  | { text: string }
  | ((prompt: string) => { calls: ScriptedCall[] } | { text: string });

const USAGE = {
  inputTokens: { total: 10, noCache: 10, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 5, text: 5, reasoning: undefined },
};

/**
 * A model that answers from a script, step by step across moves, and keeps the
 * prompts it saw. When the script runs out it answers with a short text.
 */
export function scriptedModel(steps: Step[], modelId = "scripted") {
  const queue = [...steps];
  const prompts: string[] = [];
  let calls = 0;
  const model = new MockLanguageModelV4({
    provider: "test",
    modelId,
    doGenerate: async (options): Promise<GenerateResult> => {
      const prompt = JSON.stringify(options.prompt);
      prompts.push(prompt);
      const next = queue.shift() ?? { text: "Nothing more to do." };
      const step = typeof next === "function" ? next(prompt) : next;
      if ("calls" in step && step.calls.length > 0) {
        return {
          content: step.calls.map((call) => {
            calls += 1;
            return {
              type: "tool-call" as const,
              toolCallId: `call_${modelId}_${calls}`,
              toolName: call.name,
              input: JSON.stringify(call.input),
            };
          }),
          finishReason: { unified: "tool-calls", raw: undefined },
          usage: USAGE,
          warnings: [],
        };
      }
      return {
        content: [{ type: "text", text: "text" in step ? (step.text ?? "") : "" }],
        finishReason: { unified: "stop", raw: undefined },
        usage: USAGE,
        warnings: [],
      };
    },
  });
  return { model, prompts, remaining: () => queue.length };
}

/** The first alias of a kind that the prompt shows next to a marker. */
export function aliasNear(prompt: string, pattern: RegExp): string {
  const match = pattern.exec(prompt);
  if (match?.[1] === undefined) throw new Error(`no alias for ${pattern} in prompt`);
  return match[1];
}

export class FakeWorkers implements WorkerGateway {
  readonly started: WorkerStart[] = [];
  readonly prompted: { sessionId: string; text: string }[] = [];
  failNext = false;

  async start(request: WorkerStart): Promise<void> {
    if (this.failNext) {
      this.failNext = false;
      throw new WorkerStartRejected();
    }
    this.started.push(request);
  }

  async prompt(sessionId: string, text: string): Promise<void> {
    this.prompted.push({ sessionId, text });
  }
}

export class FakeRepo implements RepoHost {
  readonly supportsDraftPullRequests = true;
  readonly opened: Parameters<RepoHost["openPullRequest"]>[0][] = [];
  readonly merged: Parameters<RepoHost["mergePullRequest"]>[0][] = [];
  readonly deleted: Parameters<RepoHost["deleteBranch"]>[0][] = [];
  readonly heads = new Map<string, string>();
  readonly branches = new Map<string, string>();

  async openPullRequest(
    input: Parameters<RepoHost["openPullRequest"]>[0],
  ): Promise<PullRequestOpened> {
    this.opened.push(input);
    const number = this.opened.length;
    const headSha = (await this.branchHead(input.repo, input.head)) ?? "a".repeat(40);
    this.heads.set(`${input.repo}#${number}`, headSha);
    return {
      number,
      url: `https://example.test/${input.repo}/pull/${number}`,
      headSha,
      ...(input.draft ? { draft: true } : {}),
    };
  }

  async pullRequestHead(repo: string, pr: number): Promise<string> {
    const head = this.heads.get(`${repo}#${pr}`);
    if (head === undefined) throw new Error("no such pull request");
    return head;
  }

  async pullRequestMergeResult(
    _repo: string,
    _pr: number,
  ): ReturnType<RepoHost["pullRequestMergeResult"]> {
    return null;
  }

  async pullRequestDiff(repo: string, pr: number): ReturnType<RepoHost["pullRequestDiff"]> {
    return {
      headSha: await this.pullRequestHead(repo, pr),
      baseSha: "c".repeat(40),
      files: [],
      truncated: false,
    };
  }

  async mergePullRequest(input: Parameters<RepoHost["mergePullRequest"]>[0]) {
    this.merged.push(input);
    return { sha: "b".repeat(40) };
  }

  async branchHead(repo: string, branch: string): Promise<string | null> {
    return this.branches.get(`${repo}:${branch}`) ?? null;
  }

  async deleteBranch(input: Parameters<RepoHost["deleteBranch"]>[0]): Promise<void> {
    this.deleted.push(input);
  }
  async compareBranches(
    _repo: string,
    _base: string,
    _head: string,
  ): ReturnType<RepoHost["compareBranches"]> {
    return {
      baseSha: "b".repeat(40),
      headSha: "a".repeat(40),
      mergeBaseSha: "b".repeat(40),
      aheadBy: 0,
      behindBy: 0,
      files: [],
      commits: [],
      filesTruncated: false,
      commitsTruncated: false,
    };
  }

  async pullRequestIdentity(repo: string, pr: number): ReturnType<RepoHost["pullRequestIdentity"]> {
    const input = this.opened[pr - 1];
    return {
      number: pr,
      url: `https://example.test/${repo}/pull/${pr}`,
      state: "open",
      headRepo: repo,
      baseRef: input?.base ?? "main",
      headRef: input?.head ?? "fixture",
      headSha: await this.pullRequestHead(repo, pr),
    };
  }

  async pullRequestStatus(repo: string, pr: number): ReturnType<RepoHost["pullRequestStatus"]> {
    const input = this.opened[pr - 1];
    return fakePullStatus(repo, pr, {
      headSha: await this.pullRequestHead(repo, pr),
      ...(input === undefined ? {} : { baseRef: input.base, headRef: input.head }),
    });
  }
}

export function fakePullStatus(
  repo: string,
  pr: number,
  patch: Partial<Awaited<ReturnType<RepoHost["pullRequestStatus"]>>>,
): Awaited<ReturnType<RepoHost["pullRequestStatus"]>> {
  return {
    number: pr,
    url: `https://example.test/${repo}/pull/${pr}`,
    state: "open",
    baseRef: "main",
    headRef: "fixture",
    headRepo: repo,
    headSha: "a".repeat(40),
    mergeable: true,
    checks: [],
    reviews: [],
    reviewComments: [],
    ...patch,
  };
}

/** A role's settings for tests (04 §1). Only the worker role writes to a branch. */
export function testRole(id: RoleId, overrides: Partial<RoleSpec> = {}): RoleSpec {
  return {
    id,
    displayName: `Test ${id}`,
    defaultModel: "test-model",
    fallbackModels: ["test-model-small"],
    effort: { default: "medium", allowed: ["low", "medium", "high"] },
    tools: [],
    writesBranch: id === "worker",
    limits: { maxRunMinutes: 30, maxSteps: 20, maxConcurrent: 2 },
    rules: "Change only what the issue asks for.",
    ...overrides,
  };
}

/** A fixed random source so that ids are repeatable. */
export function counterRandom() {
  let n = 0;
  return (bytes: number) => {
    n += 1;
    const out = new Uint8Array(bytes);
    out[bytes - 1] = n & 0xff;
    out[bytes - 2] = (n >> 8) & 0xff;
    return out;
  };
}

export interface Setup {
  engine: Engine;
  clock: ManualClock;
  workers: FakeWorkers;
  repo: FakeRepo;
  ownerId: string;
  projectId: string;
  workerId: string;
}

export function setup(options: Partial<EngineOptions> = {}): Setup {
  const clock = new ManualClock("2026-12-04T06:00:00Z");
  const workers = new FakeWorkers();
  const repo = new FakeRepo();
  const quiet = scriptedModel([]).model;
  const engine = new Engine({
    databasePath: ":memory:",
    models: {
      coordinator: { model: quiet },
      orchestrator: { model: quiet },
      "test-model": { model: quiet },
      "test-model-small": { model: quiet },
    },
    defaults: { coordinator: "coordinator", orchestrator: "orchestrator" },
    workers,
    repo,
    clock,
    random: counterRandom(),
    ...options,
  });
  const owner = engine.addPerson({ handle: "jane", displayName: "Jane Roe" });
  const project = engine.createProject({
    key: "APP",
    name: "Example App",
    ownerId: owner.id,
    settings: { repo: "acme/app" },
  });
  const worker = engine.addWorker(testRole("worker"));
  return {
    engine,
    clock,
    workers,
    repo,
    ownerId: owner.id,
    projectId: project.id,
    workerId: worker.id,
  };
}

/** The Coordinator's call context in a project. */
export function coordinatorCall(s: Setup, triggerEventId: string): Omit<ToolCall, "callEventId"> {
  const project = s.engine.board.getProject(s.projectId);
  if (project === undefined) throw new Error("no project");
  return {
    agent: { kind: "coordinator", id: project.coordinatorId },
    layer: "coordinator",
    projectId: s.projectId,
    threadId: null,
    triggerEventId,
  };
}

/** Opens a thread through the Coordinator's tool and returns the Orchestrator's call context. */
export async function openThread(s: Setup, text = "Please fix the export button.") {
  const chat = s.engine.postChat(s.projectId, s.ownerId, text);
  const result = await s.engine.tools.run(
    coordinatorCall(s, chat.id),
    "thread_open",
    { title: "Fix export", goal: "Export works and has a test.", citeMessageIds: [chat.id] },
    "call_open",
  );
  if (!result.ok) throw new Error(result.error.message);
  const threadId = (result.data as { threadId: string }).threadId;
  const thread = s.engine.board.getThread(threadId);
  if (thread === undefined) throw new Error("no thread");
  await s.engine.idle();
  const call: Omit<ToolCall, "callEventId"> = {
    agent: { kind: "orchestrator", id: thread.orchestratorId },
    layer: "orchestrator",
    projectId: s.projectId,
    threadId,
    triggerEventId: thread.openEventId,
  };
  return { chat, thread, call };
}

/** Records the same-thread PR association for tests of later merge stages. */
export function linkMergeFixture(
  s: Setup,
  threadId: string,
  repo: string,
  pr: number,
  headSha: string,
  relation: "closes" | "contributes" = "contributes",
) {
  const meta = {
    projectId: s.projectId,
    threadId,
    actor: { kind: "human" as const, id: s.ownerId },
    trust: "principal" as const,
  };
  const issue = s.engine.board.createIssue(
    { projectId: s.projectId, threadId, title: "Merge fixture" },
    meta,
  );
  const { url } = fakePullStatus(repo, pr, {});
  return s.engine.board.linkPull(
    { issueId: issue.id, repo, pr, url, relation, state: "open", headSha },
    meta,
  );
}

/** Runs a tool and returns its data, failing the test on an error result. */
export async function ok(
  s: Setup,
  call: Omit<ToolCall, "callEventId">,
  tool: string,
  input: unknown,
): Promise<Record<string, unknown>> {
  const result = await s.engine.tools.run(call, tool, input, `call_${tool}`);
  if (!result.ok) throw new Error(`${tool}: ${result.error.code} ${result.error.message}`);
  return result.data as Record<string, unknown>;
}

/** Runs a tool and returns its error. */
export async function fails(
  s: Setup,
  call: Omit<ToolCall, "callEventId">,
  tool: string,
  input: unknown,
) {
  const result = await s.engine.tools.run(call, tool, input, `call_${tool}`);
  if (result.ok) throw new Error(`${tool} unexpectedly succeeded`);
  return result.error;
}

export function stopProjectBudget(engine: Engine, projectId: string) {
  engine.log.appendModelTurn({
    projectId,
    threadId: null,
    actor: { kind: "coordinator", id: engine.system.id },
    trust: "relay",
    payload: { costUsd: 1 },
  });
  const db = engine.database.sqlite;
  db.prepare(
    "INSERT INTO project_budget_stop SELECT ?, MAX(seq), 'hard', ?, NULL, '{}', '{}' FROM event WHERE project_id=? AND type='model.turn'",
  ).run(projectId, engine.clock.iso(), projectId);
}
