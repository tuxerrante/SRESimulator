#!/usr/bin/env bash
# Tags the checked-out commit of main and pushes the tag. Used by
# `make release-tag TAG=...` and by the "Tag a release" workflow.
set -euo pipefail

TAG="${TAG:-}"
VERIFY="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/release-version-sync.mjs"

fail() {
  echo "$*" >&2
  exit 1
}

[[ "$TAG" =~ ^v[0-9]+\.[0-9]+\.[0-9]+(-rc\.[0-9]+)?$ ]] ||
  fail "TAG must look like v1.2.3 or v1.2.3-rc.1. Example: make release-tag TAG=v1.2.3-rc.1"

# FETCH_HEAD, not origin/main: a single-branch clone does not update that one.
git fetch --quiet origin main
git merge-base --is-ancestor HEAD FETCH_HEAD ||
  fail "HEAD is not on main: merge first, then tag from main."

published="$(git ls-remote origin "refs/tags/$TAG")"
[ -z "$published" ] ||
  fail "$TAG is already published. A published tag never moves: use the next number."

git diff --quiet HEAD || fail "Commit or stash your changes: the tag holds only what is committed."

# A candidate is cut before the release pull request bumps the versions.
if [[ "$TAG" != *-rc.* ]]; then
  node "$VERIFY" verify --tag "$TAG"
fi

# --force replaces only a local tag, left behind by a push that failed.
git tag --force -a "$TAG" -m "$TAG"
git push origin "refs/tags/$TAG"
echo "Published $TAG at $(git rev-parse --short HEAD)."
