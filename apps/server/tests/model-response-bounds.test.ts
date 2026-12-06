import { readFileSync } from "node:fs";
import { generateText, streamText } from "ai";
import { describe, expect, it, vi } from "vitest";
import { describeError } from "../src/models/connector.js";
import { ModelConfig, modelCatalog } from "../src/models/providers.js";

const MiB = 1024 * 1024;
const encode = (text: string) => new TextEncoder().encode(text);
const PAYLOAD = JSON.parse(
  readFileSync(new URL("../../../fixtures/providers/zai/responses.json", import.meta.url), "utf8"),
) as { openai: { text: unknown; stream: Record<string, unknown>[] } };

function responseFixture(chunks: readonly Uint8Array[], type: string | undefined, fail?: Error) {
  let reads = 0;
  const cancel = vi.fn();
  const response = new Response(
    new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          const bytes = chunks[reads++];
          if (bytes !== undefined) controller.enqueue(bytes);
          else if (fail !== undefined) controller.error(fail);
          else controller.close();
        },
        cancel,
      },
      { highWaterMark: 0 },
    ),
    type === undefined ? undefined : { headers: { "content-type": type } },
  );
  const config = ModelConfig.parse({
    provider: "openai-compatible",
    model: "fixture",
    baseURL: "http://127.0.0.1:8765",
  });
  const model = modelCatalog({ fixture: config }, { env: {}, fetch: async () => response }).fixture
    ?.model;
  if (!model) throw new Error("Missing fixture model.");
  return { model, cancel, reads: () => reads };
}

function opts(fixture: ReturnType<typeof responseFixture>) {
  return { model: fixture.model, prompt: "Check response framing.", maxRetries: 0 };
}

async function streamFailure(f: ReturnType<typeof responseFixture>) {
  const error = await streamText(opts(f)).text.then(
    () => undefined,
    (failure: unknown) => failure,
  );
  expect(error).toBeInstanceOf(Error);
  return describeError(error);
}

describe("model provider decoded response bounds", () => {
  it("cancels large success JSON before reading its tail", async () => {
    const space = new Uint8Array(MiB).fill(32);
    const fixture = responseFixture(
      [...Array<Uint8Array>(17).fill(space), encode(JSON.stringify(PAYLOAD.openai.text))],
      "text/event-stream", // A non-stream request still has the JSON cap.
    );
    await expect(generateText(opts(fixture))).rejects.toThrow();
    expect(fixture.reads()).toBe(17);
    expect(fixture.cancel).toHaveBeenCalledOnce();
  });

  it.each([undefined, "application/octet-stream"])(
    "uses the request mode for a long stream with response type %s",
    async (type) => {
      const comment = encode(`:${" ".repeat(MiB - 2)}\n`);
      const payload = PAYLOAD.openai.stream
        .map((event) => `data: ${JSON.stringify(event)}\n\n`)
        .join("");
      const fixture = responseFixture(
        [...Array<Uint8Array>(17).fill(comment), encode(`${payload}data: [DONE]\n\n`)],
        type,
      );
      await expect(streamText(opts(fixture)).text).resolves.toBe("Stream works.");
      expect(fixture.cancel).not.toHaveBeenCalled();
    },
  );

  it.each([undefined, "application/octet-stream"])(
    "limits an SSE line across chunks with response type %s",
    async (type) => {
      const unit = new Uint8Array(MiB).fill(32);
      const fixture = responseFixture([encode(":"), unit, unit, unit], type);
      const interrupted = responseFixture(
        [],
        "text/event-stream",
        new TypeError("Fixture body interrupted."),
      );
      const failure = await streamFailure(fixture);
      expect(failure.errorKind).toBe((await streamFailure(interrupted)).errorKind);
      expect(fixture.reads()).toBe(3);
      expect(fixture.cancel).toHaveBeenCalledOnce();
    },
  );

  it("cancels an SSE response at its total cap even though each line fits", async () => {
    const comment = encode(`:${" ".repeat(MiB - 2)}\n`);
    const fixture = responseFixture(Array<Uint8Array>(66).fill(comment), "text/event-stream");
    await streamFailure(fixture);
    expect(fixture.reads()).toBe(65);
    expect(fixture.cancel).toHaveBeenCalledOnce();
  });

  it("keeps valid SSE framing, split CRLF boundaries and generated text", async () => {
    const comment = encode(`:${" ".repeat(MiB - 2)}\r\n`);
    const payload = PAYLOAD.openai.stream
      .map((event) => `data: ${JSON.stringify(event)}\r\n\r\n`)
      .join("");
    const events = encode(`${payload}data: [DONE]\r\n\r\n`);
    const fixture = responseFixture(
      [
        comment.subarray(0, comment.length - 1),
        comment.subarray(comment.length - 1),
        comment,
        comment,
        events.subarray(0, 15),
        events.subarray(15),
      ],
      "text/event-stream; charset=utf-8",
    );
    await expect(streamText(opts(fixture)).text).resolves.toBe("Stream works.");
  });
});
