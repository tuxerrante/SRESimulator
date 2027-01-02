#!/usr/bin/env bash
# Prints one secret from the owner's password manager, like `op read`:
#   read-secret.sh op://<vault>/<item>/<field>   1Password
#   read-secret.sh bw://<item>/<field>           Bitwarden: a custom field;
#                                                `password` is first that of a login
set -euo pipefail

fail() {
  echo "error: $*" >&2
  exit 1
}

ref="${1:-}"
case "$ref" in
  op://?*/?*/?*)
    value="$(op read --no-newline "$ref")" || fail "op read failed; is 1Password CLI signed in?" ;;
  bw://?*/?*)
    item="${ref#bw://}"; field="${item##*/}"; item="${item%/*}"
    # `bw get item` also matches longer names, so the exact one is picked here.
    # The client reads its local copy: without this, a changed secret is the old one.
    bw --nointeraction sync >/dev/null || echo "warning: no sync, reading the last copy of Bitwarden" >&2
    items="$(bw --nointeraction list items --search "$item")" \
      || fail "Bitwarden is not open. Run: export BW_SESSION=\"\$(bw unlock --raw)\""
    value="$(printf '%s' "$items" | jq -rj --arg item "$item" --arg field "$field" '
      [.[] | select(.name == $item)]
      | if length == 1 then .[0] else error("\(length) items are named \($item)") end
      | [select($field == "password") | .login.password]
        + [.fields[]? | select(.name == $field).value]
      | map(select(. != null and . != "")) | first // ""')" || fail "cannot read $ref" ;;
  *) fail "expected op://vault/item/field or bw://item/field, got '$ref'" ;;
esac
[ -n "$value" ] || fail "$ref is empty"
printf '%s\n' "$value"
