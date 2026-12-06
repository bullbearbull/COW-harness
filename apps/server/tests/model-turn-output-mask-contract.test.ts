import { generateText } from "ai";
import { expect, it } from "vitest";
import { ManualClock } from "../src/clock.js";
import { ModelConnector } from "../src/models/connector.js";
import { exactCredentialMask } from "../src/redaction.js";
import { openThread, scriptedModel, setup } from "./helpers.js";

const fixtureToken = `ghp_${"x".repeat(36)}`;
const fixtureProviderCredential = "violet motif fixture";
const text = `Draft ready. ${fixtureToken} and ${fixtureProviderCredential}. Review remains open.`;
const safeText = "Draft ready. <SECRET> and <SECRET>. Review remains open.";

it("masks generic and per-model credentials when persisting model.turn output", async () => {
  const { model } = scriptedModel([{ text }]);
  const s = setup({
    models: {
      coordinator: { model: scriptedModel([]).model },
      orchestrator: { model, maskCredential: exactCredentialMask(fixtureProviderCredential) },
    },
  });
  try {
    const { thread } = await openThread(s);
    const turns = s.engine.log.list({ types: ["model.turn"], threadId: thread.id });
    expect(turns.map(({ line }) => line.payload.text)).toEqual([safeText]);
  } finally {
    await s.engine.close();
  }
});

it("keeps the SDK result unchanged while masking recorded model text without a configured key", async () => {
  const { model } = scriptedModel([{ text }]);
  const connector = new ModelConnector(
    { fixture: { model } },
    new ManualClock("2026-12-04T06:00:00Z"),
  );
  const recorded: (string | undefined)[] = [];
  let rawText: string | undefined;
  await connector.run({
    role: "orchestrator",
    model: "fixture",
    effort: null,
    system: "Return the fixture.",
    prompt: "Show the fixture.",
    tools: {},
    maxSteps: 1,
    workerGenerate: async (options) => {
      const result = await generateText(options);
      rawText = result.text;
      return result;
    },
    record: (record) => recorded.push("step" in record ? record.text : undefined),
  });
  expect(rawText).toBe(text);
  expect(recorded).toEqual([
    `Draft ready. <SECRET> and ${fixtureProviderCredential}. Review remains open.`,
  ]);
});
