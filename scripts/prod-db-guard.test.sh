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

assert_function_exists() {
  local name=$1
  if ! declare -F "$name" >/dev/null; then
    fail "expected shell helper '$name' to exist"
  fi
}

write_oc_stub() {
  cat >"$TMP_DIR/oc" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail

if [[ "${1:-}" == "-n" ]]; then
  shift 2
fi

case "${1:-}" in
  get)
    if [[ "${OC_SECRET_ERROR_MODE:-}" == "forbidden" ]]; then
      echo "Error from server (Forbidden): secrets is forbidden" >&2
      exit 1
    fi
    if [[ "${OC_SECRET_ERROR_MODE:-}" == "namespace-not-found" ]]; then
      echo "Error from server (NotFound): namespaces \"sre-simulator\" not found" >&2
      exit 1
    fi
    if [[ "${2:-}" == "secret/sre-sql-creds" || "${2:-}" == "secret" && "${3:-}" == "sre-sql-creds" ]]; then
      exit 0
    fi
    secret_name="${2:-unknown}"
    if [[ "$secret_name" == secret/* ]]; then
      secret_name="${secret_name#secret/}"
    elif [[ "$secret_name" == "secret" ]]; then
      secret_name="${3:-unknown}"
    fi
    echo "Error from server (NotFound): secrets \"$secret_name\" not found" >&2
    exit 1
    ;;
  *)
    exit 0
    ;;
esac
EOF
  chmod +x "$TMP_DIR/oc"
}

run_helper_tests() {
  write_oc_stub
  # shellcheck disable=SC2034 # read by kube-deploy-common.sh
  KUBE_CLI=oc
  # shellcheck disable=SC1091
  source "$ROOT_DIR/scripts/kube-deploy-common.sh"

  assert_function_exists "require_prod_db_secret_name"
  assert_function_exists "require_db_secret_exists_in_namespace"

  if DB_SECRET_NAME="" require_prod_db_secret_name >"$TMP_DIR/missing-db-secret.txt" 2>&1; then
    fail "require_prod_db_secret_name should fail when DB_SECRET_NAME is empty"
  fi
  assert_contains "DB_SECRET_NAME is required for production deployment with STORAGE_BACKEND=mssql." "$TMP_DIR/missing-db-secret.txt"

  # The OCI flavor passes its driver so the refusal names the backend the
  # operator is actually deploying; a hardcoded mssql message would send them
  # after an Azure SQL secret that has nothing to do with the failure.
  if DB_SECRET_NAME="" require_prod_db_secret_name postgres >"$TMP_DIR/missing-db-secret-pg.txt" 2>&1; then
    fail "require_prod_db_secret_name should fail when DB_SECRET_NAME is empty"
  fi
  assert_contains "DB_SECRET_NAME is required for production deployment with STORAGE_BACKEND=postgres." "$TMP_DIR/missing-db-secret-pg.txt"

  if ! PATH="$TMP_DIR:$PATH" DB_SECRET_NAME="sre-sql-creds" require_db_secret_exists_in_namespace "sre-simulator" >"$TMP_DIR/secret-present.txt" 2>&1; then
    cat "$TMP_DIR/secret-present.txt" >&2 || true
    fail "require_db_secret_exists_in_namespace should pass when the secret exists"
  fi

  if PATH="$TMP_DIR:$PATH" DB_SECRET_NAME="missing-secret" require_db_secret_exists_in_namespace "sre-simulator" >"$TMP_DIR/secret-missing.txt" 2>&1; then
    fail "require_db_secret_exists_in_namespace should fail when the secret is absent"
  fi
  assert_contains "DB secret 'missing-secret' was not found in namespace 'sre-simulator'." "$TMP_DIR/secret-missing.txt"

  if PATH="$TMP_DIR:$PATH" OC_SECRET_ERROR_MODE="forbidden" DB_SECRET_NAME="sre-sql-creds" require_db_secret_exists_in_namespace "sre-simulator" >"$TMP_DIR/secret-error.txt" 2>&1; then
    fail "require_db_secret_exists_in_namespace should fail loudly on access errors"
  fi
  assert_contains "Failed to verify DB secret 'sre-sql-creds' in namespace 'sre-simulator'." "$TMP_DIR/secret-error.txt"
  assert_contains "Error from server (Forbidden): secrets is forbidden" "$TMP_DIR/secret-error.txt"

  if PATH="$TMP_DIR:$PATH" OC_SECRET_ERROR_MODE="namespace-not-found" DB_SECRET_NAME="sre-sql-creds" require_db_secret_exists_in_namespace "sre-simulator" >"$TMP_DIR/namespace-error.txt" 2>&1; then
    fail "require_db_secret_exists_in_namespace should fail loudly when the namespace is missing"
  fi
  assert_contains "Failed to verify DB secret 'sre-sql-creds' in namespace 'sre-simulator'." "$TMP_DIR/namespace-error.txt"
  assert_contains 'Error from server (NotFound): namespaces "sre-simulator" not found' "$TMP_DIR/namespace-error.txt"
}

main() {
  run_helper_tests
  echo "prod DB guard tests passed."
}

main "$@"
