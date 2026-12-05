import { SQLiteSyncDialect } from "drizzle-orm/sqlite-core";
import { describe, expect, it } from "vitest";
import { createApi } from "../src/api/app.js";
import { PROJECT_USAGE_ROW_LIMIT } from "../src/api/usage.js";
import { nonModelUsageErrorQuery } from "../src/api/usage-error-source.js";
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
  const ownerChange = {
    actor: { kind: "human" as const, id: s.ownerId },
    trust: "principal" as const,
    threadId: null,
  };
  const newSession = (projectId = s.projectId) => {
    const issue = s.engine.board.createIssue(
      { projectId, title: "Fixture issue", threadId: null },
      ownerChange,
    );
    const session = s.engine.board.createSession(
      {
        issueId: issue.id,
        workerId: s.workerId,
        roleId: "worker",
        model: "Explore+",
        effort: null,
        trigger: "worker_call",
        directiveCommentId: null,
        writes: false,
        branch: null,
        state: "pending",
      },
      ownerChange,
    );
    return { session, issue };
  };
  return {
    ...s,
    outsideProject,
    newSession,
    sessionTurn: (
      target: ReturnType<typeof newSession>,
      ts: string,
      payload: Record<string, unknown>,
    ) =>
      s.engine.log.appendModelTurn({
        projectId: target.issue.projectId,
        threadId: null,
        actor: { kind: "worker", id: target.session.workerId },
        trust: "relay",
        ts,
        payload: { refs: { sessionId: target.session.id, issueId: target.issue.id }, ...payload },
      }),
    sessionUsage: (id: string, query?: Record<string, string>, bearer = token) =>
      app.request(`/api/sessions/${id}/usage?${new URLSearchParams(query)}`, {
        headers: { Authorization: `Bearer ${bearer}` },
      }),
    turn: (ts: string, payload: Record<string, unknown>, projectId = s.projectId) =>
      s.engine.log.appendModelTurn({
        projectId,
        threadId: null,
        actor: { kind: "system", id: s.engine.system.id },
        trust: "relay",
        ts,
        payload,
      }),
    get: (
      suffix: string,
      query?: Record<string, string>,
      bearer = token,
      projectId = s.projectId,
    ) =>
      app.request(`/api/projects/${projectId}/usage${suffix}?${new URLSearchParams(query)}`, {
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
        truncated: false,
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
      const foreignCursor = `v1.${Buffer.from(outside.id, "utf8").toString("base64url")}`;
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
          source: "model",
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
  it("preserves distinct catalog labels and masks control characters", async () => {
    const s = fixture();
    try {
      for (const modelName of [
        "Explore+",
        "Review+",
        "Explore",
        "Line\nbreak",
        "Bidi\u202Espoof",
      ]) {
        s.turn(from, { modelName, provider: "fixture.chat", step: 1 });
      }
      const result = await (await s.get("", { from, to })).json();
      expect(result.rows.map((row: { model: string }) => row.model).sort()).toEqual([
        "Explore",
        "Explore+",
        "Review+",
        "Unknown",
        "Unknown",
      ]);
    } finally {
      await s.engine.close();
    }
  });

  it("keeps cursors stable when another project writes and pages across timestamp ties", async () => {
    const s = fixture();
    try {
      const older = "2026-12-01T01:00:00Z";
      const newer = "2026-12-01T02:00:00Z";
      const add = (name: string, ts: string, project?: string) =>
        s.turn(
          ts,
          { modelName: name, provider: "fixture.chat", error: "Safe fixture error" },
          project,
        );
      add("oldest", older);
      add("old", older);
      add("tie-old", newer);
      add("tie-middle", newer);
      add("tie-new", newer);

      const query = { from, to, limit: "2" };
      const first = await (await s.get("/errors", query)).json();
      expect(first.errors.map((error: { model: string }) => error.model)).toEqual([
        "tie-new",
        "tie-middle",
      ]);
      expect(first.nextCursor).toMatch(/^e1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/u);
      add("outside newer", "2026-12-01T03:00:00Z", s.outsideProject.id);
      add("outside tie", newer, s.outsideProject.id);
      expect(await (await s.get("/errors", query)).json()).toEqual(first);

      const second = await (await s.get("/errors", { ...query, cursor: first.nextCursor })).json();
      expect(second.errors.map((error: { model: string }) => error.model)).toEqual([
        "tie-old",
        "old",
      ]);
      const third = await (await s.get("/errors", { ...query, cursor: second.nextCursor })).json();
      expect(third.errors.map((error: { model: string }) => error.model)).toEqual(["oldest"]);
      expect(third.nextCursor).toBeNull();
      expect((await s.get("/errors", { ...query, cursor: "15" })).status).toBe(400);
      expect(
        (await s.get("/errors", { ...query, to: newer, cursor: first.nextCursor })).status,
      ).toBe(400);
    } finally {
      await s.engine.close();
    }
  });

  it("merges all four scoped sources by descending time and sequence without projecting raw diagnostics", async () => {
    const s = fixture();
    try {
      const joined = "2026-12-01T02:00:00Z";
      const older = "2026-12-01T01:00:00Z";
      const secret = "Bearer sk-fixture-secret private/path.txt person-fixture-name";
      const append = (
        type: string,
        payload: Record<string, unknown>,
        fixture: {
          ts?: string;
          projectId?: string;
          worker?: boolean;
        } = {},
      ) =>
        s.engine.log.append({
          ts: fixture.ts ?? joined,
          projectId: fixture.projectId ?? s.projectId,
          threadId: null,
          actor: fixture.worker
            ? { kind: "worker", id: s.workerId }
            : { kind: "system", id: s.engine.system.id },
          trust: "relay",
          type,
          payload: type === "tool.result" ? { callId: "usage-fixture", ...payload } : payload,
        });
      const result = (code: string) => ({
        ok: false,
        error: { code, message: secret, retryable: true },
      });
      s.turn(older, {
        modelName: "Explore",
        provider: "example.chat",
        errorKind: "timeout",
        error: secret,
      });
      s.turn(joined, {
        modelName: "Coordinator",
        provider: "example.chat",
        errorKind: "provider",
        error: secret,
      });
      append(
        "session.tool_failure_observed",
        { passed: false, key: secret, input: secret },
        { worker: true },
      );
      append("session.tool_failure_observed", { passed: true, output: secret }, { worker: true });
      append("tool.result", { tool: "pr_status", result: result("timeout") });
      append("thread.lifecycle_rejected", { message: secret, name: secret });
      // A repo-facing operation denied at the policy boundary does not
      // establish that the external host failed.
      append("tool.result", { tool: "pr_open", result: result("forbidden") }, { ts: older });
      append("issue.recovery_cleanup_failed", { message: secret, output: secret }, { ts: older });
      append(
        "tool.result",
        { tool: "pr_open", result: result("timeout") },
        { projectId: s.outsideProject.id },
      );
      append(
        "session.tool_failure_observed",
        { passed: false },
        { projectId: s.outsideProject.id, worker: true },
      );
      const query = { from, to, limit: "2" };
      const pageOneResponse = await s.get("/errors", query);
      const raw = await pageOneResponse.text();
      expect(pageOneResponse.status).toBe(200);
      expect(raw).not.toContain("private/path.txt");
      expect(raw).not.toContain("person-fixture-name");
      expect(raw).not.toContain("sk-fixture-secret");
      const one = JSON.parse(raw);
      expect(one.errors.map((row: { source: string }) => row.source)).toEqual([
        "board_engine",
        "repository_host",
      ]);
      expect(one.errors[1]).toMatchObject({ model: null, provider: null, code: "timeout" });
      const two = await (await s.get("/errors", { ...query, cursor: one.nextCursor })).json();
      expect(two.errors.map((row: { source: string }) => row.source)).toEqual([
        "worker_tool",
        "model",
      ]);
      const three = await (await s.get("/errors", { ...query, cursor: two.nextCursor })).json();
      expect(three.errors.map((row: { code: string }) => row.code)).toEqual(["other", "forbidden"]);
      expect(JSON.stringify(three)).not.toContain("private/path.txt");
      const four = await (await s.get("/errors", { ...query, cursor: three.nextCursor })).json();
      expect(four).toMatchObject({
        errors: [{ source: "model", model: "Explore" }],
        nextCursor: null,
      });
      for (const [source, length] of [
        ["model", 2],
        ["worker_tool", 1],
        ["repository_host", 1],
        ["board_engine", 3],
      ] as const) {
        const only = await (await s.get("/errors", { from, to, source })).json();
        expect(only.errors.map((row: { source: string }) => row.source)).toEqual(
          Array(length).fill(source),
        );
      }

      const model = await (
        await s.get("/errors", { from, to, limit: "1", source: "model" })
      ).json();
      expect(model).toMatchObject({ errors: [{ source: "model", model: "Coordinator" }] });
      const olderModel = await (
        await s.get("/errors", {
          from,
          to,
          limit: "1",
          source: "model",
          cursor: model.nextCursor,
        })
      ).json();
      expect(olderModel).toMatchObject({
        errors: [{ source: "model", model: "Explore" }],
        nextCursor: null,
      });
      const lastCursorChar = model.nextCursor.slice(-1);
      const tampered = model.nextCursor.slice(0, -1) + (lastCursorChar === "A" ? "Q" : "A");
      expect((await s.get("/errors", { from, to, source: "model", cursor: tampered })).status).toBe(
        400,
      );
      expect((await s.get("/errors", { from, to, cursor: model.nextCursor })).status).toBe(400);
      expect(
        (await s.get("/errors", { ...query, cursor: one.nextCursor, source: "repository_host" }))
          .status,
      ).toBe(400);
      expect(
        (await s.get("/errors", { ...query, cursor: one.nextCursor, from: older })).status,
      ).toBe(400);
      expect((await s.get("/errors", { ...query, source: "unknown" })).status).toBe(400);
      const foreign = await (
        await s.get("/errors", { ...query, limit: "1" }, outsideToken, s.outsideProject.id)
      ).json();
      expect(foreign.nextCursor).toEqual(expect.any(String));
      expect((await s.get("/errors", { ...query, cursor: foreign.nextCursor })).status).toBe(400);
      expect((await s.get("/errors", query, outsideToken)).status).toBe(403);
      const implicit = await (await s.get("/errors", { limit: "1" })).json();
      s.clock.advance(1000);
      const continuation = await (
        await s.get("/errors", { limit: "1", cursor: implicit.nextCursor })
      ).json();
      expect(continuation).toMatchObject({
        from: implicit.from,
        to: implicit.to,
        errors: [{ source: "repository_host" }],
      });
    } finally {
      await s.engine.close();
    }
  });

  it("uses scoped repository decision receipts without relabeling ambiguous outside effects", async () => {
    const s = fixture();
    try {
      const ts = "2026-12-01T01:00:00Z";
      const meta = {
        ts,
        projectId: s.projectId,
        threadId: null,
        actor: { kind: "system" as const, id: s.engine.system.id },
        trust: "relay" as const,
      };
      const secret = "Bearer sk-fixture-secret person-fixture-name private/path.txt";
      const failure = (type: string, payload: Record<string, unknown>) => {
        const cause = s.engine.log.append({
          ...meta,
          type: "session.fixture_request",
          payload: {},
        });
        s.engine.log.append({ ...meta, type, causedBy: cause.id, payload });
        s.engine.log.append({
          ...meta,
          type: "tool.result",
          causedBy: cause.id,
          payload: {
            callId: "fixture",
            tool: "decision_execute",
            result: {
              ok: false,
              error: { code: "timeout", message: secret, retryable: false },
            },
          },
        });
      };
      failure("decision.result_unknown", {
        code: "timeout",
        reason: "merge_outcome_unknown",
        adapterMessage: secret,
      });
      failure("decision.no_effect", { code: "conflict", retryable: true, message: secret });
      failure("decision.result_unknown", { code: "upstream", adapterMessage: secret });
      const response = await s.get("/errors", { from, to });
      expect(response.status).toBe(200);
      const raw = await response.text();
      expect(raw).not.toMatch(/fixture-secret|person-fixture|private\/path/);
      expect(JSON.parse(raw).errors).toMatchObject([
        { source: "board_engine", code: "upstream" },
        { source: "repository_host", code: "conflict" },
        { source: "repository_host", code: "timeout" },
      ]);
      expect(JSON.parse(raw).errors).toHaveLength(3);
    } finally {
      await s.engine.close();
    }
  });

  it("shows read-only cleanup failure after a successful model turn without its diagnostics", async () => {
    const s = fixture();
    try {
      const ts = "2026-12-01T01:00:00Z";
      s.turn(ts, { modelName: "Explore", provider: "fixture", step: 1 });
      s.engine.log.append({
        ts,
        projectId: s.projectId,
        threadId: null,
        actor: { kind: "worker", id: s.workerId },
        trust: "relay",
        type: "session.cleanup_failed",
        payload: { error: "private fixture diagnostic" },
      });
      for (const source of [undefined, "board_engine"]) {
        const query: Record<string, string> = { from, to };
        if (source !== undefined) query.source = source;
        const response = await s.get("/errors", query);
        expect(response.status).toBe(200);
        const raw = await response.text();
        expect(raw).not.toContain("private fixture diagnostic");
        expect(JSON.parse(raw).errors).toEqual([
          {
            source: "board_engine",
            model: null,
            provider: null,
            ts,
            code: "other",
            message: "The board or engine operation failed or could not be verified.",
          },
        ]);
      }
    } finally {
      await s.engine.close();
    }
  });

  it("uses a single non-correlated indexed prior-receipt scan for page-limited source queries", async () => {
    const s = fixture();
    try {
      const statement = nonModelUsageErrorQuery({
        projectId: s.projectId,
        source: undefined,
        start: Date.parse(from) / 1000,
        end: Date.parse(to) / 1000,
        limit: 4,
        anchor: { ts: Date.parse(to) / 1000, seq: 100 },
      });
      const { sql, params } = new SQLiteSyncDialect().sqlToQuery(statement);
      const plan = (
        s.engine.database.sqlite.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as {
          detail: string;
        }[]
      ).map(({ detail }) => detail);
      expect(plan.filter((line) => line.includes("MATERIALIZE usage_receipts"))).toHaveLength(1);
      expect(
        plan.filter(
          (line) =>
            line.includes("event_decision_memory_evidence") &&
            line.includes("project_id=? AND type=?"),
        ).length,
      ).toBe(4); // One scoped receipt scan and one scoped candidate scan per non-model source.
      expect(
        plan.filter((line) => line.includes("usage_receipts") && line.includes("LEFT-JOIN")),
      ).toHaveLength(3);
      expect(plan.join("\n")).not.toContain("CORRELATED");
      expect(sql.match(/LIMIT \?/g)).toHaveLength(3);
      expect(sql.match(/< \(\?, \?\)/g)).toHaveLength(3);
    } finally {
      await s.engine.close();
    }
  });

  it("paginates busy sources with a global stable order and no lost or repeated entries", async () => {
    const s = fixture();
    try {
      const types = [
        ["board_engine", "session.cleanup_failed", { error: "fixture" }],
        ["repository_host", "issue.pull_open_unknown", {}],
        ["worker_tool", "session.tool_failure_observed", { passed: false }],
        ["model", "model.turn", {}],
      ] as const;
      const expected: { ts: string; source: string }[] = [];
      // More than one complete page per source, interleaved at tied timestamps.
      for (let n = 0; n < 44; n++) {
        const ts = new Date(Date.parse(from) + (Math.floor(n / 4) + 1) * 1000).toISOString();
        const [source, type, payload] = types[n % types.length] ?? types[0];
        if (source === "model") s.turn(ts, { modelName: "fixture", error: "fixture" });
        else
          s.engine.log.append({
            ts,
            projectId: s.projectId,
            threadId: null,
            actor: { kind: source === "worker_tool" ? "worker" : "system", id: s.workerId },
            trust: "relay",
            type,
            payload,
          });
        expected.unshift({ ts, source });
      }
      const found: typeof expected = [];
      let cursor: string | null = null;
      for (let attempt = 0; attempt < 20; attempt++) {
        const response = await s.get("/errors", {
          from,
          to,
          limit: "3",
          ...(cursor === null ? {} : { cursor }),
        });
        expect(response.status).toBe(200);
        const page = (await response.json()) as {
          errors: typeof expected;
          nextCursor: string | null;
        };
        found.push(...page.errors.map(({ ts, source }) => ({ ts, source })));
        cursor = page.nextCursor;
        if (cursor === null) break;
      }
      expect(cursor).toBeNull();
      expect(found).toEqual(expected);
      const rejected = await s.get("/errors", { from, to, cursor: "obsolete-cursor" });
      expect(rejected.status).toBe(400);
      expect(await rejected.json()).toMatchObject({
        error: { code: "invalid_usage_error_cursor" },
      });
    } finally {
      await s.engine.close();
    }
  });

  it("uses migrated expression indexes for period and bounded error queries", async () => {
    const s = fixture();
    try {
      const plan = (statement: string, ...values: (string | number)[]) =>
        (
          s.engine.database.sqlite.prepare(`EXPLAIN QUERY PLAN ${statement}`).all(...values) as {
            detail: string;
          }[]
        ).map(({ detail }) => detail);
      const range =
        "project_id = ? AND type = 'model.turn' AND unixepoch(ts, 'subsec') >= ? AND unixepoch(ts, 'subsec') < ?";
      const start = Date.parse(from) / 1000;
      const end = Date.parse(to) / 1000;
      expect(
        plan(`SELECT count(*) FROM event WHERE ${range}`, s.projectId, start, end).join(" "),
      ).toContain("USING INDEX event_model_usage_history");
      const modelScope = "project_id = ? AND type = 'model.turn'";
      const scope = `${modelScope} AND json_type(payload, '$.error') = 'text'`;
      const time = "unixepoch(ts, 'subsec')";
      for (const [bounds, sort, values] of [
        [`${time} >= ?`, `${time} ASC, seq ASC`, [start]],
        [`${time} = ? AND seq > ?`, "seq ASC", [start, 1]],
        [`${time} > ?`, `${time} ASC, seq ASC`, [start]],
        [`${time} >= ? AND ${time} < ?`, `${time} DESC, seq DESC`, [start, end]],
      ] as const) {
        const details = plan(
          `SELECT id FROM event WHERE ${modelScope} AND ${bounds} ORDER BY ${sort} LIMIT ?`,
          s.projectId,
          ...values,
          5,
        ).join(" ");
        expect(details).toContain("USING INDEX event_model_usage_history");
        expect(details).not.toContain("TEMP B-TREE");
      }
      for (const [bounds, sort, values] of [
        [`${time} >= ? AND ${time} < ?`, `${time} DESC, seq DESC`, [start, end]],
        [`${time} = ? AND seq < ?`, "seq DESC", [start, 15]],
        [`${time} >= ? AND ${time} < ?`, `${time} DESC, seq DESC`, [start, end - 1]],
      ] as const) {
        const details = plan(
          `SELECT id FROM event WHERE ${scope} AND ${bounds} ORDER BY ${sort} LIMIT ?`,
          s.projectId,
          ...values,
          3,
        ).join(" ");
        expect(details).toContain("USING INDEX event_model_error_history");
        expect(details).not.toContain("TEMP B-TREE");
      }
    } finally {
      await s.engine.close();
    }
  });
});

describe("worker session usage", () => {
  it("pages in chronological order across ties and sparse siblings without exposing sibling metadata", async () => {
    const s = fixture();
    try {
      const wanted = s.newSession();
      const sibling = s.newSession();
      const start = wanted.session.createdAt;
      const later = "2026-12-04T06:00:00.010Z";
      const first = {
        modelName: "Explore+",
        role: "worker",
        step: 1,
        inputTokens: 9,
        outputTokens: 4,
        costUsd: 0.2,
      };
      const err = {
        modelName: "Review+",
        role: "worker",
        error: "private opaque provider string",
        errorKind: "auth",
      };
      s.sessionTurn(wanted, later, err);
      s.sessionTurn(wanted, start, first);
      const hidden = [];
      for (let i = 0; i < 4; i++)
        hidden.push(
          s.sessionTurn(sibling, start, { ...first, modelName: "other-session-label" }).id,
        );
      s.sessionTurn(wanted, start, { ...first, modelName: "Other step" });

      const get = (cursor?: string) =>
        s.sessionUsage(wanted.session.id, { limit: "1", ...(cursor ? { cursor } : {}) });
      const one = await (await get()).json();
      expect(one.rows).toMatchObject([
        {
          ts: start,
          model: "Explore+",
          role: "worker",
          inputTokens: 9,
          outputTokens: 4,
          costUsd: 0.2,
          failed: false,
        },
      ]);
      const twoRes = await get(one.nextCursor);
      const two = await twoRes.json();
      expect(two.rows).toEqual([]);
      expect(two.nextCursor).toMatch(/^s1\.[A-Za-z0-9_-]{78}$/u);
      const cipher = Buffer.from(two.nextCursor.slice(3), "base64url").toString("utf8");
      for (const id of hidden) expect(cipher).not.toContain(id);
      expect((await s.sessionUsage(sibling.session.id, { cursor: two.nextCursor })).status).toBe(
        400,
      );
      expect(
        (await get(`s1.${two.nextCursor[3] === "A" ? "B" : "A"}${two.nextCursor.slice(4)}`)).status,
      ).toBe(400);
      const three = await (await get(two.nextCursor)).json();
      expect(three.rows).toMatchObject([{ ts: start, model: "Other step" }]);
      const fourRes = await get(three.nextCursor);
      const fourRaw = await fourRes.text();
      expect(fourRaw).not.toContain("private opaque provider string");
      expect(JSON.parse(fourRaw)).toMatchObject({
        rows: [
          {
            ts: later,
            model: "Review+",
            failed: true,
            error: { code: "auth", message: "The provider rejected authentication." },
          },
        ],
        nextCursor: null,
      });
    } finally {
      await s.engine.close();
    }
  });

  it("uses the existing owner-only session visibility", async () => {
    const s = fixture();
    try {
      const own = s.newSession();
      const other = s.newSession(s.outsideProject.id);
      expect((await s.sessionUsage(own.session.id, {}, outsideToken)).status).toBe(403);
      expect((await s.sessionUsage(other.session.id)).status).toBe(403);
      expect((await s.sessionUsage(own.session.id, { cursor: "1" })).status).toBe(400);
    } finally {
      await s.engine.close();
    }
  });

  it("caps period aggregation and exposes only the bounded, most recent results", async () => {
    const s = fixture();
    try {
      const model = { provider: "sample", modelName: "Explore+", step: 0, inputTokens: 1 };
      s.engine.database.sqlite.transaction(() => {
        s.turn(from, { ...model, modelName: "Excluded older row" });
        for (let i = 0; i < PROJECT_USAGE_ROW_LIMIT; i++) s.turn("2026-12-01T12:00:00Z", model);
      })();
      const result = await (await s.get("", { from, to })).json();
      expect(result).toMatchObject({
        truncated: true,
        rows: [
          {
            calls: PROJECT_USAGE_ROW_LIMIT,
            inputTokens: PROJECT_USAGE_ROW_LIMIT,
            model: "Explore+",
          },
        ],
      });
      expect(result.rows).toHaveLength(1);
      expect(await (await s.get("", { from: "2026-12-01T12:00:00Z", to })).json()).toMatchObject({
        truncated: false,
      });
    } finally {
      await s.engine.close();
    }
  });
});
