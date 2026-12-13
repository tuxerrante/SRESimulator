#!/usr/bin/env bash
# grafana/k8s-monitoring on the OCI box: k3s metrics and pod logs to Grafana
# Cloud. Run through the make targets (docs/operations/oci/README.md, step 8):
#
#   secret    make oci-observability-secret    store the write token from stdin
#   deploy    make oci-observability-deploy    install or upgrade the release
#   template  make oci-observability-template  render it locally, no cluster
#   status    make oci-observability-status    release, pods, Secret key names
#   down      make oci-observability-down      uninstall (typed confirmation)
#
# The token reaches the cluster only from stdin, through a file in a private
# temp dir that is removed on exit: never argv, an env file or an annotation.
# A replace goes through `kubectl replace`, so no last-applied-configuration
# annotation keeps a copy. The stack's endpoints and instance IDs are not
# secret but are specific to the owner's account, so they come from .env.oci
# (gitignored) and reach Helm in a generated values file, never this repo.
set -euo pipefail

OBS_SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
OBS_ROOT_DIR="$(cd "$OBS_SCRIPT_DIR/.." && pwd)"
# shellcheck source=scripts/oci-deploy.sh
source "$OBS_SCRIPT_DIR/oci-deploy.sh"

# Fixed rather than configurable: the log stages in the values file name the
# release namespace, because the chart's tpl context cannot see it.
OBS_NAMESPACE=monitoring
OBS_RELEASE=grafana-k8s-monitoring
OBS_SECRET=grafana-cloud-write
OBS_SECRET_KEY=token
OBS_CHART_REPO=oci://ghcr.io/grafana/helm-charts/k8s-monitoring
OBS_VALUES_FILE="$OBS_ROOT_DIR/helm/k8s-monitoring/values-oci.yaml"
OBS_VERSIONS_FILE="${VERSIONS_FILE:-$OBS_ROOT_DIR/versions.env}"
# The DaemonSet the operator creates from the Alloy object in the chart.
OBS_ALLOY_DAEMONSET="$OBS_RELEASE-alloy"

die() {
  echo "error: $*" >&2
  exit 1
}

kc() {
  kubectl --context "$OCI_KUBE_CONTEXT" "$@"
}

cleanup() {
  if [ -n "${OBS_TTY_SAVED:-}" ]; then stty "$OBS_TTY_SAVED" </dev/tty || true; fi
  if [ -n "${OBS_WORK_DIR:-}" ]; then rm -rf "$OBS_WORK_DIR"; fi
}

make_work_dir() {
  umask 077
  trap cleanup EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM
  OBS_WORK_DIR="$(mktemp -d "${TMPDIR:-/tmp}/oci-observability.XXXXXX")"
  chmod 700 "$OBS_WORK_DIR"
}

# Usage: pin <KEY>
# Prints a value from versions.env, the single home of the platform pins.
pin() {
  local value
  value="$(sed -n "s/^$1=//p" "$OBS_VERSIONS_FILE")"
  [ -n "$value" ] || die "$1 is not set in $OBS_VERSIONS_FILE"
  printf '%s' "$value"
}

# Usage: chart_ref
# The chart as <repo>:<version>@sha256:<digest>; Helm refuses a download whose
# manifest digest differs.
chart_ref() {
  local chart
  chart="$(pin K8S_MONITORING_CHART)"
  [[ "$chart" =~ ^[0-9]+\.[0-9]+\.[0-9]+@sha256:[0-9a-f]{64}$ ]] \
    || die "K8S_MONITORING_CHART must be <version>@sha256:<digest>, got '$chart'"
  printf '%s:%s' "$OBS_CHART_REPO" "$chart"
}

# Usage: validate_url <name> <value>
# https for anything off the cluster. Plain http only for an in-cluster
# Service, where the credentials never cross a network the box does not own.
validate_url() {
  local name=$1 value=$2
  if [[ "$value" =~ ^https://[A-Za-z0-9.-]+(:[0-9]+)?(/[A-Za-z0-9._/-]*)?$ ]]; then
    return 0
  fi
  if [[ "$value" =~ ^http://[a-z0-9.-]+\.svc(\.cluster\.local)?(:[0-9]+)?(/[A-Za-z0-9._/-]*)?$ ]]; then
    return 0
  fi
  die "$name must be an https:// URL (or http:// to an in-cluster .svc host), got '$value'"
}

validate_user() {
  [[ "$2" =~ ^[0-9]+$ ]] || die "$1 must be the numeric Grafana Cloud instance ID, got '$2'"
}

validate_namespace() {
  [[ "$1" =~ ^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$ ]] || die "OCI_NAMESPACE '$1' is not a namespace name"
}

# Usage: write_overlay <file> <placeholders|endpoints>
# The values that are specific to the owner's stack or come from versions.env.
# `placeholders` renders without .env.oci, for `template` and CI.
write_overlay() {
  local file=$1 mode=$2 prom_url prom_user loki_url loki_user app_ns alloy tag digest
  app_ns="${OCI_NAMESPACE:-sre-simulator}"
  validate_namespace "$app_ns"
  if [ "$mode" = endpoints ]; then
    prom_url="$OCI_GRAFANA_PROM_URL"
    prom_user="$OCI_GRAFANA_PROM_USER"
    loki_url="$OCI_GRAFANA_LOKI_URL"
    loki_user="$OCI_GRAFANA_LOKI_USER"
    validate_url OCI_GRAFANA_PROM_URL "$prom_url"
    validate_user OCI_GRAFANA_PROM_USER "$prom_user"
    validate_url OCI_GRAFANA_LOKI_URL "$loki_url"
    validate_user OCI_GRAFANA_LOKI_USER "$loki_user"
  else
    prom_url=https://prometheus.invalid/api/prom/push
    prom_user=0
    loki_url=https://logs.invalid/loki/api/v1/push
    loki_user=0
  fi
  alloy="$(pin ALLOY_IMAGE_TAG)"
  [[ "$alloy" =~ ^v[0-9]+\.[0-9]+\.[0-9]+@sha256:[0-9a-f]{64}$ ]] \
    || die "ALLOY_IMAGE_TAG must be v<version>@sha256:<digest>, got '$alloy'"
  tag="${alloy%@*}"
  digest="${alloy#*@}"
  # Every value was validated above against a pattern with no quote, space or
  # newline, so it cannot break out of its YAML scalar.
  cat >"$file" <<EOF
destinations:
  grafanaCloudMetrics:
    url: "$prom_url"
    auth:
      usernameFrom: '"$prom_user"'
  grafanaCloudLogs:
    url: "$loki_url"
    auth:
      usernameFrom: '"$loki_user"'
podLogsViaLoki:
  namespaces: ["$app_ns", "kube-system", "$OBS_NAMESPACE"]
collectors:
  alloy:
    image:
      tag: "$tag"
      digest: "$digest"
EOF
}

require_endpoints() {
  local missing="" v
  for v in OCI_GRAFANA_PROM_URL OCI_GRAFANA_PROM_USER OCI_GRAFANA_LOKI_URL OCI_GRAFANA_LOKI_USER; do
    if [ -z "${!v:-}" ]; then missing="$missing $v"; fi
  done
  if [ -n "$missing" ]; then
    die "missing:$missing (set them in .env.oci; .env.oci.example lists them)"
  fi
}

# Usage: secret_state
# Sets OBS_SECRET_STATE to present or absent. Any error but NotFound stops the
# run, so a dropped tunnel never reads as "absent" and leads to a create.
secret_state() {
  local out
  if out=$(kc -n "$OBS_NAMESPACE" get "secret/$OBS_SECRET" -o name 2>&1); then
    OBS_SECRET_STATE=present
    return 0
  fi
  case "$out" in
    *"(NotFound)"*) OBS_SECRET_STATE=absent ;;
    *) die "cannot check whether secret/$OBS_SECRET exists: $out" ;;
  esac
}

# shellcheck disable=SC2016 # a kubectl go-template, not shell expansion
KEY_NAMES_TEMPLATE='{{range $k, $v := .data}}{{$k}}{{"\n"}}{{end}}'

secret_key_names() {
  kc -n "$OBS_NAMESPACE" get secret "$OBS_SECRET" -o "go-template=$KEY_NAMES_TEMPLATE"
}

# Usage: read_token <dest-file>
# A terminal gets a prompt with echo off; a pipe (`op read ... |`) is read
# whole, and one trailing newline is dropped by the command substitution.
read_token() {
  local dest=$1 value
  if [ -t 0 ]; then
    printf 'Grafana Cloud write token for %s/%s: ' "$OBS_NAMESPACE" "$OBS_SECRET" >/dev/tty
    OBS_TTY_SAVED=$(stty -g </dev/tty)
    stty -echo </dev/tty
    IFS= read -r value </dev/tty || true
    stty "$OBS_TTY_SAVED" </dev/tty
    OBS_TTY_SAVED=""
    printf '\n' >/dev/tty
  else
    value="$(cat)"
  fi
  if [ -z "$value" ]; then
    die "empty token on stdin; nothing was written."
  fi
  # Printable, no whitespace: catches a pasted multi-line blob or a stray
  # space before Grafana Cloud rejects it with a bare 401.
  if ! [[ "$value" =~ ^[[:graph:]]+$ ]]; then
    die "the token must be one line with no spaces or control characters; nothing was written."
  fi
  printf '%s' "$value" >"$dest"
}

cmd_secret() {
  local token_file
  make_work_dir
  token_file="$OBS_WORK_DIR/$OBS_SECRET_KEY"
  # Read before touching the cluster: an empty pipe changes nothing.
  read_token "$token_file"
  cluster_login || exit 1
  # ensure_namespace, from kube-deploy-common.sh, calls "$KUBE_CLI".
  # shellcheck disable=SC2034
  KUBE_CLI=kc
  ensure_namespace "$OBS_NAMESPACE"
  secret_state
  if [ "$OBS_SECRET_STATE" = present ]; then
    kc -n "$OBS_NAMESPACE" create secret generic "$OBS_SECRET" \
        "--from-file=$OBS_SECRET_KEY=$token_file" --dry-run=client -o yaml \
      | kc -n "$OBS_NAMESPACE" replace -f - >/dev/null
    echo "Replaced secret '$OBS_SECRET' in namespace '$OBS_NAMESPACE'."
    echo "Alloy re-reads it within a minute; no restart needed."
  else
    kc -n "$OBS_NAMESPACE" create secret generic "$OBS_SECRET" \
        "--from-file=$OBS_SECRET_KEY=$token_file" >/dev/null
    echo "Created secret '$OBS_SECRET' in namespace '$OBS_NAMESPACE'."
  fi
  rm -f "$token_file"
  echo "Keys present (values not shown): $(secret_key_names | tr '\n' ' ')"
}

cmd_template() {
  local overlay mode=placeholders
  make_work_dir
  require_cli helm || exit 1
  if [ -n "${OCI_GRAFANA_PROM_URL:-}${OCI_GRAFANA_LOKI_URL:-}" ]; then
    require_endpoints
    mode=endpoints
  fi
  overlay="$OBS_WORK_DIR/overlay.yaml"
  write_overlay "$overlay" "$mode"
  helm template "$OBS_RELEASE" "$(chart_ref)" -n "$OBS_NAMESPACE" \
    --values "$OBS_VALUES_FILE" --values "$overlay"
}

cmd_deploy() {
  local overlay keys i
  make_work_dir
  require_endpoints
  require_cli helm || exit 1
  overlay="$OBS_WORK_DIR/overlay.yaml"
  write_overlay "$overlay" endpoints
  cluster_login || exit 1
  secret_state
  if [ "$OBS_SECRET_STATE" = absent ]; then
    die "secret/$OBS_SECRET is missing in namespace $OBS_NAMESPACE; run make oci-observability-secret first."
  fi
  keys="$(secret_key_names)"
  if ! grep -qx "$OBS_SECRET_KEY" <<<"$keys"; then
    die "secret/$OBS_SECRET has no '$OBS_SECRET_KEY' key; rerun make oci-observability-secret."
  fi

  echo "Installing $OBS_RELEASE ($(pin K8S_MONITORING_CHART | cut -d@ -f1)) into $OBS_NAMESPACE"
  helm upgrade --install "$OBS_RELEASE" "$(chart_ref)" -n "$OBS_NAMESPACE" \
    --kube-context "$OCI_KUBE_CONTEXT" \
    --values "$OBS_VALUES_FILE" --values "$overlay" \
    --wait --timeout 10m >/dev/null

  # helm --wait covers the operator, kube-state-metrics and node-exporter; the
  # Alloy DaemonSet is created by the operator afterwards.
  for i in $(seq 1 60); do
    if kc -n "$OBS_NAMESPACE" get "daemonset/$OBS_ALLOY_DAEMONSET" >/dev/null 2>&1; then break; fi
    if [ "$i" -eq 60 ]; then die "the operator did not create daemonset/$OBS_ALLOY_DAEMONSET in 2 minutes; check make oci-observability-status."; fi
    sleep 2
  done
  kc -n "$OBS_NAMESPACE" rollout status "daemonset/$OBS_ALLOY_DAEMONSET" --timeout=5m >/dev/null \
    || die "daemonset/$OBS_ALLOY_DAEMONSET is not ready; check make oci-observability-status."
  echo "Observability is running. Verify in Grafana Cloud (docs/operations/oci/README.md, step 8)."
}

cmd_status() {
  cluster_login || exit 1
  if ! kc get namespace "$OBS_NAMESPACE" >/dev/null 2>&1; then
    echo "Namespace '$OBS_NAMESPACE' does not exist. Run make oci-observability-secret, then make oci-observability-deploy."
    return 0
  fi
  echo "Release:"
  helm status "$OBS_RELEASE" -n "$OBS_NAMESPACE" --kube-context "$OCI_KUBE_CONTEXT" 2>/dev/null \
    | sed -n '1,/^REVISION/p' || echo "  (not installed)"
  echo ""
  echo "Pods:"
  kc -n "$OBS_NAMESPACE" get pods -o wide 2>/dev/null || echo "  (no pods)"
  echo ""
  secret_state
  if [ "$OBS_SECRET_STATE" = present ]; then
    echo "Secret '$OBS_SECRET' keys (values not shown): $(secret_key_names | tr '\n' ' ')"
  else
    echo "Secret '$OBS_SECRET' is missing."
  fi
}

cmd_down() {
  local confirm
  cluster_login || exit 1
  printf 'Uninstalls %s from %s; the Secret and namespace stay.\n' "$OBS_RELEASE" "$OBS_NAMESPACE"
  printf 'Type the release name to confirm: '
  IFS= read -r confirm || true
  [ "$confirm" = "$OBS_RELEASE" ] || die "confirmation failed; nothing was removed."
  helm uninstall "$OBS_RELEASE" -n "$OBS_NAMESPACE" --kube-context "$OCI_KUBE_CONTEXT" --wait --timeout 5m
  echo "Removed. Delete the rest with: kubectl delete namespace $OBS_NAMESPACE"
}

main() {
  case "${1:-}" in
    secret) cmd_secret ;;
    deploy) cmd_deploy ;;
    template) cmd_template ;;
    status) cmd_status ;;
    down) cmd_down ;;
    *) die "usage: $0 secret|deploy|template|status|down" ;;
  esac
}

main "$@"
