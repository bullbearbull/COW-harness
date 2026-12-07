import { randomUUID } from "node:crypto";
import type { LanguageModelMiddleware, LanguageModelUsage } from "ai";
import { asLanguageModelUsage } from "ai/internal";
import type Database from "better-sqlite3";
import type { Clock } from "../clock.js";
import { ResumeStore } from "../db/resume-store.js";
import { type CredentialMask, exactCredentialMask, redactText } from "../redaction.js";
import { readWorkerResult, workerResultJsonNeedsRedaction } from "../workers/context.js";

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
  constructor(readonly usage?: LanguageModelUsage) {
    super(refused().message);
  }
}

const rejected = { disposition: "completed_result_rejected" };

export function readWorkerSendJournal(
  sqlite: Database.Database,
  clock: Clock,
  sessionId: string,
  role: string,
  mask: CredentialMask = exactCredentialMask(""),
  checkTime?: () => void,
) {
  const row = sqlite
    .prepare(`SELECT s.id AS sessionId, i.project_id AS projectId
    FROM agent_session s JOIN issue i ON i.id = s.issue_id
    WHERE s.id = ? AND s.role_id = ? AND s.writes = 0`)
    .get(sessionId, role) as { sessionId: string; projectId: string } | undefined;
  if (!row) throw refused();
  const store = new ResumeStore(sqlite, mask);
  const scope = { ...row, generation: 1 };
  const newStep = () => ({
    key: { ...scope, requestKey: randomUUID() },
    attempts: 0,
    blocked: false,
  });
  let step = newStep();
  const middleware: LanguageModelMiddleware = {
    wrapGenerate: async ({ doGenerate, params, model }) => {
      const current = step;
      if (current.blocked) throw refused();
      const attempt = ++current.attempts;
      const { headers: _headers, abortSignal, ...input } = params;
      try {
        abortSignal?.throwIfAborted();
        for (const message of input.prompt) {
          if (message.role === "system") continue;
          for (const part of message.content) {
            if (
              part.type !== "text" &&
              part.type !== "reasoning" &&
              part.type !== "tool-call" &&
              (part.type !== "tool-result" || part.output.type === "content")
            )
              throw refused();
          }
        }
        store.createGeneration(scope, clock.iso());
        const { replay } = store.recordIntent(
          current.key,
          {
            ...input,
            provider: model.provider,
            model: model.modelId,
          },
          [],
          clock.iso(),
          "sdk-input",
        );
        if (replay !== attempt > 1 || !store.startAttempt(current.key, attempt, clock.iso()))
          throw refused();
      } catch {
        current.blocked = true;
        throw attempt === 1 ? new ReadWorkerJournalUnsent() : refused();
      }
      const response = await Promise.resolve()
        .then(() => {
          try {
            checkTime?.();
            abortSignal?.throwIfAborted();
          } catch (error) {
            current.blocked = true;
            store.finishAttempt(current.key, attempt, "failed", null, clock.iso(), {
              disposition: "not_sent_deadline_or_abort",
            });
            throw error;
          }
          return doGenerate();
        })
        .catch((error: unknown) => {
          if (current.blocked) throw refused();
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
      current.blocked = true;
      try {
        const text = response.content
          .flatMap((part) => (part.type === "text" ? [part.text] : []))
          .join("");
        const redact = (value: string) => redactText(value, mask);
        if (redact(text) !== text) throw refused();
        readWorkerResult(text, false, redact, (json) => {
          if (workerResultJsonNeedsRedaction(json, redact)) throw refused();
          return false;
        });
        let slot = 0;
        const content = response.content.map((part) => {
          const metadata =
            Reflect.ownKeys(part.providerMetadata ?? {}).length === 0
              ? {}
              : { providerMetadata: part.providerMetadata };
          if (
            part.type !== "reasoning" &&
            part.type !== "tool-call" &&
            "providerMetadata" in metadata
          )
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
          if (workerResultJsonNeedsRedaction(part.input, redact)) throw refused();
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
        const { inputTokens, outputTokens } = response.usage;
        if (
          !store.finishAttempt(
            current.key,
            attempt,
            "completed",
            {
              inputTokens: inputTokens.total ?? null,
              outputTokens: outputTokens.total ?? null,
              cacheReadTokens: inputTokens.cacheRead ?? null,
              cacheWriteTokens: inputTokens.cacheWrite ?? null,
            },
            clock.iso(),
            { content, finishReason: response.finishReason.unified, ...providerId },
            model.provider,
          )
        )
          throw refused();
      } catch {
        try {
          store.finishAttempt(current.key, attempt, "failed", null, clock.iso(), rejected);
        } catch {
          // If even the marker cannot commit, do not unblock the started attempt.
        }
        const { inputTokens, outputTokens } = response.usage;
        const { total, noCache, cacheRead, cacheWrite } = inputTokens;
        const counts = [total, outputTokens.total, noCache, cacheRead, cacheWrite];
        const valid = counts.every(
          (n) => n === undefined || (Number.isSafeInteger(n) && n >= 0 && n <= 1e15),
        );
        const accounted = (noCache ?? 0) + (cacheRead ?? 0) + (cacheWrite ?? 0);
        const usage =
          valid && (total === undefined || accounted <= total)
            ? asLanguageModelUsage({ inputTokens, outputTokens })
            : undefined;
        throw new ReadWorkerJournalResultRejected(usage);
      }
      return response;
    },
  };
  return {
    middleware,
    nextStep: () => {
      step = newStep();
    },
  };
}
