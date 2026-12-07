import { type DiffLineComment, EventLogLine } from "@cow-harness/protocol";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App";
import type {
  BoardActivity,
  BoardComment,
  BoardIssue,
  BoardLink,
  BoardSession,
  BoardTeam,
} from "../src/api/board";
import { ApiClient } from "../src/api/client";
import type { MergeReview } from "../src/api/merge-review";
import type { SetupStatus } from "../src/api/setup";
import type { DecisionView, ThreadDetail } from "../src/api/types";
import { WorkspaceDecisionCard } from "../src/components/MergeDecisionCard";
import { ReviewDiff, useReviewLineComments } from "../src/components/ReviewDiff";
import { CARD, COMPLETE_SETUP, eventId, PROJECT, streamEntry, THREAD, TS } from "./fixtures";

const issue: BoardIssue = {
  id: "fixture-first-issue",
  teamId: "team-design",
  key: "APP-2",
  title: "Write the first draft",
  description: "Write one concise draft.\nIt should cover the main points.",
  statusId: "design-queued",
  threadId: THREAD,
};
const second: BoardIssue = {
  ...issue,
  id: "fixture-next-issue",
  key: "APP-1",
  title: "Review the outline",
  statusId: "design-review",
  threadId: null,
};
const teams: BoardTeam[] = [
  {
    id: "team-design",
    key: "DSN",
    name: "Design team",
    statuses: [
      { id: "design-review", teamId: "team-design", name: "Review", type: "started", position: 2 },
      { id: "design-queued", teamId: "team-design", name: "Queued", type: "backlog", position: 1 },
    ],
  },
  { id: "team-studio", key: "STD", name: "Studio team", statuses: [] },
];
const DECISION: DecisionView = {
  id: CARD,
  issueId: issue.id,
  status: "open",
  request: {
    question: "Which outline should we use?",
    options: [
      { label: "Brief outline", consequence: "Keep the essentials." },
      { label: "Full outline", consequence: "Keep all proposed sections." },
    ],
    recommended: 0,
  },
  requestMessageId: eventId(9),
  chosen: null,
  answeredAt: null,
  executedAt: null,
  execution: null,
};
const ACTOR = "act_01JF3Q2A4B5C6D7E8F9G0H1J2K";
const token = "board-fixture";
const firstComment: BoardComment = {
  id: "comment-first",
  parentId: null,
  authorId: ACTOR,
  body: "Start with the draft.",
  createdAt: TS,
  editedAt: null,
};
const link: BoardLink = {
  id: "pr-link",
  kind: "pull_request",
  url: "https://example.test/changes/1",
  relation: "contributes",
  externalState: { state: "open", head: "draft-tip" },
};
const session: BoardSession = {
  id: "draft-session",
  roleId: "worker",
  model: "test model",
  effort: "low",
  state: "active",
  createdAt: TS,
};
const activity: BoardActivity = {
  id: "activity-first",
  sessionId: session.id,
  authorId: ACTOR,
  type: "thought",
  body: "Drafting first.",
};
const firstPrompt: BoardActivity = {
  ...activity,
  id: "activity-prompt",
  type: "prompt",
  body: "Use the configured credential <SECRET> for the draft.",
};

const approvedHead = "a".repeat(40);
const baseHead = "b".repeat(40);
const movedHead = "c".repeat(40);
const secret = ["sk", "proj", "fake-test-only-key-123456789012"].join("-");
const unlabelled = ["ghp", "TEST1234".repeat(5)].join("_");

function deferred() {
  let resolve = () => {};
  const promise = new Promise<void>((release) => {
    resolve = release;
  });
  return { promise, resolve: () => resolve() };
}

function withPage<T, C = null>(name: string, rows: T[], nextCursor: C | null = null) {
  return Response.json({ [name]: rows, nextCursor });
}

function fakeBoardServer(initialSetup: SetupStatus = COMPLETE_SETUP) {
  let setup = initialSetup;
  let stream: ReadableStreamDefaultController<Uint8Array> | undefined;
  let currentIssue = { ...issue };
  let teamStatuses = teams[0]?.statuses ?? [];
  const statusEdits: { method: string; path: string; body: unknown }[] = [];
  let currentLink = { ...link };
  let refreshUnavailable = false;
  let refreshEnabled = false;
  let issueCursor: number | string = 2;
  let commentCursorVersion = 1;
  const commentCursor = (id: string) => `page +/=${commentCursorVersion}:${id}`;
  const comments = [
    firstComment,
    { ...firstComment, id: "comment-mention", body: "The mention is on the second page." },
    { ...firstComment, id: "comment-final", body: "A third comment." },
  ];
  let decision = { ...DECISION };
  let siblingDecisions: DecisionView[] = [];
  let failOutcomeReply = false;
  let review: MergeReview = {
    decisionId: CARD,
    pinnedHeadSha: approvedHead,
    currentHeadSha: approvedHead,
    baseSha: baseHead,
    headChanged: false,
    mergeable: true,
    checks: [{ name: "Test suite", state: "passed" }],
    files: [
      {
        path: "notes.txt",
        status: "modified",
        additions: 2,
        deletions: 1,
        patch: `@@ -1,1 +1,2 @@\n+Review the change.\n+API_KEY="${secret}"\n+Bearer ${token}\n+value("${unlabelled}")`,
        patchTruncated: true,
      },
    ],
    truncated: true,
  };
  const lineComments: DiffLineComment[] = [];
  let hostMergeObserved = false;
  let linePageSize = Infinity;
  let reviewUnavailable = false;
  let commentsHead: string | undefined;
  let commentsBase: string | undefined;
  let holdComments: Promise<void> | undefined;
  let commentsFailure = false;
  let commentsUnavailable = false;
  const nextReviews: Partial<MergeReview>[] = [];
  const submittedLineComments: unknown[] = [];
  let appendComment = false;
  let loseComment = false;
  let loseAnswer: "before-record" | "after-record" | undefined;
  let holdAnswer: Promise<void> | undefined;
  let holdReview: Promise<void> | undefined;
  let failFreshDecision = false;
  const submissions = new Map<string, BoardComment>();
  let serial = 10;
  let issueFailure = false;
  let usageVersion = 0;
  let holdUsagePage: Promise<void> | undefined;
  let workerNoticeBlocked = false;
  let inboxDecision = true;
  let inboxSession = true;
  let inboxMentions = true;
  let inboxPaging: { failures: number; pageOnes: number } | undefined;
  const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
    expect(new Headers(init?.headers).get("Authorization")).toBe(`Bearer ${token}`);
    const url = new URL(String(input), "http://localhost");
    const { pathname: path, searchParams: query } = url;
    const more = query.has("cursor");
    if (path === "/api/setup/status") return Response.json(setup);
    if (path === `/api/projects/${PROJECT}/events`) {
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            stream = controller;
          },
        }),
      );
    }
    if (path === `/api/projects/${PROJECT}/threads`) return Response.json({ threads: [] });
    for (const [endpoint, key] of [
      ["models", "models"],
      ["model-assignments", "assignments"],
      ["model-groups", "groups"],
      ["provider-accounts", "accounts"],
    ] as const) {
      if (path === `/api/projects/${PROJECT}/${endpoint}`) return Response.json({ [key]: [] });
    }
    if (path === `/api/projects/${PROJECT}/teams`) {
      return more
        ? withPage("teams", [teams[1]])
        : withPage("teams", [{ ...teams[0], statuses: teamStatuses }], "team-design");
    }
    if (path.startsWith("/api/teams/team-design/statuses/") && init?.method === "PATCH") {
      const body = JSON.parse(String(init.body)) as { name: string };
      const id = path.split("/").at(-1);
      statusEdits.push({ method: init.method, path, body });
      if (teamStatuses.some((row) => row.id !== id && row.name === body.name)) {
        return Response.json(
          {
            error: { code: "conflict", message: "The status name is already in use in this team." },
          },
          { status: 409 },
        );
      }
      teamStatuses = teamStatuses.map((row) => (row.id === id ? { ...row, name: body.name } : row));
      return Response.json({ status: teamStatuses.find((row) => row.id === id) });
    }
    if (path === "/api/teams/team-design/statuses" && init?.method === "PUT") {
      const body = JSON.parse(String(init.body)) as { statusIds: string[] };
      statusEdits.push({ method: init.method, path, body });
      teamStatuses = teamStatuses.map((row) => ({
        ...row,
        position: body.statusIds.indexOf(row.id),
      }));
      return Response.json({ statuses: teamStatuses });
    }
    if (path === "/api/teams/team-design/labels") {
      return withPage("labels", [
        { id: "label-research", teamId: "team-design", name: "Research", color: "blue" },
      ]);
    }
    if (path === "/api/teams/team-studio/labels") return withPage("labels", []);
    if (path === `/api/projects/${PROJECT}/issues`) {
      if (issueFailure) {
        return Response.json(
          {
            error: {
              code: "upstream",
              message: "Issues are temporarily unavailable.",
              retryable: true,
            },
          },
          { status: 503 },
        );
      }
      if (query.get("teamId") === "team-studio") return withPage("issues", []);
      if (query.get("labelIds") === "label-research") return withPage("issues", [second]);
      if (more && query.get("cursor") !== String(issueCursor)) {
        return Response.json(
          { error: { message: "Expected the server cursor." } },
          { status: 400 },
        );
      }
      return more ? withPage("issues", [second]) : withPage("issues", [currentIssue], issueCursor);
    }
    if (path === `/api/issues/${issue.id}`) return Response.json({ issue: currentIssue });
    if (path === `/api/issues/${second.id}`)
      return Response.json({
        issue: siblingDecisions.length === 0 ? second : { ...second, threadId: THREAD },
      });
    if (path === `/api/issues/${issue.id}/comments`) {
      if (init?.method === "POST") {
        const { body } = JSON.parse(String(init.body)) as { body: string };
        const key = new Headers(init.headers).get("Idempotency-Key");
        if (!key) return new Response(null, { status: 400 });
        let saved = submissions.get(key);
        if (!saved) {
          saved = { ...firstComment, id: `comment-saved-${comments.length}`, body };
          submissions.set(key, saved);
          if (appendComment) comments.push(saved);
          else comments.unshift(saved);
        }
        if (loseComment) {
          loseComment = false;
          throw new TypeError("Response lost.");
        }
        return Response.json({ comment: saved }, { status: 201 });
      }
      const cursor = query.get("cursor");
      const page =
        cursor === null
          ? 0
          : comments.findIndex((comment) => commentCursor(comment.id) === cursor) + 1;
      if (page === 0 && cursor !== null)
        return Response.json(
          { error: { message: "Expected the current cursor." } },
          { status: 400 },
        );
      const entry = comments[page];
      return withPage(
        "comments",
        entry ? [entry] : [],
        comments[page + 1] && entry ? commentCursor(entry.id) : null,
      );
    }
    if (path === `/api/issues/${second.id}/comments`) return withPage("comments", []);
    if (path === `/api/projects/${PROJECT}/issues/${issue.id}/links/refresh`) {
      expect(init?.method).toBe("POST");
      if (!refreshEnabled || refreshUnavailable) return new Response(null, { status: 502 });
      currentLink = {
        ...currentLink,
        checkedAt: TS,
        externalState: { state: "merged", headSha: "checked-head" },
      };
      return Response.json({ checkedAt: TS });
    }
    if (path.endsWith("/links")) {
      return withPage(
        "links",
        path.includes(issue.id)
          ? [
              currentLink,
              {
                ...link,
                id: "unrecorded-link",
                url: "https://example.test/changes/2",
                externalState: null,
              },
              { ...link, id: "unsafe-link", kind: "url", url: "javascript:void(0)" },
            ]
          : [],
      );
    }
    if (path.endsWith("/sessions"))
      return withPage(
        "sessions",
        path.includes(issue.id)
          ? [{ ...session, ...(workerNoticeBlocked ? { noticeBlocked: "agent_chain_limit" } : {}) }]
          : [],
      );
    if (path === `/api/sessions/${session.id}/usage`) {
      const current = usageVersion === 0 ? "next-usage" : `next-usage-${usageVersion}`;
      const cursor = url.searchParams.get("cursor");
      if (cursor !== null && cursor !== current) return new Response(null, { status: 409 });
      if (cursor === current) {
        await holdUsagePage;
        return Response.json({
          rows: [
            {
              id: "usage-later",
              ts: TS,
              model: "Review+",
              role: "worker",
              inputTokens: null,
              outputTokens: null,
              costUsd: null,
              failed: true,
              error: { code: "auth", message: "The provider rejected authentication." },
            },
          ],
          nextCursor: null,
        });
      }
      return Response.json({
        rows: [
          {
            id: "usage-start",
            ts: TS,
            model: "Explore+",
            role: "worker",
            inputTokens: 9 + 5 * usageVersion,
            outputTokens: 4,
            costUsd: 0.2,
            failed: false,
            error: null,
          },
        ],
        nextCursor: current,
      });
    }
    if (path === `/api/sessions/${session.id}/activities`)
      return withPage("activities", [firstPrompt, activity]);
    if (path === `/api/threads/${THREAD}`) {
      if (init?.cache === "no-store" && failFreshDecision)
        return new Response(null, { status: 503 });
      const decisions = [decision, ...siblingDecisions];
      return Response.json({
        thread: {
          id: THREAD,
          title: "Draft thread",
          goal: "Review the draft",
          status: "working",
          checklist: null,
          createdAt: TS,
          updatedAt: TS,
        },
        decisions,
        messages:
          siblingDecisions.length === 0
            ? []
            : decisions.map((card) => ({
                id: card.requestMessageId,
                ts: TS,
                projectId: PROJECT,
                threadId: THREAD,
                from: { kind: "orchestrator", id: ACTOR },
                to: { kind: "human", id: ACTOR },
                kind: "decision.request",
                trust: "relay",
                body: card.request,
              })),
      } satisfies ThreadDetail);
    }
    if (path === `/api/decisions/${CARD}/merge-review/comments`) {
      if (init?.method === "POST") {
        const input = JSON.parse(String(init.body)) as Omit<
          DiffLineComment,
          "id" | "authorId" | "ts" | "decisionId"
        >;
        submittedLineComments.push(input);
        const comment = {
          ...input,
          id: eventId(lineComments.length + 2),
          authorId: ACTOR,
          decisionId: CARD,
          ts: TS,
        };
        lineComments.push(comment);
        return Response.json({ comment }, { status: 201 });
      }
      const held = holdComments;
      holdComments = undefined;
      if (held !== undefined) await held;
      if (commentsFailure)
        return Response.json({ message: "internal /private/path fixture" }, { status: 502 });
      const before = query.get("before");
      const unavailable = reviewUnavailable || commentsUnavailable;
      const end =
        before === null ? lineComments.length : lineComments.findIndex(({ id }) => id === before);
      const start = Math.max(0, end - linePageSize);
      const page = lineComments.slice(start, end);
      return Response.json({
        liveReview: before !== null ? "skipped" : unavailable ? "unavailable" : "available",
        baseSha: before !== null || unavailable ? null : (commentsBase ?? review.baseSha),
        headSha: before !== null || unavailable ? null : (commentsHead ?? review.currentHeadSha),
        nextCursor: start > 0 ? page[0]?.id : null,
        comments: page.map((comment) => ({
          ...comment,
          previousRevision:
            before !== null || unavailable
              ? null
              : comment.baseSha !== (commentsBase ?? review.baseSha) ||
                comment.headSha !== (commentsHead ?? review.currentHeadSha),
        })),
      });
    }
    if (path === `/api/decisions/${CARD}/merge-review`) {
      const held = holdReview;
      holdReview = undefined;
      if (held !== undefined) await held;
      if (reviewUnavailable) return new Response(null, { status: 502 });
      return Response.json({ ...review, ...nextReviews.shift() });
    }
    if (path === `/api/decisions/${CARD}/host-outcome` && init?.method === "POST") {
      const { hostOutcome } = JSON.parse(String(init.body));
      if (
        decision.canRecordMergeHostOutcome !== true ||
        !["merged", "not_merged"].includes(hostOutcome)
      )
        return new Response(null, { status: 409 });
      decision = {
        ...decision,
        canRecordMergeHostOutcome: false,
        canRecheckMergeHostOutcome: hostOutcome === "not_merged",
        status: "withdrawn",
        execution: { ok: false, detail: { reason: "merge_host_outcome_recorded", hostOutcome } },
      };
      review = { ...review, reconciliationRequired: false, mergeable: false };
      if (failOutcomeReply) throw new TypeError("Response lost.");
      return Response.json({ hostOutcome });
    }
    if (path === `/api/decisions/${CARD}/host-outcome/recheck` && init?.method === "POST") {
      if (!decision.canRecheckMergeHostOutcome) return new Response(null, { status: 403 });
      if (!hostMergeObserved) return Response.json({ hostOutcome: "not_merged", corrected: false });
      decision = {
        ...decision,
        status: "answered",
        executedAt: TS,
        canRecheckMergeHostOutcome: false,
        execution: {
          ok: true,
          detail: { reason: "merge_host_outcome_corrected", hostOutcome: "merged" },
        },
      };
      return Response.json({ hostOutcome: "merged", corrected: true });
    }
    if (path === `/api/decisions/${CARD}/answer` && init?.method === "POST") {
      if (holdAnswer !== undefined) await holdAnswer;
      if (loseAnswer === "before-record") {
        loseAnswer = undefined;
        throw new TypeError("Response lost.");
      }
      const { chosen } = JSON.parse(String(init.body)) as { chosen: number };
      if (decision.status !== "open") return new Response(null, { status: 409 });
      decision = { ...decision, status: "answered", chosen, answeredAt: TS };
      if (loseAnswer === "after-record") {
        loseAnswer = undefined;
        throw new TypeError("Response lost.");
      }
      return Response.json({ messageId: eventId(9) }, { status: 201 });
    }
    if (path === `/api/projects/${PROJECT}/inbox`) {
      const linkTo = ({ id, key, title }: BoardIssue) => ({ id, key, title });
      const mentions = inboxMentions
        ? [
            {
              id: "mention-first",
              kind: "mention",
              issue: linkTo(issue),
              threadId: THREAD,
              commentId: "comment-mention",
              createdAt: TS,
            },
            {
              id: "mention-body",
              kind: "mention",
              issue: linkTo(second),
              threadId: null,
              commentId: null,
              createdAt: TS,
            },
          ]
        : [];
      const waitingDecision = inboxDecision
        ? [
            {
              id: CARD,
              kind: "decision",
              issue: null,
              threadId: THREAD,
              threadTitle: "Draft thread",
              createdAt: TS,
            },
          ]
        : [];
      const waitingSession = inboxSession
        ? [
            {
              id: "session-waiting",
              kind: "blocked_session",
              issue: linkTo(issue),
              threadId: THREAD,
              reason: "Which theme should I use?",
              createdAt: TS,
            },
          ]
        : [];
      const items = [...mentions, ...waitingDecision, ...waitingSession];
      if (inboxPaging === undefined) return withPage("items", items);
      if (!more) return withPage("items", items.slice(0, 2), `inbox-${++inboxPaging.pageOnes}`);
      if (inboxPaging.failures > 0) {
        inboxPaging.failures--;
        return Response.json(
          { error: { code: "invalid_input", message: "Inbox cursor rejected." } },
          { status: 400 },
        );
      }
      expect(query.get("cursor")).toBe(`inbox-${inboxPaging.pageOnes}`);
      return withPage("items", items.slice(2));
    }
    return new Response(null, { status: 404 });
  });
  return {
    fetchImpl,
    enableRefresh(fail = false, legacyCheck = false) {
      refreshEnabled = true;
      refreshUnavailable = fail;
      currentLink = {
        ...currentLink,
        refreshable: true,
        ...(legacyCheck ? { externalState: { ...currentLink.externalState, checkedAt: TS } } : {}),
      };
    },
    blockWorkerNotice() {
      workerNoticeBlocked = true;
    },
    blockPullCompletion() {
      currentLink = {
        ...currentLink,
        relation: "closes",
        externalState: { state: "merged" },
        completionBlocked: "issue_status_changed",
      };
    },
    statusEdits,
    updateStatusName(id: string, name: string) {
      teamStatuses = teamStatuses.map((row) => (row.id === id ? { ...row, name } : row));
    },
    requests: () => fetchImpl.mock.calls.map(([path]) => String(path)),
    completeSetup() {
      setup = COMPLETE_SETUP;
    },
    commentCursor,
    appendComment() {
      appendComment = true;
    },
    loseComment() {
      loseComment = true;
    },
    loseAnswer(recorded = false) {
      loseAnswer = recorded ? "after-record" : "before-record";
    },
    holdAnswer(answer: Promise<void>) {
      holdAnswer = answer;
    },
    holdNextReview(reviewResult: Promise<void>) {
      holdReview = reviewResult;
    },
    holdNextComments(commentsResult: Promise<void>) {
      holdComments = commentsResult;
    },
    failComments(fail = true) {
      commentsFailure = fail;
    },
    markCommentsUnavailable() {
      commentsUnavailable = true;
    },
    failRecoveryRead() {
      failFreshDecision = true;
    },
    submittedLineComments() {
      return submittedLineComments;
    },
    pageLineComments(size: number) {
      linePageSize = size;
    },
    markReviewUnavailable() {
      reviewUnavailable = true;
    },
    confirmLateHostMerge() {
      hostMergeObserved = true;
    },
    externalLineComment(body: string, path = "notes.txt") {
      lineComments.push({
        id: eventId(lineComments.length + 2),
        authorId: ACTOR,
        decisionId: CARD,
        ts: TS,
        baseSha: review.baseSha,
        headSha: review.currentHeadSha,
        path,
        side: "new",
        line: 21,
        body,
      });
    },
    setCommentsBase(base: string) {
      commentsBase = base;
    },
    setCommentsHead(head: string) {
      commentsHead = head;
    },
    queueReviewResponses(...responses: Partial<MergeReview>[]) {
      nextReviews.push(...responses);
    },
    updateReview(patch: Partial<MergeReview>) {
      review = { ...review, ...patch };
    },
    configureSharedThreadDecisions(legacy = false) {
      const other = (
        id: string,
        issueId: string | null,
        event: number,
        question: string,
      ): DecisionView => ({
        ...DECISION,
        id,
        issueId,
        requestMessageId: eventId(event),
        request: { ...DECISION.request, question },
      });
      siblingDecisions = [
        other("sibling-decision", second.id, 7, "Decision for issue B?"),
        other("thread-decision", null, 8, "Decision for the whole thread?"),
      ];
      if (legacy) {
        const withoutAssociation = (value: DecisionView): DecisionView => {
          const copy = { ...value };
          delete copy.issueId;
          return copy;
        };
        decision = withoutAssociation(decision);
        siblingDecisions = siblingDecisions.map(withoutAssociation);
      }
    },
    configureMergeDecision(uncertain = false, loseOutcomeReply = false) {
      failOutcomeReply = loseOutcomeReply;
      decision = {
        ...DECISION,
        ...(uncertain
          ? {
              status: "answered" as const,
              chosen: 0,
              answeredAt: TS,
              canRecordMergeHostOutcome: true,
            }
          : {}),
        request: {
          ...DECISION.request,
          question: "Merge the reviewed change?",
          options: [
            { label: "Merge", consequence: "Approve this pinned revision.", executes: true },
            { label: "Wait", consequence: "Do not merge now." },
          ],
          action: {
            type: "pr.merge",
            repo: "owner/example",
            pr: 1,
            headSha: approvedHead,
            method: "squash",
          },
        },
      };
    },
    setIssueCursor(cursor: number | string) {
      issueCursor = cursor;
    },
    moveMentionToFirstPage() {
      const mentionIndex = comments.findIndex(({ id }) => id === "comment-mention");
      const [mention] = comments.splice(mentionIndex, 1);
      if (mention === undefined) throw new Error("Missing mention.");
      comments.unshift({ ...mention, body: "The mention moved to page one." });
      commentCursorVersion++;
    },
    editIssue(changed: Partial<BoardIssue>) {
      currentIssue = { ...currentIssue, ...changed };
    },
    editComment(text: string) {
      const top = comments[0];
      if (top !== undefined) comments[0] = { ...top, body: text, editedAt: TS };
    },
    editLink(state: string, head: string, legacyNonDraft?: true) {
      currentLink = {
        ...link,
        ...(legacyNonDraft ? { legacyNonDraft } : {}),
        externalState: { state, head },
      };
    },
    refreshUsage(hold?: Promise<void>) {
      usageVersion++;
      holdUsagePage = hold;
    },
    failIssues(fail: boolean) {
      issueFailure = fail;
    },
    pageInboxWithCursorFailures(failures: number) {
      inboxPaging = { failures, pageOnes: 0 };
    },
    setInbox(mentions: boolean, decision: boolean, session: boolean) {
      inboxMentions = mentions;
      inboxDecision = decision;
      inboxSession = session;
    },
    emitDecision(kind: "decision.answer" | "decision.request") {
      const id = `evt_01JF3Q2A4B5C6D7E8F9G0H1J${serial++}`;
      const human = { kind: "human", id: ACTOR } as const;
      const orchestrator = { kind: "orchestrator", id: ACTOR } as const;
      const answer = kind === "decision.answer";
      const from = answer ? human : orchestrator;
      const to = answer ? orchestrator : human;
      const trust = answer ? "principal" : "relay";
      const payload = {
        id,
        ts: TS,
        projectId: PROJECT,
        threadId: THREAD,
        from,
        to,
        trust,
        kind,
        body: answer ? { decisionId: CARD, chosen: 0 } : decision.request,
      };
      stream?.enqueue(
        new TextEncoder().encode(
          streamEntry(
            EventLogLine.parse({
              id,
              ts: TS,
              project: PROJECT,
              thread: THREAD,
              type: `message.${kind}`,
              schema: 2,
              actor: from,
              trust,
              payload,
            }),
          ),
        ),
      );
    },
    emit(
      type: string,
      payload: Record<string, unknown> = { issueId: issue.id },
      thread: string | null = null,
    ) {
      const line: EventLogLine = {
        id: `evt_01JF3Q2A4B5C6D7E8F9G0H1J${serial++}`,
        ts: TS,
        project: PROJECT,
        thread,
        type,
        schema: 2,
        actor: { kind: "human", id: ACTOR },
        trust: "principal",
        payload,
      };
      stream?.enqueue(new TextEncoder().encode(streamEntry(line)));
    },
  };
}

beforeEach(() => {
  sessionStorage.clear();
  sessionStorage.setItem(
    "cow.connection",
    JSON.stringify({ baseUrl: "", token, projectId: PROJECT }),
  );
});

afterEach(() => cleanup());

async function openBoard(server: ReturnType<typeof fakeBoardServer>) {
  const user = userEvent.setup();
  render(<App fetchImpl={server.fetchImpl} />);
  await user.click(await screen.findByRole("button", { name: "Board" }));
  return user;
}

describe("web project board", () => {
  it("unlocks Board and Models together once first-run setup is complete", async () => {
    const server = fakeBoardServer({
      ...COMPLETE_SETUP,
      steps: { ...COMPLETE_SETUP.steps, providers: false },
      nextStep: "providers",
      providers: [{ envName: "FIXTURE_KEY", present: false }],
    });
    const user = userEvent.setup();
    render(<App fetchImpl={server.fetchImpl} />);
    expect(await screen.findByRole("heading", { name: "First-run setup" })).toBeTruthy();
    // The first-run shell renders while the setup GET is still pending.
    const providers = await screen.findByRole("region", { name: "Model providers" });
    expect(within(providers).getByText("FIXTURE_KEY", { selector: "code" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Board" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Models" })).toBeNull();
    expect(server.requests()).toEqual([`/api/setup/status?projectId=${PROJECT}`]);

    server.completeSetup();
    await user.click(screen.getByRole("button", { name: "Check again" }));
    await user.click(await screen.findByRole("button", { name: "Board" }));
    expect(await screen.findByRole("button", { name: /Write the first draft/ })).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Models" }));
    expect(await screen.findByRole("heading", { name: "Assignments" })).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Project chat" }));
    expect(await screen.findByRole("heading", { name: "Project chat" })).toBeTruthy();
  });

  it("shows only this issue's cards in issue detail and all cards in the shared thread", async () => {
    const server = fakeBoardServer();
    server.configureSharedThreadDecisions();
    const user = await openBoard(server);
    await user.click(await screen.findByRole("button", { name: /Write the first draft/ }));
    const scope = await screen.findByRole("region", { name: "Decisions for this issue" });
    expect(
      await within(scope).findByRole("heading", { name: DECISION.request.question }),
    ).toBeTruthy();
    expect(within(scope).queryByRole("heading", { name: "Decision for issue B?" })).toBeNull();
    expect(
      within(scope).queryByRole("heading", { name: "Decision for the whole thread?" }),
    ).toBeNull();

    expect(within(scope).queryByText(/Showing all thread decisions/)).toBeNull();

    await user.click(screen.getByRole("button", { name: "Inbox" }));
    const waiting = (await screen.findByText("Pending decision")).closest("li");
    if (waiting === null) throw new Error("Missing fixture inbox card.");
    await user.click(within(waiting).getByRole("button", { name: "Open thread" }));
    const thread = await screen.findByRole("region", { name: "Draft thread" });
    for (const question of [
      DECISION.request.question,
      "Decision for issue B?",
      "Decision for the whole thread?",
    ]) {
      expect(within(thread).getByRole("heading", { name: question })).toBeTruthy();
    }
  });

  it("shows all thread decisions with a notice when an older server omits issue associations", async () => {
    const server = fakeBoardServer();
    server.configureSharedThreadDecisions(true);
    const user = await openBoard(server);
    await user.click(await screen.findByRole("button", { name: /Write the first draft/ }));
    const scope = await screen.findByRole("region", { name: "Decisions for this issue" });
    expect((await within(scope).findByRole("note")).textContent).toBe(
      "This server does not provide issue associations. Showing all thread decisions.",
    );
    for (const question of [
      DECISION.request.question,
      "Decision for issue B?",
      "Decision for the whole thread?",
    ]) {
      expect(within(scope).getByRole("heading", { name: question })).toBeTruthy();
    }
    expect(within(scope).queryByText("No decisions for this issue.")).toBeNull();
  });

  it("lists statuses in Kanban order, loads cursor pages, and can use a list view", async () => {
    const server = fakeBoardServer();
    const user = await openBoard(server);
    const team = await screen.findByRole("region", { name: "Design team" });
    const headings = within(team).getAllByRole("heading", { level: 4 });
    expect(headings.map((heading) => heading.textContent)).toEqual(["Queued", "Review"]);
    expect(await within(team).findByRole("button", { name: /Write the first draft/ })).toBeTruthy();
    expect(screen.getByRole("option", { name: "Studio team" })).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Load more issues" }));
    const review = within(team).getByRole("region", { name: "Review" });
    expect(await within(review).findByRole("button", { name: /Review the outline/ })).toBeTruthy();
    expect(server.requests()).toContain(`/api/projects/${PROJECT}/issues?cursor=2`);
    await user.click(screen.getByRole("button", { name: "List" }));
    expect(screen.queryByRole("region", { name: "Review" })).toBeNull();
    expect(screen.getByRole("button", { name: /Review the outline/ })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Load more issues" })).toBeNull();
  });

  it("edits the selected team's statuses, reorders columns and refreshes from SSE", async () => {
    const server = fakeBoardServer();
    const user = await openBoard(server);
    await screen.findByRole("option", { name: "Design team" });
    await user.selectOptions(screen.getByLabelText("Team"), "team-design");
    const team = screen.getByRole("region", { name: "Design team" });
    const headings = () =>
      within(team)
        .getAllByRole("heading", { level: 4 })
        .map(({ textContent }) => textContent);
    expect(headings()).toEqual(["Queued", "Review"]);
    await user.click(screen.getByText("Edit team statuses"));
    const name = screen.getByRole("textbox", { name: "Queued status name" });
    await user.clear(name);
    await user.type(name, "Planned");
    await user.click(screen.getByRole("button", { name: "Save Queued name" }));
    await waitFor(() => expect(headings()).toEqual(["Planned", "Review"]));
    await user.click(screen.getByRole("button", { name: "Move Planned down" }));
    await waitFor(() => expect(headings()).toEqual(["Review", "Planned"]));
    expect(server.statusEdits).toEqual([
      {
        method: "PATCH",
        path: "/api/teams/team-design/statuses/design-queued",
        body: { name: "Planned" },
      },
      {
        method: "PUT",
        path: "/api/teams/team-design/statuses",
        body: { statusIds: ["design-review", "design-queued"] },
      },
    ]);
    const column = within(team).getByRole("region", { name: "Planned" });
    expect(
      await within(column).findByRole("button", { name: /Write the first draft/ }),
    ).toBeTruthy();

    await act(async () => {
      server.updateStatusName("design-review", "Reviewing");
      server.emit("issue.team_statuses_updated", { teamId: "team-design" });
    });
    await waitFor(() => expect(headings()).toEqual(["Reviewing", "Planned"]));
    expect(await screen.findByRole("textbox", { name: "Reviewing status name" })).toBeTruthy();
  });

  it("clears the previous team status error on edit and shows a new save error", async () => {
    const server = fakeBoardServer();
    const user = await openBoard(server);
    await screen.findByRole("option", { name: "Design team" });
    await user.selectOptions(screen.getByLabelText("Team"), "team-design");
    await user.click(screen.getByText("Edit team statuses"));
    const editor = screen.getByRole("textbox", { name: "Queued status name" });
    const save = screen.getByRole("button", { name: "Save Queued name" });
    const message = "The status name is already in use in this team.";
    await user.clear(editor);
    await user.type(editor, "Review");
    await user.click(save);
    expect(await screen.findByText(message)).toBeTruthy();
    await user.clear(editor);
    expect(screen.queryByText(message)).toBeNull();
    await user.type(editor, "Review ");
    await user.click(save);
    expect(await screen.findByText(message)).toBeTruthy();
    expect(server.statusEdits).toHaveLength(2);
  });

  it("uses the selected team and label on the server and clears the label when teams change", async () => {
    const server = fakeBoardServer();
    const user = await openBoard(server);
    await screen.findByRole("option", { name: "Design team" });
    await user.selectOptions(screen.getByLabelText("Team"), "team-design");
    const label = screen.getByLabelText("Label");
    await within(label).findByRole("option", { name: "Research" });
    await user.selectOptions(label, "label-research");
    expect(await screen.findByRole("button", { name: /Review the outline/ })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Write the first draft/ })).toBeNull();
    expect(server.requests()).toContain(
      `/api/projects/${PROJECT}/issues?teamId=team-design&labelIds=label-research`,
    );
    await user.selectOptions(screen.getByLabelText("Team"), "team-studio");
    expect(await screen.findByText("No issues match the selected filters.")).toBeTruthy();
    expect((screen.getByLabelText("Label") as HTMLSelectElement).value).toBe("");
    expect(server.requests()).toContain(`/api/projects/${PROJECT}/issues?teamId=team-studio`);
  });

  it("refreshes a linked pull request on demand and renders its checked timestamp", async () => {
    const server = fakeBoardServer();
    server.enableRefresh(true, true);
    const user = await openBoard(server);
    await user.click(await screen.findByRole("button", { name: /Write the first draft/ }));
    const refresh = await screen.findByRole("button", { name: "Refresh pull request status" });
    expect(screen.queryByText(/Last checked:/)).toBeNull();
    await user.click(refresh);
    expect(
      await screen.findByText("Linked pull request status could not be verified."),
    ).toBeTruthy();
    expect(screen.getByText(/Stored PR state: open/)).toBeTruthy();
    server.enableRefresh();
    await user.click(refresh);
    expect(await screen.findByText(/Stored PR state: merged/)).toBeTruthy();
    const links = within(screen.getByRole("region", { name: "Links" }));
    expect(links.getByText(TS, { selector: "time" }).getAttribute("datetime")).toBe(TS);
    expect(screen.queryByText("Linked pull request status could not be verified.")).toBeNull();
  });

  it("shows a blocked Worker wake in the issue timeline without opening the session", async () => {
    const server = fakeBoardServer();
    server.blockWorkerNotice();
    const user = await openBoard(server);
    await user.click(await screen.findByRole("button", { name: /Write the first draft/ }));
    const timeline = within(await screen.findByRole("region", { name: "Session timeline" }));
    expect(
      await timeline.findByText(
        "A Worker update was recorded, but automatic delivery was blocked by the project wake limit.",
      ),
    ).toBeTruthy();
    expect(timeline.queryByText("Drafting first.")).toBeNull();
  });

  it("shows a fixed explanation on the issue when the paired PR could not complete it", async () => {
    const server = fakeBoardServer();
    server.blockPullCompletion();
    const user = await openBoard(server);
    await user.click(await screen.findByRole("button", { name: /Write the first draft/ }));
    const links = within(screen.getByRole("region", { name: "Links" }));
    expect(
      await links.findByText(
        "Automatic issue completion was blocked because the issue status changed.",
      ),
    ).toBeTruthy();
  });

  it("shows issue details, posts comments, opens activity, and reuses decisions", async () => {
    const server = fakeBoardServer();
    const user = await openBoard(server);
    await user.click(await screen.findByRole("button", { name: /Write the first draft/ }));
    expect(await screen.findByText(/Write one concise draft/)).toBeTruthy();
    expect(await screen.findByText("Start with the draft.")).toBeTruthy();
    expect(await screen.findByText(/Stored PR state: open/)).toBeTruthy();
    expect(screen.getByText(/Stored head: draft-tip/)).toBeTruthy();
    expect(screen.getByText(/Stored head: Not recorded/)).toBeTruthy();
    expect(screen.queryByRole("link", { name: "javascript:void(0)" })).toBeNull();
    expect(await screen.findByText("실행 계획 없음")).toBeTruthy();
    expect(
      server.requests().filter((path) => path.startsWith(`/api/sessions/${session.id}/usage`)),
    ).toEqual([]);
    const sessions = screen.getByRole("region", { name: "Session timeline" });
    await user.click(within(sessions).getByText(/worker: active/));
    expect(await screen.findByText("Drafting first.")).toBeTruthy();
    const usage = within(sessions).getByRole("region", { name: "Session model usage" });
    expect(await within(usage).findByText(/Partial total .*9 input tokens/)).toBeTruthy();
    await user.click(within(usage).getByRole("button", { name: "Load more session usage" }));
    expect(await within(usage).findByText(/Session total: 2 calls.*1 errors/)).toBeTruthy();
    expect(within(usage).getByText(/provider rejected authentication/)).toBeTruthy();
    expect(
      server.requests().filter((path) => path.startsWith(`/api/sessions/${session.id}/usage`)),
    ).toEqual([
      `/api/sessions/${session.id}/usage`,
      `/api/sessions/${session.id}/usage?cursor=next-usage`,
    ]);
    const prompt = within(sessions).getByText(firstPrompt.body);
    const timeline = prompt.closest("ol");
    if (timeline === null) throw new Error("Missing activity timeline.");
    expect(prompt.closest("li")).toBe(within(timeline).getAllByRole("listitem")[0]);
    expect(within(timeline).queryByText(/Write one concise draft/)).toBeNull();

    await user.type(screen.getByLabelText("Issue comment"), "Ready to review.");
    await user.click(screen.getByRole("button", { name: "Send" }));
    expect(await screen.findByText("Ready to review.")).toBeTruthy();
    expect(server.fetchImpl).toHaveBeenCalledWith(
      `/api/issues/${issue.id}/comments`,
      expect.objectContaining({ method: "POST", body: '{"body":"Ready to review."}' }),
    );

    const decisions = screen.getByRole("region", { name: "Decisions for this issue" });
    await user.click(
      await within(decisions).findByRole("button", { name: "Choose Brief outline" }),
    );
    expect(await within(decisions).findByText("Answered")).toBeTruthy();
    expect(server.fetchImpl).toHaveBeenCalledWith(
      `/api/decisions/${CARD}/answer`,
      expect.objectContaining({ method: "POST", body: '{"chosen":0}' }),
    );
  });

  it("refreshes an activity-invalidated usage window with fresh cursors without shrinking totals", async () => {
    const server = fakeBoardServer();
    const user = await openBoard(server);
    await user.click(await screen.findByRole("button", { name: /Write the first draft/ }));
    const sessions = await screen.findByRole("region", { name: "Session timeline" });
    await user.click(await within(sessions).findByText(/worker: active/));
    const usage = await within(sessions).findByRole("region", { name: "Session model usage" });
    await user.click(await within(usage).findByRole("button", { name: "Load more session usage" }));
    expect(await within(usage).findByText(/Session total: 2 calls.*9 input tokens/)).toBeTruthy();

    const refreshed = deferred();
    server.refreshUsage(refreshed.promise);
    await act(async () => {
      server.emit("activity.created", { activity: { sessionId: session.id, ephemeral: false } });
    });
    await waitFor(() =>
      expect(server.requests()).toContain(`/api/sessions/${session.id}/usage?cursor=next-usage-1`),
    );
    expect(within(usage).getByText(/Session total: 2 calls.*9 input tokens/)).toBeTruthy();
    refreshed.resolve();
    expect(await within(usage).findByText(/Session total: 2 calls.*14 input tokens/)).toBeTruthy();
    expect(within(usage).getByText(/provider rejected authentication/)).toBeTruthy();
  });

  it("invalidates usage only for the model turn's matching expanded session", async () => {
    const server = fakeBoardServer();
    const user = await openBoard(server);
    await user.click(await screen.findByRole("button", { name: /Write the first draft/ }));
    const sessions = await screen.findByRole("region", { name: "Session timeline" });
    const summary = await within(sessions).findByText(/worker: active/);
    const path = `/api/sessions/${session.id}/usage`;
    const usageReads = () => server.requests().filter((request) => request.startsWith(path)).length;
    await act(async () => {
      server.emit("model.turn", { refs: { sessionId: session.id, issueId: issue.id } });
    });
    expect(usageReads()).toBe(0);

    await user.click(summary);
    const usage = await within(sessions).findByRole("region", { name: "Session model usage" });
    expect(await within(usage).findByText(/9 input tokens/)).toBeTruthy();
    const activityPath = `/api/sessions/${session.id}/activities`;
    const activityCount = server.requests().filter((request) => request === activityPath).length;
    await act(async () => {
      server.emit("model.turn", { refs: { sessionId: "another-session", issueId: issue.id } });
      server.emit("model.turn", { sessionId: session.id });
    });
    expect(usageReads()).toBe(1);

    server.refreshUsage();
    await act(async () => {
      server.emit("model.turn", { refs: { sessionId: session.id, issueId: issue.id } });
    });
    expect(await within(usage).findByText(/14 input tokens/)).toBeTruthy();
    expect(usageReads()).toBe(2);
    expect(server.requests().filter((request) => request === activityPath)).toHaveLength(
      activityCount,
    );
  });

  it("follows inbox mentions to the exact comment and renders both waiting categories", async () => {
    const server = fakeBoardServer();
    const user = await openBoard(server);
    await user.click(screen.getByRole("button", { name: "Inbox" }));
    expect(await screen.findByText("Pending decision")).toBeTruthy();
    expect(screen.getByText("Blocked session")).toBeTruthy();
    expect(screen.getByText("No linked issue")).toBeTruthy();
    expect(screen.getByText("Which theme should I use?")).toBeTruthy();
    await user.click(await screen.findByRole("button", { name: "Open mentioned comment" }));
    expect(await screen.findByText("Mentioned comment.")).toBeTruthy();
    expect(screen.getByText("The mention is on the second page.")).toBeTruthy();
    const query = new URLSearchParams({ cursor: server.commentCursor("comment-first") });
    expect(server.requests()).toContain(`/api/issues/${issue.id}/comments?${query}`);
    await user.click(screen.getByRole("button", { name: "Back to inbox" }));
    await user.click(await screen.findByRole("button", { name: "Open mentioned issue" }));
    expect(await screen.findByText("This issue is not in a thread.")).toBeTruthy();
  });

  it("refreshes waiting notifications on project events and renders an empty state", async () => {
    const server = fakeBoardServer();
    const user = await openBoard(server);
    await user.click(screen.getByRole("button", { name: "Inbox" }));
    expect(await screen.findByText("Pending decision")).toBeTruthy();
    await act(async () => {
      server.setInbox(false, false, true);
      server.emitDecision("decision.answer");
    });
    await waitFor(() => expect(screen.queryByText("Pending decision")).toBeNull());
    expect(screen.getByText("Blocked session")).toBeTruthy();
    await act(async () => {
      server.setInbox(false, false, false);
      server.emit("session.updated");
    });
    expect(await screen.findByText("No inbox items.")).toBeTruthy();
    expect(screen.queryByText("Pending decision")).toBeNull();
    expect(screen.queryByText("Blocked session")).toBeNull();
    await act(async () => {
      server.setInbox(false, true, false);
      server.emitDecision("decision.request");
    });
    expect(await screen.findByText("Pending decision")).toBeTruthy();
    const card = screen.getByText("Pending decision").closest("li");
    if (card === null) throw new Error("missing decision list item");
    await user.click(within(card).getByRole("button", { name: "Open thread" }));
    expect(screen.queryByRole("heading", { name: "Inbox" })).toBeNull();
    expect(await screen.findByRole("heading", { name: "Draft thread" })).toBeTruthy();
  });

  it.each([1, 2])(
    "restarts Inbox once after a rejected cursor (%i rejections)",
    async (failures) => {
      const server = fakeBoardServer();
      server.pageInboxWithCursorFailures(failures);
      const user = await openBoard(server);
      await user.click(screen.getByRole("button", { name: "Inbox" }));
      await user.click(await screen.findByRole("button", { name: "Load more inbox items" }));
      if (failures === 1) {
        expect(await screen.findByText("Pending decision")).toBeTruthy();
        expect(screen.getByText("Blocked session")).toBeTruthy();
        expect(screen.queryByText("Inbox cursor rejected.")).toBeNull();
      } else {
        expect(await screen.findByText("Inbox cursor rejected.")).toBeTruthy();
        expect(screen.queryByText("Pending decision")).toBeNull();
      }
      const path = `/api/projects/${PROJECT}/inbox?view=all`;
      expect(server.requests().filter((request) => request.startsWith(path))).toEqual([
        path,
        path,
        `${path}&cursor=inbox-2`,
        path,
        `${path}&cursor=inbox-3`,
      ]);
    },
  );

  it("refreshes visible issue, comment, and link data from the project event stream", async () => {
    const server = fakeBoardServer();
    const user = await openBoard(server);
    await user.click(await screen.findByRole("button", { name: /Write the first draft/ }));
    await screen.findByText("Start with the draft.");
    await act(async () => {
      server.editIssue({ title: "Draft ready for review" });
      server.editComment("The initial comment was edited.");
      server.editLink("merged", "new-tip");
      server.emit("issue.updated");
      server.emit("comment.edited");
      server.emit("link.state_updated");
    });
    expect(await screen.findByRole("heading", { name: /Draft ready for review/ })).toBeTruthy();
    expect(await screen.findByText("The initial comment was edited.")).toBeTruthy();
    expect(await screen.findByText(/Stored PR state: merged/)).toBeTruthy();
    expect(screen.getByText(/Stored head: new-tip/)).toBeTruthy();
    expect(server.requests().filter((path) => path.endsWith("/events"))).toEqual([
      `/api/projects/${PROJECT}/events`,
    ]);
  });

  it("preserves loaded pages on a live refresh and retries failed reads", async () => {
    const server = fakeBoardServer();
    const user = await openBoard(server);
    await user.click(await screen.findByRole("button", { name: "Load more issues" }));
    await screen.findByRole("button", { name: /Review the outline/ });
    await act(async () => {
      server.failIssues(true);
      server.emit("issue.updated");
    });
    expect((await screen.findByRole("alert")).textContent).toBe(
      "Issues are temporarily unavailable.",
    );
    expect(screen.getByRole("button", { name: /Review the outline/ })).toBeTruthy();

    server.failIssues(false);
    const cursor = "opaque issue page +/=:2";
    server.setIssueCursor(cursor);
    server.editIssue({ title: "Refreshed draft" });
    await user.click(screen.getByRole("button", { name: "Refresh issues" }));
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
    expect(screen.getByRole("button", { name: /Refreshed draft/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: /Review the outline/ })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Write the first draft/ })).toBeNull();
    const query = new URLSearchParams({ cursor });
    expect(server.requests()).toContain(`/api/projects/${PROJECT}/issues?${query}`);
    expect(screen.queryByRole("button", { name: "Load more issues" })).toBeNull();
  });

  it("keeps pages expanded by a mention after reloading from fresh cursors", async () => {
    const server = fakeBoardServer();
    const user = await openBoard(server);
    await user.click(screen.getByRole("button", { name: "Inbox" }));
    await user.click(await screen.findByRole("button", { name: "Open mentioned comment" }));
    expect(await screen.findByText("The mention is on the second page.")).toBeTruthy();
    expect(screen.getByText("Start with the draft.")).toBeTruthy();
    expect(screen.queryByText("A third comment.")).toBeNull();
    await act(async () => {
      server.moveMentionToFirstPage();
      server.emit("comment.edited");
    });
    expect(await screen.findByText("The mention moved to page one.")).toBeTruthy();
    expect(screen.getByText("Start with the draft.")).toBeTruthy();
    expect(screen.queryByText("The mention is on the second page.")).toBeNull();
    expect(screen.queryByText("A third comment.")).toBeNull();
    const query = new URLSearchParams({ cursor: server.commentCursor("comment-mention") });
    expect(server.requests()).toContain(`/api/issues/${issue.id}/comments?${query}`);
  });

  it("keeps Board, Models, and Project chat navigation independent", async () => {
    const server = fakeBoardServer();
    const user = await openBoard(server);
    const board = screen.getByRole("button", { name: "Board" });
    const models = screen.getByRole("button", { name: "Models" });
    const chat = screen.getByRole("button", { name: "Project chat" });
    await screen.findByRole("button", { name: /Write the first draft/ });
    expect(board.getAttribute("aria-pressed")).toBe("true");

    await user.click(models);
    expect(await screen.findByRole("heading", { name: "Assignments" })).toBeTruthy();
    expect(board.getAttribute("aria-pressed")).toBe("false");
    expect(models.getAttribute("aria-pressed")).toBe("true");

    await user.click(board);
    expect(await screen.findByRole("button", { name: /Write the first draft/ })).toBeTruthy();
    expect(models.getAttribute("aria-pressed")).toBe("false");

    await user.click(chat);
    expect(chat.getAttribute("aria-pressed")).toBe("true");
    expect(screen.queryByRole("region", { name: "Project board" })).toBeNull();
    expect(screen.queryByRole("heading", { name: "Assignments" })).toBeNull();
  });
});

describe("focused board queries and comment submission", () => {
  async function openIssue(server: ReturnType<typeof fakeBoardServer>) {
    const user = await openBoard(server);
    await user.click(await screen.findByRole("button", { name: /Write the first draft/ }));
    await screen.findByText(firstComment.body);
    return user;
  }

  it("seeks past the visible pages and focuses the returned saved comment", async () => {
    const server = fakeBoardServer();
    server.appendComment();
    const user = await openIssue(server);
    expect(screen.queryByText("A third comment.")).toBeNull();
    await user.type(screen.getByLabelText("Issue comment"), "Added after the visible pages.");
    await user.click(screen.getByRole("button", { name: "Send" }));
    const saved = await screen.findByText("Added after the visible pages.");
    const savedRow = saved.closest("li");
    expect(savedRow).not.toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(savedRow));
    expect(screen.getByText("Saved comment.")).toBeTruthy();
    expect(screen.getByText("A third comment.")).toBeTruthy();
    const cursor = new URLSearchParams({ cursor: server.commentCursor("comment-final") });
    expect(server.requests()).toContain(`/api/issues/${issue.id}/comments?${cursor}`);
  });

  it("reuses a comment key after losing the reply and uses a new key for a new submission", async () => {
    const server = fakeBoardServer();
    server.loseComment();
    const user = await openIssue(server);
    const compose = screen.getByLabelText("Issue comment");
    await user.type(compose, "An idempotent comment.");
    await user.click(screen.getByRole("button", { name: "Send" }));
    expect(await screen.findByText(/Delivery could not be confirmed/)).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Send again" }));
    expect(await screen.findByText("An idempotent comment.")).toBeTruthy();
    expect(screen.getAllByText("An idempotent comment.")).toHaveLength(1);
    await user.type(compose, "A separate comment.");
    await user.click(screen.getByRole("button", { name: "Send" }));
    expect(await screen.findByText("A separate comment.")).toBeTruthy();
    const keys = server.fetchImpl.mock.calls
      .filter(([url, init]) => String(url).endsWith("/comments") && init?.method === "POST")
      .map(([, init]) => new Headers(init?.headers).get("Idempotency-Key"));
    expect(keys).toHaveLength(3);
    expect(keys[0]).toMatch(/^[0-9a-f-]{36}$/);
    expect(keys[1]).toBe(keys[0]);
    expect(keys[2]).not.toBe(keys[0]);
  });

  it("labels a linked PR with a verified pre-upgrade non-draft receipt", async () => {
    const server = fakeBoardServer();
    await openIssue(server);
    await screen.findByText(/Stored PR state: open/);
    await act(async () => {
      server.editLink("open", "saved-head", true);
      server.emit("issue.pull_open_reconciled", { issueId: issue.id, legacyNonDraft: true });
    });
    expect(await screen.findByText("Non-draft PR (pre-upgrade request).")).toBeTruthy();
  });

  it("refreshes only the issue's links and ignores comment changes to another issue", async () => {
    const server = fakeBoardServer();
    await openIssue(server);
    await screen.findByText(/Stored PR state: open/);
    await screen.findByText(/worker: active/);
    await screen.findByText("Which outline should we use?");
    const baseline = server.requests().length;
    await act(async () => {
      server.editLink("merged", "revised-tip");
      server.emit("comment.edited", { issueId: second.id });
      server.emit("link.state_updated", { issueId: issue.id });
    });
    expect(await screen.findByText(/Stored head: revised-tip/)).toBeTruthy();
    expect(server.requests().slice(baseline)).toEqual([`/api/issues/${issue.id}/links`]);
  });

  it("refreshes issue rows without refetching the board's teams", async () => {
    const server = fakeBoardServer();
    await openBoard(server);
    await screen.findByRole("button", { name: /Write the first draft/ });
    await screen.findByRole("option", { name: "Studio team" });
    const baseline = server.requests().length;
    await act(async () => {
      server.editIssue({ title: "Revised issue title" });
      server.emit("issue.updated");
      server.emit("comment.edited");
    });
    expect(await screen.findByRole("button", { name: /Revised issue title/ })).toBeTruthy();
    expect(server.requests().slice(baseline)).toEqual([`/api/projects/${PROJECT}/issues`]);
  });
  it("keeps a team-filtered issue list out of a known different team's creation", async () => {
    const server = fakeBoardServer();
    const user = await openBoard(server);
    await screen.findByRole("option", { name: "Design team" });
    await user.selectOptions(screen.getByLabelText("Team"), "team-design");
    await screen.findByRole("option", { name: "Research" });
    await screen.findByRole("button", { name: /Write the first draft/ });
    const baseline = server.requests().length;
    await act(async () => {
      server.emit("issue.created", { issue: { id: second.id, teamId: "team-studio" } });
      server.emit("issue.label_created", { teamId: "team-design" });
    });
    await waitFor(() => expect(server.requests().length).toBeGreaterThan(baseline));
    expect(server.requests().slice(baseline)).toEqual(["/api/teams/team-design/labels"]);
  });
});

function DiffFixture({
  api,
  decisionId,
  review,
  reviewLoading,
  reloadReview,
  revision,
  stale,
}: Omit<React.ComponentProps<typeof ReviewDiff>, "latest"> & { revision: number }) {
  const latest = useReviewLineComments(api, decisionId, revision);
  return (
    <ReviewDiff {...{ api, decisionId, review, reviewLoading, reloadReview, latest, stale }} />
  );
}

describe("merge review from an issue", () => {
  async function openReview(
    server: ReturnType<typeof fakeBoardServer>,
    uncertain = false,
    loseOutcomeReply = false,
  ) {
    server.configureMergeDecision(uncertain, loseOutcomeReply);
    const user = await openBoard(server);
    await user.click(await screen.findByRole("button", { name: /Write the first draft/ }));
    await user.click(await screen.findByRole("button", { name: "Review merge" }));
    const panel = screen.getByRole("region", { name: "Merge review" });
    await within(panel).findByText("Test suite: passed");
    return { user, panel };
  }

  it.each([false, true])(
    "shows a partial-check note only for a partial review (%s)",
    async (partial) => {
      const server = fakeBoardServer();
      if (partial) server.updateReview({ checksPartial: true });
      const { panel } = await openReview(server);
      const scope = within(panel);
      expect(scope.getByRole("heading", { name: "Checks" })).toBeTruthy();
      expect(scope.getByText("Test suite: passed")).toBeTruthy();
      expect(scope.queryByText("Partial: Some GitHub checks could not be read.") !== null).toBe(
        partial,
      );
    },
  );

  it("loads first-page comments once through initial review resolution and reloads for a later revision", async () => {
    const api = new ApiClient({ baseUrl: "", projectId: PROJECT, token: "fixture" });
    const comments = vi.spyOn(api, "getMergeLineComments").mockResolvedValue({
      liveReview: "unavailable",
      headSha: null,
      baseSha: null,
      nextCursor: null,
      comments: [],
    });
    const initial = {
      api,
      decisionId: CARD,
      revision: 0,
      stale: false,
      reviewLoading: false,
      reloadReview: vi.fn(),
    };
    const { rerender } = render(<DiffFixture {...initial} />);
    await waitFor(() => expect(comments).toHaveBeenCalledTimes(1));
    await act(async () => {
      rerender(<DiffFixture {...initial} />);
    });
    expect(comments).toHaveBeenCalledTimes(1);

    const review: MergeReview = {
      decisionId: CARD,
      pinnedHeadSha: approvedHead,
      currentHeadSha: approvedHead,
      baseSha: baseHead,
      headChanged: false,
      mergeable: null,
      checks: [],
      files: [],
      truncated: false,
    };
    await act(async () => {
      rerender(<DiffFixture {...initial} review={review} />);
    });
    expect(comments).toHaveBeenCalledTimes(1);
    rerender(
      <DiffFixture
        {...initial}
        review={{ ...review, currentHeadSha: "f".repeat(40) }}
        revision={1}
      />,
    );
    await waitFor(() => expect(comments).toHaveBeenCalledTimes(2));
    expect(initial.reloadReview).not.toHaveBeenCalled();
    expect(comments.mock.calls.every(([id, before]) => id === CARD && before === undefined)).toBe(
      true,
    );
  });

  it("opens a matching review and requests first-page comments once", async () => {
    const server = fakeBoardServer();
    const { panel } = await openReview(server);
    await within(panel).findByRole("heading", { name: "Changed files" });
    await act(async () => {});
    expect(
      server.requests().filter((path) => path === `/api/decisions/${CARD}/merge-review/comments`),
    ).toHaveLength(1);
    expect(
      server.requests().filter((path) => path === `/api/decisions/${CARD}/merge-review`),
    ).toHaveLength(1);
  });

  it.each([true, false])("rereads a mismatched review once (converges: %s)", async (converges) => {
    const server = fakeBoardServer();
    const movedHead = "f".repeat(40);
    server.setCommentsHead(movedHead);
    server.queueReviewResponses(
      {},
      {
        currentHeadSha: converges ? movedHead : "e".repeat(40),
        headChanged: true,
        mergeable: false,
        files: [
          {
            path: "changed-after-comments.txt",
            status: "modified",
            additions: 1,
            deletions: 0,
            patch: null,
            patchTruncated: false,
          },
        ],
      },
    );
    const { panel } = await openReview(server);
    if (converges) {
      expect(await within(panel).findByText(/changed-after-comments.txt/)).toBeTruthy();
      expect(within(panel).queryByText("The current review revision is unavailable.")).toBeNull();
    } else {
      await within(panel).findByText("The current review revision is unavailable.");
      await waitFor(() => {
        expect(
          server.requests().filter((path) => path === `/api/decisions/${CARD}/merge-review`),
        ).toHaveLength(2);
      });
      expect(within(panel).queryByRole("heading", { name: "Changed files" })).toBeNull();
      expect(within(panel).queryByText(/changed-after-comments.txt/)).toBeNull();
    }
    await act(async () => {});
    const reads = server.requests();
    expect(reads.filter((path) => path === `/api/decisions/${CARD}/merge-review`)).toHaveLength(2);
    expect(
      reads.filter((path) => path === `/api/decisions/${CARD}/merge-review/comments`),
    ).toHaveLength(1);
  });

  it("refreshes both first reads when a manual refresh follows an aligned auto retry", async () => {
    const server = fakeBoardServer();
    const baseB = "d".repeat(40);
    const baseC = "c".repeat(40);
    server.setCommentsBase(baseB);
    const patchFile = (path: string) => ({
      path,
      status: "modified" as const,
      additions: 1,
      deletions: 0,
      patch: null,
      patchTruncated: false,
    });
    server.queueReviewResponses({}, { baseSha: baseB, files: [patchFile("base-b.txt")] });
    const { user, panel } = await openReview(server);
    await within(panel).findByText(/base-b.txt/);
    expect(within(panel).getByRole("button", { name: "Merge" })).toHaveProperty("disabled", false);
    const reviewPath = `/api/decisions/${CARD}/merge-review`;
    const count = (path: string) => server.requests().filter((url) => url === path).length;
    expect(count(reviewPath)).toBe(2);
    expect(count(`${reviewPath}/comments`)).toBe(1);

    server.setCommentsBase(baseC);
    server.updateReview({ baseSha: baseC, files: [patchFile("base-c.txt")] });
    await user.click(within(panel).getByRole("button", { name: "Refresh review" }));

    await within(panel).findByText(/base-c.txt/);
    expect(within(panel).queryByText(/base-b.txt/)).toBeNull();
    expect(within(panel).getByRole("button", { name: "Merge" })).toHaveProperty("disabled", false);
    expect(count(reviewPath)).toBe(3);
    expect(count(`${reviewPath}/comments`)).toBe(2);
  });

  it("will not merge a newly read base while its diff is still hidden", async () => {
    const server = fakeBoardServer();
    const commentsBase = "d".repeat(40);
    const unrelatedBase = "c".repeat(40);
    server.setCommentsBase(commentsBase);
    // Only the base moves. The pinned head stays valid, so the existing head
    // preflight would not independently stop an approval of this hidden diff.
    server.queueReviewResponses({}, { baseSha: unrelatedBase });
    const { user, panel } = await openReview(server);
    await within(panel).findByText(unrelatedBase);
    expect(within(panel).queryByRole("heading", { name: "Changed files" })).toBeNull();
    const merge = within(panel).getByRole("button", { name: "Merge" });
    expect(merge).toHaveProperty("disabled", true);
    server.updateReview({ baseSha: unrelatedBase });
    await user.click(merge);
    expect(answerRequests(server)).toEqual([]);
    expect(
      server.requests().filter((url) => url === `/api/decisions/${CARD}/merge-review`),
    ).toHaveLength(2);
  });

  it("stops an in-flight approval if the displayed revision becomes unverified", async () => {
    const server = fakeBoardServer();
    const { user, panel } = await openReview(server);
    await within(panel).findByRole("heading", { name: "Changed files" });

    const held = deferred();
    server.holdNextReview(held.promise);
    await user.click(within(panel).getByRole("button", { name: "Merge" }));
    try {
      server.setCommentsBase("d".repeat(40));
      await act(async () => {
        server.emit("decision.diff_comment_created", { decisionId: CARD }, THREAD);
      });
      await within(panel).findByText("The current review revision is unavailable.");
    } finally {
      held.resolve();
    }
    expect(await within(panel).findByText(/Read the review again/)).toBeTruthy();
    expect(answerRequests(server)).toEqual([]);
  });

  it("blocks approval before a scheduled revision refresh starts and permits retry when ready", async () => {
    const server = fakeBoardServer();
    server.configureMergeDecision();
    const api = new ApiClient({ baseUrl: "", projectId: PROJECT, token }, server.fetchImpl);
    const decision: DecisionView = {
      ...DECISION,
      request: {
        ...DECISION.request,
        options: [
          { label: "Merge", consequence: "Approve this pinned revision.", executes: true },
          { label: "Wait", consequence: "Do not merge now." },
        ],
        action: {
          type: "pr.merge",
          repo: "owner/example",
          pr: 1,
          headSha: approvedHead,
          method: "squash",
        },
      },
    };
    const card = (revision: number) => (
      <WorkspaceDecisionCard
        api={api}
        decision={decision}
        threadId={THREAD}
        onAccepted={() => {}}
        stale={false}
        revision={revision}
      />
    );
    const { rerender } = render(card(0));
    fireEvent.click(screen.getByRole("button", { name: "Review merge" }));
    const panel = screen.getByRole("region", { name: "Merge review" });
    await within(panel).findByRole("heading", { name: "Changed files" });
    const merge = button(panel, "Merge");
    expect(merge.disabled).toBe(false);
    const preflight = deferred();
    const nextComments = deferred();
    const commentReads = () =>
      server.requests().filter((path) => path === `/api/decisions/${CARD}/merge-review/comments`)
        .length;

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      server.holdNextReview(preflight.promise);
      fireEvent.click(merge);
      server.holdNextComments(nextComments.promise);
      rerender(card(1));
      expect(commentReads()).toBe(1);
      await act(async () => preflight.resolve());

      // Still in the coalescing window: no new read has actually started yet.
      expect(commentReads()).toBe(1);
      expect(answerRequests(server)).toEqual([]);
      expect(merge.disabled).toBe(true);
      expect(
        within(panel).getByText("The diff comments could not be verified. No answer was sent."),
      ).toBeTruthy();

      await act(async () => vi.runOnlyPendingTimersAsync());
      expect(commentReads()).toBe(2);
      expect(merge.disabled).toBe(true);
      await act(async () => nextComments.resolve());
      expect(merge.disabled).toBe(false);

      await act(async () => fireEvent.click(merge));
      expect(answerRequests(server)).toHaveLength(1);
    } finally {
      preflight.resolve();
      nextComments.resolve();
      vi.useRealTimers();
    }
  });

  it.each(["loading", "failed", "ready"] as const)(
    "only sends in-flight approval when refreshed comments are ready (%s)",
    async (commentState) => {
      const server = fakeBoardServer();
      server.externalLineComment("Previously displayed comment.");
      const { user, panel } = await openReview(server);
      await user.click(await within(panel).findByText(/notes.txt/));
      await within(panel).findByText(/Previously displayed comment/);

      const preflight = deferred();
      const comments = deferred();
      const commentsPath = `/api/decisions/${CARD}/merge-review/comments`;
      server.holdNextReview(preflight.promise);
      try {
        await user.click(button(panel, "Merge"));
        server.holdNextComments(comments.promise);
        if (commentState !== "ready") server.setCommentsBase("d".repeat(40));
        else server.externalLineComment("Newly loaded comment.");
        if (commentState === "failed") server.failComments();

        await act(async () => {
          server.emit("decision.diff_comment_created", { decisionId: CARD }, THREAD);
        });
        await waitFor(() =>
          expect(server.requests().filter((path) => path === commentsPath)).toHaveLength(2),
        );
        if (commentState !== "loading") comments.resolve();
        if (commentState === "failed")
          await within(panel).findByText(/Diff comments could not be loaded/);
        if (commentState === "ready") await within(panel).findByText(/Newly loaded comment/);
        expect(within(panel).getByText(/Previously displayed comment/)).toBeTruthy();

        preflight.resolve();
        if (commentState === "ready") {
          await waitFor(() => expect(answerRequests(server)).toHaveLength(1));
        } else {
          await within(panel).findByText(
            "The diff comments could not be verified. No answer was sent.",
          );
          expect(answerRequests(server)).toEqual([]);
        }
      } finally {
        preflight.resolve();
        comments.resolve();
      }
    },
  );

  it("explains a comment-only failure and can retry without sending approval", async () => {
    const server = fakeBoardServer();
    server.failComments();
    const { user, panel } = await openReview(server);
    await within(panel).findByText(/Diff comments could not be loaded. Merge is unavailable/);
    expect(panel.textContent).not.toContain("/private/path");
    expect(button(panel, "Merge").disabled).toBe(true);
    await user.click(button(panel, "Merge"));
    expect(answerRequests(server)).toEqual([]);
    server.failComments(false);

    await user.click(button(panel, "Retry comments"));
    await within(panel).findByRole("heading", { name: "Changed files" });
    await waitFor(() => expect(button(panel, "Merge").disabled).toBe(false));
    expect(answerRequests(server)).toEqual([]);
  });

  it("explains why Merge is disabled when there is no live revision or saved comment", async () => {
    const server = fakeBoardServer();
    server.markCommentsUnavailable();
    const { user, panel } = await openReview(server);
    await within(panel).findByText("The current review revision could not be verified.");
    expect(button(panel, "Merge").disabled).toBe(true);
    await user.click(button(panel, "Merge"));
    expect(answerRequests(server)).toEqual([]);
  });

  it("keeps masked comment paths unlinked even beside a file with the same display name", async () => {
    const server = fakeBoardServer();
    const files = ["notes.txt", "notes/<SECRET>.txt"].map((path) => ({
      path,
      status: "modified" as const,
      additions: 1,
      deletions: 1,
      patch: "@@ -10,2 +20,2 @@\n shared\n-before\n+after",
      patchTruncated: false,
    }));
    server.updateReview({ files });
    server.externalLineComment("Unattached fixture", "/<SECRET>/notes/<SECRET>.txt");
    server.externalLineComment("Exact-path fixture", "notes.txt");
    const { user, panel } = await openReview(server);
    const unattached = await within(panel).findByRole("region", {
      name: "Comments not attached to a line",
    });
    expect(within(unattached).getByText("notes/<SECRET>.txt")).toBeTruthy();
    expect(within(unattached).getByText("Unattached fixture")).toBeTruthy();
    expect(within(unattached).queryByText("Exact-path fixture")).toBeNull();
    await user.click(within(panel).getByText(/notes\/<SECRET>\.txt \(modified/));
    const collision = await within(panel).findByRole("region", {
      name: "Diff for notes/<SECRET>.txt",
    });
    expect(within(collision).queryByRole("list", { name: "Comments on new line 21" })).toBeNull();
    await user.click(within(panel).getByText(/notes\.txt \(modified/));
    const normal = await within(panel).findByRole("region", { name: "Diff for notes.txt" });
    const inline = await within(normal).findByRole("list", { name: "Comments on new line 21" });
    expect(within(inline).getByText("Exact-path fixture")).toBeTruthy();
    expect(within(inline).queryByText("Unattached fixture")).toBeNull();
  });

  it("posts to an exact side and line and keeps old revisions out of the new patch", async () => {
    const server = fakeBoardServer();
    server.updateReview({
      files: [
        {
          path: "notes.txt",
          status: "modified",
          additions: 1,
          deletions: 1,
          patch: "@@ -10,2 +20,2 @@\n shared\n-before\n+after",
          patchTruncated: false,
        },
      ],
    });
    const { user, panel } = await openReview(server);
    await user.click(within(panel).getByText(/notes.txt/));
    await user.click(
      await within(panel).findByRole("button", { name: "Comment on notes.txt new line 21" }),
    );
    await user.type(
      within(panel).getByRole("textbox", { name: "Comment on new line 21" }),
      "Keep this note short.",
    );
    await user.click(within(panel).getByRole("button", { name: "Post comment" }));
    const line = await within(panel).findByRole("list", { name: "Comments on new line 21" });
    expect(within(line).getByText("Keep this note short.")).toBeTruthy();
    expect(server.submittedLineComments()).toEqual([
      {
        baseSha: baseHead,
        headSha: approvedHead,
        path: "notes.txt",
        side: "new",
        line: 21,
        body: "Keep this note short.",
      },
    ]);

    await act(async () => {
      server.externalLineComment("An SSE-delivered note.");
      server.emit("decision.diff_comment_created", { decisionId: CARD }, THREAD);
    });
    expect(await within(panel).findByText("An SSE-delivered note.")).toBeTruthy();

    server.updateReview({ currentHeadSha: "c".repeat(40), headChanged: true, mergeable: false });
    await user.click(within(panel).getByRole("button", { name: "Refresh review" }));
    const old = await within(panel).findByRole("region", {
      name: "Comments on previous revisions",
    });
    expect(within(old).getByText("Keep this note short.")).toBeTruthy();
    expect(within(old).getByText("An SSE-delivered note.")).toBeTruthy();
    expect(within(panel).queryByRole("list", { name: "Comments on new line 21" })).toBeNull();
    expect(within(panel).getByRole("button", { name: "Merge" })).toHaveProperty("disabled", true);
  });

  it("keeps only previously loaded line comments when a newer first page arrives", async () => {
    const server = fakeBoardServer();
    server.pageLineComments(2);
    server.updateReview({
      files: [
        {
          path: "notes.txt",
          status: "modified",
          additions: 1,
          deletions: 1,
          patch: "@@ -10,2 +20,2 @@\n shared\n-before\n+after",
          patchTruncated: false,
        },
      ],
    });
    for (const note of ["Unloaded note", "Old one", "Old two", "First one", "First two"])
      server.externalLineComment(note);
    const { user, panel } = await openReview(server);
    await user.click(within(panel).getByText(/notes.txt/));
    await within(panel).findByText("First one");
    await user.click(within(panel).getByRole("button", { name: "Load older comments" }));
    await within(panel).findByText("Old one");

    await act(async () => {
      server.externalLineComment("Newest note");
      server.emit("decision.diff_comment_created", { decisionId: CARD }, THREAD);
    });
    await within(panel).findByText("Newest note");
    const list = within(panel).getByRole("list", { name: "Comments on new line 21" });
    expect(
      within(list)
        .getAllByRole("listitem")
        .map((row) => row.textContent),
    ).toEqual(["Old one", "Old two", "First one", "First two", "Newest note"]);
    expect(within(panel).queryByText("Unloaded note")).toBeNull();
  });

  it("reopens exhausted pagination at a disjoint first page and fills the gap without duplicates", async () => {
    const server = fakeBoardServer();
    server.pageLineComments(2);
    server.updateReview({
      files: [
        {
          path: "notes.txt",
          status: "modified",
          additions: 1,
          deletions: 1,
          patch: "@@ -10,2 +20,2 @@\n shared\n-before\n+after",
          patchTruncated: false,
        },
      ],
    });
    server.externalLineComment("Oldest already loaded");
    server.externalLineComment("Already loaded one");
    server.externalLineComment("Already loaded two");
    const { user, panel } = await openReview(server);
    await user.click(within(panel).getByText(/notes.txt/));
    await within(panel).findByText("Already loaded one");
    await user.click(within(panel).getByRole("button", { name: "Load older comments" }));
    await within(panel).findByText("Oldest already loaded");
    expect(within(panel).queryByRole("button", { name: "Load older comments" })).toBeNull();
    await act(async () => {
      for (const note of ["Gap note", "New one", "New two"]) server.externalLineComment(note);
      server.emit("decision.diff_comment_created", { decisionId: CARD }, THREAD);
    });
    await within(panel).findByText("New two");
    expect(within(panel).queryByText("Gap note")).toBeNull();
    await user.click(await within(panel).findByRole("button", { name: "Load older comments" }));
    await within(panel).findByText("Gap note");
    const rows = within(
      within(panel).getByRole("list", { name: "Comments on new line 21" }),
    ).getAllByRole("listitem");
    expect(rows.map((row) => row.textContent)).toEqual([
      "Oldest already loaded",
      "Already loaded one",
      "Already loaded two",
      "Gap note",
      "New one",
      "New two",
    ]);
  });

  it("classifies a skipped older page against the first page's revision", async () => {
    const server = fakeBoardServer();
    server.pageLineComments(1);
    server.externalLineComment("Old revision note");
    server.updateReview({
      currentHeadSha: "c".repeat(40),
      headChanged: true,
      mergeable: false,
      files: [
        {
          path: "notes.txt",
          status: "modified",
          additions: 1,
          deletions: 1,
          patch: "@@ -10,2 +20,2 @@\n shared\n-before\n+after",
          patchTruncated: false,
        },
      ],
    });
    server.externalLineComment("Present revision note");
    const { user, panel } = await openReview(server);
    await user.click(within(panel).getByText(/notes.txt/));
    await within(panel).findByText("Present revision note");
    await user.click(within(panel).getByRole("button", { name: "Load older comments" }));
    const older = await within(panel).findByRole("region", {
      name: "Comments on previous revisions",
    });
    expect(within(older).getByText("Old revision note")).toBeTruthy();
    expect(within(older).queryByText("Present revision note")).toBeNull();
  });

  it("shows archived line comments even if the initial live review fails", async () => {
    const server = fakeBoardServer();
    server.configureMergeDecision();
    server.externalLineComment("A saved note without a live diff.");
    server.markReviewUnavailable();
    const user = await openBoard(server);
    await user.click(await screen.findByRole("button", { name: /Write the first draft/ }));
    await user.click(await screen.findByRole("button", { name: "Review merge" }));
    const panel = screen.getByRole("region", { name: "Merge review" });
    const archive = await within(panel).findByRole("region", { name: "Saved diff comments" });
    expect(within(archive).getByText("A saved note without a live diff.")).toBeTruthy();
    expect(within(archive).getByText("The current review revision is unavailable.")).toBeTruthy();
    expect(within(panel).getByRole("button", { name: "Merge" })).toHaveProperty("disabled", true);
  });

  it("shows one revision notice when only an unattached saved comment is available", async () => {
    const server = fakeBoardServer();
    server.configureMergeDecision();
    server.externalLineComment("A display-only saved note.", "/<SECRET>/notes/<SECRET>.txt");
    server.markReviewUnavailable();
    const user = await openBoard(server);
    await user.click(await screen.findByRole("button", { name: /Write the first draft/ }));
    await user.click(await screen.findByRole("button", { name: "Review merge" }));
    const panel = screen.getByRole("region", { name: "Merge review" });
    const unattached = await within(panel).findByRole("region", {
      name: "Comments not attached to a line",
    });
    expect(within(unattached).getByText("A display-only saved note.")).toBeTruthy();
    expect(within(panel).getAllByText("The current review revision is unavailable.")).toHaveLength(
      1,
    );
    expect(within(panel).queryByRole("region", { name: "Saved diff comments" })).toBeNull();
    expect(within(panel).getByRole("button", { name: "Merge" })).toHaveProperty("disabled", true);
  });

  it("shows expandable pinned evidence while redacting keys and tokens", async () => {
    const { user, panel } = await openReview(fakeBoardServer());
    expect(within(panel).getByText(baseHead)).toBeTruthy();
    expect(within(panel).getAllByText(approvedHead)).toHaveLength(2);
    expect(within(panel).getByText("Card status: open")).toBeTruthy();
    const summary = within(panel).getByText(/notes.txt/);
    expect(summary.closest("details")?.open).toBe(false);
    await user.click(summary);
    expect(summary.closest("details")?.open).toBe(true);
    expect(within(panel).getByText(/Review the change/)).toBeTruthy();
    expect(within(panel).getByText(/Patch truncated/)).toBeTruthy();
    expect(panel.textContent).toContain("<SECRET>");
    expect(panel.textContent).not.toContain(secret);
    expect(panel.textContent).not.toContain(token);
    expect(panel.textContent).not.toContain(unlabelled);
  });

  it("locks the controls during approval and only posts the recorded card choice", async () => {
    const server = fakeBoardServer();
    const hold = deferred();
    server.holdAnswer(hold.promise);
    const { user, panel } = await openReview(server);
    const merge = within(panel).getByRole("button", { name: "Merge" }) as HTMLButtonElement;
    const wait = within(panel).getByRole("button", { name: "Wait" }) as HTMLButtonElement;
    const close = within(panel).getByRole("button", { name: "Close" }) as HTMLButtonElement;
    await user.click(merge);
    try {
      await waitFor(() =>
        expect(server.requests().filter((url) => url.endsWith("/answer"))).toHaveLength(1),
      );
      expect(merge.disabled && wait.disabled && close.disabled).toBe(true);
      expect(button(panel, "Refresh review").disabled).toBe(true);
      await user.click(merge);
      await user.click(wait);
    } finally {
      hold.resolve();
    }
    expect(
      await within(panel).findByText(/Decision received. No merge is confirmed yet/),
    ).toBeTruthy();
    const writes = server.fetchImpl.mock.calls.filter(
      ([url, init]) => String(url).includes("/decisions/") && init?.method === "POST",
    );
    expect(writes).toEqual([
      [`/api/decisions/${CARD}/answer`, expect.objectContaining({ body: '{"chosen":0}' })],
    ]);
  });

  it("shows newly partial checks before asking the owner to choose again", async () => {
    const server = fakeBoardServer();
    const { user, panel } = await openReview(server);
    const scope = within(panel);
    const warning = "Partial: Some GitHub checks could not be read.";
    expect(scope.queryByText(warning)).toBeNull();
    server.updateReview({ checksPartial: true, checks: [] });

    await user.click(button(panel, "Merge"));
    expect(await scope.findByText(warning)).toBeTruthy();
    expect(scope.getByText("No checks were read.")).toBeTruthy();
    expect(scope.queryByText("Test suite: passed")).toBeNull();
    expect(answerRequests(server)).toEqual([]);

    await user.click(button(panel, "Merge"));
    await waitFor(() => expect(answerRequests(server)).toHaveLength(1));
    expect(answerRequests(server)[0]?.body).toBe('{"chosen":0}');
  });

  it("keeps the newer complete review when a held preflight returns partial checks", async () => {
    const server = fakeBoardServer();
    const { user, panel } = await openReview(server);
    const scope = within(panel);
    const preflight = deferred();
    const reviewPath = `/api/decisions/${CARD}/merge-review`;
    server.holdNextReview(preflight.promise);
    try {
      await user.click(button(panel, "Merge"));
      await waitFor(() =>
        expect(server.requests().filter((path) => path === reviewPath)).toHaveLength(2),
      );

      server.updateReview({ checks: [{ name: "New complete check", state: "passed" }] });
      await act(async () => {
        server.emit("decision.diff_comment_created", { decisionId: CARD }, THREAD);
      });
      await scope.findByText("New complete check: passed");

      server.queueReviewResponses({ checksPartial: true, checks: [] });
      await act(async () => preflight.resolve());
      expect(
        await scope.findByText(
          "Some checks are now unavailable. Review the updated checks and choose again.",
        ),
      ).toBeTruthy();
      expect(scope.getByText("New complete check: passed")).toBeTruthy();
      expect(scope.queryByText("Partial: Some GitHub checks could not be read.")).toBeNull();
      expect(answerRequests(server)).toEqual([]);

      await user.click(button(panel, "Merge"));
      await waitFor(() => expect(answerRequests(server)).toHaveLength(1));
    } finally {
      preflight.resolve();
    }
  });

  it("shows partial checks again if a complete review arrived during preflight", async () => {
    const server = fakeBoardServer();
    server.queueReviewResponses({ checksPartial: true });
    const { user, panel } = await openReview(server);
    const scope = within(panel);
    const warning = "Partial: Some GitHub checks could not be read.";
    expect(scope.getByText(warning)).toBeTruthy();

    const preflight = deferred();
    const reviewPath = `/api/decisions/${CARD}/merge-review`;
    server.holdNextReview(preflight.promise);
    try {
      await user.click(button(panel, "Merge"));
      await waitFor(() =>
        expect(server.requests().filter((path) => path === reviewPath)).toHaveLength(2),
      );

      server.updateReview({ checks: [{ name: "New complete check", state: "passed" }] });
      await act(async () => {
        server.emit("decision.diff_comment_created", { decisionId: CARD }, THREAD);
      });
      await scope.findByText("New complete check: passed");
      expect(scope.queryByText(warning)).toBeNull();

      server.updateReview({ checksPartial: true, checks: [] });
      await act(async () => preflight.resolve());
      expect(await scope.findByText(warning)).toBeTruthy();
      expect(scope.getByText("No checks were read.")).toBeTruthy();
      expect(answerRequests(server)).toEqual([]);

      await user.click(button(panel, "Merge"));
      await waitFor(() => expect(answerRequests(server)).toHaveLength(1));
    } finally {
      preflight.resolve();
    }
  });

  it.each([false, true])(
    "posts on the first choice when check completeness is unchanged (partial: %s)",
    async (partial) => {
      const server = fakeBoardServer();
      if (partial) server.updateReview({ checksPartial: true });
      const { user, panel } = await openReview(server);
      expect(
        within(panel).queryByText("Partial: Some GitHub checks could not be read.") !== null,
      ).toBe(partial);

      await user.click(button(panel, "Merge"));
      await waitFor(() => expect(answerRequests(server)).toHaveLength(1));
      expect(answerRequests(server)[0]?.body).toBe('{"chosen":0}');
    },
  );

  it("stops before posting when head changed and shows the newly read revision", async () => {
    const server = fakeBoardServer();
    const { user, panel } = await openReview(server);
    server.updateReview({ currentHeadSha: movedHead, headChanged: true, mergeable: false });
    const merge = within(panel).getByRole("button", { name: "Merge" }) as HTMLButtonElement;
    await user.click(merge);
    expect(await within(panel).findByText(/Read the review again/)).toBeTruthy();
    expect(server.requests().some((url) => url.endsWith("/answer"))).toBe(false);
    await user.click(within(panel).getByRole("button", { name: "Refresh review" }));
    expect(await within(panel).findByText(movedHead)).toBeTruthy();
    expect(merge.disabled).toBe(true);
  });

  function answerRequests(server: ReturnType<typeof fakeBoardServer>) {
    return server.fetchImpl.mock.calls
      .filter(([path]) => String(path).endsWith("/answer"))
      .map(([, init]) => ({
        body: init?.body,
        key: new Headers(init?.headers).get("Idempotency-Key"),
      }));
  }

  function button(panel: HTMLElement, name: string): HTMLButtonElement {
    return within(panel).getByRole("button", { name }) as HTMLButtonElement;
  }

  it("does not persist or dispatch an approval interrupted during preflight", async () => {
    const server = fakeBoardServer();
    const { user, panel } = await openReview(server);
    const held = deferred();
    server.holdNextReview(held.promise);
    const reads = server.requests().length;
    try {
      await user.click(button(panel, "Merge"));
      await waitFor(() =>
        expect(server.requests().slice(reads)).toContain(`/api/decisions/${CARD}/merge-review`),
      );
      expect(button(panel, "Merge").disabled && button(panel, "Wait").disabled).toBe(true);
      expect(Object.keys(sessionStorage).some((key) => key.startsWith("cow.merge-answer:"))).toBe(
        false,
      );
      cleanup();
      await act(async () => held.resolve());
      expect(answerRequests(server)).toHaveLength(0);
      const reopened = (await openReview(server)).panel;
      expect(button(reopened, "Merge").disabled || button(reopened, "Wait").disabled).toBe(false);
      expect(within(reopened).queryByText(/Confirmation needed/)).toBeNull();
    } finally {
      held.resolve();
    }
  });

  it("keeps a lost reply locked across a reload, then retries a freshly verified open card with the same key", async () => {
    const server = fakeBoardServer();
    server.loseAnswer();
    const { user, panel } = await openReview(server);
    await user.click(button(panel, "Merge"));
    expect(await within(panel).findByText(/Confirmation needed/)).toBeTruthy();
    const [first] = answerRequests(server);
    expect(first).toEqual({ body: '{"chosen":0}', key: expect.any(String) });
    cleanup();

    // A new API instance with the same tab storage must see the unresolved attempt.
    const reopened = await openReview(server);
    expect(await within(reopened.panel).findByText(/Confirmation needed/)).toBeTruthy();
    expect(
      button(reopened.panel, "Merge").disabled && button(reopened.panel, "Wait").disabled,
    ).toBe(true);
    await reopened.user.click(button(reopened.panel, "Refresh review"));
    await waitFor(() => expect(button(reopened.panel, "Merge").disabled).toBe(false));
    expect(server.fetchImpl).toHaveBeenCalledWith(
      `/api/threads/${THREAD}`,
      expect.objectContaining({ method: "GET", cache: "no-store" }),
    );
    expect(answerRequests(server)).toHaveLength(1);
    await reopened.user.click(button(reopened.panel, "Merge"));
    expect(await within(reopened.panel).findByText("Card status: answered")).toBeTruthy();
    expect(answerRequests(server)).toEqual([first, first]);
  });

  it("cannot recover a submission still in flight after navigating away and back", async () => {
    const server = fakeBoardServer();
    const held = deferred();
    server.loseAnswer();
    server.holdAnswer(held.promise);
    const { user, panel } = await openReview(server);

    try {
      await user.click(button(panel, "Merge"));
      await waitFor(() => expect(answerRequests(server)).toHaveLength(1));
      await user.click(screen.getByRole("button", { name: "Project chat" }));
      await user.click(screen.getByRole("button", { name: "Board" }));
      expect(await screen.findByRole("heading", { name: /Write the first draft/ })).toBeTruthy();
      await user.click(await screen.findByRole("button", { name: "Review merge" }));
      const reopened = screen.getByRole("region", { name: "Merge review" });
      await within(reopened).findByText("Test suite: passed");
      await user.click(button(reopened, "Refresh review"));
      expect(button(reopened, "Merge").disabled && button(reopened, "Wait").disabled).toBe(true);
      expect(server.fetchImpl.mock.calls.some(([, init]) => init?.cache === "no-store")).toBe(
        false,
      );
      expect(answerRequests(server)).toHaveLength(1);
      await act(async () => held.resolve());
      await user.click(button(reopened, "Refresh review"));
      await waitFor(() => expect(button(reopened, "Merge").disabled).toBe(false));
    } finally {
      held.resolve();
    }
  });

  it("uses a new key when an unlocked recovery sends a different choice", async () => {
    const server = fakeBoardServer();
    server.loseAnswer();
    const { user, panel } = await openReview(server);
    await user.click(button(panel, "Merge"));
    expect(await within(panel).findByText(/Confirmation needed/)).toBeTruthy();
    await user.click(button(panel, "Refresh review"));
    await waitFor(() => expect(button(panel, "Wait").disabled).toBe(false));
    await user.click(button(panel, "Wait"));
    expect(await within(panel).findByText("Card status: answered")).toBeTruthy();
    const [first, second] = answerRequests(server);
    expect(second).toMatchObject({ body: '{"chosen":1}', key: expect.any(String) });
    expect(second?.key).not.toBe(first?.key);
  });

  it("does not unlock an answer recorded before its reply was lost", async () => {
    const server = fakeBoardServer();
    server.loseAnswer(true);
    const { user, panel } = await openReview(server);
    await user.click(button(panel, "Merge"));
    expect(await within(panel).findByText("Card status: answered")).toBeTruthy();
    await user.click(button(panel, "Refresh review"));
    await waitFor(() =>
      expect(server.fetchImpl).toHaveBeenCalledWith(
        `/api/threads/${THREAD}`,
        expect.objectContaining({ method: "GET", cache: "no-store" }),
      ),
    );
    expect(button(panel, "Merge").disabled && button(panel, "Wait").disabled).toBe(true);
    await user.click(button(panel, "Merge"));
    await user.click(button(panel, "Wait"));
    expect(answerRequests(server)).toHaveLength(1);
  });

  it("does not unlock when the authoritative card read fails", async () => {
    const server = fakeBoardServer();
    server.loseAnswer();
    server.failRecoveryRead();
    const { user, panel } = await openReview(server);
    await user.click(button(panel, "Merge"));
    expect(await within(panel).findByText(/Confirmation needed/)).toBeTruthy();
    await user.click(button(panel, "Refresh review"));
    expect(await within(panel).findByText(/Could not verify the current card/)).toBeTruthy();
    expect(button(panel, "Merge").disabled && button(panel, "Wait").disabled).toBe(true);
    expect(answerRequests(server)).toHaveLength(1);
  });

  it("keeps a server reconciliation flag locked", async () => {
    const server = fakeBoardServer();
    server.updateReview({ reconciliationRequired: true, mergeable: false });
    const { user, panel } = await openReview(server);
    expect(await within(panel).findByText(/Confirmation needed/)).toBeTruthy();
    await user.click(within(panel).getByRole("button", { name: "Merge" }));
    expect(server.requests().some((url) => url.endsWith("/answer"))).toBe(false);
  });

  it.each([
    { label: "merged", outcome: "merged", loseReply: false },
    { label: "not merged", outcome: "not_merged", loseReply: true },
  ])(
    "records $label without submitting an approval, even on a lost response",
    async ({ label, outcome, loseReply }) => {
      const server = fakeBoardServer();
      const { user, panel } = await openReview(server, true, loseReply);
      expect(button(panel, "Merge").disabled && button(panel, "Wait").disabled).toBe(true);
      await user.click(button(panel, `Host checked: ${label}`));
      expect(
        await within(panel).findByText(
          `Owner checked the host: ${label}. Recording this did not run a merge.`,
        ),
      ).toBeTruthy();
      expect(
        server.fetchImpl.mock.calls.filter(([path]) => String(path).endsWith("/host-outcome")),
      ).toEqual([
        [
          `/api/decisions/${CARD}/host-outcome`,
          expect.objectContaining({
            method: "POST",
            body: JSON.stringify({ hostOutcome: outcome }),
          }),
        ],
      ]);
      expect(answerRequests(server)).toHaveLength(0);
      expect(within(panel).queryByRole("button", { name: /Host checked:/ })).toBeNull();
    },
  );

  it("shows no change or verified correction from host recheck without resending an approval", async () => {
    const server = fakeBoardServer();
    const { user, panel } = await openReview(server, true);
    await user.click(button(panel, "Host checked: not merged"));
    const recheck = await within(panel).findByRole("button", { name: "Recheck host outcome" });
    await user.click(recheck);
    expect(await within(panel).findByText(/The record is unchanged/)).toBeTruthy();
    server.confirmLateHostMerge();
    await user.click(recheck);
    expect(
      await within(panel).findByText(/Host confirmed the approved revision was merged/),
    ).toBeTruthy();
    expect(within(panel).queryByRole("button", { name: "Recheck host outcome" })).toBeNull();
    expect(button(panel, "Merge").disabled).toBe(true);
    expect(answerRequests(server)).toHaveLength(0);
  });

  it("closes only the panel and sends the nonexecuting choice for Wait", async () => {
    const server = fakeBoardServer();
    const { user, panel } = await openReview(server);
    await user.click(within(panel).getByRole("button", { name: "Close" }));
    expect(server.requests().some((url) => url.endsWith("/answer"))).toBe(false);
    await user.click(screen.getByRole("button", { name: "Review merge" }));
    const reopened = screen.getByRole("region", { name: "Merge review" });
    await user.click(within(reopened).getByRole("button", { name: "Wait" }));
    expect(server.fetchImpl).toHaveBeenCalledWith(
      `/api/decisions/${CARD}/answer`,
      expect.objectContaining({ method: "POST", body: '{"chosen":1}' }),
    );
  });
});
