# Run the server and runner with Compose

1. Copy `deploy/.env.example` to `deploy/.env`. Set the named model catalog
   (`COW_MODELS`, `COW_COORDINATOR_MODEL`) and two different tokens:
   `COW_OWNER_TOKEN` for the UI/API and `COW_RUNNER_TOKEN` for the runner. Generate
   each independently with `openssl rand -hex 32`. Keep values and provider
   credentials out of version control.
2. From the repository root, run
   `docker compose --env-file deploy/.env -f deploy/docker-compose.yml up -d`.
   Or run `docker compose up -d` from `deploy/`. Compose reads `.env` for token
   interpolation; the runner does not receive the file as its environment.
3. Open `http://127.0.0.1:8080/`. The UI and API share this port. Leave the API
   address blank in the connection form to use the same origin.
4. Check both services with
   `docker compose --env-file deploy/.env -f deploy/docker-compose.yml ps`.
   The server's `/api/health` and the runner's `/v1/health` are independent
   liveness checks. The runner health endpoint is used inside its container;
   there is no runner port on the host. The server starts after the runner is
   healthy, but an engine-to-runner call is not wired or tested by these checks.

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

## Network and repository access

The server keeps its default network for provider access and publishes only
`127.0.0.1:8080`. The runner joins only the internal `runner-link` network and
runs as a non-root user. The server and runner have separate volumes. The
runner's `COW_RUNNER_ROOT=/runner-data/workspaces` is a writable subdirectory
of its named volume. The runner receives no provider credentials or repository
tokens; its token is the only secret passed to it.

The internal endpoint `COW_RUNNER_URL=http://runner:8788` is plain HTTP. Both
services receive the same `COW_RUNNER_TOKEN`. The server does not yet use these
settings; connector wiring and the owner's decision on internal TLS are
pending. Keep both ports off public interfaces unless a corresponding access
design has been approved. For the UI/API, use a TLS-terminating proxy before
exposing the loopback service beyond its host.

The runner currently initializes a local bare repository and prepares a
worktree only after the requested start commit exists locally. Its HTTP API
does not clone, fetch, push, or accept an inbound bundle. The preparer must
seed the bare repository inside the runner volume, for example from a
trusted local bundle; a runner distribution/transport endpoint is not part of
this package. The intended production flow leaves upstream fetches, credentials
and pushes on the server/engine side. No runner internet route is needed to
initialize or check an already seeded workspace. External downloads during a
project's setup are separate; prefer prebuilt or offline inputs. If outbound
access is approved, use a separate, restricted egress network or proxy in a
deployment override rather than changing the default internal link.

The server's `data` volume holds SQLite at `/data/cow.db`. Stop the server
before backing up that volume so the SQLite files are consistent. Stop the
runner before backing up workspace files.

## Roll back an upgrade

Before upgrading, stop the server and take a consistent backup of its SQLite
volume. Keep the backup and record the corresponding server image version.
Finishing or canceling Worker sessions alone does not make a migrated database
readable by an older server.

1. Stop the upgraded server and pause Worker dispatch.
2. Check the repository host for PRs and branch pushes made since the backup.
   Reconcile those external changes with the project owner before resuming:
   restoring SQLite does not undo pushes or close PRs. Review the actual refs and
   close stale PRs or otherwise reconcile them on the host as appropriate.
3. Restore the pre-upgrade database backup and matching server image. Do not
   point the previous version at the migrated database. Verify the restored
   state and repository links before resuming Workers.
