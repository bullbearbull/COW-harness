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

A committed rotation with a lost response cannot be replayed as a secret
response. Persist only nonsecret operation metadata: project, person,
operation ID, expected old credential ID/version and minted credential
ID/new version. The owner can inspect current generation and recover that
exact rotation with an explicit owner-only action. In one transaction, compare
the affected generation and minted credential against current state, revoke
the undelivered mint, and optionally mint a different credential as a new
version, shown once. Never restore the original credential. A retry of the
original or recovery operation returns only a safe prior outcome or a typed
stale conflict; it cannot revoke, replace or reveal any newer credential.
A repeated lost response can be recovered at its own generation. Audit
and stream-invalidate committed revocations without recording the secret.

## Permission matrix

| Capability | Owner | Member | Nonmember |
| --- | --- | --- | --- |
| Discover project and read permitted board/history/inbox/SSE | Yes | Scoped | No |
| Edit ordinary issues, labels/relations, comments, board documents and assignments | Yes | Scoped | No |
| Read the minimal project readiness boolean | Yes | Scoped | No |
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

Keep existing `GET /api/setup/status` and its configuration payload owner-only.
Add a scoped, non-cacheable member readiness response whose payload is only
`{ "ready": true }` or `{ "ready": false }`. Use the same server-side
readiness predicate as the owner experience, without exposing checks,
identities, connection state, URLs, models, providers or reasons. Today
`SetupGate` calls `ApiClient.setupStatus`, and `App` passes
`setup?.nextStep === null` to `BoardView`, which gates issue creation.
Route member sessions through scoped readiness instead: enter the board
without running the owner wizard, pass the authorized readiness boolean to
the create control, and display a generic notice to contact the owner when
not ready. Handle failed/revoked reads as access failures, not as a readiness
result. Server authorization still applies to each board operation.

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
| `agents/decision-outbox.ts` owner-directed notice and owner-source recovery check | Keep owner routing for action decisions. If informational member answers are approved, preserve the real author and require the durable credential/membership and current authorization checks below. |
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
from display text or user-specified IDs. In `packages/protocol/src/decisions.ts`,
`GuardedAction` has exactly four variants: `pr.merge`, `branch.delete`,
`preserved_ref.discard` and `message.external`. All four are owner-only at
answer and effect admission, even when the chosen option does not execute the
action. Preserve each existing dedicated path, including local preserved-work
controls. Unknown or malformed actions fail closed; informational cards must
have no action and no executable option. An informational response cannot
authorize a later effect.

Today `engine.answerDecision` records the person and choice, not the original
credential or membership revision. Recovery in `agents/decision-outbox.ts`
checks that the responder is the project owner. Keep that owner path;
if members may answer informational cards, persist a private authorization
record atomically with the accepted answer and outbox event. Bind the original
nonsecret credential ID and monotonic membership revision to the human author,
project, thread, decision/request revision, chosen option and answer event.
Revision changes on removal, re-add or permission edit; it never resets for
the same membership key. Keep this metadata out of public event/review
payloads and never copy the token secret or digest into the answer record.

### Consumer fence and restart

Router enqueue is not authorization: an answer can wait behind another move.
Live delivery and restart recovery must use the same durable consumer fence
when the answer reaches the head of the queue, before starting a model turn.
In one ordered transaction, check current project/card/answer bindings, the
actual author, the original credential ID and active status, the exact
membership revision, and current permission for informational decisions only.
The same transaction records exactly one disposition: start, hold or
terminal refusal. Serialize membership and credential changes and card
changes (including withdrawal) with this transaction. A start commits only
if authorization, card binding and the card's eligible answer state still
match at commit. A prior revocation or card withdrawal cannot be bypassed
by a stale read or queue entry.

An unstarted answer from the current revision proceeds if still authorized.
A revision mismatch (including removal followed by re-add), an unresolved
binding, or a transient authorization lookup failure holds without dispatch;
a definitive denial after the revision/binding checks (such as a revoked
credential or no current informational permission) records a deduplicated
terminal refusal. Retry only a hold caused by a transient lookup failure:
on recovery or the next consumer fence attempt, rerun the entire check
under a bounded retry policy; on exhaustion leave it for owner resolution.
Revision/binding holds and terminal refusals go to owner resolution, not
automatic retry. A replacement credential or role change never resumes the
answer. These member admission and delivery dispositions do not apply to
owner answers. Keep the existing owner path, including answers marked
processed as `legacy_before_outbox`; do not resend or relabel them as
confirmed delivered.

The existing Router resets the agent-chain counter when preparing a
principal wake. For decision answers, keep that reset owner-only:
accepting, queuing, holding or refusing a member answer does not reset it.
Any future member reset requires explicit permission and scope and a check
at authorized consumer commit, never a pre-acceptance reset.

A committed start is an admission boundary, not proof of delivery. On
restart, handle an existing start before attempting a new authorization
decision for that answer: if no completion is recorded, record interrupted
(delivery uncertain) without resending. A later revocation cannot reclassify
it as never sent. A live model failure after start records a distinct
failed disposition (`decision.answer_processed`, reason `failed`); partial
tool effects may already exist. Both failed and interrupted require
outcome reconciliation before replacement or any explicitly authorized
new attempt, never automatic resend. Keep completed dispositions
unchanged. If a live turn ends but terminal persistence fails after
bounded retries, keep the observed outcome for records-only reconciliation.
When storage recovers in the same process, check that the same attempt still
owns the start and that no terminal outcome exists, then conditionally
record exactly one terminal outcome. Never rerun the model turn; if
ownership or outcome cannot be established, show the case to the owner for
resolution. Check owner authority separately for external-effect execution
and preserve existing reconciliation and pinned-revision protections.

### Accepted answers, visibility and owner resolution

Today acceptance marks the card answered, appends decision memory, and
moves a blocked thread to working when no open cards remain. Holding or
refusing delivery does not undo those writes. For member answers only,
record a separate durable delivery disposition keyed to the accepted answer
event and project it in
the card, thread history, decision memory and operating UI. Distinguish
accepted and queued, held (not delivered), refused (not delivered),
started (pending completion), interrupted (delivery uncertain), failed
(delivery uncertain; possible partial effects), and confirmed delivered.
For member answers, require recorded successful completion for confirmed
delivery; the original choice, card, memory row, thread or start marker is
not proof. Existing owner choices, including `legacy_before_outbox`, remain
effective under the existing owner path without replay or a new delivery
classification.
Worker and Orchestrator must not receive an unconfirmed member choice as
an operative instruction via history, card or memory, including in moves
already ahead of the answer or in any other turn. Only the answer's own
authorized, fenced turn receives its bound choice as the direct input.
Any explanatory projection of queued, held, refused, started,
interrupted or failed choices is non-actionable. Audit retains the
original choice and author.

On an active thread, a required member decision remains a blocker until
delivery is confirmed or an explicit owner resolution closes it without
adopting the choice; a replacement card remains a blocker until resolved.
Queued or started delivery, transient holds (including between retries),
terminal refusals and uncertain outcomes do not release the blocker. Every
thread-state writer, including thread messages, decision tools and owner
resolution, uses this same durable rule rather than the presence of an
open card; it cannot reopen closed threads or undo unrelated progress. The owner resolves held
or refused answers explicitly: retire the stale answer/card, then either
close the decision without adopting that choice or issue a fresh card
revision that asks for a newly authorized answer. Record the owner's
resolution and reconcile card and thread state together: on an active
thread, block if a required decision remains unresolved or a replacement
awaits an answer; resume only when no other blocker remains. Compare the
expected card revision, disposition and current thread state before
committing so that resolution cannot overwrite newer progress. Do not edit
the old memory row, impersonate the member, adopt the old answer silently,
or replay it as the owner; append a resolution linked to the original
author and answer. Reconcile an interrupted or failed answer before
issuing a fresh question; do not replay it automatically.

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
   projections and revocation-safe SSE. Add scoped readiness and update
   `ApiClient`, `SetupGate`, `App` and `BoardView` so member board access does
   not depend on owner setup details. Test ready/not-ready, stale session,
   backlog, live write, idle heartbeat and reconnect.
3. Decision, Worker and Orchestrator permission separation; durable effect
   revalidation with replay/removal/role-change coverage. Update
   `02-architecture.md` trust/actor boundaries, `03-protocol.md` decisions and
   effect approvals, and `05-board.md` §5 membership and board roles.
4. Dedicated Members & Permissions UI, credential delivery/rotation and
   migration/rollback operator docs. Update `07-stack.md` setup/migrations,
   `09-environment.md` bootstrap and credential handling, and the design
   index in `README.md`. After enabling member answers, downgrade only to a
   version that understands their delivery dispositions. A downgrade to an
   older owner-only version requires every member answer to be confirmed
   delivered or explicitly resolved by the owner without adopting its choice,
   with the audit records preserved. Add a rollback preflight that refuses
   the downgrade while any member answer is queued, held, started or uncertain.
   Roll out after owner regressions, isolation tests, and the authorization/event review all pass.

### Proposed contract and storage work

- Add a private, migration-backed member answer authorization record with
  exact answer-event binding and ordered start/hold/refusal dispositions;
  cover queued work, revocation races, removed/re-added and stale-revision
  cases, and restart after start without completion. Add owner resolution
  records and card, thread, history and memory projections with tests
  separating accepted from delivered. No public decision envelope change
  is needed for the proposed internal binding.
- Add token generation and a nonsecret rotation/recovery operation record
  with compare-and-swap; test lost responses, exact recovery, repeated
  recovery and stale requests after another successful rotation.
- Add the member readiness REST contract and the owner-only rotation recovery
  contract; document the decision policy against the existing four
  `GuardedAction` variants. This design does not change protocol v5 or
  include migration or application code.
