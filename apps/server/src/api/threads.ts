import { ThreadLifecycleAction, ThreadState } from "@cow-harness/protocol";
import type { Hono } from "hono";
import { z } from "zod";
import type { ThreadRow } from "../board.js";
import type { Engine } from "../engine.js";
import type { ApiEnv } from "./app.js";
import { parse, readJson } from "./input.js";

const LifecycleBody = z.strictObject({ action: ThreadLifecycleAction });

export function registerThreadRoutes(app: Hono<ApiEnv>, engine: Engine): void {
  app.get("/api/projects/:projectId/threads", (c) => {
    const project = engine.requireMember(c.req.param("projectId"), c.get("personId"));
    const state = c.req.query("status");
    const status = state === undefined ? undefined : parse(ThreadState, state);
    return c.json({ threads: engine.board.listThreads(project.id, status).map(threadView) }, 200, {
      "Cache-Control": "no-store",
    });
  });

  app.post("/api/threads/:threadId/lifecycle", async (c) => {
    const personId = c.get("personId");
    const thread = engine.threadFor(c.req.param("threadId"), personId);
    const { action } = parse(LifecycleBody, await readJson(c.req.raw));
    const result = engine.board.changeThreadLifecycle(thread.id, action, {
      actor: { kind: "human", id: personId },
      trust: "principal",
      threadId: thread.id,
    });
    if (!result.accepted)
      return c.json(
        {
          error: {
            code: "conflict",
            message: result.blockers.length
              ? "This thread still has unfinished work."
              : "This transition is not available.",
            retryable: false,
          },
          blockers: result.blockers,
        },
        409,
      );
    return c.json(result);
  });
}

export function threadView(thread: ThreadRow) {
  return {
    id: thread.id,
    title: thread.title,
    goal: thread.goal,
    status: thread.status,
    checklist: thread.checklist,
    createdAt: thread.createdAt,
    updatedAt: thread.updatedAt,
  };
}
