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
