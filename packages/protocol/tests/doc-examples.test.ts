import { describe, expect, it } from "vitest";

import { jsonBlocks, readDesignDoc } from "./doc-examples.js";

// The helpers are shared by the other tests; this file guards them.
describe("doc example extraction", () => {
  it("finds fenced json blocks in 03 and 06", () => {
    expect(jsonBlocks("03-protocol.md")).toHaveLength(1);
    expect(jsonBlocks("06-transcripts.md")).toHaveLength(2);
  });

  it("reads docs from the repository", () => {
    expect(readDesignDoc("03-protocol.md")).toContain("## 7. 예: 스레드를 여는 메시지");
  });
});
