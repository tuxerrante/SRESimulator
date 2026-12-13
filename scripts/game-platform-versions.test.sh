#!/usr/bin/env bash
# shared/platform-versions.ts is the single source of the ARO Classic, ARO HCP
# and AKS versions the game shows. This test fails if:
#   * a platform version is hard-coded in app source (backend/src,
#     frontend/src, shared, the node scripts or README.md) outside that file
#     and the unit tests;
#   * an OpenShift docs link anywhere in the app, its scripts or the knowledge
#     base points at the retired docs.openshift.com host or at a version other
#     than the docs version that file declares.
# Catalog scenarios are checked by the loader (backend/src/lib/scenario-catalog.ts)
# against their own validVersions, so they are not scanned here.
# The k3s and Traefik pins that run the game are a different source of truth:
# versions.env, checked by scripts/platform-versions.test.sh.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SOURCE_FILE="shared/platform-versions.ts"

# Kubernetes 1.28-1.49 and OpenShift 4.10-4.29 (minor alone or with a patch)
# and OpenShift 5.x.y, not glued to letters, digits, dots or dashes, so
# decimals in SVG paths stay out. 5.x needs a patch so model names such as
# glm-5.2 stay out.
VERSION_RE='(^|[^0-9A-Za-z.-])v?(1\.(2[89]|[34][0-9])(\.[0-9]+)?|4\.[12][0-9](\.[0-9]+)?|5\.[0-9]+\.[0-9]+)([^0-9.]|$)'
DOCS_LINK_RE='docs\.openshift\.com/container-platform/[0-9][^ )"]*|docs\.redhat\.com/[a-z-]+/documentation/(openshift_container_platform|red_hat_openshift)/[0-9]+\.[0-9]+'

fail() {
  echo "FAIL: $*" >&2
  exit 1
}

# git grep exits 1 for "no match"; above that the scan never ran, which must
# not read as a clean tree.
scan() {
  local rc=0
  git -C "$1" grep "${@:2}" || rc=$?
  if [ "$rc" -gt 1 ]; then
    fail "git grep exited $rc in $1; the platform version scan did not run"
  fi
}

stray_versions() {
  scan "$1" -nIE "$VERSION_RE" -- \
    backend/src frontend/src shared 'scripts/*.mjs' README.md \
    ':(exclude)*.test.ts' ':(exclude)*.test.tsx' ":(exclude)$SOURCE_FILE"
}

# Print every OpenShift docs link that is not on the docs version $2.
stale_docs_links() {
  local current="$2" links rc=0
  # Scan first, outside a pipeline, so a scan that did not run fails here
  # instead of reading as "no stale links".
  links="$(scan "$1" -noIE "$DOCS_LINK_RE" -- \
    backend/src frontend/src shared scripts knowledge_base README.md \
    ":(exclude)$SOURCE_FILE" ':(exclude)scripts/game-platform-versions.test.sh')" ||
    return 1
  [ -n "$links" ] || return 0
  # grep exits 1 when every link is current; only that exit is a pass.
  grep -vE "docs\.redhat\.com/[a-z-]+/documentation/(openshift_container_platform|red_hat_openshift)/${current//./\\.}\$" \
    <<<"$links" || rc=$?
  [ "$rc" -le 1 ] || fail "grep exited $rc while filtering docs links"
}

docs_version() {
  sed -n 's/^const OPENSHIFT_DOCS_VERSION = "\([0-9][0-9.]*\)";$/\1/p' "$1/$SOURCE_FILE"
}

# --- 1. control: the scanners flag strays and allow the source of truth -----
# The fixture versions are assembled at runtime so this file holds none.
minor="4.""21"
control="$(mktemp -d "${TMPDIR:-/tmp}/game-platform-versions.XXXXXX")"
trap 'rm -rf "$control"' EXIT
git -C "$control" init -q
mkdir -p "$control/shared" "$control/backend/src" "$control/knowledge_base"
printf 'const OPENSHIFT_DOCS_VERSION = "%s";\nconst sample = "%s.3";\n' \
  "$minor" "$minor" >"$control/$SOURCE_FILE"
printf 'const version = "%s";\nexpect("%s.9");\n' "1.3""6.2" "$minor" \
  >"$control/backend/src/mock.test.ts"
printf 'const version = "%s.9";\nconst model = "glm-5.2";\n' "$minor" \
  >"$control/backend/src/mock.ts"
printf -- '- [now](https://docs.redhat.com/en/documentation/red_hat_openshift/%s/topic)\n- [old](https://docs.openshift.com/container-platform/4.1%s/x.html)\n- [prior](https://docs.redhat.com/en/documentation/openshift_container_platform/4.1%s/html/y)\n' \
  "$minor" 8 8 >"$control/knowledge_base/kb.md"
git -C "$control" add -A

found="$(stray_versions "$control")"
if [ "$(wc -l <<<"$found" | tr -d ' ')" != 1 ] ||
  ! grep -q '^backend/src/mock.ts:1:' <<<"$found"; then
  fail "control: expected exactly backend/src/mock.ts:1 to be flagged, got: ${found:-nothing}"
fi
[ "$(docs_version "$control")" = "$minor" ] ||
  fail "control: could not read OPENSHIFT_DOCS_VERSION from the fixture"
found="$(stale_docs_links "$control" "$minor")"
if [ "$(wc -l <<<"$found" | tr -d ' ')" != 2 ] ||
  ! grep -q '^knowledge_base/kb.md:2:' <<<"$found" ||
  ! grep -q '^knowledge_base/kb.md:3:' <<<"$found"; then
  fail "control: expected kb.md:2 and kb.md:3 to be flagged, got: ${found:-nothing}"
fi
git -C "$control" rm -q --cached backend/src/mock.ts knowledge_base/kb.md
[ -z "$(stray_versions "$control")" ] ||
  fail "control: the source of truth and unit tests must be allowed"

not_a_repo="$control/not-a-repo"
mkdir -p "$not_a_repo"
if (GIT_CEILING_DIRECTORIES="$control" stray_versions "$not_a_repo") >/dev/null 2>&1; then
  fail "control: a scan outside a git repository must fail, not report no versions"
fi
if (GIT_CEILING_DIRECTORIES="$control" stale_docs_links "$not_a_repo" "$minor") >/dev/null 2>&1; then
  fail "control: a docs link scan outside a git repository must fail, not report no links"
fi

# --- 2. the real tree -------------------------------------------------------
current="$(docs_version "$ROOT_DIR")"
[[ "$current" =~ ^[0-9]+\.[0-9]+$ ]] ||
  fail "OPENSHIFT_DOCS_VERSION must be a MAJOR.MINOR string in $SOURCE_FILE"

found="$(stray_versions "$ROOT_DIR")"
if [ -n "$found" ]; then
  echo "$found" >&2
  fail "platform version hard-coded outside $SOURCE_FILE; read it from there instead"
fi

found="$(stale_docs_links "$ROOT_DIR" "$current")"
if [ -n "$found" ]; then
  echo "$found" >&2
  fail "OpenShift docs links must point at docs.redhat.com version $current (OPENSHIFT_DOCS_VERSION)"
fi

# --- 3. quarterly review reminder (never fails the build) -------------------
review_by="$(sed -n 's/^  reviewBy: "\([0-9-]*\)",$/\1/p' "$ROOT_DIR/$SOURCE_FILE")"
[[ "$review_by" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}$ ]] ||
  fail "PLATFORM_VERSION_CHECK.reviewBy must be a YYYY-MM-DD string in $SOURCE_FILE"
if [[ "$(date -u +%F)" > "$review_by" ]]; then
  echo "WARN: platform versions were due for review on $review_by;" \
    "follow docs/platform-versions.md to refresh them" >&2
fi

echo "game platform version tests passed"
