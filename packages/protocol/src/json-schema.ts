import { z } from "zod";
import { aliasIdPatterns } from "./aliases.js";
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
 * 03 §5, 07 §1. The tool definitions for a layer, in its enum order, as models,
 * training samples and documentation consume them (06 §2). Models see id
 * aliases (`m_1`), not ids, so id fields carry the alias pattern; the engine
 * resolves aliases and then validates the input with `ToolInputs`.
 */
export function toolDefinitions(
  layer: "coordinator" | "orchestrator",
): { name: string; parameters: Record<string, unknown> }[] {
  const names =
    layer === "coordinator" ? CoordinatorToolName.options : OrchestratorToolName.options;
  return names.map((name) => ({
    name,
    parameters: aliasIdPatterns(toJsonSchema(ToolInputs.shape[name])),
  }));
}
