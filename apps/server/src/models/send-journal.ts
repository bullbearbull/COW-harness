import { createHash, randomUUID } from "node:crypto";
import type { LanguageModelMiddleware, LanguageModelUsage } from "ai";
import { asLanguageModelUsage } from "ai/internal";
import type Database from "better-sqlite3";
import type { Clock } from "../clock.js";
import { ReadOwnershipLost } from "../db/read-ownership.js";
import {
  isReadJournalPrompt,
  type ReadCheckoutProof,
  type ReentryLimits,
  type ResumeAttemptKey,
  ResumeStore,
} from "../db/resume-store.js";
import { type CredentialMask, exactCredentialMask, redactText } from "../redaction.js";
import { WorkerBudgetHeld } from "../workers/budget-hold.js";
import { readWorkerResult, workerResultJsonNeedsRedaction } from "../workers/context.js";

export type BeginReadToolReceipt = (
  callId: string,
  name: string,
  input: unknown,
) => (record?: { result: unknown }) => void;

const activeAttempts = new WeakMap<Database.Database, Set<string>>();
export function activeReadAttempts(db: Database.Database) {
  const active = activeAttempts.get(db) ?? new Set<string>();
  activeAttempts.set(db, active);
  return active;
}
export const readAttemptIdentity = (key: ResumeAttemptKey) =>
  JSON.stringify([key.projectId, key.sessionId, key.generation, key.requestKey, key.attempt]);

const refused = () => new Error("The read Worker model journal blocked this step.");
// Only a refusal before the first adapter invocation can prove nothing was sent.
export class ReadWorkerJournalUnsent extends Error {
  constructor(readonly unsentInstructions = 0) {
    super(
      `The read Worker model journal refused the step before sending. Unsent queued instructions: ${unsentInstructions}.`,
    );
  }
}

export class ReadWorkerJournalResultRejected extends Error {
  constructor(
    readonly usage?: LanguageModelUsage,
    readonly resultRedacted = false,
  ) {
    super(refused().message);
  }
}

const rejected = { disposition: "completed_result_rejected" };

function validatedUsage(raw: Parameters<typeof asLanguageModelUsage>[0]) {
  const { inputTokens, outputTokens } = raw;
  const { total, noCache, cacheRead, cacheWrite } = inputTokens;
  const counts = [total, outputTokens.total, noCache, cacheRead, cacheWrite];
  const valid = counts.every(
    (n) => n === undefined || (Number.isSafeInteger(n) && n >= 0 && n <= 1e15),
  );
  const accounted = (noCache ?? 0) + (cacheRead ?? 0) + (cacheWrite ?? 0);
  return valid && (total === undefined || accounted <= total)
    ? asLanguageModelUsage({ inputTokens, outputTokens })
    : undefined;
}

export function readJournalSettingsFingerprint(
  route: string,
  headers: Record<string, string | undefined> | undefined,
): string {
  // The pinned SDK adds only its versioned user agent here. The adapter adds
  // credentials later. Do not silently discard a routing or provider override.
  const pairs = Object.entries(headers ?? {});
  if (pairs.length === 0)
    return createHash("sha256")
      .update(JSON.stringify([route, null]))
      .digest("hex");
  const [name, value] = pairs[0] ?? [];
  if (
    pairs.length !== 1 ||
    name?.toLowerCase() !== "user-agent" ||
    typeof value !== "string" ||
    !/^ai\/[A-Za-z0-9.-]{1,48}$/.test(value)
  )
    throw refused();
  return createHash("sha256")
    .update(JSON.stringify([route, value]))
    .digest("hex");
}

type Generate = Parameters<NonNullable<LanguageModelMiddleware["wrapGenerate"]>>[0]["doGenerate"];
export function readJournalCompletion(
  response: Awaited<ReturnType<Generate>>,
  mask: CredentialMask,
) {
  const usage = validatedUsage(response.usage);
  let resultRedacted = false;
  try {
    if (usage === undefined) throw refused();
    const text = response.content
      .flatMap((part) => (part.type === "text" ? [part.text] : []))
      .join("");
    const redact = (value: string) => redactText(value, mask);
    resultRedacted = redact(text) !== text;
    if (resultRedacted) throw refused();
    readWorkerResult(text, false, redact, (json) => {
      resultRedacted = workerResultJsonNeedsRedaction(json, redact);
      if (resultRedacted) throw refused();
      return false;
    });
    let slot = 0;
    const content = response.content.map((part) => {
      const metadata =
        Reflect.ownKeys(part.providerMetadata ?? {}).length === 0
          ? {}
          : { providerMetadata: part.providerMetadata };
      if (part.type !== "reasoning" && part.type !== "tool-call" && "providerMetadata" in metadata)
        throw refused();
      if (part.type === "text") return { type: part.type, text: part.text };
      if (part.type === "reasoning")
        return {
          type: part.type,
          text: part.text,
          ...metadata,
        };
      if (part.type !== "tool-call" || part.providerExecuted) throw refused();
      // Check the source tokens too: JSON.parse would drop duplicate keys.
      if (workerResultJsonNeedsRedaction(part.input, redact)) {
        resultRedacted = true;
        throw refused();
      }
      return {
        type: part.type,
        toolCallId: part.toolCallId,
        toolName: part.toolName,
        slot: slot++,
        input: part.input.trim() === "" ? {} : JSON.parse(part.input),
        ...metadata,
      };
    });
    const id = response.response?.id;
    const providerId =
      id && /^[A-Za-z0-9._:-]{1,128}$/.test(id) && redact(id) === id && !mask.ranges(id).length
        ? { providerId: id }
        : {};
    return {
      usage,
      content,
      result: { content, finishReason: response.finishReason.unified, ...providerId },
      counters: {
        inputTokens: usage.inputTokens ?? null,
        outputTokens: usage.outputTokens ?? null,
        cacheReadTokens: usage.inputTokenDetails.cacheReadTokens ?? null,
        cacheWriteTokens: usage.inputTokenDetails.cacheWriteTokens ?? null,
      },
    };
  } catch {
    throw new ReadWorkerJournalResultRejected(usage, resultRedacted);
  }
}

export function readWorkerSendJournal(
  sqlite: Database.Database,
  clock: Clock,
  sessionId: string,
  role: string,
  mask: CredentialMask = exactCredentialMask(""),
  checkTime?: () => void,
  observePreflight?: (notSent: Promise<boolean>) => void,
  assertOwner?: (settleAborted?: boolean) => void,
  settingsFingerprint?: string | null,
  readLimits?: () => ReentryLimits | undefined,
  assertBudget?: () => void,
  checkout?: ReadCheckoutProof,
) {
  const row = sqlite
    .prepare(`SELECT s.id AS sessionId, i.project_id AS projectId
    FROM agent_session s JOIN issue i ON i.id = s.issue_id
    WHERE s.id = ? AND s.role_id = ? AND s.writes = 0`)
    .get(sessionId, role) as { sessionId: string; projectId: string } | undefined;
  if (!row) throw refused();
  const store = new ResumeStore(sqlite, mask);
  const owner =
    assertOwner === undefined
      ? undefined
      : (sqlite
          .prepare(`SELECT generation FROM read_worker_owner
      WHERE project_id = ? AND session_id = ? AND role_id = ? AND phase = 'running'`)
          .get(row.projectId, row.sessionId, role) as { generation: number } | undefined);
  if (assertOwner !== undefined && !owner) throw refused();
  const scope = { ...row, generation: owner?.generation ?? 1 };
  const newStep = () => ({
    key: { ...scope, requestKey: randomUUID() },
    attempts: 0,
    blocked: false,
  });
  let step = newStep();
  let bind: BeginReadToolReceipt | undefined;
  let turnAttempt: ResumeAttemptKey | undefined;
  const middleware: LanguageModelMiddleware = {
    wrapGenerate: async ({ doGenerate, params, model }) => {
      turnAttempt = undefined;
      assertOwner?.();
      const current = step;
      if (current.blocked) throw refused();
      assertBudget?.();
      const attempt = ++current.attempts;
      const { headers, abortSignal, ...input } = params;
      // Resolve before entering the adapter, never from the adapter's settlement.
      let preflight: ((notSent: boolean) => void) | undefined;
      if (attempt === 1 && observePreflight) {
        observePreflight(
          new Promise<boolean>((resolve) => {
            preflight = resolve;
          }),
        );
      }
      try {
        abortSignal?.throwIfAborted();
        if (!isReadJournalPrompt(input.prompt)) throw refused();
        if (settingsFingerprint === null && assertOwner !== undefined) throw refused();
        const binding =
          settingsFingerprint == null || assertOwner === undefined
            ? undefined
            : {
                roleId: role,
                expectedGeneration: scope.generation,
                settingsFingerprint: readJournalSettingsFingerprint(settingsFingerprint, headers),
              };
        store.startJournalAttempt(
          current.key,
          binding,
          { ...input, provider: model.provider, model: model.modelId },
          attempt,
          clock.iso(),
          readLimits?.(),
          checkout,
        );
        if (binding) turnAttempt = { ...current.key, attempt };
      } catch {
        current.blocked = true;
        preflight?.(true);
        throw attempt === 1 ? new ReadWorkerJournalUnsent() : refused();
      }
      const response = await Promise.resolve()
        .then(async () => {
          try {
            assertOwner?.();
          } catch (error) {
            if (error instanceof ReadOwnershipLost) {
              current.blocked = true;
              try {
                store.finishAttempt(current.key, attempt, "failed", null, clock.iso(), {
                  disposition: "not_sent_ownership_lost",
                });
              } catch {
                // A failed write leaves this exact attempt fenced, never replayable.
              }
              preflight?.(true);
            } else preflight?.(false);
            throw error;
          }
          try {
            checkTime?.();
            abortSignal?.throwIfAborted();
          } catch {
            current.blocked = true;
            try {
              store.finishAttempt(current.key, attempt, "failed", null, clock.iso(), {
                disposition: "not_sent_deadline_or_abort",
              });
            } catch {
              // A storage failure cannot make a step safe to send.
            }
            preflight?.(true);
            throw attempt === 1 ? new ReadWorkerJournalUnsent() : refused();
          }
          try {
            assertBudget?.();
          } catch (error) {
            current.blocked = true;
            preflight?.(true);
            try {
              store.finishAttempt(current.key, attempt, "failed", null, clock.iso(), {
                disposition: "not_sent_budget_stop",
              });
            } catch {
              // Failing to record refusal must not send or authorize replay.
            }
            throw error;
          }
          preflight?.(false);
          const active = activeReadAttempts(sqlite);
          const id = readAttemptIdentity({ ...current.key, attempt });
          active.add(id);
          try {
            return await doGenerate();
          } finally {
            active.delete(id);
          }
        })
        .catch((error: unknown) => {
          if (error instanceof WorkerBudgetHeld) throw error;
          if (current.blocked && error instanceof ReadOwnershipLost) throw error;
          assertOwner?.(abortSignal?.aborted);
          if (current.blocked) {
            if (error instanceof ReadWorkerJournalUnsent) throw error;
            throw refused();
          }
          try {
            if (!store.finishAttempt(current.key, attempt, "unknown", null, clock.iso()))
              throw refused();
          } catch {
            current.blocked = true;
            throw refused();
          }
          // Preserve existing SDK retry classification for upstream failures only.
          throw error;
        });
      // A still-current runtime may settle its already-started aborted attempt
      // after terminal commit, but cannot admit more model or tool work.
      assertOwner?.(abortSignal?.aborted);
      current.blocked = true;
      if (abortSignal?.aborted) {
        try {
          store.finishAttempt(current.key, attempt, "failed", null, clock.iso(), {
            disposition: "late_after_abort",
          });
        } catch {
          // Leave the durable attempt fenced if the marker cannot be committed.
        }
        throw refused();
      }
      let completion: ReturnType<typeof readJournalCompletion> | undefined;
      try {
        completion = readJournalCompletion(response, mask);
        const { content, result, counters } = completion;
        if (
          !store.finishAttempt(
            current.key,
            attempt,
            "completed",
            counters,
            clock.iso(),
            result,
            model.provider,
          )
        )
          throw refused();
        if (assertOwner !== undefined) {
          const calls = content.filter((part) => part.type === "tool-call");
          bind = (callId, name, input) => {
            const [part, duplicate] = calls.filter((call) => call.toolCallId === callId);
            if (!part || duplicate || part.toolName !== name) throw refused();
            const digest = store.toolInputDigest(name, input);
            if (digest !== store.toolInputDigest(part.toolName, part.input)) throw refused();
            assertOwner();
            const owner = sqlite
              .prepare(`SELECT generation FROM read_worker_owner
              WHERE project_id = ? AND role_id = ? AND session_id = ?`)
              .get(row.projectId, role, row.sessionId) as { generation: number } | undefined;
            if (!owner) throw refused();
            const key = { ...current.key, ...owner, roleId: role, attempt, slot: part.slot };
            // Even a confirmed candidate does not authorize live tool replay.
            if (!store.startToolReceipt(key, digest)) throw refused();
            return (record) => {
              assertOwner();
              if (!store.finishToolReceipt(key, digest, record)) throw refused();
            };
          };
        }
      } catch (error) {
        try {
          store.finishAttempt(current.key, attempt, "failed", null, clock.iso(), rejected);
        } catch {
          // If even the marker cannot commit, do not unblock the started attempt.
        }
        throw error instanceof ReadWorkerJournalResultRejected
          ? error
          : new ReadWorkerJournalResultRejected(completion?.usage);
      }
      return response;
    },
  };
  return {
    middleware,
    beginToolReceipt: ((...args) => {
      if (!bind) throw refused();
      return bind(...args);
    }) satisfies BeginReadToolReceipt,
    takeTurnAttempt: () => {
      const key = turnAttempt;
      turnAttempt = undefined;
      return key;
    },
    nextStep: () => {
      bind = undefined;
      turnAttempt = undefined;
      step = newStep();
    },
  };
}
