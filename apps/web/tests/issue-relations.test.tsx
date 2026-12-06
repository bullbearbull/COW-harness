import type { EventLogLine } from "@cow-harness/protocol";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { BoardClient, type BoardIssue, type BoardRelation } from "../src/api/board";
import { type BoardScope, boardScopes } from "../src/api/board-events";
import { IssueDetail } from "../src/components/IssueDetail";

const PROJECT = "project-fixture";
const A = "issue-a";
const B = "issue-b";
const C = "issue-c";
const MISSING = "issue-hidden";
const date = "2026-12-05T06:00:00.000Z";

function issue(id: string, key: string, title: string): BoardIssue {
  return { id, key, title, description: "", statusId: "open", teamId: null, threadId: null };
}
const issues = [issue(A, "APP-1", "One"), issue(B, "APP-2", "Two"), issue(C, "APP-3", "Three")];
const advance = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

function fixture(initial: BoardRelation[] = []) {
  let relations = initial;
  let failure: "conflict" | "timeout" | undefined;
  const writes: {
    path: string;
    method: string;
    body?: unknown;
    signal?: AbortSignal | null | undefined;
  }[] = [];
  const reads: { id: string; cursor: string | null }[] = [];
  const keyLookup: (string | null)[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = new URL(String(input), "https://fixture.invalid");
    const cursor = url.searchParams.get("cursor");
    if (url.pathname === `/api/projects/${PROJECT}/issues`) {
      keyLookup.push(cursor);
      return Response.json({
        issues: cursor === null ? issues.slice(0, 1) : issues.slice(1),
        nextCursor: cursor === null ? "rest" : null,
      });
    }
    const match = url.pathname.match(/^[/]api[/]issues[/]([^/]+)(?:[/]([^/]+))?/);
    if (match) {
      const [, id, resource] = match;
      if (resource === "relations" && id !== undefined) {
        if (init?.method === "POST" || init?.method === "DELETE") {
          const body = init.body === undefined ? undefined : JSON.parse(String(init.body));
          writes.push({ path: url.pathname, method: init.method, body, signal: init.signal });
          if (failure === "conflict")
            return Response.json({ error: { message: "Duplicate." } }, { status: 409 });
          if (failure === "timeout") return new Promise<Response>(() => {});
          if (init.method === "POST" && body !== undefined) {
            const relation = { issueId: id, relatedId: body.relatedId, type: body.type };
            relations = [...relations, relation];
            return Response.json({ relation }, { status: 201 });
          }
          const [, , , , , relatedId, type] = url.pathname.split("/");
          relations = relations.filter(
            (row) => row.issueId !== id || row.relatedId !== relatedId || row.type !== type,
          );
          return new Response(null, { status: 204 });
        }
        reads.push({ id, cursor });
        const rows = relations.filter((row) => row.issueId === id || row.relatedId === id);
        return Response.json({
          relations: cursor === null ? rows.slice(0, 1) : rows.slice(1),
          nextCursor: cursor === null && rows.length > 1 ? "more" : null,
        });
      }
      if (resource === undefined) {
        const found = issues.find((row) => row.id === id);
        return found ? Response.json({ issue: found }) : new Response(null, { status: 404 });
      }
      if (resource === "preserved-refs") return Response.json({ refs: [] });
      return Response.json({ [resource]: [], nextCursor: null });
    }
    if (url.pathname.endsWith("/teams")) return Response.json({ teams: [], nextCursor: null });
    throw new Error(`Unexpected read: ${url.pathname}`);
  };
  const api = new BoardClient({ baseUrl: "", token: "fixture", projectId: PROJECT }, fetchImpl);
  const view = (id = A, revisions = new Map<BoardScope, number>()) => (
    <IssueDetail api={api} id={id} revisionFor={(scope) => revisions.get(scope) ?? 0} />
  );
  return {
    view,
    writes,
    reads,
    keyLookup,
    replace: (next: BoardRelation[]) => {
      relations = next;
    },
    fail: (next: typeof failure) => {
      failure = next;
    },
  };
}

const section = () => within(screen.getByRole("region", { name: "이슈 관계" }));

function add(key: string, type: BoardRelation["type"] = "blocks") {
  fireEvent.change(section().getByLabelText("상대 이슈 키"), { target: { value: key } });
  fireEvent.change(section().getByLabelText("관계 종류"), { target: { value: type } });
  fireEvent.click(section().getByRole("button", { name: "관계 추가" }));
}

it("reads all relation pages and shows both directions, names, and an unreadable ID", async () => {
  const f = fixture([
    { issueId: A, relatedId: B, type: "blocks" },
    { issueId: B, relatedId: A, type: "blocks" },
    { issueId: C, relatedId: A, type: "duplicate" },
    { issueId: A, relatedId: C, type: "duplicate" },
    { issueId: A, relatedId: MISSING, type: "related" },
    { issueId: MISSING, relatedId: A, type: "related" },
  ]);
  render(f.view());
  await advance(0);
  expect(
    section()
      .getAllByRole("listitem")
      .map(({ textContent }) => textContent),
  ).toEqual([
    "막음 APP-2: Two 관계 삭제",
    "막힘 APP-2: Two 관계 삭제",
    "중복됨 APP-3: Three 관계 삭제",
    "중복임 APP-3: Three 관계 삭제",
    "관련 issue-hidden 관계 삭제",
    "관련 issue-hidden 관계 삭제",
  ]);
  expect(f.reads).toEqual([
    { id: A, cursor: null },
    { id: A, cursor: "more" },
  ]);
});

it("adds a verified project issue by key, rejects invalid/self keys locally and guides conflicts", async () => {
  const f = fixture();
  render(f.view());
  await advance(0);
  add(" APP-1 ");
  await advance(0);
  expect(section().getByRole("alert").textContent).toContain("같은 이슈");
  expect(f.keyLookup).toHaveLength(0);
  add("APP-999");
  await advance(0);
  expect(section().getByRole("alert").textContent).toContain("찾지 못했어요");
  expect(f.writes).toHaveLength(0);
  add("app-2", "related");
  await advance(0);
  expect(f.keyLookup).toEqual([null, "rest", null, "rest"]);
  expect(f.writes.map(({ method, path, body }) => ({ method, path, body }))).toEqual([
    { method: "POST", path: `/api/issues/${A}/relations`, body: { relatedId: B, type: "related" } },
  ]);
  expect(section().getByRole("listitem").textContent).toContain("관련 APP-2: Two");
  f.fail("conflict");
  add("APP-2", "related");
  await advance(0);
  expect(section().getByRole("alert").textContent).toBe("이미 있는 관계예요.");
  expect(section().getByLabelText<HTMLInputElement>("상대 이슈 키").value).toBe("APP-2");
});

it("deletes an incoming relationship using its stored outgoing issue, target and type", async () => {
  const f = fixture([{ issueId: B, relatedId: A, type: "blocks" }]);
  render(f.view());
  await advance(0);
  fireEvent.click(section().getByRole("button", { name: "관계 삭제" }));
  await advance(0);
  expect(f.writes.map(({ method, path }) => ({ method, path }))).toEqual([
    { method: "DELETE", path: `/api/issues/${B}/relations/${A}/blocks` },
  ]);
  expect(section().getByText("등록된 관계가 없어요.")).toBeTruthy();
});

it("refreshes each endpoint for added/removed events but not for unrelated changes", async () => {
  const f = fixture();
  const revisions = new Map<BoardScope, number>();
  const view = () => (
    <>
      {f.view(A, revisions)}
      {f.view(B, revisions)}
    </>
  );
  const mounted = render(view());
  await advance(0);
  async function invalidate(type: string, expected: BoardScope[]) {
    const event: EventLogLine = {
      id: "evt-1",
      ts: date,
      type,
      project: PROJECT,
      thread: null,
      actor: { kind: "system", id: "fixture" },
      trust: "relay",
      schema: 5,
      payload: { issueId: A, relatedId: B },
    };
    const scopes = boardScopes(event);
    expect(scopes).toEqual(expected);
    for (const scope of scopes) revisions.set(scope, (revisions.get(scope) ?? 0) + 1);
    mounted.rerender(view());
    await advance(300);
  }
  expect(f.reads).toHaveLength(2);
  await invalidate("issue.labels_set", ["issues", `issue:${A}`]);
  expect(f.reads).toHaveLength(2);
  f.replace([{ issueId: A, relatedId: B, type: "blocks" }]);
  await invalidate("issue.relation_added", [`relations:${A}`, `relations:${B}`]);
  expect(screen.getByText("막음", { selector: "strong" })).toBeTruthy();
  expect(screen.getByText("막힘", { selector: "strong" })).toBeTruthy();
  f.replace([]);
  await invalidate("issue.relation_removed", [`relations:${A}`, `relations:${B}`]);
  expect(screen.getAllByText("등록된 관계가 없어요.")).toHaveLength(2);
  expect(f.reads.map(({ id }) => id).sort()).toEqual([A, A, A, B, B, B]);
});

it("rereads after an unconfirmed write, preserves the input, and never automatically resends", async () => {
  const f = fixture();
  f.fail("timeout");
  render(f.view());
  await advance(0);
  add("APP-2");
  await advance(0);
  expect(f.writes).toHaveLength(1);
  f.replace([{ issueId: A, relatedId: B, type: "blocks" }]);
  await advance(30_000);
  expect(f.writes[0]?.signal?.aborted).toBe(true);
  expect(f.reads).toHaveLength(2);
  expect(section().getByRole("alert").textContent).toContain("저장을 확인하지 못했어요");
  expect(section().getByLabelText<HTMLInputElement>("상대 이슈 키").value).toBe("APP-2");
  expect(section().getByRole("listitem").textContent).toContain("APP-2: Two");
  await advance(30_000);
  expect(f.writes).toHaveLength(1);
});
