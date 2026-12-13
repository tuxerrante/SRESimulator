"use client";

import { useEffect, useState } from "react";
import { fetchJsonObject } from "@/lib/api-client";

interface PollOptions {
  /** Poll period while the tab is visible. */
  intervalMs: number;
  /** Floor between reads, so returning to the tab cannot outpace the poll. */
  minRefreshMs: number;
  /** Message `fetchJsonObject` uses when the body is unreadable. */
  errorMessage: string;
  /**
   * Keep the last answer when a read fails instead of clearing it. For a state
   * whose failure mode is the outage it describes (the maintenance banner), a
   * failed read is not evidence the state ended.
   */
  keepLastOnError?: boolean;
  /**
   * Stop polling once the visitor has given no input (pointer, key, wheel,
   * touch, scroll, or returning to the tab) for this long, and poll again on
   * the next one. For an endpoint whose read reaches the database, so an open
   * tab nobody is using does not keep it awake.
   */
  pauseWhenIdleMs?: number;
}

const INPUT_EVENTS = ["pointerdown", "pointermove", "keydown", "wheel", "touchstart", "scroll"] as const;

/**
 * Reads a public JSON endpoint at mount, every `intervalMs` while the tab is
 * visible and again when it becomes visible. Hidden tabs poll nothing; the
 * visibility listener catches them up.
 *
 * Failures are deliberately silent: the endpoints this serves explain the
 * site's state rather than being features of it, so failing to read one must
 * never look like the game is broken, and it is not worth an error report on
 * every visit.
 */
export function usePolledJson<T>(
  url: string,
  { intervalMs, minRefreshMs, errorMessage, keepLastOnError = false, pauseWhenIdleMs }: PollOptions,
): T | null {
  const [value, setValue] = useState<T | null>(null);

  useEffect(() => {
    let cancelled = false;
    let lastReadAtMs = 0;
    let lastInputAtMs = Date.now();
    const isIdle = () =>
      pauseWhenIdleMs !== undefined && Date.now() - lastInputAtMs >= pauseWhenIdleMs;

    // Reads can overlap (a slow one still pending when the next poll fires), so
    // each settles only if no later-started read has settled first: a delayed
    // "inactive" must not overwrite a newer "active" mid-rollout.
    let startedReads = 0;
    let settledRead = 0;
    const settles = (read: number) => {
      if (cancelled || read < settledRead) return false;
      settledRead = read;
      return true;
    };

    const refresh = async () => {
      const nowMs = Date.now();
      if (nowMs - lastReadAtMs < minRefreshMs) {
        return;
      }
      lastReadAtMs = nowMs;
      const read = ++startedReads;
      try {
        const body = (await fetchJsonObject(url, { cache: "no-store" }, errorMessage)) as unknown as T;
        if (settles(read)) {
          setValue(body);
        }
      } catch {
        if (settles(read) && !keepLastOnError) {
          setValue(null);
        }
      }
    };

    const refreshIfVisible = () => {
      if (document.visibilityState !== "hidden" && !isIdle()) {
        void refresh();
      }
    };

    // An idle tab catches up on its first input instead of waiting a period.
    const onInput = () => {
      const wasIdle = isIdle();
      lastInputAtMs = Date.now();
      if (wasIdle) refreshIfVisible();
    };
    const onVisibilityChange = () => {
      if (document.visibilityState !== "hidden") lastInputAtMs = Date.now();
      refreshIfVisible();
    };

    void refresh();
    const intervalId = window.setInterval(refreshIfVisible, intervalMs);
    document.addEventListener("visibilitychange", onVisibilityChange);
    if (pauseWhenIdleMs !== undefined) {
      for (const type of INPUT_EVENTS) {
        // Capture, so scrolling inside a panel counts: scroll does not bubble.
        window.addEventListener(type, onInput, { passive: true, capture: true });
      }
    }

    return () => {
      cancelled = true;
      window.clearInterval(intervalId);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      for (const type of INPUT_EVENTS) {
        window.removeEventListener(type, onInput, { capture: true });
      }
    };
  }, [url, intervalMs, minRefreshMs, errorMessage, keepLastOnError, pauseWhenIdleMs]);

  return value;
}
