import { describe, expect, it } from "vitest";
import { createApi } from "../src/api/app.js";
import { setup } from "./helpers.js";

const token = "usage-fixture-token";
const outsideToken = "outside-fixture-token";
const from = "2026-12-01T00:00:00Z";
const to = "2026-12-02T00:00:00.000Z";

function fixture() {
  const s = setup();
  const outside = s.engine.addPerson({ handle: "other", displayName: "Other Owner" });
  const outsideProject = s.engine.createProject({
    key: "OUT",
    name: "Outside",
    ownerId: outside.id,
  });
  const app = createApi(s.engine, {
    tokens: [
      { token, personId: s.ownerId },
      { token: outsideToken, personId: outside.id },
    ],
  });
  return {
    ...s,
    outsideProject,
    turn: (ts: string, payload: Record<string, unknown>, projectId = s.projectId) =>
      s.engine.log.appendModelTurn({
        projectId,
        threadId: null,
        actor: { kind: "system", id: s.engine.system.id },
        trust: "relay",
        ts,
        payload,
      }),
    get: (suffix: string, query?: Record<string, string>, bearer = token) =>
      app.request(`/api/projects/${s.projectId}/usage${suffix}?${new URLSearchParams(query)}`, {
        headers: { Authorization: `Bearer ${bearer}` },
      }),
  };
}

describe("project model usage history", () => {
  it("aggregates by model and provider with inclusive start and exclusive end", async () => {
    const s = fixture();
    try {
      const real = { provider: "example.chat", modelName: "Main model", step: 1 };
      s.turn("2026-11-30T23:59:59.999Z", { ...real, inputTokens: 99 });
      s.turn(from, { ...real, inputTokens: 100, outputTokens: 25, costUsd: 0.03 });
      s.turn("2026-12-01T16:00:00.000Z", { ...real, inputTokens: 10, costUsd: 0.01 });
      s.turn("2026-12-01T23:59:59.999Z", {
        ...real,
        error: "Opaque failure",
        errorKind: "timeout",
      });
      s.turn("2026-12-01T10:00:00.000Z", { ...real, provider: "other.chat" });
      s.turn(
        "2026-12-01T10:00:00.000Z",
        { ...real, modelName: "Outside model" },
        s.outsideProject.id,
      );
      s.turn(to, { ...real, inputTokens: 99 });
      const response = await s.get("", { from, to });
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(await response.json()).toEqual({
        from: "2026-12-01T00:00:00.000Z",
        to,
        rows: [
          {
            model: "Main model",
            provider: "example.chat",
            calls: 3,
            inputTokens: 110,
            outputTokens: 25,
            costUsd: 0.04,
            errors: 1,
          },
          {
            model: "Main model",
            provider: "other.chat",
            calls: 1,
            inputTokens: null,
            outputTokens: null,
            costUsd: null,
            errors: 0,
          },
        ],
      });
      const recent = await s.get("");
      expect(await recent.json()).toMatchObject({
        from: "2026-11-27T06:00:00.000Z",
        to: "2026-12-04T06:00:00.000Z",
      });
    } finally {
      await s.engine.close();
    }
  });

  it("enforces the UTC period, maximum days, page size and owner access", async () => {
    const s = fixture();
    try {
      expect(
        (await s.get("", { from: "2026-09-03T00:00:00Z", to: "2026-12-02T00:00:00Z" })).status,
      ).toBe(200);
      const invalidPeriods: Record<string, string>[] = [
        { from: "2026-09-02T23:59:59.999Z", to },
        { from },
        { from: to, to },
        { from: "2026-12-01T09:00:00+09:00", to },
      ];
      for (const query of invalidPeriods) {
        expect((await s.get("", query)).status).toBe(400);
        expect((await s.get("/errors", query)).status).toBe(400);
      }
      expect((await s.get("/errors", { from, to, limit: "101" })).status).toBe(400);
      expect((await s.get("", { from, to }, outsideToken)).status).toBe(403);
      expect((await s.get("/errors", { from, to }, outsideToken)).status).toBe(403);
    } finally {
      await s.engine.close();
    }
  });

  it("projects only fixed messages, pages tied timestamps and rejects a cursor from another project", async () => {
    const s = fixture();
    try {
      const failure = {
        modelName: "Audit model",
        provider: "fixture.chat",
        errorKind: "auth",
        error: "opaque-fixture-credential request-body response-body authored-prompt",
        responseBody: "private-body",
        requestHeaders: { Authorization: "Bearer fixture-only" },
        prompt: "private prompt",
        statusCode: 401,
      };
      const sameTime = "2026-12-01T06:00:00.000Z";
      s.turn(sameTime, failure);
      s.turn(sameTime, { ...failure, errorKind: "unrecognized-upstream-detail" });
      const outside = s.turn(sameTime, failure, s.outsideProject.id);
      const foreignCursor = String(s.engine.log.get(outside.id)?.seq);
      const first = await s.get("/errors", { from, to, limit: "1" });
      const raw = await first.text();
      expect(first.status).toBe(200);
      expect(raw).not.toMatch(
        /opaque-fixture-credential|response-body|authored-prompt|private|requestHeaders|fixture-only|401|unrecognized-upstream-detail/,
      );
      const result = JSON.parse(raw);
      expect(result.errors).toEqual([
        {
          ts: sameTime,
          model: "Audit model",
          provider: "fixture.chat",
          code: "other",
          message: "The model call failed.",
        },
      ]);
      expect(result.nextCursor).toEqual(expect.any(String));
      const next = await s.get("/errors", { from, to, limit: "1", cursor: result.nextCursor });
      expect(await next.json()).toMatchObject({
        nextCursor: null,
        errors: [{ code: "auth", message: "The provider rejected authentication." }],
      });
      expect((await s.get("/errors", { from, to, cursor: foreignCursor })).status).toBe(400);
    } finally {
      await s.engine.close();
    }
  });
});
