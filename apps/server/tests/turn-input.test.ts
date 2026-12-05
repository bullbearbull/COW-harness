import { createHash } from "node:crypto";
import { generateText, jsonSchema, tool } from "ai";
import { describe, expect, it } from "vitest";
import { ManualClock } from "../src/clock.js";
import { MIGRATIONS, migrate } from "../src/db/migrations.js";
import { ModelConnector, type ModelRecord } from "../src/models/connector.js";
import { turnInputSnapshot } from "../src/models/turn-input.js";
import { coordinatorCall, scriptedModel, setup } from "./helpers.js";

const fixtureToken = `ghp_${"a".repeat(36)}`;
const fixtureCredential = "local-low";
const identity = (text: string) => text;

describe("recorded model inputs", () => {
  it("redacts before hashing and preserves keys that collide during redaction", () => {
    const other = `ghp_${"b".repeat(36)}`;
    const first = {
      properties: {
        [fixtureToken]: "first",
        [other]: "second",
      },
      messages: [
        `Look up https://test-user:${fixtureCredential}@fixture.invalid/docs?signature=small#tiny`,
        "Authorization: Basic low",
        "Password=low",
        '{"Authorization":"tiny-header","Cookie":"tiny-cookie"}',
        `https://fixture.invalid/docs/${[...fixtureToken].map((char) => `%${char.charCodeAt(0).toString(16)}`).join("")}`,
      ],
    };
    const mask = (text: string) => text.replaceAll(fixtureCredential, "<SECRET>");
    const a = turnInputSnapshot(first, mask);
    const b = turnInputSnapshot(
      {
        messages: first.messages,
        properties: { [other]: "second", [fixtureToken]: "first" },
      },
      mask,
    );
    expect(a).toEqual(b);
    expect(a.sha).toBe(createHash("sha256").update(a.json).digest("hex"));
    expect(JSON.parse(a.json)).toEqual({
      messages: [
        "Look up https://fixture.invalid/docs",
        "<SECRET>",
        "<SECRET>",
        '{"<SECRET>,"<SECRET>}',
        "https://fixture.invalid/docs/%3CSECRET%3E",
      ],
      properties: { "<SECRET>": "first", "<SECRET>~2": "second" },
    });
    expect(a.json).not.toMatch(/test-user|local-low|signature|tiny|Basic|ghp_|%67%68/);
  });

  it("masks low-entropy credentials selected by key and all unquoted cookie pairs", () => {
    const keys = [
      "aUtH-token",
      "session.id",
      "PASS_WD",
      "private.Key",
      "api KEY",
      "bearerValue",
      "CredentialX",
    ];
    const input = Object.fromEntries(keys.map((key, i) => [key, { opaque: `tiny-${i}` }]));
    const result = turnInputSnapshot(
      {
        input,
        messages: [
          "Cookie: first=one; second=two\r\nAllowed line",
          "Set-Cookie: a=foo; another=bar; Secure",
        ],
      },
      identity,
    );
    expect(JSON.parse(result.json)).toEqual({
      input: Object.fromEntries(keys.map((key) => [key, "<SECRET>"])),
      messages: ["<SECRET>\r\nAllowed line", "<SECRET>"],
    });
  });

  it("preserves numeric token limit configuration without exempting credentials", () => {
    const snapshot = turnInputSnapshot(
      {
        maxOutputTokens: 512,
        "MAX-tokens": 1024,
        maxCompletionTokens: "fake-secret",
        "api KEY": "synthetic",
        accessToken: 1234,
        apiKey: "tiny",
        "access-token": "tiny",
      },
      identity,
    );
    const captured = JSON.parse(snapshot.json);
    expect(captured.maxOutputTokens).toBe(512);
    expect(captured["MAX-tokens"]).toBe(1024);
    expect(captured.maxCompletionTokens).toBe("<SECRET>");
    expect(captured["api KEY"]).toBe("<SECRET>");
    expect(captured.accessToken).toBeUndefined();
    expect(captured.apiKey).toBeUndefined();
    expect(captured["access-token"]).toBeUndefined();
  });

  it("adds snapshots in v15 without replacing an existing v14 audit installation", () => {
    const s = setup();
    try {
      const { sqlite } = s.engine.database;
      const auditKey = () =>
        sqlite.prepare("SELECT key FROM audit_installation WHERE singleton = 1").pluck().get();
      const before = auditKey();
      expect(before).toBeInstanceOf(Buffer);
      sqlite.exec(`
        ALTER TABLE thread DROP COLUMN hidden;
        DROP INDEX event_model_usage_history;
        DROP INDEX event_model_error_history;
        DROP INDEX agent_activity_latest_elicitation;
        DROP TABLE agent_wake;
        DROP TABLE agent_wake_chain;
        DROP INDEX event_wake_tool_call;
        DROP TABLE model_turn_input;
        ALTER TABLE agent_session DROP COLUMN publication_anchor;
        ALTER TABLE external_effect DROP COLUMN attempt;
        ALTER TABLE worker_finish DROP COLUMN publication_refusal;
        ALTER TABLE external_effect DROP COLUMN expected_head;
        PRAGMA user_version = 14;
      `);
      migrate(sqlite);
      expect(sqlite.pragma("user_version", { simple: true })).toBe(MIGRATIONS.length);
      expect(sqlite.prepare("SELECT sha, json FROM model_turn_input").all()).toEqual([]);
      expect(auditKey()).toEqual(before);
    } finally {
      s.engine.close();
    }
  });

  it("preserves a main v15 snapshot when adding publication fields", () => {
    const s = setup();
    try {
      const { sqlite } = s.engine.database;
      sqlite.exec(`
        ALTER TABLE thread DROP COLUMN hidden;
        DROP INDEX event_model_usage_history;
        DROP INDEX event_model_error_history;
        DROP INDEX agent_activity_latest_elicitation;
        DROP TABLE agent_wake;
        DROP TABLE agent_wake_chain;
        DROP INDEX event_wake_tool_call;
        ALTER TABLE agent_session DROP COLUMN publication_anchor;
        ALTER TABLE external_effect DROP COLUMN attempt;
        ALTER TABLE worker_finish DROP COLUMN publication_refusal;
        ALTER TABLE external_effect DROP COLUMN expected_head;
        PRAGMA user_version = 15;
      `);
      const snapshot = { sha: "a".repeat(64), json: '{"messages":[]}' };
      sqlite.prepare("INSERT INTO model_turn_input (sha, json) VALUES (@sha, @json)").run(snapshot);
      migrate(sqlite);
      expect(sqlite.pragma("user_version", { simple: true })).toBe(MIGRATIONS.length);
      expect(sqlite.prepare("SELECT sha, json FROM model_turn_input").all()).toEqual([snapshot]);
      expect(sqlite.prepare("SELECT attempt, expected_head FROM external_effect").all()).toEqual(
        [],
      );
    } finally {
      s.engine.close();
    }
  });

  it("records no orphan on save failure, warns, and leaves the model call intact", async () => {
    const { model } = scriptedModel([{ text: "Still ran" }]);
    const s = setup({ models: { coordinator: { model }, orchestrator: { model } } });
    try {
      s.engine.database.sqlite.exec(`
        CREATE TRIGGER fail_snapshot BEFORE INSERT ON model_turn_input
        BEGIN SELECT RAISE(ABORT, 'private fixture failure'); END;
      `);
      const chat = s.engine.postChat(s.projectId, s.ownerId, "Continue on failure.");
      await s.engine.idle();
      expect(model.doGenerateCalls).toHaveLength(1);
      const events = s.engine.log
        .list({ types: ["model.turn", "model.input_snapshot_warning"] })
        .map(({ line }) => line)
        .filter((line) => line.causedBy === chat.id);
      expect(events.map((line) => line.type)).toEqual([
        "model.input_snapshot_warning",
        "model.turn",
      ]);
      expect(events[0]?.payload).toEqual({});
      expect(events[1]?.payload).toMatchObject({ text: "Still ran" });
      expect(events[1]?.payload).not.toHaveProperty("inputSha");
      expect(s.engine.database.sqlite.prepare("SELECT * FROM model_turn_input").all()).toEqual([]);
    } finally {
      s.engine.close();
    }
  });

  it("rolls back an inserted snapshot when its referring event fails", () => {
    const s = setup();
    try {
      s.engine.database.sqlite.exec(`
        CREATE TRIGGER fail_referring_turn BEFORE INSERT ON event
        WHEN NEW.type = 'model.turn' AND json_extract(NEW.payload, '$.inputSha') IS NOT NULL
        BEGIN SELECT RAISE(ABORT, 'fixture failure'); END;
      `);
      const project = s.engine.board.getProject(s.projectId);
      if (project === undefined) throw new Error("missing fixture project");
      const snapshot = turnInputSnapshot({ fixture: "saved only with the event" }, identity);
      const event = s.engine.log.appendModelTurn(
        {
          projectId: s.projectId,
          threadId: null,
          actor: { kind: "coordinator", id: project.coordinatorId },
          trust: "relay",
          payload: {},
        },
        snapshot,
      );
      expect(event.payload).not.toHaveProperty("inputSha");
      expect(s.engine.log.getModelTurnInput(snapshot.sha)).toBeUndefined();
      expect(s.engine.log.list({ types: ["model.input_snapshot_warning"] })).toHaveLength(1);
    } finally {
      s.engine.close();
    }
  });

  it("does not store a canceled call; masks capture failures and keeps later calls working", async () => {
    const { model } = scriptedModel([{ text: "Completed" }]);
    const controller = new AbortController();
    const connector = new ModelConnector(
      {
        fixture: {
          model,
          maskCredential: (text) => {
            if (text === "capture-failure") throw new Error("private fixture failure");
            return text;
          },
        },
      },
      new ManualClock(0),
    );
    const s = setup();
    try {
      const chat = s.engine.postChat(s.projectId, s.ownerId, "Setup.");
      await s.engine.idle();
      const call = coordinatorCall(s, chat.id);
      const total = () =>
        s.engine.database.sqlite.prepare("SELECT count(*) FROM model_turn_input").pluck().get();
      const count = total();
      await connector.run({
        role: "coordinator",
        model: "fixture",
        effort: null,
        system: "capture-failure",
        prompt: "Fixture",
        tools: {},
        maxSteps: 1,
        captureInput: true,
        record: (entry, snapshot, failed) => {
          expect(failed).toBe(true);
          expect(snapshot).toBeUndefined();
          s.engine.log.appendModelTurn(
            {
              projectId: s.projectId,
              threadId: null,
              actor: call.agent,
              trust: "relay",
              payload: { ...entry },
            },
            snapshot,
            failed,
          );
        },
      });
      expect(total()).toBe(count);
      const { model: aborted } = scriptedModel([]);
      aborted.doGenerate = async () => {
        controller.abort();
        throw new DOMException("Canceled", "AbortError");
      };
      const canceledConnector = new ModelConnector(
        { fixture: { model: aborted } },
        new ManualClock(0),
      );
      await expect(
        canceledConnector.run({
          role: "coordinator",
          model: "fixture",
          effort: null,
          system: "Preview",
          prompt: "Canceled",
          tools: {},
          maxSteps: 1,
          captureInput: true,
          signal: controller.signal,
          workerGenerate: (options) =>
            generateText({ ...options, maxRetries: 0, abortSignal: controller.signal }),
          record: (entry, snapshot, failed) => {
            expect(snapshot).toBeUndefined();
            s.engine.log.appendModelTurn(
              {
                projectId: s.projectId,
                threadId: null,
                actor: call.agent,
                trust: "relay",
                payload: { ...entry },
              },
              snapshot,
              failed,
            );
          },
        }),
      ).rejects.toMatchObject({ name: "AbortError" });
      expect(total()).toBe(count);
    } finally {
      s.engine.close();
    }
  });

  it("records actual prepared messages, system and tool schemas without transport data", async () => {
    const { model } = scriptedModel([
      { calls: [{ name: "echo", input: { value: fixtureToken } }] },
      { text: "Done" },
    ]);
    const connector = new ModelConnector(
      {
        fixture: {
          model,
          effort: true,
          maskCredential: (text) => text.replaceAll(fixtureCredential, "<SECRET>"),
        },
      },
      new ManualClock(0),
    );
    const s = setup();
    const inputs: string[] = [];
    const records: (ModelRecord & { inputSha?: string })[] = [];
    try {
      await connector.run({
        role: "orchestrator",
        model: "fixture",
        effort: "medium",
        system: "System content.",
        prompt: "Original request.",
        tools: {
          echo: tool({
            description: "Returns input text.",
            inputSchema: jsonSchema<{ value: string }>({
              type: "object",
              properties: { value: { type: "string" } },
              required: ["value"],
            }),
            execute: ({ value }) => ({ value, clientSecret: "never-store" }),
          }),
        },
        maxSteps: 2,
        workerGenerate: (options) =>
          generateText({
            ...options,
            headers: { authorization: "opaque-auth-delivery" },
            providerOptions: { test: { private: "omit-transport-secret" } },
            prepareStep: ({ messages, stepNumber }) => ({
              messages: [
                ...messages,
                { role: "user", content: `Prepared step ${stepNumber} ${fixtureCredential}` },
              ],
            }),
          }),
        captureInput: true,
        record: (record, input) => {
          if (input !== undefined) inputs.push(input.json);
          records.push({ ...record, ...(input === undefined ? {} : { inputSha: input.sha }) });
          const project = s.engine.board.getProject(s.projectId);
          if (project === undefined) throw new Error("fixture project missing");
          s.engine.log.appendModelTurn(
            {
              projectId: s.projectId,
              threadId: null,
              actor: { kind: "coordinator", id: project.coordinatorId },
              trust: "relay",
              payload: { ...record },
            },
            input,
          );
        },
      });
      const hashes = records.map((record) => record.inputSha);
      expect(hashes).toHaveLength(2);
      expect(new Set(hashes).size).toBe(2);
      expect(hashes[0]).toMatch(/^[0-9a-f]{64}$/);
      expect(model.doGenerateCalls[0]?.headers?.authorization).toBe("opaque-auth-delivery");
      expect(model.doGenerateCalls[0]?.prompt).toMatchObject([
        { role: "system", content: "System content." },
        { role: "user" },
        { role: "user" },
      ]);
      expect(s.engine.log.getModelTurnInput(hashes[0] ?? "")).toMatchObject({
        messages: [
          { content: "System content." },
          {},
          { content: [{ text: "Prepared step 0 <SECRET>" }] },
        ],
        modelName: "fixture",
        effort: "medium",
        tools: [{ name: "echo", inputSchema: { properties: { value: { type: "string" } } } }],
      });
      expect(inputs[1]).toContain('"role":"tool"');
      expect(inputs[1]).toContain("Prepared step 1");
      expect(inputs.join()).not.toMatch(
        /opaque-auth-delivery|omit-transport-secret|never-store|local-low|ghp_/,
      );
    } finally {
      s.engine.close();
    }
  });

  it("stores one immutable copy and exposes only its hash in the event", async () => {
    const s = setup();
    try {
      const text = "Keep this original request.";
      const posted = s.engine.postChat(s.projectId, s.ownerId, text);
      await s.engine.idle();
      const read = () =>
        s.engine.log.list({ types: ["model.turn"] }).find(({ line }) => line.causedBy === posted.id)
          ?.line;
      const turn = read();
      const sha = String(turn?.payload.inputSha ?? "");
      expect(sha).toMatch(/^[0-9a-f]{64}$/);
      const snapshot = s.engine.log.getModelTurnInput(sha);
      expect(JSON.stringify(snapshot)).toContain(text);
      expect(JSON.stringify(turn)).not.toContain(text);
      const rowCount = () =>
        s.engine.database.sqlite
          .prepare("SELECT count(*) AS n FROM model_turn_input WHERE sha = ?")
          .get(sha);
      const actor = coordinatorCall(s, posted.id).agent;
      const inProject = {
        projectId: s.projectId,
        threadId: null,
        actor,
        trust: "relay" as const,
        payload: {},
      };
      s.engine.log.appendModelTurn(inProject, turnInputSnapshot(snapshot ?? {}, identity));
      s.engine.log.appendModelTurn(inProject, { sha, json: '{"cannot":"replace"}' });
      expect(rowCount()).toEqual({ n: 1 });
      s.engine.postChat(s.projectId, s.ownerId, "Entirely different board state.");
      await s.engine.idle();
      expect(s.engine.log.getModelTurnInput(sha)).toEqual(snapshot);
      expect(read()?.payload.inputSha).toBe(sha);
    } finally {
      s.engine.close();
    }
  });
});
