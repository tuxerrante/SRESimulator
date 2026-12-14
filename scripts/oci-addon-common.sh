# shellcheck shell=bash
# Helpers shared by the scripts that install add-ons on the OCI box
# (scripts/oci-observability.sh, scripts/oci-usage-exporter.sh): a private
# work dir, the versions.env reader, and storing one credential read from
# stdin as a one-key Secret. Sourced, never executed.
#
# A credential reaches kubectl only as a file in a private temp dir that is
# removed on exit: never argv, an env file or an annotation. An existing
# Secret is replaced through `kubectl replace`, so no
# last-applied-configuration annotation keeps a copy.

# shellcheck source=scripts/oci-deploy.sh
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/oci-deploy.sh"

die() {
  echo "error: $*" >&2
  exit 1
}

# Every call names the context cluster_login validated, so a context switched
# in another terminal changes nothing.
kc() {
  kubectl --context "$OCI_KUBE_CONTEXT" "$@"
}

OCI_WORK_DIR=""
OCI_TTY_SAVED=""

oci_work_dir_cleanup() {
  if [ -n "$OCI_TTY_SAVED" ]; then stty "$OCI_TTY_SAVED" </dev/tty || true; fi
  if [ -n "$OCI_WORK_DIR" ]; then rm -rf "$OCI_WORK_DIR"; fi
}

# Usage: oci_work_dir <prefix>
# Sets OCI_WORK_DIR to a private directory that is removed on exit.
oci_work_dir() {
  umask 077
  trap oci_work_dir_cleanup EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM
  OCI_WORK_DIR="$(mktemp -d "${TMPDIR:-/tmp}/$1.XXXXXX")"
  chmod 700 "$OCI_WORK_DIR"
}

# Usage: oci_pin <versions-file> <KEY>
# Prints a value from versions.env, the single home of the platform pins.
oci_pin() {
  local value
  value="$(sed -n "s/^$2=//p" "$1")"
  [ -n "$value" ] || die "$2 is not set in $1"
  printf '%s' "$value"
}

# Usage: stdin_secret_read <label> <dest-file>
# A terminal gets a prompt with echo off; a pipe (`op read ... |`) is read
# whole, and one trailing newline is dropped by the command substitution.
stdin_secret_read() {
  local label=$1 dest=$2 value
  if [ -t 0 ]; then
    printf '%s: ' "$label" >/dev/tty
    OCI_TTY_SAVED=$(stty -g </dev/tty)
    stty -echo </dev/tty
    IFS= read -r value </dev/tty || true
    stty "$OCI_TTY_SAVED" </dev/tty
    OCI_TTY_SAVED=""
    printf '\n' >/dev/tty
  else
    value="$(cat)"
  fi
  if [ -z "$value" ]; then
    die "empty token on stdin; nothing was written."
  fi
  # Printable, no whitespace: catches a pasted multi-line blob or a stray
  # space before the provider rejects it with a bare 401.
  if ! [[ "$value" =~ ^[[:graph:]]+$ ]]; then
    die "the token must be one line with no spaces or control characters; nothing was written."
  fi
  printf '%s' "$value" >"$dest"
}

# Usage: stdin_secret_state <namespace> <secret>
# Sets STDIN_SECRET_STATE to present or absent. Any error but NotFound stops
# the run, so a dropped tunnel never reads as "absent" and leads to a create.
stdin_secret_state() {
  local out
  if out=$(kc -n "$1" get "secret/$2" -o name 2>&1); then
    STDIN_SECRET_STATE=present
    return 0
  fi
  case "$out" in
    *"(NotFound)"*) STDIN_SECRET_STATE=absent ;;
    *) die "cannot check whether secret/$2 exists: $out" ;;
  esac
}

# shellcheck disable=SC2016 # a kubectl go-template, not shell expansion
STDIN_SECRET_KEY_NAMES_TEMPLATE='{{range $k, $v := .data}}{{$k}}{{"\n"}}{{end}}'

# Usage: stdin_secret_key_names <namespace> <secret>
# Prints the Secret's key names, one per line; never a value.
stdin_secret_key_names() {
  kc -n "$1" get secret "$2" -o "go-template=$STDIN_SECRET_KEY_NAMES_TEMPLATE"
}

# Usage: stdin_secret_store <namespace> <secret> <key> <label>
# Reads the value before touching the cluster, so an empty pipe changes
# nothing; then checks the context, creates the namespace if needed, and
# creates or replaces the Secret. Sets STDIN_SECRET_STATE to what it found
# (absent: created, present: replaced).
stdin_secret_store() {
  local ns=$1 name=$2 key=$3 label=$4 value_file
  oci_work_dir stdin-secret
  value_file="$OCI_WORK_DIR/$key"
  stdin_secret_read "$label for $ns/$name" "$value_file"
  cluster_login || exit 1
  # ensure_namespace, from kube-deploy-common.sh, calls "$KUBE_CLI".
  # shellcheck disable=SC2034
  KUBE_CLI=kc
  ensure_namespace "$ns"
  stdin_secret_state "$ns" "$name"
  if [ "$STDIN_SECRET_STATE" = present ]; then
    kc -n "$ns" create secret generic "$name" \
        "--from-file=$key=$value_file" --dry-run=client -o yaml \
      | kc -n "$ns" replace -f - >/dev/null
    echo "Replaced secret '$name' in namespace '$ns'."
  else
    kc -n "$ns" create secret generic "$name" \
        "--from-file=$key=$value_file" >/dev/null
    echo "Created secret '$name' in namespace '$ns'."
  fi
  rm -f "$value_file"
  echo "Keys present (values not shown): $(stdin_secret_key_names "$ns" "$name" | tr '\n' ' ')"
}
