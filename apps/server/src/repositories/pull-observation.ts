import type { Board } from "../board.js";

const byBoard = new WeakMap<Board, Map<string, Set<PullObservation>>>();

/** Track only overlapping reads. A committed result fences older reads, not vice versa. */
export function beginPullObservation(board: Board, projectId: string, repo: string, pr: number) {
  let scopes = byBoard.get(board);
  if (scopes === undefined) {
    scopes = new Map();
    byBoard.set(board, scopes);
  }
  const key = JSON.stringify([projectId, repo, pr]);
  let active = scopes.get(key);
  if (active === undefined) {
    active = new Set();
    scopes.set(key, active);
  }
  const observation: PullObservation = {
    superseded: new Set(),
    refreshed: new Set(),
    relationEdited: new Set(),
    refreshChanged: new Set(),
    applied(issueId, source) {
      for (const older of active) {
        if (older === observation) break;
        older.superseded.add(issueId);
        if (source === "relationEdit") older.relationEdited.add(issueId);
        if (source === "refresh" || source === "refreshChanged") {
          older.refreshed.add(issueId);
          if (source === "refreshChanged") older.refreshChanged.add(issueId);
        }
      }
    },
    finish() {
      active.delete(observation);
      if (active.size === 0) scopes.delete(key);
    },
  };
  active.add(observation);
  return observation;
}

interface PullObservation {
  superseded: Set<string>;
  /** Links may edit the relation after a check-only refresh, but keep its evidence. */
  refreshed: Set<string>;
  relationEdited: Set<string>;
  /** Sticky for the life of a read, even if an overlapping refresh restored the old values. */
  refreshChanged: Set<string>;
  applied(issueId: string, source?: "refresh" | "refreshChanged" | "relationEdit"): void;
  finish(): void;
}
