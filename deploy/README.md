# Run the server and runner with Compose

1. Copy `deploy/.env.example` to `deploy/.env`. Set the named model catalog
   (`COW_MODELS`, `COW_COORDINATOR_MODEL`) and three distinct tokens:
   `COW_OWNER_TOKEN` for the UI/API, `COW_RUNNER_TOKEN` for full runner access,
   and `COW_RUNNER_READ_TOKEN` for guarded reads. Generate each independently
   with `openssl rand -hex 32`. Keep values and provider credentials out of
   version control. Compose enables plaintext for the default isolated
   `http://runner:8788` link with no published runner port. When using a trusted
   HTTPS runner endpoint, set `COW_RUNNER_URL` to that endpoint and use the
   [custom runner override](#connect-a-custom-runner).
2. From the repository root, run
   `docker compose --env-file deploy/.env -f deploy/docker-compose.yml up -d`.
   Or run `docker compose up -d` from `deploy/`. Compose reads `.env` for token
   interpolation; the runner does not receive the file as its environment.
3. Open `http://127.0.0.1:8080/`. The UI and API share this port. Leave the API
   address blank in the connection form to use the same origin.
4. Check both services with
   `docker compose --env-file deploy/.env -f deploy/docker-compose.yml ps`.
   The server's `/api/health` and the runner's `/v1/health` are independent
   liveness checks. The server also probes the runner with a two-second
   limit at startup. Under `runner` in `/api/health`, `ready` reports the
   startup probe and whether the runner advertises guarded detached reads.
   `unavailable` reports a bounded failure reason without blocking server
   startup. This public probe does not test the runner token. The `web`
   field reports `api_only` if the built UI is missing or cannot be read.
   There is no runner port on the host.

   A server HTTP 200 means the API is alive, not that Worker dispatch is
   ready. Send `GET /api/health` to the server without an authentication
   header and check the top-level `workerDispatch` field:

   - `paused`: dispatch was paused by configuration.
   - `waiting_runner`: the dispatch runner gateway is not ready.
   - `recovering`: dispatch recovery or the reservation scan has not finished,
     including time spent waiting to retry a failed scan.
   - `ready`: the dispatch gateway is ready and both recovery checks are complete.
   - `closed`: the dispatch engine is shutting down or has closed.

   Check for `workerDispatch: "ready"` before treating the service as ready
   to dispatch Worker jobs. This snapshot does not start recovery or probe
   the runner and does not guarantee that a particular job can run.

## Dedicated sandbox launcher preview

The opt-in sandbox profile starts a standalone launcher. Workers still run
commands inside the existing Runner; they do not use this launcher yet. Run
every service of this deployment on a dedicated Docker Engine. Do not use a
daily Docker Desktop socket, share this engine with other workloads, or mount
host folders into it. An attacker who compromises the launcher can control the
entire selected engine, including other containers, volumes and data, and any
host paths shared with that engine. Socket-mount restrictions such as Enhanced
Container Isolation are not bypassed or supported by this profile.

On macOS, use a separate Colima profile (0.10 or later). Start it with no host
mounts and no automatic context selection:

```sh
colima start --profile cow-sandbox --runtime docker --mount=none --activate=false --edit
```

Pass `--mount=none` **every time** this profile starts. Do not rely on
`mounts: []` in the profile file: a start without the flag can restore the
default host home share. After each start, check guest mounts and run the
strict smoke check below before launching workloads:

```sh
colima ssh --profile cow-sandbox -- findmnt -o TARGET,SOURCE,FSTYPE
```

Set the Docker daemon label in the profile's configuration before starting:

```yaml
docker:
  labels:
    - "dev.cow-harness.sandbox-engine=dedicated"
```

For Linux, configure the same Docker daemon label on a dedicated VM or host.
Use a current patched Docker Engine that supports API v1.44. Confirm the label
with `docker --context <dedicated-context> info`. The launcher checks it at
startup and before accepting jobs. A label is not a substitute for physically
separating the engine and removing host folder shares.

Set `COW_DOCKER_SOCKET` explicitly to the socket path as seen by the selected
daemon, not its forwarded client socket on the Mac. On Colima, check
`/var/run/docker.sock` and its numeric group inside the guest. Set
`COW_DOCKER_SOCKET_GID` to that group if it differs from the default of 0. Do
not weaken socket permissions if the non-root launcher cannot connect.

From the deployment directory, start it with the explicitly selected context:

```sh
export COW_DOCKER_SOCKET=/var/run/docker.sock # Verify inside the dedicated engine host.
docker --context <dedicated-context> compose --profile sandbox up --build -d
```

Only the launcher receives the Docker socket. The sandbox image is built by
Compose, and the launcher uses its checked local ID without pulling images at
job runtime. The two archive streams and each output tail have limits, but the
per-job named volume has no total size quota. Use a dedicated VM disk with a
suitable capacity limit. The launcher journal keeps up to 4,096 job records
including deleted-job tombstones; exhaustion blocks new jobs rather than
forgetting delivery identities. Keep the journal volume across launcher
restarts; deleting it is not a routine reset.

The private job API takes a lowercase UUID v4 generation, matched exactly
by the `x-cow-generation` header. Journals with the older numeric generation
format are not accepted on startup. Job state responses include `started`,
which is true once the launcher records the Engine start intent, not a
guarantee that the command ran. The working directory is relative to
`/workspace`, with a 1,024-byte UTF-8 limit. Root `.` is allowed; other
paths cannot contain empty, dot, parent, or case-insensitive `.git`
components, control characters, or backslashes.

Run the synthetic smoke checks in a separate Compose project:

```sh
./deploy/test-sandbox.sh --require-docker --context <dedicated-context>
```

The smoke command reads the current commit, not an uncommitted worktree or the
real deployment environment file. An unavailable Docker Engine or Unix socket
is not a passing isolation test.

## Browser security and the owner token

The bundled UI and API send a same-origin Content Security Policy,
`X-Content-Type-Options: nosniff`, and `Referrer-Policy: no-referrer`.
The production UI loads scripts and styles from separate same-origin assets
and connects to the API and its event stream on that origin. Keep these
headers when proxying the service, and do not add inline scripts or styles.

Choose a token storage mode on the connection screen:

- **Remember in this tab (이 탭에 기억)** is the default. When browser storage
  is available, the UI saves the connection and bearer token in this tab's
  `sessionStorage`. Reloading the tab restores the connection. Closing the
  tab ends its page session; a new tab normally requires connecting again.
  If browser storage is unavailable, the token stays in memory instead.
- **Memory only (메모리에만)** clears any saved connection and keeps the token
  only in the current page's memory. Reloading or closing the tab requires
  connecting again. Prefer this mode on shared computers.

Disconnect to clear the saved connection. The security headers limit browser
capabilities but do not hide a token in `sessionStorage` from scripts running
on the same origin.

## Read-only MCP

| Variable | Default | Behavior |
| --- | --- | --- |
| `COW_MCP` | Off | Set to `1` for the authenticated `POST /mcp` board read endpoint. |
| `COW_MCP_READ_TOKEN` | Unset | Optional secret, 24–4096 URL-safe characters (letters, digits, `-_.~`), no whitespace, distinct from `COW_OWNER_TOKEN`; recognized only when MCP is enabled. |

Give MCP clients the read-only token, not the owner token. The read token only
works for discovery and the board read tools on enabled MCP, with the owner's
project scope. It cannot use REST, SSE, or the UI. The owner token remains
compatible with MCP. MCP supports only revision
2026-07-28; legacy clients that use `initialize` are not supported.
Clients that send an `Origin` header must be same-origin on the local HTTP
listener. Native clients may omit `Origin`, but still need a bearer token.
Keep the listener private and terminate TLS for remote access. The server
rate-limits tool calls to 120 per authenticated token per process per minute;
a `429` response includes `Retry-After`. This counter is separate from the
MCP protocol: there are no sessions, and every request authenticates and
validates its metadata independently.

## Subscription plan cautions

Subscription presets are unavailable by default. A subscription or tool
compatibility does not authorize direct calls from this server. Confirm the
provider's terms and permission for your use; responsibility for use rests
with the operator. Use pay-as-you-go for unattended or production workloads.

- [Z.AI subscription terms](https://docs.z.ai/legal-agreement/subscription-terms)
  require “a separate written agreement” for direct use outside supported tools.
- [QwenCloud's policy](https://docs.qwencloud.com/token-plan/token-plan-permissions-and-usage)
  excludes “automation scripts, custom application backends” and non-interactive batches.
- [StepFun's agreement](https://platform.stepfun.ai/docs/en/step-plan/paid-service-agreement#3-use-of-the-services)
  permits methods it “support[s] or explicitly state[s] as compatible”; confirm your setup.
- The [MiniMax M Plan FAQ](https://platform.minimax.io/docs/m-plan/faq) says
  “Pay-as-you-go is recommended for production use.”

Only after obtaining the applicable permission, add the specific base preset
ID to the server-only `COW_PLAN_PRESETS_ENABLED` allowlist and set that
preset's dedicated credential environment variable. For example, use
`COW_PLAN_PRESETS_ENABLED=zai-coding-plan,minimax-m-plan` in `deploy/.env` and
recreate the server container to load the change. Use base IDs only; unknown
IDs or empty entries in a non-empty list prevent startup. This setting is not
permission from the provider. Do not reuse, share or paste a key into
`COW_MODELS`, the database, or source control. No request falls back to
PAYGO when the plan is denied or exhausted. COW cannot validate the billing
class of a key: a newly issued Z.AI Standard key can incur PAYGO charges even
at the Coding Plan address. Confirm the dedicated Coding Plan key under
[Z.AI key management](https://docs.z.ai/devpack/notice/api-key-management).
`pnpm --filter @cow-harness/server plans:check` prints the public,
offline [adapter matrix](../docs/design/08-model-adapters.md#구독-플랜-사용-시-주의).

Before upgrading, check whether a custom adapter in `COW_MODELS` uses any
reserved plan credential environment name: `ZAI_CODING_PLAN_API_KEY`,
`QWENCLOUD_TOKEN_PLAN_API_KEY`, `STEPFUN_PLAN_API_KEY`, or
`MINIMAX_M_PLAN_API_KEY`. The server will refuse to start if a custom adapter
references one of them. Move the custom adapter's credential to a different
server environment variable, update its `apiKeyEnv` in `COW_MODELS`, and
recreate the server container.

## Container hardening

The server and runner both run as `USER node`, drop all Linux capabilities,
and set `no-new-privileges:true` so processes cannot gain privileges at
exec. Package installation and creation of node-owned data directories happen
at image build time; neither runtime command needs root. Existing mounted
data must be writable by the container's `node` user; fix volume permissions
from the host if necessary rather than running either service as root.

The server allows at most 128 tasks (processes and threads) for the API,
database access, and health checks. The runner allows 512 tasks because it
also needs headroom for concurrent Git and other child processes. Both are
starting limits, not measured capacity guarantees.

Run the runner under an init process to reap orphaned Git children. Keep
`init: true` in normal Compose deployments and use `docker run --init`
when running the container directly. If Node is PID 1, the runner warns once
and refuses new bundle imports and exports, including seeds and checkpoints,
with `bundle_init_required`. The separate [offline recovery](../docs/design/09-environment.md#쓰기-작업공간-복구)
override (`init: false`, `restart: "no"`) is a one-time run: it does not open
HTTP and exits after preserving the old journal and writing a receipt for the
verified empty journal. Confirm successful exit, remove the override, and
start normal Compose (`init: true`) on the same volume and host boot. Keep
exclusive use of that volume throughout. The normal runner verifies and
consumes the receipt once before allowing bundles; missing, changed, or
unverified evidence leaves writes blocked. Never edit or copy a receipt or
journal to bypass recovery.

A read-only root filesystem and memory/CPU limits are candidates for a
separate deployment change after runtime testing. Keep the server's
`/data` writable for SQLite and its sidecar files. Keep
`/runner-data/workspaces` writable for the runner's workspaces and
persistent generation records (`.runner-generations` under that root).
When using a runner version with the durable process journal, keep
`/runner-data/workspaces/.runner-processes/` writable on that same volume.
Do not put either record directory on tmpfs. Plan writable `/tmp` tmpfs mounts
for both services and verify scratch paths during a container smoke test.
These filesystem and resource limits are not enabled by this configuration.

[Runner execution scope and isolation limits](../docs/design/02-architecture.md#러너-실행-범위와-격리-한계)

## Network and repository access

The server keeps its default network for provider access and publishes only
`127.0.0.1:8080`. The runner joins only the internal `runner-link` network and
runs as a non-root user. The server and runner have separate volumes. The
runner's `COW_RUNNER_ROOT=/runner-data/workspaces` is a writable subdirectory
of its named volume. For a fresh deployment, mount a writable parent and let
the runner create that subdirectory and its journal. A pre-existing root with
no journal cannot establish process absence. The runner receives no provider credentials or repository
tokens; the full and read-only runner tokens are its only secrets.

The internal endpoint `COW_RUNNER_URL=http://runner:8788` sends runner
bearer tokens and request bodies (which can include repository contents) in
plaintext over the isolated Compose network. Never let them cross an
untrusted network. With explicit opt-in, plaintext is limited to loopback,
single-label hosts, and private IP literals; use HTTPS for any other host.
By default, Compose gives the server the bundled runner's full credential for
the fixed URL `http://runner:8788`. Use the custom runner override to configure
a different endpoint without exposing the bundled credential to the server.
A standalone server uses an explicitly configured `COW_RUNNER_TOKEN` instead.
Both services get the same distinct `COW_RUNNER_READ_TOKEN`; that credential
permits only guarded reads, and health does not require a credential.
Compose sets `COW_RUNNER_ALLOW_PRIVATE_NETWORK=1` on both sides and defaults
the server's `COW_RUNNER_ALLOW_PLAINTEXT_TRAFFIC` to `1` for the isolated
`http://runner:8788` link only. The custom runner override defaults plaintext
to off (the runner itself does not terminate TLS).
Outside Compose, plaintext defaults to off. Configure the runner URL and
read token together to enable guarded reads. A URL without a read
token leaves runner reads disabled with `missing_read_credential` in health.
Omit the URL and the read token for intentional standalone operation. Prefer HTTPS for a remote link.
Keep both ports off public interfaces unless a corresponding access design
has been approved. For the UI/API, use a TLS-terminating proxy before exposing
the loopback service beyond its host.

To select a repository host, set `COW_REPO_HOST=github` or `local-git` and
`COW_REPO_OWNER` and `COW_REPO_NAME` for a single repository. GitHub needs
`COW_GITHUB_TOKEN` in the server environment only. It accepts an optional
HTTPS `COW_GITHUB_API_URL` without embedded credentials. For branch deletion on a custom GitHub host, set HTTPS `COW_GITHUB_GRAPHQL_URL` if the API URL does not use the standard `/api/v3` suffix. Local Git needs an
absolute `COW_LOCAL_GIT_DIR` pointing to a mounted Git directory inside the
server; use a read-only mount. This mode cannot publish branches, delete
branches, or open or merge pull requests. Omitting `COW_REPO_HOST` leaves the
repository host disconnected. A new project receives the configured repository
name; startup does not change an existing project's repository. For an existing
project with no repository, connect it in First-run setup or call the
owner-only `PUT /api/projects/:projectId/setup/repository` with `repo` and
`baseBranch`. The configured host verifies the branch and the server records
its current head before guarded reads can work. This setup record is not a
permanent pin; the Worker still resolves the branch at run time. If outstanding
repository operations block the change, resolve those before reconnecting.

A read-only Worker can use a clean detached checkout that a trusted operator
has already provisioned at `$COW_RUNNER_ROOT/issues/<issueId>/work`, with the
runner home at `$COW_RUNNER_ROOT/issues/<issueId>/home`. It must match
the branch head returned by the repository host, and must have no changes,
untracked files, or ignored files. Prepare it before dispatch. A guarded
read is rejected while a runner command or its tracked process group is
alive or the group cannot be verified. Guarded Git subprocesses are timed out
so a stalled Git operation releases the issue queue. Keep the runner exclusive to the engine and trusted provisioner,
and do not make administrative changes while an issue is being read. The adapter never creates, resets, or
removes that checkout. It admits no command, commit, or file-write tools.
The runner HTTP API does not clone, fetch, or push. The server uses the
runner's full-token bundle routes for verified writes and recovery.
On server restart, the engine closes only sessions recorded as belonging to its
ephemeral read runtime. Older or unverified reservations are left untouched.
`COW_WORKER_WRITES` defaults to on when unset. An explicit `1` enables it,
`0` or an empty value disables it, and other values are invalid. Starting a
write Worker still requires the existing full runner credential (distinct
from the read token), a verified checkout source, a persistent database,
and a runner that supports cancelable preparation, exact session ownership,
independent process verification, and bundle finalization.
Setting `COW_WORKER_WRITES=0` stops new writes. It does not remove the
full runner credential from the server or reduce the credential's permissions.
Base Compose still passes the bundled full credential for recovery and cleanup.
If you use the bundled runner and have no write work to recover, append a
local, server-only Compose override after `deploy/docker-compose.yml`:

```yaml
services:
  server:
    environment:
      COW_WORKER_WRITES: "0"
      COW_RUNNER_TOKEN: ""
```

The explicit empty value overrides the server's base token and its
`.env` entry. Do not change the bundled runner service's token or the
separate read-only token. For a custom runner, use the custom runner override
instead and leave `COW_SERVER_RUNNER_TOKEN` empty or unset only when there
is no write work to recover.
Verified results are retained on the server without host publication.
Checkpoint tools are separately opt-in: add `inspect_checkpoint` and/or
`apply_checkpoint` to the intended write Worker's saved role tools. Neither
the default role nor existing `git_diff` or `git_commit` permissions grant
them. They are available only for that session's verified retained checkpoints.
Write Workers currently require the complete Git history to fit within a
64 MiB self-contained bundle. If the export exceeds that limit, the exact
head stays locked in the runner for operator review.

Prefer prebuilt or offline inputs. If outbound access is approved, use a
separate, restricted egress network or proxy in a deployment override rather
than changing the default internal link.

The server's `data` volume holds SQLite at `/data/cow.db`. Stop the server
before backing up that volume so the SQLite files are consistent. Stop the
runner before backing up workspace files.

### Recover an unconfirmed PR opening

If Setup blocks changes to the repository or base branch because a PR opening
is unconfirmed, leave the repository settings and claim intact. A lost create
response is not evidence that no PR was opened. For a pending request from
before draft-only creation, the server still uses the earlier matching rules:
a uniquely matching open PR on the recorded head can resolve the claim even
when the host reports it as non-draft. COW labels that result and linked PR
card as non-draft from a pre-upgrade request. New requests require confirmed
draft status: matching head SHA, base, title, and body do not distinguish a
promoted draft from a separately opened PR. For these new requests:

1. The project owner must independently identify the original PR on the host
   using its creation and review history and the original COW request. Do not
   infer authorship solely from matching metadata, and never edit another PR
   to match the request. If the PR cannot be verified or is already merged,
   leave the claim unresolved and escalate rather than guessing.
2. If that verified PR is ready for review, use GitHub’s
   [Convert to draft](https://docs.github.com/en/pull-requests/how-tos/create-pull-requests/changing-the-stage-of-a-pull-request)
   action.
   If it is closed and unmerged, reopen that same PR first if the host permits.
   Its head SHA, head branch/repository, base, title and body must still match
   the original request. Do not reset the branch or edit the PR to force a match.
3. From the original COW thread, retry the same `pr_open` request with the same
   input and idempotency key, if one was supplied. The upgraded server reads
   the existing open draft and records it without sending another create.
   Confirm the returned PR number and draft status before retrying the Setup
   change. If the host does not permit recovery or COW still cannot confirm
   the result, keep the fence and raise the case for manual review. Do not
   delete or edit claim rows.

## Connect a custom runner

Run from the repository root with both Compose files, in this order:

```sh
docker compose --env-file deploy/.env -f deploy/docker-compose.yml \
  -f deploy/docker-compose.custom-runner.yml up -d
```

Use the same file pair for subsequent Compose commands. The base file alone
fixes the URL and credential to the bundled runner. Before contacting a
Runner, startup rejects a custom URL or nonempty custom credential supplied
without the override. Compose interpolation cannot select a credential based on the value
of the URL. The explicit override keeps the bundled default unchanged and
overrides the server's environment entry even when the custom token is unset
or empty. The bundled runner retains its own full credential.

Set `COW_SERVER_RUNNER_TOKEN` in `deploy/.env` to the custom runner's own full
credential for writes or recovery. Leave it empty or unset only if no write
work needs recovery and the server should not have full runner access.

### Before restarting during an upgrade

If write work is pending on a custom runner, set
`COW_SERVER_RUNNER_TOKEN` in `deploy/.env` to that same runner's full
credential before restarting the upgraded server with the override above.
Custom runners have the same full-credential recovery requirement as the
bundled runner, even with `COW_WORKER_WRITES=0`. Without that credential,
the startup write client cannot recover interrupted preparation; the server
preserves it and warns without printing the address or credentials. Restore
the same runner and credential before retrying recovery.

New interrupted preparations are bound to a fingerprint of the configured
endpoint and full credential. A matching fingerprint is configuration evidence,
not proof of a physical runner instance. Assign a distinct URL or a new dedicated
full credential when replacing a runner or its workspace volume. Do not repoint
the existing endpoint/credential pair to different storage. While recovering work,
keep the original endpoint, credential, and workspace volume. Legacy preparations
without this binding stay locked on a bare absence response; recovery can still
reconcile positive evidence for the exact issue, session, and generation.
If an old server stopped after sealing a preparation but before recording the
response, use the upgraded Runner on the original volume and keep its full
credential configured. Recovery can verify an existing seal for the exact issue
and session, including its generation when previously selected. It also checks
that processes have stopped and the preparation marker is gone. A bare absence
response or inconclusive evidence leaves the reservation locked. If only the new
verification route is unsupported, the old Runner can retry a previously
selected exact generation on the original configuration. Its absent-state check
accepts only an already saved matching seal; there is no generationless fallback.
Do not create a seal as proof of a prior retirement or edit the database to unlock it.

### Emergency rotation of a compromised full Runner token

1. Stop the affected Runner immediately to revoke the compromised token. A
   running Runner reads its token at startup, so editing `.env` or pausing
   dispatch does not revoke it. Never restore the compromised token. Stop new
   work and independently verify the original Runner volume and the exact
   previously selected preparation generation for the project, issue and
   session. An unchanged URL is not a volume check.
2. With Compose, recreate the affected Runner container with the replacement full
   credential, retaining the original workspace volume. Do not remove the volume.
   Configure the server with the replacement credential and start it with
   `COW_PAUSE_WORKER_DISPATCH=1`. Use the project
   owner's bearer to POST to `/api/projects/:projectId/runner-handoffs`. The body
   takes `issueId`, `sessionId`, `generation` and `sameVolumeConfirmed: true`.
   Set the confirmation only after the independent volume check. Do not include
   tokens, fingerprints, or storage paths in the body or operational logs.
3. HTTP 201 means the one-use approval is stored, not that the branch is unlocked.
   After a 201, restart the upgraded server with the same verified replacement
   configuration and original volume, keeping dispatch paused. Startup consumes
   the approval and records the discard together only after confirming both the
   stored approval and the Runner seal, including process and marker absence.

   If the response is lost or unclear, including a conflict after a retry,
   restart under those same conditions before sending another approval request.
   If startup leaves the branch locked, recheck the volume and selected
   generation, then submit the same approval request once. This retry cannot
   create a duplicate: if the original approval is already stored, the server
   returns 409 before querying the Runner and changes nothing. There is no
   separate approval lookup, so use this single retry to check. A 201 means
   there was no stored matching approval and this request stored one; restart
   again as described above. If it returns 409, keep the branch locked
   and dispatch paused; check the Runner, original volume, generation, and
   process and marker status. A 409 does not distinguish an existing approval
   from a scope mismatch or missing Runner evidence, and an existing approval
   can cause a 409 before the Runner is queried. Do not repeat the request
   blindly. If the Runner check is restored, restart with the same verified
   configuration so startup can recheck any stored approval.

   If the replacement credential is revoked before recovery, repeat these
   steps and approve again under the newest credential. Startup cannot consume
   the earlier approval under a different credential. Upgrading from the previous
   approval format also requires a new approval before recovery.
4. If the selection or seal is missing, the Runner cannot verify it, or any
   identity changed, leave the branch locked. The recovery endpoint cannot prove
   physical volume identity by itself, mint a seal or use the old Runner fallback.
   Resume dispatch only after verifying recovery; do not edit the database.

## Roll back an upgrade

Roll back the Compose files and overrides together with the matching server image.
Do not start an older image under the newer base Compose file alone when using a
custom runner. The older image does not recognize the missing-override guard and
can otherwise switch to the bundled runner. Verify the effective runner endpoint
and the file pair before starting the server. Compose interpolation alone cannot
require the override only for non-bundled URLs while preserving the bundled
default.

Starting with this release, Worker writes default to on; set `COW_WORKER_WRITES=0` to keep them off.

Before upgrading, stop the server and take a consistent backup of its SQLite
volume. Keep the backup and record the corresponding server image version.
An older server refuses to open a database with a schema version newer than it
supports. Finishing or canceling Worker sessions does not change that. Recent
migrations include:

| Schema | What changes |
| --- | --- |
| v22 → v23 | Adds the decision-memory evidence index. |
| v23 → v24 | Records resume generations and checkpoints, request snapshots and references, and model requests and attempts. |
| v24 → v25 | Records read Worker ownership and execution receipts. |
| v25 → v26 | Records read recovery batches and approval tickets. |
| v26 → v27 | Records model request boundaries, one-time recovery sends, and usage evidence. |
| v27 → v28 | Records project budget stops and the budget usage ledger. |
| v28 → v29 | Records budget stop phases and per-session holds. |
| v29 → v30 | Preserves session holds independently of the active project stop and adds a private resume audit table. |

When opening a v28 database, the newer server ensures that its budget usage
table and index exist before advancing to v29. No manual schema repair is needed
for this earlier v28 build difference.

To roll back across any of these migrations, stop the upgraded server and
restore the consistent pre-upgrade SQLite backup with the matching server image
before restarting. Do not downgrade the schema in place or open the upgraded
database with the old image. Restoring the backup loses database writes made
after it was taken; follow the reconciliation guidance below for effects outside
the database. To roll back from v30 to v29, restore the pre-v30 backup and its
matching v29 server image together; never remove hold records to downgrade.

A schema-compatible database can still contain Worker publication-hold records
that an older server cannot read. A pending redacted result can have a
marker-only proposal in `worker_finish`; older recovery code may reject it
and leave the associated branch locked. When rolling back to an image that
does not support these records, restore the matching pre-upgrade database
backup and server image together. Do not remove the hold marker, alter the
finish row, or manually release the branch to make it readable by the old
image; these records prevent unverified publication.

Before a code-only rollback that retains the database, stop the upgraded server
and wait for it to exit. Run this check from the upgraded checkout with Node.js 24
or newer against the actual stopped SQLite database:

```sh
node scripts/check-server-redaction-rollback.mjs /path/to/stopped/cow.db
```

A pending result hold, an unresolved Worker write preparation with a recorded
Runner owner fingerprint, or an unreadable check blocks an image-only rollback
using the same database. A prepared event, a terminal status alone, or a
retirement selection does not confirm cleanup. Finalization needs a private
receipt confirming the original Runner for that preparation, or a verified
discard. If an older record has neither:

- **Not yet finalized:** Reconcile the preparation using the upgraded server and
  the original Runner. Stop the server, then run the check again on its database.
- **Already finalized:** Re-running cleanup cannot add the missing receipt.
  Restore the matching pre-upgrade database and server image together.

Do not edit the database to clear a hold. This read-only check prints no
database values and does not replace the other rollback checks below.

After rolling back, reload any browser tabs that were already open before
retrying a write. Before reloading, copy any unsent text you want to keep,
such as a new issue's title and description or an unsaved message or edit,
because those drafts live only in the open tab. An older server may ignore
the `Idempotency-Key` header, so retrying from a stale tab can duplicate a
chat message, a decision answer, or a board write. Check the existing result
before retrying. If a code-only rollback retains the upgraded database, an older
server may return 409 for a review comment retry with a newer `h1:` receipt,
even when that comment is already saved.

Before a code-only rollback retaining this SQLite database, resolve every
pending PR-open claim using the upgraded server. It records a draft-mode
input hash that older code does not recognize. Stop the upgraded server and
wait for exit, then check the stopped database read-only:

```sh
sqlite3 -readonly /path/to/cow.db "SELECT project_id, attempt, expected_head
FROM external_effect WHERE key LIKE 'pull-open:%' AND result IS NULL;"
```

The query must succeed and return zero rows before starting the older server.
This check covers all projects, including older claims with no project ID.
If it reports any rows, postpone rollback, restart only the upgraded server,
and follow the PR recovery procedure above. Stop it and repeat the check.
Do not clear claims in SQLite just to pass. If an unresolved case cannot be
recovered, keep the upgraded server or evaluate a version-matched backup with
the external effects explicitly reconciled.

Zero pending PR-open claims does not guarantee that completed requests are
replayable. Older code may reject a completed request recorded with the new
draft-mode hash, without opening a duplicate PR. When reverting the image,
either restore the version-matched database backup taken immediately before
the upgrade (reconcile external effects first and account for later writes),
or retain a schema-compatible database and accept that completed PR-open
replays can be rejected. In the latter case, inspect the existing PR and do
not submit a new request to compensate for a rejected replay.

During a code-only rollback, an older server may not recognize Worker result
or question wakes for the Orchestrator (`session.worker_completed`,
`session.worker_failed`, `session.worker_question`) or watchdog wakes
(`session.unresponsive`, `session.stale`, `session.run_limit`), including
watchdog events with no thread ID. Before rolling back, stop the upgraded
server and wait for it to exit: Worker results can still enqueue wakes
during shutdown. With the server stopped, check the database and confirm
none of these wakes are queued. Also confirm no queued wake targets a closed
thread, even if the message wake has no thread ID. Postpone the rollback
otherwise.
Unrecognized queued triggers may stay queued without executing; interrupted
running wakes without trusted terminal receipts fail with
`unsupported_trigger_interrupted`. An older server can also mark wakes for
closed threads done; reopening those threads will not restore the wakes.

For a code-only rollback that retains a schema-compatible database, restore the
pre-upgrade database if you need to remove the seeded Explore role and can
discard the intervening database changes. To retain those changes, pause
dispatch, stop the server, and back up SQLite. There is no role-disable API.
After verifying the Explore actor was automatically seeded rather than created
by an operator, use SQLite maintenance on the stopped database to set the
existing `actor.disabled` field to `1` for that exact actor ID, constrained to
`kind = 'worker'` and `handle = 'explore'`. Confirm only the intended row
changed. Keep the row, role ID, assignments and history intact. The disabled
row prevents reseeding and new dispatch when booting a version that seeds
Explore. Do not use this procedure to cancel active sessions or to make an
incompatible database readable.

1. Pause Worker dispatch and stop the upgraded server. Stop and reconcile
   runner-owned processes and workspaces created after the backup; the restored
   database cannot know about them.
2. Reconcile unresolved decision effects and changes since the backup with their
   actual outside outcomes, including PRs, branch pushes, and channel messages.
   Restoring SQLite does not reverse those effects. Do not replay uncertain
   effects without operator confirmation. If preserved-work discards or pending
   replacement reviews need attention, restart only the upgraded API with
   `COW_PAUSE_WORKER_DISPATCH=1` set in its environment **before** starting it.
   This blocks new dispatch while keeping the cleanup API available. Known
   unsent Board dispatch reservations stay queued and can resume when dispatch
   is enabled. A direct `worker_call` that reserved only its session and stopped
   before sending is instead marked as an unstarted error during startup,
   even while paused. Reissue that call after resuming only if non-delivery
   is confirmed. Never automatically resend an ambiguous transmission. Keep
   the existing runner credential for scoped cleanup and set
   `COW_WORKER_WRITES=0` to deny new write Worker starts. The write switch alone
   does not pause dispatch.
   Keep dispatch paused through cleanup. Using that upgraded API, retry or
   retire every outstanding discard and resolve pending replacement reviews
   so superseded approvals are withdrawn. Do not let an older finalizer process the affected workspace or
   ref. Stop the upgraded server again, then run this read-only gate using the
   **upgraded image**, before
   restoring the database or starting any older engine:

   ```sh
   docker compose run --rm --no-deps server node --import tsx src/workers/discard-rollback.ts
   ```

   A nonzero exit blocks rollback. Retirement does not delete any remaining
   files or refs; retain the upgraded vault and workspace for manual recovery.
   Do not reuse the affected post-backup vault or workspace with an older
   finalizer without reconciling it against the restored database.
3. Take a separate consistent backup of the stopped upgraded database and record
   its matching image. Keep it as a recovery point if the rollback fails.
4. Before starting an older runner, stop the current runner and run the
   read-only rollback preflight on the mounted runner root, using this version's
   script: `node scripts/check-runner-journal-rollback.mjs /path/to/runner-root`.
   The check must pass before rollback. Unresolved intents, marked process
   rows, and unverifiable journals fail the check. Reconcile those with the
   current runner before retrying; never remove the journal to make the check
   pass. This does not replace verifying that runner-owned processes stopped.
   After interrupted destination unpack or an unconsumed recovery handoff,
   complete cleanup and normal startup with this runner version or later
   before downgrading. An older runner cannot consume the receipt; its empty
   namespace check also does not verify cleanup of destination temporary packs.
5. Restore the pre-upgrade database backup and matching server image. Do not
   point the previous version at the migrated database.
6. Before starting the older engine, compare decisions and settled effects in
   the separately saved upgraded database with the restored database and the
   actual PR merges, branch pushes, and channel messages. A settled decision
   missing from the restored database may otherwise be sent again. Record each
   verified disposition in the restored database using the supported recovery
   procedure, or verify that no such decisions are missing, before enabling
   the older engine or resuming Workers.
