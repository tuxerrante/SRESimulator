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
}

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
  { intervalMs, minRefreshMs, errorMessage, keepLastOnError = false }: PollOptions,
): T | null {
  const [value, setValue] = useState<T | null>(null);

  useEffect(() => {
    let cancelled = false;
    let lastReadAtMs = 0;

    const refresh = async () => {
      const nowMs = Date.now();
      if (nowMs - lastReadAtMs < minRefreshMs) {
        return;
      }
      lastReadAtMs = nowMs;
      try {
        const body = (await fetchJsonObject(url, { cache: "no-store" }, errorMessage)) as unknown as T;
        if (!cancelled) {
          setValue(body);
        }
      } catch {
        if (!cancelled && !keepLastOnError) {
          setValue(null);
        }
      }
    };

    const refreshIfVisible = () => {
      if (document.visibilityState !== "hidden") {
        void refresh();
      }
    };

    void refresh();
    const intervalId = window.setInterval(refreshIfVisible, intervalMs);
    document.addEventListener("visibilitychange", refreshIfVisible);

    return () => {
      cancelled = true;
      window.clearInterval(intervalId);
      document.removeEventListener("visibilitychange", refreshIfVisible);
    };
  }, [url, intervalMs, minRefreshMs, errorMessage, keepLastOnError]);

  return value;
}
