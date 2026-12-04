import { createHash } from "node:crypto";
import { type ErrorCode, RoleId as Role, type RoleId } from "@cow-harness/protocol";
import { mentionedActors } from "../board/mentions.js";
import type { ChangeMeta, IssueRow, ProjectRow } from "../board.js";
import { ToolFailure } from "./errors.js";
import { canonicalJson } from "./runner.js";
import {
  type DispatchOutcome,
  dispatchIssueDelegate,
  type PreparedDispatch,
  prepareWorkerCall,
  unconfirmedDispatch,
  type WorkerCallDeps,
} from "./worker-dispatch.js";

type Replay = { actorId: string; scope: string; key: string | undefined; input: unknown };
type PostDeps = Pick<WorkerCallDeps, "log" | "board">;

interface ReservedPost<T> {
  provisional: T;
  finish(): Promise<T>;
}

/** Save the post, reservations and optional replay receipt before calling a gateway. */
export async function runBoardPost<T extends Record<string, unknown>>(
  { board, log }: PostDeps,
  replay: Replay,
  reserve: () => ReservedPost<T>,
): Promise<T> {
  const { actorId, scope, key, input } = replay;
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
        return { earlier: earlier.result as T };
      }
    }
    const post = reserve();
    if (key !== undefined && hash !== undefined)
      board.saveIdempotent(actorId, scope, key, hash, post.provisional);
    return { post };
  });
  if (attempt.post === undefined) return attempt.earlier;

  const result = await attempt.post.finish();
  if (key !== undefined) {
    try {
      board.completeIdempotent(actorId, scope, key, result);
    } catch {
      // The receipt remains pessimistic and no later retry can call the gateway again.
      console.error("The engine could not update a board post receipt.");
    }
  }
  return result;
}

type MentionOutcome = { mentionId: string; role: RoleId } & (
  | DispatchOutcome
  | {
      status: "denied";
      error: { code: ErrorCode; message: string };
    }
);

const DENIAL_MESSAGES: Record<ErrorCode, string> = {
  conflict: "The Worker role conflicts with an existing session or branch.",
  forbidden: "The Worker call is not allowed.",
  invalid_input: "The Worker directive is not valid.",
  limit: "The Worker call exceeds a configured limit.",
  not_found: "The Worker role is unavailable.",
  timeout: "The engine timed out preparing the Worker call.",
  upstream: "The Worker call could not be reserved.",
};

type MentionCall =
  | { mentionId: string; role: RoleId; call: PreparedDispatch; delegated: boolean }
  | { denied: MentionOutcome };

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
  const prepared: MentionCall[] = [];
  for (const mention of mentions) {
    const worker = actors.find(({ id, kind }) => id === mention.actorId && kind === "worker");
    if (!mayDispatch || worker === undefined) continue;
    const role = Role.parse(worker.handle);
    try {
      const delegated = delegate !== undefined && delegate.workerId === worker.id;
      const call = log.savepoint(() => {
        const selected = delegated
          ? delegate.call
          : prepareWorkerCall(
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
        return selected;
      });
      prepared.push({ mentionId: mention.id, role, call, delegated });
    } catch (error) {
      const code = error instanceof ToolFailure ? error.error.code : "upstream";
      prepared.push({
        denied: {
          mentionId: mention.id,
          role,
          status: "denied",
          error: { code, message: DENIAL_MESSAGES[code] },
        },
      });
    }
  }
  const identity = { projectId: project.id, ...meta };
  const audit = (outcome: MentionOutcome) => {
    log.append({
      ...identity,
      type: "issue.mention_dispatched",
      payload: { issueId: issue.id, commentId, ...outcome },
    });
  };
  // Persist denials with the post. For reserved calls, a crash before
  // completion cannot authorize a second call using the same post receipt.
  for (const entry of prepared) if ("denied" in entry) audit(entry.denied);

  return {
    provisional: prepared.map((entry) =>
      "denied" in entry
        ? entry.denied
        : {
            mentionId: entry.mentionId,
            role: entry.role,
            ...unconfirmedDispatch(entry.call.sessionId),
          },
    ),
    async finish(delegateOutcome?: DispatchOutcome): Promise<MentionOutcome[]> {
      const outcomes: MentionOutcome[] = [];
      for (const entry of prepared) {
        if ("denied" in entry) {
          outcomes.push(entry.denied);
          continue;
        }
        let result: DispatchOutcome | undefined;
        try {
          result = entry.delegated ? delegateOutcome : await dispatchIssueDelegate(entry.call);
        } catch {
          // Never expose a gateway or storage error after the post committed.
        }
        const outcome = {
          mentionId: entry.mentionId,
          role: entry.role,
          ...(result ?? unconfirmedDispatch(entry.call.sessionId)),
        };
        try {
          audit(outcome);
        } catch {
          console.error("The engine could not record the Worker mention outcome.");
        }
        outcomes.push(outcome);
      }
      return outcomes;
    },
  };
}
