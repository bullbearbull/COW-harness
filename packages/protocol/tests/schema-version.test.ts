import { describe, expect, it } from "vitest";

import { PROTOCOL_SCHEMA_VERSION } from "../src/index.js";

describe("PROTOCOL_SCHEMA_VERSION", () => {
  it("is an integer of at least 1", () => {
    expect(Number.isInteger(PROTOCOL_SCHEMA_VERSION)).toBe(true);
    expect(PROTOCOL_SCHEMA_VERSION).toBeGreaterThanOrEqual(1);
  });

  it("is 5 after adding revision-pinned diff comment reading", () => {
    expect(PROTOCOL_SCHEMA_VERSION).toBe(5);
  });
});
