import type { EventLogLine } from "@cow-harness/protocol";
import { act, cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { BoardClient, type BoardIssue } from "../src/api/board";
import { type BoardScope, boardScopes } from "../src/api/board-events";
import { IssueDetail } from "../src/components/IssueDetail";

const PROJECT = "fixture-project";
const FIRST = "issue-first";
const SECOND = "issue-second";
const IDLE_MS = 30 * 60 * 1000;
const START = Date.parse("2026-12-05T01:00:00.000Z");

function event(type: string, payload: EventLogLine["payload"]): EventLogLine {
  return {
    id: "fixture-event",
    ts: new Date().toISOString(),
    project: PROJECT,
    thread: null,
    actor: { kind: "system", id: "fixture" },
    trust: "relay",
    schema: 5,
    type,
    payload,
  };
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

it("invalidates global and matching team lists for ordinary edits, both teams on a move, and all lists on legacy events", () => {
  expect(
    boardScopes(
      event("issue.updated", {
        issueId: FIRST,
        teamId: "design",
        changes: { description: { from: "Initial", to: "Edited" } },
      }),
    ),
  ).toEqual(["issues:all", "issues:design", `issue:${FIRST}`, "inbox"]);
  const moved = { teamId: { from: "design", to: "studio" } };
  const moveScopes = ["issues:all", "issues:design", "issues:studio", `issue:${FIRST}`, "inbox"];
  expect(
    boardScopes(
      event("issue.updated", {
        issueId: FIRST,
        teamId: "studio",
        changes: moved,
      }),
    ),
  ).toEqual(expect.arrayContaining(moveScopes));
  expect(
    boardScopes(
      event("issue.updated", {
        issueId: FIRST,
        teamId: "studio",
        changes: moved,
      }),
    ),
  ).toHaveLength(moveScopes.length);
  expect(
    boardScopes(
      event("issue.updated", {
        issueId: FIRST,
        changes: moved,
      }),
    ),
  ).toEqual(moveScopes);
  expect(
    boardScopes(
      event("issue.updated", {
        issueId: FIRST,
        changes: { title: { from: "Initial", to: "Edited" } },
      }),
    ),
  ).toEqual(["issues", `issue:${FIRST}`, "inbox"]);
});

it("treats unresponsive and run-limit audit events as notices, not changes to session rows", () => {
  const payload = { sessionId: "fixture-worker", issueId: FIRST };
  expect(boardScopes(event("session.unresponsive", payload))).toEqual([]);
  expect(boardScopes(event("session.run_limit", payload))).toEqual([]);
  expect(boardScopes(event("session.updated", payload))).toEqual([`sessions:${FIRST}`, "inbox"]);
  expect(boardScopes(event("session.stale", { sessionId: "fixture-worker" }))).toEqual([]);
});

it("shows the 30-minute stale projection on just the issue targeted by the watchdog event", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(START);
  const reads: string[] = [];
  const fixtureIssue = (id: string): BoardIssue => ({
    id,
    key: id,
    title: id,
    description: "",
    teamId: null,
    statusId: "open",
    threadId: null,
  });
  const fetchImpl: typeof fetch = async (input) => {
    const path = new URL(String(input), "https://fixture.invalid").pathname;
    reads.push(path);
    if (path.endsWith("/teams")) return Response.json({ teams: [], nextCursor: null });
    const [, , , id, resource] = path.split("/");
    if (id === undefined) throw new Error(`Unexpected fixture path: ${path}`);
    if (resource === undefined) return Response.json({ issue: fixtureIssue(id) });
    if (resource === "sessions") {
      return Response.json({
        sessions: [
          {
            id: `session-${id}`,
            roleId: "worker",
            model: null,
            effort: null,
            state: Date.now() - START >= IDLE_MS ? "stale" : "active",
            createdAt: new Date(START).toISOString(),
          },
        ],
        nextCursor: null,
      });
    }
    if (resource === "preserved-refs") return Response.json({ refs: [] });
    return Response.json({ [resource]: [], nextCursor: null });
  };

  const api = new BoardClient({ baseUrl: "", token: "fixture", projectId: PROJECT }, fetchImpl);
  const revisions = new Map<BoardScope, number>();
  const view = () => (
    <>
      {[FIRST, SECOND].map((id) => (
        <section key={id} aria-label={id}>
          <IssueDetail api={api} id={id} revisionFor={(scope) => revisions.get(scope) ?? 0} />
        </section>
      ))}
    </>
  );
  const mounted = render(view());
  const session = (id: string) => within(screen.getByRole("region", { name: id }));
  const advance = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
  await advance(0);
  expect(session(FIRST).getByText(/worker: active/)).toBeTruthy();
  expect(session(SECOND).getByText(/worker: active/)).toBeTruthy();
  const before = reads.length;
  await advance(IDLE_MS);
  expect(reads.slice(before)).toEqual([]);
  expect(session(FIRST).getByText(/worker: active/)).toBeTruthy();

  const scopes = boardScopes(
    event("session.stale", { issueId: FIRST, sessionId: `session-${FIRST}` }),
  );
  expect(scopes).toEqual([`sessions:${FIRST}`]);
  for (const scope of scopes) revisions.set(scope, (revisions.get(scope) ?? 0) + 1);
  mounted.rerender(view());
  await advance(300);

  const refreshed = reads.slice(before);
  expect(refreshed.filter((path) => path.endsWith("/sessions"))).toEqual([
    `/api/issues/${FIRST}/sessions`,
  ]);
  // Preserved work already follows the same issue's session revision.
  expect(refreshed.every((path) => path.startsWith(`/api/issues/${FIRST}/`))).toBe(true);
  expect(session(FIRST).getByText(/worker: stale/)).toBeTruthy();
  expect(session(SECOND).getByText(/worker: active/)).toBeTruthy();
});
