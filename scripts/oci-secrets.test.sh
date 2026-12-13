#!/usr/bin/env bash
# Regression tests for scripts/oci-secrets.sh (make oci-secrets) against a fake
# kubectl that records its arguments and stdin. Answers come from a file passed
# as OCI_SECRETS_TTY. Nothing here reaches a cluster.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/oci-secrets-test.XXXXXX")"
trap 'rm -rf "$TMP_DIR"' EXIT

fail() {
  echo "FAIL: $*" >&2
  exit 1
}

assert_contains() {
  local needle=$1 file=$2
  grep -Fq -- "$needle" "$file" || fail "expected '$needle' in $file: $(cat "$file")"
}

assert_not_contains() {
  local needle=$1 file=$2
  if grep -Fq -- "$needle" "$file"; then
    fail "did not expect '$needle' in $file"
  fi
}

BIN="$TMP_DIR/bin"
mkdir -p "$BIN"

# kubectl: logs every argv to FAKE_LOG and every stdin it reads to FAKE_STDIN.
# A Secret is the directory FAKE_DATA/<name>, one file per key. `create secret`
# copies each --from-file source there (or, with --dry-run, into
# <name>.pending, which `replace -f -` then swaps in whole) and records the
# source directory's mode in FAKE_MODES. FAKE_GET_ERROR makes `get secret/...`
# fail with that message, for every Secret or only FAKE_GET_ERROR_FOR.
# FAKE_DEPLOYS lists Deployments as <instance-label>:<component-label>:<name>.
# A leading `--context <name>` is stripped before matching; with it, `config
# view` answers FAKE_PINNED_SERVER when set.
cat >"$BIN/kubectl" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' "$*" >>"${FAKE_LOG:?}"
pinned=""
if [ "${1:-}" = --context ]; then
  pinned=$2
  shift 2
fi
args=("$@")
not_found() {
  echo "Error from server (NotFound): $1 \"$2\" not found" >&2
  exit 1
}
case "$*" in
  "config view --minify -o jsonpath={.clusters[0].cluster.server}")
    if [ -n "$pinned" ] && [ -n "${FAKE_PINNED_SERVER:-}" ]; then
      printf '%s' "$FAKE_PINNED_SERVER"
    else
      printf '%s' "${FAKE_SERVER:-}"
    fi ;;
  "config current-context")
    printf '%s\n' "${FAKE_CONTEXT:-sre-simulator-oci}" ;;
  "get nodes") ;;
  "get namespace "*)
    [ "${FAKE_NS_EXISTS:-true}" = true ] || exit 1 ;;
  "create namespace "*) ;;
  *" get secret/"*" -o name")
    name="${args[3]#secret/}"
    if [ -n "${FAKE_GET_ERROR:-}" ] && [ "${FAKE_GET_ERROR_FOR:-$name}" = "$name" ]; then
      echo "$FAKE_GET_ERROR" >&2
      exit 1
    fi
    [ -d "$FAKE_DATA/$name" ] || not_found secrets "$name"
    printf 'secret/%s\n' "$name" ;;
  *" get deployment -l "*" -o name")
    sel="${args[5]}"
    instance="${sel#*instance=}"
    instance="${instance%%,*}"
    component="${sel##*component=}"
    for entry in ${FAKE_DEPLOYS:-}; do
      case "$entry" in
        "$instance:$component:"*) printf 'deployment.apps/%s\n' "${entry##*:}" ;;
      esac
    done ;;
  *" get secret "*"base64decode"*)
    all="$*"
    key="${all#*index .data \"}"
    key="${key%%\"*}"
    cat "$FAKE_DATA/${args[4]}/$key" ;;
  *" get secret "*" -o go-template="*)
    for f in "$FAKE_DATA/${args[4]}"/* "$FAKE_DATA/${args[4]}"/.[!.]*; do
      if [ -e "$f" ]; then basename "$f"; fi
    done ;;
  *" create secret generic "*)
    name="${args[5]}"
    dest="$FAKE_DATA/$name"
    case "$*" in
      *"--dry-run=client -o yaml"*) dest="$FAKE_DATA/$name.pending" ;;
      *) [ ! -d "$dest" ] || { echo "Error from server (AlreadyExists): secrets \"$name\" already exists" >&2; exit 1; } ;;
    esac
    mkdir -p "$dest"
    for arg in "${args[@]}"; do
      case "$arg" in
        --from-file=*)
          spec="${arg#--from-file=}"
          src="${spec#*=}"
          cat "$src" >"$dest/${spec%%=*}"
          ls -ld "$(dirname "$src")" | cut -c1-10 >>"${FAKE_MODES:?}" ;;
      esac
    done
    if [ "$dest" != "$FAKE_DATA/$name" ]; then
      printf 'apiVersion: v1\nkind: Secret\nmetadata:\n  name: %s\n' "$name"
    fi ;;
  *" replace -f -")
    yaml="$(cat)"
    printf '%s\n' "$yaml" >>"${FAKE_STDIN:?}"
    name="${yaml##*name: }"
    rm -rf "${FAKE_DATA:?}/$name"
    mv "$FAKE_DATA/$name.pending" "$FAKE_DATA/$name" ;;
  *" rollout restart "*) ;;
  *" rollout status "*)
    [ "${FAKE_ROLLOUT_OK:-true}" = true ] || exit 1 ;;
  *) echo "unexpected kubectl call: $*" >&2; exit 2 ;;
esac
EOF

# stty: logs its calls. The script must leave the terminal alone when its
# input is not one.
cat >"$BIN/stty" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' "$*" >>"${FAKE_STTY_LOG:?}"
EOF
chmod +x "$BIN/kubectl" "$BIN/stty"

export PATH="$BIN:$PATH"
export KUBECONFIG="$TMP_DIR/kubeconfig"
: >"$KUBECONFIG"
export FAKE_LOG="$TMP_DIR/kubectl.log"
export FAKE_STDIN="$TMP_DIR/kubectl.stdin"
export FAKE_MODES="$TMP_DIR/modes"
export FAKE_DATA="$TMP_DIR/data"
export FAKE_STTY_LOG="$TMP_DIR/stty.log"
export FAKE_SERVER="https://127.0.0.1:6443"
WORK_TMP="$TMP_DIR/work-tmp"
ANSWERS="$TMP_DIR/answers"

# Answers are unique per run and shaped like no real credential; the test only
# needs to find them, never to have them accepted.
SENTINEL="sentinel-$$-$RANDOM"
DB_URL="postgres://db-host.invalid/app?tag=${SENTINEL}-db"
OR_ANSWER="${SENTINEL}-openrouter"
TS_SITE="${SENTINEL}-site"
TS_PRIVATE="${SENTINEL}-turnstile"
GH_ID="${SENTINEL}-gh-id"
GH_PRIVATE="${SENTINEL}-gh"
KEPT_CALLBACK="https://${SENTINEL}.invalid/api/auth/github/callback"
KEPT_HOSTNAME="${SENTINEL}-host.invalid"
OLD_SESSION="${SENTINEL}-old-session"
KEPT_DOT="${SENTINEL}-dot"
DEPLOYS="sre-simulator:frontend:sre-simulator-frontend sre-simulator:backend:sre-simulator-backend"

reset_fakes() {
  rm -rf "$FAKE_DATA" "$WORK_TMP"
  mkdir -p "$FAKE_DATA" "$WORK_TMP"
  : >"$FAKE_LOG"
  : >"$FAKE_STDIN"
  : >"$FAKE_MODES"
  : >"$FAKE_STTY_LOG"
}

existing() { # <secret> <key=value>...
  local name=$1 pair
  shift
  mkdir -p "$FAKE_DATA/$name"
  for pair in "$@"; do
    printf '%s' "${pair#*=}" >"$FAKE_DATA/$name/${pair%%=*}"
  done
}

existing_all() {
  existing neon-db "connection-string=$DB_URL"
  existing openrouter "api-key=$OR_ANSWER"
  existing sre-simulator-auth "auth-session-secret=$OLD_SESSION" \
    "anti-abuse-hmac-secret=${SENTINEL}-old-hmac" \
    "turnstile-site-key=$TS_SITE" "turnstile-secret-key=$TS_PRIVATE" \
    "github-client-id=$GH_ID" "github-client-secret=$GH_PRIVATE" \
    "github-callback-url=$KEPT_CALLBACK" "turnstile-expected-hostname=$KEPT_HOSTNAME" \
    ".extra-key=$KEPT_DOT"
}

answers() { # <line>...
  printf '%s\n' "$@" >"$ANSWERS"
}

value_of() { # <secret> <key>
  cat "$FAKE_DATA/$1/$2"
}

run_secrets() { # <output-file>
  set +e
  OCI_SECRETS_TTY="${OCI_SECRETS_TTY:-$ANSWERS}" TMPDIR="$WORK_TMP" \
    bash "$ROOT_DIR/scripts/oci-secrets.sh" >"$1" 2>&1
  CASE_RC=$?
  set -e
}

# No value, typed, generated or kept, may reach argv or the script's output.
assert_values_hidden() { # <output-file>
  local value file
  for value in "$DB_URL" "$OR_ANSWER" "$TS_SITE" "$TS_PRIVATE" "$GH_ID" "$GH_PRIVATE" \
      "$KEPT_CALLBACK" "$KEPT_HOSTNAME" "$OLD_SESSION" "$KEPT_DOT"; do
    assert_not_contains "$value" "$FAKE_LOG"
    assert_not_contains "$value" "$1"
  done
  for file in "$FAKE_DATA"/*/auth-session-secret "$FAKE_DATA"/*/anti-abuse-hmac-secret; do
    [ -f "$file" ] || continue
    assert_not_contains "$(cat "$file")" "$FAKE_LOG"
    assert_not_contains "$(cat "$file")" "$1"
  done
}

# Only the guard's own calls may use the current context; everything after it
# names the validated one.
assert_pinned() {
  local unpinned
  unpinned=$(grep -v -e '^--context sre-simulator-oci ' -e '^config current-context$' \
    -e '^config view --minify -o jsonpath=' -e '^get nodes$' "$FAKE_LOG" || true)
  [ -z "$unpinned" ] || fail "kubectl calls without --context sre-simulator-oci: $unpinned"
}

assert_work_dir_removed() {
  [ -z "$(ls -A "$WORK_TMP")" ] || fail "temp dir left behind: $(ls -A "$WORK_TMP")"
}

# --- context guard ------------------------------------------------------------

reset_fakes
answers "$DB_URL" "$OR_ANSWER" "$TS_SITE" "$TS_PRIVATE" "" ""
FAKE_CONTEXT=rancher-desktop run_secrets "$TMP_DIR/out"
[ "$CASE_RC" -ne 0 ] || fail "a non-OCI context must be refused"
assert_contains "does not target the OCI box" "$TMP_DIR/out"
assert_not_contains "create" "$FAKE_LOG"
assert_not_contains "secret" "$FAKE_LOG"

FAKE_SERVER="https://aks-prod.hcp.westeurope.azmk8s.io:443" run_secrets "$TMP_DIR/out"
[ "$CASE_RC" -ne 0 ] || fail "a non-OCI API server must be refused"
assert_not_contains "create" "$FAKE_LOG"

# --- fresh namespace: everything is created -----------------------------------

reset_fakes
answers "$DB_URL" "$OR_ANSWER" "$TS_SITE" "$TS_PRIVATE" "" ""
cp "$ANSWERS" "$TMP_DIR/answers.orig"
FAKE_NS_EXISTS=false run_secrets "$TMP_DIR/out"
[ "$CASE_RC" -eq 0 ] || fail "creating all three Secrets must succeed: $(cat "$TMP_DIR/out")"
assert_pinned
assert_contains "--context sre-simulator-oci get namespace sre-simulator" "$FAKE_LOG"
assert_contains "create namespace sre-simulator" "$FAKE_LOG"
assert_contains "-n sre-simulator create secret generic neon-db --from-file=connection-string=" "$FAKE_LOG"
assert_contains "-n sre-simulator create secret generic openrouter --from-file=api-key=" "$FAKE_LOG"
assert_contains "-n sre-simulator create secret generic sre-simulator-auth " "$FAKE_LOG"
assert_not_contains "apply" "$FAKE_LOG"
assert_not_contains "dry-run" "$FAKE_LOG"
# A first install has no Deployment to restart.
assert_not_contains "rollout" "$FAKE_LOG"
assert_contains "No Deployment of release 'sre-simulator' reads these Secrets yet" "$TMP_DIR/out"
[ "$(value_of neon-db connection-string)" = "$DB_URL" ] || fail "connection-string did not reach kubectl"
[ "$(value_of openrouter api-key)" = "$OR_ANSWER" ] || fail "api-key did not reach kubectl"
[ "$(value_of sre-simulator-auth turnstile-site-key)" = "$TS_SITE" ] || fail "turnstile-site-key did not reach kubectl"
[ "$(value_of sre-simulator-auth turnstile-secret-key)" = "$TS_PRIVATE" ] || fail "turnstile-secret-key did not reach kubectl"
for key in auth-session-secret anti-abuse-hmac-secret; do
  grep -Eqx '[0-9a-f]{64}' "$FAKE_DATA/sre-simulator-auth/$key" || fail "$key must be 64 generated hex characters"
done
[ "$(value_of sre-simulator-auth auth-session-secret)" != \
  "$(value_of sre-simulator-auth anti-abuse-hmac-secret)" ] || fail "the generated keys must differ"
[ ! -e "$FAKE_DATA/sre-simulator-auth/github-client-id" ] || fail "empty GitHub answers must add no OAuth keys"
assert_not_contains "holds GitHub OAuth keys" "$TMP_DIR/out"
if grep -vqx 'drwx------' "$FAKE_MODES"; then
  fail "value files must sit in 0700 dirs: $(sort -u "$FAKE_MODES")"
fi
# A non-terminal input gets its prompts on stderr, and is neither written to
# nor handed to stty.
assert_contains "Neon Postgres connection string for 'neon-db'" "$TMP_DIR/out"
cmp -s "$ANSWERS" "$TMP_DIR/answers.orig" || fail "the answers file must not be written to"
[ ! -s "$FAKE_STTY_LOG" ] || fail "stty must not run on a non-terminal: $(cat "$FAKE_STTY_LOG")"
assert_values_hidden "$TMP_DIR/out"
assert_work_dir_removed
assert_contains "Keys present (values not shown):" "$TMP_DIR/out"
assert_contains "  neon-db: connection-string" "$TMP_DIR/out"
assert_contains "  sre-simulator-auth: anti-abuse-hmac-secret auth-session-secret turnstile-secret-key turnstile-site-key" "$TMP_DIR/out"

# --- existing Secrets are skipped without prompting ---------------------------

reset_fakes
existing_all
OCI_SECRETS_TTY=/nonexistent/tty run_secrets "$TMP_DIR/out"
[ "$CASE_RC" -eq 0 ] || fail "skipping existing Secrets must not need a terminal: $(cat "$TMP_DIR/out")"
for name in neon-db openrouter sre-simulator-auth; do
  assert_contains "Secret '$name' exists; skipped" "$TMP_DIR/out"
done
assert_not_contains "create secret" "$FAKE_LOG"
assert_not_contains "replace" "$FAKE_LOG"
assert_not_contains "rollout" "$FAKE_LOG"
assert_values_hidden "$TMP_DIR/out"
assert_work_dir_removed

# --- OCI_SECRETS_REPLACE replaces through `kubectl replace`, never apply ------

# Empty GitHub answers keep the current OAuth keys, and keys the script never
# asks for survive; the session and anti-abuse keys are regenerated. Both
# components read the auth Secret, so both restart together.
reset_fakes
existing_all
answers "$OR_ANSWER-new" "$TS_SITE-new" "$TS_PRIVATE-new" "" ""
FAKE_DEPLOYS="$DEPLOYS" \
  OCI_SECRETS_REPLACE="openrouter,sre-simulator-auth" run_secrets "$TMP_DIR/out"
[ "$CASE_RC" -eq 0 ] || fail "replacing must succeed: $(cat "$TMP_DIR/out")"
assert_contains "Secret 'neon-db' exists; skipped" "$TMP_DIR/out"
assert_contains "Replaced secret 'openrouter'." "$TMP_DIR/out"
assert_contains "Replaced secret 'sre-simulator-auth'." "$TMP_DIR/out"
assert_contains "every player is logged out" "$TMP_DIR/out"
assert_contains "create secret generic openrouter --from-file=api-key=" "$FAKE_LOG"
assert_contains "--dry-run=client -o yaml" "$FAKE_LOG"
[ "$(grep -c -- '-n sre-simulator replace -f -' "$FAKE_LOG")" -eq 2 ] || fail "both Secrets must go through kubectl replace"
assert_not_contains "apply" "$FAKE_LOG"
assert_not_contains "delete" "$FAKE_LOG"
assert_not_contains "create secret generic neon-db" "$FAKE_LOG"
assert_contains "name: sre-simulator-auth" "$FAKE_STDIN"
[ "$(value_of openrouter api-key)" = "$OR_ANSWER-new" ] || fail "api-key must take the new answer"
[ "$(value_of sre-simulator-auth turnstile-site-key)" = "$TS_SITE-new" ] || fail "turnstile-site-key must take the new answer"
[ "$(value_of sre-simulator-auth github-client-id)" = "$GH_ID" ] || fail "an empty answer must keep github-client-id"
[ "$(value_of sre-simulator-auth github-client-secret)" = "$GH_PRIVATE" ] || fail "an empty answer must keep github-client-secret"
[ "$(value_of sre-simulator-auth github-callback-url)" = "$KEPT_CALLBACK" ] || fail "github-callback-url must survive a replace"
[ "$(value_of sre-simulator-auth turnstile-expected-hostname)" = "$KEPT_HOSTNAME" ] || fail "turnstile-expected-hostname must survive a replace"
[ "$(value_of sre-simulator-auth .extra-key)" = "$KEPT_DOT" ] || fail "a dot-prefixed key must survive a replace"
[ "$(value_of sre-simulator-auth auth-session-secret)" != "$OLD_SESSION" ] || fail "auth-session-secret must be regenerated"
grep -Eqx '[0-9a-f]{64}' "$FAKE_DATA/sre-simulator-auth/auth-session-secret" || fail "the new auth-session-secret must be generated"
assert_contains "-n sre-simulator rollout restart deployment.apps/sre-simulator-frontend deployment.apps/sre-simulator-backend" "$FAKE_LOG"
assert_contains "-n sre-simulator rollout status deployment.apps/sre-simulator-frontend --timeout=6m" "$FAKE_LOG"
assert_contains "-n sre-simulator rollout status deployment.apps/sre-simulator-backend --timeout=6m" "$FAKE_LOG"
assert_contains "holds GitHub OAuth keys: run make oci-refresh" "$TMP_DIR/out"
assert_pinned
assert_values_hidden "$TMP_DIR/out"
assert_work_dir_removed

# New GitHub answers replace the kept ones.
reset_fakes
existing_all
answers "$TS_SITE" "$TS_PRIVATE" "$GH_ID-new" "$GH_PRIVATE-new"
OCI_SECRETS_REPLACE="sre-simulator-auth" run_secrets "$TMP_DIR/out"
[ "$CASE_RC" -eq 0 ] || fail "replacing the auth Secret must succeed: $(cat "$TMP_DIR/out")"
[ "$(value_of sre-simulator-auth github-client-id)" = "$GH_ID-new" ] || fail "github-client-id must take the new answer"
[ "$(value_of sre-simulator-auth github-client-secret)" = "$GH_PRIVATE-new" ] || fail "github-client-secret must take the new answer"
# Without Deployments (before the first oci-deploy) nothing restarts.
assert_not_contains "rollout" "$FAKE_LOG"
assert_contains "No Deployment of release 'sre-simulator' reads these Secrets yet" "$TMP_DIR/out"
assert_contains "holds GitHub OAuth keys: run make oci-refresh" "$TMP_DIR/out"

# The OpenRouter Secret feeds only the backend.
reset_fakes
existing_all
answers "$OR_ANSWER-new"
FAKE_DEPLOYS="$DEPLOYS" OCI_SECRETS_REPLACE=openrouter run_secrets "$TMP_DIR/out"
[ "$CASE_RC" -eq 0 ] || fail "replacing the OpenRouter Secret must succeed: $(cat "$TMP_DIR/out")"
assert_contains "-n sre-simulator rollout restart deployment.apps/sre-simulator-backend" "$FAKE_LOG"
assert_not_contains "deployment.apps/sre-simulator-frontend" "$FAKE_LOG"

# A Secret recreated under running pods restarts them too.
reset_fakes
existing openrouter "api-key=$OR_ANSWER"
existing sre-simulator-auth "turnstile-site-key=$TS_SITE"
answers "$DB_URL"
FAKE_DEPLOYS="$DEPLOYS" run_secrets "$TMP_DIR/out"
[ "$CASE_RC" -eq 0 ] || fail "recreating the DB Secret must succeed: $(cat "$TMP_DIR/out")"
assert_contains "Created secret 'neon-db'." "$TMP_DIR/out"
assert_contains "-n sre-simulator rollout restart deployment.apps/sre-simulator-backend" "$FAKE_LOG"
assert_not_contains "deployment.apps/sre-simulator-frontend" "$FAKE_LOG"

reset_fakes
existing neon-db "connection-string=$DB_URL"
existing openrouter "api-key=$OR_ANSWER"
answers "$TS_SITE" "$TS_PRIVATE" "" ""
FAKE_DEPLOYS="$DEPLOYS" run_secrets "$TMP_DIR/out"
[ "$CASE_RC" -eq 0 ] || fail "recreating the auth Secret must succeed: $(cat "$TMP_DIR/out")"
assert_contains "Created secret 'sre-simulator-auth'." "$TMP_DIR/out"
assert_contains "-n sre-simulator rollout restart deployment.apps/sre-simulator-frontend deployment.apps/sre-simulator-backend" "$FAKE_LOG"

# Deployments are found by their release and component labels, whatever the
# release name makes of their names; another release's are left alone.
reset_fakes
existing_all
answers "$TS_SITE" "$TS_PRIVATE" "" ""
FAKE_DEPLOYS="game:frontend:game-sre-simulator-frontend game:backend:game-sre-simulator-backend $DEPLOYS" \
  E2E_RELEASE=game OCI_SECRETS_REPLACE=sre-simulator-auth run_secrets "$TMP_DIR/out"
[ "$CASE_RC" -eq 0 ] || fail "restarting a non-default release must succeed: $(cat "$TMP_DIR/out")"
assert_contains "get deployment -l app.kubernetes.io/instance=game,app.kubernetes.io/component=backend -o name" "$FAKE_LOG"
assert_contains "rollout restart deployment.apps/game-sre-simulator-frontend deployment.apps/game-sre-simulator-backend" "$FAKE_LOG"
assert_not_contains "deployment.apps/sre-simulator-" "$FAKE_LOG"

# A restart that never becomes ready fails the run.
reset_fakes
existing_all
answers "$OR_ANSWER-new"
FAKE_DEPLOYS="$DEPLOYS" FAKE_ROLLOUT_OK=false OCI_SECRETS_REPLACE=openrouter \
  run_secrets "$TMP_DIR/out"
[ "$CASE_RC" -ne 0 ] || fail "a failed rollout must fail the run"
assert_contains "deployment.apps/sre-simulator-backend is not ready after the restart" "$TMP_DIR/out"

# A context that stops pointing at the box while the prompts wait (the
# kubeconfig edited in another terminal) stops the run before any write.
reset_fakes
answers "$DB_URL" "$OR_ANSWER" "$TS_SITE" "$TS_PRIVATE" "" ""
FAKE_PINNED_SERVER="https://aks-prod.hcp.westeurope.azmk8s.io:443" run_secrets "$TMP_DIR/out"
[ "$CASE_RC" -ne 0 ] || fail "a pinned context that moved must abort"
assert_contains "context 'sre-simulator-oci' now points at https://aks-prod" "$TMP_DIR/out"
assert_not_contains "create" "$FAKE_LOG"
assert_work_dir_removed

# A name that is none of the three is refused before the cluster is touched.
reset_fakes
OCI_SECRETS_REPLACE="neon-bd" run_secrets "$TMP_DIR/out"
[ "$CASE_RC" -ne 0 ] || fail "an unknown OCI_SECRETS_REPLACE name must be refused"
assert_contains "OCI_SECRETS_REPLACE names 'neon-bd'" "$TMP_DIR/out"
[ ! -s "$FAKE_LOG" ] || fail "kubectl must not run for a bad OCI_SECRETS_REPLACE"

# --- an API error other than NotFound stops before any prompt ----------------

reset_fakes
answers "$DB_URL" "$OR_ANSWER" "$TS_SITE" "$TS_PRIVATE" "" ""
FAKE_GET_ERROR='Error from server (Forbidden): secrets "neon-db" is forbidden' \
  run_secrets "$TMP_DIR/out"
[ "$CASE_RC" -ne 0 ] || fail "a Forbidden get must abort"
assert_contains "cannot check whether secret/neon-db exists: Error from server (Forbidden)" "$TMP_DIR/out"
assert_not_contains "Neon Postgres connection string" "$TMP_DIR/out"
assert_not_contains "create" "$FAKE_LOG"
assert_work_dir_removed

# Every check runs before the first prompt: an error on the last Secret still
# comes before the first Secret's question.
reset_fakes
FAKE_GET_ERROR='Unable to connect to the server: net/http: TLS handshake timeout' \
  FAKE_GET_ERROR_FOR=sre-simulator-auth run_secrets "$TMP_DIR/out"
[ "$CASE_RC" -ne 0 ] || fail "a timeout on the last check must abort"
assert_contains "cannot check whether secret/sre-simulator-auth exists: Unable to connect" "$TMP_DIR/out"
assert_not_contains "Neon Postgres connection string" "$TMP_DIR/out"
assert_not_contains "create" "$FAKE_LOG"

# --- empty or partial input aborts before anything is written ----------------

reset_fakes
answers "$DB_URL" "" "$TS_SITE" "$TS_PRIVATE" "" ""
FAKE_NS_EXISTS=false run_secrets "$TMP_DIR/out"
[ "$CASE_RC" -ne 0 ] || fail "an empty value must abort"
assert_contains "empty value for 'api-key'" "$TMP_DIR/out"
assert_not_contains "create" "$FAKE_LOG"
assert_values_hidden "$TMP_DIR/out"
assert_work_dir_removed

reset_fakes
: >"$ANSWERS"
run_secrets "$TMP_DIR/out"
[ "$CASE_RC" -ne 0 ] || fail "end of input must abort"
assert_contains "empty value for 'connection-string'" "$TMP_DIR/out"
assert_not_contains "create" "$FAKE_LOG"

reset_fakes
answers "$DB_URL" "$OR_ANSWER" "$TS_SITE" "$TS_PRIVATE" "$GH_ID" ""
run_secrets "$TMP_DIR/out"
[ "$CASE_RC" -ne 0 ] || fail "one GitHub OAuth key alone must abort"
assert_contains "give both github-client-id and github-client-secret, or neither" "$TMP_DIR/out"
assert_not_contains "create" "$FAKE_LOG"
assert_work_dir_removed

reset_fakes
existing neon-db "connection-string=$DB_URL"
OCI_SECRETS_TTY=/nonexistent/tty run_secrets "$TMP_DIR/out"
[ "$CASE_RC" -ne 0 ] || fail "a missing terminal must abort when a value is needed"
assert_contains "cannot read from /nonexistent/tty" "$TMP_DIR/out"
assert_not_contains "create" "$FAKE_LOG"

# --- make oci-secrets ---------------------------------------------------------

# The target passes the Make-level names and OCI_SECRETS_REPLACE through.
reset_fakes
existing pg "connection-string=$DB_URL"
existing openrouter "api-key=$OR_ANSWER"
existing sre-simulator-auth "turnstile-site-key=$TS_SITE"
answers "$OR_ANSWER-new"
set +e
OCI_SECRETS_TTY="$ANSWERS" TMPDIR="$WORK_TMP" \
  make -s -C "$ROOT_DIR" oci-secrets E2E_ENV_FILE=/dev/null OCI_ENV_FILE=/dev/null \
  DB_SECRET_NAME=pg OCI_NAMESPACE=game OCI_SECRETS_REPLACE=openrouter >"$TMP_DIR/out" 2>&1
CASE_RC=$?
set -e
[ "$CASE_RC" -eq 0 ] || fail "make oci-secrets must succeed: $(cat "$TMP_DIR/out")"
assert_contains "Secret 'pg' exists; skipped" "$TMP_DIR/out"
assert_contains "-n game replace -f -" "$FAKE_LOG"
assert_values_hidden "$TMP_DIR/out"

reset_fakes
set +e
FAKE_CONTEXT=aks-prod make -s -C "$ROOT_DIR" oci-secrets E2E_ENV_FILE=/dev/null OCI_ENV_FILE=/dev/null >"$TMP_DIR/out" 2>&1
CASE_RC=$?
set -e
[ "$CASE_RC" -ne 0 ] || fail "make oci-secrets must refuse a non-OCI context"
assert_not_contains "create" "$FAKE_LOG"

echo "oci secrets checks passed."
