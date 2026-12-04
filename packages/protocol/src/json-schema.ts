import { z } from "zod";
import { CoordinatorToolName, OrchestratorToolName, ToolInputs } from "./tools.js";

/**
 * Converts a protocol schema to a JSON Schema. Tool inputs, documentation and
 * training sample tool definitions all come from the same zod source (07 §1).
 */
export function toJsonSchema(schema: z.ZodType): Record<string, unknown> {
  return z.toJSONSchema(schema, { target: "draft-2020-12", io: "input" }) as Record<
    string,
    unknown
  >;
}

/**
 * 03 §5, 07 §1. The tool definitions for a layer, in its enum order, as training
 * samples and documentation consume them (06 §2).
 */
export function toolDefinitions(
  layer: "coordinator" | "orchestrator",
): { name: string; parameters: Record<string, unknown> }[] {
  const names =
    layer === "coordinator" ? CoordinatorToolName.options : OrchestratorToolName.options;
  return names.map((name) => ({
    name,
    parameters: toJsonSchema(ToolInputs.shape[name]),
  }));
}
