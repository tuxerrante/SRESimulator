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
    printf '%s\n' "${FAKE_CONTEXT:-default}" ;;
  "get nodes")
    [ "${FAKE_API_UP:-true}" = true ] || exit 1 ;;
  "get nodes --no-headers")
    printf '%b' "${FAKE_NODES:-}" ;;
  *" get secret/"*"-o go-template="*)
    [ "${FAKE_OPENROUTER_KEY_PRESENT:-true}" = true ] && printf 'present' ;;
  *" get secret/"*)
    all="$*"
    name="${all##*secret/}"
    case " ${FAKE_SECRETS:-} " in
      *" $name "*) ;;
      *) echo "Error from server (NotFound): secrets \"$name\" not found" >&2; exit 1 ;;
    esac ;;
  "get namespace "*|"create namespace "*|*"apply"*) ;;
esac
EOF

# docker: only `buildx imagetools inspect`. The digest query prints
# FAKE_DIGEST_<component>; the platform query prints FAKE_PLATFORMS.
cat >"$BIN/docker" <<'EOF'
#!/usr/bin/env bash
[ "${FAKE_INSPECT_OK:-true}" = true ] || exit 1
case "$*" in
  *"{{.Manifest.Digest}}"*)
    case "$*" in
      *frontend*) printf '%s\n' "${FAKE_DIGEST_frontend:-}" ;;
      *backend*) printf '%s\n' "${FAKE_DIGEST_backend:-}" ;;
    esac ;;
  *) printf '%b' "${FAKE_PLATFORMS:-}" ;;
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

FAKE_SERVER="https://127.0.0.1:6443" FAKE_API_UP=false run_case "$TMP_DIR/out" 'cluster_login'
[ "$CASE_RC" -ne 0 ] || fail "cluster_login must fail when the API is unreachable"
assert_contains "open the tunnel first" "$TMP_DIR/out"

FAKE_SERVER="https://127.0.0.1:6443" run_case "$TMP_DIR/out" 'cluster_login'
[ "$CASE_RC" -eq 0 ] || fail "cluster_login must accept the tunnelled API: $(cat "$TMP_DIR/out")"

FAKE_SERVER="https://10.0.0.5:6443" OCI_KUBE_API_SERVER="https://10.0.0.5:6443" \
  run_case "$TMP_DIR/out" 'cluster_login'
[ "$CASE_RC" -eq 0 ] || fail "OCI_KUBE_API_SERVER must override the expected endpoint"

# --- print_cluster_login_summary ---------------------------------------------

FAKE_SERVER="https://127.0.0.1:6443" \
  FAKE_NODES='n1 Ready <none> 1d v1\nn2 NotReady <none> 1d v1\nn3 Ready,SchedulingDisabled <none> 1d v1\n' \
  run_case "$TMP_DIR/out" 'print_cluster_login_summary'
assert_contains "Nodes ready: 2/3" "$TMP_DIR/out"

FAKE_NODES='' run_case "$TMP_DIR/out" 'print_cluster_login_summary'
assert_contains "Nodes ready: 0/0" "$TMP_DIR/out"

# --- require_arm64_image ----------------------------------------------------

FAKE_PLATFORMS='linux/amd64\nunknown/unknown\n' \
  run_case "$TMP_DIR/out" 'require_arm64_image ghcr.io/o/sre-simulator-backend v1'
[ "$CASE_RC" -ne 0 ] || fail "an amd64-only image must be refused"
assert_contains "advertises no linux/arm64 manifest" "$TMP_DIR/out"
assert_contains "linux/amd64" "$TMP_DIR/out"

FAKE_PLATFORMS='linux/amd64\nlinux/arm64\n' \
  run_case "$TMP_DIR/out" 'require_arm64_image ghcr.io/o/sre-simulator-backend v1'
[ "$CASE_RC" -eq 0 ] || fail "a multi-arch image must pass: $(cat "$TMP_DIR/out")"

FAKE_INSPECT_OK=false run_case "$TMP_DIR/out" 'require_arm64_image ghcr.io/o/sre-simulator-backend v1'
[ "$CASE_RC" -ne 0 ] || fail "an unreadable manifest must fail"
assert_contains "Cannot read the image manifest" "$TMP_DIR/out"

# --- prepare_release_images: digest pinning -------------------------------

FE=sha256:1111111111111111111111111111111111111111111111111111111111111111
BE=sha256:2222222222222222222222222222222222222222222222222222222222222222

# shellcheck disable=SC2016 # expanded inside the case's subshell, after sourcing
FAKE_PLATFORMS='linux/arm64\n' FAKE_DIGEST_frontend="$FE" FAKE_DIGEST_backend="$BE" \
  run_case "$TMP_DIR/out" 'prepare_release_images sre-simulator latest && echo "FE=$OCI_FRONTEND_DIGEST BE=$OCI_BACKEND_DIGEST"'
[ "$CASE_RC" -eq 0 ] || fail "prepare_release_images must succeed: $(cat "$TMP_DIR/out")"
assert_contains "FE=$FE BE=$BE" "$TMP_DIR/out"

FAKE_PLATFORMS='linux/arm64\n' FAKE_DIGEST_frontend="$FE" FAKE_DIGEST_backend="" \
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

OCI_OPENROUTER_MODEL_CHAT=vendor/chat:free FAKE_SECRETS="neon-db openrouter" \
  run_case "$TMP_DIR/out" "$DEPLOY"
[ "$CASE_RC" -eq 0 ] || fail "the happy path must deploy: $(cat "$TMP_DIR/out")"
for arg in \
  "./helm/sre-simulator/values-oci.yaml" \
  "ai.openrouter.model=vendor/base:free" \
  "ai.openrouter.credentials.existingSecretName=openrouter" \
  "ai.openrouter.credentials.key=api-key" \
  "ai.openrouter.routeModels.chat=vendor/chat:free" \
  "database.existingSecretName=neon-db" \
  "ai.liveProbeToken=probe-token"; do
  assert_contains "$arg" "$FAKE_HELM_ARGS"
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
OCI_BACKEND_DIGEST='' FAKE_SECRETS="neon-db openrouter" run_case "$TMP_DIR/out" "$DEPLOY"
[ "$CASE_RC" -ne 0 ] || fail "a deploy without resolved digests must fail"
assert_contains "Image digests are not resolved" "$TMP_DIR/out"
[ ! -s "$FAKE_HELM_ARGS" ] || fail "helm must not run without resolved digests"

# A failed upgrade under the recipe's `set -e` must still remove the values file.
values_dir="$TMP_DIR/values-tmp"
mkdir -p "$values_dir"
FAKE_HELM_RC=1 FAKE_SECRETS="neon-db openrouter" TMPDIR="$values_dir" \
  run_case "$TMP_DIR/out" "set -e; $DEPLOY"
[ "$CASE_RC" -ne 0 ] || fail "a failed helm upgrade must fail the deploy"
leftover="$(find "$values_dir" -name 'sre-oci-exposure.*' | wc -l | tr -d ' ')"
[ "$leftover" -eq 0 ] || fail "a failed helm upgrade leaked $leftover values file(s)"

echo "oci deploy checks passed."
