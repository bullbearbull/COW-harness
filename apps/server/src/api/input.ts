import type { z } from "zod";
import { ToolFailure } from "../tools/errors.js";

// A 100,000-code-unit issue or document body takes at most 600,000 bytes
// with JSON escapes, before the small metadata fields. 2 MiB leaves ample
// headroom for that, for message/ID lists, and for structured settings.
const MAX_JSON_BODY_BYTES = 2 * 1024 * 1024;
const NOT_JSON = "The request body is not JSON.";
const TOO_LARGE = Symbol("oversized API request");

export async function readJson(
  request: Request,
  { maxBytes = MAX_JSON_BODY_BYTES, invalidMessage = NOT_JSON } = {},
): Promise<unknown> {
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  try {
    reader = request.body?.getReader();
    if (!reader) throw new Error("Missing body");
    let data = new Uint8Array();
    let length = 0;
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      const total = length + chunk.value.byteLength;
      if (total > maxBytes) throw TOO_LARGE;
      if (total > data.length) {
        const expanded = new Uint8Array(Math.min(maxBytes, Math.max(total, data.length * 2)));
        expanded.set(data);
        data = expanded;
      }
      data.set(chunk.value, length);
      length = total;
    }
    return JSON.parse(new TextDecoder().decode(data.subarray(0, length)));
  } catch (error) {
    // Cancellation may wait on the underlying source. Reject without draining it.
    void reader?.cancel().catch(() => {});
    if (error === TOO_LARGE)
      throw new ToolFailure("invalid_input", "The request body exceeds the API size limit.");
    throw new ToolFailure("invalid_input", invalidMessage);
  } finally {
    reader?.releaseLock();
  }
}

export function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    const detail = parsed.error.issues
      .slice(0, 5)
      .map((issue) => `${issue.path.join(".") || "body"}: ${issue.message}`)
      .join("; ");
    throw new ToolFailure("invalid_input", `The request does not match: ${detail}.`);
  }
  return parsed.data;
}
