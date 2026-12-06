import { afterEach, expect, it, vi } from "vitest";
import { ToolFailure } from "../src/tools/errors.js";
import { toToolError } from "../src/tools/runner.js";

afterEach(() => vi.restoreAllMocks());

const diagnostic =
  "Fixture request failed at https://fixture.invalid/read?trace=synthetic-value with Bearer not-a-real-token";
const transportSafe = "Fixture request failed at https://fixture.invalid/read with <SECRET>";

it("projects a typed tool error through shared transport redaction without changing its metadata", () => {
  const stderr = vi.spyOn(console, "error").mockImplementation(() => {});
  const result = toToolError(new ToolFailure("timeout", diagnostic, true));
  expect(result).toEqual({ code: "timeout", message: transportSafe, retryable: true });
  expect(stderr).not.toHaveBeenCalled();
});

it("masks unexpected diagnostic transport metadata and returns only the generic tool failure", () => {
  const stderr = vi.spyOn(console, "error").mockImplementation(() => {});
  const result = toToolError(new Error(diagnostic));
  expect(stderr).toHaveBeenCalledExactlyOnceWith("tool call failed", transportSafe);
  expect(result).toEqual({
    code: "upstream",
    message: "The engine could not run this tool.",
    retryable: false,
  });
});

it.each([
  "a".repeat(2049),
  "가".repeat(683),
  `https://fixture.invalid/${"é".repeat(360)}?trace=synthetic-value`,
])("omits oversized input or projected text on either error surface (%#)", (longMessage) => {
  const stderr = vi.spyOn(console, "error").mockImplementation(() => {});
  expect(toToolError(new ToolFailure("conflict", longMessage))).toEqual({
    code: "conflict",
    message: "Error details were omitted.",
    retryable: false,
  });
  expect(toToolError(new Error(longMessage))).toEqual({
    code: "upstream",
    message: "The engine could not run this tool.",
    retryable: false,
  });
  expect(stderr).toHaveBeenCalledExactlyOnceWith("tool call failed", "Error details were omitted.");
});

it("preserves a benign short tool failure", () => {
  expect(toToolError(new ToolFailure("not_found", "The fixture is not available."))).toEqual({
    code: "not_found",
    message: "The fixture is not available.",
    retryable: false,
  });
});
