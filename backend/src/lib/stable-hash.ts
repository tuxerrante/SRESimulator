// Bounds the hash loop: names are short, and the input reaches here from a
// player-typed command.
const MAX_HASH_INPUT = 256;

/** 32-bit FNV-1a, finalised: stable per name, so IDs and pod IPs never change between calls. */
export function fnv1a(text: string, seed = 0x811c9dc5): number {
  let hash = seed;
  for (let i = 0; i < MAX_HASH_INPUT; i++) {
    if (i >= text.length) break;
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  // murmur3 finaliser: similar names (master-0, master-1) get unrelated values.
  hash ^= hash >>> 16;
  hash = Math.imul(hash, 0x85ebca6b);
  hash ^= hash >>> 13;
  hash = Math.imul(hash, 0xc2b2ae35);
  hash ^= hash >>> 16;
  return hash >>> 0;
}

export function hex16(text: string): string {
  return (
    fnv1a(text).toString(16).padStart(8, "0") +
    fnv1a(text, 0x01000193).toString(16).padStart(8, "0")
  );
}

/** A Kubernetes-style UID (a version 4 UUID), stable per seed. */
export function uuidOf(seed: string): string {
  return (hex16(`uid-${seed}`) + hex16(`uid2-${seed}`)).replace(
    /^(.{8})(.{4}).(.{3}).(.{3})(.{12})$/,
    "$1-$2-4$3-a$4-$5",
  );
}

// The alphabet of Kubernetes generated name suffixes (k8s.io/apimachinery rand.String).
const NAME_ALPHABET = "bcdfghjklmnpqrstvwxz2456789";

/** A generated-name suffix (`-7d9f8b6c4d`), stable per seed. */
export function nameSuffix(seed: string, length: number): string {
  let out = "";
  for (let i = 0; i < length; i++) out += NAME_ALPHABET[fnv1a(`${seed}#${i}`) % NAME_ALPHABET.length];
  return out;
}
