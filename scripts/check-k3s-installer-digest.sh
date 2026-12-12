#!/usr/bin/env bash
# Download the k3s install.sh tagged for K3S_VERSION and compare its sha256
# with K3S_INSTALL_SCRIPT_SHA256, both from versions.env.
#
# cloud-init makes the same comparison at boot and refuses to run a mismatched
# installer, but only on a real instance. This runs it in CI, so a K3S_VERSION
# bump (by hand or by Renovate, which cannot recompute the digest) fails the
# pull request with the digest to paste, instead of failing a fresh box.
#
# Needs network access to raw.githubusercontent.com and nothing else.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

versions="$(bash "$ROOT_DIR/scripts/platform-versions.sh")"
read_value() {
  sed -n "s/^$1=//p" <<<"$versions"
}
k3s_version="$(read_value K3S_VERSION)"
expected="$(read_value K3S_INSTALL_SCRIPT_SHA256)"
url="$(read_value K3S_INSTALL_SCRIPT_URL)"

if [ -z "$expected" ]; then
  echo "::error::K3S_INSTALL_SCRIPT_SHA256 is not set in versions.env." >&2
  exit 1
fi

tmp="$(mktemp "${TMPDIR:-/tmp}/k3s-install.XXXXXX")"
trap 'rm -f "$tmp"' EXIT

if ! curl -fsSL --retry 3 --retry-all-errors -o "$tmp" "$url"; then
  echo "::error::Could not download ${url}. Is ${k3s_version} a published k3s tag?" >&2
  exit 1
fi

if command -v sha256sum >/dev/null 2>&1; then
  actual="$(sha256sum "$tmp" | cut -d' ' -f1)"
else
  actual="$(shasum -a 256 "$tmp" | cut -d' ' -f1)"
fi

if [ "$actual" != "$expected" ]; then
  echo "::error::The k3s ${k3s_version} installer digest does not match versions.env." >&2
  echo "  url:      ${url}" >&2
  echo "  expected: ${expected}" >&2
  echo "  actual:   ${actual}" >&2
  echo "If K3S_VERSION was bumped on purpose, set in versions.env:" >&2
  echo "  K3S_INSTALL_SCRIPT_SHA256=${actual}" >&2
  exit 1
fi

echo "k3s ${k3s_version} installer digest matches versions.env (${actual})."
