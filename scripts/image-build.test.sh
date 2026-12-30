#!/usr/bin/env bash
# Checks on how the images are built and published: the release workflow, its
# build cache rules and the single Bun version pin.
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
  grep -Fq -- "$needle" "$file" || fail "expected '$needle' in $file"
}

assert_not_contains() {
  local needle=$1 file=$2
  if grep -Fq -- "$needle" "$file"; then
    fail "did not expect '$needle' in $file"
  fi
}

run_workflow_buildx_cache_order_check() {
  # The gha cache needs a buildx builder. Match any SHA pin so Dependabot
  # bumps do not break this check; ensure-sha-pinned-actions enforces pinning.
  # Join a folded `uses: >-` value onto its key line so only a real `uses:`
  # entry matches, not text inside a run block.
  # Not a pipe: grep -q leaves at the first match, and with pipefail an awk
  # still writing then fails the check.
  grep -Eq '^[[:space:]]+(- )?uses:[[:space:]]+docker/setup-buildx-action@[0-9a-f]{40}([[:space:]]+#.*)?$' \
    <(awk '/^[[:space:]]+(- )?uses:[[:space:]]+>-[[:space:]]*$/ { getline v; sub(/^[[:space:]]+/, "", v); sub(/>-[[:space:]]*$/, v) } { print }' \
      "$ROOT_DIR/.github/workflows/helm-integration.yml") ||
    fail "helm-integration.yml must set up buildx with a SHA-pinned action"

  # The trusted release publish must not consume any mutable cache that a
  # pull-request run can write. GHCR permissions are not scoped per tag, so
  # no registry cache ref is safe to import there.
  if grep -nE '^[[:space:]]*cache-(from|to):' "$ROOT_DIR/.github/workflows/build-push.yml" >/dev/null 2>&1; then
    fail "the release build must not import or export a build cache"
  fi

  # Cache export is an optimization; BuildKit defaults ignore-error to false,
  # so a transient cache outage would otherwise fail the whole job.
  for workflow in helm-integration; do
    if grep -nE 'type=gha[^"]*mode=max$' \
      "$ROOT_DIR/.github/workflows/${workflow}.yml" >/dev/null 2>&1; then
      fail "${workflow}.yml must export the gha cache with ignore-error=true"
    fi
  done

  python3 - "$ROOT_DIR" <<'PY'
import pathlib
import re
import sys

root = pathlib.Path(sys.argv[1])
failures = []

for workflow in sorted((root / ".github" / "workflows").glob("*.yml")):
    in_jobs = False
    current_job = None
    saw_buildx = False

    for line_number, line in enumerate(workflow.read_text().splitlines(), 1):
        if line == "jobs:":
            in_jobs = True
            continue
        if not in_jobs:
            continue

        job_match = re.match(r"^  ([A-Za-z0-9_-]+):\s*$", line)
        if job_match:
            current_job = job_match.group(1)
            saw_buildx = False
            continue

        if "docker/setup-buildx-action@" in line:
            saw_buildx = True
            continue

        if "cache-to:" in line and current_job and not saw_buildx:
            failures.append(f"{workflow.relative_to(root)}:{line_number}: "
                            f"job {current_job} uses cache-to before setup-buildx-action")

if failures:
    print("\n".join(failures), file=sys.stderr)
    sys.exit(1)
PY
}

run_multi_arch_release_check() {
  local workflow="$ROOT_DIR/.github/workflows/build-push.yml"

  # The OCI free-tier box is an aarch64 A1.Flex. Until this workflow published
  # arm64, every GHCR image was amd64-only and the pods there would have died
  # with "exec format error" -- a CrashLoopBackOff with no other clue.
  assert_contains "platform: linux/amd64" "$workflow"
  assert_contains "platform: linux/arm64" "$workflow"

  # Native runners, not emulation. A QEMU leg would still produce a correct
  # arm64 image, so nothing downstream would notice -- it would just take
  # 5-15x longer on a Bun + Next.js build and eventually time out. That makes
  # it exactly the kind of regression a human reviewer waves through.
  assert_contains "runner: ubuntu-24.04-arm" "$workflow"
  if grep -q "setup-qemu-action" "$workflow"; then
    fail "the release build must use native arm64 runners, not QEMU emulation"
  fi

  # Each architecture pushes by digest and the merge job applies the only tag.
  # If a per-architecture leg ever tags directly, the two runners race for one
  # tag and the loser's architecture disappears from the registry -- the
  # manifest is simply overwritten, with no error anywhere.
  assert_contains "push-by-digest=true" "$workflow"
  assert_contains "docker buildx imagetools create" "$workflow"

  # oci-deploy.sh reads the origin of an image from these labels. In a
  # workflow_run event github.sha is the default branch, not the release.
  assert_contains "org.opencontainers.image.revision=\${{ env.REVISION }}" "$workflow"
  assert_contains "REVISION: \${{ github.event.workflow_run.head_sha }}" "$workflow"

  # The registry owner is lowercased exactly once, in resolve-release-tag, and
  # both jobs consume that output. GHCR rejects an uppercase path component,
  # and a digest pushed under one spelling cannot be assembled under another --
  # so reverting either wiring to a raw ${{ github.repository_owner }} breaks
  # a release for any owner whose login is not already lowercase, which is
  # nothing a same-owner test run would ever surface.
  assert_contains "tr '[:upper:]' '[:lower:]'" "$workflow"
  assert_contains 'owner: ${{ steps.owner.outputs.owner }}' "$workflow"
  owner_refs="$(grep -c 'needs.resolve-release-tag.outputs.owner' "$workflow")"
  if [ "$owner_refs" -ne 2 ]; then
    fail "expected both IMAGE_REF definitions to consume the normalized owner output, found $owner_refs reference(s)"
  fi
  if grep -q 'ghcr.io/${{ github.repository_owner' "$workflow"; then
    fail "an image reference bypasses the lowercased owner output"
  fi

  # Two properties of the platform verification that a rewrite would quietly
  # drop, both of which make a correct image fail or a broken one pass:
  #
  #   - the platform set is compared with jq, not grepped out of the JSON. The
  #     OCI descriptor marshals `architecture` before `os`, so any assertion
  #     written against a field order is one upstream struct change away from
  #     failing on an image that is perfectly fine.
  #   - attestation manifests carry platform.os == "unknown" and must be
  #     filtered out. Without the filter the set difference still succeeds, so
  #     dropping it is invisible until it is not.
  assert_contains 'select(.platform.os != "unknown")' "$workflow"
  assert_contains '"\(.platform.os)/\(.platform.architecture)"' "$workflow"
  if grep -Eq 'grep .*"architecture":' "$workflow"; then
    fail "the platform check must use jq, not a field-order-sensitive grep"
  fi

  # The published tag is verified twice over, and the earlier of the two is
  # the one that matters: it reads each digest's own platform *before*
  # imagetools create, so a pair of same-platform digests -- which satisfies
  # the count check -- never reaches a tag. Verification only after publishing
  # leaves a broken ${RELEASE_TAG} live until someone notices.
  # Anchored on the flag, not the bare template: the comment above the loop
  # names the template too, so a bare match would be satisfied by prose after
  # the code it describes had been rewritten.
  assert_contains "--format '{{json .Image}}'" "$workflow"
  python3 - "$workflow" <<'PY_INNER'
import sys

text = open(sys.argv[1]).read()
probe = text.index("--format '{{json .Image}}'")
publish = text.index("docker buildx imagetools create \"${tag_args[@]}\"")
if probe > publish:
    print("the per-digest platform probe must run before imagetools create, "
          "or a broken tag is published before anything checks it",
          file=sys.stderr)
    sys.exit(1)
PY_INNER

  # The per-digest read must stay JSON-shaped. A by-digest push normally
  # lands an OCI index -- buildx attaches a provenance attestation by default
  # -- and imagetools drops the attestation, so a single-platform leg still
  # answers the scalar `.Image.OS` template correctly and reverting looks
  # harmless. It is not: on a digest carrying two real platforms `.Image` is a
  # map, the scalar template prints "<no value>/<no value>" *and exits 0*, and
  # the set difference below then reports both architectures missing while
  # naming neither cause. Verified against a local registry: single-platform
  # index -> linux/amd64, two-platform index -> <no value>/<no value>, exit 0.
  if grep -q '{{.Image.OS}}' "$workflow"; then
    fail "the per-digest platform read must use {{json .Image}}; the scalar template yields '<no value>' with exit 0 on a multi-platform digest"
  fi

  # Each leg pushes exactly one architecture, and the merge names one digest
  # per architecture. A leg that pushed both would satisfy the count check and
  # the set difference, so the refusal has to be explicit.
  assert_contains 'Each matrix leg must push exactly one,' "$workflow"

  # `outputs:` is a comma-separated list, and a YAML folded scalar (`>-`)
  # joins its lines with a SPACE. Written that way the value carries a
  # " name-canonical" key that BuildKit does not recognise, and the image is
  # pushed under a name nobody can assemble. The double-quoted backslash
  # continuation is the one YAML form that joins with nothing, so the absence
  # of a space here is a correctness property, not formatting.
  python3 - "$workflow" <<'PY_INNER'
import re
import sys

lines = open(sys.argv[1]).read().splitlines()
# `outputs:` with a value on the same line -- not the job-level `outputs:`
# mapping key in resolve-release-tag, which is a different thing that happens
# to share a name.
index = next(
    (
        i for i, line in enumerate(lines)
        if re.match(r"^\s*outputs:\s*\S", line)
    ),
    None,
)
if index is None:
    print("the release build step has no outputs: value, so nothing is "
          "pushed by digest", file=sys.stderr)
    sys.exit(1)

current = lines[index].split("outputs:", 1)[1].strip()
if current.startswith((">", "|")):
    print("outputs: must not use a folded or literal block scalar -- folding "
          "inserts a space into the comma-separated list", file=sys.stderr)
    sys.exit(1)

# Join exactly the way YAML does: a trailing backslash inside a double-quoted
# scalar continues the line with no separator at all.
value = ""
while current.endswith("\\"):
    value += current[:-1]
    index += 1
    current = lines[index].strip()
value = (value + current).strip().strip('"')

if ", " in value or " ," in value:
    print("outputs: contains a space beside a comma: %r" % value,
          file=sys.stderr)
    sys.exit(1)
for key in ("push-by-digest=true", "name-canonical=true", "push=true"):
    if key not in value:
        print("outputs: is missing %s: %r" % (key, value), file=sys.stderr)
        sys.exit(1)
PY_INNER
}

# Usage: run_bun_version_single_source_check [root]
# root defaults to the repository; the fixture check passes a throwaway one.
run_bun_version_single_source_check() {
  python3 - "${1:-$ROOT_DIR}" <<'PY'
import pathlib
import subprocess
import sys

root = pathlib.Path(sys.argv[1])
bun_version = (root / ".bun-version").read_text().strip()

# The two Dockerfiles need a literal ARG default: BuildKit resolves the `FROM`
# of the bun stage before any RUN guard could report a friendly error, so an
# empty default makes every caller that forgets --build-arg fail with an
# opaque "invalid reference format". The literal is allowed only in the exact
# `ARG BUN_VERSION=<pinned>` form and is asserted to match .bun-version below,
# so it cannot drift.
dockerfiles = {"backend/Dockerfile", "frontend/Dockerfile"}
allowed = {".bun-version"} | dockerfiles
failures = []

for relative in sorted(dockerfiles):
    text = (root / relative).read_text()
    expected = "ARG BUN_VERSION=%s\n" % bun_version
    if expected not in text:
        failures.append(
            "%s must pin the same default as .bun-version (%s)"
            % (relative, bun_version)
        )
    for line in text.splitlines():
        if bun_version in line and line.strip() != expected.strip():
            failures.append(
                "%s may only contain the Bun version in the ARG default: %s"
                % (relative, line.strip())
            )

tracked_files = subprocess.check_output(
    ["git", "-C", str(root), "ls-files"],
    text=True,
).splitlines()

for relative in tracked_files:
    if relative in allowed or relative.endswith("/bun.lock"):
        continue
    path = root / relative
    try:
        text = path.read_text()
    except UnicodeDecodeError:
        continue
    # Only a line that names Bun pins it (BUN_VERSION=, bun-version:,
    # oven/bun:...). Another tool's pin can share the number, such as
    # AGE_VERSION=v1.4.0 in versions.env, and must not trip this.
    for number, line in enumerate(text.splitlines(), 1):
        if bun_version in line and "bun" in line.lower():
            failures.append("%s:%d: %s" % (relative, number, line.strip()))

if failures:
    print(
        "Bun version literals must come from .bun-version; found "
        + bun_version
        + " in:\n"
        + "\n".join(failures),
        file=sys.stderr,
    )
    sys.exit(1)
PY
}

# The Bun literal guard flags a Bun pin and ignores another tool's pin that
# happens to share the version number.
run_bun_version_guard_scope_check() {
  local fixture="$TMP_DIR/bun-guard-fixture" out="$TMP_DIR/bun-guard.out" dir
  rm -rf "$fixture"
  mkdir -p "$fixture/backend" "$fixture/frontend" "$fixture/ci"
  git -C "$fixture" init -q
  printf '9.8.7\n' >"$fixture/.bun-version"
  for dir in backend frontend; do
    printf 'ARG BUN_VERSION=9.8.7\n' >"$fixture/$dir/Dockerfile"
  done
  printf '# renovate: datasource=github-releases depName=FiloSottile/age\nAGE_VERSION=v9.8.7\n' \
    >"$fixture/versions.env"
  git -C "$fixture" add -A
  if ! run_bun_version_single_source_check "$fixture" >"$out" 2>&1; then
    cat "$out" >&2
    fail "an unrelated pin with the Bun version number must not trip the Bun guard"
  fi

  printf 'with:\n  bun-version: 9.8.7\n' >"$fixture/ci/workflow.yml"
  git -C "$fixture" add -A
  if run_bun_version_single_source_check "$fixture" >"$out" 2>&1; then
    fail "a literal bun-version pin outside .bun-version must trip the Bun guard"
  fi
  assert_contains "ci/workflow.yml:2: bun-version: 9.8.7" "$out"
  assert_not_contains "versions.env" "$out"
}

run_workflow_buildx_cache_order_check
run_bun_version_single_source_check
run_bun_version_guard_scope_check
run_multi_arch_release_check
echo "image build tests passed."
