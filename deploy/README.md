# Run the server with Compose

This configuration uses the named model catalog. Run it on a server revision
that supports `COW_MODELS` and a catalog name in `COW_COORDINATOR_MODEL`.

1. Copy `deploy/.env.example` to `deploy/.env`. Set the owner token and model
   configuration. Keep the token and provider credentials out of version
   control.
2. From the repository root, run
   `docker compose -f deploy/docker-compose.yml up -d`.
3. Check container status with `docker compose -f deploy/docker-compose.yml ps`
   and verify `curl --fail http://127.0.0.1:8080/api/health` returns
   `{"ok":true}`.
4. View logs with `docker compose -f deploy/docker-compose.yml logs -f server`.

The host port is bound to loopback because the API uses plain HTTP and bearer
tokens. Use a TLS-terminating proxy before exposing it beyond this machine.
The `data` volume holds the SQLite database at `/data/cow.db`. Stop the server
before backing up the volume so the SQLite files are backed up consistently.
