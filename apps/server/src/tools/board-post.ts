import { createHash } from "node:crypto";
import { type ErrorCode, RoleId as Role, type RoleId } from "@cow-harness/protocol";
import { mentionedActors } from "../board/mentions.js";
import type { ChangeMeta, IssueRow, ProjectRow } from "../board.js";
import { boardDispatchOutcome, finalizedPostResult, runPostDispatches } from "./board-dispatch.js";
import { ToolFailure } from "./errors.js";
import { maskValue } from "./redact.js";
import { canonicalJson } from "./runner.js";
import {
  type DispatchOutcome,
  type PreparedDispatch,
  prepareWorkerCall,
  type WorkerCallDeps,
} from "./worker-dispatch.js";

type Replay = {
  actorId: string;
  scope: string;
  key: string | undefined;
  input: unknown;
  replayLegacy?: (result: Record<string, unknown>) => boolean;
  writeGate?: { permitted: () => boolean; reject: () => never };
};

interface ReservedPost<T> {
  postId: string;
  provisional: T;
}

/** Save the post, reservations and optional replay receipt before calling a gateway. */
export async function runBoardPost<T extends Record<string, unknown>>(
  deps: WorkerCallDeps,
  replay: Replay,
  reserve: () => ReservedPost<T>,
): Promise<T> {
  const { board, log } = deps;
  const { actorId, scope, key, input, writeGate } = replay;
  const writeDenied = () => writeGate?.permitted() === false;
  const hash =
    key === undefined ? undefined : createHash("sha256").update(canonicalJson(input)).digest("hex");
  const attempt = log.transaction(() => {
    if (key !== undefined && hash !== undefined) {
      const earlier = board.findIdempotent(actorId, scope, key);
      if (earlier !== undefined) {
        if (earlier.inputHash !== hash)
          throw new ToolFailure(
            "conflict",
            "This idempotency key was used with a different input.",
          );
        const { boardPostId, data } = earlier.result;
        if (typeof boardPostId === "string" && typeof data === "object" && data !== null) {
          if (writeDenied()) return { denied: true } as const;
          return { post: { postId: boardPostId, provisional: data as T }, mode: "retry" as const };
        }
        // Phase-one receipts have no send barrier. Never treat them as unsent.
        return { earlier: earlier.result as T };
      }
      const legacy =
        replay.replayLegacy === undefined
          ? undefined
          : board.findIdempotent(actorId, "issue_save", key);
      if (legacy !== undefined) {
        if (legacy.inputHash !== hash)
          throw new ToolFailure(
            "conflict",
            "This idempotency key was used with a different input.",
          );
        if (
          typeof legacy.result.data === "object" &&
          legacy.result.data !== null &&
          replay.replayLegacy?.(legacy.result.data as Record<string, unknown>)
        )
          return { earlier: legacy.result.data as T };
      }
    }
    if (writeDenied()) return { denied: true } as const;
    const post = reserve();
    if (key !== undefined && hash !== undefined)
      board.saveIdempotent(actorId, scope, key, hash, {
        boardPostId: post.postId,
        data: post.provisional,
      });
    return { post, mode: "original" as const };
  });
  // Rejection auditing must be outside the reservation transaction so the
  // error cannot roll it back.
  if ("denied" in attempt) {
    if (writeGate === undefined) throw new Error("Missing write gate.");
    return writeGate.reject();
  }
  if (!("post" in attempt) || attempt.post === undefined) return attempt.earlier;

  const { postId, provisional } = attempt.post;
  const rows = await runPostDispatches(deps, postId, attempt.mode);
  return log.transaction(() => {
    if (key !== undefined) {
      const saved = board.findIdempotent(actorId, scope, key)?.result;
      if (saved !== undefined && !Object.hasOwn(saved, "boardPostId")) return saved as T;
    }
    const result = finalizedPostResult(deps, rows, provisional, key !== undefined);
    const final = key === undefined ? result : (maskValue(result) as T);
    if (key !== undefined && rows.every((row) => row.phase === "settled")) {
      board.finalizeBoardPostReceipt(postId, () => final);
    }
    return final;
  });
}

type MentionOutcome = { mentionId: string; role: RoleId } & (
  | DispatchOutcome
  | {
      status: "denied";
      error: { code: ErrorCode; message: string };
    }
);

const DENIAL_MESSAGES: Record<ErrorCode, string> = {
  reserved_subject: "The memory subject is reserved for the system.",
  conflict: "The Worker role conflicts with an existing session or branch.",
  forbidden: "The Worker call is not allowed.",
  invalid_input: "The Worker directive is not valid.",
  limit: "The Worker call exceeds a configured limit.",
  not_found: "The Worker role is unavailable.",
  timeout: "The engine timed out preparing the Worker call.",
  upstream: "The Worker call could not be reserved.",
};

export function preparePostMentions(
  deps: WorkerCallDeps,
  project: ProjectRow,
  issue: IssueRow,
  directive: string,
  commentId: string | null,
  meta: ChangeMeta,
  delegate?: { workerId: string; call: PreparedDispatch },
) {
  const { log, board } = deps;
  const identity = { projectId: project.id, ...meta };
  const postId = commentId ?? issue.id;
  const actors = mentionedActors(board, project, directive);
  const mentions = board.recordMentions(
    issue.id,
    commentId,
    actors.map(({ id }) => id),
    meta,
  );
  const author = board.getActor(meta.actor.id);
  const mayDispatch =
    (author?.kind === "human" && meta.actor.kind === "human" && author.id === project.ownerId) ||
    (author?.kind === "orchestrator" &&
      meta.actor.kind === "orchestrator" &&
      issue.threadId !== null &&
      board.getThread(issue.threadId)?.orchestratorId === author.id);

  let postEventId: string | undefined;
  const reserve = (
    call: PreparedDispatch,
    source: "delegate" | "mention",
    mentionId: string | null,
  ) => {
    postEventId ??= log.authoredPost(project.id, postId, commentId === null ? "issue" : "comment")
      ?.line.id;
    const session = board.getSession(call.sessionId);
    if (postEventId === undefined || session === undefined)
      throw new ToolFailure("upstream", "The authored Worker dispatch could not be reserved.");
    return board.reserveBoardDispatch({
      postId,
      postEventId,
      mentionId,
      source,
      recipe: call.recipe,
      roleId: session.roleId,
      sessionId: session.id,
    });
  };
  const explicit = delegate === undefined ? undefined : reserve(delegate.call, "delegate", null);
  const provisional: MentionOutcome[] = [];
  for (const mention of mentions) {
    const worker = actors.find(({ id, kind }) => id === mention.actorId && kind === "worker");
    if (!mayDispatch || worker === undefined) continue;
    const role = Role.parse(worker.handle);
    try {
      const row = log.savepoint(() => {
        if (explicit !== undefined && delegate?.workerId === worker.id) {
          board.linkMentionSession(mention.id, explicit.sessionId, meta);
          board.attachBoardDispatchMention(explicit.id, mention.id);
          return explicit;
        }
        const selected = prepareWorkerCall(
          deps,
          project,
          board.getIssue(issue.id) ?? issue,
          { role, directive },
          meta,
          "mention",
          worker.id,
          commentId,
        );
        board.linkMentionSession(mention.id, selected.sessionId, meta);
        return reserve(selected, "mention", mention.id);
      });
      provisional.push({ mentionId: mention.id, role, ...boardDispatchOutcome(row) });
    } catch (error) {
      const code = error instanceof ToolFailure ? error.error.code : "upstream";
      const outcome: MentionOutcome = {
        mentionId: mention.id,
        role,
        status: "denied",
        error: { code, message: DENIAL_MESSAGES[code] },
      };
      provisional.push(outcome);
      log.append({
        ...identity,
        type: "issue.mention_dispatched",
        payload: { issueId: issue.id, commentId, ...outcome },
      });
    }
  }
  return { provisional, postId };
}
