# Project membership and permissions

Design only, against main at `7b3a67c`. The current deployment is owner-only:
`main.ts` supplies one human bearer, and the project row has `ownerId` but no
member roster. Board §5 assumes members that the server cannot yet authenticate.
Keep the existing owner bootstrap and preserve its behavior on upgrade.

## Login and persistence

- **Shared project bearer:** simple, but cannot attribute edits or revoke one
  person. Reject.
- **OIDC/SSO:** good identity lifecycle and MFA, but needs deployment-specific
  issuer and account-binding configuration. Defer; a future provider must map
  to the same stable human IDs without using email as authorization.
- **Individual project bearer (recommended):** the owner provisions a human
  membership and creates a short-lived enrollment credential or delivers the
  final token once over a trusted channel. Reuse the existing HTTPS bearer
  login; prefer memory-only storage for members. No token in URLs, logs,
  events, exports, analytics, or subsequent GET responses.

Keep `project.ownerId` as the sole owner authority. Add
`project_member(projectId, personId, role, createdAt, revokedAt, revision)`
with a compound primary key and foreign keys to project and human actor.
Start with `member`, optionally `viewer` if approved below; do not allow a
membership row or bearer to grant ownership. Grant minimal necessary profile
data to fellow members for assignment; reserve access-management metadata for
the owner. Keep deactivated rows and historical actor IDs for attribution.

Use separate `project_member_token(tokenId, projectId, personId, digest,
createdAt, expiresAt, revokedAt)` rows tied to the membership, indexed by
token ID and membership. Generate at least 256 bits of CSPRNG secret; use a
public random token ID for lookup and compare the stored SHA-256 digest of the
high-entropy secret in constant time. Store only the digest, not the
credential; examples of nonsecret identifiers are `project_demo`,
`person_demo` and `token_demo`. Use TLS, bounded input and rate limits.
Never look up authorization by digest alone: require credential class,
active token, matching project, current human membership and current role.
Members see only projects for which their presented credential is scoped,
even if the same human is authorized elsewhere. Keep owner and MCP read
bearer audiences distinct from project-member credentials; member credentials
must not implicitly authenticate to MCP or Runner.

Issue/rotate/revoke through dedicated owner-only Members & Permissions
settings. Rotation returns the replacement secret once and revokes the
previous credential atomically; removal invalidates all its credentials;
re-adding a person requires new credentials. Audit actor, project, operation,
role changes and nonsecret token ID only. Manage writes transactionally;
authorize against current state before effects or replay of stored receipts.
A later additive migration must preserve all existing owners and history,
create no implicit members, and require no change to the bootstrap bearer.

## Permission matrix

| Capability | Owner | Member | Nonmember |
| --- | --- | --- | --- |
| Discover project and read permitted board/history/inbox/SSE | Yes | Scoped | No |
| Edit ordinary issues, labels/relations, comments, board documents and assignments | Yes | Scoped | No |
| Manage project configuration, teams/status definitions, models/provider accounts, budgets or role visibility | Yes | No | No |
| Invite/remove people, change roles, issue/revoke credentials | Yes | No | No |
| Submit merge outcome corrections, approve merge, discard/retire preserved refs | Yes | No | No |
| Answer ordinary informational decisions | Yes | If approved | No |
| Start cost-incurring agent execution or approve other external effects | Yes | No by default | No |

Board edits remain subject to existing object lifecycle, author and
idempotency constraints. Treat thread reads, comments and model wakes
separately: allow ordinary posts only if they do not implicitly acquire
execution capability. Expose only board-safe fields in REST/history/SSE;
configuration, audit-only events, provider detail and sensitive diagnostics
stay owner-only. A member-originated post may suggest action to the owning
Orchestrator; routing is not execution permission.

## Inventory at the pinned revision

Paths below are relative to `apps/server/src`. Centralize permission decisions,
but pass the authenticated credential and the trusted resource's project,
never a client-supplied author or scope alone.

| Current location and behavior | Implementation treatment |
| --- | --- |
| `main.ts` bootstrap existing owner and API `tokens`; `api/app.ts` static bearer matching; `api/mcp.ts` gate | Keep owner bootstrap/identity checks. Add scoped member auth without widening MCP, Runner, or setup recovery. |
| `engine.ts` `listProjectsFor`, `requireMember`, `threadFor`; `board.ts` `listOwnedProjectSummaries` | Separate owner query, scoped discovery and permission-specific resource admission. Do not globally loosen `requireMember` before classifying its callers. |
| `api/board.ts` project/team/issue/comment/link/document/session lookups; `checkIssueRefs` recognizes owner as sole assignee; `api/team-statuses.ts` | Convert ordinary board paths to scoped membership; validate assignees against active human roster with current generic member-not-found behavior. Keep team creation/status definitions owner-only; distinguish host refresh from local link edits. |
| `api/threads.ts`, `api/inbox.ts`, `api/memory.ts`, and `api/usage.ts` inherit owner gate | Classify thread lifecycle and posts by side effects. Scope inbox to recipient, memory to approved redacted projection, and usage/errors to owner; do not widen these by inheritance. |
| `api/app.ts` thread cursor uses direct `ownerId`; event stream checks only initial membership | Replace cursor owner comparison with scoped read, retaining opaque history errors; enforce current access and event projection as below. |
| `api/setup.ts` repository-protection/direct owner test, setup status owner lookup, owner/repository writes via `requireMember`; `engine.ts` owner-only config methods | Explicit owner policy on setup, repository, models/groups/assignments and provider save/refresh; preserve route-specific missing behavior, including refresh's direct owner-mismatch 404. Recheck before awaited host reads or setting commits. |
| `api/app.ts` project chat/thread messages/review/answer and role-budget routes; `api/merge-line-comments.ts`; `engine.ts` project chat, thread, delegation, decision entry points | Separate viewing, commenting, waking, budget visibility, host calls and effect approval. Keep read/review history accurately scoped and reserve host mutation to authorized owner paths. |
| `board.ts` `recordMergeHostOutcome`, `canRecheckMergeHostOutcome`, `mergeHostRecheckTarget` | Retain explicit owner-only guards and affordances. Verify again at the actual merge/outcome/reconciliation boundary. |
| `workers/preserved-refs.ts` `list` and `#requireOwner` across requests, answers, execution and retirement; `board.ts` `protectsPreservedRefFromClosedCleanup` | Do not broaden preservation controls or accept a member's decision as an owner retention instruction. Project a safe listing without controls for members only if board policy allows the fields. |
| `tools/board-post.ts` dispatch allows owner humans and owning Orchestrator; `agents/scheduler.ts` `#diffCommentTarget` admits owner-origin review wakes | Keep execution owner-gated initially; allow normal member posts and preserve Orchestrator's existing exact-thread guard. Gate any eventual member wake separately and check on delayed dispatch. |
| `agents/decision-outbox.ts` owner-derived recipient and owner-source recovery check | Keep owner for action decisions; if ordinary member answers are added, validate the stored actor, project, card/choice/thread and allowed permission at recovery. Never promote the member to owner identity. |
| `board/mentions.ts` owner-only human matching; `workers/budgets.ts` owner recipient; `tools/handlers.ts`, `workers/finalize.ts`, `board/data.ts` owner-derived identity/fallback | Use active project roster for human mentions, budget notifications stay owner-only, and retain audit/system identities where intentional. Remove actor fallback from member entry points: attribute actual author, keep existing trusted service identity separate. |

Compatibility: preserve existing per-route lookup/error order and error codes.
A genuinely missing resource remains 404. Examples of intentional opaque
404s are cursor history (before cursor validation), protected setup
repository and provider refresh; legacy root thread reads keep their
existing distinction for a known inaccessible project. Existing explicit
forbidden cases stay 403 (e.g. known project membership denial, known
owner-only merge outcome denial); invalid/missing/revoked bearer is 401.
Do not return project/member existence information through new roster
endpoints to unscoped viewers. Never let an idempotency hit bypass current
authorization. Verify each route with owner, same-project member, revoked
credential, other-project member and absent resource.

## Open streams and outstanding effects

An SSE connection is scoped to the presented credential, person, project
and permission revision. Authorize before cursor validation, subscribe to a
post-commit invalidation signal, then check again before history replay.
Recheck token and permission at each batch/frame and idle heartbeat, and
cancel immediately on relevant invalidation (with bounded fresh checks
covering missed signals and multiple processes). Abort and detach listeners
on revoke, removal, expiry or permission revision change; no new frames after
authorization loss is observed, except bytes already handed to the network
cannot be recalled. On reconnect, require full authorization again;
`Last-Event-ID` is a resume point, not authority. Restrict event fields
identically on replay and live delivery; skip restricted events without
revealing their payload, and preserve valid resume semantics across skips.
UI must clear project-scoped state on denial/change of credential; hiding a
control is not authorization.

Parse the server-stored decision action and bind approvals to the exact
project/thread/issue, card revision and option; permission is not inferred
from display text or user-specified IDs. Current typed actions are
`pr.merge` and `preserved_ref.discard`. Classify the whole card owner-only
if any option executes an external effect, including non-merge actions;
unknown action types fail closed. Informational responses cannot be
reinterpreted as authorization for a later effect. Check authority at answer
receipt, durable outbox/replay and execution admission. If access changes
before dispatch, hold or withdraw unstarted work; do not retry ambiguous
in-flight effects or pretend to revoke completed ones. Keep reconciliation
and pinned-revision protections.

Trust is provenance, not capability. Authenticated direct human text keeps
`principal` with its real author and project at creation. Worker and
Orchestrator see it only through existing project/thread context and redaction
rules, with author/role distinguishable from the owner. Quotes, relays and
external tool output retain their own trust labels; mentions are not delegation
or approval. Historical provenance is not rewritten on revocation. Any
action based on old context must still satisfy current actor/effect policy.

## Decisions requiring owner approval

| Decision | Recommendation |
| --- | --- |
| First login mechanism | Start with individual scoped revocable bearer; defer SSO. |
| Roles and direct member workflow | Start owner/member only; allow normal board writes, not team/status configuration or cost-incurring dispatch. Add viewer or a narrowly budgeted wake capability only if requested. |
| Decision answers | Allow same-project members to answer informational cards; reserve every external-action card, including non-merge, for owner. |
| Read visibility beyond the board | Include same-project board-safe history/review and personal inbox; keep configuration, budgets and diagnostic details owner-only. Expand memory or review detail only after field-level review. |

## Implementation PRs

1. Additive schema, membership/credential service, bootstrap compatibility,
   scoped auth and route authorization/error tests. Keep member issuance off
   until explicit owner-only checks and streaming projections are in place.
2. Board reads/writes, active assignee/mention roster, inbox/history field
   projections and revocation-safe SSE. Test race cases at backlog, live
   write, idle heartbeat and reconnect.
3. Decision, Worker and Orchestrator permission separation; durable effect
   revalidation with replay/removal/role-change coverage. Update
   `02-architecture.md` trust/actor boundaries, `03-protocol.md` decisions and
   effect approvals, and `05-board.md` §5 membership and board roles.
4. Dedicated Members & Permissions UI, credential delivery/rotation and
   migration/rollback operator docs. Update `07-stack.md` setup/migrations,
   `09-environment.md` bootstrap and credential handling, and the design
   index in `README.md`. Roll out after owner regressions, isolation tests,
   and the authorization/event review all pass.
