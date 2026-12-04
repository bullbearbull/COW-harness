import { z } from "zod";
import { GitSha, Text } from "./common.js";

/** 04 §3. A single check the Worker ran. */
export const WorkerCheck = z.strictObject({
  command: Text,
  exitCode: z.number().int(),
  note: z.string().optional(),
});
export type WorkerCheck = z.infer<typeof WorkerCheck>;

/** 04 §3. A patch or git bundle the Worker uploaded instead of pushing a branch. */
export const WorkerPatch = z.strictObject({
  attachmentId: Text,
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
});
export type WorkerPatch = z.infer<typeof WorkerPatch>;

/**
 * 04 §3. The Worker's last response. When it does not match, the engine asks
 * the Worker for the right format instead of ending the session.
 */
export const WorkerResultShape = z.strictObject({
  status: z.enum(["done", "needs_input", "failed"]),
  summary: Text,
  // Required when the Worker changed code. If it returns a patch, the engine
  // pushes it first and fills this in.
  branch: Text.optional(),
  headSha: GitSha.optional(),
  filesChanged: z.array(Text).optional(),
  checks: z.array(WorkerCheck).optional(),
  risks: z.array(Text).optional(),
  // Required when status is needs_input.
  questions: z.array(Text).optional(),
  patch: WorkerPatch.optional(),
});

/** 04 §3. */
export const WorkerResult = WorkerResultShape.superRefine((value, ctx) => {
  if (
    value.status === "needs_input" &&
    (value.questions === undefined || value.questions.length === 0)
  ) {
    ctx.addIssue({
      code: "custom",
      path: ["questions"],
      message: "questions must have at least one item when status is needs_input",
    });
  }

  if (
    value.filesChanged !== undefined &&
    value.filesChanged.length > 0 &&
    value.branch === undefined &&
    value.patch === undefined
  ) {
    ctx.addIssue({
      code: "custom",
      path: ["filesChanged"],
      message: "filesChanged requires a branch or a patch",
    });
  }
});
export type WorkerResult = z.infer<typeof WorkerResultShape>;
