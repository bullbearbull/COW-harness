import { z } from "zod";

/**
 * Converts a protocol schema to a JSON Schema. Tool inputs, documentation and
 * training sample tool definitions all come from the same zod source (07 §1).
 */
export function toJsonSchema(schema: z.ZodType): Record<string, unknown> {
  return z.toJSONSchema(schema) as Record<string, unknown>;
}
