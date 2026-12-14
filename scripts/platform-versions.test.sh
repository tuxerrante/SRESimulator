#!/usr/bin/env bash
# versions.env is the single source of the platform pins. This test fails if:
#   * a k3s version string appears in any tracked file other than versions.env
#     and CHANGELOG.md (the drift this file exists to stop: the OCI box and
#     the free-e2e k3d image had already been pinned to different releases);
#   * versions.env stops being strict KEY=value with Renovate annotations;
#   * a consumer stops reading it.
#
# shellcheck disable=SC2016
# Single-quoted strings in section 4 are literals searched for in ci.yml.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
VERSIONS_FILE="$ROOT_DIR/versions.env"
WORKFLOW="$ROOT_DIR/.github/workflows/ci.yml"

# vMAJOR.MINOR.PATCH followed by +k3sN (release) or -k3sN (rancher/k3s tag).
K3S_PIN_RE='v1\.[0-9]+\.[0-9]+[+-]k3s[0-9]+'

fail() {
  echo "FAIL: $*" >&2
  exit 1
}

assert_contains() {
  local expected=$1 file=$2
  grep -Fq -- "$expected" "$file" ||
    fail "expected '$expected' in $file"
}

# Print every tracked line outside the allowlist that carries a k3s pin.
# git grep exits 1 for "no match"; anything above that (128: not a
# repository, safe.directory refusal) means the scan never ran, and must not
# read as a clean tree.
stray_pins() {
  local rc=0
  git -C "$1" grep -nIE "$K3S_PIN_RE" -- . \
    ':(exclude)versions.env' ':(exclude)CHANGELOG.md' || rc=$?
  if [ "$rc" -gt 1 ]; then
    fail "git grep exited $rc in $1; the k3s pin scan did not run"
  fi
}

# Print the lines of one top-level job in ci.yml, from its key to the next.
job_block() {
  awk -v job="  $1:" '
    $0 == job { found = 1; print; next }
    found && /^  [a-z0-9-]+:$/ { exit }
    found { print }
  ' "$WORKFLOW"
}

assert_job_contains() {
  local job=$1 expected=$2
  grep -Fq -- "$expected" <<<"$(job_block "$job")" ||
    fail "expected '$expected' in the $job job"
}

# --- 1. control: the scanner flags a stray pin and allows versions.env ------
# Built in a throwaway repository so the control cannot pass by accident on
# the real tree. The fixture pin is assembled at runtime, so this file never
# holds a literal one itself.
fixture_pin="v1.2.3""+k3s4"
control="$(mktemp -d "${TMPDIR:-/tmp}/platform-versions.XXXXXX")"
trap 'rm -rf "$control"' EXIT
git -C "$control" init -q
printf 'K3S_VERSION=%s\n' "$fixture_pin" >"$control/versions.env"
printf '# k3s %s release notes\n' "$fixture_pin" >"$control/CHANGELOG.md"
printf 'image: rancher/k3s:%s\n' "${fixture_pin//+/-}" >"$control/ci.yml"
git -C "$control" add -A
found="$(stray_pins "$control")"
if [ "$(wc -l <<<"$found" | tr -d ' ')" != 1 ] ||
  ! grep -q '^ci.yml:1:' <<<"$found"; then
  fail "control: expected exactly ci.yml:1 to be flagged, got: ${found:-nothing}"
fi
git -C "$control" rm -q --cached ci.yml
[ -z "$(stray_pins "$control")" ] ||
  fail "control: versions.env and CHANGELOG.md must be allowed"

# A directory git cannot scan must fail the scan, not pass it as clean.
# GIT_CEILING_DIRECTORIES stops git from finding a repository above it.
not_a_repo="$control/not-a-repo"
mkdir -p "$not_a_repo"
if (GIT_CEILING_DIRECTORIES="$control" stray_pins "$not_a_repo") >/dev/null 2>&1; then
  fail "control: a scan outside a git repository must fail, not report no pins"
fi

# --- 2. the real tree carries no stray pin ----------------------------------
found="$(stray_pins "$ROOT_DIR")"
if [ -n "$found" ]; then
  echo "$found" >&2
  fail "k3s version pinned outside versions.env; read it from there instead"
fi

# --- 3. versions.env is strict KEY=value, annotated for Renovate ------------
[ -f "$VERSIONS_FILE" ] || fail "missing $VERSIONS_FILE"
versions="$(bash "$ROOT_DIR/scripts/platform-versions.sh")" ||
  fail "scripts/platform-versions.sh rejected $VERSIONS_FILE"
value() { sed -n "s/^$1=//p" <<<"$versions"; }

[[ "$(value K3S_VERSION)" =~ ^v1\.[0-9]+\.[0-9]+\+k3s[0-9]+$ ]] ||
  fail "K3S_VERSION must be vMAJOR.MINOR.PATCH+k3sN"
[[ "$(value K3S_INSTALL_SCRIPT_SHA256)" =~ ^[0-9a-f]{64}$ ]] ||
  fail "K3S_INSTALL_SCRIPT_SHA256 must be 64 lowercase hex characters"
[[ "$(value TRAEFIK_IMAGE_TAG)" =~ ^v[0-9]+\.[0-9]+\.[0-9]+@sha256:[0-9a-f]{64}$ ]] ||
  fail "TRAEFIK_IMAGE_TAG must be vX.Y.Z@sha256:<64 hex>"
[[ "$(value K8S_MONITORING_CHART)" =~ ^[0-9]+\.[0-9]+\.[0-9]+@sha256:[0-9a-f]{64}$ ]] ||
  fail "K8S_MONITORING_CHART must be X.Y.Z@sha256:<64 hex>"
[[ "$(value ALLOY_IMAGE_TAG)" =~ ^v[0-9]+\.[0-9]+\.[0-9]+@sha256:[0-9a-f]{64}$ ]] ||
  fail "ALLOY_IMAGE_TAG must be vX.Y.Z@sha256:<64 hex>"
[[ "$(value USAGE_EXPORTER_NODE_IMAGE)" =~ ^[0-9]+\.[0-9]+\.[0-9]+-alpine@sha256:[0-9a-f]{64}$ ]] ||
  fail "USAGE_EXPORTER_NODE_IMAGE must be X.Y.Z-alpine@sha256:<64 hex>"
[ "$(value K3S_IMAGE)" = "docker.io/rancher/k3s:$(value K3S_VERSION | tr + -)" ] ||
  fail "K3S_IMAGE must be derived from K3S_VERSION with + replaced by -"

# Every Renovate-bumpable key sits directly under its annotation, so a single
# regex custom manager matches the pair.
for key in NEON_BACKUP_PG_IMAGE_TAG NEON_BACKUP_RCLONE_IMAGE_TAG; do
  [[ "$(value "$key")" =~ ^[0-9]+\.[0-9]+(\.[0-9]+)?(-alpine)?@sha256:[0-9a-f]{64}$ ]] ||
    fail "$key must be <tag>@sha256:<64 hex>"
done
[[ "$(value AGE_VERSION)" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] ||
  fail "AGE_VERSION must be vX.Y.Z"
[[ "$(value AGE_LINUX_ARM64_SHA256)" =~ ^[0-9a-f]{64}$ ]] ||
  fail "AGE_LINUX_ARM64_SHA256 must be 64 lowercase hex characters"

for key in K3S_VERSION TRAEFIK_IMAGE_TAG K8S_MONITORING_CHART ALLOY_IMAGE_TAG \
    NEON_BACKUP_PG_IMAGE_TAG NEON_BACKUP_RCLONE_IMAGE_TAG AGE_VERSION USAGE_EXPORTER_NODE_IMAGE; do
  above="$(awk -v key="$key" 'index($0, key "=") == 1 { print prev; exit } { prev = $0 }' "$VERSIONS_FILE")"
  [[ "$above" == '# renovate: datasource='* ]] ||
    fail "$key must be directly preceded by a '# renovate: datasource=...' line"
done

# --- 4. the consumers read it -----------------------------------------------
assert_contains 'versions.env' "$ROOT_DIR/infra/oci/compute.tf"
assert_contains 'TRAEFIK_IMAGE_TAG_PLACEHOLDER' "$ROOT_DIR/infra/oci/compute.tf"
assert_contains 'TRAEFIK_IMAGE_TAG_PLACEHOLDER' \
  "$ROOT_DIR/infra/oci/traefik-config.yaml"
# Scoped per job: one job's copy of a step must not satisfy another's.
load_step='bash scripts/platform-versions.sh >> "$GITHUB_ENV"'
assert_job_contains oci-shape-e2e "$load_step"
# free-e2e runs scripts/e2e-local.sh through make, and the script reads the
# pins itself so a local run gets the same k3s image.
GATE_SCRIPT="$ROOT_DIR/scripts/e2e-local.sh"
assert_job_contains free-e2e 'run: make test-e2e-local'
assert_contains 'bash scripts/platform-versions.sh' "$GATE_SCRIPT"
assert_contains '[[ -z "${K3S_IMAGE:-}" ]]' "$GATE_SCRIPT"
assert_contains '--image "${K3S_IMAGE}"' "$GATE_SCRIPT"
assert_job_contains oci-shape-e2e '[[ -z "${TRAEFIK_IMAGE_TAG:-}" ]]'
assert_job_contains oci-shape-e2e \
  'TRAEFIK_IMAGE_TAG_PLACEHOLDER/${TRAEFIK_IMAGE_TAG}'
assert_job_contains terraform-validate \
  'bash scripts/check-k3s-installer-digest.sh'
# The observability pins reach Helm only through scripts/oci-observability.sh.
assert_contains 'pin K8S_MONITORING_CHART' "$ROOT_DIR/scripts/oci-observability.sh"
assert_contains 'pin ALLOY_IMAGE_TAG' "$ROOT_DIR/scripts/oci-observability.sh"
assert_job_contains terraform-validate \
  'bash scripts/check-age-release-digest.sh'
for key in NEON_BACKUP_PG_IMAGE_TAG NEON_BACKUP_RCLONE_IMAGE_TAG AGE_VERSION AGE_LINUX_ARM64_SHA256; do
  assert_contains "$key" "$ROOT_DIR/scripts/oci-backup.sh"
done
assert_contains 'USAGE_EXPORTER_NODE_IMAGE' "$ROOT_DIR/scripts/oci-usage-exporter.sh"
# The pins have to be read before the cluster that uses K3S_IMAGE.
load_line="$(grep -nF -- 'bash scripts/platform-versions.sh' "$GATE_SCRIPT" | head -1 | cut -d: -f1)"
image_line="$(grep -nF -- '--image "${K3S_IMAGE}"' "$GATE_SCRIPT" | head -1 | cut -d: -f1)"
[ "$load_line" -lt "$image_line" ] ||
  fail "scripts/e2e-local.sh must load versions.env before creating the k3d cluster"
if grep -Eq '^[[:space:]]+K3S_IMAGE:' "$WORKFLOW"; then
  fail "K3S_IMAGE must come from scripts/platform-versions.sh, not a job env"
fi

echo "platform-versions tests passed"
