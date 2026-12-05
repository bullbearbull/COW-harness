import { describe, expect, it } from "vitest";
import { unifiedDiffRows } from "../src/index.js";

describe("unified diff line anchors", () => {
  it("maps context, additions, removals and later hunks independently", () => {
    const patch =
      "diff --git a/old b/new\n--- a/old\n+++ b/new\n@@ -2,2 +3,2 @@ section\n common\n-before\n+after\n\\ No newline at end of file\n@@ -0,0 +12 @@\n+tail";
    const rows = unifiedDiffRows(patch, false);
    expect(rows.map(({ old, new: next }) => [old, next])).toEqual([
      [undefined, undefined],
      [undefined, undefined],
      [undefined, undefined],
      [undefined, undefined],
      [2, 3],
      [3, undefined],
      [undefined, 4],
      [undefined, undefined],
      [undefined, undefined],
      [undefined, 12],
    ]);
  });

  it("never anchors an incomplete tail, or lines outside hunk counts", () => {
    const patch = "@@ -1 +1 @@\n-before\n+after\n+unexpected";
    const rows = unifiedDiffRows(patch, true);
    expect(rows.map(({ old, new: next }) => [old, next])).toEqual([
      [undefined, undefined],
      [1, undefined],
      [undefined, 1],
      [undefined, undefined],
    ]);
    expect(unifiedDiffRows("@@ -0,0 +9 @@\n+incomplete", true)[1]?.new).toBeUndefined();
    expect(
      unifiedDiffRows("@@ -999999999999999999 +1 @@\n+invalid", false)[1]?.new,
    ).toBeUndefined();
  });
});
