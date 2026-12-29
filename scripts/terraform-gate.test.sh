#!/usr/bin/env bash
# Regression locks for the credential-free `terraform-validate` CI job and the
# infra/oci/ free-tier root it guards.
#
# The job is only useful if three properties hold, and all three are easy to
# break with a well-meaning edit:
#
#   1. ci-gate counts its result. ci-gate is the *only* status check the
#      branch ruleset requires, so a job missing from that aggregation is a
#      job nobody has to pass.
#   2. It stays credential-free. The moment it grows a `secrets.` reference it
#      can no longer run on fork PRs, and it acquires a blast radius that a
#      fmt/validate/test job has no business having.
#   3. infra/oci/traefik-config.yaml stays a single shared file. cloud-init
#      and the oci-shape-e2e job must consume the same bytes; a private copy
#      would green-light a Traefik config the box never runs.
#
# The same three properties are asserted for `oci-shape-e2e`, the companion
# job that boots real k3s on a free arm64 runner and exercises the deployment
# shape statically-checked Terraform cannot reach.
#
# shellcheck disable=SC2016
# Every single-quoted string below is a literal to search for in another file,
# not a shell expression: `${{ needs... }}`, `$(date +%F)` and `$(OWNER_ALIAS)`
# are the exact bytes the workflow, the runbook and the makefile must contain.
# Expanding any of them here would assert on this script's environment instead
# of on the file under test, which is the one thing these checks must not do.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
WORKFLOW="$ROOT_DIR/.github/workflows/ci.yml"
GITIGNORE="$ROOT_DIR/.gitignore"
COMPUTE_TF="$ROOT_DIR/infra/oci/compute.tf"
TRAEFIK_CONFIG="$ROOT_DIR/infra/oci/traefik-config.yaml"
OCI_MAKEFILE="$ROOT_DIR/infra/oci/Makefile"
OCI_OUTPUTS="$ROOT_DIR/infra/oci/outputs.tf"

fail() {
  echo "FAIL: $*" >&2
  exit 1
}

assert_contains() {
  local expected=$1 file=$2
  grep -Fq -- "$expected" "$file" ||
    fail "expected '$expected' in $file"
}

assert_matches() {
  local pattern=$1 file=$2
  grep -Eq -- "$pattern" "$file" ||
    fail "expected /$pattern/ in $file"
}

assert_not_contains() {
  local unexpected=$1 file=$2
  if grep -Fq -- "$unexpected" "$file"; then
    fail "did not expect '$unexpected' in $file"
  fi
}

# Extract a single top-level job block from ci.yml so the assertions below
# cannot be satisfied by an unrelated job elsewhere in the file.
job_block() {
  local job=$1
  awk -v job="  ${job}:" '
    $0 == job { inblock = 1; next }
    inblock && /^  [A-Za-z0-9_-]+:[[:space:]]*$/ { inblock = 0 }
    inblock { print }
  ' "$WORKFLOW"
}

TERRAFORM_JOB="$(job_block terraform-validate)"
[ -n "$TERRAFORM_JOB" ] || fail "terraform-validate job not found in $WORKFLOW"

SHAPE_JOB="$(job_block oci-shape-e2e)"
[ -n "$SHAPE_JOB" ] || fail "oci-shape-e2e job not found in $WORKFLOW"

JOB_FILE="$(mktemp)"
# Both temp files are declared here so the one trap names both. A trailing
# `rm` after the last assertion would only run on a passing run, and the run
# that leaks is the failing one -- which is exactly when someone is iterating.
K8S_API_FILE="$(mktemp)"
SHAPE_FILE="$(mktemp)"
# Section 11 runs the make targets for real against a recording `terraform`
# stub; both the stub directory and its log belong to the same trap.
TERRAFORM_STUB_DIR="$(mktemp -d)"
TERRAFORM_ARGV_FILE="$(mktemp)"
# Section 15 asserts the two backend credentials reach terraform's
# *environment* rather than a command line, so the stub records that too.
TERRAFORM_ENV_FILE="$(mktemp)"
# Section 19 reads the jobs that run this very script, so it needs their
# blocks on disk too; declared here so the one trap names them.
SHELL_CALLER_FILE="$(mktemp)"
OCI_MAKE_DIR=""
trap 'rm -f "$JOB_FILE" "$K8S_API_FILE" "$SHAPE_FILE" "$TERRAFORM_ARGV_FILE" \
      "$TERRAFORM_ENV_FILE" "$SHELL_CALLER_FILE"; \
      rm -rf "$TERRAFORM_STUB_DIR" ${OCI_MAKE_DIR:+"$OCI_MAKE_DIR"}' EXIT
printf '%s\n' "$TERRAFORM_JOB" > "$JOB_FILE"
printf '%s\n' "$SHAPE_JOB" > "$SHAPE_FILE"

# --- 1. ci-gate must count the result -------------------------------------
assert_contains "  terraform-validate:" "$WORKFLOW"
assert_contains "      - terraform-validate" "$WORKFLOW"
assert_contains 'TERRAFORM_RESULT: ${{ needs.terraform-validate.result }}' \
  "$WORKFLOW"
assert_contains '"terraform-validate:${TERRAFORM_RESULT}"' "$WORKFLOW"

# --- 2. the job must stay credential-free ---------------------------------
assert_not_contains 'secrets.' "$JOB_FILE"
assert_not_contains 'environment:' "$JOB_FILE"
assert_not_contains 'azure/login' "$JOB_FILE"
# No apply path. Provisioning the box is a manual, operator-run step; wiring
# it here would mean storing a tenancy-wide API signing key as a repo secret.
assert_not_contains 'terraform apply' "$JOB_FILE"
assert_not_contains 'terraform destroy' "$JOB_FILE"
# -backend=false is what keeps the unit runs off the real OCI state bucket.
assert_contains 'terraform init -backend=false -input=false' "$JOB_FILE"

# Same reason the oci-shape-e2e block is checked for this below, and the same
# reason the shell-suite callers are in section 19: this job runs PR-controlled
# code -- the PR's own *.tftest.hcl under `terraform test`, and the PR's
# cloud-init.yaml.tftpl rendered through `terraform console` -- so a
# GITHUB_TOKEN persisted into .git/config by the default checkout is readable
# by it. The three assertions above reject the credentials a job asks for;
# this one rejects the credential it gets by saying nothing.
assert_contains 'actions/checkout@' "$JOB_FILE"
grep -Fq 'persist-credentials: false' "$JOB_FILE" ||
  fail "terraform-validate runs PR-authored terraform tests and renders the \
PR's cloud-init with the default checkout, so its GITHUB_TOKEN sits in \
.git/config where that code can read it; set persist-credentials: false on \
its checkout"

# --- 3. both roots are actually covered -----------------------------------
# infra/tests/*.tftest.hcl was run by no workflow before this job existed.
# Anchored: a substring match for 'working-directory: infra' is also satisfied
# by 'working-directory: infra/oci', so the plain form would let the Azure root
# fall out of the job while the test stayed green.
assert_matches '^[[:space:]]*working-directory: infra$' "$JOB_FILE"
assert_matches '^[[:space:]]*working-directory: infra/oci$' "$JOB_FILE"
assert_contains 'terraform -chdir=infra fmt -check -recursive' "$JOB_FILE"

# --- 4. action pinned by SHA, wrapper off ---------------------------------
# terraform_wrapper: true would wrap stdout in a GitHub Actions output block
# and corrupt the `terraform console` render the next step parses.
assert_contains \
  'hashicorp/setup-terraform@dfe3c3f87815947d99a8997f908cb6525fc44e9e' \
  "$JOB_FILE"
assert_contains 'terraform_wrapper: false' "$JOB_FILE"

# --- 5. the rendered bootstrap script is linted, not the template ---------
# Linting cloud-init.yaml.tftpl directly would lint Terraform directives, not
# shell. Going through local.cloud_init is what makes bash -n and shellcheck
# meaningful.
assert_contains 'local.cloud_init' "$JOB_FILE"
assert_contains 'yamldecode' "$JOB_FILE"
assert_contains 'shellcheck' "$JOB_FILE"
assert_contains 'bash -n' "$JOB_FILE"
# Rendering with -var-file is what makes terraform.tfvars.example a tested
# artefact rather than a comment: this step is the only thing anywhere that
# feeds the documented example through the variable validations. Tightening
# ssh_public_key broke the example and this step is what reported it. Switch
# the render to inline -var flags and the example silently stops being checked.
assert_contains '-var-file=terraform.tfvars.example' "$JOB_FILE"
# ...and an empty render must fail the job rather than lint an empty file:
# linting zero bytes reports SC2148 and nothing else, which reads as a finding
# about the template instead of as the broken extraction it actually is.
assert_contains 'Rendered bootstrap script is empty' "$JOB_FILE"

# --- 6. the shared Traefik config contract --------------------------------
[ -f "$TRAEFIK_CONFIG" ] || fail "missing $TRAEFIK_CONFIG"
assert_contains 'traefik-config.yaml' "$COMPUTE_TF"
assert_contains 'ACME_EMAIL_PLACEHOLDER' "$COMPUTE_TF"
assert_contains 'ACME_EMAIL_PLACEHOLDER' "$TRAEFIK_CONFIG"
# The three bugs found on the aarch64 dry-run VM, locked here as well as in
# infra/oci/tests/traefik_config.tftest.hcl.
assert_contains 'updateStrategy:' "$TRAEFIK_CONFIG"
assert_contains 'type: Recreate' "$TRAEFIK_CONFIG"
assert_contains 'redirections:' "$TRAEFIK_CONFIG"
# Chart v39+ nests entrypoint HTTP options under `http:`; the pre-v39
# `ports.web.redirections` is silently ignored by the schema-less k3s chart.
if grep -Eq '^ {8}redirections:' "$TRAEFIK_CONFIG"; then
  fail "redirections must sit under ports.web.http (chart v39+), not ports.web"
fi
assert_contains 'hostNetwork: true' "$TRAEFIK_CONFIG"
# Anchored, because the file's own comments name both forbidden keys.
if grep -Eq '^[[:space:]]*redirectTo:' "$TRAEFIK_CONFIG"; then
  fail "redirectTo was removed in Traefik chart v34; use redirections"
fi
if grep -Eq '^[[:space:]]*strategy:' "$TRAEFIK_CONFIG"; then
  fail "the chart reads .Values.updateStrategy; deployment.strategy is ignored"
fi

# --- 7. OCI state and local overrides stay out of git ---------------------
# .gitignore's terraform block hardcodes one directory level, so infra/oci/
# needs its own entries or a tfstate can be committed by accident.
assert_contains 'infra/oci/.terraform/' "$GITIGNORE"
assert_contains 'infra/oci/*.tfstate*' "$GITIGNORE"
assert_contains 'infra/oci/terraform.tfvars' "$GITIGNORE"
assert_contains 'infra/oci/*_override.tf' "$GITIGNORE"

# --- 8. The destroy guard and the operator-facing strings -----------------
# These three are shell-level: terraform never sees a malformed make
# invocation, and it cannot tell a working runbook line from a broken one.

# terraform accepts both -auto-approve and -auto-approve=true. The original
# guard matched on a trailing space, so the assignment form walked straight
# past the confirmation on a destroy.
assert_matches '\*" -auto-approve"\*' "$OCI_MAKEFILE"
if grep -Eq '\*" -auto-approve "\*' "$OCI_MAKEFILE"; then
  fail "the -auto-approve guard requires a trailing space, so -auto-approve=true bypasses it"
fi

# TF_VAR_FLAGS expands into an unquoted shell command line, so an OWNER_ALIAS
# containing a semicolon would run a second command and one containing a space
# would split into two terraform arguments. Asserted on the emitted recipe
# rather than on the makefile text: the quoting has already survived one
# rename (OWNER_ALIAS -> OWNER_ALIAS_RAW, when the guard moved to parse time),
# and a grep for the old spelling would have failed on a correct makefile
# while a grep for the new one proves nothing about what the shell receives.
plan_recipe="$(
  make -C "$ROOT_DIR/infra/oci" -n plan OWNER_ALIAS=jdoe 2>/dev/null |
    grep -F 'terraform plan' || true
)"
case "$plan_recipe" in
*"owner_alias='jdoe'"*) ;;
*) fail "oci-infra-plan emits [$plan_recipe]; owner_alias must reach terraform single-quoted" ;;
esac

# ...but quoting alone is not the guarantee, which is why this one is executed
# rather than grepped. Single quotes do not escape an embedded apostrophe: the
# payload below closes the quote the recipe just opened and runs while the shell
# is still assembling terraform's argv, long before any terraform validation.
# A string assertion approved exactly that Makefile, so the lock has to be
# behavioural. `-n` and the `help` target keep this free of terraform.
owner_alias_is_refused() {
  local payload=$1 label=$2
  if make -C "$ROOT_DIR/infra/oci" -n help OWNER_ALIAS="$payload" \
    >/dev/null 2>&1; then
    fail "infra/oci/Makefile accepted a $label OWNER_ALIAS"
  fi
}

owner_alias_is_refused "x'; touch /tmp/pwned; echo '" "quote-closing"
owner_alias_is_refused 'x; id' "command-separating"
owner_alias_is_refused 'x y' "argument-splitting"
owner_alias_is_refused 'x`id`' "backquoted"
owner_alias_is_refused 'x&&id' "and-listed"

# The guard has to stay narrow enough to pass the value an operator really uses,
# or it would be discovered by breaking a release rather than by this test.
make -C "$ROOT_DIR/infra/oci" -n help OWNER_ALIAS=aaffinit >/dev/null 2>&1 ||
  fail "infra/oci/Makefile rejected a well-formed OWNER_ALIAS"
make -C "$ROOT_DIR/infra/oci" -n help >/dev/null 2>&1 ||
  fail "infra/oci/Makefile failed with no OWNER_ALIAS set"

# Terraform only escapes %{, so a bare %% survives into the rendered output and
# the shell then prints a literal %F. The state-backup line is the one an
# operator copy-pastes mid-incident, which is the worst time to hand them a
# file called backup-%F.tfstate.
assert_contains 'backup-$(date +%F).tfstate' "$OCI_OUTPUTS"
assert_not_contains 'date +%%F' "$OCI_OUTPUTS"

# Same class: README.md's workflow cds into infra/oci before running any of
# these, so a `-C infra/oci` in an output resolves to infra/oci/infra/oci for
# the one reader guaranteed to copy the line verbatim. The bare target is
# defined in both makefiles and works from either directory.
assert_contains 'make oci-kubeconfig' "$OCI_OUTPUTS"
assert_not_contains 'make -C infra/oci' "$OCI_OUTPUTS"

# --- 9. the documented test-case count is the real one --------------------
# README.md's CI table states how much the credential-free job covers. That
# number was written once and was wrong by half within two review rounds,
# which is the failure mode of every hand-maintained count: nothing reads it,
# so nothing contradicts it. Deriving it here makes the next stale edit fail.
#
# What is counted is `run` blocks, which is what `terraform test` reports as
# passed/failed. The table used to call them assertions; it is not the same
# number -- a single run carries up to five `assert` blocks -- and calling
# them assertions undersold the coverage by roughly a factor of two while
# reading as if it were precise.
OCI_TESTS_DIR="$ROOT_DIR/infra/oci/tests"
OCI_README="$ROOT_DIR/infra/oci/README.md"

actual_runs="$(cat "$OCI_TESTS_DIR"/*.tftest.hcl | grep -c '^run "')"
documented_runs="$(
  grep -oE '\| [0-9]+ test cases, all on `mock_provider` \|' "$OCI_README" |
    grep -oE '[0-9]+'
)"

[ -n "$documented_runs" ] ||
  fail "could not find the test-case count in $OCI_README"

if [ "$actual_runs" != "$documented_runs" ]; then
  fail "$OCI_README documents $documented_runs test cases; $OCI_TESTS_DIR has $actual_runs"
fi

# --- 10. the 6443 promise carries its own scope ---------------------------
# k8s_api_allowed_cidrs defaults to empty and its description tells the reader
# the Kubernetes API is closed. That is true of the NSG and false of the node:
# an NSG filters traffic crossing the VNIC, pod-to-host traffic never crosses
# one, and cloud-init deliberately flushes the host INPUT chain -- so any
# workload on this cluster can reach 6443 on the node address with the variable
# at its default.
#
# The caveat is not decoration. Unqualified, that description is the sentence
# an operator would rely on when deciding a hostile pod is contained, and the
# answer would be wrong. Terraform has no way to check prose, so this is where
# it is held, next to the other strings in section 8 that nothing else reads.
#
# Scoped to the variable's own block: the same words elsewhere in the file
# would not be the promise being qualified.
OCI_VARIABLES="$ROOT_DIR/infra/oci/variables.tf"

K8S_API_BLOCK="$(
  awk '
    /^variable "k8s_api_allowed_cidrs" \{/ { inblock = 1 }
    inblock { print }
    inblock && /^\}/ { exit }
  ' "$OCI_VARIABLES"
)"
[ -n "$K8S_API_BLOCK" ] ||
  fail "variable \"k8s_api_allowed_cidrs\" not found in $OCI_VARIABLES"

printf '%s\n' "$K8S_API_BLOCK" > "$K8S_API_FILE"

# The distinction itself, and the two facts that make it true -- the host chain
# that cloud-init flushes, and the in-cluster path that makes closing it
# pointless. Losing either one turns the caveat back into a vague hedge.
#
# Matched on one line of the heredoc rather than the whole sentence: the
# description is hard-wrapped, so "not closed absolutely" never appears as
# contiguous bytes and an assertion on it would fail against correct text.
assert_contains 'empty means closed *to the internet*' "$K8S_API_FILE"
assert_contains 'cloud-init.yaml.tftpl' "$K8S_API_FILE"
assert_contains 'kubernetes.default.svc' "$K8S_API_FILE"

# --- 11. the state-key guards fail closed ---------------------------------
# The object key is derived from OWNER_ALIAS and recorded by `init` into
# .terraform/, where every later target reads it back. An earlier revision
# fell back to a shared sre-simulator-free.tfstate when the alias was unset,
# so two operators who each omitted it landed on one state object and the
# second apply proposed destroying the first one's box.
#
# Executed, not grepped, for two reasons. `make -n` cannot see these guards at
# all -- they live inside the recipe, which -n prints rather than runs -- and
# the property worth locking is not the exit code but that terraform is never
# *reached* with a key nobody chose. A recording stub on PATH answers that
# directly and keeps the section free of a real terraform.
# Section 20 drives the state-backup and migration recipes, which read state
# back from terraform, so the stub can also answer `state pull` from a fixture
# (STUB_STATE_FILE; STUB_READBACK_FILE instead for every pull after the first,
# tracked in STUB_PULL_SEEN), fail it (STUB_PULL_FAIL), and exit with a chosen
# code from `plan -detailed-exitcode` (STUB_PLAN_EXIT), or fail `init`
# (STUB_INIT_FAIL). Unset, it records and exits 0 as it always did.
cat > "$TERRAFORM_STUB_DIR/terraform" <<STUB
#!/usr/bin/env bash
printf '%s\n' "\$*" >> "$TERRAFORM_ARGV_FILE"
printf 'AWS_ACCESS_KEY_ID=%s\nAWS_SECRET_ACCESS_KEY=%s\n' \
  "\${AWS_ACCESS_KEY_ID-}" "\${AWS_SECRET_ACCESS_KEY-}" >> "$TERRAFORM_ENV_FILE"
case "\$*" in
  "state pull")
    [ -z "\${STUB_PULL_FAIL-}" ] || exit 1
    if [ -n "\${STUB_READBACK_FILE-}" ] && [ -e "\${STUB_PULL_SEEN-}" ]; then
      cat "\$STUB_READBACK_FILE"
    elif [ -n "\${STUB_STATE_FILE-}" ]; then
      cat "\$STUB_STATE_FILE"
      [ -z "\${STUB_PULL_SEEN-}" ] || : > "\$STUB_PULL_SEEN"
    fi ;;
  plan*-detailed-exitcode*) exit "\${STUB_PLAN_EXIT:-0}" ;;
  init*) [ -z "\${STUB_INIT_FAIL-}" ] || exit 1 ;;
esac
STUB
chmod +x "$TERRAFORM_STUB_DIR/terraform"

# The makefile is copied out and run from a scratch directory, not in place.
# A developer running this on their own machine may have a real
# .oci-backend.env beside it -- and, since the guard added below reads
# .terraform/terraform.tfstate, a real initialized backend too. Neither may
# decide whether this section passes, and section 12 has to plant that file.
# The copy is taken fresh from the file under test on every run.
OCI_MAKE_DIR="$(mktemp -d)"
cp "$ROOT_DIR/infra/oci/Makefile" "$OCI_MAKE_DIR/Makefile"

oci_make_run() {
  : > "$TERRAFORM_ARGV_FILE"
  PATH="$TERRAFORM_STUB_DIR:$PATH" make -C "$OCI_MAKE_DIR" \
    OCI_BACKEND_ENV_FILE=/dev/null "$@" >/dev/null 2>&1
}

if oci_make_run init OCI_STATE_BUCKET=b OCI_STATE_NAMESPACE=n; then
  fail "oci-infra-init succeeded with no OWNER_ALIAS"
fi
if [ -s "$TERRAFORM_ARGV_FILE" ]; then
  fail "oci-infra-init reached terraform with no OWNER_ALIAS: $(cat "$TERRAFORM_ARGV_FILE")"
fi

if oci_make_run plan; then
  fail "oci-infra-plan succeeded with no OWNER_ALIAS"
fi
if [ -s "$TERRAFORM_ARGV_FILE" ]; then
  fail "oci-infra-plan reached terraform with no OWNER_ALIAS: $(cat "$TERRAFORM_ARGV_FILE")"
fi

# The happy paths, which are what keep the guards from being discovered by
# breaking a bring-up. Each also asserts terraform was reached -- without that
# the two refusals above could pass for any unrelated make failure.
if ! oci_make_run init OWNER_ALIAS=jdoe \
  OCI_STATE_BUCKET=b OCI_STATE_NAMESPACE=n; then
  fail "oci-infra-init refused a well-formed OWNER_ALIAS"
fi
if ! grep -Fq 'key=jdoe-free-sre-simulator.tfstate' "$TERRAFORM_ARGV_FILE"; then
  fail "oci-infra-init passed [$(cat "$TERRAFORM_ARGV_FILE")]; the key must carry the alias"
fi

if ! oci_make_run plan OWNER_ALIAS=jdoe; then
  fail "oci-infra-plan refused a well-formed OWNER_ALIAS"
fi
if ! grep -Fq -- '-out=tfplan' "$TERRAFORM_ARGV_FILE"; then
  fail "oci-infra-plan did not reach terraform with a well-formed OWNER_ALIAS"
fi
if grep -Fq -- '-replace=' "$TERRAFORM_ARGV_FILE"; then
  fail "oci-infra-plan planned a replacement: $(cat "$TERRAFORM_ARGV_FILE")"
fi

# oci-infra-rebuild is the only way the instance is rebuilt, since compute.tf
# ignores metadata drift. It is oci-infra-plan plus one -replace, so it must
# refuse a missing alias the same way, and reach terraform with the alias and
# the saved plan oci-infra-apply expects.
if oci_make_run rebuild; then
  fail "oci-infra-rebuild succeeded with no OWNER_ALIAS"
fi
if [ -s "$TERRAFORM_ARGV_FILE" ]; then
  fail "oci-infra-rebuild reached terraform with no OWNER_ALIAS: $(cat "$TERRAFORM_ARGV_FILE")"
fi
if ! oci_make_run rebuild OWNER_ALIAS=jdoe; then
  fail "oci-infra-rebuild refused a well-formed OWNER_ALIAS"
fi
case "$(cat "$TERRAFORM_ARGV_FILE")" in
"plan -var owner_alias=jdoe -replace=oci_core_instance.k3s -out=tfplan") ;;
*) fail "oci-infra-rebuild passed [$(cat "$TERRAFORM_ARGV_FILE")]; expected the instance -replace and -out=tfplan" ;;
esac

# TF_PLAN_REPLACE lands unquoted in terraform's argv, so the command line must
# not be able to set it on either target.
if ! oci_make_run plan OWNER_ALIAS=jdoe TF_PLAN_REPLACE=-destroy; then
  fail "oci-infra-plan refused a command-line TF_PLAN_REPLACE instead of ignoring it"
fi
if grep -Fq -- '-destroy' "$TERRAFORM_ARGV_FILE"; then
  fail "a command-line TF_PLAN_REPLACE reached terraform: $(cat "$TERRAFORM_ARGV_FILE")"
fi

# Named together, oci-infra-plan would be made once and the rebuild could come out
# as a plain plan, so make must refuse before reaching terraform.
if oci_make_run plan rebuild OWNER_ALIAS=jdoe; then
  fail "oci-infra-plan and oci-infra-rebuild ran together"
fi
if [ -s "$TERRAFORM_ARGV_FILE" ]; then
  fail "oci-infra-plan with oci-infra-rebuild reached terraform: $(cat "$TERRAFORM_ARGV_FILE")"
fi

# The root wrappers start one sub-make per goal, so each sub-make sees a single
# goal and the refusal above never fires; the root Makefile has to refuse too.
# `-n` keeps this free of terraform: the refusal is a parse-time $(error), and
# without it the dry run exits 0, so the exit status and the message both
# decide.
root_both_out="$(
  make -n -C "$ROOT_DIR" oci-infra-rebuild oci-infra-plan OWNER_ALIAS=jdoe \
    OCI_BACKEND_ENV_FILE=/dev/null 2>&1
)" && fail "the root Makefile ran oci-infra-rebuild and oci-infra-plan together"
case "$root_both_out" in
*"each write tfplan"*) ;;
*) fail "the root Makefile refused both plan goals for another reason: $root_both_out" ;;
esac

# infra/oci init-local (what make test-infra runs) is the documented way to validate and run `terraform test`
# with no state at all, so it must stay reachable without an alias -- that is
# what makes the two refusals above a redirection rather than a dead end.
if ! oci_make_run init-local; then
  fail "infra/oci init-local requires an OWNER_ALIAS, but it is the no-state path"
fi

# --- 12. the alias must match the backend init actually recorded ----------
# A non-empty OWNER_ALIAS is a weaker claim than the right one. `init` records
# the state object key in .terraform/terraform.tfstate and every later target
# reads that recording back rather than the flag on the command line, so
# `oci-infra-init OWNER_ALIAS=jdoe` followed by `oci-infra-plan OWNER_ALIAS=alice`
# would plan alice's resources against jdoe's state -- and applying a plan
# computed that way reads as a destroy.
#
# The fixture below is the shape terraform 1.16.3 really writes: captured from
# an actual `terraform init` of the s3 backend (against a stub endpoint), then
# trimmed to the keys this guard reads. Inventing the shape would have tested
# the reader against my own guess -- and the file is where the two halves of
# this check meet.
mkdir -p "$OCI_MAKE_DIR/.terraform"
cat > "$OCI_MAKE_DIR/.terraform/terraform.tfstate" <<'RECORDED'
{
  "version": 3,
  "terraform_version": "1.16.3",
  "backend": {
    "type": "s3",
    "config": {
      "bucket": "tfstate-bucket",
      "key": "jdoe-free-sre-simulator.tfstate",
      "kms_key_id": null,
      "region": "eu-frankfurt-1",
      "sse_customer_key": null,
      "use_path_style": true,
      "workspace_key_prefix": null
    },
    "hash": 2892063586
  }
}
RECORDED

# oci-infra-apply refuses a missing tfplan too, and that refusal would carry this
# assertion on its own: with the state-key guard deleted the target still
# exits non-zero and still never reaches terraform, so the control passed
# against the unfixed makefile -- measured, not supposed. A plan file makes
# the guard the only thing left standing in front of `terraform apply`.
: > "$OCI_MAKE_DIR/tfplan"

for target in plan rebuild apply destroy; do
  if oci_make_run "$target" OWNER_ALIAS=alice CONFIRM_APPLY=alice \
      CONFIRM_DESTROY=alice-free; then
    fail "$target ran with an alias that does not own the initialized state"
  fi
  if [ -s "$TERRAFORM_ARGV_FILE" ]; then
    fail "$target reached terraform against another operator's state: $(cat "$TERRAFORM_ARGV_FILE")"
  fi
done

# The owning alias must still get through, or the guard is just a wall.
if ! oci_make_run plan OWNER_ALIAS=jdoe; then
  fail "oci-infra-plan refused the alias that owns the initialized state"
fi

# An explicit OCI_STATE_KEY used to be the documented way to share one object
# on purpose, and this suite locked that in as a happy path. It was the
# state-owner guard's own bypass: the key matched what init recorded, so the
# comparison passed, while TF_VAR_FLAGS still carried owner_alias=alice -- so
# terraform planned alice's names against jdoe's state, which is the exact
# outcome the guard exists to prevent, reached through the guard. Sharing an
# object is now done by sharing the alias, which is what the plan uses too.
if oci_make_run plan OWNER_ALIAS=alice \
    OCI_STATE_KEY=jdoe-free-sre-simulator.tfstate; then
  fail "oci-infra-plan ran with OCI_STATE_KEY naming another operator's state while owner_alias said alice"
fi
if [ -s "$TERRAFORM_ARGV_FILE" ]; then
  fail "a diverging OCI_STATE_KEY reached terraform: $(cat "$TERRAFORM_ARGV_FILE")"
fi

# Set to exactly what the alias derives, it is redundant rather than unsafe,
# and refusing it would break a caller that spells out what it means. The
# state here belongs to jdoe, so the run must get through on jdoe's own key.
if ! oci_make_run plan OWNER_ALIAS=jdoe \
    OCI_STATE_KEY=jdoe-free-sre-simulator.tfstate; then
  fail "an OCI_STATE_KEY agreeing with OWNER_ALIAS was refused"
fi

# An *empty* OCI_STATE_KEY beside an alias is the bypass, and it is the one
# form `?=` cannot catch: a command-line override fires even when it assigns
# nothing, so the key ends up empty while the alias is set, and every guard
# above that compares the key skips itself on an empty one. Asserted
# behaviourally rather than by grepping for the `$(error ...)`, because the
# question is whether the run reaches terraform, not whether a line exists.
if oci_make_run plan OWNER_ALIAS=alice OCI_STATE_KEY=; then
  fail "oci-infra-plan ran with OCI_STATE_KEY set empty alongside OWNER_ALIAS, which disables the state-owner check"
fi
if [ -s "$TERRAFORM_ARGV_FILE" ]; then
  fail "an empty OCI_STATE_KEY reached terraform: $(cat "$TERRAFORM_ARGV_FILE")"
fi

# OCI_STATE_KEY is read at parse time, and a command-line assignment is a
# recursive variable: the first reference expands it. `$(strip $(OCI_STATE_KEY))`
# inside the old guard was that reference, so the payload ran while make was
# still deciding whether to refuse the value -- the guard then reported the
# expansion's *result* as the key. Measured by the side effect, because an
# exit status cannot tell "refused" from "refused after running it".
INJECT_WITNESS="$OCI_MAKE_DIR/parse-time-injection-witness"
rm -f "$INJECT_WITNESS"
# shellcheck disable=SC2016
if oci_make_run plan OWNER_ALIAS=alice \
    OCI_STATE_KEY='$(shell touch '"$INJECT_WITNESS"')'; then
  fail "oci-infra-plan accepted an OCI_STATE_KEY containing a make function call"
fi
if [ -e "$INJECT_WITNESS" ]; then
  fail "OCI_STATE_KEY was expanded by make before being validated: the \$(shell ...) payload ran"
fi

# And with no alias at all there is nothing to check the key against:
# TF_VAR_FLAGS is empty, so terraform prompts for owner_alias and whatever is
# typed becomes the plan's identity regardless of which key holds the state.
if oci_make_run init OWNER_ALIAS= \
    OCI_STATE_KEY=jdoe-free-sre-simulator.tfstate \
    OCI_STATE_BUCKET=b OCI_STATE_NAMESPACE=n; then
  fail "oci-infra-init accepted an explicit OCI_STATE_KEY with no OWNER_ALIAS to bind it to"
fi

# backend.tf must carry no default key. A static one is what any init that
# does not override it would use -- including the manual path the README
# documents -- so it would reinstate the shared object behind the makefile.
# Read block-scoped: `key` appears in kms_key_id and friends elsewhere.
BACKEND_TF="$ROOT_DIR/infra/oci/backend.tf"
if awk '/backend "s3" \{/,/^  \}/' "$BACKEND_TF" |
    grep -Eq '^[[:space:]]*key[[:space:]]*='; then
  fail "backend.tf declares a default state key; init must require one instead"
fi

# --- 13. The state object is locked, and the checksum switch is exported ---
# Neither is reachable from terraform test: a backend block is not evaluated
# by `terraform test`, and an environment export is not terraform's business
# at all. Both are load-bearing, so they are asserted here or nowhere.

# Concurrent applies against one key are possible by design -- two machines
# driving the same box share an OWNER_ALIAS and therefore one key -- and
# without a lock the later write silently discards the earlier one.
if ! awk '/backend "s3" \{/,/^  \}/' "$BACKEND_TF" |
    grep -Eq '^[[:space:]]*use_lockfile[[:space:]]*=[[:space:]]*true'; then
  fail "backend.tf must set use_lockfile = true; without it two operators sharing OCI_STATE_KEY can apply concurrently and the second write wins silently"
fi

# use_lockfile arrived in Terraform 1.10. A floor below that turns the line
# above into an "Unsupported argument" at init time for anyone on an older
# binary, which is a worse failure than the race it prevents.
assert_contains 'required_version = ">= 1.10"' "$ROOT_DIR/infra/oci/versions.tf"

# infra/oci's `test` target does its own version preflight so the failure names this root
# rather than arriving as terraform's generic version error. Two floors is two
# things to forget: the preflight sat at 1.9 while versions.tf had moved to
# 1.10, so a 1.9 binary passed the friendly check and failed the unfriendly
# one. Derived from versions.tf rather than written twice, because a second
# literal is what drifted in the first place.
REQUIRED_MINOR="$(sed -n 's/.*required_version[[:space:]]*=[[:space:]]*">= 1\.\([0-9]*\)".*/\1/p' \
  "$ROOT_DIR/infra/oci/versions.tf" | head -1)"
if [ -z "$REQUIRED_MINOR" ]; then
  fail "could not read the required_version minor out of infra/oci/versions.tf"
fi
if ! grep -q "MINOR\" -lt $REQUIRED_MINOR" "$OCI_MAKEFILE"; then
  fail "infra/oci test's version preflight does not enforce the 1.$REQUIRED_MINOR floor that versions.tf requires"
fi

# And the prerequisite an operator actually reads before installing anything.
assert_contains "Terraform >= 1.$REQUIRED_MINOR" "$ROOT_DIR/infra/oci/README.md"

# skip_s3_checksum removes the checksum terraform asks for, not the one the
# AWS SDK adds by itself -- measured on 1.16.3, PutObject still carries
# x-amz-checksum-crc32 with the flag set. This export is what removes that
# one, and OCI's S3 shim is the reason to want it gone.
assert_contains 'export AWS_REQUEST_CHECKSUM_CALCULATION' "$OCI_MAKEFILE"

# --- 14. every backend value that reaches a shell is vetted at parse time --
# OWNER_ALIAS was guarded in an earlier round and the state settings beside it
# were not, though they arrive on the same two channels and land in the same
# recipes: terraform's double-quoted -backend-config arguments and the lock
# probe's URL. Both attacks below were reproduced against recipes copied
# verbatim from the makefile before the guard existed.
#
# Executed rather than grepped, for the reason section 8 gives: a string
# assertion had already approved an exploitable makefile. The canary is the
# half that matters -- an exit code alone cannot tell "refused" from "ran the
# payload and then failed for some unrelated reason".
OCI_CANARY="$OCI_MAKE_DIR/pwned"

oci_make_raw() {
  PATH="$TERRAFORM_STUB_DIR:$PATH" make -C "$OCI_MAKE_DIR" "$@" >/dev/null 2>&1
}

backend_value_is_refused() {
  local label=$1
  shift
  rm -f "$OCI_CANARY"
  if oci_make_raw OCI_BACKEND_ENV_FILE=/dev/null "$@"; then
    fail "infra/oci/Makefile accepted $label"
  fi
  if [ -e "$OCI_CANARY" ]; then
    fail "$label executed its payload"
  fi
}

# A command-line assignment is a *recursive* variable, so the first reference
# expands it -- reading the value to check it is already running it. This is
# what $(value ...) throughout the guard is for, and the canary is what proves
# it: the endpoint default references the namespace, so an unguarded makefile
# runs this while composing a URL.
backend_value_is_refused "a \$(shell ...) OCI_STATE_NAMESPACE" \
  "OCI_STATE_NAMESPACE=\$(shell touch $OCI_CANARY)" help
backend_value_is_refused "a \$(shell ...) OCI_STATE_BUCKET" \
  "OCI_STATE_BUCKET=\$(shell touch $OCI_CANARY)" help
backend_value_is_refused "a \$(shell ...) OCI_STATE_REGION" \
  "OCI_STATE_REGION=\$(shell touch $OCI_CANARY)" help
backend_value_is_refused "a \$(shell ...) R2_ACCOUNT_ID" \
  "R2_ACCOUNT_ID=\$(shell touch $OCI_CANARY)" help
backend_value_is_refused "a \$(shell ...) STATE_BACKUP_STAMP" \
  "STATE_BACKUP_STAMP=\$(shell touch $OCI_CANARY)" help
backend_value_is_refused "a \$(shell ...) OCI_LEGACY_BACKEND_ENV_FILE" \
  "OCI_LEGACY_BACKEND_ENV_FILE=\$(shell touch $OCI_CANARY)" help
backend_value_is_refused "a \$(shell ...) OCI_STATE_ENDPOINT" \
  "OCI_STATE_ENDPOINT=\$(shell touch $OCI_CANARY)" help

# `-include $(OCI_BACKEND_ENV_FILE)` expands the variable to find the file, so
# this one has to be checked before the include and not beside the others.
rm -f "$OCI_CANARY"
if oci_make_raw "OCI_BACKEND_ENV_FILE=\$(shell touch $OCI_CANARY)" help; then
  fail "infra/oci/Makefile accepted a \$(shell ...) OCI_BACKEND_ENV_FILE"
fi
if [ -e "$OCI_CANARY" ]; then
  fail "a \$(shell ...) OCI_BACKEND_ENV_FILE ran while make expanded the -include"
fi

# The second attack, and the one -n cannot see: the value closes the double
# quote the recipe wrote and the rest runs as its own command. Run for real
# against oci-infra-init, where the bucket name is interpolated into
# `-backend-config="bucket=..."`, with terraform stubbed out.
backend_value_is_refused "a quote-closing OCI_STATE_BUCKET" \
  "OCI_STATE_BUCKET=x\"; touch $OCI_CANARY; echo \"" \
  OWNER_ALIAS=jdoe R2_ACCOUNT_ID=abc123 init
backend_value_is_refused "a quote-closing R2_ACCOUNT_ID" \
  "R2_ACCOUNT_ID=x\"; touch $OCI_CANARY; echo \"" \
  OWNER_ALIAS=jdoe OCI_STATE_BUCKET=b init

# .oci-backend.env is the channel with no other validation on it -- an
# operator-edited file make reads directly -- so the guard has to sit after
# the include as well as before it.
OCI_ENV_FIXTURE="$OCI_MAKE_DIR/backend.env"
printf 'OCI_STATE_BUCKET=x"; touch %s; echo "\n' "$OCI_CANARY" > "$OCI_ENV_FIXTURE"
rm -f "$OCI_CANARY"
if oci_make_raw "OCI_BACKEND_ENV_FILE=$OCI_ENV_FIXTURE" \
  OWNER_ALIAS=jdoe R2_ACCOUNT_ID=abc123 init; then
  fail "infra/oci/Makefile accepted a quote-closing OCI_STATE_BUCKET from the env file"
fi
if [ -e "$OCI_CANARY" ]; then
  fail "a quote-closing OCI_STATE_BUCKET from the env file executed its payload"
fi

# The happy paths. These are not decoration: the endpoint guard had to split
# the variable in two -- the operator's value is vetted on its own and the
# default is composed afterwards -- so both the composed default and an
# explicit override have to be proven to still reach terraform unchanged.
: > "$TERRAFORM_ARGV_FILE"
if ! oci_make_raw OCI_BACKEND_ENV_FILE=/dev/null OWNER_ALIAS=jdoe \
  OCI_STATE_BUCKET=sre-state OCI_STATE_NAMESPACE=abc123 init; then
  fail "infra/oci/Makefile rejected well-formed backend settings"
fi
if ! grep -Fq 'endpoints={s3="https://abc123.compat.objectstorage.eu-frankfurt-1.oraclecloud.com"}' \
  "$TERRAFORM_ARGV_FILE"; then
  fail "the default endpoint no longer composes from the namespace and region: $(cat "$TERRAFORM_ARGV_FILE")"
fi

: > "$TERRAFORM_ARGV_FILE"
if ! oci_make_raw OCI_BACKEND_ENV_FILE=/dev/null OWNER_ALIAS=jdoe \
  OCI_STATE_BUCKET=sre-state OCI_STATE_NAMESPACE=abc123 \
  OCI_STATE_ENDPOINT=https://s3.example.com/path init; then
  fail "infra/oci/Makefile rejected a well-formed OCI_STATE_ENDPOINT override"
fi
if ! grep -Fq 'endpoints={s3="https://s3.example.com/path"}' "$TERRAFORM_ARGV_FILE"; then
  fail "an explicit OCI_STATE_ENDPOINT no longer reaches terraform: $(cat "$TERRAFORM_ARGV_FILE")"
fi


# --- 15. .oci-backend.env is read as data, never executed -----------------
# `-include` does not read a file, it *runs* it: every line is makefile text,
# evaluated with make's own privileges before any of the guards in section 14
# have been reached. So a state file that one operator edits by hand -- the
# one channel with no validation on it at all -- could define targets, run
# `$(shell ...)` at parse time, or set OWNER_ALIAS and walk straight past the
# allowlist that exists precisely because that value reaches a shell. The
# include is gone; the file is now parsed as KEY=VALUE lines by sed and only
# the seven documented keys are bound.
#
# Executed against a fixture, not grepped, for the reason section 8 gives.
# The canary is the half that matters here: an exit code cannot tell "the
# payload was refused" from "the payload ran and the build failed afterwards".
OCI_DOTENV_FIXTURE="$OCI_MAKE_DIR/dotenv.env"

# AWS_* are unset for every run below. An operator running this suite may have
# real credentials in their environment, and they must neither reach the
# recording stub's log nor stand in for the fixture values the happy path
# asserts on.
# Each fixture is made private first: init refuses an env file that group or
# others can read (section 20 locks that), and these runs are about parsing.
dotenv_make() {
  : > "$TERRAFORM_ARGV_FILE"
  : > "$TERRAFORM_ENV_FILE"
  rm -f "$OCI_CANARY"
  chmod 600 "$OCI_DOTENV_FIXTURE"
  PATH="$TERRAFORM_STUB_DIR:$PATH" \
    env -u AWS_ACCESS_KEY_ID -u AWS_SECRET_ACCESS_KEY \
    make -C "$OCI_MAKE_DIR" OCI_BACKEND_ENV_FILE="$OCI_DOTENV_FIXTURE" "$@" \
    >/dev/null 2>&1
}

dotenv_is_refused() {
  local label=$1
  shift
  if dotenv_make "$@"; then
    fail "infra/oci/Makefile accepted $label in .oci-backend.env"
  fi
  if [ -e "$OCI_CANARY" ]; then
    fail "$label ran its payload out of .oci-backend.env"
  fi
}

# Four shapes the file can take as makefile text. Measured against the
# pre-fix makefile rather than assumed: the simply-expanded assignment and
# the bare call really did run their payload (canary CREATED, make exit 0),
# and the target definition was accepted silently. The recursive assignment
# was already refused -- section 14's guard reads it with $(value ...), which
# never expands it -- so that one is a lock rather than a control. All four
# now fail the line regex and are refused by line number; the canary is what
# separates "refused" from "ran, then failed for some other reason".
printf 'OCI_STATE_BUCKET := $(shell touch %s)\n' "$OCI_CANARY" \
  > "$OCI_DOTENV_FIXTURE"
dotenv_is_refused "a simply-expanded makefile assignment" help

printf 'OCI_STATE_BUCKET = $(shell touch %s)\n' "$OCI_CANARY" \
  > "$OCI_DOTENV_FIXTURE"
dotenv_is_refused "a recursive makefile assignment" help

printf '$(shell touch %s)\n' "$OCI_CANARY" > "$OCI_DOTENV_FIXTURE"
dotenv_is_refused "a bare function call" help

printf 'all:\n\ttouch %s\n' "$OCI_CANARY" > "$OCI_DOTENV_FIXTURE"
dotenv_is_refused "a target definition" help

# The narrowing. `-include` could define any make variable; only the seven
# documented keys bind now. OWNER_ALIAS is the one worth asserting, because
# it is the variable an operator is most likely to try to keep beside the
# bucket -- and it never worked: TF_VAR_FLAGS and the derived state key are
# both `:=` well above the include, so a value arriving from the file was
# bound too late to reach either. Verified against the pre-fix makefile,
# which refuses this exactly as the fixed one does. The lock is that the new
# reader does not quietly start honouring it, which would hand the file a
# value that the parse-time allowlist has already run past.
printf 'OWNER_ALIAS=evilalias\n' > "$OCI_DOTENV_FIXTURE"
if dotenv_make plan; then
  fail ".oci-backend.env supplied OWNER_ALIAS; only the documented keys may bind"
fi
if [ -s "$TERRAFORM_ARGV_FILE" ]; then
  fail "oci-infra-plan reached terraform with an OWNER_ALIAS from .oci-backend.env: $(cat "$TERRAFORM_ARGV_FILE")"
fi

# A repeated key is refused rather than resolved. make would take the last one
# without saying so, and an operator who left an old bucket above a new one
# would be pointed at the wrong state object.
printf 'OCI_STATE_BUCKET=one\nOCI_STATE_BUCKET=two\n' > "$OCI_DOTENV_FIXTURE"
dotenv_is_refused "a duplicate key" help

# A value with a space in it is refused by line number rather than bound to
# its first word. The pre-fix makefile refused this too, on the alphabet
# guard, so this is a lock and not a control -- but the line regex has to
# keep the whitespace-free value capture for it to stay one: relax that and
# the bucket silently becomes `two`.
printf 'OCI_STATE_BUCKET=two words\n' > "$OCI_DOTENV_FIXTURE"
dotenv_is_refused "a value containing a space" help

# The same shapes against the two AWS_* keys, because those are the ones with
# nothing behind the reader. Every OCI_STATE_* value is vetted a second time
# by the parse-time alphabet guard, so a bucket that slipped past the reader
# would still be caught there and a canary aimed at one cannot tell which net
# held. AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY are deliberately exempt
# from that guard -- they are exported into terraform's environment rather
# than interpolated into a command line, and a secret has no business being
# constrained to an alphabet -- so for them the reader is the only net, and it
# has to be asserted on its own.
printf 'AWS_ACCESS_KEY_ID=$(shell touch %s)\n' "$OCI_CANARY" \
  > "$OCI_DOTENV_FIXTURE"
dotenv_is_refused "a make function in AWS_ACCESS_KEY_ID" help

printf 'AWS_SECRET_ACCESS_KEY=$(shell touch %s)\n' "$OCI_CANARY" \
  > "$OCI_DOTENV_FIXTURE"
dotenv_is_refused "a make function in AWS_SECRET_ACCESS_KEY" help

# The positive half, and the one that asserts the mechanism instead of a
# consequence. Both values below *are* valid make syntax and contain no blank,
# so the line regex accepts them -- and they still arrive as literal
# characters. That is the first barrier, not the refusal: `$(eval)` expands
# the generated binding once, and the value never appears in that text. The
# generated line reads `KEY := $(call dotenv_value,KEY)`, which *calls* for
# the value, and a function's result is not rescanned for further expansion.
#
# Without this, the suite would prove only that payloads with a space in them
# are refused, and every make function call needs one after its name -- so
# relaxing the value capture to allow blanks would look like a formatting
# change and would be an execution hole.
printf 'AWS_ACCESS_KEY_ID=$(CURDIR)\nAWS_SECRET_ACCESS_KEY=$(OCI_STATE_BUCKET)\n' \
  > "$OCI_DOTENV_FIXTURE"
if ! dotenv_make init OWNER_ALIAS=jdoe \
  OCI_STATE_BUCKET=sre-state OCI_STATE_NAMESPACE=abc123; then
  fail "infra/oci/Makefile refused an AWS credential that merely looks like make syntax"
fi
if ! grep -Fqx 'AWS_ACCESS_KEY_ID=$(CURDIR)' "$TERRAFORM_ENV_FILE"; then
  fail "AWS_ACCESS_KEY_ID was expanded rather than bound literally: $(cat "$TERRAFORM_ENV_FILE")"
fi
if ! grep -Fqx 'AWS_SECRET_ACCESS_KEY=$(OCI_STATE_BUCKET)' "$TERRAFORM_ENV_FILE"; then
  fail "AWS_SECRET_ACCESS_KEY was expanded rather than bound literally: $(cat "$TERRAFORM_ENV_FILE")"
fi

# The happy path, which is what keeps the reader from being discovered by
# breaking a bring-up: a comment, a commented-out previous value that must
# not come back, `export` (shell habits), spaces around the equals, a
# trailing comment, and CRLF from an editor on another platform.
#
# This one discriminates in the other direction -- the pre-fix makefile
# *rejects* this fixture. `KEY=value # note` keeps the blanks before the
# comment in the value, so the alphabet guard refused the bucket with
# `rejected:    .`, naming neither the file nor the line. Reading the file as
# data is what makes that shape work.
{
  printf '# state settings for this operator\n'
  printf '#OCI_STATE_BUCKET=stale-bucket\n'
  printf 'export OCI_STATE_BUCKET = new-bucket   # the one in use\n'
  printf 'OCI_STATE_NAMESPACE=abc123\r\n'
  printf 'AWS_ACCESS_KEY_ID=fixture-access-key\n'
  printf 'AWS_SECRET_ACCESS_KEY=fixture-secret-key\n'
} > "$OCI_DOTENV_FIXTURE"

if ! dotenv_make init OWNER_ALIAS=jdoe; then
  fail "infra/oci/Makefile rejected a well-formed .oci-backend.env"
fi
if ! grep -Fq 'bucket=new-bucket' "$TERRAFORM_ARGV_FILE"; then
  fail "the bucket did not bind from .oci-backend.env: $(cat "$TERRAFORM_ARGV_FILE")"
fi
if grep -Fq 'stale-bucket' "$TERRAFORM_ARGV_FILE"; then
  fail "a commented-out value came back from .oci-backend.env"
fi
if ! grep -Fq 'endpoints={s3="https://abc123.compat.objectstorage.eu-frankfurt-1.oraclecloud.com"}' \
  "$TERRAFORM_ARGV_FILE"; then
  fail "the CRLF namespace line did not bind cleanly: $(cat "$TERRAFORM_ARGV_FILE")"
fi
# Binding a value only creates a make variable. Terraform's S3 backend reads
# its credentials from the environment, so without the two `export` lines the
# file is read and then ignored, and init fails with a credentials error that
# points nowhere near the file that was supposed to supply them.
if ! grep -Fqx 'AWS_ACCESS_KEY_ID=fixture-access-key' "$TERRAFORM_ENV_FILE"; then
  fail "AWS_ACCESS_KEY_ID from .oci-backend.env did not reach terraform's environment"
fi
if ! grep -Fqx 'AWS_SECRET_ACCESS_KEY=fixture-secret-key' "$TERRAFORM_ENV_FILE"; then
  fail "AWS_SECRET_ACCESS_KEY from .oci-backend.env did not reach terraform's environment"
fi

# The precedence `-include` had, in both directions: the command line still
# wins over the file, and the file still wins over the environment.
if ! dotenv_make init OWNER_ALIAS=jdoe OCI_STATE_BUCKET=cli-bucket; then
  fail "infra/oci/Makefile rejected a command-line OCI_STATE_BUCKET beside the file"
fi
if ! grep -Fq 'bucket=cli-bucket' "$TERRAFORM_ARGV_FILE"; then
  fail "the command line no longer beats .oci-backend.env: $(cat "$TERRAFORM_ARGV_FILE")"
fi

export OCI_STATE_BUCKET=environment-bucket
if ! dotenv_make init OWNER_ALIAS=jdoe; then
  fail "infra/oci/Makefile rejected an ambient OCI_STATE_BUCKET beside the file"
fi
unset OCI_STATE_BUCKET
if ! grep -Fq 'bucket=new-bucket' "$TERRAFORM_ARGV_FILE"; then
  fail ".oci-backend.env no longer beats the environment: $(cat "$TERRAFORM_ARGV_FILE")"
fi

# The same precedence, exercised with the value an operator reaches for when
# they want the ambient one *gone*. `KEY=` is set-and-empty, which is not
# unset -- the distinction OCI_STATE_ENDPOINT already makes in this makefile
# -- so binding it has to be keyed on the key's presence in the file rather
# than on the value being non-empty. Keyed on emptiness, blanking the line
# left the ambient bucket standing and oci-infra-init went on to initialize
# against the very bucket the edit was meant to take away. The right answer
# is not to refuse the empty line but to bind it: the target then says which
# required value is missing, by name.
{
  printf 'OCI_STATE_BUCKET=\n'
  printf 'OCI_STATE_NAMESPACE=abc123\n'
} > "$OCI_DOTENV_FIXTURE"

export OCI_STATE_BUCKET=environment-bucket
if dotenv_make init OWNER_ALIAS=jdoe; then
  fail "an emptied OCI_STATE_BUCKET line in .oci-backend.env did not clear the ambient value"
fi
unset OCI_STATE_BUCKET
if grep -Fq 'environment-bucket' "$TERRAFORM_ARGV_FILE"; then
  fail "oci-infra-init reached terraform with a bucket .oci-backend.env had cleared: $(cat "$TERRAFORM_ARGV_FILE")"
fi

# And with no file at all, an ambient AWS profile still works: make exports
# nothing it did not inherit, so `export AWS_ACCESS_KEY_ID` on an unset
# variable is a no-op rather than an empty override.
: > "$TERRAFORM_ARGV_FILE"
: > "$TERRAFORM_ENV_FILE"
if ! PATH="$TERRAFORM_STUB_DIR:$PATH" \
  env AWS_ACCESS_KEY_ID=ambient-access-key \
  make -C "$OCI_MAKE_DIR" OCI_BACKEND_ENV_FILE=/dev/null OWNER_ALIAS=jdoe \
  OCI_STATE_BUCKET=b OCI_STATE_NAMESPACE=n init >/dev/null 2>&1; then
  fail "infra/oci/Makefile refused an ambient AWS_ACCESS_KEY_ID with no .oci-backend.env"
fi
if ! grep -Fqx 'AWS_ACCESS_KEY_ID=ambient-access-key' "$TERRAFORM_ENV_FILE"; then
  fail "an ambient AWS_ACCESS_KEY_ID was clobbered when .oci-backend.env is absent"
fi
# --- 16. the guards' own variables are not a command-line channel ---------
# Every character check in infra/oci/Makefile works by subtracting a permitted
# alphabet from the value and erroring on what is left. Both halves of that --
# the alphabet and the running residue -- are ordinary make variables, and a
# command-line assignment beats a file assignment for any variable not marked
# `override`. So the guard could be disarmed by the same command line it was
# meant to vet, with no quoting trick and nothing to notice in the output:
#
#   make oci-infra-plan OWNER_ALIAS='ev!l' OWNER_ALIAS_RESIDUE=
#
# clears the residue the loop is about to test and the value walks through.
#
# Asserted behaviourally rather than by grepping for `override`, because a
# string assertion had already approved an exploitable makefile once: it
# confirms the keyword is present somewhere without confirming it is on the
# variable that carries the bypass. Each arm below is a real invocation whose
# refusal must also *name the right variable* -- an earlier version of this
# check passed because a widened alphabet collapsed an unrelated guard first,
# so the arm reported REFUSED having never reached the value under test.
guard_must_refuse() {
  local what="$1" want="$2"; shift 2
  local out
  if out="$(PATH="$TERRAFORM_STUB_DIR:$PATH" make -n -C "$OCI_MAKE_DIR" \
    OCI_BACKEND_ENV_FILE=/dev/null "$@" 2>&1)"; then
    fail "$what: the guard did not fire; the value reached the recipe"
  fi
  case "$out" in
    *"$want"*) : ;;
    *) fail "$what: refused, but not by $want -- got [$(printf '%s' "$out" | head -1)]" ;;
  esac
}

# The full-alphabet superset is what isolates an alphabet arm: widening by one
# character leaves every other guard in the file working normally, so the only
# thing that can change is the value under test.
GUARD_SUPERSET='a b c d e f g h i j k l m n o p q r s t u v w x y z
A B C D E F G H I J K L M N O P Q R S T U V W X Y Z 0 1 2 3 4 5 6 7 8 9 - . _ !'

guard_must_refuse 'a bad OWNER_ALIAS' 'OWNER_ALIAS must be' \
  plan OWNER_ALIAS='ev!l'
guard_must_refuse 'OWNER_ALIAS_RESIDUE cleared from the command line' 'OWNER_ALIAS must be' \
  plan OWNER_ALIAS='ev!l' OWNER_ALIAS_RESIDUE=
guard_must_refuse 'OWNER_ALIAS_RAW cleared from the command line' 'OWNER_ALIAS must be' \
  plan OWNER_ALIAS='ev!l' OWNER_ALIAS_RAW=
guard_must_refuse 'OWNER_ALIAS_ALLOWED widened to admit the payload' 'OWNER_ALIAS must be' \
  plan OWNER_ALIAS='ev!l' OWNER_ALIAS_ALLOWED="$GUARD_SUPERSET"
guard_must_refuse 'OCI_STATE_KEY_RESIDUE cleared from the command line' 'OCI_STATE_KEY must be' \
  plan OWNER_ALIAS=jdoe OCI_STATE_KEY='a!b' OCI_STATE_KEY_RESIDUE=
guard_must_refuse 'OCI_STATE_KEY_ALLOWED widened to admit the payload' 'OCI_STATE_KEY must be' \
  plan OWNER_ALIAS=jdoe OCI_STATE_KEY='a!b' OCI_STATE_KEY_ALLOWED="$GUARD_SUPERSET"

# The shared alphabets behind assert_shell_safe. OCI_SAFE_NAME is the one that
# was genuinely reachable: overriding it admitted a '!' into the bucket name,
# which is interpolated into a shell command line.
guard_must_refuse 'OCI_SAFE_NAME widened to admit the payload' 'OCI_STATE_BUCKET must be' \
  init OWNER_ALIAS=jdoe OCI_STATE_BUCKET='b!d' OCI_STATE_NAMESPACE=n \
  OCI_SAFE_NAME="$GUARD_SUPERSET"
guard_must_refuse 'OCI_SAFE_ALNUM widened to admit the payload' 'OCI_STATE_BUCKET must be' \
  init OWNER_ALIAS=jdoe OCI_STATE_BUCKET='b!d' OCI_STATE_NAMESPACE=n \
  OCI_SAFE_ALNUM="$GUARD_SUPERSET"
guard_must_refuse 'OCI_SAFE_URL widened to admit the payload' 'OCI_STATE_ENDPOINT must be' \
  init OWNER_ALIAS=jdoe OCI_STATE_BUCKET=b OCI_STATE_NAMESPACE=n \
  OCI_STATE_ENDPOINT='h!t' OCI_SAFE_URL="$GUARD_SUPERSET :"
guard_must_refuse 'OCI_SAFE_PATH widened to admit the payload' 'OCI_BACKEND_ENV_FILE must be' \
  init OWNER_ALIAS=jdoe OCI_STATE_BUCKET=b OCI_STATE_NAMESPACE=n \
  OCI_BACKEND_ENV_FILE='x!y' OCI_SAFE_PATH="$GUARD_SUPERSET /"
guard_must_refuse 'the residue channel on a generic assert_shell_safe call' 'OCI_STATE_BUCKET must be' \
  init OWNER_ALIAS=jdoe OCI_STATE_BUCKET='b!d' OCI_STATE_NAMESPACE=n \
  OCI_STATE_BUCKET_RESIDUE=

# TF_VAR_FLAGS is the same channel one step further along, and it needs a
# different assertion: `override` makes a command-line assignment *silently
# ignored* rather than refused, so there is no error message to match. What
# has to be shown is that the derived flags still reach terraform and the
# supplied ones do not. This is the one arm where the payload would otherwise
# never meet a guard at all -- the alias allowlist vets OWNER_ALIAS, passes,
# and the command line then hands the recipe its flags directly, unquoted.
tf_var_flags_render() {
  PATH="$TERRAFORM_STUB_DIR:$PATH" make -n -C "$OCI_MAKE_DIR" \
    OCI_BACKEND_ENV_FILE=/dev/null plan OWNER_ALIAS=jdoe \
    TF_VAR_FLAGS='-var owner_alias=alice; echo GATE_INJECTION_MARKER' 2>&1 |
    grep 'terraform plan'
}

tf_var_flags_line="$(tf_var_flags_render)"

case "$tf_var_flags_line" in
  *GATE_INJECTION_MARKER*)
    fail "TF_VAR_FLAGS from the command line reached the recipe: [$tf_var_flags_line]" ;;
esac
case "$tf_var_flags_line" in
  *"owner_alias='jdoe'"*) : ;;
  *) fail "TF_VAR_FLAGS no longer derives from the validated alias: [$tf_var_flags_line]" ;;
esac

guard_must_refuse 'OCI_STATE_KEY_IS_SET cleared from the command line' 'OCI_STATE_KEY must be' \
  plan OWNER_ALIAS=jdoe OCI_STATE_KEY='a"b' OCI_STATE_KEY_IS_SET=

# OCI_STATE_KEY_DERIVED is the widest of the lot and the last one found. The
# guarded channel is OCI_STATE_KEY, which is vetted at parse time and then
# required to equal the alias-derived value -- but the *derived* value itself
# was an ordinary make variable, so supplying it on the command line skipped
# the vet entirely and landed inside the double-quoted -backend-config on
# oci-infra-init. Measured before fixing: the payload below rendered
#
#   -backend-config="key=x"; echo PWNED; :"" \
#
# which closes make's quote and runs a second command. Same assertion shape as
# TF_VAR_FLAGS, and for the same reason -- `override` ignores the assignment
# silently, so what has to be shown is that the key still derives from the
# validated alias and the supplied one does not appear.
state_key_render() {
  PATH="$TERRAFORM_STUB_DIR:$PATH" make -n -C "$OCI_MAKE_DIR" \
    OCI_BACKEND_ENV_FILE=/dev/null init OWNER_ALIAS=jdoe \
    OCI_STATE_BUCKET=b OCI_STATE_NAMESPACE=n \
    OCI_STATE_KEY_DERIVED='x"; echo GATE_INJECTION_MARKER; :"' 2>&1 |
    grep -- '-backend-config="key='
}

state_key_line="$(state_key_render)"

case "$state_key_line" in
  *GATE_INJECTION_MARKER*)
    fail "OCI_STATE_KEY_DERIVED from the command line reached the recipe: [$state_key_line]" ;;
esac
case "$state_key_line" in
  *'key=jdoe-free-sre-simulator.tfstate"'*) : ;;
  *) fail "the state key no longer derives from the validated alias: [$state_key_line]" ;;
esac

# The counterpart the refusals above are worthless without: a well-formed
# invocation must still render. Otherwise every arm could be passing because
# the target is broken outright.
if ! PATH="$TERRAFORM_STUB_DIR:$PATH" make -n -C "$OCI_MAKE_DIR" \
  OCI_BACKEND_ENV_FILE=/dev/null plan OWNER_ALIAS=jdoe >/dev/null 2>&1; then
  fail "the override hardening broke a well-formed oci-infra-plan"
fi

# --- 17. the backend config names R2, and one backend at a time ------------
# The env file says which bucket holds the state by which key it sets: an R2
# account ID, or the legacy OCI namespace that migrate-state and a rollback
# still read. Rendered with -n, because what matters is the argv terraform
# would get: R2's endpoint with its one region, `auto`, or the old bucket's
# endpoint and region -- never a mix of the two.
init_render() {
  PATH="$TERRAFORM_STUB_DIR:$PATH" make -n -C "$OCI_MAKE_DIR" \
    OCI_BACKEND_ENV_FILE=/dev/null init OWNER_ALIAS=jdoe OCI_STATE_BUCKET=b "$@" 2>&1
}

R2_RENDER="$(init_render R2_ACCOUNT_ID=0123abcd)"
case "$R2_RENDER" in
  *'endpoints={s3=\"https://0123abcd.r2.cloudflarestorage.com\"}'*) : ;;
  *) fail "oci-infra-init does not compose the R2 endpoint from R2_ACCOUNT_ID: $R2_RENDER" ;;
esac
case "$R2_RENDER" in
  *'-backend-config="region=auto"'*) : ;;
  *) fail "oci-infra-init does not default the region to auto for R2: $R2_RENDER" ;;
esac

LEGACY_RENDER="$(init_render OCI_STATE_NAMESPACE=frns)"
case "$LEGACY_RENDER" in
  *'region=eu-frankfurt-1'*'https://frns.compat.objectstorage.eu-frankfurt-1.oraclecloud.com'*) : ;;
  *) fail "the legacy OCI file no longer composes the old endpoint and region, so a rollback cannot reach the old bucket: $LEGACY_RENDER" ;;
esac

# An explicit endpoint still wins: it is how a bucket created with a
# jurisdiction (https://<id>.eu.r2.cloudflarestorage.com) is reached.
EU_RENDER="$(init_render R2_ACCOUNT_ID=0123abcd \
  OCI_STATE_ENDPOINT=https://0123abcd.eu.r2.cloudflarestorage.com)"
case "$EU_RENDER" in
  *'s3=\"https://0123abcd.eu.r2.cloudflarestorage.com\"'*) : ;;
  *) fail "an explicit OCI_STATE_ENDPOINT no longer beats the composed R2 one: $EU_RENDER" ;;
esac

# Both keys at once is the half-edited file: R2_ACCOUNT_ID added beside the
# old settings instead of in a fresh file. Which bucket gets the state is not
# guessed.
if BOTH_RENDER="$(init_render R2_ACCOUNT_ID=0123abcd OCI_STATE_NAMESPACE=frns)"; then
  fail "oci-infra-init accepted both R2_ACCOUNT_ID and OCI_STATE_NAMESPACE"
fi
case "$BOTH_RENDER" in
  *'sets both R2_ACCOUNT_ID and OCI_STATE_NAMESPACE'*) : ;;
  *) fail "both backends set was refused for another reason: $BOTH_RENDER" ;;
esac

# --- 18. the oci-shape-e2e job --------------------------------------------
# ci-gate must count it, for the same reason terraform-validate is counted.
assert_contains "  oci-shape-e2e:" "$WORKFLOW"
assert_contains "      - oci-shape-e2e" "$WORKFLOW"
assert_contains 'OCI_SHAPE_RESULT: ${{ needs.oci-shape-e2e.result }}' \
  "$WORKFLOW"
assert_contains '"oci-shape-e2e:${OCI_SHAPE_RESULT}"' "$WORKFLOW"

# Credential-free, like its sibling: it boots a throwaway cluster on the
# runner itself and never talks to a cloud.
assert_not_contains 'secrets.' "$SHAPE_FILE"
assert_not_contains 'environment:' "$SHAPE_FILE"
assert_not_contains 'azure/login' "$SHAPE_FILE"
assert_not_contains 'terraform apply' "$SHAPE_FILE"

# Credential-free has to include the one credential checkout hands out for
# free. This job renders the PR's own cloud-init.yaml.tftpl and runs the
# extracted fragment under `sudo bash -c`, so a GITHUB_TOKEN left in
# .git/config is readable by PR-controlled shell. harden-runner is on
# `egress-policy: audit`, which records egress rather than blocking it, so it
# is not the control here.
assert_contains 'persist-credentials: false' "$SHAPE_FILE"

# The k3s install block is lifted out of the *rendered* bootstrap script and
# run here, so what this job proves is only ever what the extraction caught.
# The first anchor was the literal `curl -sfL https://get.k3s.io`; when
# cloud-init.yaml.tftpl moved to a tagged, checksum-verified installer that
# string stopped existing, the extraction silently went empty, and the single
# `--disable=servicelb` check then failed with a message naming neither the
# anchor nor the line that had moved. Two things are asserted as a result.
#
# First, that the extraction is anchored on the block the shell delimits
# rather than on a substring of one command inside it, so an edit *within*
# the block cannot empty it.
assert_contains "sed -n '/^if ! command -v k3s /,/^fi\$/p'" "$SHAPE_FILE"

# Second, that the digest verification is among the lines required to be
# present in what actually executes. That pin is what stops a rewritten tag
# running as root at boot, and it had no test at all: the old check tested
# one flag, so an extraction that had lost the sha256 check would have passed
# and this job would have called the shape proven without ever running it.
assert_contains "'sha256sum -c -'" "$SHAPE_FILE"
assert_contains "'curl -sfL -o /opt/k3s-install.sh'" "$SHAPE_FILE"

# The runner must be the free arm64 image of the box's Ubuntu release. The box
# is aarch64, and the point of the job is to run the shape on the architecture
# and the userland that ship: the label follows ubuntu_version's default.
UBUNTU_DEFAULT="$(
  awk '
    /^variable "ubuntu_version" \{/ { inblock = 1 }
    inblock && $1 == "default" { gsub(/"/, "", $3); print $3; exit }
  ' "$ROOT_DIR/infra/oci/variables.tf"
)"
[ -n "$UBUNTU_DEFAULT" ] ||
  fail "could not read ubuntu_version's default from infra/oci/variables.tf"
assert_contains "runs-on: ubuntu-${UBUNTU_DEFAULT}-arm" "$SHAPE_FILE"

# The job must install the *shared* config, and must prove it did: the diff
# is what stops a CI-only tweak from making a red job green.
assert_contains 'SHARED_CONFIG: infra/oci/traefik-config.yaml' "$SHAPE_FILE"
assert_contains 'diff -u' "$SHAPE_FILE"
assert_contains \
  '/var/lib/rancher/k3s/server/manifests/traefik-config.yaml' "$SHAPE_FILE"

# k3s must be installed with the flags cloud-init renders, not retyped ones.
assert_contains 'local.cloud_init' "$SHAPE_FILE"
assert_contains '--disable=servicelb' "$SHAPE_FILE"
assert_contains '--secrets-encryption' "$SHAPE_FILE"
assert_contains 'k3s secrets-encrypt status' "$SHAPE_FILE"

# k3s needs a network of its own: some runners have a service on 443. It gets
# it from a systemd drop-in, never from a change to the config or the command.
assert_contains 'NetworkNamespacePath=/run/netns/${BOX}' "$SHAPE_FILE"

# The four things only a running cluster can show.
assert_contains 'hostNetwork' "$SHAPE_FILE"
assert_contains 'X-Real-Ip' "$SHAPE_FILE"
assert_contains 'permanent: true/permanent: false' "$SHAPE_FILE"
assert_contains 'updateStrategy' "$SHAPE_FILE"

# The image assertion must read the *running* container. Reading the Deployment
# template instead reports desired state: with the rollout paused and the pin
# applied to the template, a k3d reproduction showed the template reading
# v3.7.13 while the pod ran v3.3.6 and every other assertion here still passed.
#
# The whole jsonpath, and `imageID` rather than `image`. What this asserted
# before -- `status.containerStatuses[0].image` -- is a *prefix* of the imageID
# path, so it was satisfied by a job reading either field, and those two fields
# are exactly the distinction the step's own comment exists to make: on
# k3s/containerd `image` is the local config digest while `imageID` carries the
# manifest digest the pin names. A lock that cannot tell them apart does not
# lock the choice the step made.
assert_contains '{.items[0].status.containerStatuses[0].imageID}' "$SHAPE_FILE"
assert_not_contains 'spec.template.spec.containers[0].image' "$SHAPE_FILE"

# The route poll must go over https. Entrypoint-level redirections answer every
# :80 request with a 301 before any router matches -- confirmed against traefik
# v3.7.13 with no routers configured -- so polling :80 for a 301 would report a
# reconciled Ingress that does not exist.
assert_contains 'whoami route observed after' "$SHAPE_FILE"
if grep -Eq 'http://127\.0\.0\.1/ \|\| true' "$SHAPE_FILE"; then
  fail "the route poll must use https; a :80 301 is answered before routing"
fi

# Under `set -euo pipefail` a missing X-Real-Ip makes grep exit 1 and takes the
# step down before the branch that reports it, so the one failure this job
# exists to catch is the one it cannot report.
assert_contains "| tr -d '[:space:]' || true" "$SHAPE_FILE"
# --- 19. the jobs that run this script must not hold a token ---------------
#
# `make test-integration` depends on `make test-shell`, which runs every
# scripts/*.test.sh in the PR's own tree -- this file among them. That is
# PR-authored shell with network access, and a checkout left at its default
# leaves the job's GITHUB_TOKEN in .git/config where any of those scripts can
# read it. The `env -i` each invocation carries is not the control: it clears
# the environment, and the token is on disk.
#
# Asserted here rather than anywhere else because this suite is one of the
# scripts that inclusion admits, so the precondition for running it belongs
# with it. Block-scoped: the file already carries the flag on other jobs, so a
# file-wide grep would pass while any one of these jobs kept the token.
for shell_caller in integration-test integration-test-mssql \
    integration-test-postgres; do
  job_block "$shell_caller" > "$SHELL_CALLER_FILE"
  [ -s "$SHELL_CALLER_FILE" ] ||
    fail "$shell_caller job not found in $WORKFLOW"

  # Only jobs that really do run the shell suite; if one stops calling it,
  # this assertion should go with it rather than linger as a rule nobody can
  # explain.
  if ! grep -Eq 'make (test-integration|test-shell|check)\b' \
      "$SHELL_CALLER_FILE"; then
    fail "$shell_caller no longer runs the shell suite; drop it from this list"
  fi
  assert_contains 'actions/checkout@' "$SHELL_CALLER_FILE"
  grep -Fq 'persist-credentials: false' "$SHELL_CALLER_FILE" ||
    fail "$shell_caller runs PR-authored shell from make test-shell with the \
default checkout, so its GITHUB_TOKEN sits in .git/config where that shell \
can read it; set persist-credentials: false on its checkout"
done

# --- 20. R2 state: backups, the migration, the lock probe -----------------
# R2 has no object versioning, so the bucket cannot hand back a state a bad
# apply overwrote; apply and destroy copy the current state aside first. The
# move off OCI is a one-time sequence that has to read with one key pair and
# write with another. And whether the lock holds is a property of the real
# bucket, which only a probe of that bucket can show. All three are recipes,
# so all three are executed here against the recording stub.
#
# A fresh directory, because section 12 left a recorded backend and a tfplan
# in OCI_MAKE_DIR that would decide these runs.
R2_DIR="$OCI_MAKE_DIR/r2"
mkdir -p "$R2_DIR/.terraform"
cp "$ROOT_DIR/infra/oci/Makefile" "$R2_DIR/Makefile"
R2_STATE="$R2_DIR/state.fixture"
cat > "$R2_STATE" <<'STATE'
{
  "version": 4,
  "terraform_version": "1.16.3",
  "serial": 7,
  "lineage": "d43ca9c4-3bd5-d25e-8f90-d956073ec303",
  "outputs": {},
  "resources": [
    {
      "mode": "managed",
      "type": "oci_core_instance",
      "name": "k3s",
      "instances": []
    }
  ],
  "check_results": null
}
STATE

# Recorded the way terraform 1.16.3 writes it (captured from a real init
# against a stub, trimmed): the legacy OCI endpoint, the alias's key.
record_backend() {
  cat > "$R2_DIR/.terraform/terraform.tfstate" <<RECORDED
{
  "version": 3,
  "terraform_version": "1.16.3",
  "backend": {
    "type": "s3",
    "config": {
      "bucket": "oci-tfstate",
      "endpoints": {
        "dynamodb": null,
        "iam": null,
        "s3": "$1",
        "sso": null,
        "sts": null
      },
      "key": "jdoe-free-sre-simulator.tfstate",
      "region": "eu-frankfurt-1",
      "use_lockfile": true,
      "use_path_style": true
    },
    "hash": 3149818719
  }
}
RECORDED
}
LEGACY_ENDPOINT='https://frns.compat.objectstorage.eu-frankfurt-1.oraclecloud.com'
R2_ENDPOINT='https://0123abcd.r2.cloudflarestorage.com'
record_backend "$LEGACY_ENDPOINT"

printf 'OCI_STATE_BUCKET=sre-simulator-tfstate\nR2_ACCOUNT_ID=0123abcd\nAWS_ACCESS_KEY_ID=r2-fixture-key\nAWS_SECRET_ACCESS_KEY=r2-fixture-secret\n' \
  > "$R2_DIR/.oci-backend.env"
printf 'OCI_STATE_BUCKET=oci-tfstate\nOCI_STATE_NAMESPACE=frns\nAWS_ACCESS_KEY_ID=oci-fixture-key\nAWS_SECRET_ACCESS_KEY=oci-fixture-secret\n' \
  > "$R2_DIR/.oci-backend.env.legacy"
chmod 600 "$R2_DIR/.oci-backend.env" "$R2_DIR/.oci-backend.env.legacy"

R2_OUT="$R2_DIR/out"
r2_make() {
  : > "$TERRAFORM_ARGV_FILE"
  : > "$TERRAFORM_ENV_FILE"
  rm -rf "$R2_DIR/.state-backups"
  PATH="$TERRAFORM_STUB_DIR:$PATH" \
    env -u AWS_ACCESS_KEY_ID -u AWS_SECRET_ACCESS_KEY \
    make -C "$R2_DIR" "$@" > "$R2_OUT" 2>&1
}

# A loose env file is refused before terraform runs: it holds the bucket's
# key pair. Mode is the whole question, so the same file passes at 0600.
chmod 644 "$R2_DIR/.oci-backend.env"
if r2_make init OWNER_ALIAS=jdoe; then
  fail "oci-infra-init used an env file that group and others can read"
fi
[ -s "$TERRAFORM_ARGV_FILE" ] &&
  fail "oci-infra-init reached terraform with a world-readable env file: $(cat "$TERRAFORM_ARGV_FILE")"
grep -Fq 'chmod 600' "$R2_OUT" ||
  fail "the env-file refusal does not say how to fix it: $(cat "$R2_OUT")"
chmod 600 "$R2_DIR/.oci-backend.env"
r2_make init OWNER_ALIAS=jdoe ||
  fail "oci-infra-init refused a private env file: $(cat "$R2_OUT")"

# init never reconfigures; reinit always does, and the command line cannot
# hand init the flag (it lands unquoted in argv, like TF_PLAN_REPLACE).
grep -Fq -- '-reconfigure' "$TERRAFORM_ARGV_FILE" &&
  fail "oci-infra-init passed -reconfigure: $(cat "$TERRAFORM_ARGV_FILE")"
r2_make init OWNER_ALIAS=jdoe TF_INIT_FLAGS=-migrate-state ||
  fail "oci-infra-init refused a command-line TF_INIT_FLAGS instead of ignoring it"
grep -Fq -- '-migrate-state' "$TERRAFORM_ARGV_FILE" &&
  fail "a command-line TF_INIT_FLAGS reached terraform: $(cat "$TERRAFORM_ARGV_FILE")"
r2_make reinit OWNER_ALIAS=jdoe ||
  fail "oci-infra-reinit failed: $(cat "$R2_OUT")"
grep -Eq '^init -reconfigure .*s3=\\?"https://0123abcd\.r2\.cloudflarestorage\.com' "$TERRAFORM_ARGV_FILE" ||
  fail "oci-infra-reinit did not reconfigure against R2: $(cat "$TERRAFORM_ARGV_FILE")"

# apply copies the state aside before it writes, privately, and in that order.
: > "$R2_DIR/tfplan"
if ! STUB_STATE_FILE="$R2_STATE" r2_make apply OWNER_ALIAS=jdoe CONFIRM_APPLY=jdoe; then
  fail "oci-infra-apply failed with a readable state: $(cat "$R2_OUT")"
fi
case "$(tr '\n' '|' < "$TERRAFORM_ARGV_FILE")" in
  "state pull|apply tfplan|"*) : ;;
  *) fail "oci-infra-apply did not back the state up before applying: $(cat "$TERRAFORM_ARGV_FILE")" ;;
esac
R2_BACKUP="$(find "$R2_DIR/.state-backups" -name 'jdoe-free-sre-simulator-*.tfstate')"
if [ -z "$R2_BACKUP" ] || ! cmp -s "$R2_BACKUP" "$R2_STATE"; then
  fail "the pre-apply backup is missing or differs from the state: [$R2_BACKUP]"
fi
[ -n "$(find "$R2_BACKUP" -perm 600)" ] ||
  fail "the pre-apply backup is not mode 0600: $(ls -ln "$R2_BACKUP")"

# An unreadable state is no backup, and no backup is no apply.
if STUB_PULL_FAIL=1 r2_make apply OWNER_ALIAS=jdoe CONFIRM_APPLY=jdoe; then
  fail "oci-infra-apply went ahead when the state could not be backed up"
fi
grep -Fq 'apply tfplan' "$TERRAFORM_ARGV_FILE" &&
  fail "oci-infra-apply reached terraform apply without a backup: $(cat "$TERRAFORM_ARGV_FILE")"

# destroy is the other writer.
if ! STUB_STATE_FILE="$R2_STATE" r2_make destroy OWNER_ALIAS=jdoe CONFIRM_DESTROY=jdoe-free; then
  fail "oci-infra-destroy failed with a readable state: $(cat "$R2_OUT")"
fi
case "$(tr '\n' '|' < "$TERRAFORM_ARGV_FILE")" in
  "state pull|destroy -var owner_alias=jdoe|") : ;;
  *) fail "oci-infra-destroy did not back the state up before destroying: $(cat "$TERRAFORM_ARGV_FILE")" ;;
esac

# Every target that hands terraform or curl the key pair refuses a loose env
# file, through one shared prerequisite rather than a line in each recipe. The
# loop is the inventory: a target added without the prerequisite reaches
# terraform here. tfplan is present so apply gets as far as it can.
chmod 644 "$R2_DIR/.oci-backend.env"
for target in init reinit plan rebuild apply destroy state-backup migrate-state \
    lock-probe output output-public-ip kubeconfig ssh; do
  if r2_make "$target" OWNER_ALIAS=jdoe CONFIRM_APPLY=jdoe CONFIRM_DESTROY=jdoe-free; then
    fail "$target ran with an env file that group and others can read"
  fi
  [ -s "$TERRAFORM_ARGV_FILE" ] &&
    fail "$target reached terraform with a loose env file: $(cat "$TERRAFORM_ARGV_FILE")"
  grep -Fq 'chmod 600' "$R2_OUT" ||
    fail "$target was refused, but not by the env-file check: $(head -3 "$R2_OUT")"
done
chmod 600 "$R2_DIR/.oci-backend.env"

# A saved plan records the backend it was made under, and applying it uses
# that record. So a successful init or reinit discards tfplan, and a failed
# one leaves it, since nothing was rebound.
r2_make init OWNER_ALIAS=jdoe || fail "oci-infra-init failed: $(cat "$R2_OUT")"
[ -e "$R2_DIR/tfplan" ] && fail "oci-infra-init kept a tfplan made under the previous binding"
: > "$R2_DIR/tfplan"
if STUB_INIT_FAIL=1 r2_make reinit OWNER_ALIAS=jdoe; then
  fail "oci-infra-reinit reported success when terraform init failed"
fi
[ -e "$R2_DIR/tfplan" ] || fail "a failed oci-infra-reinit deleted tfplan"
r2_make reinit OWNER_ALIAS=jdoe || fail "oci-infra-reinit failed: $(cat "$R2_OUT")"
[ -e "$R2_DIR/tfplan" ] && fail "oci-infra-reinit kept a tfplan made under the previous binding"
: > "$R2_DIR/tfplan"

# The migration. The checkout is bound to the old bucket; the env file names
# R2 and the legacy file the old bucket. Read with the old keys, bind to R2,
# push, read back, plan -- each step with the key pair it needs, and no key
# ever in argv.
r2_migrate() {
  PULL_SEEN="$R2_DIR/pull-seen"
  rm -f "$PULL_SEEN"
  STUB_STATE_FILE="$R2_STATE" STUB_PULL_SEEN="$PULL_SEEN" r2_make migrate-state OWNER_ALIAS=jdoe "$@"
}
# A dry run executes nothing. The recipe line that starts the sub-makes is one
# make runs even under -n, so without its guard `make -n` would push state.
if ! r2_migrate -n; then
  fail "make -n oci-infra-migrate-state failed: $(cat "$R2_OUT")"
fi
[ -s "$TERRAFORM_ARGV_FILE" ] &&
  fail "make -n oci-infra-migrate-state ran terraform: $(cat "$TERRAFORM_ARGV_FILE")"
[ -e "$R2_DIR/.state-backups" ] && fail "make -n oci-infra-migrate-state wrote a backup"
[ -e "$R2_DIR/tfplan" ] || fail "make -n oci-infra-migrate-state deleted tfplan"

r2_migrate || fail "oci-infra-migrate-state failed on the happy path: $(cat "$R2_OUT")"
[ -e "$R2_DIR/tfplan" ] && fail "oci-infra-migrate-state kept a tfplan made against the old bucket"
MIGRATE_ARGV="$(sed -E 's/(state push \.state-backups\/)[^ ]*/\1<backup>/' "$TERRAFORM_ARGV_FILE" | tr '\n' '|')"
case "$MIGRATE_ARGV" in
  "state pull|init -reconfigure "*"s3=\"$R2_ENDPOINT\"}|state push .state-backups/<backup>|state pull|plan -var owner_alias=jdoe -input=false -detailed-exitcode|") : ;;
  *) fail "oci-infra-migrate-state ran an unexpected sequence: $MIGRATE_ARGV" ;;
esac
case "$(tr '\n' '|' < "$TERRAFORM_ENV_FILE")" in
  "AWS_ACCESS_KEY_ID=oci-fixture-key|AWS_SECRET_ACCESS_KEY=oci-fixture-secret|AWS_ACCESS_KEY_ID=r2-fixture-key|"*) : ;;
  *) fail "the old state was not read with the legacy key pair, then R2's: $(cat "$TERRAFORM_ENV_FILE")" ;;
esac
[ "$(grep -c 'r2-fixture-key' "$TERRAFORM_ENV_FILE")" -eq 4 ] ||
  fail "init, push, read-back and plan must all run with R2's key pair: $(cat "$TERRAFORM_ENV_FILE")"
grep -Eq 'fixture-(key|secret)' "$TERRAFORM_ARGV_FILE" &&
  fail "a key from an env file reached terraform's argv: $(cat "$TERRAFORM_ARGV_FILE")"
grep -Fq 'Migrated.' "$R2_OUT" || fail "oci-infra-migrate-state did not report success: $(cat "$R2_OUT")"

# A read-back that differs from the backup is refused before the plan.
R2_OTHER="$R2_DIR/other.fixture"
sed 's/"k3s"/"other"/' "$R2_STATE" > "$R2_OTHER"
if STUB_READBACK_FILE="$R2_OTHER" r2_migrate; then
  fail "oci-infra-migrate-state accepted a read-back that differs from the backup"
fi
grep -Fq 'plan ' "$TERRAFORM_ARGV_FILE" &&
  fail "oci-infra-migrate-state planned after a mismatched read-back: $(cat "$TERRAFORM_ARGV_FILE")"
grep -Fq "make oci-infra-reinit OWNER_ALIAS=jdoe OCI_BACKEND_ENV_FILE=.oci-backend.env.legacy" "$R2_OUT" ||
  fail "a failed migration does not print the rollback: $(cat "$R2_OUT")"

# Only lineage, serial and terraform_version may differ: terraform writes a
# new lineage at serial 1 into an empty key (measured on 1.16.3).
R2_RELINED="$R2_DIR/relined.fixture"
sed -e 's/"serial": 7/"serial": 1/' -e 's/d43ca9c4/0b0b0b0b/' "$R2_STATE" > "$R2_RELINED"
STUB_READBACK_FILE="$R2_RELINED" r2_migrate ||
  fail "oci-infra-migrate-state refused a read-back that differs only in lineage and serial: $(cat "$R2_OUT")"

# A plan with changes fails the migration and says how to go back.
if STUB_PLAN_EXIT=2 r2_migrate; then
  fail "oci-infra-migrate-state reported success with a non-empty plan"
fi
grep -Fq 'make oci-infra-reinit OWNER_ALIAS=jdoe OCI_BACKEND_ENV_FILE=.oci-backend.env.legacy' "$R2_OUT" ||
  fail "a non-empty migration plan does not print the rollback: $(cat "$R2_OUT")"

# Refusals that must stop before terraform: already on R2, no legacy file,
# and an env file that still describes the old bucket.
record_backend "$R2_ENDPOINT"
if r2_migrate; then fail "oci-infra-migrate-state ran against a checkout already on R2"; fi
[ -s "$TERRAFORM_ARGV_FILE" ] && fail "a second migration reached terraform: $(cat "$TERRAFORM_ARGV_FILE")"
record_backend "$LEGACY_ENDPOINT"
if r2_migrate OCI_LEGACY_BACKEND_ENV_FILE=missing.env; then
  fail "oci-infra-migrate-state ran without the legacy env file"
fi
[ -s "$TERRAFORM_ARGV_FILE" ] && fail "a migration without the legacy file reached terraform"
if r2_migrate OCI_BACKEND_ENV_FILE=.oci-backend.env.legacy; then
  fail "oci-infra-migrate-state migrated with an env file that still names the OCI bucket"
fi
[ -s "$TERRAFORM_ARGV_FILE" ] && fail "a migration to the OCI bucket reached terraform"
# The legacy file holds a key pair too; the sub-make that reads it runs the
# same prerequisite for it.
chmod 644 "$R2_DIR/.oci-backend.env.legacy"
if r2_migrate; then fail "oci-infra-migrate-state read a legacy env file others can read"; fi
[ -s "$TERRAFORM_ARGV_FILE" ] && fail "a migration with a loose legacy file reached terraform"
grep -Fq 'chmod 600 infra/oci/.oci-backend.env.legacy' "$R2_OUT" ||
  fail "the loose legacy file was refused for another reason: $(cat "$R2_OUT")"
chmod 600 "$R2_DIR/.oci-backend.env.legacy"

# The lock probe: conditional create, read, second conditional create, delete
# -- the lock's own lifecycle -- through a stub curl that answers from a list
# and records its argv and stdin. The key pair goes in on stdin, never argv.
CURL_LOG="$R2_DIR/curl.argv"
CURL_STDIN="$R2_DIR/curl.stdin"
CURL_CODES="$R2_DIR/curl.codes"
cat > "$TERRAFORM_STUB_DIR/curl" <<STUB
#!/usr/bin/env bash
printf '%s\n' "\$*" >> "$CURL_LOG"
cat >> "$CURL_STDIN"
code=\$(head -1 "$CURL_CODES"); sed -i.bak 1d "$CURL_CODES"
printf '%s' "\$code"
STUB
chmod +x "$TERRAFORM_STUB_DIR/curl"

lock_probe() {
  : > "$CURL_LOG"; : > "$CURL_STDIN"
  printf '%s\n' "$@" > "$CURL_CODES"
  r2_make lock-probe
}
lock_probe 200 200 412 204 ||
  fail "oci-infra-lock-probe failed on a bucket that honours If-None-Match: $(cat "$R2_OUT")"
[ "$(grep -c -- "-H If-None-Match: \*" "$CURL_LOG")" -eq 2 ] ||
  fail "the probe did not send two conditional creates: $(cat "$CURL_LOG")"
grep -Fq "aws:amz:auto:s3" "$CURL_LOG" || fail "the probe did not sign for region auto: $(cat "$CURL_LOG")"
grep -Fq "$R2_ENDPOINT/sre-simulator-tfstate/tflock-probe-" "$CURL_LOG" ||
  fail "the probe did not target the state bucket: $(cat "$CURL_LOG")"
grep -Fq 'fixture-secret' "$CURL_LOG" && fail "the probe put the secret in curl's argv"
grep -Fq 'user = "r2-fixture-key:r2-fixture-secret"' "$CURL_STDIN" ||
  fail "the probe did not hand curl the key pair on stdin"
if lock_probe 200 200 200 204; then
  fail "oci-infra-lock-probe passed a bucket that overwrote instead of answering 412"
fi
grep -Fq 'FAILED' "$R2_OUT" || fail "a failed probe does not say so: $(cat "$R2_OUT")"
rm -f "$TERRAFORM_STUB_DIR/curl"

echo "terraform gate checks passed."
