#!/usr/bin/env bash
# Checks that every OpenShift docs topic a platform's knowledge base links to
# opens on every minor of that platform's window in
# shared/platform-versions.ts, the minors the chat may pin it to: HTTP 200 on
# the canonical URL with no redirect, since a moved topic can land on the docs
# front page with 200. Needs docs.redhat.com, so it is not part of CI.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
KB_DIR="$ROOT_DIR/knowledge_base"
DOCS_ROOT="https://docs.redhat.com/en/documentation/openshift_container_platform"

# The knowledge files each platform loads: knowledgeFiles in
# backend/src/lib/platform-profiles.ts plus the shared methodology file.
kb_files() {
  case "$1" in
    openshift) echo "$KB_DIR"/*.md "$KB_DIR/platforms/openshift/"*.md ;;
    aro-hcp) echo "$KB_DIR/sre-investigation-techniques.md" "$KB_DIR/platforms/aro-hcp/"*.md ;;
  esac
}

window_minors() {
  awk -v key="$1" '
    $0 ~ "^  \"?" key "\"?: defineWindow" { window = 1 }
    window && /minors:/ { gsub(/[^0-9.,]/, ""); gsub(/,/, " "); print; exit }
  ' "$ROOT_DIR/shared/platform-versions.ts"
}

failed=0
for platform in openshift aro-hcp; do
  minors="$(window_minors "$platform")"
  [ -n "$minors" ] || { echo "FAIL: no $platform window minors found" >&2; exit 1; }
  # shellcheck disable=SC2046 # kb_files prints one path per word
  topics="$(grep -hoE 'docs\.redhat\.com/en/documentation/(openshift_container_platform|red_hat_openshift)/[0-9]+\.[0-9]+/[^ )"]*' \
    $(kb_files "$platform") | sed -E 's#.*/[0-9]+\.[0-9]+/##' | sort -u || true)"
  [ -n "$topics" ] || { echo "$platform: no OpenShift docs links"; continue; }
  for minor in $minors; do
    while IFS= read -r topic; do
      url="$DOCS_ROOT/$minor/$topic"
      result="$(curl -s -o /dev/null -L --max-time 30 -w '%{http_code} %{url_effective}' "$url" || true)"
      if [ "$result" != "200 $url" ]; then
        echo "FAIL: $platform $url -> ${result:-no response}" >&2
        failed=1
      fi
    done <<<"$topics"
  done
  echo "$platform: $(wc -l <<<"$topics" | tr -d ' ') docs topics checked on $minors"
done

exit "$failed"
