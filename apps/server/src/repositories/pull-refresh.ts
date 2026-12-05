import { GitSha } from "@cow-harness/protocol";
import type { Board, ChangeMeta, IssuePullRow, IssueRow, ProjectRow } from "../board.js";
import type { Clock } from "../clock.js";
import type { EventLog } from "../events/log.js";
import type { RepoHost } from "../ports.js";
import { projectSettings } from "../settings.js";
import { notFound, ToolFailure } from "../tools/errors.js";
import { assertProjectBase, updateLinkedIssue } from "./tools.js";

const REFRESH_COOLDOWN_MS = 60_000;

type HostStatus = Awaited<ReturnType<RepoHost["pullRequestStatus"]>>;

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
  const visible = new Map(board.listLinks(issueId).map((link) => [link.url, link]));
  return board.listIssuePulls(issueId).flatMap((pull) => {
    const link = visible.get(pull.url);
    return pull.repo === repo && link?.kind === "pull_request" && link.relation === pull.relation
      ? [{ pull, link }]
      : [];
  });
}

export function refreshablePullLinkIds(board: Board, issue: IssueRow, project: ProjectRow) {
  const repo = projectSettings(project).repo;
  return new Set(
    repo === undefined ? [] : activePulls(board, issue.id, repo).map(({ link }) => link.id),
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

  return async (projectId: string, issueId: string, personId: string) => {
    const scope = () =>
      issuePullRefreshScope(board, (id) => requireMember(id, personId), projectId, issueId);
    const { project } = scope();
    const settings = projectSettings(project);
    if (settings.repo === undefined) return { checkedAt: null };
    const repo = settings.repo;
    const started = activePulls(board, issueId, repo);
    if (started.length === 0) return { checkedAt: null };

    let flight = flights.get(issueId);
    if (flight === undefined) {
      const snapshot = JSON.stringify(started);
      const dates = started.map(({ link }) => {
        const at = link.externalState?.checkedAt;
        return typeof at === "string" ? Date.parse(at) : Number.NaN;
      });
      const oldest = Math.min(...dates);
      const since = clock.now() - oldest;
      if (since >= 0 && since < REFRESH_COOLDOWN_MS)
        return { checkedAt: new Date(oldest).toISOString() };

      const run = async () => {
        const statuses: HostStatus[] = [];
        try {
          // Stage all host evidence before any local change. A later failed PR
          // leaves this entire issue's stored link/issue state untouched.
          for (const { pull } of started) {
            const status = await host.pullRequestStatus(repo, pull.pr);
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
        return log.transaction(() => {
          const current = scope();
          const currentSettings = projectSettings(current.project);
          if (
            currentSettings.repo !== repo ||
            currentSettings.baseBranch !== settings.baseBranch ||
            JSON.stringify(activePulls(board, issueId, repo)) !== snapshot
          )
            throw stale();
          const checkedAt = clock.iso();
          const meta: ChangeMeta & { projectId: string } = {
            projectId,
            actor: { kind: "human", id: personId },
            trust: "principal",
            threadId: current.issue.threadId,
          };
          for (const [index, { pull }] of started.entries()) {
            const evidence = statuses[index];
            if (evidence === undefined) throw stale();
            // An earlier PR in the batch can update the issue. Re-read before
            // every application instead of reusing its prior status.
            const issue = board.getIssue(issueId);
            if (issue === undefined) throw notFound("The issue");
            applyLinkedPullStatus(board, host, issue, pull, evidence, meta, checkedAt);
          }
          return { checkedAt };
        });
      };
      flight = run().finally(() => flights.delete(issueId));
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
