#!/usr/bin/env bash
# Nightly encrypted Neon dump to Cloudflare R2, and its restore drill. Run
# through the make targets (docs/operations/oci/README.md, step 9):
#
#   secret        make oci-backup-secret         store the R2 key pair from stdin
#   deploy        make oci-backup-deploy         apply the CronJob
#   template      make oci-backup-template       render it locally, no cluster
#   run           make oci-backup-run            one Job from the CronJob, now
#   status        make oci-backup-status         CronJob, recent Jobs, key names
#   restore-drill make oci-backup-restore-drill  latest dump into a local container
#
# The R2 key pair reaches the cluster only from stdin, through files in a
# private temp dir removed on exit: never argv, an env file or an annotation.
# The account ID, bucket, endpoint and age recipient are not secret; they come
# from .env.oci and are substituted into infra/oci/neon-backup.yaml after a
# strict pattern check. The age private key never reaches the cluster: only
# the drill reads it, from the password manager, into its own memory.
set -euo pipefail

BK_SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BK_ROOT_DIR="$(cd "$BK_SCRIPT_DIR/.." && pwd)"
# shellcheck source=scripts/oci-deploy.sh
source "$BK_SCRIPT_DIR/oci-deploy.sh"

BK_NAMESPACE="${OCI_NAMESPACE:-sre-simulator}"
BK_DB_SECRET="${DB_SECRET_NAME:-neon-db}"
BK_CRONJOB=neon-backup
BK_SECRET=neon-backup-r2
BK_KEY_ID="access-key-id"
BK_KEY_SECRET="secret-access-key"
BK_PREFIX=neon/
BK_OBJECT_RE='^neon-[0-9]{8}T[0-9]{6}Z\.pgdump\.age$'
BK_MANIFEST="$BK_ROOT_DIR/infra/oci/neon-backup.yaml"
BK_MIGRATIONS_DIR="$BK_ROOT_DIR/backend/src/lib/storage/migrations-pg"
BK_VERSIONS_FILE="${VERSIONS_FILE:-$BK_ROOT_DIR/versions.env}"
BK_RUN_TIMEOUT_SECONDS="${OCI_BACKUP_RUN_TIMEOUT_SECONDS:-1200}"
BK_DRILL_MIN_MAJOR=17

die() {
  echo "error: $*" >&2
  exit 1
}

kc() {
  kubectl --context "$OCI_KUBE_CONTEXT" "$@"
}

cleanup() {
  if [ -n "${BK_TTY_SAVED:-}" ]; then stty "$BK_TTY_SAVED" </dev/tty || true; fi
  if [ -n "${BK_DRILL_CONTAINER:-}" ]; then
    docker rm -f -v "$BK_DRILL_CONTAINER" >/dev/null 2>&1 || true
  fi
  if [ -n "${BK_WORK_DIR:-}" ]; then rm -rf "$BK_WORK_DIR"; fi
}

make_work_dir() {
  umask 077
  trap cleanup EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM
  BK_WORK_DIR="$(mktemp -d "${TMPDIR:-/tmp}/oci-backup.XXXXXX")"
  chmod 700 "$BK_WORK_DIR"
}

# Usage: pin <KEY>
pin() {
  local value
  value="$(sed -n "s/^$1=//p" "$BK_VERSIONS_FILE")"
  [ -n "$value" ] || die "$1 is not set in $BK_VERSIONS_FILE"
  printf '%s' "$value"
}

# Usage: image_ref <KEY> <repository>
# <repository>:<tag>@sha256:<digest> from a versions.env pin.
image_ref() {
  local value
  value="$(pin "$1")"
  [[ "$value" =~ ^[A-Za-z0-9._-]+@sha256:[0-9a-f]{64}$ ]] \
    || die "$1 must be <tag>@sha256:<digest>, got '$value'"
  printf '%s:%s' "$2" "$value"
}

pg_image() { image_ref NEON_BACKUP_PG_IMAGE_TAG docker.io/library/postgres; }

# Major version of the pinned postgres image, from its tag (18.7-alpine -> 18).
pg_image_major() {
  local tag
  tag="$(pin NEON_BACKUP_PG_IMAGE_TAG)"
  printf '%s' "${tag%%.*}"
}

# --- inputs -------------------------------------------------------------------

validate_account_id() {
  [[ "$1" =~ ^[0-9a-f]{32}$ ]] \
    || die "OCI_BACKUP_R2_ACCOUNT_ID must be the 32-character Cloudflare account ID, got '$1'"
}

# R2 bucket names: 3-63 lowercase letters, digits and hyphens.
validate_bucket() {
  [[ "$1" =~ ^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$ ]] \
    || die "OCI_BACKUP_R2_BUCKET must be an R2 bucket name (3-63 of a-z, 0-9, -), got '$1'"
}

# Bech32, lowercase: a classic X25519 recipient or a post-quantum one
# (age1pq1...), which is about 2000 characters.
validate_recipient() {
  [[ "$1" =~ ^age1(pq1)?[02-9ac-hj-np-z]{50,}$ ]] \
    || die "OCI_BACKUP_AGE_RECIPIENT must be an age public key (age1...); age-keygen -y prints it"
}

# Usage: validate_endpoint <https|https-or-loopback|https-or-svc> <value>
# The job reaches R2 over https. Plain http is allowed only where the traffic
# never leaves a network the owner controls: an in-cluster Service (a stand-in
# for R2 in a test cluster) or, for the drill, this machine's loopback.
validate_endpoint() {
  local allow=$1 value=$2
  if [[ "$value" =~ ^https://[A-Za-z0-9.-]+(:[0-9]+)?/?$ ]]; then return 0; fi
  if [ "$allow" = https-or-svc ] \
      && [[ "$value" =~ ^http://[a-z0-9.-]+\.svc(\.cluster\.local)?(:[0-9]+)?/?$ ]]; then
    return 0
  fi
  if [ "$allow" = https-or-loopback ] \
      && [[ "$value" =~ ^http://(127\.0\.0\.1|localhost)(:[0-9]+)?/?$ ]]; then
    return 0
  fi
  die "OCI_BACKUP_R2_ENDPOINT must be an https:// URL with no path, got '$value'"
}

# Usage: r2_endpoint <allow>
# OCI_BACKUP_R2_ENDPOINT, or the account's default S3 endpoint. An EU
# jurisdiction bucket needs the override (https://<id>.eu.r2.cloudflarestorage.com).
r2_endpoint() {
  local endpoint="${OCI_BACKUP_R2_ENDPOINT:-}"
  if [ -z "$endpoint" ]; then
    validate_account_id "${OCI_BACKUP_R2_ACCOUNT_ID:-}"
    endpoint="https://${OCI_BACKUP_R2_ACCOUNT_ID}.r2.cloudflarestorage.com"
  fi
  validate_endpoint "$1" "$endpoint"
  printf '%s' "${endpoint%/}"
}

require_inputs() {
  local missing="" v
  for v in "$@"; do
    if [ -z "${!v:-}" ]; then missing="$missing $v"; fi
  done
  if [ -n "$missing" ]; then
    die "missing:$missing (set them in .env.oci; .env.oci.example lists them)"
  fi
}

validate_names() {
  [[ "$BK_NAMESPACE" =~ ^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$ ]] \
    || die "OCI_NAMESPACE '$BK_NAMESPACE' is not a namespace name"
  [[ "$BK_DB_SECRET" =~ ^[a-z0-9]([-.a-z0-9]{0,251}[a-z0-9])?$ ]] \
    || die "DB_SECRET_NAME '$BK_DB_SECRET' is not a Secret name"
}

# --- render -------------------------------------------------------------------

# Usage: render <out-file> <inputs|placeholders>
# `placeholders` renders without .env.oci, for `template` and the tests.
render() {
  local out=$1 mode=$2 bucket recipient endpoint age_version age_sha text
  validate_names
  if [ "$mode" = inputs ]; then
    require_inputs OCI_BACKUP_R2_BUCKET OCI_BACKUP_AGE_RECIPIENT
    if [ -z "${OCI_BACKUP_R2_ENDPOINT:-}" ]; then require_inputs OCI_BACKUP_R2_ACCOUNT_ID; fi
    bucket="$OCI_BACKUP_R2_BUCKET"
    recipient="$OCI_BACKUP_AGE_RECIPIENT"
    endpoint="$(r2_endpoint https-or-svc)"
  else
    bucket=example-backups
    recipient=age1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq
    endpoint=https://00000000000000000000000000000000.r2.cloudflarestorage.com
  fi
  validate_bucket "$bucket"
  validate_recipient "$recipient"
  age_version="$(pin AGE_VERSION)"
  [[ "$age_version" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] || die "AGE_VERSION must be vX.Y.Z, got '$age_version'"
  age_sha="$(pin AGE_LINUX_ARM64_SHA256)"
  [[ "$age_sha" =~ ^[0-9a-f]{64}$ ]] || die "AGE_LINUX_ARM64_SHA256 must be 64 hex characters"

  # Every value above matched a pattern with no quote, space, newline or
  # backslash, so none can break out of its YAML scalar or the substitution.
  text="$(cat "$BK_MANIFEST")"
  text="${text//__NAMESPACE__/$BK_NAMESPACE}"
  text="${text//__DB_SECRET__/$BK_DB_SECRET}"
  text="${text//__PG_IMAGE__/$(pg_image)}"
  text="${text//__RCLONE_IMAGE__/$(image_ref NEON_BACKUP_RCLONE_IMAGE_TAG docker.io/rclone/rclone)}"
  text="${text//__AGE_VERSION__/$age_version}"
  text="${text//__AGE_SHA256__/$age_sha}"
  text="${text//__R2_ENDPOINT__/$endpoint}"
  text="${text//__R2_BUCKET__/$bucket}"
  text="${text//__AGE_RECIPIENT__/$recipient}"
  if [[ "$text" =~ __[A-Z0-9_]+__ ]]; then
    die "unreplaced placeholder ${BASH_REMATCH[0]} in $BK_MANIFEST"
  fi
  printf '%s\n' "$text" >"$out"
}

# --- cluster helpers ------------------------------------------------------------

# Usage: secret_keys <secret>
# Prints the Secret's key names, one per line, and prints nothing for NotFound.
# Any other error (Forbidden, a dropped tunnel) fails it, so a missing Secret
# is never inferred from an error. Callers run it in $(...), where die only
# ends the subshell, so each one checks the status and exits itself.
# shellcheck disable=SC2016 # a kubectl go-template, not shell expansion
KEY_NAMES_TEMPLATE='{{range $k, $v := .data}}{{$k}}{{"\n"}}{{end}}'
secret_keys() {
  local out
  if out=$(kc -n "$BK_NAMESPACE" get secret "$1" -o "go-template=$KEY_NAMES_TEMPLATE" 2>&1); then
    printf '%s\n' "$out"
    return 0
  fi
  case "$out" in
    *"(NotFound)"*) return 0 ;;
    *) die "cannot read the key names of secret/$1: $out" ;;
  esac
}

# Usage: require_secret_keys <hint> <secret> <key>...
require_secret_keys() {
  local hint=$1 secret=$2 keys key
  shift 2
  keys="$(secret_keys "$secret")" || exit 1
  [ -n "$keys" ] || die "secret/$secret is missing in namespace $BK_NAMESPACE; $hint"
  for key in "$@"; do
    grep -qx -- "$key" <<<"$keys" || die "secret/$secret has no '$key' key; $hint"
  done
}

# --- secret ---------------------------------------------------------------------

# Usage: read_line_value <dest-file> <label> <pattern> <hint>
# A terminal gets a prompt with echo off. A pipe is read one line per value:
#   { op read op://.../access-key-id; op read op://.../secret-access-key; } \
#     | make oci-backup-secret
read_line_value() {
  local dest=$1 label=$2 pattern=$3 hint=$4 value=""
  if [ -t 0 ]; then
    printf '%s: ' "$label" >/dev/tty
    BK_TTY_SAVED=$(stty -g </dev/tty)
    stty -echo </dev/tty
    IFS= read -r value </dev/tty || true
    stty "$BK_TTY_SAVED" </dev/tty
    BK_TTY_SAVED=""
    printf '\n' >/dev/tty
  else
    IFS= read -r value || true
  fi
  value="${value%$'\r'}"
  [ -n "$value" ] || die "empty $label on stdin; nothing was written."
  [[ "$value" =~ $pattern ]] || die "$label $hint; nothing was written."
  printf '%s' "$value" >"$dest"
}

cmd_secret() {
  local dir
  make_work_dir
  dir="$BK_WORK_DIR/secret"
  mkdir "$dir"
  # Both values are read and checked before the cluster is touched, so an
  # empty or swapped pipe changes nothing.
  read_line_value "$dir/$BK_KEY_ID" "R2 Access Key ID" '^[0-9a-f]{32}$' \
    "must be 32 hex characters (the token's Access Key ID), first line"
  read_line_value "$dir/$BK_KEY_SECRET" "R2 Secret Access Key" '^[0-9a-f]{64}$' \
    "must be 64 hex characters (the token's Secret Access Key), second line"
  validate_names
  cluster_login || exit 1
  # ensure_namespace, from kube-deploy-common.sh, calls "$KUBE_CLI".
  # shellcheck disable=SC2034
  KUBE_CLI=kc
  ensure_namespace "$BK_NAMESPACE"
  local args=("--from-file=$BK_KEY_ID=$dir/$BK_KEY_ID" "--from-file=$BK_KEY_SECRET=$dir/$BK_KEY_SECRET")
  local existing keys
  existing="$(secret_keys "$BK_SECRET")" || exit 1
  if [ -n "$existing" ]; then
    kc -n "$BK_NAMESPACE" create secret generic "$BK_SECRET" "${args[@]}" --dry-run=client -o yaml \
      | kc -n "$BK_NAMESPACE" replace -f - >/dev/null
    echo "Replaced secret '$BK_SECRET' in namespace '$BK_NAMESPACE'; the next run uses it."
  else
    kc -n "$BK_NAMESPACE" create secret generic "$BK_SECRET" "${args[@]}" >/dev/null
    echo "Created secret '$BK_SECRET' in namespace '$BK_NAMESPACE'."
  fi
  rm -rf "$dir"
  keys="$(secret_keys "$BK_SECRET")" || exit 1
  echo "Keys present (values not shown): $(printf '%s' "$keys" | tr '\n' ' ')"
}

# --- template / deploy ----------------------------------------------------------

cmd_template() {
  local mode=placeholders
  make_work_dir
  if [ -n "${OCI_BACKUP_R2_BUCKET:-}${OCI_BACKUP_AGE_RECIPIENT:-}" ]; then mode=inputs; fi
  render "$BK_WORK_DIR/neon-backup.yaml" "$mode"
  cat "$BK_WORK_DIR/neon-backup.yaml"
}

cmd_deploy() {
  local rendered
  make_work_dir
  rendered="$BK_WORK_DIR/neon-backup.yaml"
  render "$rendered" inputs
  cluster_login || exit 1
  require_secret_keys "run make oci-secrets first." "$BK_DB_SECRET" "$OCI_DB_SECRET_KEY"
  require_secret_keys "run make oci-backup-secret first." "$BK_SECRET" "$BK_KEY_ID" "$BK_KEY_SECRET"
  kc apply -f "$rendered" >/dev/null
  echo "Applied cronjob/$BK_CRONJOB in namespace $BK_NAMESPACE (nightly, 03:17 UTC)."
  echo "Bucket: ${OCI_BACKUP_R2_BUCKET}, prefix ${BK_PREFIX}, endpoint $(r2_endpoint https-or-svc)"
  echo "First run now: make oci-backup-run"
}

# --- run / status ---------------------------------------------------------------

cmd_run() {
  local job state="" waited=0
  validate_names
  cluster_login || exit 1
  kc -n "$BK_NAMESPACE" get "cronjob/$BK_CRONJOB" >/dev/null 2>&1 \
    || die "cronjob/$BK_CRONJOB is missing in namespace $BK_NAMESPACE; run make oci-backup-deploy first."
  job="$BK_CRONJOB-manual-$(date -u +%Y%m%d%H%M%S)"
  kc -n "$BK_NAMESPACE" create job "$job" --from="cronjob/$BK_CRONJOB" >/dev/null
  echo "Started job/$job; waiting up to ${BK_RUN_TIMEOUT_SECONDS}s."
  while [ "$waited" -lt "$BK_RUN_TIMEOUT_SECONDS" ]; do
    state="$(kc -n "$BK_NAMESPACE" get "job/$job" \
      -o 'jsonpath={.status.succeeded}/{.status.failed}/{.status.conditions[?(@.type=="Failed")].status}')"
    case "$state" in
      1/*) break ;;
      */*/True) break ;;
    esac
    sleep 5
    waited=$((waited + 5))
  done
  echo "--- job/$job logs ---"
  kc -n "$BK_NAMESPACE" logs "job/$job" --all-containers --prefix 2>&1 | tail -40 || true
  echo "---"
  case "$state" in
    1/*) echo "job/$job succeeded." ;;
    */*/True) die "job/$job failed; the logs above say why." ;;
    *) die "job/$job did not finish in ${BK_RUN_TIMEOUT_SECONDS}s; check make oci-backup-status." ;;
  esac
}

cmd_status() {
  local last
  validate_names
  cluster_login || exit 1
  if ! kc -n "$BK_NAMESPACE" get "cronjob/$BK_CRONJOB" >/dev/null 2>&1; then
    echo "cronjob/$BK_CRONJOB is not deployed in $BK_NAMESPACE. Run make oci-backup-secret, then make oci-backup-deploy."
  else
    echo "CronJob $BK_NAMESPACE/$BK_CRONJOB:"
    kc -n "$BK_NAMESPACE" get "cronjob/$BK_CRONJOB" -o \
      'jsonpath=  schedule:        {.spec.schedule} ({.spec.timeZone}){"\n"}  suspended:       {.spec.suspend}{"\n"}  last scheduled:  {.status.lastScheduleTime}{"\n"}  last successful: {.status.lastSuccessfulTime}{"\n"}'
    echo ""
    echo "Recent Jobs:"
    kc -n "$BK_NAMESPACE" get jobs -l "app.kubernetes.io/name=$BK_CRONJOB" \
      --sort-by=.metadata.creationTimestamp 2>/dev/null || echo "  (none)"
    last="$(kc -n "$BK_NAMESPACE" get jobs -l "app.kubernetes.io/name=$BK_CRONJOB" \
      --sort-by=.metadata.creationTimestamp -o 'jsonpath={.items[-1:].metadata.name}' 2>/dev/null || true)"
    if [ -n "$last" ]; then
      echo ""
      echo "Last lines of job/$last:"
      kc -n "$BK_NAMESPACE" logs "job/$last" --all-containers --tail=5 2>&1 || echo "  (logs gone with the pod)"
    fi
  fi
  echo ""
  local keys
  keys="$(secret_keys "$BK_SECRET")" || exit 1
  if [ -n "$keys" ]; then
    echo "Secret '$BK_SECRET' keys (values not shown): $(printf '%s' "$keys" | tr '\n' ' ')"
  else
    echo "Secret '$BK_SECRET' is missing."
  fi
}

# --- restore drill --------------------------------------------------------------

# The drill restores only into a container it starts itself, with no network,
# on this machine's Docker. A DOCKER_HOST or context that points anywhere else
# could be a shared or production host, so it is refused before anything is
# downloaded or decrypted. Nothing here calls kubectl, and no database URL is
# taken from the environment.
#
# Which endpoint docker uses depends on how DOCKER_HOST, DOCKER_CONTEXT and the
# current context combine, so every one that is set must be local: DOCKER_HOST
# itself, and the context named by DOCKER_CONTEXT (or the current one).
require_local_docker() {
  local endpoints=() host
  if [ -n "${DOCKER_HOST:-}" ]; then endpoints+=("$DOCKER_HOST"); fi
  host="$(docker context inspect --format '{{.Endpoints.docker.Host}}' ${DOCKER_CONTEXT:+"$DOCKER_CONTEXT"} 2>/dev/null)" \
    || die "cannot read docker context '${DOCKER_CONTEXT:-current}'; is docker installed?"
  endpoints+=("$host")
  for host in "${endpoints[@]}"; do
    case "$host" in
      unix://*|npipe://*) ;;
      tcp://127.0.0.1:*|tcp://localhost:*|"tcp://[::1]:"*) ;;
      *) die "the drill restores only into a local throwaway container, but docker targets '$host'; nothing was downloaded." ;;
    esac
  done
}

# Usage: read_secret <reference> <what>
read_secret() {
  [[ "$1" =~ ^(op://[A-Za-z0-9._-]+/[A-Za-z0-9._-]+/[A-Za-z0-9._/-]+|bw://[^[:space:]]+/[^[:space:]]+)$ ]] \
    || die "$2 must be an op://vault/item/field or bw://item/field reference without spaces, got '$1'"
  bash "$BK_SCRIPT_DIR/read-secret.sh" "$1" || die "cannot read $2"
}

# Usage: decrypt | <command>
# age reads the identity from a pipe the shell holds, so the key never reaches
# argv or a file.
decrypt() {
  age --decrypt --identity <(printf '%s\n' "$BK_IDENTITY") "$BK_DUMP_FILE"
}

# Usage: in_drill_db <psql args>...
in_drill_db() {
  docker run --rm -i --network "container:$BK_DRILL_CONTAINER" "$(pg_image)" \
    psql -X -v ON_ERROR_STOP=1 -h 127.0.0.1 -U postgres -d drill "$@"
}

ROW_COUNTS_SQL="SELECT format('%I.%I', table_schema, table_name) AS table_name,
  (xpath('/row/n/text()', query_to_xml(format('SELECT count(*) AS n FROM %I.%I',
    table_schema, table_name), false, true, '')))[1]::text::bigint AS row_count
FROM information_schema.tables
WHERE table_type = 'BASE TABLE' AND table_schema NOT IN ('pg_catalog', 'information_schema')
ORDER BY 1"

cmd_restore_drill() {
  local endpoint object toc dumped_from dumped_by dbname major server_image
  local t_start t_download t_restore applied expected missing i
  require_cli docker || exit 1
  require_local_docker
  require_cli age || exit 1
  require_cli rclone || exit 1
  require_inputs OCI_BACKUP_R2_BUCKET OCI_BACKUP_OP_AGE_KEY OCI_BACKUP_OP_R2_READ_ITEM
  case " $OCI_BACKUP_OP_AGE_KEY $OCI_BACKUP_OP_R2_READ_ITEM" in
    *" bw://"*) require_cli bw || exit 1; require_cli jq || exit 1 ;;
  esac
  case " $OCI_BACKUP_OP_AGE_KEY $OCI_BACKUP_OP_R2_READ_ITEM" in
    *" op://"*) require_cli op || exit 1 ;;
  esac
  validate_bucket "$OCI_BACKUP_R2_BUCKET"
  endpoint="$(r2_endpoint https-or-loopback)"
  make_work_dir
  t_start=$SECONDS

  echo "== 1/4 download (bucket $OCI_BACKUP_R2_BUCKET, prefix $BK_PREFIX)"
  export RCLONE_CONFIG=/dev/null RCLONE_CONFIG_DRILL_TYPE=s3 RCLONE_CONFIG_DRILL_PROVIDER=Cloudflare
  export RCLONE_CONFIG_DRILL_ENDPOINT="$endpoint"
  # Exported for rclone alone, which reads them from its environment; read
  # from the password manager, never typed or passed as arguments.
  RCLONE_CONFIG_DRILL_ACCESS_KEY_ID="$(read_secret "$OCI_BACKUP_OP_R2_READ_ITEM/$BK_KEY_ID" "the R2 read key ID")"
  RCLONE_CONFIG_DRILL_SECRET_ACCESS_KEY="$(read_secret "$OCI_BACKUP_OP_R2_READ_ITEM/$BK_KEY_SECRET" "the R2 read secret")"
  export RCLONE_CONFIG_DRILL_ACCESS_KEY_ID RCLONE_CONFIG_DRILL_SECRET_ACCESS_KEY
  object="${OCI_BACKUP_DRILL_OBJECT:-}"
  if [ -z "$object" ]; then
    object="$(rclone lsf --files-only "drill:$OCI_BACKUP_R2_BUCKET/$BK_PREFIX" \
      | grep -E "$BK_OBJECT_RE" | sort | tail -1 || true)"
    [ -n "$object" ] || die "no dump under $BK_PREFIX in bucket $OCI_BACKUP_R2_BUCKET"
  fi
  [[ "$object" =~ $BK_OBJECT_RE ]] || die "OCI_BACKUP_DRILL_OBJECT must look like neon-YYYYMMDDTHHMMSSZ.pgdump.age, got '$object'"
  BK_DUMP_FILE="$BK_WORK_DIR/$object"
  rclone copyto "drill:$OCI_BACKUP_R2_BUCKET/$BK_PREFIX$object" "$BK_DUMP_FILE"
  unset RCLONE_CONFIG_DRILL_ACCESS_KEY_ID RCLONE_CONFIG_DRILL_SECRET_ACCESS_KEY
  echo "   $BK_PREFIX$object, $(wc -c <"$BK_DUMP_FILE" | tr -d ' ') bytes"
  t_download=$SECONDS

  echo "== 2/4 decrypt and read the archive header"
  BK_IDENTITY="$(read_secret "$OCI_BACKUP_OP_AGE_KEY" "the age identity")"
  [[ "$BK_IDENTITY" == AGE-SECRET-KEY-* ]] || die "the age identity does not start with AGE-SECRET-KEY-"
  toc="$BK_WORK_DIR/toc.txt"
  # The container takes the whole archive before pg_restore reads its header:
  # `pg_restore --list` stops after the table of contents, and on a large dump
  # that would close the pipe on age mid-stream and fail a good backup.
  # shellcheck disable=SC2016 # expanded by the container's shell
  decrypt | docker run --rm -i --network none "$(pg_image)" \
      sh -c 'cat >/tmp/archive && pg_restore --list /tmp/archive' >"$toc" \
    || die "cannot decrypt or read $object"
  dumped_from="$(sed -n 's/^;[[:space:]]*Dumped from database version: //p' "$toc")"
  dumped_by="$(sed -n 's/^;[[:space:]]*Dumped by pg_dump version: //p' "$toc")"
  dbname="$(sed -n 's/^;[[:space:]]*dbname: //p' "$toc")"
  echo "   database $dbname, server $dumped_from, pg_dump $dumped_by"
  major="${dumped_from%%.*}"
  [[ "$major" =~ ^[0-9]+$ ]] || die "cannot read the server version from the archive header"
  # pg_restore from the pinned image writes SQL (SET transaction_timeout, for
  # one) that a Postgres 16 or older server rejects, and --exit-on-error stops
  # there.
  if [ "$major" -lt "$BK_DRILL_MIN_MAJOR" ]; then
    die "the dump comes from Postgres $major; the drill restores dumps from Postgres $BK_DRILL_MIN_MAJOR or newer and does not support older ones. Only a pg_restore at least as new as the pg_dump that wrote the archive can read it, so an older pg_restore is not an option; upgrade the Neon project to Postgres $BK_DRILL_MIN_MAJOR or newer."
  fi
  server_image="$(pg_image)"
  if [ "$major" != "$(pg_image_major)" ]; then
    server_image="docker.io/library/postgres:${major}-alpine"
    echo "   Neon runs Postgres $major, the pinned image $(pg_image_major): the server is $server_image (by tag)."
  fi

  echo "== 3/4 restore into a throwaway local Postgres $major"
  BK_DRILL_CONTAINER="neon-restore-drill-$$"
  docker run -d --name "$BK_DRILL_CONTAINER" --network none \
    -e POSTGRES_HOST_AUTH_METHOD=trust -e POSTGRES_DB=drill "$server_image" >/dev/null
  for i in $(seq 1 60); do
    if docker exec "$BK_DRILL_CONTAINER" pg_isready -q -h 127.0.0.1 -U postgres -d drill 2>/dev/null; then break; fi
    [ "$i" -lt 60 ] || die "the drill Postgres did not start in 60s"
    sleep 1
  done
  # --no-owner/--no-privileges: Neon's roles do not exist here, nor in a new
  # Neon project. --exit-on-error: a partial restore fails the drill.
  decrypt | docker run --rm -i --network "container:$BK_DRILL_CONTAINER" "$(pg_image)" \
    pg_restore --no-owner --no-privileges --exit-on-error -h 127.0.0.1 -U postgres -d drill \
    || die "pg_restore failed"
  t_restore=$SECONDS

  echo "== 4/4 sanity queries"
  echo "Rows per table:"
  in_drill_db -P pager=off -c "$ROW_COUNTS_SQL"
  echo "Applied migrations:"
  in_drill_db -P pager=off -c "SELECT name, applied_at FROM _migrations ORDER BY name" \
    || die "no _migrations table: this is not a restored app database"
  applied="$(in_drill_db -At -c "SELECT name FROM _migrations ORDER BY name")"
  expected="$(find "$BK_MIGRATIONS_DIR" -maxdepth 1 -name '*.sql' -exec basename {} \; | sort)"
  missing="$(comm -13 <(printf '%s\n' "$applied") <(printf '%s\n' "$expected") | tr '\n' ' ')"
  if [ -n "${missing// /}" ]; then
    echo "Not in this dump, applied by the backend at its next start: $missing"
  else
    echo "Every migration in this checkout is applied."
  fi

  echo ""
  echo "Drill passed: $BK_PREFIX$object restored into a local container, never production."
  echo "Time taken: download $((t_download - t_start))s, decrypt+restore $((t_restore - t_download))s, total $((SECONDS - t_start))s."
}

main() {
  case "${1:-}" in
    secret) cmd_secret ;;
    deploy) cmd_deploy ;;
    template) cmd_template ;;
    run) cmd_run ;;
    status) cmd_status ;;
    restore-drill) cmd_restore_drill ;;
    *) die "usage: $0 secret|deploy|template|run|status|restore-drill" ;;
  esac
}

main "$@"
