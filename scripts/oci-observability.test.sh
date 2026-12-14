#!/usr/bin/env bash
# Regression tests for scripts/oci-observability.sh (make oci-observability-*)
# against a fake kubectl and a fake helm that record their arguments and
# stdin. Nothing here reaches a cluster or a registry.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SCRIPT="$ROOT_DIR/scripts/oci-observability.sh"
TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/oci-observability-test.XXXXXX")"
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

BIN="$TMP_DIR/bin"
mkdir -p "$BIN"

# kubectl: every argv goes to FAKE_LOG and every stdin it reads to FAKE_STDIN.
# The Secret is the directory FAKE_DATA/<name>, one file per key. FAKE_GET_ERROR
# makes the existence check fail with that message.
cat >"$BIN/kubectl" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' "$*" >>"${FAKE_LOG:?}"
if [ "${1:-}" = --context ]; then shift 2; fi
args=("$@")
case "$*" in
  "config view --minify -o jsonpath={.clusters[0].cluster.server}")
    printf '%s' "${FAKE_SERVER:-https://127.0.0.1:6443}" ;;
  "config current-context")
    printf '%s\n' "${FAKE_CONTEXT:-sre-simulator-oci}" ;;
  "get nodes") ;;
  "get namespace "*) [ "${FAKE_NS_EXISTS:-true}" = true ] || exit 1 ;;
  "create namespace "*) ;;
  *" get secret/"*" -o name")
    if [ -n "${FAKE_GET_ERROR:-}" ]; then echo "$FAKE_GET_ERROR" >&2; exit 1; fi
    name="${args[3]#secret/}"
    if [ ! -d "$FAKE_DATA/$name" ]; then
      echo "Error from server (NotFound): secrets \"$name\" not found" >&2
      exit 1
    fi
    printf 'secret/%s\n' "$name" ;;
  *" get secret "*" -o go-template="*)
    for f in "$FAKE_DATA/${args[4]}"/*; do [ -e "$f" ] && basename "$f"; done ;;
  *" create secret generic "*)
    name="${args[5]}"
    dest="$FAKE_DATA/$name"
    case "$*" in
      *"--dry-run=client -o yaml"*) dest="$FAKE_DATA/$name.pending" ;;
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
    if [ "$dest" != "$FAKE_DATA/$name" ]; then
      printf 'apiVersion: v1\nkind: Secret\nmetadata:\n  name: %s\n' "$name"
    fi ;;
  *" replace -f -")
    yaml="$(cat)"
    printf '%s\n' "$yaml" >>"${FAKE_STDIN:?}"
    name="${yaml##*name: }"
    rm -rf "${FAKE_DATA:?}/$name"
    mv "$FAKE_DATA/$name.pending" "$FAKE_DATA/$name" ;;
  *" get daemonset/"*) ;;
  *" rollout status "*) ;;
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
if [ "${1:-}" = template ]; then echo "kind: ConfigMap"; fi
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
TOKEN='glc_fake_test_token_not_real'

reset() {
  rm -rf "$FAKE_DATA"
  mkdir -p "$FAKE_DATA"
  : >"$FAKE_LOG"
  : >"$FAKE_STDIN"
  : >"$FAKE_MODES"
  : >"$FAKE_HELM_LOG"
  : >"$FAKE_HELM_VALUES"
  unset FAKE_GET_ERROR FAKE_CONTEXT OCI_NAMESPACE
  unset OCI_GRAFANA_PROM_URL OCI_GRAFANA_PROM_USER OCI_GRAFANA_LOKI_URL OCI_GRAFANA_LOKI_USER
}

set_endpoints() {
  export OCI_GRAFANA_PROM_URL=https://prometheus-prod-0-example.grafana.net/api/prom/push
  export OCI_GRAFANA_PROM_USER=111111
  export OCI_GRAFANA_LOKI_URL=https://logs-prod-0-example.grafana.net/loki/api/v1/push
  export OCI_GRAFANA_LOKI_USER=222222
}

# --- secret: a piped token creates the Secret, never through argv -----------
reset
printf '%s\n' "$TOKEN" | bash "$SCRIPT" secret >"$OUT" 2>&1 || fail "secret create: $(cat "$OUT")"
[ "$(cat "$FAKE_DATA/grafana-cloud-write/token")" = "$TOKEN" ] ||
  fail "the Secret must hold the token without its trailing newline"
assert_not_contains "$TOKEN" "$FAKE_LOG"
assert_not_contains "$TOKEN" "$OUT"
assert_contains "Created secret 'grafana-cloud-write' in namespace 'monitoring'." "$OUT"
assert_contains "Keys present (values not shown): token" "$OUT"
assert_contains "--context sre-simulator-oci -n monitoring create secret generic grafana-cloud-write --from-file=token=" "$FAKE_LOG"
[ "$(sort -u "$FAKE_MODES")" = drwx------ ] || fail "the token file's directory must be private, got $(cat "$FAKE_MODES")"
assert_not_contains " apply " "$FAKE_LOG"

# --- secret: an existing Secret is replaced, never applied -------------------
printf 'glc_rotated\n' | bash "$SCRIPT" secret >"$OUT" 2>&1 || fail "secret replace: $(cat "$OUT")"
[ "$(cat "$FAKE_DATA/grafana-cloud-write/token")" = glc_rotated ] || fail "replace must write the new token"
assert_contains "Replaced secret 'grafana-cloud-write'" "$OUT"
assert_contains "replace -f -" "$FAKE_LOG"
assert_not_contains " apply " "$FAKE_LOG"
assert_not_contains "glc_rotated" "$FAKE_LOG"
assert_not_contains "last-applied-configuration" "$FAKE_STDIN"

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

# --- secret: an API error is not read as "absent" ----------------------------
reset
if printf '%s\n' "$TOKEN" | FAKE_GET_ERROR='Unable to connect to the server' bash "$SCRIPT" secret >"$OUT" 2>&1; then
  fail "secret must stop when the existence check errors"
fi
assert_contains "cannot check whether secret/grafana-cloud-write exists" "$OUT"
assert_not_contains "create secret" "$FAKE_LOG"

# --- deploy: inputs are required and validated before the cluster -----------
reset
if bash "$SCRIPT" deploy >"$OUT" 2>&1; then fail "deploy must require the endpoints"; fi
assert_contains "missing: OCI_GRAFANA_PROM_URL OCI_GRAFANA_PROM_USER OCI_GRAFANA_LOKI_URL OCI_GRAFANA_LOKI_USER" "$OUT"
[ ! -s "$FAKE_HELM_LOG" ] || fail "deploy must not call helm without endpoints"

for case in \
  "OCI_GRAFANA_PROM_URL=http://prometheus.example.net/api/prom/push|must be an https:// URL" \
  "OCI_GRAFANA_LOKI_URL=https://logs.example.net/push\"x|must be an https:// URL" \
  "OCI_GRAFANA_PROM_USER=abc|numeric Grafana Cloud instance ID" \
  "OCI_NAMESPACE=Bad_NS|is not a namespace name"; do
  reset
  set_endpoints
  assignment="${case%%|*}"
  export "${assignment%%=*}=${assignment#*=}"
  if bash "$SCRIPT" deploy >"$OUT" 2>&1; then fail "deploy must refuse $assignment"; fi
  assert_contains "${case#*|}" "$OUT"
  [ ! -s "$FAKE_HELM_LOG" ] || fail "deploy must not call helm with $assignment"
  [ ! -s "$FAKE_LOG" ] || fail "deploy must validate $assignment before touching the cluster"
done

# --- deploy: refuses without the Secret ---------------------------------------
reset
set_endpoints
if bash "$SCRIPT" deploy >"$OUT" 2>&1; then fail "deploy must require the Secret"; fi
assert_contains "run make oci-observability-secret first" "$OUT"
[ ! -s "$FAKE_HELM_LOG" ] || fail "deploy must not call helm without the Secret"

# --- deploy: pinned chart, pinned context, endpoints in a values file --------
reset
set_endpoints
export OCI_NAMESPACE=sre-sim-test
mkdir -p "$FAKE_DATA/grafana-cloud-write"
printf '%s' "$TOKEN" >"$FAKE_DATA/grafana-cloud-write/token"
bash "$SCRIPT" deploy >"$OUT" 2>&1 || fail "deploy: $(cat "$OUT")"
chart_pin="$(sed -n 's/^K8S_MONITORING_CHART=//p' "$ROOT_DIR/versions.env")"
alloy_pin="$(sed -n 's/^ALLOY_IMAGE_TAG=//p' "$ROOT_DIR/versions.env")"
assert_contains "upgrade --install grafana-k8s-monitoring oci://ghcr.io/grafana/helm-charts/k8s-monitoring:$chart_pin -n monitoring --kube-context sre-simulator-oci" "$FAKE_HELM_LOG"
assert_contains "--values $ROOT_DIR/helm/k8s-monitoring/values-oci.yaml" "$FAKE_HELM_LOG"
assert_contains 'url: "https://prometheus-prod-0-example.grafana.net/api/prom/push"' "$FAKE_HELM_VALUES"
assert_contains "usernameFrom: '\"111111\"'" "$FAKE_HELM_VALUES"
assert_contains "usernameFrom: '\"222222\"'" "$FAKE_HELM_VALUES"
assert_contains 'namespaces: ["sre-sim-test", "kube-system", "monitoring"]' "$FAKE_HELM_VALUES"
# The usage exporter is discovered in the app namespace only.
grep -Fqx '  namespaces: ["sre-sim-test"]' <<<"$(grep -A1 -x 'annotationAutodiscovery:' "$FAKE_HELM_VALUES")" ||
  fail "annotationAutodiscovery must be limited to the app namespace: $(cat "$FAKE_HELM_VALUES")"
assert_contains "tag: \"${alloy_pin%@*}\"" "$FAKE_HELM_VALUES"
assert_contains "digest: \"${alloy_pin#*@}\"" "$FAKE_HELM_VALUES"
assert_not_contains "$TOKEN" "$FAKE_HELM_LOG"
assert_not_contains "$TOKEN" "$FAKE_HELM_VALUES"
assert_not_contains "--set" "$FAKE_HELM_LOG"
assert_contains "rollout status daemonset/grafana-k8s-monitoring-alloy" "$FAKE_LOG"

# --- deploy: an in-cluster http sink is allowed ------------------------------
reset
set_endpoints
export OCI_GRAFANA_LOKI_URL=http://loki.sink.svc.cluster.local:3100/loki/api/v1/push
mkdir -p "$FAKE_DATA/grafana-cloud-write"
printf '%s' "$TOKEN" >"$FAKE_DATA/grafana-cloud-write/token"
bash "$SCRIPT" deploy >"$OUT" 2>&1 || fail "deploy to an in-cluster sink: $(cat "$OUT")"

# --- template: renders with placeholders, without a cluster ------------------
reset
bash "$SCRIPT" template >"$OUT" 2>&1 || fail "template: $(cat "$OUT")"
assert_contains "template grafana-k8s-monitoring oci://ghcr.io/grafana/helm-charts/k8s-monitoring:$chart_pin -n monitoring" "$FAKE_HELM_LOG"
assert_contains "https://prometheus.invalid/api/prom/push" "$FAKE_HELM_VALUES"
[ ! -s "$FAKE_LOG" ] || fail "template must not call kubectl: $(cat "$FAKE_LOG")"

# --- the pins exist and have the shape the script requires -------------------
[[ "$chart_pin" =~ ^[0-9]+\.[0-9]+\.[0-9]+@sha256:[0-9a-f]{64}$ ]] || fail "K8S_MONITORING_CHART has the wrong shape"
[[ "$alloy_pin" =~ ^v[0-9]+\.[0-9]+\.[0-9]+@sha256:[0-9a-f]{64}$ ]] || fail "ALLOY_IMAGE_TAG has the wrong shape"

echo "oci-observability tests passed"
