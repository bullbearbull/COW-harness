import { checkSecrets } from "@cow-harness/policy";
import { AliasTable, MemoryReadInput } from "@cow-harness/protocol";
import type { Hono } from "hono";
import { aliasDecisionMemoryResult } from "../decision-memory.js";
import type { Engine } from "../engine.js";
import { notFound, ToolFailure } from "../tools/errors.js";
import { readProjectMemory } from "../tools/project.js";
import { maskValue } from "../tools/redact.js";
import type { ApiEnv } from "./app.js";
import { pageRows } from "./pagination.js";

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
    const subjects = engine.board.listMemorySubjects(project.id).filter(addressableSubject);
    const page = pageRows(
      subjects,
      { cursor: c.req.query("cursor"), limit: c.req.query("limit") },
      (subject) => subject,
    );
    return c.json({ subjects: page.rows, nextCursor: page.nextCursor });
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
