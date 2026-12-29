/** Bounds on the terminal entries sent with a request: the client applies them and the backend enforces them. */
export const MAX_HISTORY_ENTRIES = 24;
export const MAX_ENTRY_OUTPUT_CHARS = 800;
/** The newest rows of a `get -w` sent along with its output. */
export const MAX_WATCH_ROWS = 5;
export const TRUNCATED = "...(truncated)";

/**
 * Keeps the start and the end, because `describe` prints its conditions and
 * events last. The result fits the limit, so cutting it again changes nothing.
 */
export function truncateOutput(output: string): string {
  if (output.length <= MAX_ENTRY_OUTPUT_CHARS) return output;
  const cut = `\n${TRUNCATED}\n`;
  const kept = Math.floor((MAX_ENTRY_OUTPUT_CHARS - cut.length) / 2);
  return output.slice(0, kept) + cut + output.slice(-kept);
}
