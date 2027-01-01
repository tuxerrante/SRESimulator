import { useSyncExternalStore } from "react";

const QUERY = "(any-pointer: coarse)";

function subscribe(onChange: () => void): () => void {
  const query = globalThis.matchMedia?.(QUERY);
  query?.addEventListener("change", onChange);
  return () => query?.removeEventListener("change", onChange);
}

/** Whether the player can point with a finger, as `any-pointer-coarse:` in CSS: also on a laptop with a touch screen. */
export function useTouchScreen(): boolean {
  return useSyncExternalStore(subscribe, () => globalThis.matchMedia?.(QUERY).matches ?? false, () => false);
}
