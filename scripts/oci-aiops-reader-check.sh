#!/usr/bin/env bash
# Acceptance check for the read-only AIOps OCI identity (infra/oci,
# aiops_reader_enabled). Run it through `make oci-aiops-reader-check`.
#
# It signs every call as the reader profile and nothing else: it refuses the
# DEFAULT profile, refuses a profile whose user= is not the reader's OCID, and
# clears every OCI_CLI_* override before the first call. Then:
#
#   must succeed  list instances, list VCNs, summarize a metric, list audit
#                 events and log groups in the box's compartment, HEAD the
#                 state object (inspect objects covers HeadObject)
#   must be refused  GET the state object, read a secret bundle and the
#                 serial console history when one exists
#
# A refusal counts only when OCI says so (NotAuthorizedOrNotFound, or a 401,
# 403 or 404 status); any other failure is inconclusive and fails the check,
# because a network error must not read as a working policy. The response body
# of a call that should be refused is never printed or kept: if the policy is
# wrong, it is the secret.
#
# Inputs (environment):
#   OCI_AIOPS_USER_OCID         required, terraform output aiops_reader_user_ocid
#   OCI_AIOPS_COMPARTMENT_OCID  required, terraform output aiops_reader_compartment_ocid
#   OCI_STATE_BUCKET            required, the Terraform state bucket; `none`
#                               when state is not in OCI Object Storage
#   OCI_STATE_KEY or OWNER_ALIAS  the state object (<alias>-free-sre-simulator.tfstate)
#   OCI_STATE_NAMESPACE         optional, defaults to `oci os ns get`
#   OCI_AIOPS_PROFILE           optional, default sre-reader
#   OCI_AIOPS_CONFIG_FILE       optional, default ~/.oci/config
#   OCI_AIOPS_SECRET_OCID       optional, a secret to try; default: the first
#                               one listed in the compartment
set -euo pipefail

PROFILE="${OCI_AIOPS_PROFILE:-sre-reader}"
CONFIG="${OCI_AIOPS_CONFIG_FILE:-$HOME/.oci/config}"
USER_OCID="${OCI_AIOPS_USER_OCID:-}"
COMPARTMENT="${OCI_AIOPS_COMPARTMENT_OCID:-}"
STATE_BUCKET="${OCI_STATE_BUCKET:-}"
STATE_NAMESPACE="${OCI_STATE_NAMESPACE:-}"
STATE_KEY="${OCI_STATE_KEY:-}"
if [ -z "$STATE_KEY" ] && [ -n "${OWNER_ALIAS:-}" ]; then
  STATE_KEY="${OWNER_ALIAS}-free-sre-simulator.tfstate"
fi
SECRET_OCID="${OCI_AIOPS_SECRET_OCID:-}"

die() {
  echo "error: $*" >&2
  exit 2
}

# --- guards: the reader profile and nothing else ----------------------------

# The CLI reads OCI_CLI_PROFILE, OCI_CLI_AUTH, OCI_CLI_USER, OCI_CLI_KEY_FILE
# and friends and would let any of them change who signs. The flags below set
# what matters explicitly; unsetting the rest removes the ambiguity.
while IFS= read -r name; do
  unset "$name"
done < <(compgen -e | grep '^OCI_CLI_' || true)

[[ "$PROFILE" =~ ^[A-Za-z0-9_.-]+$ ]] || die "OCI_AIOPS_PROFILE '$PROFILE' is not a profile name."
if [ "$(printf '%s' "$PROFILE" | tr '[:lower:]' '[:upper:]')" = DEFAULT ]; then
  die "refusing the DEFAULT profile: this check must run as the reader, never as the tenancy admin. Set OCI_AIOPS_PROFILE to the reader profile (default sre-reader)."
fi
[[ "$USER_OCID" =~ ^ocid1\.user\. ]] ||
  die "OCI_AIOPS_USER_OCID must be the reader's user OCID (terraform output aiops_reader_user_ocid)."
[[ "$COMPARTMENT" =~ ^ocid1\.(compartment|tenancy)\. ]] ||
  die "OCI_AIOPS_COMPARTMENT_OCID must be the box's compartment OCID (terraform output aiops_reader_compartment_ocid)."
[ -n "$STATE_BUCKET" ] ||
  die "OCI_STATE_BUCKET is required (the Terraform state bucket), or OCI_STATE_BUCKET=none when state is not in OCI Object Storage."
if [ "$STATE_BUCKET" != none ] && [ -z "$STATE_KEY" ]; then
  die "OCI_STATE_KEY or OWNER_ALIAS is required to name the state object."
fi
[ -r "$CONFIG" ] || die "cannot read $CONFIG."

# The value of one key in one [profile] section. Only user= and tenancy= are
# ever asked for; nothing else in the file is read into a variable or printed.
profile_value() {
  local key=$1
  awk -v section="[$PROFILE]" -v key="$key" '
    { sub(/\r$/, "") }
    /^[[:space:]]*\[/ { gsub(/[[:space:]]/, ""); in_section = ($0 == section); next }
    in_section {
      line = $0
      sub(/^[[:space:]]+/, "", line)
      if (index(line, key) == 1) {
        rest = substr(line, length(key) + 1)
        sub(/^[[:space:]]*/, "", rest)
        if (substr(rest, 1, 1) == "=") {
          rest = substr(rest, 2)
          gsub(/^[[:space:]]+|[[:space:]]+$/, "", rest)
          print rest
          exit
        }
      }
    }
  ' "$CONFIG"
}

profile_user="$(profile_value user)"
[ -n "$profile_user" ] || die "profile [$PROFILE] not found in $CONFIG, or it has no user= line."
[ "$profile_user" = "$USER_OCID" ] ||
  die "profile [$PROFILE] signs as a different user than OCI_AIOPS_USER_OCID; refusing to run as anyone but the reader."
TENANCY="$(profile_value tenancy)"

oci_r() {
  oci --config-file "$CONFIG" --profile "$PROFILE" --auth api_key \
    --cli-rc-file /dev/null --no-retry "$@"
}

ERR="$(mktemp "${TMPDIR:-/tmp}/oci-aiops-check.XXXXXX")"
OUT="$(mktemp "${TMPDIR:-/tmp}/oci-aiops-check.XXXXXX")"
trap 'rm -f "$ERR" "$OUT"' EXIT

failures=0

# Usage: allowed <label> <oci args...>
allowed() {
  local label=$1
  shift
  if oci_r "$@" >"$OUT" 2>"$ERR"; then
    printf '%-62s %s\n' "$label" "ok (allowed)"
  else
    printf '%-62s %s\n' "$label" "FAIL: expected to be allowed"
    sed 's/^/    /' "$ERR" | head -20
    failures=$((failures + 1))
  fi
  : >"$OUT"
}

# Usage: refused <label> <oci args...>
refused() {
  local label=$1
  shift
  if oci_r "$@" >/dev/null 2>"$ERR"; then
    printf '%-62s %s\n' "$label" "FAIL: SUCCEEDED, the policy grants it"
    failures=$((failures + 1))
  elif grep -Eq 'NotAuthorized|"status": (401|403|404)' "$ERR"; then
    printf '%-62s %s\n' "$label" "ok (refused)"
  else
    printf '%-62s %s\n' "$label" "FAIL: failed, but not with an authorization error"
    sed 's/^/    /' "$ERR" | head -20
    failures=$((failures + 1))
  fi
}

skipped() {
  printf '%-62s %s\n' "$1" "skipped ($2)"
}

# One read whose result the script needs: an OCID or a name, printed raw.
query_one() {
  oci_r "$@" --raw-output 2>/dev/null || true
}

end_time="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
start_time="$(date -u -d '-1 hour' +%Y-%m-%dT%H:%M:%SZ 2>/dev/null ||
  date -u -v-1H +%Y-%m-%dT%H:%M:%SZ)"

echo "Checking OCI profile [$PROFILE] in $CONFIG"
echo

# --- must succeed -----------------------------------------------------------
allowed "compute instance list" \
  compute instance list --compartment-id "$COMPARTMENT" --limit 5
allowed "network vcn list" \
  network vcn list --compartment-id "$COMPARTMENT" --limit 5
allowed "monitoring summarize-metrics-data (oci_computeagent)" \
  monitoring metric-data summarize-metrics-data --compartment-id "$COMPARTMENT" \
  --namespace oci_computeagent --query-text 'CpuUtilization[1h].mean()'
allowed "audit event list (last hour)" \
  audit event list --compartment-id "$COMPARTMENT" \
  --start-time "$start_time" --end-time "$end_time"
allowed "logging log-group list" \
  logging log-group list --compartment-id "$COMPARTMENT"

# --- must be refused --------------------------------------------------------
if [ "$STATE_BUCKET" = none ]; then
  skipped "os object get (state)" "OCI_STATE_BUCKET=none"
else
  if [ -z "$STATE_NAMESPACE" ]; then
    STATE_NAMESPACE="$(query_one os ns get --query data)"
    [ -n "$STATE_NAMESPACE" ] || die "could not read the Object Storage namespace; set OCI_STATE_NAMESPACE."
  fi
  # HEAD first. inspect objects covers HeadObject, so this proves the object
  # exists and the name is right; without it a refused GET could just as well
  # be a missing object, since OCI answers both with NotAuthorizedOrNotFound.
  allowed "os object head (state object exists)" \
    os object head --namespace "$STATE_NAMESPACE" --bucket-name "$STATE_BUCKET" --name "$STATE_KEY"
  refused "os object get (state)" \
    os object get --namespace "$STATE_NAMESPACE" --bucket-name "$STATE_BUCKET" \
    --name "$STATE_KEY" --file /dev/null
fi

if [ -z "$SECRET_OCID" ]; then
  SECRET_OCID="$(query_one vault secret list --compartment-id "$COMPARTMENT" \
    --lifecycle-state ACTIVE --limit 1 --query 'data[0].id')"
fi
if [ -n "$SECRET_OCID" ] && [ "$SECRET_OCID" != null ]; then
  refused "secrets secret-bundle get" secrets secret-bundle get --secret-id "$SECRET_OCID"
else
  skipped "secrets secret-bundle get" "no secret in the compartment"
fi

console_history="$(query_one compute console-history list --compartment-id "$COMPARTMENT" \
  --limit 1 --query 'data[0].id')"
if [ -n "$console_history" ] && [ "$console_history" != null ]; then
  refused "compute console-history get-content" \
    compute console-history get-content --instance-console-history-id "$console_history" --file /dev/null
else
  skipped "compute console-history get-content" "no console history"
fi

# --- for the record ---------------------------------------------------------
echo
if [ -n "$TENANCY" ]; then
  # The backticks are JMESPath literals for the CLI, not a shell substitution.
  # shellcheck disable=SC2016
  domains="$(query_one iam domain list --compartment-id "$TENANCY" --all \
    --query 'join(`", "`, data[]."display-name")')"
  echo "identity domains: ${domains:-none listed (legacy IAM, or not visible)}"
fi
echo "note: inspect all-resources lets this identity list object names in any bucket (ListObjects);"
echo "      object contents, secret bundles and console history stay refused."

echo
if [ "$failures" -gt 0 ]; then
  echo "$failures check(s) failed." >&2
  exit 1
fi
echo "All checks passed."
