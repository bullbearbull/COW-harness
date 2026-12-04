import type { PullRequestFile } from "./types.js";

export const MAX_DIFF_FILES = 200;
export const MAX_PATCH_BYTES = 16 * 1024;
const MAX_TOTAL_PATCH_BYTES = 128 * 1024;

function utf8Prefix(bytes: Buffer, max: number): string {
  let end = max;
  while (end > 0 && ((bytes[end] ?? 0) & 0xc0) === 0x80) end--;
  return bytes.toString("utf8", 0, end);
}

export class DiffPreview {
  readonly files: PullRequestFile[] = [];
  truncated = false;
  private bytesLeft = MAX_TOTAL_PATCH_BYTES;

  get patchBudget(): number {
    return Math.min(this.bytesLeft, MAX_PATCH_BYTES);
  }

  add(file: Omit<PullRequestFile, "patchTruncated">, sourceTruncated = false): void {
    let patch = file.patch;
    let patchTruncated = sourceTruncated;
    if (patch !== null) {
      const bytes = Buffer.from(patch, "utf8");
      const cap = this.patchBudget;
      if (bytes.length > cap) {
        patch = utf8Prefix(bytes, cap);
        patchTruncated = true;
      }
      this.bytesLeft -= Buffer.byteLength(patch);
      if (patchTruncated && patch === "") patch = null;
    }
    this.truncated ||= patchTruncated;
    this.files.push({ ...file, patch, patchTruncated });
  }
}
