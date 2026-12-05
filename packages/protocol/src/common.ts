import { z } from "zod";
import { ActorId } from "./ids.js";

/** Text that must not be empty. */
export const Text = z.string().min(1);
export type Text = z.infer<typeof Text>;

/** 03 §1. */
export const ActorKind = z.enum(["human", "coordinator", "orchestrator", "worker", "system"]);
export type ActorKind = z.infer<typeof ActorKind>;

/** 03 §1. */
export const ActorRef = z.strictObject({
  kind: ActorKind,
  id: ActorId,
});
export type ActorRef = z.infer<typeof ActorRef>;

/** 03 §1, 02 §4. The engine attaches this; the sender's value is ignored. */
export const Trust = z.enum(["principal", "cited", "relay", "external"]);
export type Trust = z.infer<typeof Trust>;

/** 03 §1. */
export const OutputRef = z.strictObject({
  kind: z.enum(["pr", "issue", "file", "doc", "link"]),
  ref: Text, // URL, issue id or file path
  title: Text.optional(),
});
export type OutputRef = z.infer<typeof OutputRef>;

/**
 * 03 §1. ISO-8601 in UTC: a trailing `Z` is required, offsets such as
 * `+09:00` are rejected. Fractional seconds are optional.
 */
export const Timestamp = z.iso.datetime();
export type Timestamp = z.infer<typeof Timestamp>;

/** 03 §4 and 04 §3. Lowercase hex, 40 characters (SHA-1) or 64 (SHA-256). */
export const GitSha = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/);
export type GitSha = z.infer<typeof GitSha>;

/** 02 §6. */
export const ThreadState = z.enum([
  "working",
  "blocked",
  "review_ready",
  "done",
  "hidden",
  "failed",
  "stopped",
]);
export type ThreadState = z.infer<typeof ThreadState>;

export const ThreadLifecycleAction = z.enum(["complete", "hide", "reopen"]);
export type ThreadLifecycleAction = z.infer<typeof ThreadLifecycleAction>;

export const ThreadBlocker = z.strictObject({
  kind: z.enum(["decision", "worker_session", "wake", "merge"]),
  id: z.string().min(1).max(128),
});
export type ThreadBlocker = z.infer<typeof ThreadBlocker>;

export function isClosedThread(status: string): boolean {
  return status === "done" || status === "hidden";
}
