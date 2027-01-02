#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
WORKFLOW="$ROOT_DIR/.github/workflows/ci.yml"
MAKEFILE="$ROOT_DIR/make/quality.mk"
GATE_SCRIPT="$ROOT_DIR/scripts/e2e-local.sh"
CI_K3D_VALUES="$ROOT_DIR/helm/sre-simulator/values-ci-k3d.yaml"

fail() {
  echo "FAIL: $*" >&2
  exit 1
}

assert_contains() {
  local expected=$1 file=$2
  grep -Fq -- "$expected" "$file" || \
    fail "expected '$expected' in $file"
}

assert_not_contains() {
  local unexpected=$1 file=$2
  if grep -Fq -- "$unexpected" "$file"; then
    fail "did not expect '$unexpected' in $file"
  fi
}

node --check "$ROOT_DIR/scripts/playwright-live-e2e.mjs"
assert_contains "Promise.allSettled" "$ROOT_DIR/scripts/playwright-live-e2e.mjs"
assert_contains "Parallel users did not receive distinct scenarios" "$ROOT_DIR/scripts/playwright-live-e2e.mjs"

node --check "$ROOT_DIR/scripts/pentest-e2e.mjs"
assert_contains "node scripts/pentest-e2e.mjs" "$GATE_SCRIPT"

# free-e2e is the only browser gate. The Azure-backed live-e2e job and the
# AKS-pooled dependabot-e2e workflows are gone; keep them from coming back
# half-wired into ci-gate.
assert_not_contains "live-e2e:" "$WORKFLOW"
assert_not_contains "LIVE_E2E_ENABLED" "$WORKFLOW"
assert_not_contains "DEPENDABOT_E2E_ENABLED" "$WORKFLOW"
assert_not_contains 'select(.context == "dependabot-e2e")' "$WORKFLOW"
assert_not_contains "azure/login" "$WORKFLOW"
for removed in dependabot-e2e.yml dependabot-e2e-build.yml cleanup-e2e-namespaces.yml; do
  [[ ! -e "$ROOT_DIR/.github/workflows/$removed" ]] || \
    fail ".github/workflows/$removed should not exist"
done

# --- free-e2e: the credential-free k3d browser gate -------------------------
# free-e2e is what blocks merges for every PR, Dependabot and forks included.
assert_contains "free-e2e:" "$WORKFLOW"
assert_contains 'FREE_E2E_RESULT: ${{ needs.free-e2e.result }}' "$WORKFLOW"
assert_contains 'failed_jobs+=("free-e2e (${FREE_E2E_RESULT})")' "$WORKFLOW"
# The job's cluster, deploy and browser steps live in scripts/e2e-local.sh,
# which the job runs through `make test-e2e-local` -- the same target a laptop
# runs -- so everything below that used to be read off the job block is read
# off that script.
assert_contains "values-oci.yaml" "$GATE_SCRIPT"
assert_contains "values-ci-k3d.yaml" "$GATE_SCRIPT"
assert_contains $'test-e2e-local: ## ' "$MAKEFILE"
assert_contains $'\tbash scripts/e2e-local.sh' "$MAKEFILE"

# The gate host must stay a *.localhost name in both the workflow and the
# overlay it deploys. Only loopback and *.localhost are browser secure
# contexts; off one, Chromium hides crypto.randomUUID and crypto.subtle, which
# the chat and the anonymous fingerprint call unguarded, and the suite then
# times out with no 5xx, no failed request and no console error.
assert_contains 'LIVE_E2E_BASE_URL="http://${E2E_HOST}"' "$GATE_SCRIPT"
assert_contains 'readonly E2E_HOST=sre-simulator.localhost' "$GATE_SCRIPT"
# One definition: a workflow-level host would be ignored by the script and
# silently disagree with the chart.
assert_not_contains "E2E_HOST:" "$WORKFLOW"
assert_contains "host: sre-simulator.localhost" "$CI_K3D_VALUES"

# values-oci.yaml is a live Neon + OpenRouter profile. The gate holds neither
# credential, so the overlay has to carry the test-only JSON + mock-AI pair
# and clear both Secret names; helm-validate checks the rendered result.
# The database switch is checked inside its own block: other keys in the
# overlay may also say "enabled: false".
awk '/^database:/{in_db=1; next} /^[^ #]/{in_db=0} in_db && /^  enabled: false$/{found=1} END{exit !found}' \
  "$CI_K3D_VALUES" || fail "expected database.enabled: false in $CI_K3D_VALUES"
for required in \
  "mockMode: true" \
  "allowDeployedJsonStorageForTests: true"; do
  assert_contains "$required" "$CI_K3D_VALUES"
done
[[ "$(grep -Ec '^ +existingSecretName: ""$' "$CI_K3D_VALUES")" -eq 2 ]] || \
  fail "values-ci-k3d.yaml must clear both the database and OpenRouter Secret names"

# The profile's runtime-auth Secret is swapped for the one the gate generates
# each run, in both components, and the overlay is the only place that says
# so: a second copy as --set flags in the workflow would drift from it.
[[ "$(grep -Ec '^ +existingSecretName: free-e2e-runtime$' "$CI_K3D_VALUES")" -eq 2 ]] || \
  fail "values-ci-k3d.yaml must point both auth blocks at free-e2e-runtime"
assert_contains "free-e2e-runtime \\" "$GATE_SCRIPT"
assert_not_contains "auth.existingSecretName=" "$WORKFLOW"
assert_not_contains "auth.existingSecretName=" "$GATE_SCRIPT"
# k3d has no Cloudflare in front, so nothing sets CF-Connecting-IP: with
# proxy trust left on, every AI call 400s and anonymous Easy 503s.
[[ "$(grep -Ec '^  trustProxyHeaders: false$' "$CI_K3D_VALUES")" -eq 2 ]] || \
  fail "values-ci-k3d.yaml must turn proxy trust off in both components"
for required in \
  "requireAnonymousClientIp: false" \
  "turnstileTestMode: true" \
  "localTestVerificationEnabled: true"; do
  assert_contains "$required" "$CI_K3D_VALUES"
done

# The whole point of free-e2e is that it needs nothing privileged: no GitHub
# Environment, no cloud login, no repository secret. Assert that block-scoped,
# because a `secrets.` reference anywhere else in ci.yml is legitimate.
free_e2e_block="$(
  awk '
    /^  free-e2e:$/ { inside = 1 }
    inside && /^  [a-z0-9-]+:$/ && !/^  free-e2e:$/ { inside = 0 }
    inside { print }
  ' "$WORKFLOW"
)"
[[ -n "$free_e2e_block" ]] || fail "could not extract the free-e2e job block"
for forbidden in "secrets." "environment:" "azure/login"; do
  if grep -Fq -- "$forbidden" <<<"$free_e2e_block"; then
    fail "free-e2e must stay credential-free but references '$forbidden'"
  fi
done

# The job block is only half of the job. A composite action it `uses:` runs in
# the same runner with the same permissions, so a credential could be picked up
# there instead and the block-scoped scan above would never see it. Follow every
# local action the block reaches and scan it too. `environment:` is not
# checked in action files: it is a job-level key that cannot appear there, and
# the word occurs in prose ("environment variable") in one of the descriptions.
#
# "Reaches", not "references": a composite action can itself `uses: ./...` a
# second one, which runs with the same permissions and is just as invisible to
# the block-scoped scan. Neither of today's two actions does, so this walk
# visits exactly the two the job names -- but a one-hop scan would be a
# guarantee that quietly stops holding the first time someone factors a step
# out into a nested action, which is precisely when nobody re-reads this file.
# Folded first, then grepped. GitHub accepts `uses:` as a block scalar with
# the reference on the following, more-indented lines, and that is the house
# style here for long SHA-pinned refs -- ci.yml alone writes `uses: >-` 39
# times, and setup-bun-toolchain/action.yml three. Today every local `./`
# reference happens to be short enough to sit on one line, so a single-line
# grep reads them all; the first nested local action written in the
# surrounding style would be skipped silently, and a skipped action is exactly
# the one this walk exists to read.
#
# Joined with a space, which is what YAML folding does, so a reference that
# really was wrapped comes back as two fields and still cannot masquerade as
# a `./` path.
fold_block_scalars() {
  awk '
    function flush() {
      if (pending) { print prefix "uses: " buf; pending = 0; buf = "" }
    }
    {
      indent = match($0, /[^ ]/) - 1
      if (indent < 0) { indent = 0 }
    }
    pending && /^[[:space:]]*$/ { next }
    pending && indent > key_indent {
      value = $0
      sub(/^[[:space:]]+/, "", value)
      sub(/[[:space:]]+$/, "", value)
      buf = (buf == "" ? value : buf " " value)
      next
    }
    pending { flush() }
    /^[[:space:]]*-?[[:space:]]*uses:[[:space:]]*[>|][-+0-9]*[[:space:]]*$/ {
      key_indent = index($0, "uses:") - 1
      prefix = substr($0, 1, key_indent)
      pending = 1
      buf = ""
      next
    }
    { print }
    END { flush() }
  '
}

collect_local_uses() {
  fold_block_scalars |
    grep -Eo 'uses: \./[^[:space:]]+' | sed 's|^uses: \./||' | sort -u
}

free_e2e_actions="$( collect_local_uses <<<"$free_e2e_block" )"
[[ -n "$free_e2e_actions" ]] || \
  fail "expected free-e2e to reuse the repository's composite actions"

pending=()
while IFS= read -r action_dir; do
  [[ -n "$action_dir" ]] && pending+=("$action_dir")
done <<<"$free_e2e_actions"

scanned_actions=""
while [[ ${#pending[@]} -gt 0 ]]; do
  action_dir="${pending[0]}"
  pending=("${pending[@]:1}")
  # A cycle between two local actions would otherwise spin here forever.
  case " ${scanned_actions} " in
    *" ${action_dir} "*) continue ;;
  esac
  scanned_actions="${scanned_actions} ${action_dir}"

  action_file="$ROOT_DIR/$action_dir/action.yml"
  [[ -f "$action_file" ]] || action_file="$ROOT_DIR/$action_dir/action.yaml"
  [[ -f "$action_file" ]] || \
    fail "free-e2e reaches ./$action_dir but no action.yml exists there"
  for forbidden in "secrets." "azure/login"; do
    if grep -Fq -- "$forbidden" "$action_file"; then
      fail "free-e2e runs ./$action_dir, which references '$forbidden'"
    fi
  done

  # A local `uses:` inside a composite action resolves against the repository
  # root, the same as one in the workflow, so the path needs no rebasing.
  while IFS= read -r nested_dir; do
    [[ -n "$nested_dir" ]] && pending+=("$nested_dir")
  done < <(collect_local_uses <"$action_file")
done
grep -Fq -- "run: make test-e2e-local" <<<"$free_e2e_block" || \
  fail "free-e2e must run the gate via make test-e2e-local"
assert_contains "make --no-print-directory test-e2e-live" "$GATE_SCRIPT"

# The script runs with the job's permissions, so it is held to the same
# credential-free rule as the block and its actions. `secrets.` would be a
# workflow expression and cannot work here, so finding it means someone
# pasted a step back in; a cloud login or a read of GITHUB_ENV/GITHUB_TOKEN
# would carry something in from outside the run.
for forbidden in "secrets." "azure/login" "az login" "GITHUB_TOKEN" "GITHUB_ENV"; do
  if grep -Fq -- "$forbidden" "$GATE_SCRIPT"; then
    fail "scripts/e2e-local.sh must stay credential-free but references '$forbidden'"
  fi
done

# Why this assertion exists: actions/checkout's default is to write the
# workflow GITHUB_TOKEN into .git/config, and free-e2e must not carry it. The
# build context is not the path that matters -- `.dockerignore` excludes
# `.git` -- but free-e2e runs the PR's own code straight on the runner, at
# `make install` and again at `make test-e2e-live`, and that code could read
# the file out of the workspace. The job needs no git credentials, so the
# write would be pure exposure, and harden-runner's `egress-policy: audit`
# records egress rather than blocking it.
grep -Fq -- "persist-credentials: false" <<<"$free_e2e_block" || \
  fail "free-e2e's checkout must set persist-credentials: false"

# The Postgres phase. After the browser suite passes on JSON storage the job
# redeploys the same release onto a real database, which is the only place
# anything proves that database.driver reaches STORAGE_BACKEND and that
# initStorage() runs its migrations from inside a pod --
# integration-test-postgres drives the stores directly and never boots the
# chart.
#
# Each assertion below guards a way the phase could report success while
# proving nothing:
#
#   - without --set-string database.driver=postgres the phase would test the
#     chart's default driver rather than the one it names;
#   - with allowDeployedJsonStorageForTests still true the backend is allowed
#     to fall back to the JSON stores, and every later assertion passes
#     against a database nothing ever touched;
#   - reading the Deployment spec instead of the pod log would confirm only
#     that helm rendered the value, not that the process acted on it.
for required in \
  "--set-string database.driver=postgres" \
  "--set backend.allowDeployedJsonStorageForTests=false" \
  "[storage] backend=postgres ready" \
  "SELECT name FROM _migrations ORDER BY name"; do
  assert_contains "$required" "$GATE_SCRIPT"
done

assert_contains "test-e2e-install:" "$MAKEFILE"
assert_contains "test-e2e-live:" "$MAKEFILE"
assert_contains "LIVE_E2E_AUTH_SESSION_SECRET is required." "$MAKEFILE"

echo "browser E2E gate checks passed."
