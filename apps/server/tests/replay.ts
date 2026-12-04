import { readFileSync } from "node:fs";
import { expect } from "vitest";

export type RecordedReply = "text" | "toolCall" | "afterTool" | "rateLimit" | "models";

export interface ReplayStep {
  path: string;
  headerNames?: readonly string[];
  reply: RecordedReply;
  model?: string;
  tools?: readonly string[];
  effort?: string;
  toolResult?: string;
}

/** Repeat generated provider responses without contacting the provider or inspecting key values. */
export function replayFetch(adapterId: string, steps: readonly ReplayStep[]) {
  const fixtures = JSON.parse(
    readFileSync(
      new URL(`../../../fixtures/providers/${adapterId}/responses.json`, import.meta.url),
      "utf8",
    ),
  ) as Record<RecordedReply, unknown>;
  let cursor = 0;
  const mockFetch: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    const step = steps[cursor++];
    if (step === undefined) throw new Error("Unexpected request after the final replay step.");
    const anthropic = adapterId === "anthropic";
    expect(new URL(request.url).pathname).toBe(step.path);
    expect(request.method).toBe(step.reply === "models" ? "GET" : "POST");
    for (const name of step.headerNames ?? []) {
      expect(request.headers.has(name), `Missing header: ${name}`).toBe(true);
    }
    for (const auth of ["authorization", "x-api-key"]) {
      if (!step.headerNames?.includes(auth)) expect(request.headers.has(auth)).toBe(false);
    }

    if (step.reply !== "models") {
      expect(request.headers.has("content-type")).toBe(true);
      const body = (await request.json()) as {
        model: string;
        messages: unknown[];
        tools?: { name?: string; function?: { name: string } }[];
        reasoning_effort?: string;
        output_config?: { effort?: string };
      };
      expect(body.model).toBe(step.model);
      if (step.tools === undefined) expect(body.tools).toBeUndefined();
      else expect(body.tools?.map((tool) => tool.function?.name ?? tool.name)).toEqual(step.tools);

      const actualEffort = anthropic ? body.output_config?.effort : body.reasoning_effort;
      expect(actualEffort).toBe(step.effort);
      if (step.toolResult !== undefined) {
        if (anthropic) {
          expect(body.messages).toEqual(
            expect.arrayContaining([
              expect.objectContaining({
                role: "user",
                content: expect.arrayContaining([
                  expect.objectContaining({
                    type: "tool_result",
                    tool_use_id: "toolu_fixture_1",
                    content: expect.stringContaining(step.toolResult),
                  }),
                ]),
              }),
            ]),
          );
        } else {
          expect(body.messages).toEqual(
            expect.arrayContaining([
              expect.objectContaining({
                role: "tool",
                tool_call_id: "call_fixture_1",
                content: expect.stringContaining(step.toolResult),
              }),
            ]),
          );
        }
      }
    }

    return Response.json(fixtures[step.reply], {
      status: step.reply === "rateLimit" ? 429 : 200,
      headers: step.reply === "rateLimit" ? { "Retry-After": "0" } : {},
    });
  };

  return { fetch: mockFetch, assertDone: () => expect(cursor).toBe(steps.length) };
}
