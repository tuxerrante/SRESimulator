#!/usr/bin/env bash
# Checks that every OpenShift docs topic the knowledge base links to opens on
# every minor the chat may pin it to. A moved topic can land on the docs front
# page with 200, so the topic must still be in the final URL. Needs
# docs.redhat.com, so it is not part of CI.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."

minors="$(awk '/^  openshift: defineWindow/ { found = 1 }
  found && /minors:/ { gsub(/[^0-9.,]/, ""); gsub(/,/, " "); print; exit }' shared/platform-versions.ts)"
topics="$(grep -rhoE 'docs\.redhat\.com/en/documentation/[a-z_]+/[0-9.]+/[^ )"]+' knowledge_base |
  sed -E 's#.*/[0-9.]+/##' | sort -u)"
[[ -n "$minors" && -n "$topics" ]] || { echo "FAIL: no minors or no topics found" >&2; exit 1; }

failed=0
for minor in $minors; do
  for topic in $topics; do
    result="$(curl -s -o /dev/null -L --max-time 30 -w '%{http_code} %{url_effective}' \
      "https://docs.redhat.com/en/documentation/red_hat_openshift/$minor/$topic" || true)"
    [[ "$result" == "200 "*"/$minor/$topic" ]] || { echo "FAIL: $minor $topic -> $result" >&2; failed=1; }
  done
done
exit "$failed"
