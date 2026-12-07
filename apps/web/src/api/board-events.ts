import type { EventLogLine } from "@cow-harness/protocol";

export type BoardScope =
  | "issues"
  | "teams"
  | "inbox"
  | `issues:${string}`
  | `${"issue" | "labels" | "comments" | "relations" | "links" | "sessions" | "activities" | "sessionUsage" | "decisions"}:${string}`;

export type BoardRevision = (scope: BoardScope) => number;

function field(value: unknown, key: string): unknown {
  return typeof value === "object" && value !== null && Object.hasOwn(value, key)
    ? (value as Record<string, unknown>)[key]
    : undefined;
}

function scoped(
  type:
    | "issue"
    | "labels"
    | "comments"
    | "relations"
    | "links"
    | "sessions"
    | "activities"
    | "sessionUsage"
    | "decisions",
  id: unknown,
): BoardScope[] {
  return typeof id === "string" && id !== "" ? [`${type}:${id}`] : [];
}

function issueLists(teamIds: readonly unknown[]): BoardScope[] {
  const teams = [
    ...new Set(teamIds.filter((id): id is string => typeof id === "string" && id !== "")),
  ];
  return teams.length === 0
    ? ["issues"]
    : ["issues:all", ...teams.map((id): BoardScope => `issues:${id}`)];
}

/** Only invalidate queries whose server resources can change for this event. */
export function boardScopes(event: EventLogLine): BoardScope[] {
  const { type, thread, payload } = event;
  const issue = field(payload, "issueId") ?? field(field(payload, "issue"), "id");
  const session = field(payload, "sessionId") ?? field(field(payload, "activity"), "sessionId");
  switch (type) {
    case "issue.created":
      return [...issueLists([field(field(payload, "issue"), "teamId")]), ...scoped("issue", issue)];
    case "issue.updated": {
      const teamChange = field(field(payload, "changes"), "teamId");
      return [
        ...issueLists([
          field(payload, "teamId"),
          field(teamChange, "from"),
          field(teamChange, "to"),
        ]),
        ...scoped("issue", issue),
        "inbox",
      ];
    }
    case "issue.labels_set":
      // This event carries only the new labels. A removed label may affect any cached filter.
      return ["issues", ...scoped("issue", issue)];
    case "issue.relation_added":
    case "issue.relation_removed":
      return [
        ...new Set([
          ...scoped("relations", issue),
          ...scoped("relations", field(payload, "relatedId")),
        ]),
      ];
    case "issue.team_created":
    case "issue.team_statuses_updated":
      return ["teams"];
    case "issue.label_created":
      return scoped("labels", field(payload, "teamId"));
    case "issue.mentions_recorded":
    case "session.mention_linked":
      return ["inbox"];
    case "issue.pull_open_reconciled":
      return field(payload, "legacyNonDraft") === true ? scoped("links", issue) : [];
    case "comment.created":
    case "comment.edited":
      return scoped("comments", issue);
    case "model.turn":
      return scoped("sessionUsage", field(field(payload, "refs"), "sessionId"));
    case "activity.created":
      if ((field(payload, "ephemeral") ?? field(field(payload, "activity"), "ephemeral")) === true)
        return [];
      return [
        ...scoped("activities", session),
        ...(field(field(payload, "activity"), "type") === "elicitation" ||
        field(payload, "type") === "elicitation"
          ? ["inbox" as const]
          : []),
      ];
    case "session.action_completed":
      return scoped("activities", session);
    case "session.stale":
      // Staleness is projected on read without a separate stored session update.
      return scoped("sessions", issue);
    case "session.created":
    case "session.updated":
    case "session.finalized":
    case "session.wake_blocked":
      return [...scoped("sessions", issue), "inbox"];
    default:
      if (type.startsWith("link.") || type === "issue.pull_linked") {
        return [...scoped("links", issue), ...scoped("decisions", thread)];
      }
      if (type.startsWith("decision.") || type.startsWith("message.decision.")) {
        return [...scoped("decisions", thread), "inbox"];
      }
      return [];
  }
}
