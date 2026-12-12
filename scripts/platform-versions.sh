#!/usr/bin/env bash
# Print the platform pins from versions.env as KEY=value lines, plus the
# values derived from them, for consumers that cannot parse the file
# themselves:
#
#   bash scripts/platform-versions.sh >> "$GITHUB_ENV"
#
# Derived values:
#   K3S_IMAGE               docker.io/rancher/k3s:<K3S_VERSION with + -> ->
#   K3S_INSTALL_SCRIPT_URL  the install.sh tagged for K3S_VERSION
#
# Refuses a file that is not strictly KEY=value, so a malformed line fails the
# job that reads it instead of reaching $GITHUB_ENV half-parsed.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
VERSIONS_FILE="${VERSIONS_FILE:-$ROOT_DIR/versions.env}"

[ -f "$VERSIONS_FILE" ] || {
  echo "platform-versions: missing $VERSIONS_FILE" >&2
  exit 1
}

# No whitespace and no quotes in the value: Make, bash and $GITHUB_ENV would
# each read a quoted value differently.
kv_re="^([A-Z][A-Z0-9_]*)=([^[:space:]\"']+)\$"
k3s_version=""
line_no=0
while IFS= read -r line || [ -n "$line" ]; do
  line_no=$((line_no + 1))
  case "$line" in
    '' | '#'*) continue ;;
  esac
  if [[ ! "$line" =~ $kv_re ]]; then
    echo "platform-versions: $VERSIONS_FILE:$line_no is not KEY=value: $line" >&2
    exit 1
  fi
  printf '%s\n' "$line"
  if [ "${BASH_REMATCH[1]}" = K3S_VERSION ]; then
    k3s_version="${BASH_REMATCH[2]}"
  fi
done <"$VERSIONS_FILE"

[ -n "$k3s_version" ] || {
  echo "platform-versions: K3S_VERSION is not set in $VERSIONS_FILE" >&2
  exit 1
}

printf 'K3S_IMAGE=docker.io/rancher/k3s:%s\n' "${k3s_version//+/-}"
printf 'K3S_INSTALL_SCRIPT_URL=https://raw.githubusercontent.com/k3s-io/k3s/%s/install.sh\n' \
  "${k3s_version//+/%2B}"
