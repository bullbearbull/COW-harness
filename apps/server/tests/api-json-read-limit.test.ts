import { expect, it, vi } from "vitest";
import { readJson } from "../src/api/input.js";

const encode = (text: string) => new TextEncoder().encode(text);

function streamFixture(chunks: Uint8Array[], holdCancellation = false) {
  let next = 0;
  const pull = vi.fn((controller: ReadableStreamDefaultController<Uint8Array>) => {
    const chunk = chunks[next++];
    if (chunk === undefined) controller.close();
    else controller.enqueue(chunk);
  });
  const cancel = vi.fn(() => (holdCancellation ? new Promise<void>(() => {}) : Promise.resolve()));
  const body = new ReadableStream<Uint8Array>({ pull, cancel }, { highWaterMark: 0 });
  const request = new Request("http://localhost/fixture", {
    method: "POST",
    body,
    duplex: "half",
  } as RequestInit);
  return { request, pull, cancel, body };
}

it("reads valid JSON at the exact byte ceiling, including split UTF-8", async () => {
  const data = encode('{"value":"가"}');
  const { request, pull, cancel, body } = streamFixture([data.subarray(0, 11), data.subarray(11)]);
  await expect(readJson(request, { maxBytes: data.byteLength })).resolves.toEqual({ value: "가" });
  expect(pull).toHaveBeenCalledTimes(3);
  expect(cancel).not.toHaveBeenCalled();
  expect(body.locked).toBe(false);
});

it("rejects beyond the byte ceiling without draining or handing JSON off to a consumer", async () => {
  const { request, pull, cancel, body } = streamFixture(
    [encode('{"value":"'), encode("가"), encode('"}')],
    true,
  );
  const save = vi.fn();
  await expect(readJson(request, { maxBytes: 12 }).then(save)).rejects.toMatchObject({
    error: {
      code: "invalid_input",
      message: "The request body exceeds the API size limit.",
      retryable: false,
    },
  });
  expect(pull).toHaveBeenCalledTimes(2);
  expect(cancel).toHaveBeenCalledOnce();
  expect(body.locked).toBe(false);
  expect(save).not.toHaveBeenCalled();
});

it("keeps the original invalid JSON messages for normal-size bodies", async () => {
  const malformed = () => streamFixture([encode("{oops")]).request;
  await expect(readJson(malformed(), { maxBytes: 12 })).rejects.toMatchObject({
    error: { code: "invalid_input", message: "The request body is not JSON." },
  });
  await expect(
    readJson(malformed(), { maxBytes: 12, invalidMessage: "The setup fields are invalid." }),
  ).rejects.toMatchObject({
    error: { code: "invalid_input", message: "The setup fields are invalid." },
  });
});
