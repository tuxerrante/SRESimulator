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

run_missing_secret_guard() {
  if POSTGRES_DATABASE_URL="" make -C "$ROOT_DIR" E2E_ENV_FILE=/dev/null test-smoke-postgres >"$TMP_DIR/smoke-missing.txt" 2>&1; then
    fail "test-smoke-postgres should fail without POSTGRES_DATABASE_URL"
  fi
  assert_contains "Set POSTGRES_DATABASE_URL before running this target." "$TMP_DIR/smoke-missing.txt"
  assert_contains "backend/.env.local" "$TMP_DIR/smoke-missing.txt"
}

# The URL holds a password: make must leave it to the shell, which neither
# mangles a `$` in it nor prints it.
# shellcheck disable=SC2016 # the recipe text and the password, literally
run_dry_run_escaping_checks() {
  POSTGRES_DATABASE_URL='postgres://app:Abc$Def@localhost:5432/sresimulator' \
    make -C "$ROOT_DIR" -n test-smoke-postgres >"$TMP_DIR/smoke-dollar.txt" 2>&1
  assert_contains 'DATABASE_URL="${POSTGRES_DATABASE_URL}"' "$TMP_DIR/smoke-dollar.txt"
  assert_contains 'connectionString: process.env.DATABASE_URL' "$TMP_DIR/smoke-dollar.txt"
  assert_contains 'RESPONSE_FILE="$(mktemp "${TMPDIR:-/tmp}/sre-db-smoke-response.XXXXXX")"' "$TMP_DIR/smoke-dollar.txt"
  assert_not_contains 'Abc$Def' "$TMP_DIR/smoke-dollar.txt"
  assert_not_contains "Abcef" "$TMP_DIR/smoke-dollar.txt"

  POSTGRES_DATABASE_URL="postgres://app:Abc'Def@localhost:5432/sresimulator" \
    make -C "$ROOT_DIR" -n test-smoke-postgres >"$TMP_DIR/smoke-quote.txt" 2>&1
  assert_not_contains "Abc'Def" "$TMP_DIR/smoke-quote.txt"
}

main() {
  run_missing_secret_guard
  run_dry_run_escaping_checks
  echo "Postgres smoke secret tests passed."
}

main "$@"
