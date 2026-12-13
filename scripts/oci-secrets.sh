#!/usr/bin/env bash
# Creates the three Secrets make oci-deploy reads in OCI_NAMESPACE: the Postgres
# connection string, the OpenRouter key and the runtime-auth Secret. Run it
# through `make oci-secrets`.
#
# Values are read from the terminal without echo and reach kubectl only as
# files in a private temp dir that is removed on exit, never as arguments, so
# they stay out of `ps` and shell history. A replaced Secret goes through
# `kubectl replace`, not `apply`, so no last-applied-configuration annotation
# keeps a copy of the values.
#
# An existing Secret is left alone unless OCI_SECRETS_REPLACE (space or comma
# separated) names it. A replace rewrites the keys this script asks for or
# generates and keeps every other key the Secret holds. After any write the
# Deployments that read the Secret restart. All values are collected before
# anything is written, so an empty answer leaves the cluster untouched.
set -euo pipefail

# shellcheck source=scripts/oci-deploy.sh
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/oci-deploy.sh"

NS="${OCI_NAMESPACE:-sre-simulator}"
DB_SECRET="${DB_SECRET_NAME:-neon-db}"
OPENROUTER_SECRET="${OCI_OPENROUTER_SECRET_NAME:-openrouter}"
OPENROUTER_KEY="${OCI_OPENROUTER_SECRET_KEY:-api-key}"
AUTH_SECRET="${OCI_AUTH_SECRET_NAME:-sre-simulator-auth}"
# Tests point this at a file of answers; operators leave it unset.
TTY="${OCI_SECRETS_TTY:-/dev/tty}"
ALL_SECRETS=("$DB_SECRET" "$OPENROUTER_SECRET" "$AUTH_SECRET")

die() {
  echo "error: $*" >&2
  exit 1
}

# Every call after the guard names the context the guard validated, so a
# context switched in another terminal while this waits for answers changes
# nothing.
kc() {
  kubectl --context "$OCI_KUBE_CONTEXT" "$@"
}

# The guard checked the context's API server before the prompts; check it
# again before the first write, in case the kubeconfig was edited meanwhile.
require_pinned_server() {
  local server
  server=$(kc config view --minify -o jsonpath='{.clusters[0].cluster.server}' 2>/dev/null || true)
  if [ "$server" != "$OCI_KUBE_API_SERVER" ]; then
    die "context '$OCI_KUBE_CONTEXT' now points at ${server:-(none)}, not $OCI_KUBE_API_SERVER; nothing was written."
  fi
}

# Usage: wants_replace <secret>
wants_replace() {
  case " $(printf '%s' "${OCI_SECRETS_REPLACE:-}" | tr ',' ' ') " in
    *" $1 "*) return 0 ;;
  esac
  return 1
}

# A misspelt name would otherwise skip silently and leave the old value.
validate_replace_list() {
  local name known secret
  for name in $(printf '%s' "${OCI_SECRETS_REPLACE:-}" | tr ',' ' '); do
    known=false
    for secret in "${ALL_SECRETS[@]}"; do
      if [ "$name" = "$secret" ]; then known=true; fi
    done
    if [ "$known" != true ]; then
      die "OCI_SECRETS_REPLACE names '$name', which is none of: ${ALL_SECRETS[*]}"
    fi
  done
}

# fd 3 is the terminal: answers are read from it and prompts written to it, so
# a redirected stdout or stderr hides neither. Echo is turned off here and
# restored by cleanup on exit, rather than by `read -s`, which bash 3.2 applies
# to fd 0 instead of the fd it reads. A non-terminal TTY (the tests' answers
# file) is only read, and prompts go to stderr.
TTY_OPEN=false
TTY_SAVED=""
open_tty() {
  if [ "$TTY_OPEN" = true ]; then return 0; fi
  if ! { exec 3<"$TTY"; } 2>/dev/null; then
    die "cannot read from $TTY; run make oci-secrets from an interactive terminal."
  fi
  TTY_OPEN=true
  if [ -t 3 ]; then
    exec 3<>"$TTY"
    TTY_SAVED=$(stty -g <&3)
    stty -echo <&3
  fi
}

# Usage: say <text>
# Prints a line where the operator answers prompts.
say() {
  open_tty
  if [ -t 3 ]; then printf '%s\n' "$1" >&3; else printf '%s\n' "$1" >&2; fi
}

cleanup() {
  if [ -n "$TTY_SAVED" ]; then stty "$TTY_SAVED" <&3 || true; fi
  if [ -n "${WORK_DIR:-}" ]; then rm -rf "$WORK_DIR"; fi
}

# Usage: read_value <dest-file> <key> <prompt> [optional]
# Reads one line without echo into dest-file. An empty answer aborts, unless
# the key is optional, in which case no file is written.
read_value() {
  local dest=$1 key=$2 prompt=$3 optional=${4:-} value=""
  open_tty
  if [ -t 3 ]; then printf '%s: ' "$prompt" >&3; else printf '%s: ' "$prompt" >&2; fi
  IFS= read -r -u 3 value || true
  # Echo is off, so the operator's Enter left the cursor on the prompt line.
  if [ -t 3 ]; then printf '\n' >&3; else printf '\n' >&2; fi
  if [ -z "$value" ]; then
    if [ "$optional" = optional ]; then return 0; fi
    die "empty value for '$key'; nothing was created."
  fi
  printf '%s' "$value" >"$dest"
}

# 32 random bytes as 64 hex characters, the format the backend expects.
generate_value() {
  od -An -N32 -tx1 /dev/urandom | tr -d ' \n' >"$1"
}

collect_db() {
  read_value "$1/$OCI_DB_SECRET_KEY" "$OCI_DB_SECRET_KEY" \
    "Neon Postgres connection string for '$DB_SECRET' (postgres://...)"
}

collect_openrouter() {
  read_value "$1/$OPENROUTER_KEY" "$OPENROUTER_KEY" \
    "OpenRouter API key for '$OPENROUTER_SECRET'"
}

collect_auth() {
  local dir=$1 action=$2 gh_id gh_secret
  if [ "$action" = replace ]; then
    say "Replacing '$AUTH_SECRET' generates new session and anti-abuse keys:"
    say "every player is logged out and anonymous daily runs reset."
  fi
  say "'$AUTH_SECRET': ${OCI_AUTH_REQUIRED_KEYS[0]} and ${OCI_AUTH_REQUIRED_KEYS[1]} are generated."
  generate_value "$dir/${OCI_AUTH_REQUIRED_KEYS[0]}"
  generate_value "$dir/${OCI_AUTH_REQUIRED_KEYS[1]}"
  read_value "$dir/${OCI_AUTH_REQUIRED_KEYS[2]}" "${OCI_AUTH_REQUIRED_KEYS[2]}" \
    "Turnstile site key (Cloudflare dashboard, Turnstile widget for OCI_INGRESS_HOST)"
  read_value "$dir/${OCI_AUTH_REQUIRED_KEYS[3]}" "${OCI_AUTH_REQUIRED_KEYS[3]}" \
    "Turnstile secret key"

  gh_id="${OCI_AUTH_GITHUB_KEYS[0]}"
  gh_secret="${OCI_AUTH_GITHUB_KEYS[1]}"
  local keep="no GitHub login"
  if [ "$action" = replace ]; then keep="keep the current value, if any"; fi
  read_value "$dir/$gh_id" "$gh_id" "GitHub OAuth client ID (empty: $keep)" optional
  read_value "$dir/$gh_secret" "$gh_secret" "GitHub OAuth client secret (empty: $keep)" optional
  if { [ -f "$dir/$gh_id" ] && [ ! -f "$dir/$gh_secret" ]; } \
      || { [ ! -f "$dir/$gh_id" ] && [ -f "$dir/$gh_secret" ]; }; then
    die "give both $gh_id and $gh_secret, or neither; nothing was created."
  fi
}

# Usage: resource_state <kind/name>
# Sets RESOURCE_STATE to present or absent. Any error but NotFound (a dropped
# tunnel, Forbidden, a timeout) stops the run, where secret_exists_in_namespace
# would report it as absent and lead to a create that fails on AlreadyExists.
resource_state() {
  local out
  if out=$(kc -n "$NS" get "$1" -o name 2>&1); then
    RESOURCE_STATE=present
    return 0
  fi
  case "$out" in
    *"(NotFound)"*) RESOURCE_STATE=absent ;;
    *) die "cannot check whether $1 exists: $out" ;;
  esac
}

# shellcheck disable=SC2016 # a kubectl go-template, not shell expansion
KEY_NAMES_TEMPLATE='{{range $k, $v := .data}}{{$k}}{{"\n"}}{{end}}'

# Usage: keep_existing_keys <secret> <dir>
# Copies every key of the Secret into dir before the prompts overwrite the ones
# they ask for, so a replace keeps keys such as github-callback-url and
# turnstile-expected-hostname. kubectl decodes each value straight into a file;
# none is printed.
keep_existing_keys() {
  local name=$1 dir=$2 names key
  names=$(kc -n "$NS" get secret "$name" -o "go-template=$KEY_NAMES_TEMPLATE")
  for key in $names; do
    kc -n "$NS" get secret "$name" \
      -o "go-template={{index .data \"$key\" | base64decode}}" >"$dir/$key"
  done
}

# Usage: restart_consumers <backend-only|frontend-and-backend>
# Pods read Secrets as env vars at start, so a written value takes effect only
# after a restart; that includes a Secret recreated under running pods. The
# auth Secret feeds both components and they must agree on it, so both restart
# together. The Deployments are found by the chart's selector labels, since
# their names depend on the release name. None found (a first install) means
# nothing to restart; make oci-deploy starts them with the new values.
restart_consumers() {
  local release="${E2E_RELEASE:-sre-simulator}" component found deploy
  local components=backend deploys=()
  if [ "$1" = frontend-and-backend ]; then components="frontend backend"; fi
  for component in $components; do
    found=$(kc -n "$NS" get deployment \
        -l "app.kubernetes.io/instance=${release},app.kubernetes.io/component=${component}" \
        -o name) || die "cannot list the $component Deployment of release '$release'."
    for deploy in $found; do deploys+=("$deploy"); done
  done
  if [ "${#deploys[@]}" -eq 0 ]; then
    echo "No Deployment of release '$release' reads these Secrets yet; make oci-deploy starts them."
    return 0
  fi
  kc -n "$NS" rollout restart "${deploys[@]}" >/dev/null
  echo "Restarting ${deploys[*]} to load the new values."
  for deploy in "${deploys[@]}"; do
    kc -n "$NS" rollout status "$deploy" --timeout=6m >/dev/null \
      || die "$deploy is not ready after the restart; check make oci-status."
  done
}

# Usage: write_secret <secret> <action> <dir>
write_secret() {
  local name=$1 action=$2 dir=$3 file
  local args=()
  # Key names may start with a dot, which `*` does not match.
  for file in "$dir"/* "$dir"/.[!.]* "$dir"/..?*; do
    [ -e "$file" ] || continue
    args+=("--from-file=$(basename "$file")=$file")
  done
  if [ "$action" = replace ]; then
    kc -n "$NS" create secret generic "$name" "${args[@]}" \
        --dry-run=client -o yaml \
      | kc -n "$NS" replace -f - >/dev/null
    echo "Replaced secret '$name'."
  else
    kc -n "$NS" create secret generic "$name" "${args[@]}" >/dev/null
    echo "Created secret '$name'."
  fi
  rm -rf "$dir"
}

main() {
  local name action i keys
  local actions=()

  validate_replace_list
  cluster_login || exit 1
  # ensure_namespace, from kube-deploy-common.sh, calls "$KUBE_CLI".
  # shellcheck disable=SC2034
  KUBE_CLI=kc

  umask 077
  trap cleanup EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM
  WORK_DIR="$(mktemp -d "${TMPDIR:-/tmp}/oci-secrets.XXXXXX")"
  chmod 700 "$WORK_DIR"

  # Every existence check runs before the first prompt, so an unreachable or
  # forbidden API stops the run before the operator types anything.
  echo "Namespace: $NS"
  for i in 0 1 2; do
    name="${ALL_SECRETS[$i]}"
    resource_state "secret/$name"
    if [ "$RESOURCE_STATE" = absent ]; then
      action=create
    elif wants_replace "$name"; then
      action=replace
    else
      action=skip
      echo "Secret '$name' exists; skipped (set OCI_SECRETS_REPLACE=$name to replace it)."
    fi
    actions+=("$action")
  done

  for i in 0 1 2; do
    action="${actions[$i]}"
    if [ "$action" = skip ]; then continue; fi
    mkdir "$WORK_DIR/$i"
    if [ "$action" = replace ]; then keep_existing_keys "${ALL_SECRETS[$i]}" "$WORK_DIR/$i"; fi
    case "$i" in
      0) collect_db "$WORK_DIR/$i" ;;
      1) collect_openrouter "$WORK_DIR/$i" ;;
      2) collect_auth "$WORK_DIR/$i" "$action" ;;
    esac
  done

  # write_secret removes each work dir, so note now whether the auth Secret
  # will carry GitHub OAuth keys.
  local github_keys=no
  if [ "${actions[2]}" != skip ] && [ -f "$WORK_DIR/2/${OCI_AUTH_GITHUB_KEYS[0]}" ]; then
    github_keys=yes
  fi

  require_pinned_server
  ensure_namespace "$NS"
  for i in 0 1 2; do
    if [ "${actions[$i]}" != skip ]; then
      write_secret "${ALL_SECRETS[$i]}" "${actions[$i]}" "$WORK_DIR/$i"
    fi
  done

  # The DB and OpenRouter Secrets feed the backend; the auth Secret both.
  if [ "${actions[2]}" != skip ]; then
    restart_consumers frontend-and-backend
  elif [ "${actions[0]}" != skip ] || [ "${actions[1]}" != skip ]; then
    restart_consumers backend-only
  fi

  # GitHub login is a Helm value that oci-deploy sets when it finds both OAuth keys,
  # so restarting the pods alone leaves it off.
  if [ "$github_keys" = yes ]; then
    echo "'$AUTH_SECRET' holds GitHub OAuth keys: run make oci-refresh so Helm turns GitHub login on."
  fi

  echo "Keys present (values not shown):"
  for name in "${ALL_SECRETS[@]}"; do
    keys=$(kc -n "$NS" get secret "$name" -o "go-template=$KEY_NAMES_TEMPLATE" 2>/dev/null) \
      || keys="(cannot read)"
    echo "  $name: $(printf '%s' "$keys" | tr '\n' ' ')"
  done
}

main "$@"
