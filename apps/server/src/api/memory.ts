import { checkSecrets } from "@cow-harness/policy";
import { AliasTable, MemoryReadInput } from "@cow-harness/protocol";
import type { Hono } from "hono";
import { aliasDecisionMemoryResult } from "../decision-memory.js";
import type { Engine } from "../engine.js";
import { notFound, ToolFailure } from "../tools/errors.js";
import { readProjectMemory } from "../tools/project.js";
import { maskValue } from "../tools/redact.js";
import type { ApiEnv } from "./app.js";
import { pageLimit } from "./pagination.js";

function requireProjectMemory(engine: Engine, projectId: string, personId: string) {
  try {
    return engine.requireMember(projectId, personId);
  } catch (error) {
    if (error instanceof ToolFailure && ["forbidden", "not_found"].includes(error.error.code))
      throw notFound("The memory subject");
    throw error;
  }
}

function addressableSubject(subject: string): boolean {
  // Invalid or redacted legacy names cannot be used as human navigation without
  // publishing a raw secret/ID or exposing an unusable placeholder as a subject.
  return (
    MemoryReadInput.safeParse({ subject }).success &&
    checkSecrets(subject).ok &&
    maskValue(subject) === subject
  );
}

export function registerMemoryRoutes(app: Hono<ApiEnv>, engine: Engine) {
  app.get("/api/projects/:projectId/memory", (c) => {
    c.header("Cache-Control", "no-store");
    const project = requireProjectMemory(engine, c.req.param("projectId"), c.get("personId"));
    const limit = pageLimit(c.req.query("limit"));
    let after = c.req.query("cursor");
    if (
      after !== undefined &&
      (!addressableSubject(after) || !engine.board.hasMemorySubject(project.id, after))
    )
      throw new ToolFailure("invalid_input", "The cursor is not in this list.");

    const subjects: string[] = [];
    while (subjects.length <= limit) {
      // One extra accepted subject is evidence of a next page. Advancing
      // through the last raw row lets rejected legacy rows never stall a scan.
      const chunk = engine.board.listMemorySubjects(project.id, { after, limit: limit + 1 });
      for (const subject of chunk) {
        if (addressableSubject(subject)) subjects.push(subject);
        if (subjects.length > limit) break;
      }
      after = chunk.at(-1);
      if (after === undefined || chunk.length < limit + 1) break;
    }
    return c.json({
      subjects: subjects.slice(0, limit),
      nextCursor: subjects.length > limit ? subjects[limit - 1] : null,
    });
  });

  app.get("/api/projects/:projectId/memory/:subject", (c) => {
    c.header("Cache-Control", "no-store");
    const project = requireProjectMemory(engine, c.req.param("projectId"), c.get("personId"));
    const subject = c.req.param("subject");
    if (!addressableSubject(subject)) throw notFound("The memory subject");

    // The same projection, credential mask and evidenced decision-ID aliasing as a model's memory_read.
    const masked = {
      data: maskValue(readProjectMemory(engine.board, engine.log, project.id, subject)),
    };
    const aliases = new AliasTable();
    const view = aliases.aliasDeep(
      aliasDecisionMemoryResult(engine.board, engine.log, project.id, masked, aliases),
    );
    if (view === null || typeof view !== "object" || !("data" in view))
      throw notFound("The memory subject");
    return c.json({ memory: view.data });
  });
}
