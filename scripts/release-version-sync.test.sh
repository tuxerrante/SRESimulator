#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT

fail() {
  echo "FAIL: $*" >&2
  exit 1
}

assert_contains() {
  local needle=$1 file=$2
  grep -Fq "$needle" "$file" || fail "expected '$needle' in $file"
}

assert_not_contains() {
  local needle=$1 file=$2
  if grep -Fq "$needle" "$file"; then
    fail "did not expect '$needle' in $file"
  fi
}

assert_file_contains() {
  local file=$1 needle=$2
  grep -Fq "$needle" "$file" || fail "expected '$needle' in $file"
}

write_fixture_repo() {
  local target_dir=$1

  mkdir -p \
    "$target_dir/frontend/src/lib" \
    "$target_dir/backend" \
    "$target_dir/helm/sre-simulator"

  cat >"$target_dir/frontend/package.json" <<'EOF'
{
  "name": "frontend",
  "version": "0.1.2"
}
EOF

  cat >"$target_dir/backend/package.json" <<'EOF'
{
  "name": "backend",
  "version": "0.1.2"
}
EOF

  cat >"$target_dir/frontend/bun.lock" <<'EOF'
{
  "lockfileVersion": 2,
  "configVersion": 1,
  "workspaces": {
    "": {
      "name": "frontend"
    },
  },
  "packages": {},
}
EOF

  cat >"$target_dir/backend/bun.lock" <<'EOF'
{
  "lockfileVersion": 2,
  "configVersion": 1,
  "workspaces": {
    "": {
      "name": "backend"
    },
  },
  "packages": {},
}
EOF

  cat >"$target_dir/helm/sre-simulator/Chart.yaml" <<'EOF'
apiVersion: v2
name: sre-simulator
version: 0.1.2
appVersion: "0.1.2"
EOF

  cat >"$target_dir/frontend/src/lib/release.ts" <<'EOF'
export const APP_VERSION = "v0.1.2";
EOF

  cat >"$target_dir/CHANGELOG.md" <<'EOF'
# Changelog

## [0.1.2] - 2026-04-18

- Existing release notes.

## [0.1.3] - 2026-04-26

- New release notes.
EOF
}

run_verify_mismatch_check() {
  local repo_dir="$TMP_DIR/repo-mismatch"
  write_fixture_repo "$repo_dir"

  if node "$ROOT_DIR/scripts/release-version-sync.mjs" verify \
    --root "$repo_dir" \
    --tag v0.1.3 >"$TMP_DIR/verify-mismatch.txt" 2>&1; then
    fail "verify should fail when semver surfaces do not match the tag"
  fi

  assert_contains "frontend/package.json mismatch" "$TMP_DIR/verify-mismatch.txt"
}

run_verify_missing_changelog_check() {
  local repo_dir="$TMP_DIR/repo-missing-changelog"
  write_fixture_repo "$repo_dir"
  python3 - "$repo_dir/CHANGELOG.md" <<'PY'
from pathlib import Path
import sys
path = Path(sys.argv[1])
path.write_text("# Changelog\n\n## [0.1.2] - 2026-04-18\n\n- Existing release notes.\n")
PY

  if node "$ROOT_DIR/scripts/release-version-sync.mjs" verify \
    --root "$repo_dir" \
    --tag v0.1.3 >"$TMP_DIR/verify-missing-changelog.txt" 2>&1; then
    fail "verify should fail when the changelog entry is missing"
  fi

  assert_contains "No changelog notes found for 0.1.3" \
    "$TMP_DIR/verify-missing-changelog.txt"
}

run_missing_arg_checks() {
  if node "$ROOT_DIR/scripts/release-version-sync.mjs" verify \
    --tag >"$TMP_DIR/missing-tag-value.txt" 2>&1; then
    fail "verify should fail when --tag is provided without a value"
  fi

  assert_contains "Missing value for --tag" "$TMP_DIR/missing-tag-value.txt"

  if node "$ROOT_DIR/scripts/release-version-sync.mjs" verify \
    --tag v0.1.3 \
    --root >"$TMP_DIR/missing-root-value.txt" 2>&1; then
    fail "verify should fail when --root is provided without a value"
  fi

  assert_contains "Missing value for --root" "$TMP_DIR/missing-root-value.txt"
}

run_prepare_and_verify_check() {
  local repo_dir="$TMP_DIR/repo-prepare"
  write_fixture_repo "$repo_dir"

  if ! node "$ROOT_DIR/scripts/release-version-sync.mjs" prepare \
    --root "$repo_dir" \
    --tag v0.1.3 >"$TMP_DIR/prepare.txt" 2>&1; then
    cat "$TMP_DIR/prepare.txt" >&2 || true
    fail "prepare should update all semver surfaces"
  fi

  assert_contains "Updated release version surfaces for v0.1.3." \
    "$TMP_DIR/prepare.txt"
  assert_file_contains "$repo_dir/frontend/package.json" '"version": "0.1.3"'
  assert_file_contains "$repo_dir/backend/package.json" '"version": "0.1.3"'
  assert_file_contains "$repo_dir/frontend/bun.lock" '"lockfileVersion": 2'
  assert_file_contains "$repo_dir/backend/bun.lock" '"lockfileVersion": 2'
  assert_file_contains "$repo_dir/helm/sre-simulator/Chart.yaml" 'version: 0.1.3'
  assert_file_contains "$repo_dir/helm/sre-simulator/Chart.yaml" 'appVersion: "0.1.3"'
  assert_file_contains "$repo_dir/frontend/src/lib/release.ts" \
    'export const APP_VERSION = "v0.1.3";'

  if ! node "$ROOT_DIR/scripts/release-version-sync.mjs" verify \
    --root "$repo_dir" \
    --tag v0.1.3 >"$TMP_DIR/verify-success.txt" 2>&1; then
    cat "$TMP_DIR/verify-success.txt" >&2 || true
    fail "verify should pass after prepare updates all semver surfaces"
  fi

  assert_contains "Semver surfaces aligned for v0.1.3." \
    "$TMP_DIR/verify-success.txt"
  assert_not_contains "mismatch" "$TMP_DIR/verify-success.txt"

  # appVersion is the last line of Chart.yaml, so a greedy trailing-whitespace
  # pattern silently swallows the final newline and every release commit then
  # trips the end-of-file-fixer pre-commit hook.
  if [ -n "$(tail -c 1 "$repo_dir/helm/sre-simulator/Chart.yaml")" ]; then
    fail "prepare must keep the trailing newline in Chart.yaml"
  fi
}

run_prepare_pattern_guard_check() {
  local repo_dir="$TMP_DIR/repo-pattern-guard"
  write_fixture_repo "$repo_dir"
  python3 - "$repo_dir/helm/sre-simulator/Chart.yaml" <<'PY'
from pathlib import Path
import sys
path = Path(sys.argv[1])
path.write_text('apiVersion: v2\nname: sre-simulator\nappVersion: "0.1.2"\n')
PY

  if node "$ROOT_DIR/scripts/release-version-sync.mjs" prepare \
    --root "$repo_dir" \
    --tag v0.1.3 >"$TMP_DIR/prepare-pattern-guard.txt" 2>&1; then
    fail "prepare should fail when Chart.yaml no longer has the expected version fields"
  fi

  assert_contains "Failed to update helm/sre-simulator/Chart.yaml: expected version line not found" \
    "$TMP_DIR/prepare-pattern-guard.txt"
}

run_npm_lockfile_rejected_check() {
  local repo_dir="$TMP_DIR/repo-npm-lockfile"
  write_fixture_repo "$repo_dir"
  cat >"$repo_dir/frontend/bun.lock" <<'EOF'
{
  "name": "frontend",
  "version": "0.1.2",
  "lockfileVersion": 2,
  "packages": {}
}
EOF

  if node "$ROOT_DIR/scripts/release-version-sync.mjs" verify \
    --root "$repo_dir" \
    --tag v0.1.2 >"$TMP_DIR/verify-npm-lockfile.txt" 2>&1; then
    fail "verify should reject an npm lockfile renamed to bun.lock"
  fi

  assert_contains "frontend/bun.lock is not a Bun text lockfile" \
    "$TMP_DIR/verify-npm-lockfile.txt"
}

run_release_tag_check() {
  local origin="$TMP_DIR/tag-origin.git" repo_dir="$TMP_DIR/tag-repo"
  local out="$TMP_DIR/release-tag.txt" bad
  export GIT_AUTHOR_NAME=test GIT_AUTHOR_EMAIL=test@example.com
  export GIT_COMMITTER_NAME=test GIT_COMMITTER_EMAIL=test@example.com
  git init -q --bare "$origin"
  git init -q -b main "$repo_dir"
  write_fixture_repo "$repo_dir"
  cd "$repo_dir"
  git remote add origin "$origin"
  git add -A
  git commit -qm "main"
  git push -q origin main

  for bad in "" 1.2.3 xv1.2.3 v1.2 v1.2.3-beta.1 'v1.2.3;id' 'v1.2.3 --force'; do
    if TAG="$bad" bash "$ROOT_DIR/scripts/release-tag.sh" >"$out" 2>&1; then
      fail "release-tag should refuse the tag '$bad'"
    fi
    assert_contains "TAG must look like" "$out"
  done

  # A local tag that never reached origin does not block the next attempt.
  git tag v0.2.0-rc.1
  mkdir scripts
  cp "$ROOT_DIR"/scripts/release-{tag.sh,version-sync.mjs} scripts/
  make -s -f "$ROOT_DIR/make/release.mk" release-tag TAG=v0.2.0-rc.1 >"$out" 2>&1 ||
    fail "release-tag should publish a candidate: $(cat "$out")"
  [ "$(git --git-dir="$origin" cat-file -t v0.2.0-rc.1)" = tag ] ||
    fail "release-tag should create an annotated tag"
  [ "$(git --git-dir="$origin" rev-parse 'v0.2.0-rc.1^{commit}')" = "$(git rev-parse main)" ] ||
    fail "release-tag should tag the commit of main"

  if TAG=v0.2.0-rc.1 bash "$ROOT_DIR/scripts/release-tag.sh" >"$out" 2>&1; then
    fail "release-tag should refuse a published tag"
  fi
  assert_contains "already published" "$out"

  if TAG=v9.9.9 bash "$ROOT_DIR/scripts/release-tag.sh" >"$out" 2>&1; then
    fail "release-tag should refuse a final tag with other versions"
  fi

  echo "not committed" >>frontend/package.json
  if TAG=v0.2.0-rc.2 bash "$ROOT_DIR/scripts/release-tag.sh" >"$out" 2>&1; then
    fail "release-tag should refuse uncommitted changes"
  fi
  assert_contains "Commit or stash" "$out"

  git commit -q --allow-empty -m "not merged"
  if TAG=v0.2.0-rc.2 bash "$ROOT_DIR/scripts/release-tag.sh" >"$out" 2>&1; then
    fail "release-tag should refuse a commit outside main"
  fi
  assert_contains "not on main" "$out"
  [ "$(git --git-dir="$origin" tag)" = v0.2.0-rc.1 ] ||
    fail "a refused tag must not reach origin"
  cd "$ROOT_DIR"
}

run_static_wiring_checks() {
  assert_file_contains "$ROOT_DIR/make/release.mk" 'bash scripts/release-tag.sh'
  assert_file_contains "$ROOT_DIR/.github/workflows/tag-release.yml" 'make release-tag'
  assert_file_contains "$ROOT_DIR/.github/workflows/tag-release.yml" 'name: Tag a release'
  assert_file_contains "$ROOT_DIR/.github/workflows/tag-release.yml" 'check_name=ci-gate'
  assert_file_contains "$ROOT_DIR/.github/workflows/build-push.yml" 'workflows: ["CI", "Tag a release"]'
  assert_file_contains "$ROOT_DIR/make/release.mk" 'release-prepare: ## Update semver surfaces for a release tag'
  assert_file_contains "$ROOT_DIR/make/release.mk" 'release-verify: ## Verify semver surfaces for a release tag'
  assert_file_contains "$ROOT_DIR/make/release.mk" 'node scripts/release-version-sync.mjs prepare --tag "$$TAG"'
  assert_file_contains "$ROOT_DIR/make/release.mk" 'node scripts/release-version-sync.mjs verify --tag "$$TAG"'
  assert_file_contains "$ROOT_DIR/make/quality.mk" 'bash scripts/release-version-sync.test.sh'
  assert_file_contains "$ROOT_DIR/.github/workflows/ci.yml" 'RELEASE_TAG: ${{ github.ref_name }}'
  assert_file_contains "$ROOT_DIR/.github/workflows/ci.yml" 'node scripts/release-version-sync.mjs verify --tag "${RELEASE_TAG}"'
  assert_file_contains "$ROOT_DIR/.github/workflows/release.yml" 'node-version: 24'
  assert_file_contains "$ROOT_DIR/.github/workflows/release.yml" 'node scripts/release-version-sync.mjs verify --tag "${RELEASE_TAG}"'
  assert_not_contains 'const fs = require("fs");' "$ROOT_DIR/.github/workflows/release.yml"
}

main() {
  run_verify_mismatch_check
  run_verify_missing_changelog_check
  run_missing_arg_checks
  run_prepare_and_verify_check
  run_prepare_pattern_guard_check
  run_npm_lockfile_rejected_check
  run_release_tag_check
  run_static_wiring_checks
  echo "release version sync tests passed."
}

main "$@"
