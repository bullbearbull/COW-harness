import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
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

// Reserve rows for both indexed cursor lookups and the optional end check.
const MAX_MEMORY_ROWS = 1_024;
const MEMORY_SCAN_ROWS = MAX_MEMORY_ROWS - 3;
const SPARSE_CURSOR_PREFIX = "m1.";
const SPARSE_CURSOR = /^m1\.[A-Za-z0-9_-]{78}$/u;

function invalidCursor() {
  return new ToolFailure("invalid_input", "The cursor is not in this list.");
}

function memoryCursors(engine: Engine) {
  // Derive a separate key from the existing durable installation key. This
  // non-JSON domain is never a canonical tool input fingerprint.
  const key = Buffer.from(engine.board.auditInputFingerprint("cow.memory.cursor.key/v1"), "hex");
  const scope = (projectId: string, personId: string) =>
    Buffer.from(JSON.stringify([projectId, personId]), "utf8");
  return {
    encode(id: string, projectId: string, personId: string): string {
      const nonce = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", key, nonce);
      cipher.setAAD(scope(projectId, personId));
      const encrypted = Buffer.concat([cipher.update(id, "utf8"), cipher.final()]);
      return (
        SPARSE_CURSOR_PREFIX +
        Buffer.concat([nonce, cipher.getAuthTag(), encrypted]).toString("base64url")
      );
    },
    decode(value: string, projectId: string, personId: string): string {
      try {
        if (!SPARSE_CURSOR.test(value)) throw new Error();
        const encoded = value.slice(SPARSE_CURSOR_PREFIX.length);
        const bytes = Buffer.from(encoded, "base64url");
        if (bytes.toString("base64url") !== encoded) throw new Error();
        const decipher = createDecipheriv("aes-256-gcm", key, bytes.subarray(0, 12));
        decipher.setAAD(scope(projectId, personId));
        decipher.setAuthTag(bytes.subarray(12, 28));
        return Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString(
          "utf8",
        );
      } catch {
        throw invalidCursor();
      }
    },
  };
}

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
  const sparse = memoryCursors(engine);
  app.get("/api/projects/:projectId/memory", (c) => {
    c.header("Cache-Control", "no-store");
    const personId = c.get("personId");
    const project = requireProjectMemory(engine, c.req.param("projectId"), personId);
    const limit = pageLimit(c.req.query("limit"));
    const cursor = c.req.query("cursor");
    let after = cursor;
    if (cursor?.startsWith(SPARSE_CURSOR_PREFIX)) {
      const id = sparse.decode(cursor, project.id, personId);
      after = engine.board.memoryCursorSubject(project.id, id);
      if (after === undefined) throw invalidCursor();
    } else if (
      after !== undefined &&
      (!addressableSubject(after) || !engine.board.hasMemorySubject(project.id, after))
    ) {
      throw invalidCursor();
    }

    const subjects: string[] = [];
    let remaining = MEMORY_SCAN_ROWS;
    let lastVisible = false;
    while (remaining > 0) {
      const chunkLimit = Math.min(limit + 1, remaining);
      const chunk = engine.board.listMemorySubjects(project.id, { after, limit: chunkLimit });
      remaining -= chunk.length;
      for (const subject of chunk) {
        lastVisible = addressableSubject(subject);
        if (lastVisible) subjects.push(subject);
        // Preserve the normal cursor: this extra matching row was not returned.
        if (subjects.length > limit) {
          return c.json({ subjects: subjects.slice(0, limit), nextCursor: subjects[limit - 1] });
        }
        after = subject;
      }
      if (chunk.length < chunkLimit) return c.json({ subjects, nextCursor: null });
    }
    // Count one raw lookahead in the budget, without consuming it or filtering
    // it. If the scan ended exactly at the table boundary, this is the last page.
    if (
      after === undefined ||
      engine.board.listMemorySubjects(project.id, { after, limit: 1 }).length === 0
    ) {
      return c.json({ subjects, nextCursor: null });
    }
    if (lastVisible) return c.json({ subjects, nextCursor: after });
    // Never publish a withheld name. An encrypted internal row ID provides
    // a fixed-size continuation, even when this page had no visible subjects.
    const id = engine.board.memoryCursorId(project.id, after);
    if (id === undefined) throw invalidCursor();
    return c.json({ subjects, nextCursor: sparse.encode(id, project.id, personId) });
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
