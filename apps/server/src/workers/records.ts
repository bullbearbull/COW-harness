import { redactSecrets } from "@cow-harness/policy";
import { z } from "zod";
import { WORKER_INPUTS } from "./tools.js";

const runnerFailure = z.object({
  error: z.object({
    code: z.string().min(1),
    message: z.string().min(1),
    retryable: z.boolean(),
  }),
});

export type WorkerToolFailure = z.infer<typeof runnerFailure>;

export function toolFailure(value: unknown): WorkerToolFailure {
  const parsed = runnerFailure.safeParse(value);
  if (parsed.success) {
    const { code, message, retryable } = parsed.data.error;
    return { error: { code, message: mask(message, 500), retryable } };
  }
  return { error: { code: "upstream", message: "The Worker tool failed.", retryable: false } };
}

export function mask(text: string, limit: number): string {
  return redactSecrets(text).text.slice(0, limit);
}

/** Redact strings before JSON serialization (including values that span lines). */
export function redactValue(value: unknown, seen = new WeakSet<object>()): unknown {
  if (typeof value === "string") return redactSecrets(value).text;
  if (typeof value === "bigint") return value.toString();
  if (value === null || typeof value !== "object") return value;
  if (seen.has(value)) return "[Repeated object]";
  seen.add(value);
  if (Array.isArray(value)) return value.map((entry) => redactValue(entry, seen));
  return Object.fromEntries(
    Object.entries(value).map(([key, entry]) => [
      redactSecrets(key).text,
      redactValue(entry, seen),
    ]),
  );
}

export function brief(value: unknown, limit: number): string {
  if (typeof value === "string") return mask(value, limit);
  try {
    return mask(JSON.stringify(redactValue(value)) ?? "(no result)", limit);
  } catch {
    return "(unavailable)";
  }
}

export function inputSummary(name: string, input: unknown): string {
  // Command inputs never enter the generic serializer, even when invalid.
  if (name === "run_command") {
    const parsed = WORKER_INPUTS.run_command.safeParse(input);
    if (!parsed.success) return "Invalid command input.";
    const [program, ...args] = parsed.data.argv;
    if (program === undefined || program.trim().length === 0 || /[\0\r\n]/.test(program)) {
      return "Invalid command input.";
    }
    return brief({ program, arguments: args.length }, 200);
  }
  if (name === "write_file" || name === "edit_file") {
    if (input === null || typeof input !== "object" || Array.isArray(input)) {
      return "Invalid file input.";
    }
    const file = (input as Record<string, unknown>).path;
    return typeof file === "string" && file.length > 0 && !/[\0\r\n]/.test(file)
      ? brief({ path: file }, 200)
      : "Invalid file input.";
  }
  return brief(input, 200);
}
