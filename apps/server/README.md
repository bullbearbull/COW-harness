# COW server

Back up the database before upgrading. If a rollback is needed, stop the upgraded server and restore the
previous server image together with the pre-upgrade database backup; do not open the upgraded database
with the older server. Confirm that no Worker finalization is incomplete before downgrading.

On restart, read Workers that may have entered their runner workspace stay fenced while cleanup is retried.
A deployment must register an authenticated read-stop handler for those sessions to be released; without
one the engine keeps the pending marker instead of treating an unverified stop as success.
