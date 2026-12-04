import { RunnerError } from "./errors.js";

const generationPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;

export function isGeneration(value: unknown): value is string {
  return typeof value === "string" && generationPattern.test(value);
}

export function validateGeneration(value: string): void {
  if (!isGeneration(value))
    throw new RunnerError("invalid_input", "The workspace generation is invalid.");
}
