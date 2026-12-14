#!/usr/bin/env bash
# Usage exporter on the OCI box: GitHub Actions included usage and OpenRouter
# credit as metrics that Alloy ships to Grafana Cloud.
# Run through the make targets (docs/operations/oci/README.md, step 10):
#
#   secret    make oci-usage-exporter-secret    GitHub token from stdin
#   deploy    make oci-usage-exporter-deploy    install or upgrade the release
#   template  make oci-usage-exporter-template  render it locally, no cluster
#   status    make oci-usage-exporter-status    release, pod, Secret key names
#   down      make oci-usage-exporter-down      uninstall (typed confirmation)
#
# It runs in the app namespace because that is where Secret `openrouter`
# lives, and a pod can mount only Secrets of its own namespace. The GitHub
# token reaches the cluster only from stdin, through
# scripts/oci-addon-common.sh. The GitHub account is not secret and comes
# from .env.oci.
#
# Neon is not a source: its narrowest API key still has Editor rights on the
# project, too much to keep in the cluster for a usage read.
set -euo pipefail

UE_SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
UE_ROOT_DIR="$(cd "$UE_SCRIPT_DIR/.." && pwd)"
# shellcheck source=scripts/oci-addon-common.sh
source "$UE_SCRIPT_DIR/oci-addon-common.sh"

UE_RELEASE=usage-exporter
UE_CHART_DIR="$UE_ROOT_DIR/helm/usage-exporter"
UE_VERSIONS_FILE="${VERSIONS_FILE:-$UE_ROOT_DIR/versions.env}"
UE_GITHUB_SECRET=usage-exporter-github
UE_SECRET_KEY=token

ue_namespace() {
  local ns="${OCI_NAMESPACE:-sre-simulator}"
  [[ "$ns" =~ ^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$ ]] || die "OCI_NAMESPACE '$ns' is not a namespace name"
  printf '%s' "$ns"
}

# Usage: write_overlay <file>
# The values that come from versions.env and .env.oci. Every value is checked
# against a pattern with no quote, space or newline, so it cannot break out
# of its YAML scalar.
write_overlay() {
  local file=$1 image tag digest gh_user or_secret or_key
  image="$(oci_pin "$UE_VERSIONS_FILE" USAGE_EXPORTER_NODE_IMAGE)"
  [[ "$image" =~ ^[0-9]+\.[0-9]+\.[0-9]+-alpine@sha256:[0-9a-f]{64}$ ]] \
    || die "USAGE_EXPORTER_NODE_IMAGE must be <version>-alpine@sha256:<digest>, got '$image'"
  tag="${image%@*}"
  digest="${image#*@}"
  gh_user="${OCI_USAGE_GITHUB_USER:-}"
  or_secret="${OCI_OPENROUTER_SECRET_NAME:-openrouter}"
  or_key="${OCI_OPENROUTER_SECRET_KEY:-api-key}"
  if [ -n "$gh_user" ] && ! [[ "$gh_user" =~ ^[A-Za-z0-9]([A-Za-z0-9-]{0,38})$ ]]; then
    die "OCI_USAGE_GITHUB_USER '$gh_user' is not a GitHub account name"
  fi
  [[ "$or_secret" =~ ^[a-z0-9]([-a-z0-9.]{0,251}[a-z0-9])?$ ]] || die "OCI_OPENROUTER_SECRET_NAME '$or_secret' is not a Secret name"
  [[ "$or_key" =~ ^[-._A-Za-z0-9]+$ ]] || die "OCI_OPENROUTER_SECRET_KEY '$or_key' is not a Secret key"
  cat >"$file" <<EOF
image:
  tag: "$tag"
  digest: "$digest"
github:
  user: "$gh_user"
openrouter:
  secretName: "$or_secret"
  secretKey: "$or_key"
EOF
}

# Usage: source_report <namespace>
# One line per source: whether its Secret and key exist. Key names only.
source_report() {
  local ns=$1 name key keys label
  for label in github openrouter; do
    case "$label" in
      github) name=$UE_GITHUB_SECRET key=$UE_SECRET_KEY ;;
      openrouter) name="${OCI_OPENROUTER_SECRET_NAME:-openrouter}" key="${OCI_OPENROUTER_SECRET_KEY:-api-key}" ;;
    esac
    stdin_secret_state "$ns" "$name"
    if [ "$STDIN_SECRET_STATE" = absent ]; then
      echo "  $label: off (no secret/$name)"
      continue
    fi
    keys="$(stdin_secret_key_names "$ns" "$name")"
    if grep -qx -- "$key" <<<"$keys"; then
      echo "  $label: secret/$name key $key present"
    else
      echo "  $label: off (secret/$name has no '$key' key)"
    fi
  done
}

# OpenRouter needs no command here: the exporter mounts the app's own Secret.
cmd_secret() {
  stdin_secret_store "$(ue_namespace)" "$UE_GITHUB_SECRET" "$UE_SECRET_KEY" \
    "GitHub fine-grained PAT (Plan: read-only)"
  echo "The exporter reads it at its next poll (within USAGE_REFRESH_SECONDS); no restart needed."
}

cmd_template() {
  local overlay
  oci_work_dir oci-usage-exporter
  require_cli helm || exit 1
  overlay="$OCI_WORK_DIR/overlay.yaml"
  write_overlay "$overlay"
  helm template "$UE_RELEASE" "$UE_CHART_DIR" -n "$(ue_namespace)" --values "$overlay"
}

cmd_deploy() {
  local overlay ns
  oci_work_dir oci-usage-exporter
  ns="$(ue_namespace)"
  require_cli helm || exit 1
  overlay="$OCI_WORK_DIR/overlay.yaml"
  write_overlay "$overlay"
  [ -n "${OCI_USAGE_GITHUB_USER:-}" ] || echo "warning: OCI_USAGE_GITHUB_USER is empty; the github source stays off." >&2
  cluster_login || exit 1
  kc get namespace "$ns" >/dev/null 2>&1 \
    || die "namespace $ns does not exist; deploy the app first (make oci-deploy)."
  echo "Sources:"
  source_report "$ns"
  echo "Installing $UE_RELEASE into $ns"
  helm upgrade --install "$UE_RELEASE" "$UE_CHART_DIR" -n "$ns" \
    --kube-context "$OCI_KUBE_CONTEXT" --values "$overlay" \
    --wait --timeout 5m >/dev/null
  echo "Usage exporter is running. Verify in Grafana Cloud (docs/operations/oci/README.md, step 10)."
}

cmd_status() {
  local ns
  ns="$(ue_namespace)"
  cluster_login || exit 1
  echo "Release:"
  helm status "$UE_RELEASE" -n "$ns" --kube-context "$OCI_KUBE_CONTEXT" 2>/dev/null \
    | sed -n '1,/^REVISION/p' || echo "  (not installed)"
  echo ""
  echo "Pod:"
  kc -n "$ns" get pods -l "app.kubernetes.io/name=usage-exporter" -o wide 2>/dev/null || echo "  (none)"
  echo ""
  echo "Sources (key names only):"
  source_report "$ns"
  echo ""
  echo "Last polls:"
  kc -n "$ns" logs "deploy/$UE_RELEASE" --tail=200 2>/dev/null | grep -E '^source=' | tail -3 || echo "  (no log)"
}

cmd_down() {
  local confirm ns
  ns="$(ue_namespace)"
  cluster_login || exit 1
  printf 'Uninstalls %s from %s; its token Secret stays.\n' "$UE_RELEASE" "$ns"
  printf 'Type the release name to confirm: '
  IFS= read -r confirm || true
  [ "$confirm" = "$UE_RELEASE" ] || die "confirmation failed; nothing was removed."
  helm uninstall "$UE_RELEASE" -n "$ns" --kube-context "$OCI_KUBE_CONTEXT" --wait --timeout 5m
  echo "Removed. The token Secret goes with: kubectl -n $ns delete secret $UE_GITHUB_SECRET"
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
