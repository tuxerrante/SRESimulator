/** Bounds on the terminal entries sent with a request: the client applies them and the backend enforces them. */
export const MAX_HISTORY_ENTRIES = 24;
export const MAX_ENTRY_OUTPUT_CHARS = 800;
/** The newest rows of a `get -w` sent along with its output. */
export const MAX_WATCH_ROWS = 5;
export const TRUNCATED = "...(truncated)";

export function truncateOutput(output: string): string {
  return output.length > MAX_ENTRY_OUTPUT_CHARS
    ? `${output.slice(0, MAX_ENTRY_OUTPUT_CHARS)}\n${TRUNCATED}`
    : output;
}
