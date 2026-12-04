import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const DESIGN_DIR = new URL("../../../docs/design/", import.meta.url);

export function readDesignDoc(name: string): string {
  return readFileSync(fileURLToPath(new URL(name, DESIGN_DIR)), "utf8");
}

/**
 * Returns the fenced ```json blocks of a design doc, in document order. Tests
 * read the examples from the docs so that a doc change breaks them instead of
 * silently drifting from a copy.
 */
export function jsonBlocks(name: string): unknown[] {
  const doc = readDesignDoc(name);
  const blocks = doc.matchAll(/```json\r?\n([\s\S]*?)```/g);
  return [...blocks].map((match) => JSON.parse(match[1] ?? ""));
}
