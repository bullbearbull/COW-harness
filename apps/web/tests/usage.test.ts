import { expect, it } from "vitest";
import { recentTurnIds } from "../src/api/usage";

it("remembers a strictly bounded window of 256 model turn event IDs", () => {
  const accept = recentTurnIds();
  expect(accept("first")).toBe(true);
  for (let index = 1; index < 256; index += 1) {
    expect(accept(`turn-${index}`)).toBe(true);
  }
  expect(accept("first")).toBe(false);
  expect(accept("next")).toBe(true);
  expect(accept("turn-1")).toBe(false);
  expect(accept("first")).toBe(true);
});
