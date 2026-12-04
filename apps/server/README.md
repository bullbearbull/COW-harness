# COW server

Back up the database before upgrading. If a rollback is needed, stop the upgraded server and restore the
previous server image together with the pre-upgrade database backup; do not open the upgraded database
with the older server. Confirm that no Worker finalization is incomplete before downgrading. Restoring the
backup removes later decision receipts, external-effect evidence, and Worker publication records from the
database; it does not undo PRs, pushes, or delivered messages. Before resuming work that can have an external
effect, reconcile PRs and branch heads with the repository host and verify delivered messages in the affected
channels. Do not retry an uncertain effect merely because its receipt is absent from the restored database.

On restart, read Workers that may have entered their runner workspace stay fenced while cleanup is retried.
For a deployment that supplies a Worker gateway:

1. After creating the Engine and wiring its authenticated Runner client, call
   `engine.registerRecoveredReadStop(handler)` in the server integration. Do so as part of startup.
2. The handler must use authenticated Runner transport and confirm that the exact session and issue
   have stopped (or were authoritatively verified absent). Honor its abort signal and reject on
   unknown state, timeout, or a failed stop. Do not report success simply because a request was sent.
3. Without a handler, or when the Runner cannot confirm the stop, inspect the session activity and
   restore authenticated Runner access before retrying. The slot stays held until recovery is
   confirmed; do not clear the pending marker by hand.

The stock server entry point does not wire a Worker gateway and rejects all Worker starts.

Before restoring a backup, stop and clean up runner processes and workspaces from post-backup read Workers that the restored DB may no longer record.
