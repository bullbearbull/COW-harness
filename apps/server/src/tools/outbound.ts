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
  log.append({
    projectId: row.id,
    threadId: meta.threadId,
    type: "policy.boundary_checked",
    actor: meta.actor,
    trust: meta.trust,
    payload: { kind, ok: boundary.ok, nameCoverage: boundary.nameCoverage },
    causedBy: meta.causedBy,
  });
  if (!boundary.ok) throw ToolFailure.fromDenial(boundary.denial);
}
