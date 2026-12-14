#!/usr/bin/env bash
# Regression tests for scripts/oci-usage-exporter.sh (make oci-usage-exporter-*)
# against a fake kubectl and a fake helm that record their arguments and
# stdin. Nothing here reaches a cluster or a registry.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SCRIPT="$ROOT_DIR/scripts/oci-usage-exporter.sh"
TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/oci-usage-exporter-test.XXXXXX")"
trap 'rm -rf "$TMP_DIR"' EXIT

fail() {
  echo "FAIL: $*" >&2
  exit 1
}

assert_contains() {
  grep -Fq -- "$1" "$2" || fail "expected '$1' in $2: $(cat "$2")"
}

assert_not_contains() {
  if grep -Fq -- "$1" "$2"; then fail "did not expect '$1' in $2"; fi
}

# The real helm, for the chart render check; the fake below shadows it.
REAL_HELM="$(command -v helm)"
BIN="$TMP_DIR/bin"
mkdir -p "$BIN"

# kubectl: every argv goes to FAKE_LOG and every stdin it reads to FAKE_STDIN.
# A Secret is the directory FAKE_DATA/<namespace>/<name>, one file per key.
cat >"$BIN/kubectl" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' "$*" >>"${FAKE_LOG:?}"
if [ "${1:-}" = --context ]; then shift 2; fi
ns=""
if [ "${1:-}" = -n ]; then ns=$2; shift 2; fi
args=("$@")
case "$*" in
  "config view --minify -o jsonpath={.clusters[0].cluster.server}")
    printf '%s' "${FAKE_SERVER:-https://127.0.0.1:6443}" ;;
  "config current-context")
    printf '%s\n' "${FAKE_CONTEXT:-sre-simulator-oci}" ;;
  "get nodes") ;;
  "get namespace "*) [ "${FAKE_NS_EXISTS:-true}" = true ] || exit 1 ;;
  "create namespace "*) ;;
  "get secret/"*" -o name")
    name="${args[1]#secret/}"
    if [ ! -d "$FAKE_DATA/$ns/$name" ]; then
      echo "Error from server (NotFound): secrets \"$name\" not found" >&2
      exit 1
    fi
    printf 'secret/%s\n' "$name" ;;
  "get secret "*" -o go-template="*)
    for f in "$FAKE_DATA/$ns/${args[2]}"/*; do [ -e "$f" ] && basename "$f"; done ;;
  "create secret generic "*)
    name="${args[3]}"
    dest="$FAKE_DATA/$ns/$name"
    case "$*" in
      *"--dry-run=client -o yaml"*) dest="$FAKE_DATA/$ns/$name.pending" ;;
      *) [ ! -d "$dest" ] || { echo "AlreadyExists" >&2; exit 1; } ;;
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
    if [ "$dest" != "$FAKE_DATA/$ns/$name" ]; then
      printf 'apiVersion: v1\nkind: Secret\nmetadata:\n  name: %s\n' "$name"
    fi ;;
  "replace -f -")
    yaml="$(cat)"
    printf '%s\n' "$yaml" >>"${FAKE_STDIN:?}"
    name="${yaml##*name: }"
    rm -rf "${FAKE_DATA:?}/$ns/$name"
    mv "$FAKE_DATA/$ns/$name.pending" "$FAKE_DATA/$ns/$name" ;;
  *) echo "unexpected kubectl call: $*" >&2; exit 2 ;;
esac
EOF

# helm: argv to FAKE_HELM_LOG, the content of every --values file to
# FAKE_HELM_VALUES (the generated one is gone by the time the test looks).
cat >"$BIN/helm" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' "$*" >>"${FAKE_HELM_LOG:?}"
prev=""
for arg in "$@"; do
  if [ "$prev" = --values ]; then cat "$arg" >>"${FAKE_HELM_VALUES:?}"; fi
  prev=$arg
done
if [ "${1:-}" = template ]; then echo "kind: Deployment"; fi
EOF
chmod +x "$BIN/kubectl" "$BIN/helm"

export PATH="$BIN:$PATH"
export KUBECONFIG="$TMP_DIR/kubeconfig"
: >"$KUBECONFIG"
export FAKE_LOG="$TMP_DIR/kubectl.log"
export FAKE_STDIN="$TMP_DIR/kubectl.stdin"
export FAKE_MODES="$TMP_DIR/modes"
export FAKE_DATA="$TMP_DIR/data"
export FAKE_HELM_LOG="$TMP_DIR/helm.log"
export FAKE_HELM_VALUES="$TMP_DIR/helm.values"
OUT="$TMP_DIR/out"
TOKEN='github_pat_FAKE_not_a_real_token_0001'

reset() {
  rm -rf "$FAKE_DATA"
  mkdir -p "$FAKE_DATA"
  : >"$FAKE_LOG"
  : >"$FAKE_STDIN"
  : >"$FAKE_MODES"
  : >"$FAKE_HELM_LOG"
  : >"$FAKE_HELM_VALUES"
  unset FAKE_CONTEXT FAKE_NS_EXISTS OCI_NAMESPACE
  unset OCI_USAGE_GITHUB_USER OCI_OPENROUTER_SECRET_NAME OCI_OPENROUTER_SECRET_KEY
}

# --- secret: a piped token creates the Secret, never through argv -----------
reset
printf '%s\n' "$TOKEN" | bash "$SCRIPT" secret >"$OUT" 2>&1 || fail "secret create: $(cat "$OUT")"
[ "$(cat "$FAKE_DATA/sre-simulator/usage-exporter-github/token")" = "$TOKEN" ] ||
  fail "the Secret must hold the token without its trailing newline"
assert_not_contains "$TOKEN" "$FAKE_LOG"
assert_not_contains "$TOKEN" "$OUT"
assert_contains "Created secret 'usage-exporter-github' in namespace 'sre-simulator'." "$OUT"
assert_contains "Keys present (values not shown): token" "$OUT"
assert_contains "--context sre-simulator-oci -n sre-simulator create secret generic usage-exporter-github --from-file=token=" "$FAKE_LOG"
[ "$(sort -u "$FAKE_MODES")" = drwx------ ] || fail "the token file's directory must be private, got $(cat "$FAKE_MODES")"
assert_not_contains " apply " "$FAKE_LOG"

# --- secret: a second run replaces, in the namespace OCI_NAMESPACE names -----
printf 'github_pat_first\n' | OCI_NAMESPACE=sre-sim-test bash "$SCRIPT" secret >"$OUT" 2>&1 ||
  fail "secret in another namespace: $(cat "$OUT")"
printf 'github_pat_rotated\n' | OCI_NAMESPACE=sre-sim-test bash "$SCRIPT" secret >"$OUT" 2>&1 ||
  fail "secret replace: $(cat "$OUT")"
[ "$(cat "$FAKE_DATA/sre-sim-test/usage-exporter-github/token")" = github_pat_rotated ] || fail "replace must write the new token"
assert_contains "Replaced secret 'usage-exporter-github' in namespace 'sre-sim-test'." "$OUT"
assert_contains "replace -f -" "$FAKE_LOG"
assert_not_contains "github_pat_rotated" "$FAKE_LOG"
assert_not_contains "last-applied-configuration" "$FAKE_STDIN"
[ "$(cat "$FAKE_DATA/sre-simulator/usage-exporter-github/token")" = "$TOKEN" ] || fail "another namespace must not touch the first Secret"

# --- secret: empty or malformed input changes nothing ------------------------
for bad in '' $'\n' 'two words' $'line1\nline2'; do
  reset
  if printf '%s' "$bad" | bash "$SCRIPT" secret >"$OUT" 2>&1; then
    fail "secret must refuse input '$bad'"
  fi
  [ ! -s "$FAKE_LOG" ] || fail "a refused token must not reach kubectl at all: $(cat "$FAKE_LOG")"
  [ -z "$(ls -A "$FAKE_DATA")" ] || fail "a refused token must not create anything"
done
assert_contains "nothing was written" "$OUT"

# --- secret: the wrong kube context is refused before any write --------------
reset
if printf '%s\n' "$TOKEN" | FAKE_CONTEXT=k3d-other bash "$SCRIPT" secret >"$OUT" 2>&1; then
  fail "secret must refuse a context other than the OCI box"
fi
assert_contains "does not target the OCI box" "$OUT"
assert_not_contains "create secret" "$FAKE_LOG"

# --- make: the token travels on stdin ------------------------------------------
reset
printf '%s\n' "$TOKEN" | make -s -C "$ROOT_DIR" oci-usage-exporter-secret OCI_ENV_FILE=/dev/null >"$OUT" 2>&1 ||
  fail "make oci-usage-exporter-secret: $(cat "$OUT")"
[ "$(cat "$FAKE_DATA/sre-simulator/usage-exporter-github/token")" = "$TOKEN" ] || fail "make must pass stdin through"
assert_not_contains "$TOKEN" "$FAKE_LOG"
assert_not_contains "$TOKEN" "$OUT"

# --- template: pinned image and .env.oci inputs in a values file -------------
reset
export OCI_USAGE_GITHUB_USER=example-user
bash "$SCRIPT" template >"$OUT" 2>&1 || fail "template: $(cat "$OUT")"
pin="$(sed -n 's/^USAGE_EXPORTER_NODE_IMAGE=//p' "$ROOT_DIR/versions.env")"
assert_contains "template usage-exporter $ROOT_DIR/helm/usage-exporter -n sre-simulator --values" "$FAKE_HELM_LOG"
assert_contains "tag: \"${pin%@*}\"" "$FAKE_HELM_VALUES"
assert_contains "digest: \"${pin#*@}\"" "$FAKE_HELM_VALUES"
assert_contains 'user: "example-user"' "$FAKE_HELM_VALUES"
assert_contains 'secretName: "openrouter"' "$FAKE_HELM_VALUES"
assert_contains 'secretKey: "api-key"' "$FAKE_HELM_VALUES"
assert_not_contains "--set" "$FAKE_HELM_LOG"
[ ! -s "$FAKE_LOG" ] || fail "template must not call kubectl: $(cat "$FAKE_LOG")"

# --- chart: uid 1000 can read the projected Secret files ----------------------
# They are root-owned; fsGroup 1000 plus a group-readable mode is what lets the
# non-root exporter open them.
rendered="$("$REAL_HELM" template usage-exporter "$ROOT_DIR/helm/usage-exporter" --set image.tag=t)"
[ "$(yq 'select(.kind == "Deployment") | .spec.template.spec.securityContext.fsGroup' <<<"$rendered")" = 1000 ] ||
  fail "the pod must set fsGroup 1000"
[ "$(yq 'select(.kind == "Deployment") | .spec.template.spec.securityContext.runAsUser' <<<"$rendered")" = 1000 ] ||
  fail "the pod must run as uid 1000"
mode="$(yq 'select(.kind == "Deployment") | .spec.template.spec.volumes[] | select(.name == "credentials") | .projected.defaultMode' <<<"$rendered")"
[ $((mode & 040)) -ne 0 ] || fail "the credential files must be group-readable, got mode $mode"
[ $((mode & 004)) -eq 0 ] || fail "the credential files must not be world-readable, got mode $mode"

# --- deploy: inputs are validated before the cluster -------------------------
for case in \
  "OCI_USAGE_GITHUB_USER=bad\"user|is not a GitHub account name" \
  "OCI_OPENROUTER_SECRET_NAME=Bad_Name|is not a Secret name" \
  "OCI_NAMESPACE=Bad_NS|is not a namespace name"; do
  reset
  assignment="${case%%|*}"
  export "${assignment%%=*}=${assignment#*=}"
  if bash "$SCRIPT" deploy >"$OUT" 2>&1; then fail "deploy must refuse $assignment"; fi
  assert_contains "${case#*|}" "$OUT"
  [ ! -s "$FAKE_HELM_LOG" ] || fail "deploy must not call helm with $assignment"
  [ ! -s "$FAKE_LOG" ] || fail "deploy must validate $assignment before touching the cluster"
done

# --- deploy: refuses without the app namespace -------------------------------
reset
if FAKE_NS_EXISTS=false bash "$SCRIPT" deploy >"$OUT" 2>&1; then fail "deploy must require the namespace"; fi
assert_contains "deploy the app first" "$OUT"
[ ! -s "$FAKE_HELM_LOG" ] || fail "deploy must not call helm without the namespace"

# --- deploy: pinned context, sources reported by key name only ---------------
reset
export OCI_USAGE_GITHUB_USER=example-user
mkdir -p "$FAKE_DATA/sre-simulator/usage-exporter-github" "$FAKE_DATA/sre-simulator/openrouter"
printf '%s' "$TOKEN" >"$FAKE_DATA/sre-simulator/usage-exporter-github/token"
printf 'sk-or-v1-FAKE' >"$FAKE_DATA/sre-simulator/openrouter/other-key"
bash "$SCRIPT" deploy >"$OUT" 2>&1 || fail "deploy: $(cat "$OUT")"
assert_contains "upgrade --install usage-exporter $ROOT_DIR/helm/usage-exporter -n sre-simulator --kube-context sre-simulator-oci" "$FAKE_HELM_LOG"
assert_contains "github: secret/usage-exporter-github key token present" "$OUT"
assert_contains "openrouter: off (secret/openrouter has no 'api-key' key)" "$OUT"
assert_not_contains "$TOKEN" "$OUT"
assert_not_contains "sk-or-v1-FAKE" "$OUT"
assert_not_contains "$TOKEN" "$FAKE_HELM_VALUES"
# Secrets are only ever read for existence and key names, never for data.
secret_reads="$(grep -E 'get secret' "$FAKE_LOG")"
if grep -vqE -- '-o (name|go-template=[{][{]range )' <<<"$secret_reads"; then
  fail "a Secret was read for more than its key names: $secret_reads"
fi

# --- the pin exists and has the shape the script requires --------------------
[[ "$pin" =~ ^[0-9]+\.[0-9]+\.[0-9]+-alpine@sha256:[0-9a-f]{64}$ ]] || fail "USAGE_EXPORTER_NODE_IMAGE has the wrong shape"

echo "oci-usage-exporter tests passed"
