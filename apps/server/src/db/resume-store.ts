import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { generateText, type ModelMessage, modelMessageSchema } from "ai";
import Database from "better-sqlite3";
import { z } from "zod";
import { validateRepo } from "../../../../packages/repo-host/src/names.js";
import {
  type CredentialMask,
  reasoningSignatureHasCredential,
  redactText,
  sensitiveField,
} from "../redaction.js";

export const RESUME_MAX_BYTES = 8 * 1024 * 1024;
const MAX_REFS = 4096;
const USAGE_COUNTERS = new Set([
  "inputTokens",
  "outputTokens",
  "cacheReadTokens",
  "cacheWriteTokens",
]);
const OPAQUE_RUN = /[A-Za-z0-9+./=_-]{512}/;

function timestamp(at: string): string {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(at) || !Number.isFinite(Date.parse(at)))
    throw new Error("invalid resume timestamp");
  return at;
}

type Scope = { projectId: string; sessionId: string; generation: number };
type Request = Scope & { requestKey: string };
export type ResumeAttemptKey = Request & { attempt: number };
const ReentryLimits = z.object({
  steps: z.number().int().nonnegative(),
  millis: z.number().int().nonnegative(),
});
export type ReentryLimits = z.infer<typeof ReentryLimits>;
const reentryId = (key: ResumeAttemptKey) =>
  `read-reentry-v1:${digest(JSON.stringify([...request(key), key.attempt]))}`;
const reentryDigest = (key: ResumeAttemptKey, hash: string, payload: unknown) =>
  digest(JSON.stringify([reentryId(key), hash, payload]));

export interface ReadCheckoutProof {
  readonly repository: string;
  readonly head: string;
}
type CheckoutBoundary = { ownerGeneration: number; checkpoint: number; fingerprint: string };
const checkoutId = (key: ResumeAttemptKey) =>
  `read-checkout-v1:${digest(JSON.stringify([...request(key), key.attempt]))}`;

type ConsumedOwner = Scope & { roleId: string; bootId: string; checkpoint: number };
type ReentryCall = { slot: number; toolName: string; input: unknown };
const consumedId = (owner: Scope & { roleId: string }) =>
  `read-consumed-v1:${digest(JSON.stringify([...scope(owner), owner.roleId]))}`;
const settlementId = (owner: Scope & { roleId: string }) =>
  `read-settlement-v1:${digest(consumedId(owner))}`;
const consumedBinding = z.tuple([
  z.string().min(1),
  z.number().int().nonnegative(),
  z.number().int().positive(),
  z.string().min(1),
  z.number().int(),
  z.number().int().positive(),
  z.string().min(1),
  z.number().int().positive(),
  z.string().regex(/^[0-9a-f]{64}$/),
  z.array(z.number().int().nonnegative()),
]);
type ConsumedBinding = z.infer<typeof consumedBinding>;
const readTools = new Set("read_file list_dir search_code git_status git_diff git_log".split(" "));

type Outcome = "completed" | "failed" | "unknown";
type ToolReceipt = Request & { roleId: string; attempt: number; slot: number };
const toolReceiptWhere = `project_id = ? AND session_id = ? AND generation = ?
  AND request_key = ? AND role_id = ? AND attempt = ? AND slot = ?`;
const receiptKey = (key: ToolReceipt) => [
  ...request(key),
  key.roleId,
  positive(key.attempt),
  positive(key.slot + 1) - 1,
];
type Ref = { eventSeq: number; digest: string; contentBytes: number };

function digest(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function positive(value: number): number {
  if (!Number.isSafeInteger(value) || value < 1) throw new Error("invalid resume sequence");
  return value;
}

function scope(key: Scope) {
  if (!key.projectId || !key.sessionId) throw new Error("invalid resume scope");
  return [key.projectId, key.sessionId, positive(key.generation)] as const;
}

function request(key: Request) {
  if (
    !key.requestKey ||
    key.requestKey.length > 256 ||
    redactText(key.requestKey) !== key.requestKey
  )
    throw new Error("invalid resume request key");
  return [...scope(key), key.requestKey] as const;
}

type SerializeMode = "sdk-input" | "sdk-result";

function ownData(value: unknown, key: string): unknown {
  if (typeof value !== "object" || value === null) return undefined;
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  return descriptor?.enumerable && "value" in descriptor ? descriptor.value : undefined;
}

/** Shared normalized SDK input boundary for admission and stored replay. */
export function isReadJournalPrompt(prompt: unknown): boolean {
  if (!Array.isArray(prompt)) return false;
  return prompt.every((message: unknown) => {
    const role = ownData(message, "role");
    const content = ownData(message, "content");
    if (role === "system") return typeof content === "string";
    if ((role !== "user" && role !== "assistant" && role !== "tool") || !Array.isArray(content))
      return false;
    return content.every((part: unknown) => {
      const type = ownData(part, "type");
      if (type === "text" || type === "reasoning") return typeof ownData(part, "text") === "string";
      if (type !== "tool-call" && type !== "tool-result") return false;
      if (
        typeof ownData(part, "toolCallId") !== "string" ||
        typeof ownData(part, "toolName") !== "string"
      )
        return false;
      if (type === "tool-call") return ownData(part, "input") !== undefined;
      const output = ownData(part, "output");
      const kind = ownData(output, "type");
      const value = ownData(output, "value");
      if (kind === "text" || kind === "error-text") return typeof value === "string";
      if (kind === "json" || kind === "error-json") return value !== undefined;
      return kind === "execution-denied";
    });
  });
}

function onlyField(value: unknown, key: string): unknown {
  const field = ownData(value, key);
  if (field === undefined || Reflect.ownKeys(value as object).length !== 1)
    throw new Error("unsafe resume snapshot");
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null)
    throw new Error("invalid resume snapshot");
  return field;
}

function serializeReasoningSignature(options: unknown, mask: CredentialMask): string {
  const anthropic = onlyField(options, "anthropic");
  const key = ownData(anthropic, "redactedData") === undefined ? "signature" : "redactedData";
  const signature = onlyField(anthropic, key);
  if (
    typeof signature !== "string" ||
    signature.length > 32 * 1024 ||
    !/^[A-Za-z0-9+/]+={0,2}$/.test(signature) ||
    Buffer.from(signature, "base64").toString("base64") !== signature ||
    reasoningSignatureHasCredential(signature, mask)
  )
    throw new Error("unsafe resume snapshot");
  return JSON.stringify({ anthropic: { [key]: signature } });
}

const DIRECT_CALLER = '{"anthropic":{"caller":{"type":"direct"}}}';

function serializeDirectCaller(options: unknown): string {
  const caller = onlyField(onlyField(options, "anthropic"), "caller");
  if (
    ownData(caller, "type") !== "direct" ||
    (Object.getPrototypeOf(caller) !== Object.prototype &&
      Object.getPrototypeOf(caller) !== null) ||
    Reflect.ownKeys(caller as object).some((key) => key !== "type" && key !== "toolId")
  )
    throw new Error("unsafe resume snapshot");
  const toolId = Object.getOwnPropertyDescriptor(caller, "toolId");
  if (toolId !== undefined && (!("value" in toolId) || toolId.value !== undefined))
    throw new Error("unsafe resume snapshot");
  return DIRECT_CALLER;
}

const MiniMaxMessagesOptions = z.strictObject({
  anthropic: z.strictObject({
    effort: z.enum(["low", "medium", "high", "max"]).optional(),
    thinking: z.strictObject({ type: z.literal("adaptive") }).optional(),
    structuredOutputMode: z.literal("outputFormat").optional(),
  }),
});

function serialize(
  input: unknown,
  mask: CredentialMask,
  mode?: SerializeMode,
  provider?: string,
): string {
  const sdkInput = mode === "sdk-input";
  const messagesAdapter =
    provider === "anthropic.messages" || provider === "minimax-anthropic.messages";
  const directCalls = new Map<unknown, unknown>();
  let bytes = 0;
  const chunks: string[] = [];
  const push = (chunk: string) => {
    bytes += Buffer.byteLength(chunk);
    if (bytes > RESUME_MAX_BYTES) throw new Error("resume snapshot exceeds 8 MiB");
    chunks.push(chunk);
  };
  const safeString = (value: string) => {
    if (Buffer.byteLength(value) > RESUME_MAX_BYTES)
      throw new Error("resume snapshot exceeds 8 MiB");
    // Reject opaque blobs before invoking scanners with URL and entropy patterns.
    if (
      OPAQUE_RUN.test(value) ||
      mask.ranges(value).length !== 0 ||
      redactText(value, mask) !== value
    )
      throw new Error("unsafe resume snapshot");
    push(JSON.stringify(value));
  };
  const visit = (value: unknown, path: (string | number)[], role?: unknown) => {
    if (path.length > 64) throw new Error("invalid resume snapshot");
    if (typeof value === "string") return safeString(value);
    if (
      value === null ||
      typeof value === "boolean" ||
      (typeof value === "number" && Number.isFinite(value))
    )
      return push(JSON.stringify(value));
    if (typeof value !== "object") throw new Error("invalid resume snapshot");
    if (Array.isArray(value)) {
      if (value.length > RESUME_MAX_BYTES || Reflect.ownKeys(value).length !== value.length + 1)
        throw new Error("invalid resume snapshot");
      push("[");
      for (let i = 0; i < value.length; i++) {
        if (i) push(",");
        const descriptor = Object.getOwnPropertyDescriptor(value, i);
        if (!descriptor || !("value" in descriptor)) throw new Error("invalid resume snapshot");
        visit(descriptor.value, [...path, i], role);
      }
      push("]");
      return;
    }
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null)
      throw new Error("invalid resume snapshot");
    const keys = Object.keys(value).sort();
    if (
      Reflect.ownKeys(value).length !==
      keys.length +
        (sdkInput && Object.getOwnPropertyDescriptor(value, "~standard")?.enumerable === false
          ? 1
          : 0)
    )
      throw new Error("invalid resume snapshot");
    push("{");
    let emitted = false;
    for (const key of keys) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (!descriptor || !("value" in descriptor)) throw new Error("invalid resume snapshot");
      if (sdkInput && descriptor.value === undefined) continue;
      if (
        sdkInput &&
        path.length === 0 &&
        key === "providerOptions" &&
        provider === "minimax-anthropic.messages"
      ) {
        if (emitted) push(",");
        emitted = true;
        push('"providerOptions":');
        visit(MiniMaxMessagesOptions.parse(descriptor.value), [key]);
        continue;
      }
      const promptPart =
        sdkInput &&
        key === "providerOptions" &&
        path.length === 4 &&
        path[0] === "prompt" &&
        typeof path[1] === "number" &&
        path[2] === "content" &&
        typeof path[3] === "number";
      const resultPart =
        mode === "sdk-result" &&
        key === "providerMetadata" &&
        path.length === 2 &&
        path[0] === "content" &&
        typeof path[1] === "number";
      if (messagesAdapter && (promptPart || resultPart)) {
        const type = ownData(value, "type");
        const callId = ownData(value, "toolCallId");
        const name = ownData(value, "toolName");
        if (
          promptPart &&
          role === "tool" &&
          type === "tool-result" &&
          typeof callId === "string" &&
          typeof name === "string" &&
          directCalls.get(callId) === name
        ) {
          // AI SDK copies caller onto the client result. The Messages adapter
          // ignores it there; retain the metadata only on the paired tool call.
          serializeDirectCaller(descriptor.value);
          continue;
        }
        if (
          (resultPart || role === "assistant") &&
          (type === "reasoning" || type === "tool-call")
        ) {
          const serialized =
            type === "reasoning"
              ? serializeReasoningSignature(descriptor.value, mask)
              : serializeDirectCaller(descriptor.value);
          if (
            promptPart &&
            type === "tool-call" &&
            typeof callId === "string" &&
            typeof name === "string"
          )
            directCalls.set(callId, name);
          if (emitted) push(",");
          emitted = true;
          push(JSON.stringify(key));
          push(":");
          push(serialized);
          continue;
        }
      }
      const isCounter =
        USAGE_COUNTERS.has(key) &&
        (descriptor.value === null ||
          (Number.isSafeInteger(descriptor.value) && descriptor.value >= 0));
      if (
        (!isCounter && sensitiveField(key, descriptor.value, "audit")) ||
        /^(?:auth|apikey|privatekey)$/i.test(key.replace(/[^a-z]/gi, ""))
      )
        throw new Error("unsafe resume snapshot");
      if (emitted) push(",");
      emitted = true;
      safeString(key);
      push(":");
      visit(
        descriptor.value,
        [...path, key],
        path.length === 2 &&
          path[0] === "prompt" &&
          typeof path[1] === "number" &&
          key === "content"
          ? ownData(value, "role")
          : role,
      );
    }
    push("}");
  };
  visit(input, []);
  return chunks.join("");
}

export function recordResumeAttemptUsage(
  db: Database.Database,
  key: ResumeAttemptKey,
  eventId: string,
) {
  const { changes } = db
    .prepare(`INSERT INTO resume_attempt_usage
    SELECT ?, ?, ?, ?, ?, seq FROM event WHERE id = ?`)
    .run(...request(key), positive(key.attempt), eventId);
  if (changes !== 1) throw new Error("missing model turn for resume attempt");
}

/** Private durable records only. No writes to the event log and no model dispatch. */
export class ResumeStore {
  constructor(
    private readonly sqlite: Database.Database,
    private readonly mask: CredentialMask,
  ) {
    if (typeof mask?.ranges !== "function") throw new Error("resume credential mask is required");
  }

  #writeRequest(key: Request) {
    const args = request(key);
    if (
      this.mask.ranges(key.requestKey).length !== 0 ||
      redactText(key.requestKey, this.mask) !== key.requestKey
    )
      throw new Error("invalid resume request key");
    return args;
  }

  latestCheckpoint(
    key: Scope,
  ): { version: number; eventSeq: number; summaryVersion: number | null } | undefined {
    return this.sqlite
      .prepare(`SELECT version, event_seq AS eventSeq, summary_version AS summaryVersion
      FROM resume_checkpoint WHERE project_id = ? AND session_id = ? AND generation = ?
      ORDER BY version DESC LIMIT 1`)
      .get(...scope(key)) as ReturnType<ResumeStore["latestCheckpoint"]>;
  }

  readIntent(key: Request):
    | {
        snapshotId: string;
        input: unknown;
        refs: Ref[];
        verifiedBytes: number;
        formatVersion: number;
      }
    | undefined {
    const row = this.sqlite
      .prepare(`SELECT s.snapshot_id AS snapshotId, s.input_json AS inputJson, s.verified_bytes AS verifiedBytes, s.format_version AS formatVersion
      FROM resume_model_request r JOIN resume_request_snapshot s USING (project_id, snapshot_id)
      WHERE r.project_id = ? AND r.session_id = ? AND r.generation = ? AND r.request_key = ?`)
      .get(...request(key)) as
      | { snapshotId: string; inputJson: string; verifiedBytes: number; formatVersion: number }
      | undefined;
    if (!row) return undefined;
    const refs = this.sqlite
      .prepare(`SELECT event_seq AS eventSeq, digest, content_bytes AS contentBytes
      FROM resume_snapshot_ref WHERE project_id = ? AND snapshot_id = ? ORDER BY ordinal`)
      .all(key.projectId, row.snapshotId) as Ref[];
    return {
      snapshotId: row.snapshotId,
      input: JSON.parse(row.inputJson),
      refs,
      verifiedBytes: row.verifiedBytes,
      formatVersion: row.formatVersion,
    };
  }

  readAttempt(
    key: Request,
    attempt: number,
  ):
    | {
        startedAt: string;
        outcome: Outcome | null;
        usage: unknown;
        result: unknown;
        finishedAt: string | null;
      }
    | undefined {
    const row = this.sqlite
      .prepare(`SELECT started_at AS startedAt, outcome, usage_json AS usageJson, result_json AS resultJson,
        finished_at AS finishedAt FROM resume_model_attempt
      WHERE project_id = ? AND session_id = ? AND generation = ? AND request_key = ? AND attempt = ?`)
      .get(...request(key), positive(attempt)) as
      | {
          startedAt: string;
          outcome: Outcome | null;
          usageJson: string | null;
          resultJson: string | null;
          finishedAt: string | null;
        }
      | undefined;
    if (!row) return undefined;
    return {
      startedAt: row.startedAt,
      outcome: row.outcome,
      usage: row.usageJson === null ? null : JSON.parse(row.usageJson),
      result: row.resultJson === null ? null : JSON.parse(row.resultJson),
      finishedAt: row.finishedAt,
    };
  }

  toolInputDigest(name: string, input: unknown): string {
    return digest(serialize([name, input], this.mask));
  }

  /** At most one exact candidate; no replay or consumption is performed here. */
  readToolReceipt(key: ToolReceipt, inputDigest: string) {
    const row = this.sqlite
      .prepare(`SELECT input_digest AS digest, outcome, result_json AS json
        FROM read_worker_receipt WHERE ${toolReceiptWhere}`)
      .get(...receiptKey(key)) as
      | { digest: string; outcome: string; json: string | null }
      | undefined;
    if (!row) return { kind: "missing" } as const;
    if (row.digest !== inputDigest) return { kind: "conflict" } as const;
    if (row.outcome !== "confirmed" || row.json === null) return { kind: "hold" } as const;
    return { kind: "candidate", result: JSON.parse(row.json) as unknown } as const;
  }

  #reentryBoundary(key: ResumeAttemptKey) {
    return this.sqlite
      .prepare(`SELECT b.role_id AS roleId, b.owner_generation AS ownerGeneration,
      b.checkpoint, b.settings_fingerprint AS settingsFingerprint, r.fingerprint,
      json_extract(s.input_json, '$.provider') AS provider, json_extract(s.input_json, '$.model') AS model
      FROM resume_model_boundary b JOIN resume_model_request r USING (project_id, session_id, generation, request_key)
      JOIN resume_request_snapshot s USING (project_id, snapshot_id)
      WHERE b.project_id=? AND b.session_id=? AND b.generation=? AND b.request_key=? AND b.attempt=?`)
      .get(...request(key), positive(key.attempt)) as
      | {
          roleId: string;
          ownerGeneration: number;
          checkpoint: number;
          settingsFingerprint: string;
          fingerprint: string;
          provider: string;
          model: string;
        }
      | undefined;
  }

  /** Match the SDK transcript to the preceding bound snapshot, model reply, and receipts. */
  verifyReentryConversation(key: ResumeAttemptKey, prompt: unknown): boolean {
    try {
      const boundary = this.#reentryBoundary(key);
      if (!boundary || !Array.isArray(prompt) || boundary.checkpoint < 1) return false;
      if (boundary.checkpoint === 1) {
        return (
          prompt.every((m) => m.role === "system" || m.role === "user") &&
          !this.sqlite
            .prepare(`SELECT 1 FROM resume_model_request r
            WHERE project_id=? AND session_id=? AND (generation<>? OR request_key<>?)
              AND NOT EXISTS (SELECT 1 FROM resume_model_boundary b
                WHERE (b.project_id,b.session_id,b.generation,b.request_key) =
                  (r.project_id,r.session_id,r.generation,r.request_key)
                  AND b.role_id=? AND (b.owner_generation,b.checkpoint) > (?,1))`)
            .get(...request(key), boundary.roleId, boundary.ownerGeneration)
        );
      }
      // prepareStep increments the owner checkpoint before journaling; SDK retries share it.
      const previous = this.sqlite
        .prepare(`SELECT generation, request_key AS requestKey, MAX(attempt) AS attempt
        FROM resume_model_boundary WHERE project_id=? AND session_id=? AND role_id=?
          AND owner_generation=? AND checkpoint=? GROUP BY generation, request_key LIMIT 2`)
        .all(
          key.projectId,
          key.sessionId,
          boundary.roleId,
          boundary.ownerGeneration,
          boundary.checkpoint - 1,
        ) as Array<Pick<ResumeAttemptKey, "generation" | "requestKey" | "attempt">>;
      const [prior, ambiguous] = previous;
      if (
        !prior ||
        ambiguous ||
        prior.generation !== key.generation ||
        prior.requestKey === key.requestKey
      )
        return false;
      const priorKey = { ...key, ...prior };
      const replay = this.verifyReplay(priorKey, prior.attempt, boundary);
      const prefix = replay.kind === "verified" ? ownData(replay.input, "prompt") : undefined;
      const model = this.readAttempt(priorKey, prior.attempt);
      const content = ownData(model?.result, "content");
      if (
        model?.outcome !== "completed" ||
        !Array.isArray(content) ||
        !Array.isArray(prefix) ||
        !isDeepStrictEqual(prefix, prompt.slice(0, prefix.length))
      )
        return false;
      const assistant = [];
      const results: Array<{ toolCallId: string } & Record<string, unknown>> = [];
      for (const part of content) {
        const { providerMetadata, slot, ...body } = part;
        if (body.type === "text" && body.text === "" && providerMetadata === undefined) continue;
        if (body.type === "tool-call") {
          if (slot !== results.length || results.some((r) => r.toolCallId === body.toolCallId))
            return false;
          const receipt = this.readToolReceipt(
            { ...priorKey, slot, roleId: boundary.roleId },
            this.toolInputDigest(body.toolName, body.input),
          );
          if (receipt.kind !== "candidate") return false;
          results.push({
            type: "tool-result",
            toolCallId: body.toolCallId,
            toolName: body.toolName,
            output: {
              type: typeof receipt.result === "string" ? "text" : "json",
              value: receipt.result,
            },
          });
        } else if (body.type !== "text" && body.type !== "reasoning") return false;
        assistant.push(
          providerMetadata === undefined ? body : { ...body, providerOptions: providerMetadata },
        );
      }
      let index = prefix.length;
      if (assistant.length) {
        const next = prompt[index++];
        if (next?.role !== "assistant" || !Array.isArray(next.content)) return false;
        const actual = next.content.map(({ providerExecuted, ...part }: Record<string, unknown>) =>
          providerExecuted === false || providerExecuted === undefined
            ? part
            : { ...part, providerExecuted },
        );
        if (
          !isDeepStrictEqual(
            { ...next, content: actual },
            { role: "assistant", content: assistant },
          )
        )
          return false;
      }
      if (results.length && !isDeepStrictEqual(prompt[index++], { role: "tool", content: results }))
        return false;
      return prompt.slice(index).every((m) => m.role === "user");
    } catch {
      return false;
    }
  }

  #saveReentry(key: ResumeAttemptKey, counters: ReentryLimits, at: string) {
    const boundary = this.#reentryBoundary(key);
    const limits = ReentryLimits.safeParse(counters);
    if (!boundary || !limits.success) return;
    const payload = [
      boundary.ownerGeneration,
      boundary.checkpoint,
      limits.data.steps,
      limits.data.millis,
    ];
    const json = JSON.stringify([payload, reentryDigest(key, boundary.fingerprint, payload)]);
    this.sqlite
      .prepare(`INSERT INTO resume_request_snapshot
      (project_id, snapshot_id, input_json, verified_bytes, created_at) VALUES (?, ?, ?, ?, ?)`)
      .run(key.projectId, reentryId(key), json, Buffer.byteLength(json), at);
  }

  #validCheckout(value: unknown): ReadCheckoutProof | undefined {
    const repository = ownData(value, "repository");
    const head = ownData(value, "head");
    if (
      typeof repository !== "string" ||
      repository.length > 180 ||
      typeof head !== "string" ||
      !/^[0-9a-f]{64}$/u.test(head) ||
      redactText(repository, this.mask) !== repository ||
      this.mask.ranges(head).length !== 0
    )
      return;
    try {
      validateRepo(repository);
      return { repository, head };
    } catch {
      return;
    }
  }

  #checkoutDigest(key: ResumeAttemptKey, boundary: CheckoutBoundary, checkout: ReadCheckoutProof) {
    return digest(
      JSON.stringify([
        checkoutId(key),
        boundary.ownerGeneration,
        boundary.checkpoint,
        boundary.fingerprint,
        checkout.repository,
        checkout.head,
      ]),
    );
  }

  #readCheckout(key: ResumeAttemptKey, boundary: CheckoutBoundary) {
    const row = this.sqlite
      .prepare(`SELECT input_json AS json FROM resume_request_snapshot
      WHERE project_id=? AND snapshot_id=? AND format_version=1
        AND verified_bytes=length(CAST(input_json AS BLOB)) AND verified_bytes<=512`)
      .get(key.projectId, checkoutId(key)) as { json: string } | undefined;
    if (!row) return;
    const stored: unknown = JSON.parse(row.json);
    if (!Array.isArray(stored) || stored.length !== 2) return;
    const [raw, hash] = stored;
    const checkout = this.#validCheckout(raw);
    if (checkout && hash === this.#checkoutDigest(key, boundary, checkout)) return checkout;
  }

  #saveCheckout(key: ResumeAttemptKey, proof: ReadCheckoutProof, at: string): void {
    const checkout = this.#validCheckout(proof);
    const boundary = this.#reentryBoundary(key);
    if (!checkout || !boundary) return;
    const json = JSON.stringify([checkout, this.#checkoutDigest(key, boundary, checkout)]);
    this.sqlite
      .prepare(`INSERT INTO resume_request_snapshot
      (project_id,snapshot_id,input_json,verified_bytes,created_at) VALUES (?,?,?,?,?)`)
      .run(key.projectId, checkoutId(key), json, Buffer.byteLength(json), at);
  }

  /** Private evidence, not authorization to replay a model call or tool. */
  readReentryEvidence(key: ResumeAttemptKey, reportStorageError = false, inspect = false) {
    const none = { kind: "no_evidence" } as const;
    try {
      const boundary = this.#reentryBoundary(key);
      if (!boundary) return none;
      const row = this.sqlite
        .prepare(`SELECT input_json AS json FROM resume_request_snapshot
        WHERE project_id=? AND snapshot_id=? AND format_version=1
        AND verified_bytes=length(CAST(input_json AS BLOB)) AND verified_bytes<=512`)
        .get(key.projectId, reentryId(key)) as { json: string } | undefined;
      if (!row) return none;
      const [payload, hash] = JSON.parse(row.json);
      const [generation, checkpoint, steps, millis] = payload;
      const limits = ReentryLimits.safeParse({ steps, millis });
      if (
        !limits.success ||
        generation !== boundary.ownerGeneration ||
        checkpoint !== boundary.checkpoint ||
        hash !== reentryDigest(key, boundary.fingerprint, payload)
      )
        return none;
      const replay = this.verifyReplay(key, key.attempt, boundary);
      if (replay.kind !== "verified") return none;
      const recovered = this.sqlite
        .prepare(`SELECT origin_attempt+1 AS attempt, outcome FROM read_recovery_send
        WHERE project_id=? AND session_id=? AND origin_generation=? AND request_key=?
        AND origin_attempt=?`)
        .get(...request(key), key.attempt) as
        | { attempt: number; outcome: string | null }
        | undefined;
      const original = this.readAttempt(key, key.attempt);
      const resend = recovered === undefined ? undefined : this.readAttempt(key, recovered.attempt);
      const useResendResult = recovered?.outcome === "completed";
      const attempt = useResendResult ? recovered.attempt : key.attempt;
      const model = useResendResult ? resend : original;
      const calls = [];
      if (model?.outcome === "completed") {
        const slots = ownData(model.result, "content");
        const tools = ownData(replay.input, "tools");
        if (!Array.isArray(slots)) return none;
        for (const part of slots) {
          if (part.type !== "tool-call") continue;
          const [tool, extra] = Array.isArray(tools)
            ? tools.filter((t) => t.type === "function" && t.name === part.toolName)
            : [];
          if (!tool || extra || typeof part.toolCallId !== "string" || part.slot !== calls.length)
            return none;
          const logicalId = [key.sessionId, checkpoint, part.slot] as const;
          const schemaHash = this.toolInputDigest(part.toolName, tool.inputSchema);
          const argumentHash = this.toolInputDigest(part.toolName, part.input);
          const receipt = { ...key, generation, roleId: boundary.roleId, attempt, slot: part.slot };
          const outcome = this.readToolReceipt(receipt, argumentHash).kind;
          if (outcome === "conflict") return none;
          calls.push({
            logicalId,
            providerCallId: part.toolCallId,
            toolName: part.toolName as string,
            schemaHash,
            argumentHash,
            resultRef: outcome === "candidate" ? receipt : null,
            ...(inspect ? { receiptState: outcome } : {}),
          });
        }
      }
      // Charge only durations with both ends recorded by the same runtime, never wall-clock downtime.
      const elapsed = (a: ReturnType<ResumeStore["readAttempt"]>) =>
        a?.finishedAt ? Date.parse(a.finishedAt) - Date.parse(a.startedAt) : undefined;
      const originalMs = elapsed(original);
      const resendMs = elapsed(resend);
      const spent =
        Math.max(0, originalMs ?? 0) +
        (inspect && recovered?.outcome === "not_sent" ? 0 : Math.max(0, resendMs ?? 0));
      const activeTimeProven =
        Number.isSafeInteger(spent) &&
        Number.isSafeInteger(originalMs) &&
        (originalMs ?? -1) >= 0 &&
        (recovered === undefined ||
          (Number.isSafeInteger(resendMs) &&
            (resendMs ?? -1) >= 0 &&
            Date.parse(resend?.startedAt ?? "") >= Date.parse(original?.finishedAt ?? "") &&
            ((recovered.outcome === "completed" && resend?.outcome === "completed") ||
              (recovered.outcome === "not_sent" &&
                resend?.outcome === "failed" &&
                ownData(resend.result, "disposition") === "recovery_not_sent"))));
      if (!inspect && !Number.isSafeInteger(spent)) return none;
      let toolMillis: number | undefined = 0;
      if (inspect && calls.some((call) => call.receiptState === "candidate")) {
        // The exact original SDK-step usage event follows tool settlement; B1 has no such step.
        const finish = !useResendResult ? original?.finishedAt : undefined;
        const step = this.sqlite
          .prepare(`SELECT e.ts FROM resume_attempt_usage u JOIN event e
          ON e.seq=u.event_seq AND e.project_id=u.project_id
          WHERE u.project_id=? AND u.session_id=? AND u.generation=? AND u.request_key=?
            AND u.attempt=? AND e.type='model.turn' AND e.trust='relay' AND e.actor_kind='worker'
            AND json_type(e.payload,'$.step')='integer' AND json_type(e.payload,'$.error') IS NULL
            AND json_extract(e.payload,'$.toolCallIds')=?`)
          .pluck()
          .get(
            ...request(key),
            key.attempt,
            JSON.stringify(calls.map((call) => call.providerCallId)),
          ) as string | undefined;
        const ms = step && finish ? Date.parse(step) - Date.parse(finish) : NaN;
        toolMillis =
          Number.isSafeInteger(ms) &&
          ms >= 0 &&
          original &&
          finish &&
          Date.parse(finish) >= Date.parse(original.startedAt)
            ? ms
            : undefined;
      }
      const disposition = inspect ? ownData(original?.result, "disposition") : undefined;
      const cleanUnsent =
        original?.outcome === "failed" &&
        (recovered === undefined || recovered.outcome === "not_sent") &&
        (disposition === "not_sent_deadline_or_abort" || disposition === "not_sent_budget_stop");
      const ambiguousTools =
        inspect &&
        this.sqlite
          .prepare(`SELECT 1 FROM read_worker_receipt
          WHERE project_id=? AND role_id=? AND session_id=? AND (outcome <> 'confirmed'
            OR (request_key=? AND (generation<>? OR attempt<>? OR slot>=?))) LIMIT 1`)
          .get(
            key.projectId,
            boundary.roleId,
            key.sessionId,
            key.requestKey,
            generation,
            attempt,
            calls.length,
          ) !== undefined;
      return {
        kind: "found",
        ...(inspect
          ? {
              cleanUnsent,
              ambiguousTools,
              toolMillis,
              activeTimeProven,
              checkout: this.#readCheckout(key, boundary),
            }
          : {}),
        limits: { steps, millis: Number.isSafeInteger(spent) ? Math.max(0, millis - spent) : 0 },
        requestFingerprint: boundary.fingerprint,
        checkpoint,
        outcome: model?.outcome ?? null,
        calls: model?.outcome === "completed" ? calls : null,
      } as const;
    } catch (error) {
      if (reportStorageError && error instanceof Database.SqliteError)
        return { kind: "storage_unconfirmed" } as const;
      return none;
    }
  }

  /** Internal read-only reconstruction from an exact, previously inspected boundary. */
  restoreReentryCalls(
    key: ResumeAttemptKey,
    expected: Pick<
      Extract<ReturnType<ResumeStore["readReentryEvidence"]>, { kind: "found" }>,
      "requestFingerprint" | "checkpoint" | "calls"
    >,
  ) {
    const held = { kind: "held" } as const;
    try {
      return this.sqlite
        .transaction(() => {
          const current = this.readReentryEvidence(key, false, true);
          if (
            current.kind !== "found" ||
            current.outcome !== "completed" ||
            current.ambiguousTools ||
            current.calls === null ||
            current.requestFingerprint !== expected.requestFingerprint ||
            current.checkpoint !== expected.checkpoint ||
            !isDeepStrictEqual(current.calls, expected.calls)
          )
            return held;
          const boundary = this.#reentryBoundary(key);
          if (!boundary) return held;
          const recovered = this.sqlite
            .prepare(`SELECT origin_attempt+1 AS attempt FROM read_recovery_send
          WHERE project_id=? AND session_id=? AND origin_generation=? AND request_key=?
          AND origin_attempt=? AND outcome='completed'`)
            .get(...request(key), key.attempt) as { attempt: number } | undefined;
          const attempt = recovered?.attempt ?? key.attempt;
          const row = this.sqlite
            .prepare(`SELECT result_json AS json FROM resume_model_attempt
          WHERE project_id=? AND session_id=? AND generation=? AND request_key=? AND attempt=?
          AND outcome='completed' AND length(CAST(result_json AS BLOB))<=?`)
            .get(...request(key), attempt, RESUME_MAX_BYTES) as { json: string } | undefined;
          if (!row) return held;
          const model = JSON.parse(row.json);
          if (serialize(model, this.mask, "sdk-result", boundary.provider) !== row.json)
            return held;
          const content = ownData(model, "content");
          if (!Array.isArray(content)) return held;
          const parts = content.filter((part) => part?.type === "tool-call");
          if (parts.length !== current.calls.length) return held;
          const ids = new Set<string>();
          const calls = [];
          for (const [slot, part] of parts.entries()) {
            const call = current.calls[slot];
            if (
              !call ||
              part.slot !== slot ||
              typeof part.toolCallId !== "string" ||
              part.toolCallId.length === 0 ||
              ids.has(part.toolCallId) ||
              part.toolCallId !== call.providerCallId ||
              part.toolName !== call.toolName ||
              part.input === undefined ||
              this.toolInputDigest(part.toolName, part.input) !== call.argumentHash
            )
              return held;
            ids.add(part.toolCallId);
            const receiptKeyData = {
              ...key,
              generation: boundary.ownerGeneration,
              roleId: boundary.roleId,
              attempt,
              slot,
            };
            const receipt = this.readToolReceipt(receiptKeyData, call.argumentHash);
            if (receipt.kind !== call.receiptState) return held;
            if (receipt.kind !== "missing" && receipt.kind !== "candidate") return held;
            if (receipt.kind === "candidate") {
              const stored = this.sqlite
                .prepare(
                  `SELECT result_json AS json FROM read_worker_receipt WHERE ${toolReceiptWhere}`,
                )
                .get(...receiptKey(receiptKeyData)) as { json: string } | undefined;
              if (!stored || serialize(receipt.result, this.mask) !== stored.json) return held;
            }
            calls.push({
              logicalId: call.logicalId,
              providerCallId: call.providerCallId,
              toolName: call.toolName,
              input: part.input as unknown,
              receipt,
            });
          }
          return { kind: "restored", calls } as const;
        })
        .deferred();
    } catch {
      return held;
    }
  }

  /** Restore SDK messages without invoking an actual provider or executing tools. */
  async restoreReentryHistory(
    key: ResumeAttemptKey,
    expected: Parameters<ResumeStore["restoreReentryCalls"]>[1],
  ) {
    const held = { kind: "held" } as const;
    try {
      const restored = this.restoreReentryCalls(key, expected);
      const boundary = this.#reentryBoundary(key);
      if (restored.kind !== "restored" || !boundary) return held;
      const replay = this.verifyReplay(key, key.attempt, boundary);
      if (replay.kind !== "verified") return held;
      const prompt = ownData(replay.input, "prompt");
      const history = z.array(modelMessageSchema).parse(prompt);
      const [system, first, ...tail] = history;
      if (
        system?.role !== "system" ||
        !isDeepStrictEqual(system, { role: "system", content: system.content }) ||
        first?.role !== "user" ||
        !Array.isArray(first.content) ||
        first.content.length !== 1 ||
        first.content[0]?.type !== "text" ||
        !isDeepStrictEqual(first, {
          role: "user",
          content: [{ type: "text", text: first.content[0].text }],
        }) ||
        tail.some((m) => m.role === "system")
      )
        return held;
      const workerHistory: ModelMessage[] = [
        { role: "user", content: first.content[0].text },
        ...tail,
      ];
      // Use a local adapter that only captures the normalized prompt. It has no network
      // or tool execution capability; the sentinel aborts before any result handling.
      const capture = async (messages: ModelMessage[]) => {
        const sentinel = new Error("capture");
        let result: unknown;
        const refuse = async () => {
          throw sentinel;
        };
        await generateText({
          model: {
            specificationVersion: "v4",
            provider: boundary.provider,
            modelId: boundary.model,
            supportedUrls: {},
            doStream: refuse,
            doGenerate: async (options) => {
              result = options.prompt;
              throw sentinel;
            },
          },
          messages,
          allowSystemInMessages: true,
          maxRetries: 0,
        }).catch((error: unknown) => {
          if (error !== sentinel) throw error;
        });
        return result;
      };
      const normalized = await capture([system, ...workerHistory]);
      if (
        this.verifyReplay(key, key.attempt, {
          ...boundary,
          input: { ...(replay.input as object), prompt: normalized },
        }).kind !== "verified"
      )
        return held;
      const recovered = this.sqlite
        .prepare(`SELECT origin_attempt+1 AS attempt FROM read_recovery_send
        WHERE project_id=? AND session_id=? AND origin_generation=? AND request_key=?
        AND origin_attempt=? AND outcome='completed'`)
        .pluck()
        .get(...request(key), key.attempt) as number | undefined;
      const model = this.readAttempt(key, recovered ?? key.attempt);
      const content = ownData(model?.result, "content");
      if (!Array.isArray(content)) return held;
      const assistant = [];
      for (const part of content) {
        const { providerMetadata, slot: _slot, ...body } = part;
        if (body.type === "text" && body.text === "" && providerMetadata === undefined) continue;
        if (body.type !== "text" && body.type !== "reasoning" && body.type !== "tool-call")
          return held;
        assistant.push(
          providerMetadata === undefined ? body : { ...body, providerOptions: providerMetadata },
        );
      }
      const reply = modelMessageSchema.parse({ role: "assistant", content: assistant });
      if (!isDeepStrictEqual(reply, { role: "assistant", content: assistant })) return held;
      const calls = restored.calls;
      const pending = calls.some((c) => c.receipt.kind === "missing");
      const next = assistant.length ? [...history, reply] : [...history];
      if (!pending && calls.length) {
        next.push(
          modelMessageSchema.parse({
            role: "tool",
            content: calls.map((c) => ({
              type: "tool-result",
              toolCallId: c.providerCallId,
              toolName: c.toolName,
              output:
                c.receipt.kind === "candidate"
                  ? {
                      type: typeof c.receipt.result === "string" ? "text" : "json",
                      value: c.receipt.result,
                    }
                  : undefined,
            })),
          }),
        );
      }
      const workerNext = [...workerHistory, ...next.slice(history.length)];
      const nextPrompt = pending ? null : await capture([system, ...workerNext]);
      if (!pending && !isReadJournalPrompt(nextPrompt)) return held;
      if (
        !pending &&
        serialize({ prompt: nextPrompt }, this.mask, "sdk-input", boundary.provider) !==
          serialize({ prompt: next }, this.mask, "sdk-input", boundary.provider)
      )
        return held;
      const successor = this.sqlite
        .prepare(`SELECT generation,request_key AS requestKey,attempt FROM resume_model_boundary
        WHERE project_id=? AND session_id=? AND role_id=? AND owner_generation=? AND checkpoint=? AND attempt=1`)
        .get(
          key.projectId,
          key.sessionId,
          boundary.roleId,
          boundary.ownerGeneration,
          boundary.checkpoint + 1,
        ) as Pick<ResumeAttemptKey, "generation" | "requestKey" | "attempt"> | undefined;
      if (successor) {
        const after = { ...key, ...successor };
        const verified = this.verifyReplay(after, after.attempt, boundary);
        const saved = verified.kind === "verified" ? ownData(verified.input, "prompt") : undefined;
        if (
          !Array.isArray(saved) ||
          !Array.isArray(nextPrompt) ||
          saved.length < nextPrompt.length ||
          serialize(
            { prompt: saved.slice(0, nextPrompt.length) },
            this.mask,
            "sdk-input",
            boundary.provider,
          ) !== serialize({ prompt: nextPrompt }, this.mask, "sdk-input", boundary.provider) ||
          saved.slice(nextPrompt.length).some((m) => m.role !== "user")
        )
          return held;
      }
      // No async SDK work inside SQLite transaction; verify evidence again before returning.
      if (
        !isDeepStrictEqual(this.restoreReentryCalls(key, expected), restored) ||
        !isDeepStrictEqual(this.readAttempt(key, recovered ?? key.attempt), model) ||
        this.verifyReplay(key, key.attempt, { ...boundary, input: replay.input }).kind !==
          "verified"
      )
        return held;
      return {
        kind: "restored",
        system: system.content,
        history: workerHistory,
        reply,
        calls,
        next: workerNext,
        nextPrompt,
      } as const;
    } catch {
      return held;
    }
  }

  #consumedLineage(origin: ResumeAttemptKey) {
    const boundary = this.#reentryBoundary(origin);
    const evidence = this.readReentryEvidence(origin, false, true);
    if (!boundary || evidence.kind !== "found") return;
    const calls = evidence.calls ?? [];
    const recovered = this.sqlite
      .prepare(`SELECT origin_attempt+1 AS attempt FROM read_recovery_send
      WHERE project_id=? AND session_id=? AND origin_generation=? AND request_key=?
      AND origin_attempt=? AND outcome='completed'`)
      .pluck()
      .get(...request(origin), origin.attempt) as number | undefined;
    const attempt = recovered ?? origin.attempt;
    const stable = calls.map(({ resultRef: _ref, receiptState: _state, ...call }) => call);
    const lineage = digest(JSON.stringify([boundary, attempt, stable]));
    return { boundary, evidence, calls, lineage, attempt };
  }
  /** Bound the complete chain; a consumed generation without a proven send is never free. */
  readReentryChain(key: ResumeAttemptKey, approvalGeneration: number) {
    const held = { kind: "held" } as const;
    try {
      return this.sqlite
        .transaction(() => {
          const latest = this.#consumedLineage(key);
          if (
            !latest ||
            !Number.isSafeInteger(approvalGeneration) ||
            approvalGeneration > 64 ||
            approvalGeneration <= latest.boundary.ownerGeneration
          )
            return held;
          const owner = { ...key, roleId: latest.boundary.roleId };
          const snapshot = (generation: number) =>
            this.sqlite
              .prepare(`SELECT CASE WHEN format_version=1 AND verified_bytes=length(CAST(input_json AS BLOB)) AND verified_bytes<=16384 THEN input_json END AS json, created_at AS at
          FROM resume_request_snapshot WHERE project_id=? AND snapshot_id=?`)
              .get(key.projectId, consumedId({ ...owner, generation })) as
              | { json: string | null; at: string }
              | undefined;
          const hasGap = (from: number, to: number) => {
            for (let g = from; g < to; g++) if (snapshot(g)) return true;
            return (
              this.sqlite
                .prepare(
                  `SELECT 1 FROM resume_model_request WHERE project_id=? AND session_id=? AND generation>=? AND generation<? LIMIT 1`,
                )
                .get(key.projectId, key.sessionId, from, to) !== undefined
            );
          };
          if (hasGap(latest.boundary.ownerGeneration + 1, approvalGeneration + 1)) return held;
          const chain = (
            current: ResumeAttemptKey,
            missing?: readonly number[],
          ): ReentryLimits | undefined => {
            const info = this.#consumedLineage(current);
            if (
              !info ||
              info.boundary.roleId !== owner.roleId ||
              !info.evidence.activeTimeProven ||
              info.evidence.ambiguousTools ||
              (info.evidence.outcome !== "completed" && !info.evidence.cleanUnsent)
            )
              return;
            const { ownerGeneration: g, checkpoint } = info.boundary;
            if (g !== current.generation || g > 64) return;
            const attempt = this.readAttempt(current, current.attempt);
            if (!attempt) return;
            const raw = this.sqlite
              .prepare(
                "SELECT input_json FROM resume_request_snapshot WHERE project_id=? AND snapshot_id=?",
              )
              .pluck()
              .get(current.projectId, reentryId(current)) as string;
            const [, , steps, millis] = JSON.parse(raw)[0];
            const toolMillis =
              info.evidence.toolMillis ?? (missing?.length === info.calls.length ? 0 : undefined);
            if (toolMillis === undefined) return;
            const remaining = {
              steps: info.evidence.limits.steps,
              millis: info.evidence.limits.millis - toolMillis,
            };
            if (remaining.millis < 0) return;
            const saved = snapshot(g);
            let firstCheckpoint = 1;
            if (saved) {
              if (saved.json === null) return;
              const id = consumedId({ ...owner, generation: g });
              const [data, hash] = JSON.parse(saved.json);
              const parsed = consumedBinding.safeParse(data);
              if (!parsed.success || hash !== digest(JSON.stringify([id, parsed.data]))) return;
              const [
                boot,
                bound,
                approved,
                person,
                time,
                previousGen,
                requestKey,
                attemptNo,
                lineage,
                missingSlots,
              ] = parsed.data;
              if (
                approved + 1 !== g ||
                previousGen >= approved ||
                hasGap(previousGen + 1, g) ||
                bound >= checkpoint
              )
                return;
              const consumedAt = Date.parse(timestamp(saved.at));
              const ticket = this.sqlite
                .prepare(`SELECT 1 FROM read_recovery_ticket t JOIN project p ON p.id=t.project_id
              WHERE t.project_id=? AND t.session_id=? AND t.role_id=? AND t.generation=? AND t.checkpoint=?
              AND t.boot_id=? AND t.choice='continue' AND t.chosen_by=? AND t.chosen_at=? AND p.owner_id=t.chosen_by
              AND t.expires_at>?`)
                .get(
                  current.projectId,
                  current.sessionId,
                  owner.roleId,
                  approved,
                  bound,
                  boot,
                  person,
                  time,
                  consumedAt,
                );
              const prior = { ...current, generation: previousGen, requestKey, attempt: attemptNo };
              const priorProof = this.#consumedLineage(prior);
              if (
                !ticket ||
                consumedAt < time ||
                !priorProof ||
                priorProof.lineage !== lineage ||
                priorProof.boundary.roleId !== owner.roleId ||
                priorProof.boundary.checkpoint !== bound ||
                new Set(missingSlots).size !== missingSlots.length ||
                missingSlots.some((slot) => slot >= priorProof.calls.length)
              )
                return;
              const priorAttempt = this.readAttempt(prior, priorProof.attempt);
              if (
                !priorAttempt?.finishedAt ||
                Date.parse(timestamp(priorAttempt.finishedAt)) > consumedAt
              )
                return;
              const settlement = this.#readReentrySettlement(
                { ...owner, generation: g },
                prior,
                parsed.data,
                consumedAt,
              );
              const priorLimits = chain(prior, missingSlots);
              const elapsed = Date.parse(attempt.startedAt) - consumedAt;
              if (
                settlement === null ||
                (settlement !== undefined &&
                  Date.parse(attempt.startedAt) < settlement.settledAt) ||
                !priorLimits ||
                !Number.isSafeInteger(elapsed) ||
                elapsed < 0 ||
                millis > priorLimits.millis - elapsed ||
                steps > priorLimits.steps - (checkpoint - bound)
              )
                return;
              firstCheckpoint = bound + 1;
              const first = this.sqlite
                .prepare(`SELECT a.started_at AS at FROM resume_model_boundary b JOIN resume_model_attempt a
              USING(project_id,session_id,generation,request_key,attempt)
              WHERE b.project_id=? AND b.session_id=? AND b.role_id=? AND b.owner_generation=? AND b.checkpoint=? AND b.generation=? AND b.attempt=1`)
                .get(current.projectId, current.sessionId, owner.roleId, g, firstCheckpoint, g) as
                | { at: string }
                | undefined;
              if (
                !first ||
                Date.parse(timestamp(first.at)) < consumedAt ||
                Date.parse(first.at) > Date.parse(attempt.startedAt)
              )
                return;
            } else if (g !== 1) return;
            const count = this.sqlite
              .prepare(`SELECT COUNT(*) FROM resume_model_boundary
            WHERE project_id=? AND session_id=? AND role_id=? AND owner_generation=? AND generation=?
            AND checkpoint BETWEEN ? AND ? AND attempt=1`)
              .pluck()
              .get(
                current.projectId,
                current.sessionId,
                owner.roleId,
                g,
                g,
                firstCheckpoint,
                checkpoint,
              );
            if (
              count !== checkpoint - firstCheckpoint + 1 ||
              this.sqlite
                .prepare(`SELECT 1 FROM resume_model_boundary
              WHERE project_id=? AND session_id=? AND role_id=? AND owner_generation=? AND
              (checkpoint NOT BETWEEN ? AND ? OR generation<>? OR (checkpoint=? AND attempt>?)) LIMIT 1`)
                .get(
                  current.projectId,
                  current.sessionId,
                  owner.roleId,
                  g,
                  firstCheckpoint,
                  checkpoint,
                  g,
                  checkpoint,
                  info.attempt,
                )
            )
              return;
            return remaining;
          };
          const limits = chain(key);
          return limits ? ({ kind: "verified", limits } as const) : held;
        })
        .deferred();
    } catch {
      return held;
    }
  }
  #matchesConsumedOwner(owner: ConsumedOwner, binding: ConsumedBinding) {
    const [boot, checkpoint, generation, person, time] = binding;
    if (
      boot !== owner.bootId ||
      checkpoint !== owner.checkpoint ||
      generation + 1 !== owner.generation
    )
      return false;
    const query = `SELECT 1 FROM read_worker_owner o JOIN read_recovery_ticket t
      USING(project_id,role_id,session_id,boot_id,checkpoint) JOIN project p ON p.id=o.project_id
      WHERE o.project_id=? AND o.session_id=? AND o.generation=? AND o.role_id=?
      AND o.boot_id=? AND o.checkpoint=? AND o.phase='running' AND t.generation=?
      AND t.choice='continue' AND t.chosen_by=? AND t.chosen_at=? AND p.owner_id=t.chosen_by`;
    const args = [...scope(owner), owner.roleId, boot, checkpoint, generation, person, time];
    return this.sqlite.prepare(query).get(...args) !== undefined;
  }

  /** Save only inside the consumption transaction, from its freshly checked origin. */
  saveConsumedBinding(
    owner: ConsumedOwner,
    origin: ResumeAttemptKey,
    approval: { generation: number; personId: string; chosenAt: number },
    at: string,
  ): void {
    const info = this.#consumedLineage(origin);
    if (
      !this.sqlite.inTransaction ||
      !info ||
      info.boundary.roleId !== owner.roleId ||
      origin.projectId !== owner.projectId ||
      origin.sessionId !== owner.sessionId ||
      info.boundary.checkpoint !== owner.checkpoint ||
      info.evidence.ambiguousTools ||
      info.calls.some(
        (c) =>
          !readTools.has(c.toolName) ||
          (c.receiptState !== "missing" && c.receiptState !== "candidate"),
      )
    )
      throw new Error("Unconfirmed consumed read binding.");
    const binding = consumedBinding.parse([
      owner.bootId,
      owner.checkpoint,
      approval.generation,
      approval.personId,
      approval.chosenAt,
      origin.generation,
      origin.requestKey,
      origin.attempt,
      info.lineage,
      info.calls.flatMap((c, i) => (c.receiptState === "missing" ? [i] : [])),
    ]);
    const id = consumedId(owner);
    const json = serialize([binding, digest(JSON.stringify([id, binding]))], this.mask);
    if (Buffer.byteLength(json) > 16_384 || !this.#matchesConsumedOwner(owner, binding))
      throw new Error("Unconfirmed consumed read binding.");
    const inserted = this.sqlite
      .prepare(`INSERT INTO resume_request_snapshot
      (project_id,snapshot_id,input_json,verified_bytes,created_at) VALUES (?,?,?,?,?)`)
      .run(owner.projectId, id, json, Buffer.byteLength(json), timestamp(at));
    if (inserted.changes !== 1) throw new Error("Unconfirmed consumed read binding.");
  }

  #reentryTiming(owner: ConsumedOwner, origin: ResumeAttemptKey) {
    const id = consumedId(owner);
    const row = this.sqlite
      .prepare(`SELECT input_json AS json,created_at AS at FROM resume_request_snapshot
      WHERE project_id=? AND snapshot_id=? AND format_version=1
      AND verified_bytes=length(CAST(input_json AS BLOB)) AND verified_bytes<=16384`)
      .get(owner.projectId, id) as { json: string; at: string } | undefined;
    if (!row || origin.projectId !== owner.projectId || origin.sessionId !== owner.sessionId)
      return;
    const value = JSON.parse(row.json);
    if (!Array.isArray(value) || value.length !== 2) return;
    const [data, hash] = value;
    const binding = consumedBinding.parse(data);
    const [, , , , , generation, requestKey, attempt, lineage] = binding;
    const proof = this.#consumedLineage(origin);
    if (
      hash !== digest(JSON.stringify([id, binding])) ||
      !this.#matchesConsumedOwner(owner, binding) ||
      origin.generation !== generation ||
      origin.requestKey !== requestKey ||
      origin.attempt !== attempt ||
      proof?.lineage !== lineage ||
      proof.boundary.roleId !== owner.roleId ||
      proof.boundary.checkpoint !== owner.checkpoint
    )
      return;
    const consumedAt = Date.parse(timestamp(row.at));
    const prior = this.readAttempt(origin, proof.attempt);
    if (
      !prior?.finishedAt ||
      Date.parse(timestamp(prior.finishedAt)) > consumedAt ||
      binding[4] > consumedAt
    )
      return;
    return { binding, consumedAt };
  }

  #settlementPayload(
    owner: Scope & { roleId: string },
    origin: ResumeAttemptKey,
    binding: ConsumedBinding,
    consumedAt: number,
    settledAt: number,
  ) {
    const proof = this.#consumedLineage(origin);
    if (
      !proof ||
      proof.lineage !== binding[8] ||
      proof.boundary.roleId !== owner.roleId ||
      !proof.evidence.activeTimeProven ||
      (proof.evidence.outcome !== "completed" && !proof.evidence.cleanUnsent) ||
      proof.evidence.ambiguousTools ||
      new Set(binding[9]).size !== binding[9].length ||
      binding[9].some((slot) => slot >= proof.calls.length) ||
      settledAt < consumedAt ||
      proof.calls.some((c) => c.receiptState !== "candidate")
    )
      return;
    const originalMillis =
      proof.evidence.toolMillis ?? (binding[9].length === proof.calls.length ? 0 : undefined);
    if (originalMillis === undefined) return;
    const cumulativeMillis = originalMillis + settledAt - consumedAt;
    if (!Number.isSafeInteger(cumulativeMillis) || cumulativeMillis < 0) return;
    const resultHashes = proof.calls.map((call) => {
      if (!call.resultRef) throw new Error("Missing settled read result.");
      const receipt = this.readToolReceipt(call.resultRef, call.argumentHash);
      if (receipt.kind !== "candidate") throw new Error("Unconfirmed settled read result.");
      return digest(serialize(receipt.result, this.mask));
    });
    return [
      digest(JSON.stringify([consumedId(owner), binding])),
      consumedAt,
      settledAt,
      originalMillis,
      resultHashes,
      cumulativeMillis,
    ] as const;
  }

  #readReentrySettlement(
    owner: Scope & { roleId: string },
    origin: ResumeAttemptKey,
    binding: ConsumedBinding,
    consumedAt: number,
  ): { settledAt: number; cumulativeMillis: number } | null | undefined {
    const id = settlementId(owner);
    const row = this.sqlite
      .prepare(`SELECT CASE WHEN format_version=1 AND
      verified_bytes=length(CAST(input_json AS BLOB)) AND verified_bytes<=16384 THEN input_json END AS json,
      created_at AS at FROM resume_request_snapshot WHERE project_id=? AND snapshot_id=?`)
      .get(owner.projectId, id) as { json: string | null; at: string } | undefined;
    if (!row) return;
    const settledAt = Date.parse(timestamp(row.at));
    const payload = this.#settlementPayload(owner, origin, binding, consumedAt, settledAt);
    return payload && row.json === JSON.stringify([payload, digest(JSON.stringify([id, payload]))])
      ? { settledAt, cumulativeMillis: payload[5] }
      : null;
  }

  readReentryTiming(owner: ConsumedOwner, origin: ResumeAttemptKey) {
    try {
      const timing = this.#reentryTiming(owner, origin);
      if (!timing) return;
      const { binding, consumedAt } = timing;
      const settlement = this.#readReentrySettlement(owner, origin, binding, consumedAt);
      if (settlement === null) return;
      return { consumedAt, ...settlement };
    } catch {
      return;
    }
  }

  /** One immutable, fully settled receipt batch; no clock reconstruction after restart. */
  settleReentryTools(owner: ConsumedOwner, origin: ResumeAttemptKey, at: string): boolean {
    try {
      return this.sqlite
        .transaction(() => {
          const timing = this.#reentryTiming(owner, origin);
          if (!timing) return false;
          const payload = this.#settlementPayload(
            owner,
            origin,
            timing.binding,
            timing.consumedAt,
            Date.parse(timestamp(at)),
          );
          if (!payload) return false;
          const id = settlementId(owner);
          const json = JSON.stringify([payload, digest(JSON.stringify([id, payload]))]);
          if (Buffer.byteLength(json) > 16384) return false;
          return (
            this.sqlite
              .prepare(`INSERT INTO resume_request_snapshot
          (project_id,snapshot_id,input_json,verified_bytes,created_at) VALUES (?,?,?,?,?)
          ON CONFLICT DO NOTHING`)
              .run(owner.projectId, id, json, Buffer.byteLength(json), at).changes === 1
          );
        })
        .immediate();
    } catch {
      return false;
    }
  }

  #reentryReceipt(owner: ConsumedOwner, origin: ResumeAttemptKey, call: ReentryCall) {
    const id = consumedId(owner);
    const json = this.sqlite
      .prepare(`SELECT input_json FROM resume_request_snapshot
      WHERE project_id=? AND snapshot_id=? AND format_version=1
      AND verified_bytes=length(CAST(input_json AS BLOB)) AND verified_bytes<=16384`)
      .pluck()
      .get(owner.projectId, id) as string | undefined;
    if (!json || owner.projectId !== origin.projectId || owner.sessionId !== origin.sessionId)
      return;
    const value = JSON.parse(json);
    if (!Array.isArray(value) || value.length !== 2) return;
    const parsed = consumedBinding.safeParse(value[0]);
    if (!parsed.success) return;
    const binding = parsed.data;
    const [, , , , , generation, requestKey, attempt, lineage, missing] = binding;
    if (
      value[1] !== digest(JSON.stringify([id, binding])) ||
      !this.#matchesConsumedOwner(owner, binding) ||
      origin.generation !== generation ||
      origin.requestKey !== requestKey ||
      origin.attempt !== attempt ||
      !missing.includes(call.slot)
    )
      return;
    const info = this.#consumedLineage(origin);
    const entry = info?.calls[call.slot];
    if (
      !info ||
      info.lineage !== lineage ||
      !entry ||
      entry.toolName !== call.toolName ||
      !readTools.has(call.toolName) ||
      this.toolInputDigest(call.toolName, call.input) !== entry.argumentHash
    )
      return;
    const key = {
      ...origin,
      roleId: owner.roleId,
      generation: info.boundary.ownerGeneration,
      attempt: info.attempt,
      slot: call.slot,
    };
    return { key, hash: entry.argumentHash };
  }
  writeReentryReceipt(
    owner: ConsumedOwner,
    origin: ResumeAttemptKey,
    call: ReentryCall,
    action: { kind: "start" } | { kind: "finish"; record?: { result: unknown } },
  ): boolean {
    try {
      return this.sqlite
        .transaction(() => {
          const proof = this.#reentryReceipt(owner, origin, call);
          if (!proof) return false;
          if (action.kind === "start") return this.#startReceipt(proof.key, proof.hash);
          return this.#finishReceipt(proof.key, proof.hash, action.record);
        })
        .immediate();
    } catch {
      return false;
    }
  }

  startToolReceipt(key: ToolReceipt, inputDigest: string): boolean {
    return this.#runningToolOwner(key) && this.#startReceipt(key, inputDigest);
  }

  #startReceipt(key: ToolReceipt, inputDigest: string): boolean {
    return (
      this.sqlite
        .prepare(`INSERT INTO read_worker_receipt
      (project_id, session_id, generation, request_key, role_id, attempt, slot, input_digest, outcome)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'started') ON CONFLICT DO NOTHING`)
        .run(...receiptKey(key), inputDigest).changes === 1
    );
  }

  finishToolReceipt(key: ToolReceipt, inputDigest: string, record?: { result: unknown }): boolean {
    return this.#runningToolOwner(key) && this.#finishReceipt(key, inputDigest, record);
  }

  #finishReceipt(key: ToolReceipt, inputDigest: string, record?: { result: unknown }): boolean {
    const json = record === undefined ? null : serialize(record.result, this.mask);
    return (
      this.sqlite
        .prepare(`UPDATE read_worker_receipt SET outcome = ?, result_json = ?
      WHERE ${toolReceiptWhere} AND input_digest = ? AND outcome = 'started'`)
        .run(record === undefined ? "unknown" : "confirmed", json, ...receiptKey(key), inputDigest)
        .changes === 1
    );
  }

  #runningToolOwner(key: ToolReceipt): boolean {
    return (
      this.sqlite
        .prepare(`SELECT 1 FROM read_worker_owner
      WHERE project_id = ? AND role_id = ? AND session_id = ? AND generation = ? AND phase = 'running'`)
        .get(key.projectId, key.roleId, key.sessionId, key.generation) !== undefined
    );
  }

  createGeneration(key: Scope, at: string): boolean {
    return (
      this.sqlite
        .prepare(`INSERT INTO resume_generation VALUES (?, ?, ?, ?)
      ON CONFLICT (project_id, session_id, generation) DO NOTHING`)
        .run(...scope(key), timestamp(at)).changes === 1
    );
  }

  checkpoint(key: Scope, version: number, eventSeq: number, summaryVersion?: number): void {
    this.sqlite
      .prepare("INSERT INTO resume_checkpoint VALUES (?, ?, ?, ?, ?, ?)")
      .run(
        ...scope(key),
        positive(version),
        positive(eventSeq),
        summaryVersion === undefined ? null : positive(summaryVersion),
      );
  }

  recordIntent(
    key: Request,
    input: unknown,
    eventSeqs: readonly number[],
    at: string,
    mode?: "sdk-input",
  ): { snapshotId: string; replay: boolean } {
    const args = this.#writeRequest(key);
    if (eventSeqs.length > MAX_REFS) throw new Error("too many resume references");
    const provider = mode === "sdk-input" ? ownData(input, "provider") : undefined;
    const inputJson = serialize(
      input,
      this.mask,
      mode,
      typeof provider === "string" ? provider : undefined,
    );
    return this.sqlite
      .transaction(() => {
        const readSize = this.sqlite.prepare(
          "SELECT length(CAST(payload AS BLOB)) bytes FROM event WHERE project_id = ? AND seq = ?",
        );
        const readPayload = this.sqlite.prepare(
          "SELECT payload FROM event WHERE project_id = ? AND seq = ?",
        );
        let total = Buffer.byteLength(inputJson);
        const refs: Ref[] = [];
        for (const eventSeq of eventSeqs) {
          positive(eventSeq);
          const row = readSize.get(key.projectId, eventSeq) as { bytes: number } | undefined;
          if (!row || row.bytes < 1) throw new Error("invalid resume reference");
          total += row.bytes;
          if (total > RESUME_MAX_BYTES) throw new Error("resume snapshot exceeds 8 MiB");
          const { payload } = readPayload.get(key.projectId, eventSeq) as { payload: string };
          let parsed: unknown;
          try {
            parsed = JSON.parse(payload);
          } catch {
            throw new Error("invalid resume reference");
          }
          serialize(parsed, this.mask);
          refs.push({ eventSeq, digest: digest(payload), contentBytes: row.bytes });
        }
        const manifest = JSON.stringify(refs);
        total += Buffer.byteLength(manifest);
        if (total > RESUME_MAX_BYTES) throw new Error("resume snapshot exceeds 8 MiB");
        const fingerprint = digest(JSON.stringify([inputJson, manifest]));
        const existing = this.sqlite
          .prepare(`SELECT snapshot_id, fingerprint, session_id, generation FROM resume_model_request
        WHERE project_id = ? AND request_key = ?`)
          .get(key.projectId, key.requestKey) as
          | { snapshot_id: string; fingerprint: string; session_id: string; generation: number }
          | undefined;
        if (existing) {
          if (
            existing.fingerprint !== fingerprint ||
            existing.session_id !== key.sessionId ||
            existing.generation !== key.generation
          )
            throw new Error("resume request key conflict");
          return { snapshotId: existing.snapshot_id, replay: true };
        }
        const snapshotId = randomUUID();
        this.sqlite
          .prepare(
            "INSERT INTO resume_request_snapshot (project_id, snapshot_id, input_json, verified_bytes, created_at) VALUES (?, ?, ?, ?, ?)",
          )
          .run(key.projectId, snapshotId, inputJson, total, timestamp(at));
        const insert = this.sqlite.prepare(
          "INSERT INTO resume_snapshot_ref VALUES (?, ?, ?, ?, ?, ?)",
        );
        for (const [ordinal, ref] of refs.entries()) {
          insert.run(
            key.projectId,
            snapshotId,
            ordinal,
            ref.eventSeq,
            ref.digest,
            ref.contentBytes,
          );
        }
        this.sqlite
          .prepare("INSERT INTO resume_model_request VALUES (?, ?, ?, ?, ?, ?, ?)")
          .run(...args, snapshotId, fingerprint, timestamp(at));
        return { snapshotId, replay: false };
      })
      .immediate();
  }

  startJournalAttempt(
    key: Request,
    binding:
      | { roleId: string; settingsFingerprint: string; expectedGeneration?: number }
      | undefined,
    input: unknown,
    attempt: number,
    at: string,
    limits?: ReentryLimits,
    checkout?: ReadCheckoutProof,
  ): void {
    this.sqlite
      .transaction(() => {
        const owner =
          binding &&
          (this.sqlite
            .prepare(`SELECT generation, checkpoint FROM read_worker_owner
            WHERE project_id = ? AND role_id = ? AND session_id = ? AND phase = 'running'`)
            .get(key.projectId, binding.roleId, key.sessionId) as
            | { generation: number; checkpoint: number }
            | undefined);
        if (
          binding &&
          (!owner ||
            (binding.expectedGeneration !== undefined &&
              owner.generation !== binding.expectedGeneration))
        )
          throw new Error("missing journal checkpoint");
        this.createGeneration(key, at);
        const { replay } = this.recordIntent(key, input, [], at, "sdk-input");
        if (replay !== attempt > 1 || !this.startAttempt(key, attempt, at))
          throw new Error("invalid journal attempt");
        if (binding && owner) {
          this.sqlite
            .prepare("INSERT INTO resume_model_boundary VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
            .run(
              key.projectId,
              binding.roleId,
              key.sessionId,
              owner.generation,
              owner.checkpoint,
              key.generation,
              key.requestKey,
              attempt,
              binding.settingsFingerprint,
            );
          if (limits) this.#saveReentry({ ...key, attempt }, limits, at);
          if (checkout) {
            try {
              this.sqlite.transaction(() =>
                this.#saveCheckout({ ...key, attempt }, checkout, at),
              )();
            } catch {
              // Optional proof may fail closed without disturbing the existing send journal.
            }
          }
        }
      })
      .immediate();
  }

  verifyReplay(
    key: Request,
    attempt: number,
    expected: { provider: string; model: string; settingsFingerprint: string; input?: unknown },
  ):
    | { kind: "verified"; input: unknown }
    | {
        kind:
          | "missing"
          | "size"
          | "reference"
          | "format"
          | "unsafe"
          | "integrity"
          | "model"
          | "settings"
          | "input";
      } {
    const row = this.sqlite
      .prepare(`SELECT s.snapshot_id AS id, s.format_version AS format,
      s.verified_bytes AS bytes, length(CAST(s.input_json AS BLOB)) AS size,
      CASE WHEN length(CAST(s.input_json AS BLOB)) <= ? THEN s.input_json END AS json,
      r.fingerprint, b.settings_fingerprint AS settings
      FROM resume_model_boundary b
      JOIN resume_model_request r USING (project_id, session_id, generation, request_key)
      JOIN resume_request_snapshot s USING (project_id, snapshot_id)
      WHERE b.project_id = ? AND b.session_id = ? AND b.generation = ?
        AND b.request_key = ? AND b.attempt = ?`)
      .get(RESUME_MAX_BYTES, ...request(key), positive(attempt)) as
      | {
          id: string;
          format: number;
          bytes: number;
          size: number;
          json: string | null;
          fingerprint: string;
          settings: string;
        }
      | undefined;
    if (!row) return { kind: "missing" };
    if (row.format !== 1) return { kind: "format" };
    if (row.json === null || row.size > RESUME_MAX_BYTES || row.bytes > RESUME_MAX_BYTES)
      return { kind: "size" };
    const refs = this.sqlite
      .prepare(`SELECT ordinal, event_seq AS eventSeq, digest,
      content_bytes AS contentBytes FROM resume_snapshot_ref
      WHERE project_id = ? AND snapshot_id = ? ORDER BY ordinal LIMIT ?`)
      .all(key.projectId, row.id, MAX_REFS + 1) as (Ref & { ordinal: number })[];
    if (refs.length > MAX_REFS) return { kind: "size" };
    const manifest = JSON.stringify(refs.map(({ ordinal: _, ...ref }) => ref));
    const size =
      row.size + Buffer.byteLength(manifest) + refs.reduce((n, r) => n + r.contentBytes, 0);
    if (size > RESUME_MAX_BYTES) return { kind: "size" };
    if (row.bytes !== size) return { kind: "integrity" };
    const resolve = this.sqlite.prepare(`SELECT payload FROM event WHERE project_id = ?
      AND seq = ? AND length(CAST(payload AS BLOB)) = ?`);
    for (const [index, ref] of refs.entries()) {
      const ev = resolve.get(key.projectId, ref.eventSeq, ref.contentBytes) as
        | { payload: string }
        | undefined;
      if (ref.ordinal !== index || !ev || digest(ev.payload) !== ref.digest)
        return { kind: "reference" };
      try {
        serialize(JSON.parse(ev.payload), this.mask);
      } catch {
        return { kind: "unsafe" };
      }
    }
    let input: unknown;
    let canonical: string;
    try {
      input = JSON.parse(row.json);
      const provider = ownData(input, "provider");
      if (
        typeof provider !== "string" ||
        typeof ownData(input, "model") !== "string" ||
        !isReadJournalPrompt(ownData(input, "prompt"))
      )
        return { kind: "format" };
      canonical = serialize(input, this.mask, "sdk-input", provider);
    } catch {
      return { kind: "unsafe" };
    }
    if (canonical !== row.json || digest(JSON.stringify([row.json, manifest])) !== row.fingerprint)
      return { kind: "integrity" };
    if (
      ownData(input, "provider") !== expected.provider ||
      ownData(input, "model") !== expected.model
    )
      return { kind: "model" };
    if (row.settings !== expected.settingsFingerprint) return { kind: "settings" };
    if (expected.input !== undefined) {
      try {
        if (serialize(expected.input, this.mask, "sdk-input", expected.provider) !== row.json)
          return { kind: "input" };
      } catch {
        return { kind: "input" };
      }
    }
    return { kind: "verified", input };
  }

  startAttempt(key: Request, attempt: number, at: string): boolean {
    return (
      this.sqlite
        .prepare(`INSERT INTO resume_model_attempt
      (project_id, session_id, generation, request_key, attempt, started_at) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT (project_id, session_id, generation, request_key, attempt) DO NOTHING`)
        .run(...this.#writeRequest(key), positive(attempt), timestamp(at)).changes === 1
    );
  }

  finishAttempt(
    key: Request,
    attempt: number,
    outcome: Outcome,
    usage: unknown,
    at: string,
    result: unknown = null,
    sdkResultProvider?: string,
  ): boolean {
    const usageJson = usage === null ? null : serialize(usage, this.mask);
    const resultJson =
      result === null
        ? null
        : serialize(
            result,
            this.mask,
            sdkResultProvider === undefined ? undefined : "sdk-result",
            sdkResultProvider,
          );
    if (Buffer.byteLength(usageJson ?? "") + Buffer.byteLength(resultJson ?? "") > RESUME_MAX_BYTES)
      throw new Error("resume attempt exceeds 8 MiB");
    return (
      this.sqlite
        .prepare(`UPDATE resume_model_attempt SET outcome = ?, usage_json = ?, result_json = ?, finished_at = ?
      WHERE project_id = ? AND session_id = ? AND generation = ? AND request_key = ? AND attempt = ? AND outcome IS NULL`)
        .run(
          outcome,
          usageJson,
          resultJson,
          timestamp(at),
          ...this.#writeRequest(key),
          positive(attempt),
        ).changes === 1
    );
  }
}
