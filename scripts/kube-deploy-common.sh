#!/usr/bin/env bash
# Helpers that the OCI deployment uses. Azure shares them; its own helpers are
# in azure-common.sh.
# Platform-specific scripts set KUBE_CLI before sourcing this file.

KUBE_CLI="${KUBE_CLI:-kubectl}"

require_cli() {
  local cli=$1
  if ! command -v "$cli" >/dev/null 2>&1; then
    echo "error: required CLI '$cli' is not installed or not in PATH" >&2
    return 1
  fi
}

ensure_namespace() {
  local ns=$1
  "$KUBE_CLI" get namespace "$ns" >/dev/null 2>&1 || \
    "$KUBE_CLI" create namespace "$ns" >/dev/null
}

secret_exists_in_namespace() {
  local ns=$1 secret_name=$2
  "$KUBE_CLI" -n "$ns" get "secret/$secret_name" >/dev/null 2>&1
}

secret_has_key() {
  local ns=$1 secret_name=$2 key=$3 value
  value="$("$KUBE_CLI" -n "$ns" get "secret/$secret_name" \
    -o "go-template={{if index .data \"$key\"}}present{{end}}" 2>/dev/null || true)"
  [ "$value" = "present" ]
}

# Usage: require_prod_db_secret_name [driver]
# Production releases must opt into a real database explicitly; refuse silent
# fallback to JSON/PVC mode when DB_SECRET_NAME is missing. The driver only
# names the backend in the message, so an operator on the OCI box is not sent
# looking for an Azure SQL secret they were never going to create. It defaults
# to mssql, which keeps the Azure flavors' message byte-identical.
require_prod_db_secret_name() {
  local driver="${1:-${STORAGE_DRIVER:-mssql}}"
  if [ -n "${DB_SECRET_NAME:-}" ]; then
    return 0
  fi
  echo "DB_SECRET_NAME is required for production deployment with STORAGE_BACKEND=${driver}." >&2
  return 1
}

# Usage: require_db_secret_exists_in_namespace <namespace>
require_db_secret_exists_in_namespace() {
  local ns=$1
  require_cli "$KUBE_CLI"
  local err_file
  err_file="$(mktemp "${TMPDIR:-/tmp}/sre-db-secret-check-XXXXXX")"
  if "$KUBE_CLI" -n "$ns" get "secret/${DB_SECRET_NAME}" >/dev/null 2>"$err_file"; then
    rm -f "$err_file"
    return 0
  fi
  if grep -Fq "secrets \"${DB_SECRET_NAME}\" not found" "$err_file" || \
     grep -Fq "secret \"${DB_SECRET_NAME}\" not found" "$err_file"; then
    echo "DB secret '${DB_SECRET_NAME}' was not found in namespace '${ns}'." >&2
    echo "Create or copy it before running a production deployment." >&2
  else
    echo "Failed to verify DB secret '${DB_SECRET_NAME}' in namespace '${ns}'." >&2
    sed -n '1,120p' "$err_file" >&2
  fi
  rm -f "$err_file"
  return 1
}

# Usage: wait_for_rollout <namespace>
wait_for_rollout() {
  local ns=$1
  "$KUBE_CLI" -n "$ns" rollout status "deployment/${E2E_RELEASE}-frontend" --timeout=6m >/dev/null
  "$KUBE_CLI" -n "$ns" rollout status "deployment/${E2E_RELEASE}-backend" --timeout=6m >/dev/null
}

# Usage: probe_readiness <scheme> <host> <probe-token>
# Returns non-zero on failure.
probe_readiness() {
  local scheme=$1 host=$2 probe_token=$3
  local code="" i=0
  while [ "$i" -lt 10 ]; do
    code=$(curl -ksS -H "x-ai-probe-token: $probe_token" \
      -o /dev/null -w '%{http_code}' \
      "${scheme}://${host}/api/ai/probe?live=true" || true)
    if [ "$code" = "200" ]; then break; fi
    i=$((i + 1))
    sleep 2
  done
  if [ "$code" != "200" ]; then
    echo "Probe failed with status $code"
    curl -ksS -H "x-ai-probe-token: $probe_token" \
      "${scheme}://${host}/api/ai/probe?live=true" || true
    echo
    return 1
  fi
}
