import { createHash } from "node:crypto";
import { GitSha, type PrOpenInput } from "@cow-harness/protocol";
import { z } from "zod";
import { PullOpenNoEffectError } from "../../../../packages/repo-host/src/errors.js";
import type {
  PullRequestIdentity,
  PullRequestOpened,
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
  const audit = (type: string, number?: number, details: Record<string, unknown> = {}) =>
    log.append({
      projectId,
      threadId: call.threadId,
      type,
      actor: call.agent,
      trust: "relay",
      causedBy: call.callEventId,
      payload: { issueId, ...(number === undefined ? {} : { number }), ...details },
    });
  const receiptFor = () =>
    idempotencyKey === undefined
      ? undefined
      : board.findIdempotent(receiptScope, "pr_open", idempotencyKey);
  const remember = () => {
    const receipt = receiptFor();
    if (receipt !== undefined && receipt.inputHash !== retryHash) throw changed();
    if (idempotencyKey !== undefined && receipt === undefined)
      board.saveIdempotent(receiptScope, "pr_open", idempotencyKey, retryHash, {});
  };
  const claim = (expectedHead: string, closed?: number) =>
    log.transaction(() => {
      const receipt = receiptFor();
      remember();
      const before = board.getExternal(key);
      if (closed !== undefined) {
        if (
          before?.inputHash !== inputHash &&
          (receipt !== undefined || idempotencyKey === undefined)
        )
          throw changed();
        if (!board.replaceClosedPullClaim(key, closed)) throw uncertain();
        audit("issue.pull_closed", closed);
      } else if (before !== undefined && before.inputHash !== inputHash) {
        throw changed();
      }
      // The remote read happened outside this transaction. claimExternal
      // rechecks the current project repository and base before reserving.
      return board.claimExternal(key, inputHash, {
        projectId,
        repo,
        baseBranch: base,
        attempt: call.callEventId,
        expectedHead,
      });
    });
  const captureHead = async () => {
    const sha = GitSha.safeParse(await hostCall(() => host.branchHead(repo, head)));
    if (!sha.success)
      throw new ToolFailure("not_found", "The publication head could not be confirmed.");
    return sha.data;
  };
  const settle = (attempt: string | null, result: unknown, reconciled: boolean) =>
    log.transaction(() => {
      const verified = Opened.safeParse(result);
      if (!verified.success) throw uncertain();
      const current = board.getExternal(key);
      if (current?.inputHash !== inputHash || current.attempt !== attempt) throw uncertain();
      if (current.result !== null) return Opened.parse(current.result);
      if (current.expectedHead === null) throw uncertain();
      const headChanged = current.expectedHead !== verified.data.headSha;
      // Only the direct create response proves which PR was created when
      // the branch moved. Never adopt a different head through readback.
      if (headChanged && reconciled) throw uncertain();
      board.finishExternal(key, verified.data);
      if (headChanged) {
        audit("issue.pull_open_head_changed", verified.data.number, {
          expectedHead: current.expectedHead,
          actualHead: verified.data.headSha,
          message: "The pull request branch head changed after verification.",
        });
      } else if (reconciled) {
        audit("issue.pull_open_reconciled", verified.data.number);
      }
      return verified.data;
    });
  const matches = (number: number, status: PullRequestIdentity) =>
    status.number === number &&
    status.headRef === head &&
    status.baseRef === base &&
    status.headRepo !== null &&
    (host.sameRepositoryName?.(repo, status.headRepo) ?? repo === status.headRepo);

  const reconcile = async (attempt: string | null, expectedHead: string | null) => {
    // A legacy attempt without an immutable head proof remains unresolved.
    if (expectedHead === null) return null;
    try {
      const found = await host.findOpenPullRequest?.(payload);
      if (found == null || found.headSha !== expectedHead) return null;
      const status = await host.pullRequestIdentity(repo, found.number);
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

  const existing = board.getExternal(key);
  let record =
    existing === undefined ? claim(await captureHead()) : { ...existing, fresh: false as const };
  if (!record.fresh) {
    const receipt = receiptFor();
    if (receipt !== undefined && receipt.inputHash !== retryHash) throw changed();
    if (record.result === null) {
      if (record.inputHash !== inputHash) throw changed();
      remember();
      const found = await reconcile(record.attempt, record.expectedHead);
      if (found === null) throw uncertain();
      return found;
    }
    // A changed request with an existing key cannot replace any generation;
    // a new key can change metadata only after the host proves closure.
    if (record.inputHash !== inputHash && (receipt !== undefined || idempotencyKey === undefined))
      throw changed();
    const prior = Opened.parse(record.result);
    const status = await hostCall(() => host.pullRequestIdentity(repo, prior.number));
    if (!matches(prior.number, status)) throw uncertain();
    if (status.state !== "closed") {
      if (record.inputHash !== inputHash) throw changed();
      return log.transaction(() => {
        const current = board.getExternal(key);
        if (current?.attempt !== record.attempt || current?.result?.number !== prior.number)
          throw uncertain();
        remember();
        return prior;
      });
    }
    record = claim(await captureHead(), prior.number);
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
    const found = await reconcile(record.attempt, record.expectedHead);
    if (found !== null) return found;
    audit("issue.pull_open_unknown");
    throw safeHostError(error);
  }
}
