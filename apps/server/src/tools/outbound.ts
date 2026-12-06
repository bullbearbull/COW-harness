import { checkBoundary, checkSecrets, type OutboundKind } from "@cow-harness/policy";
import type { Board, ChangeMeta, ProjectRow } from "../board.js";
import type { EventLog } from "../events/log.js";
import { boundaryConfig } from "../settings.js";
import { ToolFailure } from "./errors.js";

/** P5 and P6 for text headed to the repository host. */
export function checkOutbound(
  board: Board,
  log: EventLog,
  row: ProjectRow,
  text: string,
  kind: OutboundKind,
  meta: ChangeMeta,
): void {
  const secrets = checkSecrets(text);
  if (!secrets.ok) throw ToolFailure.fromDenial(secrets.denial);
  const boundary = checkBoundary(text, kind, boundaryConfig(row, board.listActors("human")));
  recordBoundaryCheck(log, row, kind, boundary, meta);
  if (!boundary.ok) throw ToolFailure.fromDenial(boundary.denial);
}

/** Record a boundary result without logging the inspected content. */
export function recordBoundaryCheck(
  log: EventLog,
  row: ProjectRow,
  kind: OutboundKind,
  boundary: Pick<ReturnType<typeof checkBoundary>, "ok" | "nameCoverage">,
  meta: ChangeMeta,
): void {
  log.append({
    projectId: row.id,
    threadId: meta.threadId,
    type: "policy.boundary_checked",
    actor: meta.actor,
    trust: meta.trust,
    payload: { kind, ok: boundary.ok, nameCoverage: boundary.nameCoverage },
    causedBy: meta.causedBy,
  });
}
