/**
 * Global simulation clock — single source of truth for "now" across all
 * backend layers (scenario generation, command simulation, chat prompts).
 *
 * Bound to real wall-clock time in UTC so that ticket timestamps (days ago),
 * alert firing times (minutes/hours ago), and command output all share
 * the same temporal reference.
 */

export function utcNow(): string {
  return new Date().toISOString();
}

export function utcOffsetMinutes(offsetMinutes: number): string {
  return new Date(Date.now() + offsetMinutes * 60 * 1000).toISOString();
}

export function utcDaysAgo(minDays = 1, maxDays = 7): string {
  const lo = Math.max(0, Math.min(minDays, maxDays));
  const hi = Math.max(minDays, maxDays);
  const days = lo + Math.floor(Math.random() * (hi - lo + 1));
  return new Date(Date.now() - days * 86_400_000).toISOString();
}

const ISO_TIMESTAMP = /\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z\b/g;

/** How far past now a timestamp may be and still count as the model's rounding. */
const MAX_OVERSHOOT_MS = 60 * 60_000;

/**
 * Model-written output with every ISO 8601 UTC timestamp up to an hour later
 * than `nowMs` moved back to `nowMs`, written at the precision the model used:
 * a time just after the terminal's own clock is the model rounding "now" up.
 * A date further ahead (a certificate's notAfter, a token's expiry) is meant to
 * be in the future and stays, as does a string that is not a valid date.
 */
export function clampFutureTimestamps(output: string, nowMs: number): string {
  return output.replace(ISO_TIMESTAMP, (stamp) => {
    const at = Date.parse(stamp);
    if (!(at > nowMs) || at - nowMs > MAX_OVERSHOOT_MS) return stamp;
    const iso = new Date(nowMs).toISOString();
    return stamp.includes(".") ? iso : `${iso.slice(0, 19)}Z`;
  });
}
