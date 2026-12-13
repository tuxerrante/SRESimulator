#!/usr/bin/env bash
# Runs the pod-log pipeline that helm/k8s-monitoring/values-oci.yaml renders,
# in the pinned Alloy image, over scripts/fixtures/oci-observability-logs.tsv,
# and fails unless every line comes out exactly as the fixture expects:
# redacted, untouched or dropped.
#
# The block under test is cut from the chart's rendered config.alloy
# (`make oci-observability-template`), so it includes the chart's own CRI
# parsing ahead of the redaction stages, not a hand copy of them.
#
# Needs docker, helm, yq and jq, and network for the pinned chart and image.
# Nothing here touches a cluster. KEEP_WORK=1 keeps the generated config and
# the Alloy container for debugging.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
FIXTURE="$ROOT_DIR/scripts/fixtures/oci-observability-logs.tsv"
WORK="$(mktemp -d "${TMPDIR:-/tmp}/oci-observability-redaction.XXXXXX")"
CONTAINER="oci-observability-redaction-$$"
cleanup() {
  docker rm -f "$CONTAINER" >/dev/null 2>&1 || true
  rm -rf "$WORK"
}
[ -n "${KEEP_WORK:-}" ] || trap cleanup EXIT

fail() {
  echo "FAIL: $*" >&2
  exit 1
}

for cli in docker helm yq jq; do
  command -v "$cli" >/dev/null 2>&1 || fail "$cli is required"
done

alloy_image="docker.io/grafana/alloy:$(sed -n 's/^ALLOY_IMAGE_TAG=//p' "$ROOT_DIR/versions.env")"

# --- the pipeline, as the chart renders it ----------------------------------
bash "$ROOT_DIR/scripts/oci-observability.sh" template >"$WORK/rendered.yaml"
yq -r 'select(.kind == "ConfigMap" and .metadata.name == "grafana-k8s-monitoring-alloy") | .data["config.alloy"]' \
  "$WORK/rendered.yaml" >"$WORK/config.full"
awk '
  /^  loki\.process "pod_logs" \{$/ { on = 1 }
  on { print }
  on && /^  \} \/\/ loki\.process "pod_logs"$/ { exit }
' "$WORK/config.full" >"$WORK/process.alloy"
grep -q 'BEGIN sre-simulator redaction stages' "$WORK/process.alloy" ||
  fail "the rendered pod_logs pipeline does not carry the redaction stages"
grep -q 'forward_to = argument.logs_destinations.value' "$WORK/process.alloy" ||
  fail "the rendered pod_logs pipeline changed shape; update this test"

# --- inputs: one CRI-format file per namespace ------------------------------
mkdir -p "$WORK/logs"
expected_count=0
: >"$WORK/expected"
while IFS=$'\t' read -r ns input expected; do
  case "$ns" in '' | '#'*) continue ;; esac
  [ -n "$expected" ] || fail "fixture line for '$input' has no expected column"
  printf '2026-12-13T10:00:00.000000000Z stdout F %s\n' "$input" >>"$WORK/logs/$ns.log"
  if [ "$expected" != DROPPED ]; then
    printf '%s\t%s\n' "$ns" "$expected" >>"$WORK/expected"
    expected_count=$((expected_count + 1))
  fi
done <"$FIXTURE"
[ "$expected_count" -gt 0 ] || fail "no expected lines in $FIXTURE"

targets=""
for file in "$WORK"/logs/*.log; do
  ns="$(basename "$file" .log)"
  targets="$targets{\"__path__\" = \"/w/logs/$ns.log\", \"namespace\" = \"$ns\"}, "
done

{
  cat <<EOF
logging {
  level  = "info"
  format = "json"
}
loki.source.file "fixture" {
  targets       = [$targets]
  tail_from_end = false
  forward_to    = [loki.process.pod_logs.receiver]
}
EOF
  sed -e 's/^  //' \
    -e 's|forward_to = argument\.logs_destinations\.value|forward_to = [loki.echo.out.receiver]|' \
    "$WORK/process.alloy"
  echo 'loki.echo "out" { }'
} >"$WORK/config.alloy"

# --- run Alloy until every expected line has arrived ------------------------
docker run -d --name "$CONTAINER" -v "$WORK:/w:ro" "$alloy_image" \
  run /w/config.alloy --storage.path=/tmp/alloy >/dev/null

extract() {
  docker logs "$CONTAINER" 2>&1 |
    jq -Rr 'fromjson? | select(.msg == "received log entry")
      | [(.labels | capture("namespace=\"(?<ns>[^\"]+)\"").ns), .entry] | @tsv' |
    # @tsv escapes backslashes and tabs; the fixture holds the raw text.
    sed -e 's/\\\\/\\/g'
}

for _ in $(seq 1 60); do
  got="$(extract | wc -l | tr -d ' ')"
  [ "$got" -ge "$expected_count" ] && break
  sleep 1
done
# A dropped line that wrongly ships would arrive alongside the others.
sleep 3
extract >"$WORK/actual"

if [ "$(docker inspect -f '{{.State.Running}}' "$CONTAINER")" != true ]; then
  docker logs "$CONTAINER" 2>&1 | grep -v "^ *[0-9]* | |" | tail -20 >&2
  fail "Alloy exited; the rendered pipeline does not load"
fi

# Lines of one file arrive in order; the files interleave, so compare per
# namespace.
while IFS= read -r ns; do
  if ! diff <(awk -F'\t' -v ns="$ns" '$1 == ns' "$WORK/expected") \
      <(awk -F'\t' -v ns="$ns" '$1 == ns' "$WORK/actual") >"$WORK/diff"; then
    cat "$WORK/diff" >&2
    fail "namespace $ns: Loki would receive something other than the fixture expects (< expected, > actual)"
  fi
done < <(cut -f1 "$WORK/expected" | sort -u)
if [ "$(wc -l <"$WORK/actual" | tr -d ' ')" != "$expected_count" ]; then
  cat "$WORK/actual" >&2
  fail "expected $expected_count lines, Alloy emitted $(wc -l <"$WORK/actual" | tr -d ' ')"
fi

echo "oci-observability redaction tests passed ($expected_count lines shipped, $(grep -c 'DROPPED$' "$FIXTURE") dropped, in $alloy_image)"
