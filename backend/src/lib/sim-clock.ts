/**
 * Global simulation clock — single source of truth for "now" across all
 * backend layers (scenario generation, command simulation, chat prompts).
 *
 * Bound to real wall-clock time in UTC so that ticket and alert times
 * (minutes/hours ago) and command output all share the same temporal reference.
 */

export function utcNow(): string {
  return new Date().toISOString();
}

export function utcOffsetMinutes(offsetMinutes: number): string {
  return new Date(Date.now() + offsetMinutes * 60 * 1000).toISOString();
}

export const ISO_TIMESTAMP = /\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z\b/g;

/** A UTC date as `kubectl describe` prints it (Go's RFC 1123 with a numeric zone). */
export function describeDate(ms: number): string {
  return new Date(ms).toUTCString().replace("GMT", "+0000");
}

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

const DESCRIBE_DATE = /\b[A-Z][a-z]{2}, (\d{2} [A-Z][a-z]{2}) \d{4} (\d{2}:\d{2}:\d{2}) \+0000/g;
const DAY_MS = 24 * 60 * 60_000;

/**
 * Model-written `describe` output with the year put right in the dates of the
 * last day. A model copies the day and time of an event and writes the year it
 * was trained in. A creation date stays: a cluster can be exactly a year old.
 */
export function correctRecentYears(output: string, nowMs: number): string {
  const thisYear = new Date(nowMs).getUTCFullYear();
  return output
    .split("\n")
    .map((line) =>
      /^\s*Creation ?Timestamp:/.test(line)
        ? line
        : line.replace(DESCRIBE_DATE, (date, day: string, time: string) => {
            if (!(Date.parse(date) <= nowMs - DAY_MS)) return date;
            const recent = [thisYear, thisYear - 1]
              .map((year) => Date.parse(`${day} ${year} ${time} +0000`))
              .find((at) => at <= nowMs && nowMs - at < DAY_MS);
            // 29 February parses as 1 March in other years.
            const fixed = recent === undefined ? date : describeDate(recent);
            return fixed.includes(day) ? fixed : date;
          }),
    )
    .join("\n");
}
