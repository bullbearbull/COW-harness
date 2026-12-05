import { z } from "zod";
import { Text } from "./common.js";

/** 03 §6. */
export const ErrorCode = z.enum([
  "invalid_input", // does not match the schema
  "not_found",
  "reserved_subject", // system-owned decision memory
  "forbidden", // a policy blocked it (P1-P10); the message names the rule
  "conflict", // head moved, session locked, and so on
  "limit", // quota or rate limit
  "upstream", // the repo host or the Worker failed
  "timeout",
]);
export type ErrorCode = z.infer<typeof ErrorCode>;

/** 03 §6. */
export const ToolError = z.strictObject({
  code: ErrorCode,
  message: Text,
  retryable: z.boolean(),
});
export type ToolError = z.infer<typeof ToolError>;

/** 03 §6. `ToolResult<T>`: `{ ok: true, data }` or `{ ok: false, error }`. */
export const ToolResult = <T extends z.ZodType>(data: T) =>
  z.discriminatedUnion("ok", [
    z.strictObject({ ok: z.literal(true), data }),
    z.strictObject({ ok: z.literal(false), error: ToolError }),
  ]);

/** 03 §6. `ToolResult` with data the docs do not shape. */
export const AnyToolResult = ToolResult(z.unknown());
export type AnyToolResult = z.infer<typeof AnyToolResult>;

export type ToolResultOf<T> = { ok: true; data: T } | { ok: false; error: ToolError };
