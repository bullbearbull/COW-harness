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

if d image inspect cow-harness-sandbox:local >/dev/null 2>&1; then
  printf 'BLOCKED sandbox image tag already exists; use a separate clean dedicated context\n'; exit 2
fi

expected_engine_id=$(d info --format '{{.ID}}') || { printf 'BLOCKED cannot read context Engine ID\n'; exit 2; }
case "$expected_engine_id" in
  ''|*[!a-zA-Z0-9_.:-]*) printf 'BLOCKED invalid context Engine ID\n'; exit 2 ;;
esac
context_matches() { [ "$(d info --format '{{.ID}}' 2>/dev/null)" = "$expected_engine_id" ]; }

repo=$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd)
sha=$(git -C "$repo" rev-parse HEAD)
tmp=$(mktemp -d "${TMPDIR:-/tmp}/cow-sandbox-test.XXXXXXXX")
project="cow-sandbox-test-$(basename "$tmp" | sed 's/[^[:alnum:]]//g' | tr '[:upper:]' '[:lower:]')"
export COW_RUNNER_TOKEN="synthetic-$project"
export COW_RUNNER_READ_TOKEN="synthetic-read-$project"
unset COW_RUNNER_URL COW_SERVER_RUNNER_TOKEN
c() {
  d compose --env-file "$tmp/deploy/.env" -f "$tmp/deploy/docker-compose.yml" \
    -f "$tmp/deploy/smoke-override.yml" -p "$project" "$@"
}
smoke() {
  context_matches || { printf 'BLOCKED context Engine ID changed\n'; return 2; }
  c --profile sandbox exec -T sandbox-launcher node --input-type=module - "$1" "$expected_engine_id" \
    < "$tmp/deploy/sandbox-smoke.mjs"
}
build_attempted=no
cleanup() {
  result=$?
  trap - EXIT
  if [ -f "$tmp/deploy/smoke-override.yml" ] && ! context_matches; then
    printf 'BLOCKED context Engine ID changed; automatic cleanup not performed\n'
    rm -rf -- "$tmp"
    exit 2
  fi
  if [ -f "$tmp/deploy/smoke-override.yml" ]; then
    smoke cleanup >/dev/null 2>&1 || true
    c --profile sandbox down --volumes >/dev/null 2>&1 || result=1
    if [ "$build_attempted" = yes ]; then
      for image in "$project-sandbox-launcher" cow-harness-sandbox:local; do
        owner=$(d image inspect --format '{{index .Config.Labels "dev.cow-harness.smoke-owner"}}' "$image" 2>/dev/null) || owner=
        if [ "$owner" = "$project" ]; then
          d image rm --no-prune "$image" >/dev/null 2>&1 || { printf 'REMAINS image %s\n' "$image"; result=1; }
        fi
      done
    fi
    if [ -f "$tmp/work-before" ]; then
      if work_resources > "$tmp/work-after"; then
        LC_ALL=C comm -13 "$tmp/work-before" "$tmp/work-after" > "$tmp/work-left"
        if [ -s "$tmp/work-left" ]; then
          sed 's/^/REMAINS /' "$tmp/work-left"
          result=1
        fi
      else
        printf 'BLOCKED cannot list remaining work containers and volumes\n'
        result=1
      fi
    fi
  fi
  rm -rf -- "$tmp"
  exit "$result"
}
work_resources() {
  containers=$(d ps -a --filter label=dev.cow-harness.sandbox-job --format '{{.Names}}') || return 1
  volumes=$(d volume ls --filter label=dev.cow-harness.sandbox-job --format '{{.Name}}') || return 1
  {
    printf '%s\n' "$containers" | sed -n 's/^cow-sbx-/work container cow-sbx-/p'
    printf '%s\n' "$volumes" | sed -n 's/^cow-sbx-/work volume cow-sbx-/p'
  } | LC_ALL=C sort -u
}
trap cleanup EXIT
trap 'exit 2' INT TERM
git -C "$repo" archive "$sha" > "$tmp/source.tar"
tar -xf "$tmp/source.tar" -C "$tmp"
: > "$tmp/deploy/.env"
printf 'Commit %s | context %s | %s\n' "$sha" "$context" "$(d version --format '{{.Server.Version}} {{.Server.Arch}}')"
d ps -aq --no-trunc > "$tmp/existing"
cat > "$tmp/deploy/smoke-override.yml" <<EOF
services:
  sandbox-image:
    build:
      labels:
        dev.cow-harness.smoke-owner: $project
  sandbox-launcher:
    build:
      labels:
        dev.cow-harness.smoke-owner: $project
EOF
work_resources > "$tmp/work-before"
if d image inspect "$project-sandbox-launcher" >/dev/null 2>&1; then
  printf 'BLOCKED launcher image tag already exists\n'; exit 2
fi
c config > "$tmp/default"
c --profile sandbox config > "$tmp/profile"
if grep -q '/run/cow-engine.sock' "$tmp/default"; then printf 'FAIL no-profile socket mount\n'; exit 1; fi
printf 'PASS no-profile socket unmounted\n'
if [ "$(grep -c 'target: /run/cow-engine.sock' "$tmp/profile")" -ne 1 ]; then
  printf 'FAIL exactly one socket mount\n'; exit 1
fi
printf 'PASS exactly one socket mount\n'
build_attempted=yes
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
smoke identify
while IFS= read -r id; do
  if [ -n "$(d inspect --format '{{range .Mounts}}{{if eq .Type "bind"}}bind{{end}}{{end}}' "$id")" ]; then
    printf 'FAIL pre-existing bind mount on dedicated Engine\n'; exit 1
  fi
done <"$tmp/existing"
printf 'PASS no pre-existing containers with host bind mounts\n'
if [ "$(uname -s)" = Darwin ]; then
  case "${HOME:-}" in
    /*) ;;
    *) printf 'BLOCKED macOS HOME is not absolute\n'; exit 2 ;;
  esac
  if d run --rm --network none \
    --mount "type=bind,src=$HOME,dst=/host-home,readonly" \
    cow-harness-sandbox:local node --version > "$tmp/home-bind.log" 2>&1; then
    printf 'FAIL macOS home can be mounted by the dedicated engine\n'; exit 1
  fi
  if ! grep -Fq "bind source path does not exist: $HOME" "$tmp/home-bind.log"; then
    printf 'FAIL macOS home bind failed for an unverified reason\n'; exit 1
  fi
  printf 'PASS macOS home path unavailable in the dedicated engine\n'
else
  printf 'NOT APPLICABLE macOS home mount check on this host\n'
fi
smoke exercise
c --profile sandbox restart sandbox-launcher >/dev/null || { printf 'FAIL launcher restart\n'; exit 1; }
smoke restart
smoke cleanup
while IFS= read -r id; do
  if ! d inspect "$id" >/dev/null 2>&1; then printf 'FAIL pre-existing container missing\n'; exit 1; fi
done <"$tmp/existing"
printf 'PASS pre-existing containers untouched\n'
