"use client";

import { useEffect, useState } from "react";
import { TriangleAlert, X } from "lucide-react";
import { usePolledJson } from "@/hooks/usePolledJson";
import {
  MAINTENANCE_STATUS_IDLE_AFTER_MS,
  MAINTENANCE_STATUS_POLL_INTERVAL_MS,
  type MaintenanceStatus,
} from "@shared/types/maintenance";

interface StatusResponse {
  maintenance?: MaintenanceStatus;
}

/**
 * The poll period and the idle pause are part of the timing contract with the
 * backend cache and the deploy's lead wait; see @shared/types/maintenance.
 */
const STATUS_MIN_REFRESH_MS = 10_000;
/** setTimeout's ceiling; windows are capped at 240 minutes anyway. */
const MAX_TIMER_MS = 2_147_483_647;

/**
 * Not "your game is saved": game state lives in this tab, and reloading /game
 * sends the player home. Keeping the tab open is what preserves it.
 */
export const MAINTENANCE_DEFAULT_COPY =
  "Maintenance in progress — the site is being updated. Keep this tab open: your game continues, and anything that fails can be retried in a minute.";

/**
 * A red bar over the top of every page while a rollout is in progress.
 *
 * Fixed rather than in the flow: /game fills the viewport exactly, so a bar
 * that took layout space would push its input below the fold. It can be
 * dismissed for the current window instead; a new window shows again.
 *
 * A failed read keeps the last answer: during a rollout the status request is
 * the one most likely to fail, and that is no evidence the rollout ended. The
 * window's own expiry still applies, timed from the server's `remainingMs` at
 * the last successful read, so a banner kept up by failing reads comes down
 * when its window ends whatever the client clock says.
 */
export function MaintenanceBanner() {
  const status = usePolledJson<StatusResponse>("/api/status", {
    intervalMs: MAINTENANCE_STATUS_POLL_INTERVAL_MS,
    minRefreshMs: STATUS_MIN_REFRESH_MS,
    errorMessage: "Failed to load site status",
    keepLastOnError: true,
    pauseWhenIdleMs: MAINTENANCE_STATUS_IDLE_AFTER_MS,
  });
  const [dismissedUntil, setDismissedUntil] = useState<string | null>(null);
  // The read whose window ran out; the next successful read replaces `status`.
  const [expired, setExpired] = useState<StatusResponse | null>(null);

  useEffect(() => {
    const current = status?.maintenance;
    if (!current?.active) return;
    const remainingMs =
      typeof current.remainingMs === "number"
        ? current.remainingMs
        : current.until !== null
          ? Date.parse(current.until) - Date.now()
          : Number.NaN;
    if (!Number.isFinite(remainingMs)) return;
    const timerId = window.setTimeout(
      () => setExpired(status),
      Math.min(Math.max(remainingMs, 0), MAX_TIMER_MS),
    );
    return () => window.clearTimeout(timerId);
  }, [status]);

  const maintenance = status?.maintenance;
  if (
    !maintenance?.active ||
    expired === status ||
    (maintenance.until !== null && dismissedUntil === maintenance.until)
  ) {
    return null;
  }

  return (
    <div
      role="status"
      aria-live="polite"
      className="fixed inset-x-0 top-0 z-50 flex items-start justify-center gap-3 border-b border-red-800 bg-red-950/95 px-4 py-2 text-sm text-red-100 shadow-lg"
    >
      <TriangleAlert size={16} aria-hidden="true" className="mt-0.5 shrink-0 text-red-400" />
      <p className="max-w-4xl">
        {MAINTENANCE_DEFAULT_COPY}
        {maintenance.message ? <span className="font-medium"> {maintenance.message}</span> : null}
      </p>
      <button
        type="button"
        aria-label="Dismiss maintenance notice"
        onClick={() => setDismissedUntil(maintenance.until)}
        className="shrink-0 rounded p-0.5 text-red-300 hover:bg-red-900 hover:text-red-100"
      >
        <X size={16} aria-hidden="true" />
      </button>
    </div>
  );
}
