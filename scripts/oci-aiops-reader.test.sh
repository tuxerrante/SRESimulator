#!/usr/bin/env bash
# Regression tests for the read-only AIOps OCI identity:
#
#   1. infra/oci/aiops_reader.tf, read statically: the reader is off by
#      default and its policy grants only inspect/read on reviewed types.
#      tests/aiops_reader.tftest.hcl asserts the rendered statements as well,
#      but terraform test needs the provider binary; this half runs anywhere.
#   2. scripts/oci-aiops-reader-check.sh (make oci-aiops-reader-check) against
#      a fake oci CLI that records its arguments. Nothing here reaches OCI, and
#      the config file is a throwaway with no key.
#
# shellcheck disable=SC2016
# The single-quoted `${local...}` strings are literals to find in the
# Terraform file, not expansions.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SCRIPT="$ROOT_DIR/scripts/oci-aiops-reader-check.sh"
READER_TF="$ROOT_DIR/infra/oci/aiops_reader.tf"
TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/oci-aiops-check-test.XXXXXX")"
trap 'rm -rf "$TMP_DIR"' EXIT

fail() {
  echo "FAIL: $*" >&2
  exit 1
}

assert_contains() {
  local needle=$1 file=$2
  grep -Fq -- "$needle" "$file" || fail "expected '$needle' in $file: $(cat "$file")"
}

assert_not_contains() {
  local needle=$1 file=$2
  if grep -Fq -- "$needle" "$file"; then
    fail "did not expect '$needle' in $file: $(cat "$file")"
  fi
}

# --- 1. the policy, statically ----------------------------------------------
[ -f "$ROOT_DIR/infra/oci/tests/aiops_reader.tftest.hcl" ] ||
  fail "infra/oci/tests/aiops_reader.tftest.hcl is missing"

# Opt-in: the variable block must default to false.
awk '/^variable "aiops_reader_enabled"/,/^}/' "$READER_TF" >"$TMP_DIR/enabled.tf"
assert_contains 'default     = false' "$TMP_DIR/enabled.tf"

# The grants list, one quoted grant per line.
awk '/^  aiops_reader_grants = \[/ { f = 1; next } f && /^  \]/ { f = 0 } f' \
  "$READER_TF" >"$TMP_DIR/grants"
[ -s "$TMP_DIR/grants" ] || fail "aiops_reader_grants not found in $READER_TF"
grant_re='^ +"(inspect|read) [a-z-]+ in (tenancy|\$\{local\.aiops_reader_scope\})",$'
while IFS= read -r grant; do
  [[ "$grant" =~ $grant_re ]] ||
    fail "reader grant is not one inspect/read on one type: $grant"
  if grep -Eiq 'secret|vault|key|bucket|object|-family|console-histor|instance-agent|ipsec|cpe|drg|cross-connect|virtual-circuit|peering' \
      <<<"$grant"; then
    fail "reader grant names a forbidden resource type: $grant"
  fi
  if [[ "$grant" == *" in tenancy"* ]] &&
      [[ "$grant" != *'"inspect all-resources in tenancy"'* ]]; then
    fail "only inspect all-resources may be tenancy-wide: $grant"
  fi
done <"$TMP_DIR/grants"
assert_contains '"read instances in ${local.aiops_reader_scope}",' "$TMP_DIR/grants"

# The policy is built from that list and nothing else.
assert_contains 'for grant in local.aiops_reader_grants : "Allow ${local.aiops_reader_subject} to ${grant}"' "$READER_TF"
assert_contains 'statements     = local.aiops_reader_statements' "$READER_TF"
[ "$(grep -c '^  statements *=' "$READER_TF")" -eq 1 ] ||
  fail "$READER_TF may hold exactly one policy statements argument"

# Only the public half of the key is ever an input.
assert_not_contains 'key_file' "$READER_TF"
assert_not_contains 'private_key' "$READER_TF"
assert_contains 'key           = trimspace(var.aiops_reader_api_public_key)' "$READER_TF"

# API keys are the only credential the reader user may hold.
awk '/capabilities_user \{/,/\}/' "$READER_TF" >"$TMP_DIR/caps.tf"
assert_contains 'can_use_api_keys                 = true' "$TMP_DIR/caps.tf"
for cap in auth_tokens console_password customer_secret_keys db_credentials \
    oauth2client_credentials smtp_credentials; do
  grep -Eq "can_use_${cap} += false$" "$TMP_DIR/caps.tf" ||
    fail "the reader user must have can_use_${cap} = false"
done

# The check runs through make, and the shell suite runs this file.
assert_contains 'oci-aiops-reader-check:' "$ROOT_DIR/make/oci.mk"
assert_contains 'scripts/oci-aiops-reader-check.sh' "$ROOT_DIR/make/oci.mk"
assert_contains 'bash scripts/oci-aiops-reader.test.sh' "$ROOT_DIR/make/quality.mk"

# --- 2. the acceptance check, against a fake oci ----------------------------
BIN="$TMP_DIR/bin"
mkdir -p "$BIN"

READER=ocid1.user.oc1..aaaaaaaareader
ADMIN=ocid1.user.oc1..aaaaaaaaadmin
CONFIG="$TMP_DIR/config"
cat >"$CONFIG" <<EOF
[DEFAULT]
user=$ADMIN
tenancy=ocid1.tenancy.oc1..aaaaaaaatenancy

[sre-reader]
user = $READER
tenancy=ocid1.tenancy.oc1..aaaaaaaatenancy
EOF

# oci: logs every argv and any OCI_CLI_* variable it inherited. The global
# flags the script always passes are stripped before matching the command.
# A command named in FAKE_GRANTED succeeds and prints a body that must never
# reach the script's output; one in FAKE_BROKEN fails without an
# authorization error. Commands the reader policy refuses fail with OCI's
# NotAuthorizedOrNotFound unless FAKE_REFUSE_ERROR replaces the message.
cat >"$BIN/oci" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' "$*" >>"${FAKE_LOG:?}"
env | grep '^OCI_CLI_' >>"${FAKE_ENV_LOG:?}" || true
while [ $# -gt 0 ]; do
  case "$1" in
    --config-file|--profile|--auth|--cli-rc-file) shift 2 ;;
    --no-retry) shift ;;
    *) break ;;
  esac
done
cmd="$1 $2 $3"
case " ${FAKE_BROKEN:-} " in
  *" $1-$2-$3 "*) echo "RequestException: connection timed out" >&2; exit 1 ;;
esac
case " ${FAKE_GRANTED:-} " in
  *" $1-$2-$3 "*) echo "SECRET-BODY-MUST-NOT-LEAK"; exit 0 ;;
esac
refuse() {
  local denied='ServiceError: {"code": "NotAuthorizedOrNotFound", "status": 404}'
  printf '%s\n' "${FAKE_REFUSE_ERROR:-$denied}" >&2
  exit 1
}
case "$cmd" in
  "os ns get") echo fakens ;;
  "vault secret list") printf '%s\n' "${FAKE_SECRET:-}" ;;
  "compute console-history list") printf '%s\n' "${FAKE_HISTORY:-}" ;;
  "network ip-sec-connection list") printf '%s\n' "${FAKE_IPSEC:-}" ;;
  "network ip-sec-tunnel list") printf '%s\n' "${FAKE_TUNNEL:-}" ;;
  "iam domain list") echo Default ;;
  "os object get"|"secrets secret-bundle get"|"compute console-history get-content"|"network ip-sec-psk get") refuse ;;
  *) echo '{"data": []}' ;;
esac
EOF
chmod +x "$BIN/oci"

LOG="$TMP_DIR/oci.log"
ENV_LOG="$TMP_DIR/oci-env.log"
OUT="$TMP_DIR/out"

# Usage: run_check <expected-exit> [VAR=value ...]
run_check() {
  local expected=$1 rc=0
  shift
  : >"$LOG"
  : >"$ENV_LOG"
  env -i PATH="$BIN:$PATH" HOME="$TMP_DIR" TMPDIR="$TMP_DIR" \
    FAKE_LOG="$LOG" FAKE_ENV_LOG="$ENV_LOG" \
    OCI_AIOPS_CONFIG_FILE="$CONFIG" \
    OCI_AIOPS_USER_OCID="$READER" \
    OCI_AIOPS_COMPARTMENT_OCID=ocid1.compartment.oc1..aaaaaaaabox \
    OCI_STATE_BUCKET=tfstate \
    OWNER_ALIAS=jdoe \
    FAKE_SECRET=ocid1.vaultsecret.oc1..aaaaaaaasecret \
    FAKE_HISTORY=ocid1.consolehistory.oc1..aaaaaaaahistory \
    FAKE_IPSEC=ocid1.ipsecconnection.oc1..aaaaaaaaipsec \
    FAKE_TUNNEL=ocid1.ipsectunnel.oc1..aaaaaaaatunnel \
    "$@" bash "$SCRIPT" >"$OUT" 2>&1 || rc=$?
  [ "$rc" -eq "$expected" ] || fail "expected exit $expected, got $rc: $(cat "$OUT")"
}

# --- the happy path ----------------------------------------------------------
run_check 0
assert_contains "All checks passed." "$OUT"
assert_contains "os object get (state)" "$OUT"
assert_contains "secrets secret-bundle get" "$OUT"
assert_contains "compute console-history get-content" "$OUT"
assert_contains "network ip-sec-psk get                                         ok (refused)" "$OUT"
assert_contains "--profile sre-reader --auth api_key --cli-rc-file /dev/null --no-retry" "$LOG"
assert_not_contains "--profile DEFAULT" "$LOG"
assert_contains "--name jdoe-free-sre-simulator.tfstate" "$LOG"
assert_contains "--namespace fakens" "$LOG"
assert_contains "os object head" "$LOG"

# --- it only ever runs as the reader ----------------------------------------
run_check 2 OCI_AIOPS_PROFILE=DEFAULT
assert_contains "refusing the DEFAULT profile" "$OUT"
[ ! -s "$LOG" ] || fail "oci must not run under the DEFAULT profile"

run_check 2 OCI_AIOPS_PROFILE=default
[ ! -s "$LOG" ] || fail "oci must not run under a lowercase default profile"

run_check 2 OCI_AIOPS_USER_OCID="$ADMIN"
assert_contains "signs as a different user" "$OUT"
[ ! -s "$LOG" ] || fail "oci must not run when the profile is not the reader"

run_check 2 OCI_AIOPS_PROFILE=missing
assert_contains "not found" "$OUT"

run_check 0 OCI_CLI_PROFILE=DEFAULT OCI_CLI_KEY_FILE=/admin.pem OCI_CLI_AUTH=security_token
[ ! -s "$ENV_LOG" ] || fail "OCI_CLI_* overrides must be cleared: $(cat "$ENV_LOG")"

run_check 2 OCI_STATE_BUCKET=
assert_contains "OCI_STATE_BUCKET is required" "$OUT"

run_check 2 OWNER_ALIAS=
assert_contains "OCI_STATE_KEY or OWNER_ALIAS" "$OUT"

run_check 0 OCI_STATE_BUCKET=none OWNER_ALIAS=
assert_contains "skipped (OCI_STATE_BUCKET=none)" "$OUT"
assert_not_contains "os object get" "$LOG"

# --- a denial that succeeds fails the check, and its body never prints ------
for granted in os-object-get secrets-secret-bundle-get compute-console-history-get-content \
    network-ip-sec-psk-get; do
  run_check 1 FAKE_GRANTED="$granted"
  assert_contains "SUCCEEDED, the policy grants it" "$OUT"
  assert_not_contains "SECRET-BODY-MUST-NOT-LEAK" "$OUT"
done

# --- a refusal must be an authorization error, not any failure --------------
run_check 1 FAKE_REFUSE_ERROR="RequestException: connection timed out"
assert_contains "not with an authorization error" "$OUT"

run_check 1 FAKE_REFUSE_ERROR='ServiceError: {"code": "NotAuthenticated", "status": 401}'
assert_contains "not authenticated" "$OUT"

# --- an allowed read that fails, fails the check -----------------------------
run_check 1 FAKE_BROKEN=network-vcn-list
assert_contains "FAIL: expected to be allowed" "$OUT"

# --- nothing to refuse is reported, not silently passed ---------------------
# --- a listing that times out fails the check; it never skips the probe ----
for listing in vault-secret-list compute-console-history-list \
    network-ip-sec-connection-list network-ip-sec-tunnel-list; do
  run_check 1 FAKE_BROKEN="$listing"
  assert_contains "FAIL: discovery failed, probe not run" "$OUT"
  assert_contains "connection timed out" "$OUT"
  assert_not_contains "All checks passed." "$OUT"
  assert_not_contains "skipped (no" "$OUT"
done

# A known OCID runs the probe even when the listing itself is refused.
run_check 0 FAKE_BROKEN=compute-console-history-list \
  OCI_AIOPS_CONSOLE_HISTORY_OCID=ocid1.consolehistory.oc1..aaaaaaaaknown
assert_contains "--instance-console-history-id ocid1.consolehistory.oc1..aaaaaaaaknown" "$LOG"
assert_not_contains "console-history list" "$LOG"

# Output that is not an OCID is a failed discovery, not an empty one.
run_check 1 FAKE_SECRET="<html>proxy error</html>"
assert_contains "not an OCID" "$OUT"

# The CLI's own empty-result notice is an empty listing.
run_check 0 FAKE_SECRET="Query returned empty result, no output to show."
assert_contains "skipped (no secret in the compartment)" "$OUT"

run_check 0 FAKE_IPSEC=
assert_contains "skipped (no IPSec connection)" "$OUT"
assert_not_contains "ip-sec-tunnel list" "$LOG"

run_check 0 FAKE_SECRET= FAKE_HISTORY=
assert_contains "skipped (no secret in the compartment)" "$OUT"
assert_contains "skipped (no console history)" "$OUT"

echo "oci-aiops-reader tests passed"
