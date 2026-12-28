#!/usr/bin/env bash
# Regression tests for scripts/oci-deploy.sh against fake kubectl, docker and
# helm binaries. Nothing here reaches a cluster or a registry.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TMP_DIR="$(mktemp -d)"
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

# kubectl: answers from FAKE_* variables and logs every call.
cat >"$BIN/kubectl" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' "$*" >>"${FAKE_LOG:?}"
case "$*" in
  "config view --minify -o jsonpath={.clusters[0].cluster.server}")
    printf '%s' "${FAKE_SERVER:-}" ;;
  "config current-context")
    printf '%s\n' "${FAKE_CONTEXT:-sre-simulator-oci}" ;;
  "get nodes")
    [ "${FAKE_API_UP:-true}" = true ] || exit 1 ;;
  "get nodes --no-headers")
    printf '%b' "${FAKE_NODES:-}" ;;
  *" get secret/sre-simulator-auth -o go-template="*)
    all="$*"
    key="${all#*index .data \"}"
    key="${key%%\"*}"
    case " ${FAKE_AUTH_KEYS-auth-session-secret anti-abuse-hmac-secret turnstile-site-key turnstile-secret-key} " in
      *" $key "*) printf 'present' ;;
    esac ;;
  *" get secret/neon-db -o go-template="*)
    [ "${FAKE_DB_KEY_PRESENT:-true}" = true ] && printf 'present' ;;
  *" get secret/ghcr-pull -o go-template="*)
    [ "${FAKE_PULL_KEY_PRESENT:-true}" = true ] && printf 'present' ;;
  *" get secret/"*"-o go-template="*)
    [ "${FAKE_OPENROUTER_KEY_PRESENT:-true}" = true ] && printf 'present' ;;
  *" get secret/"*)
    all="$*"
    name="${all##*secret/}"
    case " ${FAKE_SECRETS:-} " in
      *" $name "*) ;;
      *) echo "Error from server (NotFound): secrets \"$name\" not found" >&2; exit 1 ;;
    esac ;;
  "wait --for=delete "*)
    [ "${FAKE_WAIT_OK:-true}" = true ] || exit 1 ;;
  # The maintenance banner: `get deployment` answers FAKE_BACKEND_DEPLOYED;
  # `exec` logs its argv bracketed one per word to FAKE_EXEC_LOG, so empty and
  # spaced arguments stay visible, and answers like the backend's script.
  # The backend repository guard: "<image>|<pull secret names>", or nothing
  # when there is no Deployment.
  *" get deployment "*"--ignore-not-found"*)
    [ "${FAKE_LIVE_READ_OK:-true}" = true ] || { echo "Unable to connect" >&2; exit 1; }
    [ -z "${FAKE_LIVE_BACKEND:-}" ] || printf '%s|%s' "$FAKE_LIVE_BACKEND" "${FAKE_LIVE_PULL_SECRET:-}" ;;
  *" get deployment "*)
    [ "${FAKE_BACKEND_DEPLOYED:-true}" = true ] || exit 1 ;;
  *" exec deployment/"*)
    for arg in "$@"; do printf '[%s]' "$arg"; done >>"${FAKE_EXEC_LOG:?}"
    printf '\n' >>"$FAKE_EXEC_LOG"
    case " $* " in
      *"/maintenance.js on "*)
        rc="${FAKE_EXEC_ON_RC:-0}"
        [ "$rc" != 0 ] || echo "[maintenance] on until 2026-12-13T12:15:00.000Z (15 min, default)" ;;
      *) rc="${FAKE_EXEC_OFF_RC:-0}"
        [ "$rc" != 0 ] || echo "[maintenance] off" ;;
    esac
    [ "$rc" = 0 ] || echo "[maintenance] simulated failure" >&2
    exit "$rc" ;;
  "get namespace "*|"create namespace "*|"delete namespace "*|*"apply"*) ;;
esac
EOF

# docker: only `buildx imagetools inspect --format {{json .Manifest}}`, which
# prints FAKE_MANIFEST_<component>, and logs the image it was asked for.
cat >"$BIN/docker" <<'EOF'
#!/usr/bin/env bash
printf 'docker %s\n' "$*" >>"${FAKE_LOG:?}"
[ "${FAKE_INSPECT_OK:-true}" = true ] || exit 1
case "$*" in
  *frontend*) printf '%s\n' "${FAKE_MANIFEST_frontend:-}" ;;
  *backend*) printf '%s\n' "${FAKE_MANIFEST_backend:-}" ;;
esac
EOF

# helm: records its arguments, copies every --values file, then exits FAKE_HELM_RC.
cat >"$BIN/helm" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' "$@" >"${FAKE_HELM_ARGS:?}"
printf 'helm %s\n' "$1" >>"${FAKE_EXEC_LOG:?}"
prev=""
for arg in "$@"; do
  if [ "$prev" = "--values" ] && [ -f "$arg" ]; then cat "$arg" >>"${FAKE_HELM_VALUES:?}"; fi
  prev=$arg
done
exit "${FAKE_HELM_RC:-0}"
EOF
# dig: prints FAKE_DIG (CNAME targets and A records, as `dig +short` does).
cat >"$BIN/dig" <<'EOF'
#!/usr/bin/env bash
printf '%b' "${FAKE_DIG:-}"
exit "${FAKE_DIG_RC:-0}"
EOF

# terraform: only `output -raw public_ip`, answered from FAKE_TF_IP. Logs the
# directory it ran in and the backend credential it was handed.
cat >"$BIN/terraform" <<'EOF'
#!/usr/bin/env bash
printf 'dir=%s args=%s key=%s\n' "$PWD" "$*" "${AWS_ACCESS_KEY_ID:-}" >>"${FAKE_TF_LOG:?}"
[ -n "${FAKE_TF_IP:-}" ] || exit 1
printf '%s' "$FAKE_TF_IP"
EOF
# curl: only the readiness probe. Logs its arguments and answers 200.
cat >"$BIN/curl" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' "$*" >>"${FAKE_CURL_LOG:?}"
printf '200'
EOF
# sleep: only the maintenance banner's lead wait. Logs instead of waiting.
cat >"$BIN/sleep" <<'EOF'
#!/usr/bin/env bash
printf 'sleep %s\n' "$*" >>"${FAKE_EXEC_LOG:?}"
EOF
chmod +x "$BIN/kubectl" "$BIN/docker" "$BIN/helm" "$BIN/dig" "$BIN/terraform" "$BIN/curl" "$BIN/sleep"

export PATH="$BIN:$PATH"
export KUBECONFIG="$TMP_DIR/kubeconfig"
: >"$KUBECONFIG"
export FAKE_LOG="$TMP_DIR/kubectl.log"
export FAKE_HELM_ARGS="$TMP_DIR/helm-args.txt"
export FAKE_HELM_VALUES="$TMP_DIR/helm-values.yaml"
export FAKE_TF_LOG="$TMP_DIR/terraform.log"
export FAKE_CURL_LOG="$TMP_DIR/curl.log"
export FAKE_EXEC_LOG="$TMP_DIR/exec.log"

# Each case runs in a fresh subshell that sources the helpers, as the Make
# recipes do.
run_case() { # <output-file> <shell snippet>
  local out=$1 snippet=$2
  : >"$FAKE_LOG"
  : >"$FAKE_HELM_ARGS"
  : >"$FAKE_HELM_VALUES"
  : >"$FAKE_EXEC_LOG"
  set +e
  (
    cd "$ROOT_DIR"
    # shellcheck disable=SC1091
    CLUSTER_FLAVOR=oci source scripts/select-deploy.sh
    eval "$snippet"
  ) >"$out" 2>&1
  CASE_RC=$?
  set -e
}

# --- cluster_login ----------------------------------------------------------

# A context aimed anywhere but the tunnelled API is refused before any call
# that acts on the cluster -- the guard oci-down relies on.
FAKE_SERVER="https://aks-prod.hcp.westeurope.azmk8s.io:443" FAKE_CONTEXT="aks-prod" \
  run_case "$TMP_DIR/out" 'cluster_login'
[ "$CASE_RC" -ne 0 ] || fail "cluster_login must refuse a non-OCI context"
assert_contains "does not target the OCI box" "$TMP_DIR/out"
assert_contains "aks-prod" "$TMP_DIR/out"
assert_not_contains "get nodes" "$FAKE_LOG"

# The tunnel address alone is not unique: Rancher Desktop serves the same one.
FAKE_SERVER="https://127.0.0.1:6443" FAKE_CONTEXT="rancher-desktop" \
  run_case "$TMP_DIR/out" 'cluster_login'
[ "$CASE_RC" -ne 0 ] || fail "cluster_login must refuse another context on the same address"
assert_contains "rancher-desktop (expected sre-simulator-oci)" "$TMP_DIR/out"
assert_not_contains "get nodes" "$FAKE_LOG"

FAKE_SERVER="https://127.0.0.1:6443" FAKE_API_UP=false run_case "$TMP_DIR/out" 'cluster_login'
[ "$CASE_RC" -ne 0 ] || fail "cluster_login must fail when the API is unreachable"
assert_contains "open the tunnel first" "$TMP_DIR/out"

FAKE_SERVER="https://127.0.0.1:6443" run_case "$TMP_DIR/out" 'cluster_login'
[ "$CASE_RC" -eq 0 ] || fail "cluster_login must accept the tunnelled API: $(cat "$TMP_DIR/out")"

FAKE_SERVER="https://10.0.0.5:6443" OCI_KUBE_API_SERVER="https://10.0.0.5:6443" \
  FAKE_CONTEXT="box" OCI_KUBE_CONTEXT="box" run_case "$TMP_DIR/out" 'cluster_login'
[ "$CASE_RC" -eq 0 ] || fail "OCI_KUBE_API_SERVER and OCI_KUBE_CONTEXT must override the expectation"

# --- print_cluster_login_summary ---------------------------------------------

FAKE_SERVER="https://127.0.0.1:6443" \
  FAKE_NODES='n1 Ready <none> 1d v1\nn2 NotReady <none> 1d v1\nn3 Ready,SchedulingDisabled <none> 1d v1\n' \
  run_case "$TMP_DIR/out" 'print_cluster_login_summary'
assert_contains "Nodes ready: 2/3" "$TMP_DIR/out"

FAKE_NODES='' run_case "$TMP_DIR/out" 'print_cluster_login_summary'
assert_contains "Nodes ready: 0/0" "$TMP_DIR/out"

# --- inspect_release_image / prepare_release_images --------------------------

FE=sha256:1111111111111111111111111111111111111111111111111111111111111111
BE=sha256:2222222222222222222222222222222222222222222222222222222222222222

index_json() { # <digest> <platform>...
  local digest=$1; shift
  local entries="" platform
  for platform in "$@"; do
    entries+="${entries:+,}{\"platform\":{\"os\":\"${platform%%/*}\",\"architecture\":\"${platform#*/}\"}}"
  done
  printf '{"mediaType":"application/vnd.oci.image.index.v1+json","digest":"%s","manifests":[%s]}' "$digest" "$entries"
}
SINGLE_JSON='{"mediaType":"application/vnd.docker.distribution.manifest.v2+json","digest":"sha256:3c06"}'

FAKE_MANIFEST_backend="$(index_json "$BE" linux/amd64 unknown/unknown)" \
  run_case "$TMP_DIR/out" 'inspect_release_image ghcr.io/o/sre-simulator-backend v1'
[ "$CASE_RC" -ne 0 ] || fail "an amd64-only index must be refused"
assert_contains "advertises no linux/arm64 manifest" "$TMP_DIR/out"
assert_contains "linux/amd64" "$TMP_DIR/out"

# A single-platform image is what v0.5.x published; say that, not "log in".
FAKE_MANIFEST_backend="$SINGLE_JSON" \
  run_case "$TMP_DIR/out" 'inspect_release_image ghcr.io/o/sre-simulator-backend latest'
[ "$CASE_RC" -ne 0 ] || fail "a single-platform image must be refused"
assert_contains "is a single-platform image" "$TMP_DIR/out"
assert_not_contains "logged in" "$TMP_DIR/out"

FAKE_MANIFEST_backend="$(index_json "$BE" linux/amd64 linux/arm64)" \
  run_case "$TMP_DIR/out" 'inspect_release_image ghcr.io/o/sre-simulator-backend v1'
[ "$CASE_RC" -eq 0 ] || fail "a multi-arch index must pass: $(cat "$TMP_DIR/out")"
assert_contains "$BE" "$TMP_DIR/out"

FAKE_INSPECT_OK=false run_case "$TMP_DIR/out" 'inspect_release_image ghcr.io/o/sre-simulator-backend v1'
[ "$CASE_RC" -ne 0 ] || fail "an unreadable manifest must fail"
assert_contains "Cannot read the image manifest" "$TMP_DIR/out"

# shellcheck disable=SC2016 # expanded inside the case's subshell, after sourcing
FAKE_MANIFEST_frontend="$(index_json "$FE" linux/arm64)" FAKE_MANIFEST_backend="$(index_json "$BE" linux/arm64)" \
  run_case "$TMP_DIR/out" 'prepare_release_images sre-simulator latest && echo "FE=$OCI_FRONTEND_DIGEST BE=$OCI_BACKEND_DIGEST"'
[ "$CASE_RC" -eq 0 ] || fail "prepare_release_images must succeed: $(cat "$TMP_DIR/out")"
assert_contains "FE=$FE BE=$BE" "$TMP_DIR/out"

FAKE_MANIFEST_frontend="$(index_json "$FE" linux/arm64)" FAKE_MANIFEST_backend="$(index_json "" linux/arm64)" \
  run_case "$TMP_DIR/out" 'prepare_release_images sre-simulator latest'
[ "$CASE_RC" -ne 0 ] || fail "an unresolvable digest must stop the deploy"
assert_contains "Cannot resolve a digest" "$TMP_DIR/out"

# --- OCI_BACKEND_IMAGE_REPOSITORY -------------------------------------------

CUSTOM=ghcr.io/example/custom-backend
PUBLIC=ghcr.io/tuxerrante/sre-simulator-backend

# The manifest check reads the overriding repository at the same tag, and the
# frontend stays on the released image.
OCI_BACKEND_IMAGE_REPOSITORY="$CUSTOM" \
  FAKE_MANIFEST_frontend="$(index_json "$FE" linux/arm64)" FAKE_MANIFEST_backend="$(index_json "$BE" linux/arm64)" \
  run_case "$TMP_DIR/out" 'prepare_release_images sre-simulator v0.6.0'
[ "$CASE_RC" -eq 0 ] || fail "an overriding backend repository must be checked: $(cat "$TMP_DIR/out")"
assert_contains "inspect $CUSTOM:v0.6.0" "$FAKE_LOG"
assert_contains "inspect ghcr.io/tuxerrante/sre-simulator-frontend:v0.6.0" "$FAKE_LOG"
assert_not_contains "$PUBLIC" "$FAKE_LOG"
assert_contains "Backend image: $CUSTOM:v0.6.0" "$TMP_DIR/out"

# A custom image without the arm64 leg is refused like the released one, with
# advice that fits it.
OCI_BACKEND_IMAGE_REPOSITORY="$CUSTOM" \
  FAKE_MANIFEST_frontend="$(index_json "$FE" linux/arm64)" FAKE_MANIFEST_backend="$(index_json "$BE" linux/amd64)" \
  run_case "$TMP_DIR/out" 'prepare_release_images sre-simulator v0.6.0'
[ "$CASE_RC" -ne 0 ] || fail "an amd64-only custom backend must be refused"
assert_contains "$CUSTOM:v0.6.0 advertises no linux/arm64 manifest" "$TMP_DIR/out"
assert_not_contains "build-push.yml" "$TMP_DIR/out"

for good in "$CUSTOM" localhost:5000/backend registry.example.org:8443/team_a/my--backend.v2 ''; do
  OCI_BACKEND_IMAGE_REPOSITORY="$good" run_case "$TMP_DIR/out" 'require_oci_image_settings'
  [ "$CASE_RC" -eq 0 ] || fail "OCI_BACKEND_IMAGE_REPOSITORY='$good' must be accepted: $(cat "$TMP_DIR/out")"
done
for bad in "$CUSTOM:v1" "$CUSTOM@$BE" "$CUSTOM:v1@$BE" registry.example.org:8443/backend:v1; do
  OCI_BACKEND_IMAGE_REPOSITORY="$bad" run_case "$TMP_DIR/out" 'require_oci_image_settings'
  [ "$CASE_RC" -ne 0 ] || fail "OCI_BACKEND_IMAGE_REPOSITORY='$bad' must be refused"
  assert_contains "must not contain a tag or digest, got '$bad'" "$TMP_DIR/out"
done
for bad in custom-backend example/custom-backend https://ghcr.io/example/backend ghcr.io/ ghcr.io/Example/backend \
  "ghcr.io/example/backend/" "ghcr.io//backend" "$CUSTOM " "ghcr.io/example/a\"b" $'ghcr.io/example/a\nb'; do
  OCI_BACKEND_IMAGE_REPOSITORY="$bad" run_case "$TMP_DIR/out" 'require_oci_image_settings'
  [ "$CASE_RC" -ne 0 ] || fail "OCI_BACKEND_IMAGE_REPOSITORY='$bad' must be refused"
  assert_contains "is not a full lowercase image repository" "$TMP_DIR/out"
done
for bad in "ghcr,pull" Ghcr "-ghcr" "a b"; do
  OCI_IMAGE_PULL_SECRET="$bad" run_case "$TMP_DIR/out" 'require_oci_image_settings'
  [ "$CASE_RC" -ne 0 ] || fail "OCI_IMAGE_PULL_SECRET='$bad' must be refused"
done

# The guard: leaving the running repository takes an explicit name.
GUARD="oci_guard_backend_repository sre-simulator '$TMP_DIR/guard-route.env'"
export E2E_RELEASE=sre-simulator
for live in "$CUSTOM:v0.6.0@$BE" "$CUSTOM@$BE" "$CUSTOM:v0.6.0" "$CUSTOM"; do
  FAKE_LIVE_BACKEND="$live" FAKE_LIVE_PULL_SECRET=ghcr-pull run_case "$TMP_DIR/out" "$GUARD"
  [ "$CASE_RC" -ne 0 ] || fail "dropping the override from '$live' must be refused"
  assert_contains "the running release: $CUSTOM" "$TMP_DIR/out"
  assert_contains "set OCI_BACKEND_IMAGE_REPOSITORY=$CUSTOM (" "$TMP_DIR/out"
  assert_contains "pass OCI_BACKEND_IMAGE_REPOSITORY=$PUBLIC once" "$TMP_DIR/out"
done
FAKE_LIVE_BACKEND="localhost:5000/backend" run_case "$TMP_DIR/out" "$GUARD"
assert_contains "the running release: localhost:5000/backend" "$TMP_DIR/out"
FAKE_LIVE_BACKEND="$CUSTOM:v1" OCI_BACKEND_IMAGE_REPOSITORY="$PUBLIC" run_case "$TMP_DIR/out" "$GUARD"
[ "$CASE_RC" -eq 0 ] || fail "naming the released image must allow the way back: $(cat "$TMP_DIR/out")"
assert_contains "changes from $CUSTOM to $PUBLIC" "$TMP_DIR/out"
FAKE_LIVE_BACKEND="$PUBLIC:v1" OCI_BACKEND_IMAGE_REPOSITORY="$CUSTOM" run_case "$TMP_DIR/out" "$GUARD"
[ "$CASE_RC" -eq 0 ] || fail "a first switch to a custom image must pass: $(cat "$TMP_DIR/out")"
# The unchanged default, and a first deploy, say nothing.
FAKE_LIVE_BACKEND="$PUBLIC:v1@$BE" run_case "$TMP_DIR/out" "$GUARD"
[ "$CASE_RC:$(wc -c <"$TMP_DIR/out" | tr -d ' ')" = 0:0 ] || fail "the default must pass silently: $(cat "$TMP_DIR/out")"
run_case "$TMP_DIR/out" "$GUARD"
[ "$CASE_RC:$(wc -c <"$TMP_DIR/out" | tr -d ' ')" = 0:0 ] || fail "a first deploy must pass silently: $(cat "$TMP_DIR/out")"
# Same repository, pull secret left out: allowed, since the package may have
# become public, but said.
FAKE_LIVE_BACKEND="$CUSTOM:v1" FAKE_LIVE_PULL_SECRET=ghcr-pull OCI_BACKEND_IMAGE_REPOSITORY="$CUSTOM" \
  run_case "$TMP_DIR/out" "$GUARD"
[ "$CASE_RC" -eq 0 ] || fail "a dropped pull secret is a warning, not a refusal"
assert_contains "with Secret 'ghcr-pull', but OCI_IMAGE_PULL_SECRET is" "$TMP_DIR/out"
# A failed read is not "nothing deployed".
FAKE_LIVE_READ_OK=false run_case "$TMP_DIR/out" "$GUARD"
[ "$CASE_RC" -ne 0 ] || fail "an unreadable Deployment must stop the deploy"
# A rebuilt box has no Deployment: the recorded repository decides, for its
# own namespace only.
printf 'NS=sre-simulator\nBACKEND_IMAGE_REPOSITORY=%s\n' "$CUSTOM" >"$TMP_DIR/guard-route.env"
run_case "$TMP_DIR/out" "$GUARD"
[ "$CASE_RC" -ne 0 ] || fail "the recorded repository must be honoured without a Deployment"
assert_contains "the last recorded deployment ($TMP_DIR/guard-route.env): $CUSTOM" "$TMP_DIR/out"
printf 'NS=other\nBACKEND_IMAGE_REPOSITORY=%s\n' "$CUSTOM" >"$TMP_DIR/guard-route.env"
run_case "$TMP_DIR/out" "$GUARD"
[ "$CASE_RC" -eq 0 ] || fail "another namespace's record must not count: $(cat "$TMP_DIR/out")"

# --- helm_deploy_sre --------------------------------------------------------

export E2E_RELEASE=sre-simulator OCI_INGRESS_HOST=sre.example.org DB_SECRET_NAME=neon-db
export OCI_OPENROUTER_SECRET_NAME=openrouter OCI_OPENROUTER_MODEL=vendor/base:free
export OCI_FRONTEND_DIGEST="$FE" OCI_BACKEND_DIGEST="$BE"
DEPLOY='helm_deploy_sre sre-simulator v0.6.0 probe-token'

OCI_OPENROUTER_MODEL='' FAKE_SECRETS="neon-db openrouter" run_case "$TMP_DIR/out" "$DEPLOY"
[ "$CASE_RC" -ne 0 ] || fail "a missing base model must stop the deploy"
assert_contains "OCI_OPENROUTER_MODEL is required" "$TMP_DIR/out"
[ ! -s "$FAKE_HELM_ARGS" ] || fail "helm must not run without a base model"

FAKE_SECRETS="neon-db" run_case "$TMP_DIR/out" "$DEPLOY"
[ "$CASE_RC" -ne 0 ] || fail "a missing OpenRouter secret must stop the deploy"
assert_contains "OpenRouter secret 'openrouter' was not found" "$TMP_DIR/out"
[ ! -s "$FAKE_HELM_ARGS" ] || fail "helm must not run without the OpenRouter secret"

FAKE_SECRETS="neon-db openrouter" FAKE_OPENROUTER_KEY_PRESENT=false run_case "$TMP_DIR/out" "$DEPLOY"
[ "$CASE_RC" -ne 0 ] || fail "an OpenRouter secret without its key must stop the deploy"
assert_contains "has no 'api-key' key" "$TMP_DIR/out"
[ ! -s "$FAKE_HELM_ARGS" ] || fail "helm must not run without the OpenRouter key"

FAKE_SECRETS="openrouter" run_case "$TMP_DIR/out" "$DEPLOY"
[ "$CASE_RC" -ne 0 ] || fail "a missing DB secret must stop the deploy"
assert_contains "DB secret 'neon-db' was not found" "$TMP_DIR/out"

FAKE_SECRETS="neon-db openrouter" FAKE_DB_KEY_PRESENT=false run_case "$TMP_DIR/out" "$DEPLOY"
[ "$CASE_RC" -ne 0 ] || fail "a DB secret without its connection-string key must stop the deploy"
assert_contains "has no 'connection-string' key" "$TMP_DIR/out"
[ ! -s "$FAKE_HELM_ARGS" ] || fail "helm must not run without the DB connection string"

ALL_SECRETS="neon-db openrouter sre-simulator-auth"

FAKE_SECRETS="neon-db openrouter" run_case "$TMP_DIR/out" "$DEPLOY"
[ "$CASE_RC" -ne 0 ] || fail "a missing auth secret must stop the deploy"
assert_contains "Auth secret 'sre-simulator-auth' was not found" "$TMP_DIR/out"
[ ! -s "$FAKE_HELM_ARGS" ] || fail "helm must not run without the auth secret"

# Each required key on its own: the profile reads all four without `optional`.
for missing in auth-session-secret anti-abuse-hmac-secret turnstile-site-key turnstile-secret-key; do
  keys=" auth-session-secret anti-abuse-hmac-secret turnstile-site-key turnstile-secret-key "
  FAKE_AUTH_KEYS="${keys/ $missing / }" FAKE_SECRETS="$ALL_SECRETS" run_case "$TMP_DIR/out" "$DEPLOY"
  [ "$CASE_RC" -ne 0 ] || fail "an auth secret without '$missing' must stop the deploy"
  assert_contains "has no '$missing' key" "$TMP_DIR/out"
  [ ! -s "$FAKE_HELM_ARGS" ] || fail "helm must not run without '$missing'"
done

# A custom name reaches both components.
OCI_AUTH_SECRET_NAME=custom-auth FAKE_SECRETS="neon-db openrouter custom-auth" \
  run_case "$TMP_DIR/out" "$DEPLOY"
[ "$CASE_RC" -eq 0 ] || fail "OCI_AUTH_SECRET_NAME must be honoured: $(cat "$TMP_DIR/out")"
assert_contains "frontend.auth.existingSecretName=custom-auth" "$FAKE_HELM_ARGS"
assert_contains "backend.auth.existingSecretName=custom-auth" "$FAKE_HELM_ARGS"

# One OAuth key without the other is a half-finished setup.
FAKE_AUTH_KEYS="auth-session-secret anti-abuse-hmac-secret turnstile-site-key turnstile-secret-key github-client-id" \
  FAKE_SECRETS="$ALL_SECRETS" run_case "$TMP_DIR/out" "$DEPLOY"
[ "$CASE_RC" -ne 0 ] || fail "a lone github-client-id must stop the deploy"
assert_contains "only one of github-client-id / github-client-secret" "$TMP_DIR/out"
[ ! -s "$FAKE_HELM_ARGS" ] || fail "helm must not run with half the OAuth keys"

# Both OAuth keys, plus the optional callback and Turnstile hostname, turn
# GitHub login on and wire the optional keys.
FAKE_AUTH_KEYS="auth-session-secret anti-abuse-hmac-secret turnstile-site-key turnstile-secret-key github-client-id github-client-secret github-callback-url turnstile-expected-hostname" \
  FAKE_SECRETS="$ALL_SECRETS" run_case "$TMP_DIR/out" "$DEPLOY"
[ "$CASE_RC" -eq 0 ] || fail "a deploy with GitHub login must succeed: $(cat "$TMP_DIR/out")"
for arg in \
  "frontend.auth.githubOAuthEnabled=true" \
  "frontend.auth.githubCallbackUrlKey=github-callback-url" \
  "backend.auth.turnstileExpectedHostnameKey=turnstile-expected-hostname"; do
  assert_contains "$arg" "$FAKE_HELM_ARGS"
done
assert_contains "https://sre.example.org/api/auth/github/callback" "$TMP_DIR/out"

OCI_OPENROUTER_MODEL_CHAT=vendor/chat:free FAKE_SECRETS="$ALL_SECRETS" \
  run_case "$TMP_DIR/out" "$DEPLOY"
[ "$CASE_RC" -eq 0 ] || fail "the happy path must deploy: $(cat "$TMP_DIR/out")"
for arg in \
  "./helm/sre-simulator/values-oci.yaml" \
  "ai.openrouter.model=vendor/base:free" \
  "ai.openrouter.credentials.existingSecretName=openrouter" \
  "ai.openrouter.credentials.key=api-key" \
  "ai.openrouter.routeModels.chat=vendor/chat:free" \
  "database.existingSecretName=neon-db" \
  "sre-simulator-oci" \
  "ai.liveProbeToken=probe-token" \
  "frontend.auth.existingSecretName=sre-simulator-auth" \
  "backend.auth.existingSecretName=sre-simulator-auth"; do
  assert_contains "$arg" "$FAKE_HELM_ARGS"
done
# Without OAuth keys GitHub login stays at the profile's off, and the optional
# keys are not wired: a secretKeyRef to an absent key fails the pod.
assert_contains "GitHub login off" "$TMP_DIR/out"
for arg in githubOAuthEnabled githubCallbackUrlKey turnstileExpectedHostnameKey; do
  assert_not_contains "$arg" "$FAKE_HELM_ARGS"
done
# An unset route model must not override the backend's fallback chain.
assert_not_contains "routeModels.command" "$FAKE_HELM_ARGS"
# The default edge is Cloudflare: the direct overlay must not be layered.
assert_not_contains "values-oci-direct.yaml" "$FAKE_HELM_ARGS"
assert_contains "Edge: cloudflare" "$TMP_DIR/out"
for line in \
  'host: "sre.example.org"' \
  'repository: "ghcr.io/tuxerrante/sre-simulator-frontend"' \
  'repository: "ghcr.io/tuxerrante/sre-simulator-backend"' \
  "tag: \"v0.6.0@$FE\"" \
  "tag: \"v0.6.0@$BE\""; do
  assert_contains "$line" "$FAKE_HELM_VALUES"
done

assert_not_contains "imagePullSecrets" "$FAKE_HELM_ARGS"

# An overriding backend repository and its pull secret reach Helm; the digest
# pin and the frontend do not change.
PULL_SECRETS="$ALL_SECRETS ghcr-pull"
OCI_BACKEND_IMAGE_REPOSITORY="$CUSTOM" OCI_IMAGE_PULL_SECRET=ghcr-pull FAKE_SECRETS="$PULL_SECRETS" \
  run_case "$TMP_DIR/out" "$DEPLOY"
[ "$CASE_RC" -eq 0 ] || fail "a custom backend must deploy: $(cat "$TMP_DIR/out")"
assert_contains "imagePullSecrets[0]=ghcr-pull" "$FAKE_HELM_ARGS"
backend_values="$(sed -n '/^exposure:/,$p' "$FAKE_HELM_VALUES" | sed -n '/^backend:/,$p')"
[[ "$backend_values" == *"repository: \"$CUSTOM\""*"tag: \"v0.6.0@$BE\""* ]] \
  || fail "the custom repository must be the backend's, with its digest: $backend_values"
assert_contains 'repository: "ghcr.io/tuxerrante/sre-simulator-frontend"' "$FAKE_HELM_VALUES"
assert_not_contains "\"$PUBLIC\"" "$FAKE_HELM_VALUES"

OCI_IMAGE_PULL_SECRET=ghcr-pull FAKE_SECRETS="$ALL_SECRETS" run_case "$TMP_DIR/out" "$DEPLOY"
[ "$CASE_RC" -ne 0 ] || fail "a missing pull secret must stop the deploy"
assert_contains "Image pull secret 'ghcr-pull' was not found in namespace 'sre-simulator'" "$TMP_DIR/out"
[ ! -s "$FAKE_HELM_ARGS" ] || fail "helm must not run without the pull secret"
[ ! -s "$FAKE_EXEC_LOG" ] || fail "a missing pull secret must not switch the banner on"

OCI_IMAGE_PULL_SECRET=ghcr-pull FAKE_SECRETS="$PULL_SECRETS" FAKE_PULL_KEY_PRESENT=false \
  run_case "$TMP_DIR/out" "$DEPLOY"
[ "$CASE_RC" -ne 0 ] || fail "a Secret of another type must stop the deploy"
assert_contains "must be a docker-registry Secret" "$TMP_DIR/out"
[ ! -s "$FAKE_HELM_ARGS" ] || fail "helm must not run with a pull secret of another type"

# --- OCI_EDGE ---------------------------------------------------------------

# direct layers the overlay after the profile and before the per-deploy values
# file, so the overlay overrides the profile and the digests still win.
OCI_EDGE=direct FAKE_SECRETS="$ALL_SECRETS" run_case "$TMP_DIR/out" "$DEPLOY"
[ "$CASE_RC" -eq 0 ] || fail "OCI_EDGE=direct must deploy: $(cat "$TMP_DIR/out")"
assert_contains "Edge: direct" "$TMP_DIR/out"
values_order="$(awk 'prev == "--values" { print } { prev = $0 }' "$FAKE_HELM_ARGS" | sed -n '1,3p' | tr '\n' ' ')"
case "$values_order" in
  "./helm/sre-simulator/values.yaml ./helm/sre-simulator/values-oci.yaml ./helm/sre-simulator/values-oci-direct.yaml ") ;;
  *) fail "OCI_EDGE=direct must layer values-oci-direct.yaml right after values-oci.yaml, got: $values_order" ;;
esac
direct_count="$(grep -Fc "values-oci-direct.yaml" "$FAKE_HELM_ARGS" || true)"
[ "$direct_count" -eq 1 ] || fail "the direct overlay must be passed exactly once, got $direct_count"

OCI_EDGE=cloudflare FAKE_SECRETS="$ALL_SECRETS" run_case "$TMP_DIR/out" "$DEPLOY"
[ "$CASE_RC" -eq 0 ] || fail "OCI_EDGE=cloudflare must deploy: $(cat "$TMP_DIR/out")"
assert_not_contains "values-oci-direct.yaml" "$FAKE_HELM_ARGS"

# Anything else is a typo, not a third mode: refuse before helm runs.
for edge in Direct none "direct "; do
  OCI_EDGE="$edge" FAKE_SECRETS="$ALL_SECRETS" run_case "$TMP_DIR/out" "$DEPLOY"
  [ "$CASE_RC" -ne 0 ] || fail "OCI_EDGE='$edge' must be refused"
  assert_contains "OCI_EDGE must be 'cloudflare' or 'direct', got '$edge'" "$TMP_DIR/out"
  [ ! -s "$FAKE_HELM_ARGS" ] || fail "helm must not run with OCI_EDGE='$edge'"
done

# Without resolved digests the deploy refuses rather than fall back to a
# mutable tag.
OCI_BACKEND_DIGEST='' FAKE_SECRETS="$ALL_SECRETS" run_case "$TMP_DIR/out" "$DEPLOY"
[ "$CASE_RC" -ne 0 ] || fail "a deploy without resolved digests must fail"
assert_contains "Image digests are not resolved" "$TMP_DIR/out"
[ ! -s "$FAKE_HELM_ARGS" ] || fail "helm must not run without resolved digests"

# A failed upgrade under the recipe's `set -e` must still remove the values file.
values_dir="$TMP_DIR/values-tmp"
mkdir -p "$values_dir"
FAKE_HELM_RC=1 FAKE_SECRETS="$ALL_SECRETS" TMPDIR="$values_dir" \
  run_case "$TMP_DIR/out" "set -e; $DEPLOY"
[ "$CASE_RC" -ne 0 ] || fail "a failed helm upgrade must fail the deploy"
leftover="$(find "$values_dir" -name 'sre-oci-exposure.*' | wc -l | tr -d ' ')"
[ "$leftover" -eq 0 ] || fail "a failed helm upgrade leaked $leftover values file(s)"

# --- oci_dns_check ------------------------------------------------------------

BOX_IP=203.0.113.10
DNS_CHECK="OCI_EDGE=direct oci_dns_check sre.example.org $BOX_IP"

FAKE_DIG="$BOX_IP\n" run_case "$TMP_DIR/out" "$DNS_CHECK"
[ "$CASE_RC" -eq 0 ] || fail "a matching A record must pass: $(cat "$TMP_DIR/out")"
assert_contains "DNS OK: sre.example.org -> $BOX_IP" "$TMP_DIR/out"

# dig +short prints the CNAME chain first; only the A records count.
FAKE_DIG="edge.example.net.\n$BOX_IP\n" run_case "$TMP_DIR/out" "$DNS_CHECK"
[ "$CASE_RC" -eq 0 ] || fail "a CNAME to the right address must pass: $(cat "$TMP_DIR/out")"

FAKE_DIG="198.51.100.7\n" run_case "$TMP_DIR/out" "$DNS_CHECK"
[ "$CASE_RC" -ne 0 ] || fail "a stale A record must fail"
assert_contains "DNS MISMATCH: sre.example.org resolves to 198.51.100.7 but the box is at $BOX_IP" "$TMP_DIR/out"
assert_contains "Update the A record for sre.example.org at your DNS provider" "$TMP_DIR/out"

# A leftover second record sends some visitors elsewhere.
FAKE_DIG="$BOX_IP\n198.51.100.7\n" run_case "$TMP_DIR/out" "$DNS_CHECK"
[ "$CASE_RC" -ne 0 ] || fail "an extra A record must fail"
assert_contains "DNS MISMATCH" "$TMP_DIR/out"

FAKE_DIG="" run_case "$TMP_DIR/out" "$DNS_CHECK"
[ "$CASE_RC" -ne 0 ] || fail "a missing A record must fail"
assert_contains "has no A record" "$TMP_DIR/out"

# An unreachable resolver is not a missing record: say which one it is.
FAKE_DIG=";; connection timed out; no servers could be reached\n" FAKE_DIG_RC=9 \
  run_case "$TMP_DIR/out" "$DNS_CHECK"
[ "$CASE_RC" -ne 0 ] || fail "a failed lookup must fail"
assert_contains "dig could not reach a resolver" "$TMP_DIR/out"
assert_not_contains "has no A record" "$TMP_DIR/out"

run_case "$TMP_DIR/out" "OCI_EDGE=direct oci_dns_check 'bad host;id' $BOX_IP"
[ "$CASE_RC" -ne 0 ] || fail "a malformed host must be refused"
assert_contains "is not a DNS hostname" "$TMP_DIR/out"

# Without an explicit address the box's comes from Terraform state, read
# through infra/oci's Makefile so the state-bucket credentials it loads from
# the backend env file reach terraform.
printf 'AWS_ACCESS_KEY_ID=test-key-id\nAWS_SECRET_ACCESS_KEY=test-secret\n' >"$TMP_DIR/backend.env"
# output-public-ip refuses a key file group or others can read.
chmod 600 "$TMP_DIR/backend.env"
: >"$FAKE_TF_LOG"
FAKE_DIG="$BOX_IP\n" FAKE_TF_IP="$BOX_IP" OCI_BACKEND_ENV_FILE="$TMP_DIR/backend.env" \
  run_case "$TMP_DIR/out" 'OCI_EDGE=direct oci_dns_check sre.example.org'
[ "$CASE_RC" -eq 0 ] || fail "the Terraform public_ip must be the default: $(cat "$TMP_DIR/out")"
assert_contains "dir=$ROOT_DIR/infra/oci args=output -raw public_ip key=test-key-id" "$FAKE_TF_LOG"

# OCI_PUBLIC_IP skips Terraform entirely.
: >"$FAKE_TF_LOG"
FAKE_DIG="$BOX_IP\n" OCI_PUBLIC_IP="$BOX_IP" run_case "$TMP_DIR/out" 'OCI_EDGE=direct oci_dns_check sre.example.org'
[ "$CASE_RC" -eq 0 ] || fail "OCI_PUBLIC_IP must be honoured: $(cat "$TMP_DIR/out")"
[ ! -s "$FAKE_TF_LOG" ] || fail "OCI_PUBLIC_IP must not read Terraform state"
FAKE_DIG="$BOX_IP\n" FAKE_TF_IP="" run_case "$TMP_DIR/out" 'OCI_EDGE=direct oci_dns_check sre.example.org'
[ "$CASE_RC" -ne 0 ] || fail "unreadable Terraform state must fail"
assert_contains "Cannot read public_ip" "$TMP_DIR/out"

# --- maintenance banner -------------------------------------------------------

ON_ARGV='[--context][sre-simulator-oci][-n][sre-simulator][exec][deployment/sre-simulator-backend][-c][backend][--][node][dist/backend/src/scripts/maintenance.js][on]'

# On: the pinned context, the backend container, the image's own script, the
# default expiry and copy as empty arguments, then the lead wait.
# shellcheck disable=SC2016
run_case "$TMP_DIR/out" 'oci_maintenance_begin sre-simulator; echo "on=$OCI_MAINTENANCE_ON until=$OCI_MAINTENANCE_UNTIL"'
[ "$CASE_RC" -eq 0 ] || fail "oci_maintenance_begin must succeed: $(cat "$TMP_DIR/out")"
assert_contains "${ON_ARGV}[][]" "$FAKE_EXEC_LOG"
assert_contains "sleep 45" "$FAKE_EXEC_LOG"
assert_contains "on=1 until=2026-12-13T12:15:00.000Z" "$TMP_DIR/out"

# A message with spaces, quotes and $ reaches the script as one argument.
# shellcheck disable=SC2016
OCI_MAINTENANCE_MINUTES=30 OCI_MAINTENANCE_MESSAGE='DB "upgrade" $HOME; id' OCI_MAINTENANCE_LEAD_SECONDS=0 \
  run_case "$TMP_DIR/out" 'oci_maintenance_begin sre-simulator'
# shellcheck disable=SC2016
assert_contains "${ON_ARGV}[30][DB \"upgrade\" \$HOME; id]" "$FAKE_EXEC_LOG"
assert_not_contains "sleep" "$FAKE_EXEC_LOG"

# A first deploy has no backend to ask: skipped with a message, nothing run.
# shellcheck disable=SC2016
FAKE_BACKEND_DEPLOYED=false run_case "$TMP_DIR/out" 'oci_maintenance_begin sre-simulator; echo "on=$OCI_MAINTENANCE_ON"'
[ "$CASE_RC" -eq 0 ] || fail "a missing backend must not stop the deploy"
assert_contains "No backend Deployment sre-simulator/sre-simulator-backend yet" "$TMP_DIR/out"
assert_contains "on=0" "$TMP_DIR/out"
[ ! -s "$FAKE_EXEC_LOG" ] || fail "nothing may be exec'd or awaited without a backend: $(cat "$FAKE_EXEC_LOG")"

# A backend that predates the banner (exit 3) or any other failure: deploy on.
# shellcheck disable=SC2016
FAKE_EXEC_ON_RC=3 run_case "$TMP_DIR/out" 'oci_maintenance_begin sre-simulator; echo "on=$OCI_MAINTENANCE_ON"'
[ "$CASE_RC" -eq 0 ] || fail "a failed switch-on must not stop the deploy"
assert_contains "not switched on (exit 3); deploying without it" "$TMP_DIR/out"
assert_contains "on=0" "$TMP_DIR/out"
assert_not_contains "sleep" "$FAKE_EXEC_LOG"

OCI_MAINTENANCE_BANNER=0 run_case "$TMP_DIR/out" 'oci_maintenance_begin sre-simulator'
assert_contains "skipped (OCI_MAINTENANCE_BANNER=0)" "$TMP_DIR/out"
assert_not_contains "get deployment" "$FAKE_LOG"

for bad in OCI_MAINTENANCE_BANNER=yes OCI_MAINTENANCE_LEAD_SECONDS=1m OCI_MAINTENANCE_MINUTES=-5; do
  run_case "$TMP_DIR/out" "$bad require_oci_maintenance_settings"
  [ "$CASE_RC" -ne 0 ] || fail "$bad must be refused"
done

# A rollout that dies with the banner on leaves it on, says so, and keeps the
# deploy's failure status.
run_case "$TMP_DIR/out" 'set -e; oci_maintenance_begin sre-simulator; false'
[ "$CASE_RC" -ne 0 ] || fail "the deploy's failure must survive the exit trap"
assert_contains "still on; it clears itself at 2026-12-13T12:15:00.000Z" "$TMP_DIR/out"
assert_contains "make oci-maintenance-off" "$TMP_DIR/out"

# A finished rollout switches it off, and the trap stays quiet.
run_case "$TMP_DIR/out" 'set -e; oci_maintenance_begin sre-simulator; oci_maintenance_end sre-simulator'
[ "$CASE_RC" -eq 0 ] || fail "begin + end must succeed: $(cat "$TMP_DIR/out")"
assert_contains "[node][dist/backend/src/scripts/maintenance.js][off]" "$FAKE_EXEC_LOG"
assert_not_contains "still on" "$TMP_DIR/out"

# A failed switch-off is reported, not fatal: the release is already out.
FAKE_EXEC_OFF_RC=1 run_case "$TMP_DIR/out" 'set -e; oci_maintenance_begin sre-simulator; oci_maintenance_end sre-simulator; echo done'
[ "$CASE_RC" -eq 0 ] || fail "a failed switch-off must not fail the deploy"
assert_contains "still on; it clears itself at" "$TMP_DIR/out"
assert_contains "done" "$TMP_DIR/out"

# End without a begin that switched it on does nothing.
run_case "$TMP_DIR/out" 'oci_maintenance_end sre-simulator'
[ ! -s "$FAKE_EXEC_LOG" ] || fail "end must not run without a banner on"

# Inside helm_deploy_sre: after the preflight, so a refused deploy shows no
# banner, and before helm.
FAKE_SECRETS="neon-db openrouter" run_case "$TMP_DIR/out" "$DEPLOY"
[ "$CASE_RC" -ne 0 ] || fail "a missing auth secret must stop the deploy"
[ ! -s "$FAKE_EXEC_LOG" ] || fail "a refused deploy must not switch the banner on"
FAKE_SECRETS="$ALL_SECRETS" run_case "$TMP_DIR/out" "$DEPLOY"
[ "$CASE_RC" -eq 0 ] || fail "deploy must succeed: $(cat "$TMP_DIR/out")"
order="$(cut -c1-60 "$FAKE_EXEC_LOG" | sed -e 's/^\[--context.*/exec/' | tr '\n' ' ')"
[ "$order" = "exec sleep 45 helm upgrade " ] || fail "expected on, lead, helm; got: $order"

# --- recipes ----------------------------------------------------------------
# The helpers above are only safe if the recipes call them in the right order.
# Drive oci-down itself through make with the fake CLIs.

run_make() { # <output-file> <stdin> <make args...>
  local out=$1 input=$2; shift 2
  : >"$FAKE_LOG"
  : >"$FAKE_EXEC_LOG"
  set +e
  # OCI_ENV_FILE: an operator's own .env.oci must not leak into these cases.
  printf '%s\n' "$input" | make -s -C "$ROOT_DIR" "$@" OCI_METADATA_FILE="$TMP_DIR/oci-route.env" \
    OCI_ENV_FILE="$TMP_DIR/no-such.env" >"$out" 2>&1
  CASE_RC=$?
  set -e
}

: >"$TMP_DIR/oci-route.env"
FAKE_SERVER="https://127.0.0.1:6443" FAKE_CONTEXT="rancher-desktop" \
  run_make "$TMP_DIR/out" sre-simulator oci-down
[ "$CASE_RC" -ne 0 ] || fail "oci-down must refuse a non-OCI context"
assert_not_contains "delete namespace" "$FAKE_LOG"
assert_not_contains "Type the namespace name" "$TMP_DIR/out"

FAKE_SERVER="https://127.0.0.1:6443" FAKE_WAIT_OK=false \
  run_make "$TMP_DIR/out" sre-simulator oci-down
[ "$CASE_RC" -ne 0 ] || fail "oci-down must fail while the namespace is still terminating"
assert_contains "delete namespace sre-simulator" "$FAKE_LOG"
assert_contains "still terminating" "$TMP_DIR/out"
[ -f "$TMP_DIR/oci-route.env" ] || fail "oci-down must keep the metadata while the namespace remains"

FAKE_SERVER="https://127.0.0.1:6443" run_make "$TMP_DIR/out" sre-simulator oci-down
[ "$CASE_RC" -eq 0 ] || fail "oci-down must succeed on the OCI context: $(cat "$TMP_DIR/out")"
assert_contains "OCI namespace removed" "$TMP_DIR/out"
[ ! -f "$TMP_DIR/oci-route.env" ] || fail "oci-down must remove the metadata after deletion"

# oci-refresh defaults to the edge oci-deploy recorded, so a refresh without
# OCI_EDGE cannot silently drop a direct deploy back to Cloudflare mode; a bad
# value stops it before it touches the cluster.
printf 'TAG=v0.6.0\nEDGE=bogus\n' >"$TMP_DIR/oci-route.env"
FAKE_SERVER="https://127.0.0.1:6443" run_make "$TMP_DIR/out" "" oci-refresh
[ "$CASE_RC" -ne 0 ] || fail "oci-refresh must refuse a bad recorded edge"
assert_contains "got 'bogus'" "$TMP_DIR/out"
assert_not_contains "get nodes" "$FAKE_LOG"

FAKE_SERVER="https://127.0.0.1:6443" run_make "$TMP_DIR/out" "" oci-refresh OCI_EDGE=sideways
[ "$CASE_RC" -ne 0 ] || fail "oci-refresh must refuse a bad OCI_EDGE"
assert_contains "got 'sideways'" "$TMP_DIR/out"
assert_not_contains "get nodes" "$FAKE_LOG"

FAKE_SERVER="https://127.0.0.1:6443" run_make "$TMP_DIR/out" "" oci-deploy OCI_EDGE=sideways
[ "$CASE_RC" -ne 0 ] || fail "oci-deploy must refuse a bad OCI_EDGE"
assert_contains "got 'sideways'" "$TMP_DIR/out"
assert_not_contains "get nodes" "$FAKE_LOG"
rm -f "$TMP_DIR/oci-route.env"

FAKE_DIG="198.51.100.7\n" run_make "$TMP_DIR/out" "" oci-dns-check OCI_EDGE=direct \
  OCI_INGRESS_HOST=sre.example.org OCI_PUBLIC_IP="$BOX_IP"
[ "$CASE_RC" -ne 0 ] || fail "oci-dns-check must fail on a stale record"
assert_contains "DNS MISMATCH" "$TMP_DIR/out"

# The recipe runs under `set -eo pipefail`: an empty answer must still reach
# the message rather than end the recipe silently.
FAKE_DIG="" run_make "$TMP_DIR/out" "" oci-dns-check OCI_EDGE=direct \
  OCI_INGRESS_HOST=sre.example.org OCI_PUBLIC_IP="$BOX_IP"
[ "$CASE_RC" -ne 0 ] || fail "oci-dns-check must fail without an A record"
assert_contains "has no A record" "$TMP_DIR/out"

# The nested infra/oci make must print only the address, even under the root
# make's MAKEFLAGS. The edge here is the one oci-deploy recorded.
: >"$FAKE_TF_LOG"
printf 'TAG=v0.6.0\nEDGE=direct\n' >"$TMP_DIR/oci-route.env"
FAKE_DIG="$BOX_IP\n" FAKE_TF_IP="$BOX_IP" OCI_BACKEND_ENV_FILE="$TMP_DIR/backend.env" \
  run_make "$TMP_DIR/out" "" oci-dns-check OCI_INGRESS_HOST=sre.example.org
[ "$CASE_RC" -eq 0 ] || fail "oci-dns-check must read the box address through infra/oci: $(cat "$TMP_DIR/out")"
assert_contains "DNS OK: sre.example.org -> $BOX_IP" "$TMP_DIR/out"
assert_contains "key=test-key-id" "$FAKE_TF_LOG"

# On the Cloudflare edge a proxied record answers with Cloudflare's addresses,
# so comparing it with the origin would always report a mismatch: skip, and
# never query DNS or Terraform. Both the recorded edge and the default count.
printf 'TAG=v0.6.0\nEDGE=cloudflare\n' >"$TMP_DIR/oci-route.env"
: >"$FAKE_TF_LOG"
FAKE_DIG="198.51.100.7\n" FAKE_TF_IP="$BOX_IP" \
  run_make "$TMP_DIR/out" "" oci-dns-check OCI_INGRESS_HOST=sre.example.org
[ "$CASE_RC" -eq 0 ] || fail "oci-dns-check must skip on a recorded Cloudflare edge: $(cat "$TMP_DIR/out")"
assert_contains "DNS check skipped: the edge is cloudflare" "$TMP_DIR/out"
assert_not_contains "DNS MISMATCH" "$TMP_DIR/out"
[ ! -s "$FAKE_TF_LOG" ] || fail "a skipped DNS check must not read Terraform state"
rm -f "$TMP_DIR/oci-route.env"
FAKE_DIG="198.51.100.7\n" run_make "$TMP_DIR/out" "" oci-dns-check \
  OCI_INGRESS_HOST=sre.example.org OCI_PUBLIC_IP="$BOX_IP"
[ "$CASE_RC" -eq 0 ] || fail "oci-dns-check must skip on the default edge: $(cat "$TMP_DIR/out")"
assert_contains "DNS check skipped" "$TMP_DIR/out"

FAKE_DIG="$BOX_IP\n" run_make "$TMP_DIR/out" "" oci-dns-check OCI_EDGE=direct \
  OCI_INGRESS_HOST=sre.example.org OCI_PUBLIC_IP="$BOX_IP"
[ "$CASE_RC" -eq 0 ] || fail "oci-dns-check must pass on a matching record: $(cat "$TMP_DIR/out")"
assert_contains "DNS OK" "$TMP_DIR/out"

# --- public probe -------------------------------------------------------------
# Switching a live release to the direct edge happens while the NSG still
# admits only Cloudflare, so the public probe from this machine cannot pass
# yet. OCI_SKIP_PUBLIC_PROBE=1 finishes the deploy on the in-cluster rollout
# wait instead, and must not call curl at all.

FE_INDEX="$(index_json "$FE" linux/arm64)"
BE_INDEX="$(index_json "$BE" linux/arm64)"
refresh_direct() { # <OCI_SKIP_PUBLIC_PROBE value>
  : >"$FAKE_CURL_LOG"
  : >"$FAKE_HELM_ARGS"
  FAKE_SERVER="https://127.0.0.1:6443" FAKE_SECRETS="$ALL_SECRETS" \
    FAKE_MANIFEST_frontend="$FE_INDEX" FAKE_MANIFEST_backend="$BE_INDEX" \
    OCI_SKIP_PUBLIC_PROBE="$1" \
    run_make "$TMP_DIR/out" "" oci-refresh OCI_EDGE=direct TAG=v0.6.0
}

refresh_direct 1
[ "$CASE_RC" -eq 0 ] || fail "oci-refresh with OCI_SKIP_PUBLIC_PROBE=1 must succeed: $(cat "$TMP_DIR/out")"
assert_contains "Public probe skipped (OCI_SKIP_PUBLIC_PROBE=1)" "$TMP_DIR/out"
assert_contains "rerun make oci-refresh" "$TMP_DIR/out"
assert_not_contains "Probe status: 200" "$TMP_DIR/out"
[ ! -s "$FAKE_CURL_LOG" ] || fail "a skipped public probe must not call curl"
assert_contains "EDGE=direct" "$TMP_DIR/oci-route.env"

assert_contains "BACKEND_IMAGE_REPOSITORY=$PUBLIC" "$TMP_DIR/oci-route.env"

# The backend repository through both recipes: a bad value stops them before
# the cluster, a custom one is deployed and recorded, and a later run without
# it is refused before a manifest is read or helm runs.
deploy_backend() { # <target> <OCI_BACKEND_IMAGE_REPOSITORY> <running image>
  : >"$FAKE_CURL_LOG"
  : >"$FAKE_HELM_ARGS"
  : >"$FAKE_HELM_VALUES"
  FAKE_SERVER="https://127.0.0.1:6443" FAKE_SECRETS="$PULL_SECRETS" \
    FAKE_MANIFEST_frontend="$FE_INDEX" FAKE_MANIFEST_backend="$BE_INDEX" \
    FAKE_LIVE_BACKEND="$3" OCI_IMAGE_PULL_SECRET=ghcr-pull \
    run_make "$TMP_DIR/out" "" "$1" OCI_BACKEND_IMAGE_REPOSITORY="$2" TAG=v0.6.0
}
for target in oci-deploy oci-refresh; do
  rm -f "$TMP_DIR/oci-route.env"
  deploy_backend "$target" "$CUSTOM:v1" ""
  [ "$CASE_RC" -ne 0 ] || fail "$target must refuse a repository with a tag"
  assert_contains "must not contain a tag or digest" "$TMP_DIR/out"
  assert_not_contains "get nodes" "$FAKE_LOG"

  deploy_backend "$target" "$CUSTOM" "$PUBLIC:v0.5.0"
  [ "$CASE_RC" -eq 0 ] || fail "$target must deploy a custom backend: $(cat "$TMP_DIR/out")"
  assert_contains "repository: \"$CUSTOM\"" "$FAKE_HELM_VALUES"
  assert_contains "imagePullSecrets[0]=ghcr-pull" "$FAKE_HELM_ARGS"
  assert_contains "BACKEND_IMAGE_REPOSITORY=$CUSTOM" "$TMP_DIR/oci-route.env"

  deploy_backend "$target" "" "$CUSTOM:v0.6.0@$BE"
  [ "$CASE_RC" -ne 0 ] || fail "$target must refuse a silent switch to the released backend"
  assert_contains "Refusing to change the backend image repository" "$TMP_DIR/out"
  assert_not_contains "imagetools" "$FAKE_LOG"
  [ ! -s "$FAKE_HELM_ARGS" ] || fail "helm must not run after a refused switch"
  assert_contains "BACKEND_IMAGE_REPOSITORY=$CUSTOM" "$TMP_DIR/oci-route.env"
done
FAKE_SERVER="https://127.0.0.1:6443" run_make "$TMP_DIR/out" "" oci-status
[ "$CASE_RC" -eq 0 ] || fail "oci-status must succeed: $(cat "$TMP_DIR/out")"
assert_contains "get deployments -o wide" "$FAKE_LOG"
assert_contains "BACKEND_IMAGE_REPOSITORY=$CUSTOM" "$TMP_DIR/out"
rm -f "$TMP_DIR/oci-route.env"

# Without the flag the same refresh probes the public hostname.
refresh_direct ""
[ "$CASE_RC" -eq 0 ] || fail "oci-refresh must pass its public probe: $(cat "$TMP_DIR/out")"
assert_contains "Probe status: 200" "$TMP_DIR/out"
assert_contains "https://sre.example.org/api/ai/probe" "$FAKE_CURL_LOG"
# The banner frames the rollout: on and the lead wait before helm, off only
# after the rollout wait and the probe.
order="$(sed -E 's/^\[--context.*maintenance\.js\]\[(on|off)\].*/\1/' "$FAKE_EXEC_LOG" | tr '\n' ' ')"
[ "$order" = "on sleep 45 helm upgrade off " ] || fail "expected on, lead, helm, off; got: $order"
assert_not_contains "still on" "$TMP_DIR/out"

# A failed public probe leaves the banner on and says when it clears.
cat >"$BIN/curl" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' "$*" >>"${FAKE_CURL_LOG:?}"
printf '503'
EOF
refresh_direct ""
[ "$CASE_RC" -ne 0 ] || fail "a failed public probe must fail oci-refresh"
assert_contains "still on; it clears itself at 2026-12-13T12:15:00.000Z" "$TMP_DIR/out"
assert_not_contains "[off]" "$FAKE_EXEC_LOG"
cat >"$BIN/curl" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' "$*" >>"${FAKE_CURL_LOG:?}"
printf '200'
EOF

# The opt-out, and a typo in it refused before anything is deployed.
OCI_MAINTENANCE_BANNER=0 refresh_direct ""
[ "$CASE_RC" -eq 0 ] || fail "OCI_MAINTENANCE_BANNER=0 must deploy: $(cat "$TMP_DIR/out")"
assert_not_contains "maintenance.js" "$FAKE_EXEC_LOG"
OCI_MAINTENANCE_BANNER=yes refresh_direct ""
[ "$CASE_RC" -ne 0 ] || fail "OCI_MAINTENANCE_BANNER=yes must be refused"
assert_contains "OCI_MAINTENANCE_BANNER must be 0 or 1, got 'yes'" "$TMP_DIR/out"
assert_not_contains "get nodes" "$FAKE_LOG"

# The manual targets: same context guard, the message as one argument, read
# from the environment rather than spliced into the recipe.
FAKE_SERVER="https://127.0.0.1:6443" FAKE_CONTEXT="rancher-desktop" \
  run_make "$TMP_DIR/out" "" oci-maintenance-on
[ "$CASE_RC" -ne 0 ] || fail "oci-maintenance-on must refuse a non-OCI context"
[ ! -s "$FAKE_EXEC_LOG" ] || fail "nothing may run on a non-OCI context"

FAKE_SERVER="https://127.0.0.1:6443" \
  run_make "$TMP_DIR/out" "" oci-maintenance-on MINUTES=40 MESSAGE='Moving to "v2"; back soon'
[ "$CASE_RC" -eq 0 ] || fail "oci-maintenance-on must succeed: $(cat "$TMP_DIR/out")"
assert_contains "${ON_ARGV}[40][Moving to \"v2\"; back soon]" "$FAKE_EXEC_LOG"
assert_contains "[maintenance] on until" "$TMP_DIR/out"

# A `$` survives when the message comes through the environment.
# shellcheck disable=SC2016
FAKE_SERVER="https://127.0.0.1:6443" MESSAGE='Costs $(FOO) and $HOME' \
  run_make "$TMP_DIR/out" "" oci-maintenance-on
# shellcheck disable=SC2016
assert_contains "${ON_ARGV}[][Costs \$(FOO) and \$HOME]" "$FAKE_EXEC_LOG"

FAKE_SERVER="https://127.0.0.1:6443" run_make "$TMP_DIR/out" "" oci-maintenance-off
[ "$CASE_RC" -eq 0 ] || fail "oci-maintenance-off must succeed: $(cat "$TMP_DIR/out")"
assert_contains "maintenance.js][off]" "$FAKE_EXEC_LOG"

FAKE_SERVER="https://127.0.0.1:6443" FAKE_BACKEND_DEPLOYED=false \
  run_make "$TMP_DIR/out" "" oci-maintenance-off
[ "$CASE_RC" -ne 0 ] || fail "oci-maintenance-off must fail without a backend to ask"
assert_contains "No backend Deployment" "$TMP_DIR/out"

# A typo is refused before anything is deployed.
refresh_direct yes
[ "$CASE_RC" -ne 0 ] || fail "OCI_SKIP_PUBLIC_PROBE=yes must be refused"
assert_contains "OCI_SKIP_PUBLIC_PROBE must be 1 or empty, got 'yes'" "$TMP_DIR/out"
assert_not_contains "get nodes" "$FAKE_LOG"
[ ! -s "$FAKE_HELM_ARGS" ] || fail "helm must not run with a bad OCI_SKIP_PUBLIC_PROBE"
rm -f "$TMP_DIR/oci-route.env"

# --- .env.oci ---------------------------------------------------------------
# The oci scope's own input file, read through the real recipes: oci-dns-check
# shows which OCI_EDGE / OCI_INGRESS_HOST / OCI_PUBLIC_IP reached its shell, and
# `make -n oci-deploy` prints the missing-vars check as the recipe expands it.
# The cases above export some of these keys, so each run starts without them,
# plus whatever OCI_VAR_ENV adds back.
OCI_VAR_ENV=()
oci_env_make() { # <output-file> <make args...>
  local out=$1
  shift
  set +e
  env -u OCI_EDGE -u OCI_INGRESS_HOST -u OCI_PUBLIC_IP -u DB_SECRET_NAME \
    -u OCI_OPENROUTER_SECRET_NAME -u OCI_OPENROUTER_MODEL -u OCI_NAMESPACE \
    -u OCI_BACKEND_IMAGE_REPOSITORY -u OCI_IMAGE_PULL_SECRET \
    ${OCI_VAR_ENV[@]+"${OCI_VAR_ENV[@]}"} \
    make -s -C "$ROOT_DIR" --no-print-directory "$@" \
    OCI_METADATA_FILE="$TMP_DIR/no-route.env" >"$out" 2>&1
  CASE_RC=$?
  set -e
}
NO_BACKEND_ENV="$TMP_DIR/no-backend.env"
OCI_ENV_FIXTURE="$TMP_DIR/env.oci"
cat >"$OCI_ENV_FIXTURE" <<ENVOCI
# comment
OCI_EDGE=direct
OCI_INGRESS_HOST=sre.example.org  # trailing comment
export OCI_PUBLIC_IP=$BOX_IP
DB_SECRET_NAME=neon-db
OCI_OPENROUTER_SECRET_NAME=openrouter
OCI_OPENROUTER_MODEL=vendor/model-1.5:free
OCI_BACKEND_IMAGE_REPOSITORY=ghcr.io/example/custom-backend
OCI_IMAGE_PULL_SECRET=ghcr-pull
OCI_NAMESPACE=
ENVOCI
DNS_OK="DNS OK: sre.example.org -> $BOX_IP"

# The file reaches the recipe's shell: direct edge, host (comment stripped)
# and box address all come from it.
FAKE_DIG="$BOX_IP\n" oci_env_make "$TMP_DIR/out" oci-dns-check \
  OCI_ENV_FILE="$OCI_ENV_FIXTURE" E2E_ENV_FILE="$NO_BACKEND_ENV"
[ "$CASE_RC" -eq 0 ] || fail ".env.oci must reach oci-dns-check: $(cat "$TMP_DIR/out")"
assert_contains "$DNS_OK" "$TMP_DIR/out"

# The deploy recipe sees all four required inputs from the file, a model id
# with / . : - included.
oci_env_make "$TMP_DIR/out" -n oci-deploy \
  OCI_ENV_FILE="$OCI_ENV_FIXTURE" E2E_ENV_FILE="$NO_BACKEND_ENV"
assert_contains 'if [ -n "" ]; then' "$TMP_DIR/out"

# The backend image inputs reach the recipe's shell from the file too, on
# their way to the guard: this one refuses a pull secret name.
sed 's/^OCI_IMAGE_PULL_SECRET=.*/OCI_IMAGE_PULL_SECRET=Bad_Name/' "$OCI_ENV_FIXTURE" >"$TMP_DIR/bad-pull.oci"
oci_env_make "$TMP_DIR/out" oci-deploy OCI_ENV_FILE="$TMP_DIR/bad-pull.oci" E2E_ENV_FILE="$NO_BACKEND_ENV"
assert_contains "OCI_IMAGE_PULL_SECRET must be the name of a Secret" "$TMP_DIR/out"
sed "s|^OCI_BACKEND_IMAGE_REPOSITORY=.*|&:v1|" "$OCI_ENV_FIXTURE" >"$TMP_DIR/bad-repo.oci"
oci_env_make "$TMP_DIR/out" oci-deploy OCI_ENV_FILE="$TMP_DIR/bad-repo.oci" E2E_ENV_FILE="$NO_BACKEND_ENV"
assert_contains "got 'ghcr.io/example/custom-backend:v1'" "$TMP_DIR/out"

# The environment wins over the file ...
OCI_VAR_ENV=(OCI_EDGE=cloudflare)
FAKE_DIG="$BOX_IP\n" oci_env_make "$TMP_DIR/out" oci-dns-check \
  OCI_ENV_FILE="$OCI_ENV_FIXTURE" E2E_ENV_FILE="$NO_BACKEND_ENV"
assert_contains "DNS check skipped" "$TMP_DIR/out"
# ... also when backend/.env.local sets the key too, which make's include
# would otherwise let overwrite the environment before .env.oci is read.
printf 'OCI_EDGE=direct\n' >"$TMP_DIR/backend-edge.env"
FAKE_DIG="$BOX_IP\n" oci_env_make "$TMP_DIR/out" oci-dns-check \
  OCI_ENV_FILE="$OCI_ENV_FIXTURE" E2E_ENV_FILE="$TMP_DIR/backend-edge.env"
assert_contains "DNS check skipped" "$TMP_DIR/out"
OCI_VAR_ENV=()

# Every environment key wins for these goals, not only those .env.oci names:
# here .env.oci sets just OCI_EDGE, backend/.env.local says OCI_NAMESPACE=live
# and the shell exports OCI_NAMESPACE=maintenance.
printf 'OCI_EDGE=direct\n' >"$TMP_DIR/edge-only.oci"
printf 'OCI_NAMESPACE=live\n' >"$TMP_DIR/backend-ns.env"
OCI_VAR_ENV=(OCI_NAMESPACE=maintenance)
oci_env_make "$TMP_DIR/out" -n oci-down \
  OCI_ENV_FILE="$TMP_DIR/edge-only.oci" E2E_ENV_FILE="$TMP_DIR/backend-ns.env"
assert_contains 'NS="maintenance"' "$TMP_DIR/out"
# ... and with no .env.oci at all.
oci_env_make "$TMP_DIR/out" -n oci-down \
  OCI_ENV_FILE="$TMP_DIR/no-such.oci" E2E_ENV_FILE="$TMP_DIR/backend-ns.env"
assert_contains 'NS="maintenance"' "$TMP_DIR/out"
OCI_VAR_ENV=()

# The command line wins over the file.
FAKE_DIG="$BOX_IP\n" oci_env_make "$TMP_DIR/out" oci-dns-check \
  OCI_ENV_FILE="$OCI_ENV_FIXTURE" E2E_ENV_FILE="$NO_BACKEND_ENV" OCI_EDGE=cloudflare
assert_contains "DNS check skipped" "$TMP_DIR/out"

# The file wins over backend/.env.local, which still supplies what the file
# leaves out or leaves empty.
printf 'OCI_EDGE=direct\nOCI_INGRESS_HOST=sre.example.org\nOCI_PUBLIC_IP=%s\n' \
  "$BOX_IP" >"$TMP_DIR/partial.oci"
printf 'OCI_EDGE=cloudflare\n' >"$TMP_DIR/backend-cf.env"
FAKE_DIG="$BOX_IP\n" oci_env_make "$TMP_DIR/out" oci-dns-check \
  OCI_ENV_FILE="$TMP_DIR/partial.oci" E2E_ENV_FILE="$TMP_DIR/backend-cf.env"
assert_contains "$DNS_OK" "$TMP_DIR/out"
printf 'OCI_EDGE=direct\nOCI_INGRESS_HOST=sre.example.org\nOCI_PUBLIC_IP=\n' >"$TMP_DIR/partial.oci"
printf 'OCI_PUBLIC_IP=%s\n' "$BOX_IP" >"$TMP_DIR/backend-ip.env"
FAKE_DIG="$BOX_IP\n" oci_env_make "$TMP_DIR/out" oci-dns-check \
  OCI_ENV_FILE="$TMP_DIR/partial.oci" E2E_ENV_FILE="$TMP_DIR/backend-ip.env"
assert_contains "$DNS_OK" "$TMP_DIR/out"

# Bound to the OCI deploy goals alone: an Azure goal on the same command line
# keeps its own DB_SECRET_NAME (here: none).
oci_env_make "$TMP_DIR/out" -n azure-env-check oci-status \
  OCI_ENV_FILE="$OCI_ENV_FIXTURE" E2E_ENV_FILE="$NO_BACKEND_ENV"
assert_contains "DB_SECRET_NAME: unset" "$TMP_DIR/out"

# Anything else is refused by line number, never evaluated ...
# shellcheck disable=SC2016
printf 'OCI_EDGE=direct\nOCI_INGRESS_HOST=$(shell touch %s)\nFOO=bar\n' "$TMP_DIR/pwned" >"$TMP_DIR/bad.env"
oci_env_make "$TMP_DIR/out" -n oci-status OCI_ENV_FILE="$TMP_DIR/bad.env"
[ "$CASE_RC" -ne 0 ] || fail "a malformed .env.oci must be refused"
assert_contains "line(s) 2 3" "$TMP_DIR/out"
[ ! -e "$TMP_DIR/pwned" ] || fail ".env.oci content ran as make syntax"
# ... and only by the goals that read it: Terraform goals never parse it.
oci_env_make "$TMP_DIR/out" -n oci-infra-output OCI_ENV_FILE="$TMP_DIR/bad.env"
[ "$CASE_RC" -eq 0 ] || fail "a malformed .env.oci must not block oci-infra-*: $(cat "$TMP_DIR/out")"

echo "oci deploy checks passed."
