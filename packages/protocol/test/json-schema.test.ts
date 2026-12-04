import { describe, expect, it } from "vitest";
import * as ids from "../src/ids.js";
import * as protocol from "../src/index.js";
import { toJsonSchema } from "../src/index.js";
import * as tools from "../src/tools.js";

function isZodSchema(value: unknown): boolean {
  return (
    typeof value === "object" &&
    value !== null &&
    "_zod" in value &&
    typeof (value as { safeParse?: unknown }).safeParse === "function"
  );
}

function exportedSchemas(): [string, unknown][] {
  return [...Object.entries(protocol), ...Object.entries(ids), ...Object.entries(tools)].filter(
    ([, value]) => isZodSchema(value),
  );
}

describe("toJsonSchema", () => {
  it("converts every exported schema", () => {
    const schemas = exportedSchemas();
    expect(schemas.length).toBeGreaterThan(50);
    for (const [name, schema] of schemas) {
      expect(() => toJsonSchema(schema as never), name).not.toThrow();
    }
  });

  it("marks strict objects with additionalProperties: false", () => {
    const json = toJsonSchema(protocol.WorkerResult);
    expect(json.type).toBe("object");
    expect(json.additionalProperties).toBe(false);
  });

  it("exposes the id pattern", () => {
    const json = toJsonSchema(protocol.EventId);
    expect(json.type).toBe("string");
    expect(json.pattern).toContain("evt_");
  });

  it("keeps refinements out, since they cannot be converted", () => {
    // DecisionRequest constrains options through superRefine; the JSON Schema
    // still carries the structural bounds that zod generates.
    const json = toJsonSchema(protocol.DecisionRequest);
    const properties = json.properties as Record<string, { minItems?: number; maxItems?: number }>;
    expect(properties.options?.minItems).toBe(2);
    expect(properties.options?.maxItems).toBe(4);
  });
});

describe("tool schema generation", () => {
  it("converts each tool input", () => {
    const toolSchemas = Object.values(protocol.ToolInputs.shape);
    expect(toolSchemas.length).toBeGreaterThan(20);
    for (const schema of toolSchemas) {
      expect(() => toJsonSchema(schema)).not.toThrow();
    }
  });
});
