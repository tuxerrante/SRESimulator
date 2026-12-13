"use client";

import { useState } from "react";
import { TriangleAlert, X } from "lucide-react";
import { usePolledJson } from "@/hooks/usePolledJson";

/** Shape of `GET /api/status` `maintenance`. Every field is server-computed and public. */
export interface MaintenanceStatus {
  active: boolean;
  until: string | null;
  message: string | null;
}

interface StatusResponse {
  maintenance?: MaintenanceStatus;
}

/**
 * Twice a minute. `make oci-deploy` waits one poll period plus the backend's
 * 15-second cache after switching the banner on before it rolls anything
 * (OCI_MAINTENANCE_LEAD_SECONDS), so a faster poll would only cost reads and a
 * slower one would make that wait longer. The backend caches the answer per
 * pod, so this is not a database read per tab.
 */
const STATUS_POLL_INTERVAL_MS = 30_000;
const STATUS_MIN_REFRESH_MS = 10_000;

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
 * the one most likely to fail, and that is no evidence the rollout ended.
 */
export function MaintenanceBanner() {
  const status = usePolledJson<StatusResponse>("/api/status", {
    intervalMs: STATUS_POLL_INTERVAL_MS,
    minRefreshMs: STATUS_MIN_REFRESH_MS,
    errorMessage: "Failed to load site status",
    keepLastOnError: true,
  });
  const [dismissedUntil, setDismissedUntil] = useState<string | null>(null);

  const maintenance = status?.maintenance;
  if (!maintenance?.active || (maintenance.until !== null && dismissedUntil === maintenance.until)) {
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
