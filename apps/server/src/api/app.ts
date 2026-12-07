import { createHash, timingSafeEqual } from "node:crypto";
import {
  AssignmentTarget,
  Effort,
  type ErrorCode,
  IdempotencyKey,
  isClosedThread,
  MergeHostOutcome,
  MessageKind,
  ModelAssignmentChange,
  Text,
} from "@cow-harness/protocol";
import { Hono, type MiddlewareHandler } from "hono";
import { HTTPException } from "hono/http-exception";
import { streamSSE } from "hono/streaming";
import { z } from "zod";
import type { DecisionRow } from "../board.js";
import type { Engine } from "../engine.js";
import type { StoredEvent } from "../events/log.js";
import { browserSecurityHeaders } from "../security-headers.js";
import { notFound, ToolFailure } from "../tools/errors.js";
import { maskValue } from "../tools/redact.js";
import type { WebUiHealth } from "../web-static.js";
import { BUDGET_SEND_HELD } from "../workers/budget-hold.js";
import { listRoleBudgets } from "../workers/budgets.js";
import type { RunnerHealth } from "../workers/runner-workspace.js";
import { registerBoardApi } from "./board.js";
import { registerInboxRoutes } from "./inbox.js";
import { parse, readJson } from "./input.js";
import { type McpOptions, registerMcp } from "./mcp.js";
import { registerMemoryRoutes } from "./memory.js";
import { registerMergeLineCommentRoutes } from "./merge-line-comments.js";
import { registerProjectRoutes } from "./projects.js";
import { registerReadRecoveryRoutes } from "./read-recovery.js";
import { registerSetupRoutes, type SetupOptions } from "./setup.js";
import { registerThreadRoutes, threadView } from "./threads.js";
import { registerUsageRoutes } from "./usage.js";

/** A person's API token. Agents do not use the HTTP API. */
export interface ApiToken {
  token: string;
  personId: string;
}

export interface ApiOptions {
  tokens: ApiToken[];
  /** How often an idle event stream sends a keep-alive comment. */
  keepAliveMs?: number;
  serviceHealth?: () => { runner: RunnerHealth; web: WebUiHealth };
  setup?: SetupOptions;
  mcp?: McpOptions;
  /** This bearer identity is never part of the general REST token list. */
  mcpReadToken?: ApiToken;
}

const STATUS: Record<ErrorCode, 400 | 403 | 404 | 409 | 429 | 502 | 504> = {
  invalid_input: 400,
  not_found: 404,
  forbidden: 403,
  reserved_subject: 403,
  conflict: 409,
  limit: 429,
  upstream: 502,
  timeout: 504,
};

const MESSAGE_TYPES = MessageKind.options.map((kind) => `message.${kind}`);
const TextBody = z.strictObject({ text: z.string().min(1).max(20_000) });
const AnswerBody = z.strictObject({ chosen: z.number().int().nonnegative() });
const HostOutcomeBody = z.strictObject({ hostOutcome: MergeHostOutcome });
const AssignmentChangeBody = z.strictObject({
  change: ModelAssignmentChange,
  confirm: z
    .array(
      z.strictObject({
        target: AssignmentTarget,
        from: z.strictObject({ model: Text, effort: Effort.nullable() }),
      }),
    )
    .optional(),
});
const ModelGroupBody = z.strictObject({
  name: Text.max(100),
  targets: z.array(AssignmentTarget).min(1),
});
const ProviderAccountBody = z.strictObject({ balanceSource: z.enum(["provider_api", "counted"]) });
const PAGE = 500;
const THREAD_PAGE = 100;
// Keep synchronous secret detection on short error messages only.
const MAX_HTTP_ERROR_BYTES = 2 * 1024;
const OMITTED_HTTP_ERROR = "Error details were omitted.";

function auditErrorMessage(message: string): string {
  if (message.length > MAX_HTTP_ERROR_BYTES || Buffer.byteLength(message) > MAX_HTTP_ERROR_BYTES)
    return OMITTED_HTTP_ERROR;
  return maskValue(message);
}

export type ApiEnv = {
  Variables: { personId: string; authTokenId: string; mcpReadOnly: boolean };
};

/**
 * 05 §6. The HTTP API for people: project chat, threads and their cards,
 * answering a card, model settings, and the event stream (Server-Sent Events,
 * resumable with `Last-Event-ID`). The health probe is public; all other API
 * routes need a person's bearer token and run as `principal` (02 §4).
 */
export function createApi(engine: Engine, options: ApiOptions): Hono<ApiEnv> {
  const tokens = options.tokens.map((entry) => ({
    hash: digest(entry.token),
    personId: entry.personId,
  }));
  const readToken = options.mcpReadToken;
  if (readToken !== undefined) validateMcpReadToken(readToken.token);
  const readHash = readToken === undefined ? undefined : digest(readToken.token);
  if (readHash !== undefined && tokens.some(({ hash }) => knownDigest(hash, readHash))) {
    throw new Error("COW_MCP_READ_TOKEN must differ from the owner token.");
  }
  const keepAliveMs = options.keepAliveMs ?? 15_000;
  const app = new Hono<ApiEnv>();

  app.onError((error, c) => {
    if (error instanceof ToolFailure)
      return c.json(
        { error: { ...error.error, message: auditErrorMessage(error.error.message) } },
        STATUS[error.error.code],
      );
    if (error instanceof HTTPException) return error.getResponse();
    // Keep exception objects, stacks and attached context out of diagnostics.
    console.error(
      "api request failed",
      auditErrorMessage(error instanceof Error ? error.message : ""),
    );
    return c.json(
      { error: { code: "upstream", message: "The engine failed.", retryable: false } },
      500,
    );
  });

  app.use("*", async (c, next) => {
    await next();
    for (const [name, value] of Object.entries(browserSecurityHeaders)) c.header(name, value);
  });

  const unauthorized = (c: Parameters<MiddlewareHandler<ApiEnv>>[0]) =>
    c.json(
      { error: { code: "forbidden", message: "A valid token is required.", retryable: false } },
      401,
    );

  // Keep public and non-API routes public to ordinary anonymous clients, but
  // explicitly reject use of a configured scoped bearer outside enabled MCP.
  app.use("*", async (c, next) => {
    if (
      options.mcp !== undefined &&
      readHash !== undefined &&
      c.req.path !== "/mcp" &&
      knownDigest(readHash, bearerDigest(c.req.raw))
    )
      return unauthorized(c);
    await next();
  });
  app.get("/api/health", (c) => c.json({ ok: true, ...options.serviceHealth?.() }, 200));

  const authenticate =
    (allowReadToken: boolean): MiddlewareHandler<ApiEnv> =>
    async (c, next) => {
      const presented = bearerDigest(c.req.raw);
      let personId: string | undefined;
      let scoped = false;
      if (presented !== undefined) {
        for (const { hash, personId: id } of tokens) {
          if (knownDigest(hash, presented)) personId = id;
        }
        if (allowReadToken && readHash !== undefined && knownDigest(readHash, presented)) {
          scoped = true;
          personId = readToken?.personId;
        }
      }
      if (personId === undefined || presented === undefined) return unauthorized(c);
      c.set("personId", personId);
      c.set("authTokenId", presented);
      c.set("mcpReadOnly", scoped);
      await next();
    };
  app.use("/api/*", authenticate(false));
  if (options.mcp !== undefined) registerMcp(app, engine, authenticate(true), options.mcp);

  registerProjectRoutes(app, engine);
  registerReadRecoveryRoutes(app, engine);
  registerSetupRoutes(app, engine, options.setup ?? {});
  registerUsageRoutes(app, engine);

  app.post("/api/projects/:projectId/runner-handoffs", async (c) => {
    const projectId = c.req.param("projectId");
    if (engine.board.getProject(projectId)?.ownerId !== c.get("personId"))
      throw new ToolFailure("forbidden", "Only the project's owner can approve a Runner handoff.");
    const input = z
      .strictObject({
        issueId: z.string().max(100),
        sessionId: z.string().max(100),
        generation: z.string().length(36),
        sameVolumeConfirmed: z.literal(true),
      })
      .safeParse(await readJson(c.req.raw, { maxBytes: 1024 }));
    if (!input.success)
      throw new ToolFailure("invalid_input", "The Runner handoff input is invalid.");
    if (!engine.approveRunnerHandoff)
      throw new ToolFailure("conflict", "Runner handoff is not available.");
    const { issueId, sessionId, generation } = input.data;
    await engine.approveRunnerHandoff(projectId, issueId, sessionId, generation);
    return c.json({ state: "approved" }, 201);
  });

  app.get("/api/projects/:projectId/role-budgets", (c) => {
    const project = engine.requireMember(c.req.param("projectId"), c.get("personId"));
    c.header("Cache-Control", "no-store");
    return c.json({
      budgets: listRoleBudgets(engine.database.db, engine.board, engine.clock, project.id),
    });
  });

  app.post("/api/projects/:projectId/chat", async (c) => {
    const { text } = parse(TextBody, await readJson(c.req.raw));
    const projectId = c.req.param("projectId");
    const personId = c.get("personId");
    const key = parse(IdempotencyKey.optional(), c.req.header("Idempotency-Key"));
    if (key === undefined)
      return c.json({ messageId: engine.postChat(projectId, personId, text).id }, 201);

    const receipt = engine.log.transaction(() => {
      const project = engine.requireMember(projectId, personId);
      const scope = `api.chat.create:${project.id}`;
      // Store a keyed fingerprint, not a second copy of the chat text.
      const inputHash = engine.board.auditInputFingerprint(JSON.stringify({ text }));
      const earlier = engine.board.findIdempotent(personId, scope, key);
      if (earlier !== undefined) {
        if (earlier.inputHash !== inputHash)
          throw new ToolFailure(
            "conflict",
            "This idempotency key was used with a different input.",
          );
        const messageId = earlier.result.messageId;
        const stored = typeof messageId === "string" ? engine.log.get(messageId)?.line : undefined;
        if (
          stored === undefined ||
          stored.project !== project.id ||
          stored.thread !== null ||
          stored.type !== "message.chat.message" ||
          stored.actor.kind !== "human" ||
          stored.actor.id !== personId ||
          stored.trust !== "principal"
        )
          throw new ToolFailure("conflict", "The original chat receipt could not be verified.");
        return { messageId: stored.id };
      }

      const message = { messageId: engine.postChat(project.id, personId, text).id };
      engine.board.saveIdempotent(personId, scope, key, inputHash, message);
      return message;
    });
    return c.json(receipt, 201);
  });

  registerThreadRoutes(app, engine);

  app.get("/api/projects/:projectId/models", (c) => {
    engine.requireMember(c.req.param("projectId"), c.get("personId"));
    return c.json({
      models: engine.connector.list(),
      providerAdapters: engine.connector.listAdapters(),
    });
  });

  app.get("/api/projects/:projectId/model-assignments", (c) => {
    const project = engine.requireMember(c.req.param("projectId"), c.get("personId"));
    const coordinator = engine.assignments.current(project.id, "coordinator");
    return c.json({
      assignments: engine.assignments.list(project.id),
      mode: engine.connector.harnessMode(coordinator?.model),
    });
  });

  app.post("/api/projects/:projectId/model-assignments", async (c) => {
    const { change, confirm } = parse(AssignmentChangeBody, await readJson(c.req.raw));
    const result = engine.changeModelAssignments(
      c.req.param("projectId"),
      c.get("personId"),
      change,
      confirm,
    );
    return c.json(result, 200);
  });

  app.get("/api/projects/:projectId/model-groups", (c) => {
    const project = engine.requireMember(c.req.param("projectId"), c.get("personId"));
    return c.json({ groups: engine.assignments.groups(project.id) });
  });

  app.post("/api/projects/:projectId/model-groups", async (c) => {
    const body = parse(ModelGroupBody, await readJson(c.req.raw));
    const group = engine.createModelGroup(
      c.req.param("projectId"),
      c.get("personId"),
      body,
      parse(IdempotencyKey.optional(), c.req.header("Idempotency-Key")),
    );
    return c.json({ group }, 201);
  });

  app.put("/api/projects/:projectId/model-groups/:groupId", async (c) => {
    const body = parse(ModelGroupBody, await readJson(c.req.raw));
    const group = engine.updateModelGroup(
      c.req.param("projectId"),
      c.get("personId"),
      c.req.param("groupId"),
      body,
    );
    return c.json({ group }, 200);
  });

  app.delete("/api/projects/:projectId/model-groups/:groupId", (c) => {
    engine.deleteModelGroup(c.req.param("projectId"), c.get("personId"), c.req.param("groupId"));
    return c.body(null, 204);
  });

  app.get("/api/projects/:projectId/provider-accounts", (c) => {
    c.header("Cache-Control", "no-store");
    const project = engine.requireMember(c.req.param("projectId"), c.get("personId"));
    return c.json({ accounts: engine.assignments.accounts(project.id) });
  });

  app.put("/api/projects/:projectId/provider-accounts/:provider", async (c) => {
    c.header("Cache-Control", "no-store");
    const { balanceSource } = parse(ProviderAccountBody, await readJson(c.req.raw));
    const account = engine.saveProviderAccount(
      c.req.param("projectId"),
      c.get("personId"),
      c.req.param("provider"),
      balanceSource,
    );
    return c.json({ account }, 200);
  });

  app.post("/api/projects/:projectId/provider-accounts/:provider/refresh", async (c) => {
    c.header("Cache-Control", "no-store");
    const account = await engine.refreshProviderAccount(
      c.req.param("projectId"),
      c.get("personId"),
      c.req.param("provider"),
    );
    return c.json({ account });
  });

  app.get("/api/threads/:threadId", (c) => {
    const requestedId = c.req.param("threadId");
    const cursors = c.req.queries("cursor");
    const personId = c.get("personId");
    const thread =
      cursors === undefined
        ? engine.threadFor(requestedId, personId)
        : engine.board.getThread(requestedId);
    // Preserve legacy item-read errors; paginated history never distinguishes
    // an inaccessible thread from a missing one, even with a malformed cursor.
    if (
      thread === undefined ||
      (cursors !== undefined && engine.board.getProject(thread.projectId)?.ownerId !== personId)
    )
      throw notFound("Thread");

    let beforeSeq: number | undefined;
    if (cursors !== undefined) {
      const value = cursors[0];
      const cursor =
        cursors.length === 1 && value && value.length <= 2048 ? engine.log.get(value) : undefined;
      // Only a message event in this exact thread and project can bound history.
      if (
        cursor === undefined ||
        cursor.line.thread !== thread.id ||
        cursor.line.project !== thread.projectId ||
        !MESSAGE_TYPES.includes(cursor.line.type)
      )
        throw new ToolFailure("invalid_input", "The cursor is not a message of this thread.");
      beforeSeq = cursor.seq;
    }

    const page = engine.log.list({
      projectId: thread.projectId,
      threadId: thread.id,
      types: MESSAGE_TYPES,
      ...(beforeSeq === undefined ? {} : { beforeSeq }),
      latest: THREAD_PAGE + 1,
    });
    const shown = page.slice(-THREAD_PAGE);
    const messages = shown.map(({ line }) => line.payload);
    const nextCursor = page.length > THREAD_PAGE ? shown[0]?.line.id : undefined;
    if (cursors !== undefined) {
      return c.json({ messages, ...(nextCursor === undefined ? {} : { nextCursor }) }, 200, {
        "Cache-Control": "no-store",
      });
    }
    // Legacy consumers keep the exact same JSON shape.
    if (nextCursor !== undefined) {
      c.header("X-Cow-Thread-Older-Cursor", encodeURIComponent(nextCursor));
    }
    const detail = {
      thread: threadView(thread),
      decisions: engine.board
        .listDecisions(thread.id)
        .map((card) =>
          decisionView(
            card,
            engine.board.canRecordMergeHostOutcome(card),
            engine.board.canRecheckMergeHostOutcome(card, c.get("personId")),
          ),
        ),
      messages,
    };
    return c.json(detail, 200, { "Cache-Control": "no-store" });
  });

  app.post("/api/threads/:threadId/messages", async (c) => {
    const { text } = parse(TextBody, await readJson(c.req.raw));
    const threadId = c.req.param("threadId");
    const personId = c.get("personId");
    const key = parse(IdempotencyKey.optional(), c.req.header("Idempotency-Key"));
    if (key === undefined)
      return c.json({ messageId: engine.postThreadMessage(threadId, personId, text).id }, 201);

    const receipt = engine.log.transaction(() => {
      const thread = engine.threadFor(threadId, personId);
      const scope = `api.thread.message.create:${thread.id}`;
      const inputHash = engine.board.auditInputFingerprint(JSON.stringify({ text }));
      const earlier = engine.board.findIdempotent(personId, scope, key);
      if (earlier !== undefined) {
        if (earlier.inputHash !== inputHash)
          throw new ToolFailure(
            "conflict",
            "This idempotency key was used with a different input.",
          );
        const messageId = earlier.result.messageId;
        const stored = typeof messageId === "string" ? engine.log.get(messageId)?.line : undefined;
        if (
          stored === undefined ||
          stored.project !== thread.projectId ||
          stored.thread !== thread.id ||
          stored.type !== "message.thread.message" ||
          stored.actor.kind !== "human" ||
          stored.actor.id !== personId ||
          stored.trust !== "principal"
        )
          throw new ToolFailure(
            "conflict",
            "The original thread message receipt could not be verified.",
          );
        return { messageId: stored.id };
      }

      // A closed-thread rejection must be recorded outside the successful-write transaction.
      if (isClosedThread(thread.status)) return { closedThread: thread };

      const message = { messageId: engine.postThreadMessage(thread.id, personId, text).id };
      engine.board.saveIdempotent(personId, scope, key, inputHash, message);
      return message;
    });
    if (receipt.closedThread !== undefined) {
      const thread = receipt.closedThread;
      engine.board.requireOpenThread(
        thread,
        { actor: { kind: "human", id: personId }, trust: "principal", threadId: thread.id },
        "message",
      );
      throw new Error("Expected a closed thread.");
    }
    return c.json(receipt, 201);
  });

  registerMergeLineCommentRoutes(app, engine);

  app.get("/api/decisions/:decisionId/merge-review", async (c) => {
    const review = await engine.mergeReview(c.req.param("decisionId"), c.get("personId"));
    c.header("Cache-Control", "no-store");
    return c.json(review);
  });

  app.post("/api/decisions/:decisionId/host-outcome", async (c) => {
    const { hostOutcome } = parse(HostOutcomeBody, await readJson(c.req.raw));
    return c.json(
      engine.board.recordMergeHostOutcome(
        c.req.param("decisionId"),
        c.get("personId"),
        hostOutcome,
      ),
    );
  });

  app.post("/api/decisions/:decisionId/host-outcome/recheck", async (c) => {
    const result = await engine.recheckMergeHostOutcome(
      c.req.param("decisionId"),
      c.get("personId"),
    );
    c.header("Cache-Control", "no-store");
    return c.json(result);
  });

  app.post("/api/decisions/:decisionId/answer", async (c) => {
    const body = parse(AnswerBody, await readJson(c.req.raw));
    const key = c.req.header("Idempotency-Key");
    const envelope = engine.answerDecision(
      c.req.param("decisionId"),
      c.get("personId"),
      body.chosen,
      parse(IdempotencyKey.optional(), key),
    );
    return c.json({ messageId: envelope.id }, 201);
  });

  app.get("/api/projects/:projectId/events", (c) => {
    const project = engine.requireMember(c.req.param("projectId"), c.get("personId"));
    const since = c.req.header("Last-Event-ID") ?? c.req.query("since");
    let after = 0;
    if (since !== undefined && since !== "") {
      const known = engine.log.get(since);
      if (known === undefined || known.line.project !== project.id) {
        throw new ToolFailure("invalid_input", "The event to resume from is not in this project.");
      }
      after = known.seq;
    }

    const response = streamSSE(c, async (stream) => {
      // Subscribe before reading the backlog so nothing falls between the two.
      // The subscription only marks that new events exist; they are read back
      // from the log a page at a time, so a slow client holds no queue in memory.
      let fresh = false;
      let wake: (() => void) | undefined;
      const unsubscribe = engine.log.subscribe((stored) => {
        if (stored.line.project !== project.id) return;
        fresh = true;
        wake?.();
      });
      stream.onAbort(() => {
        unsubscribe();
        wake?.();
      });
      const send = async (stored: StoredEvent) => {
        if (stored.seq <= after) return;
        if (stored.line.type === BUDGET_SEND_HELD) {
          after = stored.seq;
          return;
        }
        const payload = stored.line.payload;
        const activity = payload.activity;
        const sessionId =
          payload.sessionId ??
          (typeof activity === "object" && activity !== null && "sessionId" in activity
            ? activity.sessionId
            : undefined);
        const projectsSession =
          stored.line.type.startsWith("session.") ||
          stored.line.type === "activity.created" ||
          stored.line.type === "issue.mention_dispatched";
        const session =
          projectsSession && typeof sessionId === "string"
            ? engine.board.getSession(sessionId)
            : undefined;
        const state =
          session !== undefined && engine.board.getIssue(session.issueId)?.projectId === project.id
            ? engine.board.sessionView(session).state
            : undefined;
        await stream.writeSSE({
          id: stored.line.id,
          event: stored.line.type,
          data: JSON.stringify(
            state === undefined
              ? stored.line
              : { ...stored.line, payload: { ...payload, sessionState: state } },
          ),
        });
        after = stored.seq;
      };
      const catchUp = async () => {
        for (;;) {
          const page = engine.log.list({ projectId: project.id, afterSeq: after, limit: PAGE });
          for (const stored of page) {
            if (stream.aborted) return;
            await send(stored);
          }
          if (page.length < PAGE) return;
        }
      };
      try {
        await catchUp();
        while (!stream.aborted) {
          if (fresh) {
            fresh = false;
            await catchUp();
            continue;
          }
          const timedOut = await new Promise<boolean>((resolve) => {
            const timer = setTimeout(() => resolve(true), keepAliveMs);
            wake = () => {
              clearTimeout(timer);
              resolve(false);
            };
          });
          wake = undefined;
          if (timedOut && !stream.aborted) await stream.write(": keep-alive\n\n");
        }
      } finally {
        unsubscribe();
      }
    });
    // Hono sets no-cache while creating the stream. Keep it and disallow storage.
    response.headers.append("Cache-Control", "no-store");
    return response;
  });

  registerBoardApi(app, engine);
  registerInboxRoutes(app, engine);
  registerMemoryRoutes(app, engine);
  return app;
}

function digest(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

function bearerDigest(request: Request): string | undefined {
  const match = /^Bearer (\S+)$/.exec(request.headers.get("Authorization") ?? "");
  return match?.[1] === undefined ? undefined : digest(match[1]);
}

function knownDigest(known: string, presented: string | undefined): boolean {
  return (
    presented !== undefined &&
    timingSafeEqual(Buffer.from(known, "hex"), Buffer.from(presented, "hex"))
  );
}

export function sameApiToken(left: string, right: string): boolean {
  return knownDigest(digest(left), digest(right));
}

export function validateMcpReadToken(token: string): void {
  if (token.length < 24 || token.length > 4096 || /[^A-Za-z0-9._~-]/u.test(token))
    throw new Error(
      "COW_MCP_READ_TOKEN must be 24–4096 URL-safe characters (letters, digits, '.', '_', '~', '-').",
    );
}

/** Route scoped bearer requests through API guards only when MCP is enabled. */
export function scopedMcpBearer(
  token: string | undefined,
  enabled: boolean,
): (request: Request) => boolean {
  if (!enabled || token === undefined) return () => false;
  const hash = digest(token);
  return (request) => knownDigest(hash, bearerDigest(request));
}

function decisionView(
  card: DecisionRow,
  canRecordMergeHostOutcome: boolean,
  canRecheckMergeHostOutcome: boolean,
) {
  return {
    id: card.id,
    issueId: card.issueId,
    status: card.status,
    request: card.request,
    requestMessageId: card.requestEventId,
    chosen: card.chosen,
    answeredAt: card.answeredAt,
    executedAt: card.executedAt,
    execution: card.execution,
    ...(canRecordMergeHostOutcome ? { canRecordMergeHostOutcome } : {}),
    ...(canRecheckMergeHostOutcome ? { canRecheckMergeHostOutcome } : {}),
  };
}
