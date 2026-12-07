import { APICallError } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { describe, expect, it, vi } from "vitest";
import { aliasNear, scriptedModel, setup } from "./helpers.js";

/** A real id anywhere in model input would mean the alias table was skipped (06 §2). */
const REAL_ID = /\b(?:prj|act|thr|iss|cmt|ses|acv|dec|evt)_[0-9A-HJKMNP-TV-Z]{26}\b/;

describe("a request from chat to a Worker", () => {
  it("opens a thread, files an issue and starts a Worker, showing models only aliases", async () => {
    const coordinator = scriptedModel(
      [
        (prompt) => ({
          calls: [
            {
              name: "thread_open",
              input: {
                title: "Fix export",
                goal: "The export button saves the file and has a test.",
                citeMessageIds: [aliasNear(prompt, /New event:\\n\[(m_\d+)\]/)],
              },
            },
          ],
        }),
        { text: "Opened a thread." },
      ],
      "coordinator-model",
    );
    const orchestrator = scriptedModel(
      [
        { calls: [{ name: "issue_save", input: { title: "Export button saves nothing" } }] },
        (prompt) => ({
          calls: [
            {
              name: "worker_call",
              input: {
                issueId: aliasNear(prompt, /(i_\d+)/),
                role: aliasNear(prompt, /a_\d+ @(worker) \S+ \S+ model=test-model /),
                directive: "Make the export button save the file, with a test.",
                branchSlug: "fix-export",
                reason: "It writes code.",
              },
            },
          ],
        }),
        { calls: [{ name: "thread_reply", input: { text: "A Worker is on it." } }] },
        { text: "Waiting for the Worker." },
      ],
      "orchestrator-model",
    );
    const s = setup({
      models: {
        coordinator: { model: coordinator.model },
        orchestrator: { model: orchestrator.model, price: { inputPerMTok: 3, outputPerMTok: 15 } },
        "test-model": { model: scriptedModel([]).model },
      },
    });

    const run = vi.spyOn(s.engine.connector, "run");
    const chat = s.engine.postChat(s.projectId, s.ownerId, "The export button does nothing.");
    await s.engine.idle();
    for (const role of ["coordinator", "orchestrator"]) {
      expect(run).toHaveBeenCalledWith(expect.objectContaining({ role, maxSteps: 25 }));
    }
    run.mockRestore();

    const [thread] = s.engine.board.listThreads(s.projectId);
    if (thread === undefined) throw new Error("no thread");
    expect(thread.title).toBe("Fix export");
    expect(s.engine.log.get(thread.openEventId)?.line.payload).toMatchObject({
      cites: [{ messageId: chat.id, text: "The export button does nothing." }],
    });

    const [issue] = s.engine.board.listIssuesOfThread(thread.id);
    expect(issue).toMatchObject({
      title: "Export button saves nothing",
      branch: "cow/fix-export",
      delegateId: s.workerId,
    });
    expect(s.workers.started).toEqual([
      expect.objectContaining({
        issueId: issue?.id,
        workerId: s.workerId,
        branch: "cow/fix-export",
      }),
    ]);
    const replies = s.engine.log.list({ threadId: thread.id, types: ["message.thread.message"] });
    expect(
      replies.map((stored) => (stored.line.payload as { body: { text: string } }).body.text),
    ).toEqual(["A Worker is on it."]);

    // Every model call is recorded with references, provider, tokens and cost; prompts are not stored.
    const turns = s.engine.log.list({ types: ["model.turn"] }).map((stored) => stored.line.payload);
    expect(turns).toHaveLength(6);
    const first = turns.find((turn) => turn.role === "coordinator" && turn.step === 0);
    expect(first).toMatchObject({
      role: "coordinator",
      provider: "test",
      model: "coordinator-model",
      refs: { prompt: "coordinator.v2", trigger: chat.id },
      costUsd: null,
    });
    const orchestratorTurns = turns.filter((turn) => turn.role === "orchestrator");
    expect(orchestratorTurns).toHaveLength(4);
    for (const turn of orchestratorTurns) expect(turn).toMatchObject({ costUsd: 0.000105 });
    for (const turn of turns) expect(JSON.stringify(turn)).not.toContain("does nothing");

    expect(coordinator.remaining()).toBe(0);
    expect(orchestrator.remaining()).toBe(0);
    for (const prompt of [...coordinator.prompts, ...orchestrator.prompts]) {
      expect(prompt).not.toMatch(REAL_ID);
    }
  });
});

describe("routing", () => {
  it("stops agents that keep waking each other", async () => {
    // Each move makes one tool call and then stops (a tool result in the prompt means the call was made).
    const forever = (prompt: string) =>
      prompt.includes("thread.report") && !prompt.includes("tool-result")
        ? {
            calls: [
              {
                name: "thread_note",
                input: { threadId: aliasNear(prompt, /(t_\d+)/), text: "Any news?" },
              },
            ],
          }
        : { text: "Nothing to do." };
    const coordinator = scriptedModel(Array.from({ length: 40 }, () => forever));
    const orchestrator = scriptedModel(
      Array.from(
        { length: 40 },
        () => (prompt: string) =>
          !prompt.includes("tool-result")
            ? {
                calls: [
                  {
                    name: "report",
                    input: { outcome: "question", summary: "Still on it.", outputs: [] },
                  },
                ],
              }
            : { text: "Waiting." },
      ),
    );
    const s = setup({
      models: {
        coordinator: { model: coordinator.model },
        orchestrator: { model: orchestrator.model },
      },
      maxAgentChain: 4,
    });
    const chat = s.engine.postChat(s.projectId, s.ownerId, "Please look at the export.");
    await s.engine.tools.run(
      {
        agent: {
          kind: "coordinator",
          id: s.engine.board.getProject(s.projectId)?.coordinatorId ?? "",
        },
        layer: "coordinator",
        projectId: s.projectId,
        threadId: null,
        triggerEventId: chat.id,
      },
      "thread_open",
      { title: "Export", goal: "Find out what is wrong.", citeMessageIds: [chat.id] },
      "call_open",
    );
    await s.engine.idle();

    const agentMessages = s.engine.log
      .list({ types: ["message.thread.open", "message.thread.note", "message.thread.report"] })
      .map((stored) => stored.line.type);
    // thread.open and then report/note in turn: four agent-started wakes, and
    // the fifth agent message wakes nobody.
    expect(agentMessages).toEqual([
      "message.thread.open",
      "message.thread.report",
      "message.thread.note",
      "message.thread.report",
      "message.thread.note",
    ]);

    // A person's message resets the count.
    s.engine.postChat(s.projectId, s.ownerId, "Any progress?");
    await s.engine.idle();
    const turnsAfter = s.engine.log
      .list({ types: ["model.turn"] })
      .filter(
        (stored) => (stored.line.payload as { refs: { trigger: string } }).refs.trigger !== chat.id,
      );
    expect(turnsAfter.length).toBeGreaterThan(0);
  });

  it("records a failed model call and keeps serving later moves", async () => {
    let calls = 0;
    const broken = new MockLanguageModelV4({
      provider: "local.chat",
      modelId: "small",
      doGenerate: async () => {
        calls += 1;
        throw new APICallError({
          message: "model server overloaded",
          url: "http://localhost:8000/v1/chat/completions",
          requestBodyValues: {},
          statusCode: 503,
          isRetryable: false,
        });
      },
    });
    const s = setup({
      models: { coordinator: { model: broken }, orchestrator: { model: broken } },
    });
    s.engine.postChat(s.projectId, s.ownerId, "One.");
    s.engine.postChat(s.projectId, s.ownerId, "Two.");
    await s.engine.idle();

    expect(calls).toBe(2);
    const turns = s.engine.log.list({ types: ["model.turn"] }).map((stored) => stored.line.payload);
    expect(turns).toEqual([
      expect.objectContaining({
        role: "coordinator",
        provider: "local.chat",
        model: "small",
        errorKind: "provider",
        statusCode: 503,
      }),
      expect.objectContaining({ errorKind: "provider" }),
    ]);
  });
});
