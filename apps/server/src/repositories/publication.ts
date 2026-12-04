import { createHash } from "node:crypto";
import { GitSha, type PrOpenInput } from "@cow-harness/protocol";
import { z } from "zod";
import { PullOpenNoEffectError } from "../../../../packages/repo-host/src/errors.js";
import type {
  PullRequestOpened,
  PullRequestStatus,
  RepoHost,
} from "../../../../packages/repo-host/src/types.js";
import type { Board } from "../board.js";
import type { EventLog } from "../events/log.js";
import { ToolFailure } from "../tools/errors.js";
import { canonicalJson, type ToolCall } from "../tools/runner.js";
import { effectKey, hostCall, safeHostError } from "./tools.js";

const Opened = z.object({ number: z.number().int().positive(), url: z.string(), headSha: GitSha });
const hash = (data: unknown) => createHash("sha256").update(canonicalJson(data)).digest("hex");
const uncertain = () =>
  new ToolFailure(
    "conflict",
    "The pull request creation outcome is unknown. It was not sent again.",
  );
const changed = () =>
  new ToolFailure("conflict", "The pull request was already requested with different data.");

export async function openPublicationPull({
  board,
  log,
  host,
  call,
  input,
  projectId,
  issueId,
}: {
  board: Board;
  log: EventLog;
  host: RepoHost;
  call: ToolCall;
  input: PrOpenInput;
  projectId: string;
  issueId: string | null;
}): Promise<PullRequestOpened> {
  const { repo, head, base, title, body, idempotencyKey } = input;
  const payload = { repo, head, base, title, body };
  // Retain the legacy pair key so an unresolved pre-upgrade claim still fences
  // the same branch, even if a caller supplies a different retry key.
  const key = effectKey("pull-open", projectId, repo, head, base);
  const inputHash = hash({ title, body });
  const retryHash = hash({ ...payload, issueId });
  const receiptScope = effectKey("pull-open-key", projectId, call.threadId ?? "");
  const audit = (type: string, number?: number) =>
    log.append({
      projectId,
      threadId: call.threadId,
      type,
      actor: call.agent,
      trust: "relay",
      causedBy: call.callEventId,
      payload: { issueId, ...(number === undefined ? {} : { number }) },
    });
  const claim = (closed?: number) =>
    log.transaction(() => {
      if (idempotencyKey !== undefined) {
        const receipt = board.findIdempotent(receiptScope, "pr_open", idempotencyKey);
        if (receipt !== undefined && receipt.inputHash !== retryHash) throw changed();
        if (receipt === undefined)
          board.saveIdempotent(receiptScope, "pr_open", idempotencyKey, retryHash, {});
      }
      if (closed !== undefined) {
        if (!board.replaceClosedPullClaim(key, closed)) throw uncertain();
        audit("issue.pull_closed", closed);
      }
      return board.claimExternal(key, inputHash, {
        projectId,
        repo,
        baseBranch: base,
        attempt: call.callEventId,
      });
    });
  const settle = (attempt: string | null, result: unknown, reconciled: boolean) =>
    log.transaction(() => {
      const verified = Opened.safeParse(result);
      if (!verified.success) throw uncertain();
      const current = board.getExternal(key);
      if (current?.inputHash !== inputHash || current.attempt !== attempt) throw uncertain();
      if (current.result !== null) return Opened.parse(current.result);
      board.finishExternal(key, verified.data);
      if (reconciled) audit("issue.pull_open_reconciled", verified.data.number);
      return verified.data;
    });
  const matches = (number: number, status: PullRequestStatus) =>
    status.number === number &&
    status.headRef === head &&
    status.baseRef === base &&
    status.headRepo !== null &&
    (host.sameRepositoryName?.(repo, status.headRepo) ?? repo === status.headRepo);

  const reconcile = async (attempt: string | null) => {
    try {
      const found = await host.findOpenPullRequest?.(payload);
      if (found == null) return null;
      const status = await host.pullRequestStatus(repo, found.number);
      if (
        !matches(found.number, status) ||
        status.state !== "open" ||
        status.headSha !== found.headSha
      )
        return null;
      return settle(attempt, found, true);
    } catch {
      return null;
    }
  };

  let record = claim();
  if (!record.fresh) {
    if (record.inputHash !== inputHash) throw changed();
    if (record.result === null) {
      const found = await reconcile(record.attempt);
      if (found === null) throw uncertain();
      return found;
    }
    const prior = Opened.parse(record.result);
    const status = await hostCall(() => host.pullRequestStatus(repo, prior.number));
    if (!matches(prior.number, status)) throw uncertain();
    if (status.state !== "closed") return prior;
    record = claim(prior.number);
    if (!record.fresh) throw uncertain();
  }

  try {
    return settle(record.attempt, await host.openPullRequest(payload), false);
  } catch (error) {
    if (error instanceof PullOpenNoEffectError) {
      log.transaction(() => {
        if (board.getExternal(key)?.attempt === record.attempt) board.releaseExternal(key);
        audit("issue.pull_open_refused");
      });
      throw safeHostError(error);
    }
    const found = await reconcile(record.attempt);
    if (found !== null) return found;
    audit("issue.pull_open_unknown");
    throw safeHostError(error);
  }
}
