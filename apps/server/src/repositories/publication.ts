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

const Opened = z
  .object({
    number: z.number().int().positive(),
    url: z.string(),
    headSha: GitSha,
    draft: z.boolean().optional(),
    legacyNonDraft: z.literal(true).optional(),
  })
  .transform(({ draft, legacyNonDraft, ...value }) => ({
    ...value,
    ...(draft === undefined ? {} : { draft }),
    ...(legacyNonDraft && draft === false ? { legacyNonDraft } : {}),
  }));
type ClaimMode = "legacy" | "draft";
type PublicationPullOpened = PullRequestOpened & { legacyNonDraft?: true };
const acceptsDraftState = (mode: ClaimMode, draft: boolean | undefined) =>
  mode === "legacy" || draft === true;
const hash = (data: unknown) => createHash("sha256").update(canonicalJson(data)).digest("hex");
const uncertain = (requiresDraft = false) =>
  new ToolFailure(
    "conflict",
    "The pull request creation outcome is unknown. It was not sent again." +
      (requiresDraft
        ? " Ask the project owner to verify the original PR and restore it to Draft before retrying this request."
        : ""),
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
  legacyRepo,
}: {
  board: Board;
  log: EventLog;
  host: RepoHost;
  call: ToolCall;
  input: PrOpenInput;
  projectId: string;
  issueId: string;
  legacyRepo?: string;
}): Promise<PublicationPullOpened> {
  const { repo, head, base, title, body, idempotencyKey } = input;
  const payload = { repo, head, base, title, body };
  // Retain the legacy pair key so an unresolved pre-upgrade claim still fences
  // the same branch, even if a caller supplies a different retry key.
  const key = effectKey("pull-open", projectId, repo, head, base);
  const legacyInputHash = hash({ title, body });
  // Bind pending claims to the requested creation mode without changing the
  // pair key or breaking replay of receipts written before drafts were required.
  const inputHash = hash({ title, body, draft: true });
  // A pending claim's stored hash is the sole source of its creation mode.
  // Pre-upgrade attempts keep the older matching rule; fresh ones need draft proof.
  const inputMode = (recorded: string): ClaimMode | undefined =>
    recorded === inputHash ? "draft" : recorded === legacyInputHash ? "legacy" : undefined;
  const draftPayload = { ...payload, draft: true as const };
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
  const remember = (result: Record<string, unknown>) => {
    if (idempotencyKey === undefined) return;
    const receipt = receiptFor();
    if (receipt !== undefined && receipt.inputHash !== retryHash) throw changed();
    if (receipt === undefined) {
      board.saveIdempotent(receiptScope, "pr_open", idempotencyKey, retryHash, result);
    } else if (!Opened.safeParse(receipt.result).success) {
      board.updateIdempotent(receiptScope, "pr_open", idempotencyKey, retryHash, result);
    }
  };
  const existingReceipt = receiptFor();
  if (existingReceipt !== undefined) {
    if (existingReceipt.inputHash !== retryHash) throw changed();
    const saved = Opened.safeParse(existingReceipt.result);
    if (saved.success) return saved.data;
  } else if (idempotencyKey !== undefined) {
    const legacy = board.findIdempotent(call.agent.id, "pr_open", idempotencyKey);
    if (legacy !== undefined) {
      if (legacy.inputHash !== hash({ ...payload, repo: legacyRepo ?? repo })) throw changed();
      const saved = Opened.safeParse(legacy.result.data);
      if (!saved.success) throw uncertain();
      return saved.data;
    }
  }
  const checkOwnership = () => {
    const thread = call.threadId === null ? undefined : board.getThread(call.threadId);
    const issue = board.issueOfBranch(head);
    if (
      thread?.projectId !== projectId ||
      thread.orchestratorId !== call.agent.id ||
      issue?.id !== issueId ||
      issue.branch !== head ||
      issue.projectId !== projectId ||
      issue.threadId !== thread.id
    )
      throw new ToolFailure(
        "forbidden",
        "The publication branch is no longer owned by this thread.",
      );
  };
  const claim = (expectedHead: string, closed?: number) =>
    log.transaction(() => {
      checkOwnership();
      const receipt = receiptFor();
      const before = board.getExternal(key);
      if (closed !== undefined) {
        // A key from a closed generation never authorizes another create.
        if (
          receipt !== undefined ||
          ((before === undefined || inputMode(before.inputHash) === undefined) &&
            idempotencyKey === undefined)
        )
          throw changed();
        if (!board.replaceClosedPullClaim(key, closed)) throw uncertain();
        audit("issue.pull_closed", closed);
      } else if (before !== undefined && inputMode(before.inputHash) === undefined) {
        throw changed();
      }
      // The remote read happened outside this transaction. claimExternal
      // rechecks the current project repository and base before reserving.
      const claimed = board.claimExternal(
        key,
        before !== undefined && closed === undefined ? before.inputHash : inputHash,
        {
          projectId,
          repo,
          baseBranch: base,
          attempt: call.callEventId,
          expectedHead,
        },
      );
      if (claimed.fresh) remember({ attempt: call.callEventId });
      return claimed;
    });
  const captureHead = async () => {
    if (!host.supportsDraftPullRequests)
      throw new ToolFailure("forbidden", "This repository host cannot open draft pull requests.");
    const sha = GitSha.safeParse(await hostCall(() => host.branchHead(repo, head)));
    if (!sha.success)
      throw new ToolFailure("not_found", "The publication head could not be confirmed.");
    return sha.data;
  };
  const settle = (attempt: string | null, result: unknown, reconciled: boolean, mode: ClaimMode) =>
    log.transaction(() => {
      const verified = Opened.safeParse(result);
      if (!verified.success) throw uncertain();
      const current = board.getExternal(key);
      if (
        current === undefined ||
        inputMode(current.inputHash) !== mode ||
        current.attempt !== attempt ||
        !acceptsDraftState(mode, verified.data.draft)
      )
        throw uncertain();
      if (current.result !== null) {
        const prior = Opened.parse(current.result);
        remember(prior);
        return prior;
      }
      if (current.expectedHead === null) throw uncertain();
      const headChanged = current.expectedHead !== verified.data.headSha;
      // Only the direct create response proves which PR was created when
      // the branch moved. Never adopt a different head through readback.
      if (headChanged && reconciled) throw uncertain();
      const { legacyNonDraft: _discardUntrustedMark, ...observed } = verified.data;
      const legacyNonDraft = mode === "legacy" && observed.draft === false;
      const final = { ...observed, ...(legacyNonDraft ? { legacyNonDraft: true as const } : {}) };
      board.finishExternal(key, final);
      if (attempt !== null) board.settlePullOpenReceipts(receiptScope, attempt, final);
      remember(final);
      if (headChanged) {
        audit("issue.pull_open_head_changed", verified.data.number, {
          expectedHead: current.expectedHead,
          actualHead: verified.data.headSha,
          message: "The pull request branch head changed after verification.",
        });
      } else if (reconciled) {
        audit(
          "issue.pull_open_reconciled",
          final.number,
          legacyNonDraft ? { repo, draft: false, legacyNonDraft: true } : {},
        );
      }
      return final;
    });
  const matches = (number: number, status: PullRequestIdentity) =>
    status.number === number &&
    status.headRef === head &&
    status.baseRef === base &&
    status.headRepo !== null &&
    (host.sameRepositoryName?.(repo, status.headRepo) ?? repo === status.headRepo);

  const reconcile = async (
    attempt: string | null,
    expectedHead: string | null,
    mode: ClaimMode,
  ) => {
    // A legacy attempt without an immutable head proof remains unresolved.
    if (expectedHead === null) return null;
    try {
      const found = await host.findOpenPullRequest?.(mode === "draft" ? draftPayload : payload);
      if (found == null || found.headSha !== expectedHead || !acceptsDraftState(mode, found.draft))
        return null;
      const status = await host.pullRequestIdentity(repo, found.number);
      if (
        !matches(found.number, status) ||
        status.state !== "open" ||
        status.headSha !== found.headSha
      )
        return null;
      return settle(attempt, found, true, mode);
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
      const mode = inputMode(record.inputHash);
      if (mode === undefined) throw changed();
      if (receipt?.result.attempt !== undefined && receipt.result.attempt !== record.attempt)
        throw uncertain();
      const found = await reconcile(record.attempt, record.expectedHead, mode);
      if (found === null) throw uncertain(mode === "draft");
      return found;
    }
    // Older empty receipts cannot prove which completed generation they belong to.
    if (receipt !== undefined && typeof receipt.result.attempt !== "string") throw uncertain();
    // A changed request with an existing key cannot replace any generation;
    // a new key can change metadata only after the host proves closure.
    if (
      inputMode(record.inputHash) === undefined &&
      (receipt !== undefined || idempotencyKey === undefined)
    )
      throw changed();
    const prior = Opened.parse(record.result);
    const status = await hostCall(() => host.pullRequestIdentity(repo, prior.number));
    if (!matches(prior.number, status)) throw uncertain();
    if (status.state !== "closed") {
      if (inputMode(record.inputHash) === undefined) throw changed();
      return log.transaction(() => {
        const current = board.getExternal(key);
        if (current?.attempt !== record.attempt || current?.result?.number !== prior.number)
          throw uncertain();
        if (receipt?.result.attempt !== undefined && receipt.result.attempt !== record.attempt)
          throw uncertain();
        remember(prior);
        return prior;
      });
    }
    record = claim(await captureHead(), prior.number);
    if (!record.fresh) throw uncertain();
  }
  try {
    return settle(record.attempt, await host.openPullRequest(draftPayload), false, "draft");
  } catch (error) {
    if (error instanceof PullOpenNoEffectError) {
      log.transaction(() => {
        const pending = board.getExternal(key);
        if (pending?.attempt === record.attempt && pending.result === null) {
          board.releaseExternal(key);
          if (idempotencyKey !== undefined)
            board.updateIdempotent(receiptScope, "pr_open", idempotencyKey, retryHash, {});
        }
        audit("issue.pull_open_refused");
      });
      throw safeHostError(error);
    }
    const found = await reconcile(record.attempt, record.expectedHead, "draft");
    if (found !== null) return found;
    audit("issue.pull_open_unknown");
    throw safeHostError(error);
  }
}
