import { describe, expect, it } from "vitest";
import { createSseParser, type SseMessage } from "../src/api/sse";

describe("createSseParser", () => {
  it("combines data lines and preserves id and event", () => {
    const messages: SseMessage[] = [];
    const parser = createSseParser((message) => messages.push(message));
    parser.push("id: id-1\nevent: chat\ndata: first\ndata: second\n\n");
    expect(messages).toEqual([{ id: "id-1", event: "chat", data: "first\nsecond" }]);
  });

  it("ignores comments and retry and supports CRLF across chunks", () => {
    const messages: SseMessage[] = [];
    const parser = createSseParser((message) => messages.push(message));
    parser.push(": keep-alive\r");
    parser.push("\nretry: 50\r\n\r\nid: r1\r\nda");
    parser.push("ta: content\r\n\r");
    parser.push("\n");
    expect(messages).toEqual([{ id: "r1", data: "content" }]);
  });

  it("works with lone CR and does not emit a field-only block", () => {
    const messages: SseMessage[] = [];
    const parser = createSseParser((message) => messages.push(message));
    parser.push("id: empty\rre");
    parser.push("try: 4\r\rdata: complete\r\r");
    expect(messages).toEqual([{ data: "complete" }]);
  });
});
