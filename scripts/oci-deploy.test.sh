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
  "get namespace "*|"create namespace "*|"delete namespace "*|*"apply"*) ;;
esac
EOF

# docker: only `buildx imagetools inspect --format {{json .Manifest}}`, which
# prints FAKE_MANIFEST_<component>.
cat >"$BIN/docker" <<'EOF'
#!/usr/bin/env bash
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
prev=""
for arg in "$@"; do
  if [ "$prev" = "--values" ] && [ -f "$arg" ]; then cat "$arg" >>"${FAKE_HELM_VALUES:?}"; fi
  prev=$arg
done
exit "${FAKE_HELM_RC:-0}"
EOF
chmod +x "$BIN/kubectl" "$BIN/docker" "$BIN/helm"

export PATH="$BIN:$PATH"
export KUBECONFIG="$TMP_DIR/kubeconfig"
: >"$KUBECONFIG"
export FAKE_LOG="$TMP_DIR/kubectl.log"
export FAKE_HELM_ARGS="$TMP_DIR/helm-args.txt"
export FAKE_HELM_VALUES="$TMP_DIR/helm-values.yaml"

# Each case runs in a fresh subshell that sources the helpers, as the Make
# recipes do.
run_case() { # <output-file> <shell snippet>
  local out=$1 snippet=$2
  : >"$FAKE_LOG"
  : >"$FAKE_HELM_ARGS"
  : >"$FAKE_HELM_VALUES"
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
for line in \
  'host: "sre.example.org"' \
  'repository: "ghcr.io/tuxerrante/sre-simulator-frontend"' \
  'repository: "ghcr.io/tuxerrante/sre-simulator-backend"' \
  "tag: \"v0.6.0@$FE\"" \
  "tag: \"v0.6.0@$BE\""; do
  assert_contains "$line" "$FAKE_HELM_VALUES"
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

# --- recipes ----------------------------------------------------------------
# The helpers above are only safe if the recipes call them in the right order.
# Drive oci-down itself through make with the fake CLIs.

run_make() { # <output-file> <stdin> <make args...>
  local out=$1 input=$2; shift 2
  : >"$FAKE_LOG"
  set +e
  printf '%s\n' "$input" | make -s -C "$ROOT_DIR" "$@" OCI_METADATA_FILE="$TMP_DIR/oci-route.env" >"$out" 2>&1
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

echo "oci deploy checks passed."
