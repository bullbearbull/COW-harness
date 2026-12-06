import { AliasTable } from "@cow-harness/protocol";
import { eq } from "drizzle-orm";
import { afterEach, expect, it, vi } from "vitest";
import { createApi } from "../src/api/app.js";
import { memory } from "../src/db/schema.js";
import { aliasDecisionMemoryResult } from "../src/decision-memory.js";
import { ok, openThread, setup } from "./helpers.js";

const fixtureOwnerToken = "fixture-owner-credential";
const fixtureOtherToken = "fixture-other-credential";
const engines: ReturnType<typeof setup>["engine"][] = [];

function fixture() {
  const f = setup();
  engines.push(f.engine);
  const other = f.engine.addPerson({ handle: "other-person", displayName: "Other person" });
  const otherProject = f.engine.createProject({
    key: "OTHER",
    name: "Other project",
    ownerId: other.id,
    settings: { repo: "acme/other" },
  });
  const app = createApi(f.engine, {
    tokens: [
      { token: fixtureOwnerToken, personId: f.ownerId },
      { token: fixtureOtherToken, personId: other.id },
    ],
  });
  const path = (projectId = f.projectId) => `/api/projects/${projectId}/memory`;
  const get = (url: string, token = fixtureOwnerToken) =>
    app.request(url, { headers: { authorization: `Bearer ${token}` } });
  const meta = {
    actor: { kind: "system", id: f.engine.system.id },
    trust: "relay",
    threadId: null,
  } as const;
  return { ...f, app, get, path, meta, otherProject };
}

function seedMemoryRows(f: ReturnType<typeof fixture>, subjects: string[]) {
  // Bulk seed old malformed names without generating irrelevant update events.
  const db = f.engine.database.db;
  f.engine.log.transaction(() => {
    for (const subject of subjects) {
      db.insert(memory)
        .values({
          id: f.engine.ids.next("mem"),
          projectId: f.projectId,
          subject,
          content: "Synthetic page fixture.",
          updatedBy: f.engine.system.id,
          updatedAt: "2026-01-01T00:00:00.000Z",
        })
        .run();
    }
  });
}

afterEach(async () => {
  for (const engine of engines.splice(0)) await engine.close();
});

it("lists and reads memory only within the authenticated person's project", async () => {
  const f = fixture();
  f.engine.board.writeMemory(f.projectId, "shared-name", "Owner fixture.", f.meta);
  f.engine.board.writeMemory(
    f.otherProject.id,
    "shared-name",
    "Different project fixture.",
    f.meta,
  );
  f.engine.board.writeMemory(f.otherProject.id, "foreign-only", "Not visible here.", f.meta);
  const legacyId = f.engine.ids.next("act");
  f.engine.board.writeMemory(f.projectId, legacyId, "Inaccessible legacy title.", f.meta);
  // This fixture title is masked by the exact configured MCP redactor.
  const matcher = "mcp-fixture-shared-credential";
  const previousMatcher = process.env.COW_MCP_READ_TOKEN;
  process.env.COW_MCP_READ_TOKEN = matcher;
  f.engine.board.writeMemory(f.projectId, matcher, "Old fixture data.", f.meta);
  let listed: Response;
  try {
    listed = await f.get(f.path());
  } finally {
    if (previousMatcher === undefined) delete process.env.COW_MCP_READ_TOKEN;
    else process.env.COW_MCP_READ_TOKEN = previousMatcher;
  }
  expect(listed.status).toBe(200);
  expect(listed.headers.get("Cache-Control")).toBe("no-store");
  expect(await listed.json()).toEqual({ subjects: ["shared-name"], nextCursor: null });
  const detail = await f.get(`${f.path()}/shared-name`);
  expect(detail.headers.get("Cache-Control")).toBe("no-store");
  expect(await detail.json()).toEqual({
    memory: { subject: "shared-name", content: "Owner fixture." },
  });
  const foreign = await f.get(`${f.path(f.otherProject.id)}/shared-name`, fixtureOtherToken);
  expect(await foreign.json()).toEqual({
    memory: { subject: "shared-name", content: "Different project fixture." },
  });

  const denied = await Promise.all([
    f.get(f.path(), fixtureOtherToken),
    f.get(`${f.path()}/shared-name`, fixtureOtherToken),
    f.get(f.path(f.otherProject.id)),
    f.get(`${f.path(f.otherProject.id)}/shared-name`),
    f.get(f.path(f.engine.ids.next("prj"))),
    f.get(`${f.path()}/foreign-only`),
    f.get(`${f.path()}/absent-subject`),
    f.get(`${f.path()}/${legacyId}`),
  ]);
  const outcomes = await Promise.all(
    denied.map(async (response) => [response.status, await response.json()]),
  );
  expect(outcomes).toEqual(Array(denied.length).fill(outcomes[0]));
  expect(outcomes[0]).toMatchObject([404, { error: { code: "not_found" } }]);

  for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
    const blocked = await f.app.request(`${f.path()}/shared-name`, {
      method,
      headers: { authorization: `Bearer ${fixtureOwnerToken}` },
    });
    expect(blocked.status).toBe(404);
  }
  expect(f.engine.board.readMemory(f.projectId, "shared-name")?.content).toBe("Owner fixture.");
});

it("fills keyset pages despite inaccessible subjects and reads bounded chunks", async () => {
  const f = fixture();
  const subjects = Array.from({ length: 48 }, (_, i) => `topic-${String(i).padStart(3, "0")}`);
  for (const [i, subject] of subjects.entries()) {
    f.engine.board.writeMemory(f.projectId, subject, "Visible fixture.", f.meta);
    if (i % 2 === 0)
      f.engine.board.writeMemory(f.projectId, `${subject}_legacy`, "Hidden fixture.", f.meta);
  }
  f.engine.board.writeMemory(f.projectId, "zz_legacy", "Hidden tail.", f.meta);
  const list = vi.spyOn(f.engine.board, "listMemorySubjects");
  let cursor: string | null = null;
  for (let page = 0; page < 8; page++) {
    list.mockClear();
    const query = new URLSearchParams({ limit: "6" });
    if (cursor !== null) query.set("cursor", cursor);
    const response = await f.get(`${f.path()}?${query}`);
    const data = (await response.json()) as { subjects: string[]; nextCursor: string | null };
    expect(response.status).toBe(200);
    expect(data.subjects).toEqual(subjects.slice(page * 6, page * 6 + 6));
    expect(data.nextCursor).toBe(page === 7 ? null : subjects[page * 6 + 5]);
    expect(list.mock.calls.length).toBeGreaterThan(0);
    expect(
      list.mock.calls.every(
        ([projectId, chunk]) => projectId === f.projectId && chunk?.limit === 7,
      ),
    ).toBe(true);
    const rows = list.mock.results.flatMap((result) =>
      result.type === "return" ? result.value : [],
    );
    expect(rows.length).toBeLessThanOrEqual(14);
    const previous = cursor;
    if (previous !== null) expect(rows.every((row) => row > previous)).toBe(true);
    cursor = data.nextCursor;
  }
  expect((await f.get(`${f.path()}?cursor=missing-subject`)).status).toBe(400);
  expect((await f.get(`${f.path()}?cursor=zz_legacy`)).status).toBe(400);
});

it("bounds sparse memory scans and continues without disclosing or losing hidden anchors", async () => {
  const f = fixture();
  const otherOwned = f.engine.createProject({
    key: "SAME",
    name: "Same owner",
    ownerId: f.ownerId,
  });
  const visible = ["a-start", "z-one", "z-two", "z-three", "z-four", "z-five"].sort();
  const withheld = Array.from(
    { length: 2_100 },
    (_, index) => `hidden_legacy_${String(index).padStart(4, "0")}`,
  );
  const db = f.engine.database.db;
  seedMemoryRows(f, [...visible, ...withheld]);
  const list = vi.spyOn(f.engine.board, "listMemorySubjects");
  const findAnchor = vi.spyOn(f.engine.board, "memoryCursorSubject");
  const makeAnchor = vi.spyOn(f.engine.board, "memoryCursorId");
  const get = (cursor?: string, projectId = f.projectId) =>
    f.get(
      `${f.path(projectId)}?${new URLSearchParams({ limit: "3", ...(cursor === undefined ? {} : { cursor }) })}`,
    );
  const page = async (cursor?: string) => {
    list.mockClear();
    findAnchor.mockClear();
    makeAnchor.mockClear();
    const response = await get(cursor);
    expect(response.status).toBe(200);
    const result = (await response.json()) as { subjects: string[]; nextCursor: string | null };
    const rows = list.mock.results.flatMap((outcome) =>
      outcome.type === "return" ? outcome.value : [],
    );
    expect(
      rows.length + findAnchor.mock.calls.length + makeAnchor.mock.calls.length,
    ).toBeLessThanOrEqual(1_024);
    expect(
      list.mock.calls.every(
        ([project, chunk]) =>
          project === f.projectId && chunk?.limit !== undefined && chunk.limit <= 4,
      ),
    ).toBe(true);
    return { ...result, anchor: makeAnchor.mock.calls.at(-1)?.[1], rowCount: rows.length };
  };
  const first = await page();
  expect(first.subjects).toEqual(["a-start"]);
  expect(first.rowCount).toBe(1_022);
  const firstCursor = first.nextCursor;
  const firstAnchor = first.anchor;
  if (firstCursor === null || firstAnchor === undefined)
    throw new Error("Expected a sparse cursor.");
  expect(firstCursor).toMatch(/^m1\.[A-Za-z0-9_-]+$/u);
  expect(firstCursor).not.toContain(firstAnchor);
  const recreatedApi = createApi(f.engine, {
    tokens: [{ token: fixtureOwnerToken, personId: f.ownerId }],
  });
  const resumed = await recreatedApi.request(
    `${f.path()}?${new URLSearchParams({ limit: "3", cursor: firstCursor })}`,
    { headers: { authorization: `Bearer ${fixtureOwnerToken}` } },
  );
  expect(resumed.status).toBe(200);
  expect(await resumed.json()).toMatchObject({ subjects: [], nextCursor: expect.any(String) });
  const second = await page(firstCursor);
  expect(second.subjects).toEqual([]);
  expect(second.rowCount).toBe(1_022);
  const secondCursor = second.nextCursor;
  if (secondCursor === null) throw new Error("Expected an empty page with a sparse cursor.");
  expect(secondCursor).not.toBe(firstCursor);
  const third = await page(secondCursor);
  expect(third.nextCursor).toBe(third.subjects.at(-1));
  if (third.nextCursor === null) throw new Error("Expected the existing plain cursor.");
  const last = await page(third.nextCursor);
  expect(last.nextCursor).toBeNull();
  expect([...first.subjects, ...second.subjects, ...third.subjects, ...last.subjects]).toEqual(
    visible,
  );

  const invalid = async (response: Response) => {
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: "invalid_input" } });
  };
  const bitFlipped =
    firstCursor.slice(0, 3) + (firstCursor[3] === "A" ? "B" : "A") + firstCursor.slice(4);
  await invalid(await get("m1.invalid"));
  await invalid(await get(bitFlipped));
  await invalid(await get(firstAnchor));
  await invalid(await get(firstCursor, otherOwned.id));
  const anchorId = f.engine.board.memoryCursorId(f.projectId, firstAnchor);
  if (anchorId === undefined) throw new Error("Expected a stored anchor.");
  expect(firstCursor).not.toContain(anchorId);
  db.delete(memory).where(eq(memory.id, anchorId)).run();
  await invalid(await get(firstCursor));
});

it("uses a plain subject at a visible scan boundary and null when it is the last row", async () => {
  const f = fixture();
  const end = "visible-boundary";
  const withheld = Array.from({ length: 1_020 }, (_, index) => `hidden_legacy_${index}`);
  seedMemoryRows(f, [...withheld, end, "z-next"]);
  expect(await (await f.get(f.path())).json()).toEqual({ subjects: [end], nextCursor: end });
  expect(await (await f.get(`${f.path()}?cursor=${end}`)).json()).toEqual({
    subjects: ["z-next"],
    nextCursor: null,
  });
  const extraId = f.engine.board.memoryCursorId(f.projectId, "z-next");
  if (extraId === undefined) throw new Error("Expected a row after the scan boundary.");
  f.engine.database.db.delete(memory).where(eq(memory.id, extraId)).run();
  expect(await (await f.get(f.path())).json()).toEqual({ subjects: [end], nextCursor: null });
});

it("paginates sorted memory subjects without overlap or unbounded response pages", async () => {
  const f = fixture();
  const subjects = Array.from(
    { length: 205 },
    (_, index) => `topic-${String(index).padStart(3, "0")}`,
  );
  for (const subject of [...subjects].reverse())
    f.engine.board.writeMemory(f.projectId, subject, "Fixture.", f.meta);
  const getPage = async (query: URLSearchParams) =>
    (await (await f.get(`${f.path()}?${query}`)).json()) as {
      subjects: string[];
      nextCursor: string | null;
    };
  const first = await getPage(new URLSearchParams({ limit: "900" }));
  expect(first.subjects).toEqual(subjects.slice(0, 200));
  expect(first.nextCursor).toBe(subjects[199]);
  const second = await getPage(new URLSearchParams({ cursor: String(first.nextCursor) }));
  expect(second).toEqual({ subjects: subjects.slice(200), nextCursor: null });
});

it("matches the model memory_read projection, masking, verified aliases and decision provenance", async () => {
  const f = fixture();
  const { call, thread } = await openThread(f);
  const privacyFixture = ["AKIA", "ABCDEFGHIJKLMNOP"].join("");
  const decide = async () => {
    const request = await ok(f, call, "decision_request", {
      question: `Confirm ${privacyFixture}?`,
      options: [
        { label: "Continue", consequence: "Use the proposal." },
        { label: "Wait", consequence: "Stop." },
      ],
      recommended: 0,
    });
    const id = String(request.decisionId);
    f.engine.answerDecision(id, f.ownerId, 0);
    return id;
  };
  const compare = async (subject: string) => {
    const result = await ok(f, call, "memory_read", { subject });
    const aliases = new AliasTable();
    const modeled = aliases.aliasDeep(
      aliasDecisionMemoryResult(
        f.engine.board,
        f.engine.log,
        f.projectId,
        { data: result },
        aliases,
      ),
    );
    const response = await f.get(`${f.path()}/${subject}`);
    expect(response.status).toBe(200);
    const raw = (await response.json()) as { memory: { content: string } };
    expect({ data: raw.memory }).toEqual(modeled);
    expect(raw.memory.content).not.toContain(privacyFixture);
    return raw.memory;
  };

  const firstId = await decide();
  const ordinary = await compare("decisions");
  expect(ordinary.content).toContain("<SECRET>");
  expect(ordinary.content).not.toContain(thread.id);
  expect(ordinary.content).not.toContain(f.ownerId);
  expect(ordinary.content).not.toContain(firstId);
  expect(JSON.parse(ordinary.content)).toMatchObject({ decisionId: "d_1", threadId: "t_1" });

  // A policy-invalid historical page is preserved, so the next answer rolls over.
  f.engine.board.writeMemory(f.projectId, "decisions", `Legacy note ${privacyFixture}`, f.meta);
  const secondId = await decide();
  const next = await compare("decisions-2");
  expect(next.content).not.toContain(secondId);
  expect(JSON.parse(next.content)).toMatchObject({ decisionId: "d_1", threadId: "t_1" });
  const legacy = await compare("decisions");
  expect(legacy).toMatchObject({ decisionMemoryProvenance: { source: "unknown" } });
});
