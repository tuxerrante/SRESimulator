"use client";

import { useEffect, useState } from "react";
import { fetchJsonObject, HttpStatusError } from "@/lib/api-client";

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
   * tab nobody is using does not keep it awake. An unanswered read suspends
   * the pause, so the tab notices when the server is back.
   */
  pauseWhenIdleMs?: number;
}

interface PolledJson<T> {
  value: T | null;
  /** Reads about a poll period apart went unanswered, and none was answered since. */
  serverDown: boolean;
}

/** A 4xx (the rate limit) is an answer, and a browser that is offline proves nothing. */
function isUnanswered(error: unknown): boolean {
  if (error instanceof HttpStatusError) return error.status >= 500;
  return navigator.onLine;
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
export function usePolledJson<T>(url: string, options: PollOptions): T | null {
  return usePolledJsonState<T>(url, options).value;
}

/** `usePolledJson` for a caller that also reports a server that stopped answering. */
export function usePolledJsonState<T>(
  url: string,
  { intervalMs, minRefreshMs, errorMessage, keepLastOnError = false, pauseWhenIdleMs }: PollOptions,
): PolledJson<T> {
  const [value, setValue] = useState<T | null>(null);
  const [serverDown, setServerDown] = useState(false);

  useEffect(() => {
    let cancelled = false;
    let lastReadAtMs = 0;
    let lastInputAtMs = Date.now();
    // The first and the last of the unanswered reads in a row, by start time.
    let outage: { firstMs: number; lastMs: number } | null = null;
    const isIdle = () =>
      pauseWhenIdleMs !== undefined &&
      outage === null &&
      Date.now() - lastInputAtMs >= pauseWhenIdleMs;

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
        // Longer than the server waits for its own database before it answers.
        const init: RequestInit = { cache: "no-store", signal: AbortSignal.timeout(intervalMs) };
        const body = (await fetchJsonObject(url, init, errorMessage)) as unknown as T;
        if (settles(read)) {
          setValue(body);
          outage = null;
          setServerDown(false);
        }
      } catch (error) {
        if (!settles(read)) return;
        if (!keepLastOnError) setValue(null);
        if (!isUnanswered(error)) {
          outage = null;
          setServerDown(false);
          return;
        }
        // After a gap (a hidden tab, a laptop asleep) an old failure proves nothing.
        const continues = outage !== null && nowMs - outage.lastMs <= 2 * intervalMs;
        outage = { firstMs: continues && outage ? outage.firstMs : nowMs, lastMs: nowMs };
        // Returning to the tab can read again at once: that is not a second proof.
        if (nowMs - outage.firstMs >= intervalMs - minRefreshMs) setServerDown(true);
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

  return { value, serverDown };
}
