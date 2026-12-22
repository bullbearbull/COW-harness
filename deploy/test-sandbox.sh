#!/usr/bin/env bash
# Run only on the explicitly selected dedicated test engine.
set -eu
required=no
context=
while [ "$#" -gt 0 ]; do
  case "$1" in
    --require-docker) required=yes; shift ;;
    --context) if [ "$#" -lt 2 ]; then printf 'BLOCKED missing context\n'; exit 2; fi
      context=$2; shift 2 ;;
    *) printf 'BLOCKED invalid argument\n'; exit 2 ;;
  esac
done
missing() {
  if [ "$required" = yes ]; then printf 'BLOCKED %s unavailable\n' "$1"; exit 2; fi
  printf 'SKIP %s unavailable\n' "$1"; exit 0
}
command -v docker >/dev/null 2>&1 || missing Docker
if [ -z "$context" ]; then printf 'BLOCKED explicit context required\n'; exit 2; fi
case "$context" in
  -*|*[!a-zA-Z0-9_.-]*) printf 'BLOCKED invalid context name
'; exit 2 ;;
esac

unset DOCKER_HOST DOCKER_CONTEXT COMPOSE_PROFILES COMPOSE_FILE
d() { docker --context "$context" "$@"; }
docker context inspect "$context" >/dev/null 2>&1 || { printf 'BLOCKED context not found\n'; exit 2; }
d info --format '{{range .Labels}}{{println .}}{{end}}' 2>/dev/null |
  grep -Fxq 'dev.cow-harness.sandbox-engine=dedicated' ||
  { printf 'BLOCKED dedicated label missing or engine unreachable\n'; exit 2; }
d compose version >/dev/null 2>&1 || missing Compose
[ -n "${COW_DOCKER_SOCKET:-}" ] || { printf 'BLOCKED set the dedicated Engine socket\n'; exit 2; }
case "$COW_DOCKER_SOCKET" in
  /*) ;;
  *) printf 'BLOCKED engine socket must be an absolute path
'; exit 2 ;;
esac

if d ps -aq --filter ancestor=cow-harness-sandbox:local | grep -q .; then
  printf 'BLOCKED existing containers use the sandbox image tag
'; exit 2
fi

repo=$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd)
sha=$(git -C "$repo" rev-parse HEAD)
tmp=$(mktemp -d "${TMPDIR:-/tmp}/cow-sandbox-test.XXXXXXXX")
project="cow-sandbox-test-$(basename "$tmp" | sed 's/[^[:alnum:]]//g' | tr '[:upper:]' '[:lower:]')"
export COW_RUNNER_TOKEN="synthetic-$project"
export COW_RUNNER_READ_TOKEN="synthetic-read-$project"
unset COW_RUNNER_URL COW_SERVER_RUNNER_TOKEN
c() { d compose --env-file "$tmp/deploy/.env" -f "$tmp/deploy/docker-compose.yml" -p "$project" "$@"; }
smoke() { c --profile sandbox exec -T sandbox-launcher node --input-type=module - "$1" < "$tmp/deploy/sandbox-smoke.mjs"; }
cleanup() {
  if [ -f "$tmp/deploy/.env" ]; then
    smoke cleanup >/dev/null 2>&1 || true
    c --profile sandbox down --volumes >/dev/null 2>&1 || true
  fi
  rm -rf -- "$tmp"
}
trap cleanup EXIT
trap 'exit 2' INT TERM
git -C "$repo" archive "$sha" > "$tmp/source.tar"
tar -xf "$tmp/source.tar" -C "$tmp"
: > "$tmp/deploy/.env"
printf 'Commit %s | context %s | %s\n' "$sha" "$context" "$(d version --format '{{.Server.Version}} {{.Server.Arch}}')"
d ps -aq --no-trunc > "$tmp/existing"
c config > "$tmp/default"
c --profile sandbox config > "$tmp/profile"
if grep -q '/run/cow-engine.sock' "$tmp/default"; then printf 'FAIL no-profile socket mount\n'; exit 1; fi
printf 'PASS no-profile socket unmounted\n'
if [ "$(grep -c 'target: /run/cow-engine.sock' "$tmp/profile")" -ne 1 ]; then
  printf 'FAIL exactly one socket mount\n'; exit 1
fi
printf 'PASS exactly one socket mount\n'
if ! c --profile sandbox build sandbox-launcher >"$tmp/build.log" 2>&1; then printf 'FAIL launcher image build\n'; exit 1; fi
if (unset COW_DOCKER_SOCKET; c --profile sandbox up --no-deps -d sandbox-launcher) >"$tmp/unset.log" 2>&1; then
  printf 'FAIL unset socket did not block startup\n'; exit 1
fi
if ! grep -q 'explicit-COW_DOCKER_SOCKET-required' "$tmp/unset.log"; then
  printf 'FAIL launcher failed for an unrelated reason\n'; exit 1
fi
printf 'PASS unset socket blocks profile\n'
if ! c --profile sandbox up --build -d sandbox-launcher >"$tmp/start.log" 2>&1; then
  printf 'FAIL sandbox profile startup\n'; exit 1
fi
printf 'PASS sandbox profile startup\n'
while IFS= read -r id; do
  if [ -n "$(d inspect --format '{{range .Mounts}}{{if eq .Type "bind"}}bind{{end}}{{end}}' "$id")" ]; then
    printf 'FAIL pre-existing bind mount on dedicated Engine\n'; exit 1
  fi
done <"$tmp/existing"
printf 'PASS no pre-existing containers with host bind mounts\n'
printf 'SKIP VM mount policy: check that guest mounts were disabled at VM creation\n'
smoke exercise
c --profile sandbox restart sandbox-launcher >/dev/null || { printf 'FAIL launcher restart\n'; exit 1; }
smoke restart
smoke cleanup
while IFS= read -r id; do
  if ! d inspect "$id" >/dev/null 2>&1; then printf 'FAIL pre-existing container missing\n'; exit 1; fi
done <"$tmp/existing"
printf 'PASS pre-existing containers untouched\n'
