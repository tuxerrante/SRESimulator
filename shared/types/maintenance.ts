/** Shape of `GET /api/status` `maintenance`. Public, so nothing beyond the banner. */
export interface MaintenanceStatus {
  active: boolean;
  /** ISO time the banner expires on its own; null when inactive. */
  until: string | null;
  /**
   * Milliseconds left until `until`, as the server counts them. The banner
   * times its own expiry from this rather than from `until`, so a client clock
   * that runs fast cannot hide a window that is still open.
   */
  remainingMs: number | null;
  message: string | null;
}

/*
 * The timing contract between the banner, the backend and the deploy, kept in
 * one place.
 *
 * A rollout switches the banner on and then waits OCI_MAINTENANCE_LEAD_SECONDS
 * (scripts/oci-deploy.sh) before anything rolls. A tab that is polling shows
 * it within one poll plus one backend cache lifetime, so the lead must cover
 * both: lead >= (CACHE_TTL + POLL_INTERVAL) / 1000.
 * backend/src/lib/maintenance.test.ts fails if the script's default drifts
 * below that.
 *
 * Neon suspends after five idle minutes, and every cache refill is a query.
 * Rather than stretching the cache (and with it the lead on every deploy), a
 * tab stops polling once its visitor has been idle for IDLE_AFTER, and polls
 * again at once on the next input. An open tab nobody is using therefore stops
 * keeping the database awake IDLE_AFTER + 5 minutes after the last input.
 */

/** How long one backend pod reuses a maintenance read. */
export const MAINTENANCE_STATUS_CACHE_TTL_MS = 15_000;
/** How often a visible, in-use tab polls `/api/status`. */
export const MAINTENANCE_STATUS_POLL_INTERVAL_MS = 30_000;
/** Input-free time after which a tab stops polling until the next input. */
export const MAINTENANCE_STATUS_IDLE_AFTER_MS = 3 * 60_000;
