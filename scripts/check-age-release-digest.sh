#!/usr/bin/env bash
# Download the age linux/arm64 release tarball for AGE_VERSION and compare its
# sha256 with AGE_LINUX_ARM64_SHA256, both from versions.env.
#
# The Neon backup job's init container makes the same comparison every night
# and fails the backup on a mismatch. This runs it in CI, so an AGE_VERSION
# bump (by hand or by Renovate, which cannot recompute the digest) fails the
# pull request with the digest to paste, instead of failing the first nightly
# backup after the merge.
#
# Needs network access to github.com and nothing else.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

versions="$(bash "$ROOT_DIR/scripts/platform-versions.sh")"
read_value() {
  sed -n "s/^$1=//p" <<<"$versions"
}
version="$(read_value AGE_VERSION)"
expected="$(read_value AGE_LINUX_ARM64_SHA256)"

if [ -z "$version" ] || [ -z "$expected" ]; then
  echo "::error::AGE_VERSION and AGE_LINUX_ARM64_SHA256 must both be set in versions.env." >&2
  exit 1
fi

url="https://github.com/FiloSottile/age/releases/download/${version}/age-${version}-linux-arm64.tar.gz"
tmp="$(mktemp "${TMPDIR:-/tmp}/age-release.XXXXXX")"
trap 'rm -f "$tmp"' EXIT

if ! curl -fsSL --retry 3 --retry-all-errors -o "$tmp" "$url"; then
  echo "::error::Could not download ${url}. Is ${version} a published age release?" >&2
  exit 1
fi

if command -v sha256sum >/dev/null 2>&1; then
  actual="$(sha256sum "$tmp" | cut -d' ' -f1)"
else
  actual="$(shasum -a 256 "$tmp" | cut -d' ' -f1)"
fi

if [ "$actual" != "$expected" ]; then
  echo "::error::The age ${version} linux/arm64 tarball digest does not match versions.env." >&2
  echo "  url:      ${url}" >&2
  echo "  expected: ${expected}" >&2
  echo "  actual:   ${actual}" >&2
  echo "If AGE_VERSION was bumped on purpose, set in versions.env:" >&2
  echo "  AGE_LINUX_ARM64_SHA256=${actual}" >&2
  exit 1
fi

echo "age ${version} linux/arm64 digest matches versions.env (${actual})."
