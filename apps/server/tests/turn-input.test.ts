import { createHash } from "node:crypto";
import { generateText, jsonSchema, tool } from "ai";
import { describe, expect, it } from "vitest";
import { ManualClock } from "../src/clock.js";
import { ModelConnector, type ModelRecord } from "../src/models/connector.js";
import { turnInputSnapshot } from "../src/models/turn-input.js";
import { scriptedModel, setup } from "./helpers.js";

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
    const records: ModelRecord[] = [];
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
        storeInput: (input) => {
          s.engine.log.storeModelTurnInput(input);
          inputs.push(input.json);
        },
        record: (record) => records.push(record),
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
      s.engine.log.storeModelTurnInput(turnInputSnapshot(snapshot ?? {}, identity));
      s.engine.log.storeModelTurnInput({ sha, json: '{"cannot":"replace"}' });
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
