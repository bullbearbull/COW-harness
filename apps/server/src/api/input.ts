import type { z } from "zod";
import { ToolFailure } from "../tools/errors.js";

export async function readJson(request: Request): Promise<unknown> {
  try {
    return await request.json();
  } catch {
    throw new ToolFailure("invalid_input", "The request body is not JSON.");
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
