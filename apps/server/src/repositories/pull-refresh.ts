import { GitSha } from "@cow-harness/protocol";
import type { Board, ChangeMeta, IssuePullRow, IssueRow, LinkRow, ProjectRow } from "../board.js";
import type { Clock } from "../clock.js";
import type { EventLog } from "../events/log.js";
import type { RepoHost } from "../ports.js";
import { projectSettings } from "../settings.js";
import { notFound, ToolFailure } from "../tools/errors.js";
import { beginPullObservation } from "./pull-observation.js";
import { assertProjectBase, updateLinkedIssue } from "./tools.js";

const REFRESH_COOLDOWN_MS = 60_000;
const FAILURE_COOLDOWN_MS = 3_000;
const MAX_ACTIVE_REFRESHES = 4;

type HostStatus = Awaited<ReturnType<RepoHost["pullRequestIdentity"]>>;

export function pairedPullHead(
  host: RepoHost,
  repo: string,
  issue: IssueRow,
  status: Pick<HostStatus, "headRef" | "headRepo">,
): boolean {
  return (
    status.headRepo !== null &&
    status.headRef === issue.branch &&
    (host.sameRepositoryName?.(repo, status.headRepo) ?? status.headRepo === repo)
  );
}

/** The same evidence and status-basis rules apply to agent reads and human refreshes. */
export function applyLinkedPullStatus(
  board: Board,
  host: RepoHost,
  issue: IssueRow,
  link: IssuePullRow,
  status: HostStatus,
  meta: ChangeMeta & { projectId: string },
  checkedAt?: string,
) {
  if (checkedAt === undefined && link.headSha === status.headSha && link.state === status.state)
    return;
  const updated = board.linkPull(
    { ...link, state: status.state, headSha: status.headSha },
    meta,
    checkedAt,
  );
  if (link.relation !== "closes" || pairedPullHead(host, link.repo, issue, status)) {
    updateLinkedIssue(board, issue, updated, link, undefined, meta);
  }
}

function issuePullRefreshScope(
  board: Board,
  member: (projectId: string) => ProjectRow,
  projectId: string,
  issueId: string,
) {
  const issue = board.getIssue(issueId);
  if (issue === undefined || issue.projectId !== projectId) throw notFound("The issue");
  try {
    return { issue, project: member(projectId) };
  } catch (error) {
    if (
      error instanceof ToolFailure &&
      (error.error.code === "forbidden" || error.error.code === "not_found")
    ) {
      throw notFound("The issue");
    }
    throw error;
  }
}

function activePulls(board: Board, issueId: string, repo: string) {
  // Handle only repository-backed associations, never parse or follow a
  // user-supplied board URL. Removed/replaced mirrors are not resurrected.
  return board.listIssuePulls(issueId, repo).flatMap((pull) => {
    const link = board.findIssueLink(issueId, pull.url);
    return link?.kind === "pull_request" && link.relation === pull.relation ? [{ pull, link }] : [];
  });
}

export function refreshablePullLinkIds(
  board: Board,
  issue: IssueRow,
  project: ProjectRow,
  page: readonly LinkRow[],
) {
  const repo = projectSettings(project).repo;
  if (repo === undefined) return new Set<string>();
  const candidates = page.filter(
    (link) => link.kind === "pull_request" && link.relation !== "links",
  );
  const pulls = new Map(
    board
      .listIssuePulls(
        issue.id,
        repo,
        candidates.map((link) => link.url),
      )
      .map((pull) => [pull.url, pull.relation]),
  );
  return new Set(
    candidates.filter((link) => pulls.get(link.url) === link.relation).map(({ id }) => id),
  );
}

function stale() {
  return new ToolFailure("conflict", "The linked pull requests changed during refresh. Try again.");
}

export function createIssuePullRefresh({
  board,
  log,
  host,
  clock,
  requireMember,
}: {
  board: Board;
  log: EventLog;
  host: RepoHost;
  clock: Clock;
  requireMember: (projectId: string, personId: string) => ProjectRow;
}) {
  const flights = new Map<string, Promise<{ checkedAt: string | null }>>();
  const successes = new Map<
    string,
    { scope: string; at: number; checkedAt: string; cursor: number }
  >();
  const failures = new Map<string, number>();

  return async (projectId: string, issueId: string, personId: string) => {
    const scope = () =>
      issuePullRefreshScope(board, (id) => requireMember(id, personId), projectId, issueId);
    const { issue, project } = scope();
    const settings = projectSettings(project);
    if (settings.repo === undefined) return { checkedAt: null };
    const repo = settings.repo;
    const started = activePulls(board, issueId, repo);
    if (started.length === 0) return { checkedAt: null };

    let flight = flights.get(issueId);
    if (flight === undefined) {
      const snapshot = JSON.stringify(started);
      const identity = (pulls: ReturnType<typeof activePulls>) =>
        JSON.stringify([
          repo,
          settings.baseBranch,
          pulls.map(({ pull, link }) => [
            pull.pr,
            link.id,
            pull.relation,
            pull.state,
            pull.headSha,
            link.externalState?.state,
            link.externalState?.headSha,
          ]),
        ]);
      const now = clock.now();
      for (const [key, entry] of successes)
        if (now < entry.at || now - entry.at >= REFRESH_COOLDOWN_MS) successes.delete(key);
      for (const [key, failedAt] of failures)
        if (now < failedAt || now - failedAt >= FAILURE_COOLDOWN_MS) failures.delete(key);
      const previous = successes.get(issueId);
      if (
        previous?.scope === identity(started) &&
        !board.pullObservationsChanged(
          issue,
          repo,
          previous.cursor,
          started.map(({ pull }) => pull),
        )
      ) {
        return { checkedAt: previous.checkedAt };
      }
      successes.delete(issueId);
      if (failures.has(issueId))
        throw new ToolFailure(
          "limit",
          "Wait briefly before retrying this pull request refresh.",
          true,
        );
      if (flights.size >= MAX_ACTIVE_REFRESHES)
        throw new ToolFailure(
          "limit",
          "Too many pull request refreshes are running. Try again.",
          true,
        );

      const observations = started.map(({ pull }) =>
        beginPullObservation(board, projectId, repo, pull.pr),
      );
      const run = async () => {
        const statuses: HostStatus[] = [];
        try {
          // Stage all host evidence before any local change. A later failed PR
          // leaves this entire issue's stored link/issue state untouched.
          for (const { pull } of started) {
            const status = await host.pullRequestIdentity(repo, pull.pr);
            if (
              status.number !== pull.pr ||
              !["open", "closed", "merged"].includes(status.state) ||
              !GitSha.safeParse(status.headSha).success
            )
              throw new Error("Unverified PR status.");
            assertProjectBase(project, status.baseRef);
            statuses.push(status);
          }
        } catch {
          throw new ToolFailure(
            "upstream",
            "Linked pull request status could not be verified.",
            true,
          );
        }
        const result = log.transaction(() => {
          const current = scope();
          const currentSettings = projectSettings(current.project);
          if (
            currentSettings.repo !== repo ||
            currentSettings.baseBranch !== settings.baseBranch ||
            JSON.stringify(activePulls(board, issueId, repo)) !== snapshot ||
            observations.some(({ superseded }) => superseded.has(issueId))
          )
            throw stale();
          const checkedAt = clock.iso();
          const meta: ChangeMeta & { projectId: string } = {
            projectId,
            actor: { kind: "human", id: personId },
            trust: "principal",
            threadId: current.issue.threadId,
          };
          const batch = started.map(({ pull }, index) => {
            const evidence = statuses[index];
            if (evidence === undefined) throw stale();
            const closesMerged =
              pull.relation === "closes" &&
              evidence.state === "merged" &&
              pairedPullHead(host, repo, current.issue, evidence);
            return { pull, evidence, closesMerged };
          });
          // A paired merged closes PR takes precedence over any Review move
          // from another PR. The shared status revision check still applies.
          batch.sort((a, b) => Number(b.closesMerged) - Number(a.closesMerged));
          for (const { pull, evidence } of batch) {
            // An earlier PR in the batch can update the issue. Re-read before
            // every application instead of reusing its prior status.
            const issue = board.getIssue(issueId);
            const latest = board.pullLink(issueId, pull.repo, pull.pr);
            if (issue === undefined || latest === undefined) throw stale();
            applyLinkedPullStatus(board, host, issue, latest, evidence, meta, checkedAt);
          }
          return { checkedAt };
        });
        for (const observation of observations) observation.applied(issueId, "refresh");
        successes.set(issueId, {
          scope: identity(activePulls(board, issueId, repo)),
          at: clock.now(),
          checkedAt: result.checkedAt,
          cursor: board.linkChangeCursor(projectId),
        });
        return result;
      };
      flight = run()
        .catch((error: unknown) => {
          failures.set(issueId, clock.now());
          throw error;
        })
        .finally(() => {
          for (const observation of observations) observation.finish();
          flights.delete(issueId);
        });
      flights.set(issueId, flight);
    }
    try {
      return await flight;
    } finally {
      // Coalesced requests never inherit another request's authorization.
      scope();
    }
  };
}
