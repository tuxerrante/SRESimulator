#!/usr/bin/env bash
# Regression tests for scripts/oci-backup.sh (make oci-backup-*) against fake
# kubectl, docker, op, bw and rclone binaries that record their arguments. Nothing
# here reaches a cluster, a registry, 1Password or R2.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/oci-backup-test.XXXXXX")"
trap 'rm -rf "$TMP_DIR"' EXIT

fail() {
  echo "FAIL: $*" >&2
  exit 1
}

assert_contains() {
  grep -Fq -- "$1" "$2" || fail "expected '$1' in $2: $(cat "$2")"
}

assert_not_contains() {
  if grep -Fq -- "$1" "$2"; then fail "did not expect '$1' in $2: $(cat "$2")"; fi
}

BIN="$TMP_DIR/bin"
mkdir -p "$BIN"

# kubectl: logs every argv to FAKE_LOG. A Secret is the directory
# FAKE_DATA/<name>, one file per key; `create secret` copies each --from-file
# source there (with --dry-run, into <name>.pending, which `replace -f -` swaps
# in). FAKE_SERVER / FAKE_CONTEXT answer the context guard.
cat >"$BIN/kubectl" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' "$*" >>"${FAKE_LOG:?}"
if [ "${1:-}" = --context ]; then shift 2; fi
args=("$@")
case "$*" in
  "config view --minify -o jsonpath={.clusters[0].cluster.server}") printf '%s' "${FAKE_SERVER:-}" ;;
  "config current-context") printf '%s\n' "${FAKE_CONTEXT:-sre-simulator-oci}" ;;
  "get nodes") ;;
  "get namespace "*) ;;
  "create namespace "*) ;;
  *" get secret "*" -o go-template="*)
    name="${args[4]}"
    if [ -n "${FAKE_GET_ERROR:-}" ]; then echo "$FAKE_GET_ERROR" >&2; exit 1; fi
    [ -d "$FAKE_DATA/$name" ] || { echo "Error from server (NotFound): secrets \"$name\" not found" >&2; exit 1; }
    for f in "$FAKE_DATA/$name"/*; do basename "$f"; done ;;
  *" create secret generic "*)
    name="${args[5]}"
    dest="$FAKE_DATA/$name"
    case "$*" in *"--dry-run=client -o yaml"*) dest="$dest.pending" ;; esac
    mkdir -p "$dest"
    for arg in "${args[@]}"; do
      case "$arg" in
        --from-file=*) spec="${arg#--from-file=}"; cat "${spec#*=}" >"$dest/${spec%%=*}" ;;
      esac
    done
    if [ "$dest" != "$FAKE_DATA/$name" ]; then printf 'kind: Secret\nmetadata:\n  name: %s\n' "$name"; fi ;;
  *" replace -f -")
    yaml="$(cat)"
    name="${yaml##*name: }"
    rm -rf "${FAKE_DATA:?}/$name"
    mv "$FAKE_DATA/$name.pending" "$FAKE_DATA/$name" ;;
  "apply -f "*) cp "${args[2]}" "$FAKE_APPLIED" ;;
  *) echo "unexpected kubectl call: $*" >&2; exit 2 ;;
esac
EOF

# docker, op, rclone, age: log and fail, so a call that should not happen both
# shows in the log and stops the script. docker answers `context inspect`
# with FAKE_DOCKER_ENDPOINT.
cat >"$BIN/docker" <<'EOF'
#!/usr/bin/env bash
printf 'docker %s\n' "$*" >>"${FAKE_LOG:?}"
if [ "$1 $2" = "context inspect" ]; then printf '%s\n' "${FAKE_DOCKER_ENDPOINT:-unix:///var/run/docker.sock}"; exit 0; fi
exit 3
EOF
for tool in op rclone age; do
  cat >"$BIN/$tool" <<TOOL
#!/usr/bin/env bash
printf '$tool %s\n' "\$*" >>"\${FAKE_LOG:?}"
exit 3
TOOL
done
# bw: answers `list items` with FAKE_BW_ITEMS; unset means a locked vault.
cat >"$BIN/bw" <<'EOF'
#!/usr/bin/env bash
printf 'bw %s\n' "$*" >>"${FAKE_LOG:?}"
case "$*" in *sync*) exit "${FAKE_BW_SYNC_RC:-0}" ;; esac
[ -n "${FAKE_BW_ITEMS:-}" ] || { echo "Vault is locked." >&2; exit 1; }
printf '%s' "$FAKE_BW_ITEMS"
EOF
chmod +x "$BIN"/*

export PATH="$BIN:$PATH"
export KUBECONFIG="$TMP_DIR/kubeconfig"
: >"$KUBECONFIG"
export FAKE_LOG="$TMP_DIR/calls.log"
export FAKE_DATA="$TMP_DIR/data"
export FAKE_APPLIED="$TMP_DIR/applied.yaml"
export FAKE_SERVER="https://127.0.0.1:6443"
WORK_TMP="$TMP_DIR/work-tmp"
unset DOCKER_HOST DOCKER_CONTEXT OCI_BACKUP_R2_ENDPOINT OCI_BACKUP_R2_ACCOUNT_ID OCI_BACKUP_R2_BUCKET \
  OCI_BACKUP_AGE_RECIPIENT OCI_BACKUP_OP_AGE_KEY OCI_BACKUP_OP_R2_READ_ITEM

# Values are unique per run and shaped like R2 credentials, which the script
# checks; the test only needs to find them, never to have them accepted.
KEY_ID="$(printf '%032x' "$$$RANDOM")"
KEY_SECRET="$(printf '%064x' "$RANDOM$$")"
ACCOUNT="0123456789abcdef0123456789abcdef"
RECIPIENT="age1$(printf 'q%.0s' $(seq 1 58))"

reset_fakes() {
  rm -rf "$FAKE_DATA" "$WORK_TMP" "$FAKE_APPLIED"
  mkdir -p "$FAKE_DATA" "$WORK_TMP"
  : >"$FAKE_LOG"
}

existing() { # <secret> <key>...
  local name=$1 key
  shift
  mkdir -p "$FAKE_DATA/$name"
  for key in "$@"; do printf 'old' >"$FAKE_DATA/$name/$key"; done
}

run_backup() { # <output-file> <command> [stdin-file]
  set +e
  TMPDIR="$WORK_TMP" bash "$ROOT_DIR/scripts/oci-backup.sh" "$2" <"${3:-/dev/null}" >"$1" 2>&1
  CASE_RC=$?
  set -e
}

assert_no_writes() {
  local verb
  for verb in "create secret" replace apply "create job" delete patch; do
    assert_not_contains "$verb" "$FAKE_LOG"
  done
}

assert_values_hidden() { # <output-file>
  assert_not_contains "$KEY_ID" "$FAKE_LOG"
  assert_not_contains "$KEY_SECRET" "$FAKE_LOG"
  assert_not_contains "$KEY_ID" "$1"
  assert_not_contains "$KEY_SECRET" "$1"
}

assert_work_dir_removed() {
  [ -z "$(ls -A "$WORK_TMP")" ] || fail "temp dir left behind: $(ls -A "$WORK_TMP")"
}

# --- secret: stdin only, never argv --------------------------------------------

reset_fakes
printf '%s\n%s\n' "$KEY_ID" "$KEY_SECRET" >"$TMP_DIR/pair"
run_backup "$TMP_DIR/out" secret "$TMP_DIR/pair"
[ "$CASE_RC" -eq 0 ] || fail "a piped key pair must be stored: $(cat "$TMP_DIR/out")"
assert_contains "--context sre-simulator-oci -n sre-simulator create secret generic neon-backup-r2 --from-file=access-key-id=" "$FAKE_LOG"
assert_not_contains "from-literal" "$FAKE_LOG"
[ "$(cat "$FAKE_DATA/neon-backup-r2/access-key-id")" = "$KEY_ID" ] || fail "access-key-id did not reach kubectl"
[ "$(cat "$FAKE_DATA/neon-backup-r2/secret-access-key")" = "$KEY_SECRET" ] || fail "secret-access-key did not reach kubectl"
assert_contains "Keys present (values not shown): access-key-id secret-access-key" "$TMP_DIR/out"
assert_values_hidden "$TMP_DIR/out"
assert_work_dir_removed

# An existing Secret is replaced through `kubectl replace`, never apply, so no
# last-applied annotation keeps a copy.
reset_fakes
existing neon-backup-r2 access-key-id secret-access-key
run_backup "$TMP_DIR/out" secret "$TMP_DIR/pair"
[ "$CASE_RC" -eq 0 ] || fail "replacing must succeed: $(cat "$TMP_DIR/out")"
assert_contains "replace -f -" "$FAKE_LOG"
assert_not_contains "apply" "$FAKE_LOG"
[ "$(cat "$FAKE_DATA/neon-backup-r2/secret-access-key")" = "$KEY_SECRET" ] || fail "replace kept the old value"
assert_values_hidden "$TMP_DIR/out"

# Empty, short, swapped or one-line input is refused before kubectl runs at
# all, and the refusal never echoes what was read.
for case in empty one-line swapped short blank-first; do
  reset_fakes
  case "$case" in
    empty) : >"$TMP_DIR/bad" ;;
    one-line) printf '%s\n' "$KEY_ID" >"$TMP_DIR/bad" ;;
    swapped) printf '%s\n%s\n' "$KEY_SECRET" "$KEY_ID" >"$TMP_DIR/bad" ;;
    short) printf '%s\n%s\n' "${KEY_ID:0:20}" "$KEY_SECRET" >"$TMP_DIR/bad" ;;
    blank-first) printf '\n%s\n%s\n' "$KEY_ID" "$KEY_SECRET" >"$TMP_DIR/bad" ;;
  esac
  run_backup "$TMP_DIR/out" secret "$TMP_DIR/bad"
  [ "$CASE_RC" -ne 0 ] || fail "$case input must be refused"
  assert_contains "nothing was written" "$TMP_DIR/out"
  [ ! -s "$FAKE_LOG" ] || fail "$case input must not reach kubectl: $(cat "$FAKE_LOG")"
  assert_values_hidden "$TMP_DIR/out"
  assert_work_dir_removed
done

# An error other than NotFound while checking for the Secret (Forbidden, a
# dropped tunnel) stops the run: it must not be read as "absent" and lead to
# a create.
for error in 'Error from server (Forbidden): secrets "neon-backup-r2" is forbidden: User "x" cannot get resource "secrets"' \
    'Unable to connect to the server: dial tcp 127.0.0.1:6443: connect: connection refused'; do
  reset_fakes
  FAKE_GET_ERROR="$error" run_backup "$TMP_DIR/out" secret "$TMP_DIR/pair"
  [ "$CASE_RC" -ne 0 ] || fail "a get error must stop oci-backup-secret: $error"
  assert_contains "cannot read the key names of secret/neon-backup-r2" "$TMP_DIR/out"
  assert_no_writes
  assert_values_hidden "$TMP_DIR/out"
  assert_work_dir_removed
done

# The context guard runs before any write.
reset_fakes
FAKE_CONTEXT=rancher-desktop run_backup "$TMP_DIR/out" secret "$TMP_DIR/pair"
[ "$CASE_RC" -ne 0 ] || fail "a non-OCI context must be refused"
assert_contains "does not target the OCI box" "$TMP_DIR/out"
assert_no_writes
assert_values_hidden "$TMP_DIR/out"

# --- template: pinned images, no placeholder left, inputs checked --------------

reset_fakes
run_backup "$TMP_DIR/rendered.yaml" template
[ "$CASE_RC" -eq 0 ] || fail "template must render without .env.oci: $(cat "$TMP_DIR/rendered.yaml")"
[ ! -s "$FAKE_LOG" ] || fail "template must not call any tool: $(cat "$FAKE_LOG")"
if grep -Eq '__[A-Z0-9_]+__' "$TMP_DIR/rendered.yaml"; then fail "placeholder left in the render"; fi
images="$(sed -n 's/^ *image: //p' "$TMP_DIR/rendered.yaml")"
[ "$(wc -l <<<"$images" | tr -d ' ')" = 2 ] || fail "expected two images, got: $images"
while read -r image; do
  [[ "$image" =~ ^docker\.io/[a-z/]+:[A-Za-z0-9._-]+@sha256:[0-9a-f]{64}$ ]] || fail "image not pinned by digest: $image"
done <<<"$images"
assert_contains "kind: CronJob" "$TMP_DIR/rendered.yaml"
assert_contains "name: neon-db" "$TMP_DIR/rendered.yaml"
assert_contains "key: connection-string" "$TMP_DIR/rendered.yaml"
assert_contains "automountServiceAccountToken: false" "$TMP_DIR/rendered.yaml"
assert_contains "--format=custom" "$TMP_DIR/rendered.yaml"

# The pooled-to-direct rewrite in the job's script, run here on sample URLs:
# only the endpoint ID loses "-pooler", never the password or the database.
rewrite="$(sed -n "s/^ *| sed -E '\(.*\)')\$/\1/p" "$ROOT_DIR/infra/oci/neon-backup.yaml")"
[ -n "$rewrite" ] || fail "cannot find the -pooler rewrite in infra/oci/neon-backup.yaml"
check_rewrite() { # <in> <expected>
  local got
  got="$(printf '%s' "$1" | sed -E "$rewrite")"
  [ "$got" = "$2" ] || fail "rewrite of '$1' gave '$got', expected '$2'"
}
check_rewrite "postgres://u:p@ep-cool-1-pooler.eu-central-1.aws.neon.tech/app?sslmode=require" \
  "postgres://u:p@ep-cool-1.eu-central-1.aws.neon.tech/app?sslmode=require"
check_rewrite "postgres://u:a-pooler.b@ep-x-pooler.c.neon.tech/db" "postgres://u:a-pooler.b@ep-x.c.neon.tech/db"
check_rewrite "postgres://u:p@ep-direct.c.neon.tech/db-pooler.x" "postgres://u:p@ep-direct.c.neon.tech/db-pooler.x"

reset_fakes
OCI_BACKUP_R2_BUCKET=my-backups OCI_BACKUP_R2_ACCOUNT_ID="$ACCOUNT" OCI_BACKUP_AGE_RECIPIENT="$RECIPIENT" \
  run_backup "$TMP_DIR/rendered.yaml" template
[ "$CASE_RC" -eq 0 ] || fail "template with inputs must render: $(cat "$TMP_DIR/rendered.yaml")"
assert_contains "value: \"https://$ACCOUNT.r2.cloudflarestorage.com\"" "$TMP_DIR/rendered.yaml"
assert_contains 'value: "my-backups"' "$TMP_DIR/rendered.yaml"
assert_contains "value: \"$RECIPIENT\"" "$TMP_DIR/rendered.yaml"

# A post-quantum recipient (age1pq1...) is accepted too.
reset_fakes
PQ_RECIPIENT="age1pq1$(printf 'q%.0s' $(seq 1 120))"
OCI_BACKUP_R2_BUCKET=my-backups OCI_BACKUP_R2_ACCOUNT_ID="$ACCOUNT" OCI_BACKUP_AGE_RECIPIENT="$PQ_RECIPIENT" \
  run_backup "$TMP_DIR/out" template
[ "$CASE_RC" -eq 0 ] || fail "a post-quantum recipient must be accepted: $(cat "$TMP_DIR/out")"

# Values that could break out of their YAML scalar, or send credentials over
# plain http off the cluster, are refused.
check_refused() { # <what> <expected message> <env assignment>...
  local what=$1 message=$2
  shift 2
  reset_fakes
  env OCI_BACKUP_R2_BUCKET=my-backups OCI_BACKUP_R2_ACCOUNT_ID="$ACCOUNT" \
    OCI_BACKUP_AGE_RECIPIENT="$RECIPIENT" "$@" \
    TMPDIR="$WORK_TMP" bash "$ROOT_DIR/scripts/oci-backup.sh" template >"$TMP_DIR/out" 2>&1 \
    && fail "$what must be refused"
  assert_contains "$message" "$TMP_DIR/out"
}
check_refused "a quoted bucket" "OCI_BACKUP_R2_BUCKET must be" 'OCI_BACKUP_R2_BUCKET=a"b'
check_refused "an uppercase bucket" "OCI_BACKUP_R2_BUCKET must be" OCI_BACKUP_R2_BUCKET=Backups
check_refused "a private key as recipient" "OCI_BACKUP_AGE_RECIPIENT must be" \
  OCI_BACKUP_AGE_RECIPIENT=AGE-SECRET-KEY-1QQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQ
check_refused "plain http to R2" "OCI_BACKUP_R2_ENDPOINT must be" OCI_BACKUP_R2_ENDPOINT=http://r2.example.com
check_refused "an endpoint with a path" "OCI_BACKUP_R2_ENDPOINT must be" \
  OCI_BACKUP_R2_ENDPOINT=https://x.r2.cloudflarestorage.com/bucket
check_refused "a short account ID" "OCI_BACKUP_R2_ACCOUNT_ID must be" OCI_BACKUP_R2_ACCOUNT_ID=abc
# An in-cluster stand-in for R2 may use http; the job's traffic stays on the box.
reset_fakes
OCI_BACKUP_R2_BUCKET=my-backups OCI_BACKUP_AGE_RECIPIENT="$RECIPIENT" \
  OCI_BACKUP_R2_ENDPOINT=http://minio.sre-simulator.svc.cluster.local:9000 \
  run_backup "$TMP_DIR/out" template
[ "$CASE_RC" -eq 0 ] || fail "an in-cluster http endpoint must be accepted: $(cat "$TMP_DIR/out")"

# --- deploy: refuses without its inputs or Secrets ------------------------------

reset_fakes
run_backup "$TMP_DIR/out" deploy
[ "$CASE_RC" -ne 0 ] || fail "deploy without inputs must be refused"
assert_contains "missing: OCI_BACKUP_R2_BUCKET OCI_BACKUP_AGE_RECIPIENT" "$TMP_DIR/out"
[ ! -s "$FAKE_LOG" ] || fail "deploy without inputs must not reach kubectl"

export OCI_BACKUP_R2_BUCKET=my-backups OCI_BACKUP_R2_ACCOUNT_ID="$ACCOUNT" OCI_BACKUP_AGE_RECIPIENT="$RECIPIENT"
reset_fakes
existing neon-db connection-string
run_backup "$TMP_DIR/out" deploy
[ "$CASE_RC" -ne 0 ] || fail "deploy without the R2 Secret must be refused"
assert_contains "secret/neon-backup-r2 is missing" "$TMP_DIR/out"
assert_no_writes

reset_fakes
existing neon-db connection-string
existing neon-backup-r2 access-key-id
run_backup "$TMP_DIR/out" deploy
[ "$CASE_RC" -ne 0 ] || fail "deploy with half the key pair must be refused"
assert_contains "has no 'secret-access-key' key" "$TMP_DIR/out"
assert_no_writes

reset_fakes
existing neon-db connection-string
existing neon-backup-r2 access-key-id secret-access-key
run_backup "$TMP_DIR/out" deploy
[ "$CASE_RC" -eq 0 ] || fail "deploy must succeed: $(cat "$TMP_DIR/out")"
assert_contains "--context sre-simulator-oci apply -f " "$FAKE_LOG"
assert_contains "kind: CronJob" "$FAKE_APPLIED"
assert_contains 'value: "my-backups"' "$FAKE_APPLIED"
assert_work_dir_removed
unset OCI_BACKUP_R2_BUCKET OCI_BACKUP_R2_ACCOUNT_ID OCI_BACKUP_AGE_RECIPIENT

# --- restore drill: local Docker only, never the cluster ------------------------

export OCI_BACKUP_R2_BUCKET=my-backups OCI_BACKUP_R2_ACCOUNT_ID="$ACCOUNT"
export OCI_BACKUP_OP_AGE_KEY=op://vault/neon-backup-age/password
export OCI_BACKUP_OP_R2_READ_ITEM=op://vault/neon-backup-r2-read
for target in "DOCKER_HOST=tcp://10.0.0.5:2375" "DOCKER_HOST=ssh://sre@203.0.113.7" \
    "DOCKER_HOST=tcp://db.example.com:2376" "FAKE_DOCKER_ENDPOINT=ssh://sre@203.0.113.7" \
    "FAKE_DOCKER_ENDPOINT=tcp://192.168.1.20:2375"; do
  reset_fakes
  env "$target" TMPDIR="$WORK_TMP" bash "$ROOT_DIR/scripts/oci-backup.sh" restore-drill \
    >"$TMP_DIR/out" 2>&1 && fail "the drill must refuse $target"
  assert_contains "restores only into a local throwaway container" "$TMP_DIR/out"
  # Refused before 1Password, R2, a container or the cluster is touched.
  for tool in "op " "rclone " "age " "docker run" "docker exec"; do
    assert_not_contains "$tool" "$FAKE_LOG"
  done
  assert_not_contains "--context" "$FAKE_LOG"
done

# A local daemon passes the guard; the fake op then fails, and still nothing
# reaches the cluster.
for target in "FAKE_DOCKER_ENDPOINT=unix:///var/run/docker.sock" "DOCKER_HOST=tcp://127.0.0.1:2375"; do
  reset_fakes
  env "$target" TMPDIR="$WORK_TMP" bash "$ROOT_DIR/scripts/oci-backup.sh" restore-drill \
    >"$TMP_DIR/out" 2>&1 && fail "the fake op must stop the drill"
  assert_not_contains "restores only into a local" "$TMP_DIR/out"
  assert_contains "cannot read the R2 read key ID" "$TMP_DIR/out"
  assert_not_contains "--context" "$FAKE_LOG"
  assert_not_contains "config current-context" "$FAKE_LOG"
  assert_work_dir_removed
done

# DOCKER_CONTEXT wins over DOCKER_HOST in docker, so a local DOCKER_HOST does
# not excuse a remote DOCKER_CONTEXT: the named context is inspected too.
reset_fakes
env DOCKER_HOST=unix:///var/run/docker.sock DOCKER_CONTEXT=prod-box \
  FAKE_DOCKER_ENDPOINT=ssh://sre@203.0.113.7 TMPDIR="$WORK_TMP" \
  bash "$ROOT_DIR/scripts/oci-backup.sh" restore-drill >"$TMP_DIR/out" 2>&1 \
  && fail "a remote DOCKER_CONTEXT next to a local DOCKER_HOST must be refused"
assert_contains "restores only into a local throwaway container" "$TMP_DIR/out"
assert_contains "docker context inspect --format {{.Endpoints.docker.Host}} prod-box" "$FAKE_LOG"
assert_not_contains "op " "$FAKE_LOG"

# The R2 endpoint may be plain http only on loopback (a local stand-in).
reset_fakes
OCI_BACKUP_R2_ENDPOINT=http://10.0.0.9:9000 run_backup "$TMP_DIR/out" restore-drill
[ "$CASE_RC" -ne 0 ] || fail "the drill must refuse plain http off loopback"
assert_contains "OCI_BACKUP_R2_ENDPOINT must be" "$TMP_DIR/out"
assert_not_contains "op " "$FAKE_LOG"

# A malformed 1Password reference is refused before op runs.
reset_fakes
OCI_BACKUP_OP_R2_READ_ITEM="op://vault/item with space" run_backup "$TMP_DIR/out" restore-drill
[ "$CASE_RC" -ne 0 ] || fail "a reference with spaces must be refused"
assert_contains "must be an op://vault/item/field or bw://item/field reference" "$TMP_DIR/out"
assert_not_contains "op read" "$FAKE_LOG"

# --- secrets from Bitwarden -------------------------------------------------------

export FAKE_BW_ITEMS='[
  {"name": "neon-backup-r2-read", "fields": [{"name": "access-key-id", "value": "wrong"}]},
  {"name": "neon-backup-r2", "fields": [{"name": "access-key-id", "value": "right \"one\""}]},
  {"name": "age", "login": {"password": "from-login"}, "fields": [{"name": "password", "value": "old"}, {"name": "password", "value": "older"}]},
  {"name": "fields", "fields": [{"name": "f", "value": "a"}, {"name": "f", "value": "b"}]},
  {"name": "twice", "fields": [{"name": "f", "value": "a"}]},
  {"name": "twice", "fields": [{"name": "f", "value": "b"}]}]'
read_secret() { bash "$ROOT_DIR/scripts/read-secret.sh" "$1" 2>"$TMP_DIR/err"; }
[ "$(read_secret bw://neon-backup-r2/access-key-id)" = 'right "one"' ] || fail "the exact item name must win"
[ "$(read_secret bw://age/password)" = from-login ] || fail "password must read a login's password"
for ref in bw://twice/f bw://fields/f bw://none/f bw://age/missing bw://age plain; do
  if read_secret "$ref" >"$TMP_DIR/out"; then fail "$ref must be refused"; fi
  [ ! -s "$TMP_DIR/out" ] || fail "$ref must print nothing"
done
if FAKE_BW_ITEMS='' read_secret bw://age/password; then fail "a locked vault must be refused"; fi
assert_contains "bw unlock --raw" "$TMP_DIR/err"
# A failed sync could return a secret rotated since; the last copy is opt-in.
if BW_OFFLINE=0 FAKE_BW_SYNC_RC=1 read_secret bw://age/password >"$TMP_DIR/out"; then fail "a failed sync must stop the read"; fi
[ ! -s "$TMP_DIR/out" ] || fail "a failed sync must print nothing"
assert_contains "BW_OFFLINE=1" "$TMP_DIR/err"
[ "$(BW_OFFLINE=1 FAKE_BW_SYNC_RC=1 read_secret bw://age/password)" = from-login ] || fail "BW_OFFLINE must read the last copy"

# Two of them fill oci-backup-secret, which wants one value per line.
reset_fakes
FAKE_BW_ITEMS="[{\"name\": \"r2\", \"fields\": [{\"name\": \"id\", \"value\": \"$KEY_ID\"}, {\"name\": \"key\", \"value\": \"$KEY_SECRET\"}]}]"
{ read_secret bw://r2/id; read_secret bw://r2/key; } >"$TMP_DIR/pair"
run_backup "$TMP_DIR/out" secret "$TMP_DIR/pair"
[ "$CASE_RC" -eq 0 ] || fail "the pair from Bitwarden must be stored: $(cat "$TMP_DIR/out")"

# The drill reads Bitwarden without the 1Password CLI, then stops at the fake rclone.
# A PATH of links, so that a real `op` of the machine is not found either.
NO_OP="$TMP_DIR/no-op"; mkdir "$NO_OP"
for tool in bash env cat sed grep awk tr date mktemp mkdir rm chmod dirname head tail sort jq; do
  ln -s "$(command -v "$tool")" "$NO_OP/$tool"
done
for tool in "$BIN"/*; do [ "${tool##*/}" = op ] || ln -s "$tool" "$NO_OP/"; done
reset_fakes
PATH="$NO_OP" OCI_BACKUP_OP_AGE_KEY=bw://age/password OCI_BACKUP_OP_R2_READ_ITEM=bw://op://r2@oci \
  FAKE_BW_ITEMS='[{"name": "op://r2@oci", "fields": [{"name": "access-key-id", "value": "a"}, {"name": "secret-access-key", "value": "b"}]}]' \
  run_backup "$TMP_DIR/out" restore-drill
assert_contains "rclone lsf" "$FAKE_LOG"
rm "$NO_OP/bw"
PATH="$NO_OP" OCI_BACKUP_OP_AGE_KEY=bw://age/password OCI_BACKUP_OP_R2_READ_ITEM=bw://r2 \
  run_backup "$TMP_DIR/out" restore-drill
assert_contains "required CLI 'bw'" "$TMP_DIR/out"
unset FAKE_BW_ITEMS

# --- the job's dump script: no password in pg_dump's argv -----------------------

# Runs the dump container's own script, taken from the manifest, against fake
# pg_dump, age and rclone. pg_dump records its argv and the PGPASSWORD it
# sees; the password must reach it only through the environment, decoded.
BIN3="$TMP_DIR/bin3"
mkdir -p "$BIN3"
cat >"$BIN3/pg_dump" <<'EOF'
#!/usr/bin/env bash
if [ "$1" = --version ]; then echo "pg_dump (PostgreSQL) 18.7"; exit 0; fi
printf '%s\n' "$*" >>"${FAKE_PGDUMP_ARGV:?}"
printf '%s' "${PGPASSWORD-<unset>}" >"${FAKE_PGDUMP_PW:?}"
printf 'archive'
EOF
cat >"$BIN3/age" <<'EOF'
#!/usr/bin/env bash
printf 'age %s\n' "$*" >>"${FAKE_PGDUMP_ARGV:?}"
while [ "$#" -gt 0 ]; do
  if [ "$1" = --output ]; then cat >"$2"; exit 0; fi
  shift
done
EOF
cat >"$BIN3/rclone" <<'EOF'
#!/usr/bin/env bash
printf 'rclone %s\n' "$*" >>"${FAKE_PGDUMP_ARGV:?}"
EOF
chmod +x "$BIN3"/*
DUMP_SCRIPT="$TMP_DIR/dump.sh"
awk '/- name: dump$/ { d = 1 } d && /- \|$/ { s = 1; next }
  s { if ($0 != "" && $0 !~ /^                  /) exit; print substr($0, 19) }' \
  "$ROOT_DIR/infra/oci/neon-backup.yaml" >"$DUMP_SCRIPT"
grep -q 'pg_dump --format=custom' "$DUMP_SCRIPT" || fail "cannot extract the dump script from the manifest"

run_dump() { # <neon-url>
  local home="$TMP_DIR/dump-home"
  rm -rf "$home"
  mkdir -p "$home"
  : >"$TMP_DIR/pgdump.argv"
  rm -f "$TMP_DIR/pgdump.pw"
  env -i PATH="$BIN3:$PATH" HOME="$home" NEON_URL="$1" AGE_RECIPIENT="$RECIPIENT" \
    R2_BUCKET=my-backups FAKE_PGDUMP_ARGV="$TMP_DIR/pgdump.argv" FAKE_PGDUMP_PW="$TMP_DIR/pgdump.pw" \
    bash "$DUMP_SCRIPT" >"$TMP_DIR/dump.out" 2>&1 || fail "the dump script failed: $(cat "$TMP_DIR/dump.out")"
}

DB_SENTINEL="pw-$$-$RANDOM"
run_dump "postgres://app:${DB_SENTINEL}%40x%2Fy@ep-cool-1-pooler.eu-central-1.aws.neon.tech/app?sslmode=require"
assert_not_contains "$DB_SENTINEL" "$TMP_DIR/pgdump.argv"
assert_not_contains "$DB_SENTINEL" "$TMP_DIR/dump.out"
assert_contains "--dbname=postgres://app@ep-cool-1.eu-central-1.aws.neon.tech/app?sslmode=require" "$TMP_DIR/pgdump.argv"
[ "$(cat "$TMP_DIR/pgdump.pw")" = "${DB_SENTINEL}@x/y" ] \
  || fail "pg_dump must get the decoded password in PGPASSWORD, got '$(cat "$TMP_DIR/pgdump.pw")'"
assert_contains "rclone copyto " "$TMP_DIR/pgdump.argv"
assert_contains "neon-backup: uploaded neon/neon-" "$TMP_DIR/dump.out"

# A URL without a password leaves PGPASSWORD unset and the URL as it is.
run_dump "postgres://app@ep-direct.c.neon.tech/app"
assert_contains "--dbname=postgres://app@ep-direct.c.neon.tech/app" "$TMP_DIR/pgdump.argv"
[ "$(cat "$TMP_DIR/pgdump.pw")" = "<unset>" ] || fail "PGPASSWORD must stay unset without a password"

# --- restore drill: the archive header step -------------------------------------

# Fakes that let the drill reach its header step. age writes FAKE_AGE_BYTES of
# "plaintext". docker answers `pg_restore --list` with a header naming
# FAKE_DUMP_SERVER; like the real one it stops reading stdin once it has the
# table of contents, so a bare `pg_restore --list` on the pipe reads nothing,
# while `sh -c 'cat >...'` takes the whole stream first. Starting the drill
# server prints a marker and fails, which ends each case there.
BIN2="$TMP_DIR/bin2"
mkdir -p "$BIN2"
cat >"$BIN2/op" <<'EOF'
#!/usr/bin/env bash
printf 'op %s\n' "$*" >>"${FAKE_LOG:?}"
case "${@: -1}" in
  */password) printf 'AGE-SECRET-KEY-1FAKE' ;;
  *) printf 'fake-credential' ;;
esac
EOF
cat >"$BIN2/rclone" <<'EOF'
#!/usr/bin/env bash
printf 'rclone %s\n' "$1" >>"${FAKE_LOG:?}"
case "$1" in
  lsf) echo "neon-20261213T031700Z.pgdump.age" ;;
  copyto) printf 'ciphertext' >"$3" ;;
esac
EOF
cat >"$BIN2/age" <<'EOF'
#!/usr/bin/env bash
printf 'age %s\n' "$1" >>"${FAKE_LOG:?}"
head -c "${FAKE_AGE_BYTES:-100}" /dev/zero
EOF
cat >"$BIN2/docker" <<'EOF'
#!/usr/bin/env bash
printf 'docker %s\n' "$*" >>"${FAKE_LOG:?}"
toc() {
  printf ';\n;     dbname: app\n;     Dumped from database version: %s\n;     Dumped by pg_dump version: 18.7\n' \
    "${FAKE_DUMP_SERVER:-18.1}"
}
case "$*" in
  "context inspect"*) echo "unix:///var/run/docker.sock" ;;
  *"sh -c cat >/tmp/archive && pg_restore --list /tmp/archive") cat >/dev/null; toc ;;
  *" pg_restore --list") toc ;;
  "run -d "*) echo "drill server start reached" >&2; exit 9 ;;
  "rm -f -v "*) ;;
  *) echo "unexpected docker call: $*" >&2; exit 2 ;;
esac
EOF
chmod +x "$BIN2"/*

run_drill() { # <output-file> [env assignment]...
  local out=$1
  shift
  set +e
  env PATH="$BIN2:$PATH" "$@" TMPDIR="$WORK_TMP" \
    bash "$ROOT_DIR/scripts/oci-backup.sh" restore-drill >"$out" 2>&1
  CASE_RC=$?
  set -e
}

# A dump far larger than a pipe buffer passes the header step: the container
# drains the stream, so age never gets SIGPIPE.
reset_fakes
run_drill "$TMP_DIR/out" FAKE_AGE_BYTES=4194304
[ "$CASE_RC" -ne 0 ] || fail "the fake server start must stop the drill"
assert_not_contains "cannot decrypt or read" "$TMP_DIR/out"
assert_contains "database app, server 18.1, pg_dump 18.7" "$TMP_DIR/out"
assert_contains "drill server start reached" "$TMP_DIR/out"
assert_not_contains "AGE-SECRET-KEY" "$FAKE_LOG"
assert_not_contains "AGE-SECRET-KEY" "$TMP_DIR/out"
assert_work_dir_removed

# A dump from Postgres 16 or older is refused with the reason, before any
# server starts.
reset_fakes
run_drill "$TMP_DIR/out" FAKE_DUMP_SERVER=16.4
[ "$CASE_RC" -ne 0 ] || fail "a Postgres 16 dump must be refused"
assert_contains "the dump comes from Postgres 16; the drill restores dumps from Postgres 17 or newer and does not support older ones" "$TMP_DIR/out"
# An archive from the pinned pg_dump cannot be read by an older pg_restore,
# so the message must not send the operator to one.
assert_not_contains "restore by hand with a pg_restore of major" "$TMP_DIR/out"
assert_not_contains "docker run -d" "$FAKE_LOG"

# Postgres 17 is still restored, into a server of its own major.
reset_fakes
run_drill "$TMP_DIR/out" FAKE_DUMP_SERVER=17.6
assert_contains "the server is docker.io/library/postgres:17-alpine" "$TMP_DIR/out"
assert_contains "drill server start reached" "$TMP_DIR/out"

echo "oci backup checks passed."
